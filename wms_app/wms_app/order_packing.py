"""Mobile/PDA scan-to-box Order Packing API -> native ERPNext Packing Slips & Warehouse Fulfillment Run."""

import json
import math

import frappe
from frappe import _
from frappe.utils import cint, flt

from wms_app.wms_app.scan_history import record_history
from wms_app.wms_app.stock_entry_scan import (
	_idempotency_get,
	_idempotency_set,
	resolve_item,
)

FULFILLMENT_RUN = "Warehouse Fulfillment Run"
FULFILLMENT_PROFILE = "Warehouse Fulfillment Profile"
VALID_CATEGORIES = {"dry": "Dry", "frozen": "Frozen"}


def _has_fulfillment_schema():
	has_column = getattr(frappe.db, "has_column", None)
	exists = getattr(frappe.db, "exists", None)
	return bool(
		callable(has_column)
		and callable(exists)
		and has_column("Delivery Note", "custom_fulfillment_run")
		and exists("DocType", FULFILLMENT_RUN)
	)


def _require_order_pack_read():
	if not frappe.has_permission("Delivery Note", "read") or not frappe.has_permission("Packing Slip", "read"):
		frappe.throw(_("Tidak ada izin membaca Delivery Note atau Packing Slip."), frappe.PermissionError)


def _require_order_pack_write():
	if not frappe.has_permission("Delivery Note", "read"):
		frappe.throw(_("Tidak ada izin membaca Delivery Note."), frappe.PermissionError)
	if not frappe.has_permission("Packing Slip", "create") or not frappe.has_permission("Packing Slip", "submit"):
		frappe.throw(_("Tidak ada izin membuat dan men-submit Packing Slip."), frappe.PermissionError)


def _load_profile_rules(company, run_doc=None):
	"""Read Frozen group / dry exceptions / cross-group flag from Warehouse Fulfillment Profile if installed."""
	allow_cross = False
	frozen_groups = set()
	dry_exceptions = set()
	if not _has_fulfillment_schema():
		return allow_cross, frozen_groups, dry_exceptions
	try:
		profile_name = getattr(run_doc, "profile", None) if run_doc else None
		if profile_name and frappe.db.exists(FULFILLMENT_PROFILE, profile_name):
			profile = frappe.get_doc(FULFILLMENT_PROFILE, profile_name)
		else:
			rows = frappe.get_all(
				FULFILLMENT_PROFILE,
				filters={"company": company, "enabled": 1},
				pluck="name",
				limit_page_length=1,
			)
			profile = frappe.get_doc(FULFILLMENT_PROFILE, rows[0]) if rows else None
		if profile:
			allow_cross = bool(cint(getattr(profile, "allow_cross_group_packing", 0)))
			from warehouse_app.warehouse_app.fulfillment.profile import resolve_dry_exceptions, resolve_frozen

			frozen_groups = resolve_frozen(profile) or set()
			dry_exceptions = resolve_dry_exceptions(profile) or set()
	except Exception:
		pass
	return allow_cross, frozen_groups, dry_exceptions


def _classify_dn_rows(dn, run_doc=None):
	"""Classify each Delivery Note Item row as 'Dry' or 'Frozen', aligned with warehouse_app."""
	allow_cross, frozen_groups, dry_exceptions = _load_profile_rules(dn.company, run_doc=run_doc)
	dry_pl = getattr(run_doc, "dry_pick_list", None) if run_doc else None
	frozen_pl = getattr(run_doc, "frozen_pick_list", None) if run_doc else None

	item_codes = sorted({r.item_code for r in dn.items if r.item_code})
	item_meta = {}
	if item_codes:
		fields = ["name", "item_group"]
		if frappe.db.has_column("Item", "custom_fulfillment_category"):
			fields.append("custom_fulfillment_category")
		for row in frappe.get_all("Item", filters={"name": ("in", item_codes)}, fields=fields, limit_page_length=0):
			item_meta[row.name] = row

	categories = {}
	for row in dn.items:
		against_pl = getattr(row, "against_pick_list", None)
		if frozen_pl and against_pl == frozen_pl:
			categories[row.name] = "Frozen"
			continue
		if dry_pl and against_pl == dry_pl:
			categories[row.name] = "Dry"
			continue
		meta = item_meta.get(row.item_code) or {}
		override = str(meta.get("custom_fulfillment_category") or "").strip().lower()
		if override in VALID_CATEGORIES:
			categories[row.name] = VALID_CATEGORIES[override]
			continue
		if row.item_code in dry_exceptions:
			categories[row.name] = "Dry"
			continue
		ig = getattr(row, "item_group", None) or meta.get("item_group")
		categories[row.name] = "Frozen" if (ig and ig in frozen_groups) else "Dry"
	return categories, allow_cross


@frappe.whitelist(methods=["GET"])
def list_orders(query=""):
	"""List draft Delivery Notes with remaining unpacked items ready for scan-to-box packing."""
	_require_order_pack_read()
	query = str(query or "").strip()[:100]
	has_fulfillment = _has_fulfillment_schema()

	filters = {"docstatus": 0, "is_return": 0}
	or_filters = None
	if query:
		pattern = "%" + query.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
		search_fields = ["name", "customer", "customer_name"]
		if has_fulfillment:
			search_fields.append("custom_fulfillment_run")
		or_filters = [["Delivery Note", field, "like", pattern] for field in search_fields]

	fields = ["name", "company", "customer", "customer_name", "posting_date", "modified"]
	if has_fulfillment:
		fields.append("custom_fulfillment_run")

	dns = frappe.get_list(
		"Delivery Note",
		filters=filters,
		or_filters=or_filters,
		fields=fields,
		order_by="modified desc",
		limit_page_length=40,
	)
	if not dns:
		return []

	dn_names = [d.name for d in dns]
	items_by_dn = {}
	for row in frappe.get_all(
		"Delivery Note Item",
		filters={"parent": ("in", dn_names)},
		fields=["parent", "item_code", "qty", "packed_qty", "against_sales_order", "against_pick_list"],
		limit_page_length=0,
	):
		rem = flt(row.qty) - flt(row.packed_qty)
		if rem > 1e-6:
			items_by_dn.setdefault(row.parent, []).append(row)

	run_names = sorted({d.get("custom_fulfillment_run") for d in dns if d.get("custom_fulfillment_run")})
	runs_by_name = {}
	if has_fulfillment and run_names:
		for r in frappe.get_all(
			FULFILLMENT_RUN,
			filters={"name": ("in", run_names)},
			fields=["name", "status", "sales_order", "dry_pick_list", "frozen_pick_list"],
			limit_page_length=0,
		):
			runs_by_name[r.name] = r

	out = []
	for d in dns:
		unpacked = items_by_dn.get(d.name)
		if not unpacked:
			continue
		run_name = d.get("custom_fulfillment_run") or ""
		run = runs_by_name.get(run_name)
		so_list = sorted({r.against_sales_order for r in unpacked if r.against_sales_order})
		if run and run.sales_order and run.sales_order not in so_list:
			so_list.insert(0, run.sales_order)
		has_dry = any(run and run.dry_pick_list and r.against_pick_list == run.dry_pick_list for r in unpacked)
		has_frozen = any(run and run.frozen_pick_list and r.against_pick_list == run.frozen_pick_list for r in unpacked)
		out.append({
			"name": d.name,
			"company": d.company,
			"customer": d.customer or "",
			"customer_name": d.customer_name or d.customer or "",
			"posting_date": str(d.posting_date) if d.posting_date else "",
			"modified": str(d.modified),
			"fulfillment_run": run_name,
			"run_status": run.status if run else "",
			"sales_orders": so_list,
			"unpacked_rows": len(unpacked),
			"has_dry": bool(has_dry),
			"has_frozen": bool(has_frozen),
		})
	return out


@frappe.whitelist(methods=["GET"])
def get_order(delivery_note):
	"""Load a draft Delivery Note and its unpacked rows with Dry/Frozen categories."""
	_require_order_pack_read()
	delivery_note = str(delivery_note or "").strip()
	if not delivery_note or not frappe.db.exists("Delivery Note", delivery_note):
		frappe.throw(_("Delivery Note {0} tidak ditemukan.").format(frappe.bold(delivery_note or "")))
	dn = frappe.get_doc("Delivery Note", delivery_note)
	dn.check_permission("read")
	if dn.docstatus != 0:
		frappe.throw(_("Delivery Note {0} bukan berstatus Draft.").format(frappe.bold(dn.name)))

	run_name = getattr(dn, "custom_fulfillment_run", None) or ""
	run_doc = None
	if run_name and _has_fulfillment_schema() and frappe.db.exists(FULFILLMENT_RUN, run_name):
		run_doc = frappe.get_doc(FULFILLMENT_RUN, run_name)

	categories, allow_cross = _classify_dn_rows(dn, run_doc=run_doc)
	existing_slips = frappe.get_all(
		"Packing Slip",
		filters={"delivery_note": dn.name, "docstatus": 1},
		fields=["name", "from_case_no", "to_case_no"],
		limit_page_length=0,
	)
	next_case_no = max((cint(s.to_case_no or s.from_case_no) for s in existing_slips), default=0) + 1

	rows = []
	for row in dn.items:
		rem_qty = flt(flt(row.qty) - flt(row.packed_qty), 6)
		if rem_qty <= 1e-6:
			continue
		cf = flt(row.conversion_factor) or 1.0
		rows.append({
			"dn_detail": row.name,
			"idx": cint(row.idx),
			"item_code": row.item_code,
			"item_name": row.item_name or row.item_code,
			"batch_no": row.batch_no or "",
			"uom": row.uom or row.stock_uom,
			"stock_uom": row.stock_uom or row.uom,
			"conversion_factor": cf,
			"qty": flt(row.qty, 6),
			"packed_qty": flt(row.packed_qty, 6),
			"remaining_qty": rem_qty,
			"remaining_stock_qty": flt(rem_qty * cf, 6),
			"category": categories.get(row.name, "Dry"),
		})
	if not rows:
		frappe.throw(_("Seluruh barang pada Delivery Note {0} sudah masuk Packing Slip.").format(frappe.bold(dn.name)))

	so_list = sorted({r.against_sales_order for r in dn.items if getattr(r, "against_sales_order", None)})
	if run_doc and run_doc.sales_order and run_doc.sales_order not in so_list:
		so_list.insert(0, run_doc.sales_order)

	return {
		"name": dn.name,
		"company": dn.company,
		"customer": dn.customer or "",
		"customer_name": dn.customer_name or dn.customer or "",
		"modified": str(dn.modified),
		"fulfillment_run": run_name,
		"run_status": run_doc.status if run_doc else "",
		"sales_orders": so_list,
		"allow_cross_group_packing": allow_cross,
		"next_case_no": next_case_no,
		"existing_slip_count": len(existing_slips),
		"can_submit": bool(
			frappe.has_permission("Packing Slip", "create") and frappe.has_permission("Packing Slip", "submit")
		),
		"items": rows,
	}


@frappe.whitelist(methods=["GET"])
def lookup_item(code, company=None):
	"""Resolve scanned Product QR (Parent/Unit), Item barcode, or Batch for Order Packing."""
	_require_order_pack_read()
	return resolve_item(code, company)


@frappe.whitelist(methods=["POST"])
def submit_packing(delivery_note, modified, boxes, request_key=None):
	"""Create & submit one native Packing Slip per scanned box and sync Warehouse Fulfillment Run."""
	_require_order_pack_write()
	delivery_note = str(delivery_note or "").strip()
	if not delivery_note or not frappe.db.exists("Delivery Note", delivery_note):
		frappe.throw(_("Delivery Note {0} tidak ditemukan.").format(frappe.bold(delivery_note or "")))

	if existing := _idempotency_get("order_pack", request_key, "Delivery Note", 0):
		slips = frappe.get_all(
			"Packing Slip",
			filters={"delivery_note": existing, "docstatus": 1},
			fields=["name", "from_case_no"],
			order_by="from_case_no asc",
			limit_page_length=0,
		)
		if slips:
			return {
				"delivery_note": existing,
				"packing_slips": [{"name": s.name, "case_no": cint(s.from_case_no)} for s in slips],
				"total_packages": len(slips),
				"deduplicated": True,
			}

	if isinstance(boxes, str):
		try:
			boxes = json.loads(boxes)
		except (TypeError, ValueError):
			frappe.throw(_("Data box packing tidak valid."))
	if not isinstance(boxes, list) or not 0 < len(boxes) <= 200:
		frappe.throw(_("Buat minimal 1 box (maksimal 200 box) sebelum submit."))

	current = frappe.db.get_value("Delivery Note", delivery_note, ["modified", "docstatus"], as_dict=True, for_update=True)
	if not current or current.docstatus != 0 or str(current.modified) != str(modified):
		frappe.throw(_("Delivery Note telah berubah di perangkat lain atau ERPNext. Muat ulang terlebih dahulu."))

	dn = frappe.get_doc("Delivery Note", delivery_note)
	dn.check_permission("read")
	run_name = getattr(dn, "custom_fulfillment_run", None) or ""
	run_doc = None
	if run_name and _has_fulfillment_schema() and frappe.db.exists(FULFILLMENT_RUN, run_name):
		frappe.db.get_value(FULFILLMENT_RUN, run_name, "name", for_update=True)
		run_doc = frappe.get_doc(FULFILLMENT_RUN, run_name)

	categories, allow_cross = _classify_dn_rows(dn, run_doc=run_doc)
	dn_rows = {row.name: row for row in dn.items}
	remaining_by_row = {row.name: flt(flt(row.qty) - flt(row.packed_qty), 6) for row in dn.items}
	allocated_by_row = {name: 0.0 for name in dn_rows}
	seen_qr = set()

	existing_slips = frappe.get_all(
		"Packing Slip",
		filters={"delivery_note": dn.name, "docstatus": 1},
		fields=["name", "from_case_no", "to_case_no"],
		limit_page_length=0,
	)
	next_case_no = max((cint(s.to_case_no or s.from_case_no) for s in existing_slips), default=0) + 1

	validated_boxes = []
	for box_idx, raw_box in enumerate(boxes, start=1):
		if not isinstance(raw_box, dict):
			frappe.throw(_("Box #{0} tidak valid.").format(box_idx))
		raw_cat = str(raw_box.get("category") or "Dry").strip().lower()
		category = VALID_CATEGORIES.get(raw_cat)
		if not category:
			frappe.throw(_("Box #{0}: kategori harus Dry atau Frozen.").format(box_idx))
		raw_items = raw_box.get("items") or []
		if not isinstance(raw_items, list) or not raw_items:
			frappe.throw(_("Box #{0} masih kosong. Hapus box kosong atau scan barang terlebih dahulu.").format(box_idx))

		merged = {}
		box_qrs = []
		for item_idx, raw_it in enumerate(raw_items, start=1):
			if not isinstance(raw_it, dict):
				frappe.throw(_("Box #{0} baris #{1} tidak valid.").format(box_idx, item_idx))
			dn_detail = str(raw_it.get("dn_detail") or "").strip()
			if dn_detail not in dn_rows:
				frappe.throw(_("Box #{0}: baris item tidak ditemukan pada Delivery Note.").format(box_idx))
			dn_row = dn_rows[dn_detail]
			item_code = str(raw_it.get("item_code") or "").strip()
			if item_code and item_code != dn_row.item_code:
				frappe.throw(_("Box #{0}: item {1} tidak cocok dengan baris Delivery Note.").format(box_idx, item_code))
			row_cat = categories.get(dn_detail, "Dry")
			if not allow_cross and row_cat != category:
				frappe.throw(
					_("Box #{0} ({1}) tidak boleh berisi item {2} ({3}).").format(
						box_idx, category, dn_row.item_code, row_cat
					)
				)
			qty = flt(raw_it.get("qty"), 6)
			if not math.isfinite(qty) or qty <= 0 or qty > 1000000000:
				frappe.throw(_("Box #{0}: qty untuk {1} tidak valid.").format(box_idx, dn_row.item_code))
			allocated_by_row[dn_detail] = flt(allocated_by_row[dn_detail] + qty, 6)
			if allocated_by_row[dn_detail] > remaining_by_row[dn_detail] + 1e-6:
				frappe.throw(_("Total qty packing untuk {0} melebihi sisa Delivery Note.").format(dn_row.item_code))
			merged[dn_detail] = flt(merged.get(dn_detail, 0.0) + qty, 6)
			for qr in raw_it.get("qr_values") or []:
				qr_str = str(qr or "").strip()
				if not qr_str:
					continue
				if qr_str in seen_qr:
					frappe.throw(_("QR {0} tercatat lebih dari sekali pada proses packing ini.").format(qr_str))
				seen_qr.add(qr_str)
				box_qrs.append(qr_str)

		validated_boxes.append({
			"case_no": next_case_no + len(validated_boxes),
			"category": category,
			"items": merged,
			"qr_values": box_qrs,
		})

	created_slips = []
	history_details = []
	new_dry = 0
	new_frozen = 0
	for box in validated_boxes:
		ps = frappe.new_doc("Packing Slip")
		ps.delivery_note = dn.name
		ps.from_case_no = box["case_no"]
		ps.to_case_no = box["case_no"]
		if run_name and ps.meta.has_field("custom_fulfillment_run"):
			ps.custom_fulfillment_run = run_name
		for dn_detail, qty in box["items"].items():
			dn_row = dn_rows[dn_detail]
			ps.append("items", {
				"item_code": dn_row.item_code,
				"item_name": getattr(dn_row, "item_name", None) or dn_row.item_code,
				"description": getattr(dn_row, "description", None) or dn_row.item_code,
				"qty": qty,
				"dn_detail": dn_row.name,
				"stock_uom": getattr(dn_row, "stock_uom", None) or getattr(dn_row, "uom", None),
				"batch_no": getattr(dn_row, "batch_no", None),
			})
			history_details.append({
				"item_code": dn_row.item_code,
				"item_name": getattr(dn_row, "item_name", None) or dn_row.item_code,
				"batch_no": getattr(dn_row, "batch_no", None) or "",
				"qty": qty,
				"uom": getattr(dn_row, "uom", None) or getattr(dn_row, "stock_uom", None) or "",
				"stock_qty": flt(qty * (flt(dn_row.conversion_factor) or 1.0), 6),
				"stock_uom": getattr(dn_row, "stock_uom", None) or "",
				"box_case_no": box["case_no"],
				"box_category": box["category"],
				"qr_values": box["qr_values"],
			})
		ps.insert()
		ps.submit()
		if box["category"] == "Frozen":
			new_frozen += 1
		else:
			new_dry += 1
		created_slips.append({
			"name": ps.name,
			"case_no": box["case_no"],
			"category": box["category"],
			"item_count": len(box["items"]),
		})

	prev_dry = cint(getattr(dn, "custom_dry_packages", 0)) if dn.meta.has_field("custom_dry_packages") else 0
	prev_frozen = cint(getattr(dn, "custom_frozen_packages", 0)) if dn.meta.has_field("custom_frozen_packages") else 0
	total_dry = prev_dry + new_dry
	total_frozen = prev_frozen + new_frozen
	if dn.meta.has_field("custom_dry_packages") and dn.meta.has_field("custom_frozen_packages") and dn.meta.has_field("custom_total_packages"):
		frappe.db.set_value(
			"Delivery Note",
			dn.name,
			{
				"custom_dry_packages": total_dry,
				"custom_frozen_packages": total_frozen,
				"custom_total_packages": total_dry + total_frozen,
			},
			update_modified=False,
		)

	dn.reload()
	fully_packed = bool(dn.items) and all(flt(item.packed_qty) >= flt(item.qty) - 1e-6 for item in dn.items)

	run_status = ""
	if run_doc and run_doc.company == dn.company and run_doc.delivery_note == dn.name:
		next_status = "READY" if fully_packed else "PACKING"
		if run_doc.status != next_status:
			run_doc.status = next_status
			run_doc.save(ignore_permissions=True)
		run_status = run_doc.status

	record_history(
		dn,
		"Order Packing",
		history_details,
		source_doctype=FULFILLMENT_RUN if run_name else None,
		source_name=run_name or None,
	)
	_idempotency_set("order_pack", request_key, dn.name)

	return {
		"delivery_note": dn.name,
		"packing_slips": created_slips,
		"dry_packages": total_dry,
		"frozen_packages": total_frozen,
		"total_packages": total_dry + total_frozen,
		"fully_packed": fully_packed,
		"run_name": run_name,
		"run_status": run_status,
	}
