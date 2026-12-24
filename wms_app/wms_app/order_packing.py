"""Mobile/PDA scan-to-box Order Packing API aligned with Warehouse Packing List (Dry-only) and legacy Packing Slip fallback."""

import json
import math

import frappe
from frappe import _
from frappe.utils import cint, flt, get_datetime, now_datetime

from wms_app.wms_app.pick_list_scan import format_duration_id
from wms_app.wms_app.scan_history import record_history
from wms_app.wms_app.scan_uom import (
	conversion_factor,
	mark_mother_labels_empty,
	validate_product_qr_codes,
)
from wms_app.wms_app.stock_entry_scan import (
	_idempotency_get,
	_idempotency_set,
	resolve_item,
)

FULFILLMENT_RUN = "Warehouse Fulfillment Run"
FULFILLMENT_PROFILE = "Warehouse Fulfillment Profile"
PACKING_LIST = "Warehouse Packing List"
VALID_CATEGORIES = {"dry": "Dry", "frozen": "Frozen"}
EPS = 0.0001


def _current_user():
	try:
		return getattr(frappe.session, "user", None) or "Administrator"
	except RuntimeError:
		return "Administrator"


def _has_wpl_schema():
	exists = getattr(frappe.db, "exists", None)
	return bool(callable(exists) and exists("DocType", PACKING_LIST))


def _has_fulfillment_schema():
	has_column = getattr(frappe.db, "has_column", None)
	exists = getattr(frappe.db, "exists", None)
	return bool(
		callable(has_column)
		and callable(exists)
		and has_column("Delivery Note", "custom_fulfillment_run")
		and exists("DocType", FULFILLMENT_RUN)
	)


def _require_wpl_read():
	if not frappe.has_permission(PACKING_LIST, "read"):
		frappe.throw(_("Tidak ada izin membaca Warehouse Packing List."), frappe.PermissionError)


def _require_wpl_write():
	if not frappe.has_permission(PACKING_LIST, "write") or not frappe.has_permission(PACKING_LIST, "submit"):
		frappe.throw(_("Tidak ada izin menyimpan dan men-submit Warehouse Packing List."), frappe.PermissionError)


def _require_order_pack_read():
	if _has_wpl_schema():
		_require_wpl_read()
		return
	if not frappe.has_permission("Delivery Note", "read") or not frappe.has_permission("Packing Slip", "read"):
		frappe.throw(_("Tidak ada izin membaca Delivery Note atau Packing Slip."), frappe.PermissionError)


def _require_order_pack_write():
	if not frappe.has_permission("Delivery Note", "read"):
		frappe.throw(_("Tidak ada izin membaca Delivery Note."), frappe.PermissionError)
	if not frappe.has_permission("Packing Slip", "create") or not frappe.has_permission("Packing Slip", "submit"):
		frappe.throw(_("Tidak ada izin membuat dan men-submit Packing Slip."), frappe.PermissionError)


def _has_pack_state_column(doctype):
	has_column = getattr(frappe.db, "has_column", None)
	return bool(callable(has_column) and has_column(doctype, "custom_scanner_pack_state"))


def _user_full_name(user, cache=None):
	user = str(user or "").strip()
	if not user:
		return ""
	if cache is not None and user in cache:
		return cache[user]
	name = ""
	try:
		name = frappe.db.get_value("User", user, "full_name") or user
	except Exception:
		name = user
	if cache is not None:
		cache[user] = name
	return name


def _parse_pack_state(raw, expected_modified=None):
	if not raw:
		return None
	try:
		data = json.loads(raw) if isinstance(raw, str) else raw
	except (TypeError, ValueError):
		return None
	if not isinstance(data, dict) or not isinstance(data.get("boxes"), list):
		return None
	if expected_modified is not None and str(data.get("modified") or "") != str(expected_modified):
		return None
	if not any(isinstance(b, dict) and b.get("scans") for b in data["boxes"]):
		return None
	return data


def _write_pack_state(doctype, name, payload):
	if not _has_pack_state_column(doctype):
		return False
	raw = json.dumps(payload, ensure_ascii=False) if payload else ""
	frappe.db.set_value(doctype, name, "custom_scanner_pack_state", raw, update_modified=False)
	return True


def _default_package_type(group):
	return "Styrofoam" if str(group or "").strip().lower() == "frozen" else "Kardus"


def _wpl_lineage(wpl):
	"""Group authoritative target_qty and metadata per pick_list_item on a Warehouse Packing List."""
	lineage = []
	by_key = {}
	for row in wpl.get("items") or []:
		key = row.pick_list_item or row.name
		if key not in by_key:
			entry = {
				"key": key,
				"pick_list_item": row.pick_list_item or "",
				"sales_order_item": getattr(row, "sales_order_item", None) or "",
				"item_code": row.item_code,
				"item_name": getattr(row, "item_name", None) or row.item_code,
				"uom": getattr(row, "uom", None) or "",
				"batch_no": getattr(row, "batch_no", None) or "",
				"warehouse": getattr(row, "warehouse", None) or "",
				"target_qty": flt(getattr(row, "target_qty", 0), 6),
				"weight": flt(getattr(row, "weight", 0), 6),
			}
			by_key[key] = entry
			lineage.append(entry)
	return lineage, by_key


def _item_uom_meta(item_codes):
	meta = {}
	for code in sorted(set(item_codes)):
		if not code or not frappe.db.exists("Item", code):
			continue
		item = frappe.get_doc("Item", code)
		meta[code] = item
	return meta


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


def _list_wpl_orders(query):
	_require_wpl_read()
	filters = {"docstatus": 0}
	or_filters = None
	if query:
		pattern = "%" + query.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
		or_filters = [
			[PACKING_LIST, field, "like", pattern]
			for field in ("name", "sales_order", "customer", "fulfillment_run", "pick_list")
		]
	wpl_fields = [
		"name", "company", "fulfillment_run", "fulfillment_group",
		"sales_order", "customer", "pick_list", "packing_date",
		"modified", "total_packages", "packing_started_at", "packed_by",
	]
	if _has_pack_state_column(PACKING_LIST):
		wpl_fields.append("custom_scanner_pack_state")
	wpls = frappe.get_list(
		PACKING_LIST,
		filters=filters,
		or_filters=or_filters,
		fields=wpl_fields,
		order_by="modified desc",
		limit_page_length=40,
	)
	if not wpls:
		return []

	wpl_names = [w.name for w in wpls]
	row_keys_by_wpl = {}
	for row in frappe.get_all(
		"Warehouse Packing List Item",
		filters={"parent": ("in", wpl_names)},
		fields=["parent", "name", "pick_list_item"],
		limit_page_length=0,
	):
		row_keys_by_wpl.setdefault(row.parent, set()).add(row.pick_list_item or row.name)

	customer_ids = sorted({w.customer for w in wpls if w.customer})
	customer_names = {}
	if customer_ids and frappe.has_permission("Customer", "read"):
		for c in frappe.get_list(
			"Customer",
			filters={"name": ("in", customer_ids)},
			fields=["name", "customer_name"],
			limit_page_length=0,
		):
			customer_names[c.name] = c.customer_name or c.name

	run_names = sorted({w.fulfillment_run for w in wpls if w.fulfillment_run})
	run_statuses = {}
	if run_names and frappe.db.exists("DocType", FULFILLMENT_RUN):
		for r in frappe.get_all(
			FULFILLMENT_RUN,
			filters={"name": ("in", run_names)},
			fields=["name", "status"],
			limit_page_length=0,
		):
			run_statuses[r.name] = r.status or ""

	out = []
	user_name_cache = {}
	for w in wpls:
		line_count = len(row_keys_by_wpl.get(w.name, ()))
		if line_count == 0:
			continue
		group = w.fulfillment_group or "Dry"
		saved_state = _parse_pack_state(w.get("custom_scanner_pack_state"), w.modified)
		active_user = (saved_state.get("updated_by") if saved_state else "") or (
			(w.get("packed_by") or "") if w.get("packing_started_at") else ""
		)
		active_name = (saved_state.get("updated_by_name") if saved_state else "") or _user_full_name(active_user, user_name_cache)
		draft_scans = sum(len(b.get("scans") or []) for b in (saved_state.get("boxes") or [])) if saved_state else 0
		out.append({
			"mode": "wpl",
			"name": w.name,
			"company": w.company,
			"customer": w.customer or "",
			"customer_name": customer_names.get(w.customer, w.customer or ""),
			"posting_date": str(w.packing_date) if w.packing_date else "",
			"modified": str(w.modified),
			"fulfillment_run": w.fulfillment_run or "",
			"fulfillment_group": group,
			"pick_list": w.pick_list or "",
			"run_status": run_statuses.get(w.fulfillment_run or "", ""),
			"sales_orders": [w.sales_order] if w.sales_order else [],
			"unpacked_rows": line_count,
			"total_packages": cint(w.total_packages or 1),
			"packing_started_at": str(w.packing_started_at) if w.packing_started_at else "",
			"active_packer": active_name,
			"active_packer_user": active_user,
			"draft_scan_count": draft_scans,
			"has_dry": group != "Frozen",
			"has_frozen": group == "Frozen",
		})
	return out


@frappe.whitelist(methods=["GET"])
def list_orders(query=""):
	"""List draft Warehouse Packing Lists (overhaul) or legacy draft Delivery Notes ready for packing."""
	query = str(query or "").strip()[:100]
	if _has_wpl_schema():
		return _list_wpl_orders(query)

	_require_order_pack_read()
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
	if _has_pack_state_column("Delivery Note"):
		fields.append("custom_scanner_pack_state")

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
	user_name_cache = {}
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
		saved_state = _parse_pack_state(d.get("custom_scanner_pack_state"), d.modified)
		active_user = saved_state.get("updated_by") if saved_state else ""
		active_name = (saved_state.get("updated_by_name") if saved_state else "") or _user_full_name(active_user, user_name_cache)
		draft_scans = sum(len(b.get("scans") or []) for b in (saved_state.get("boxes") or [])) if saved_state else 0
		out.append({
			"mode": "dn",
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
			"active_packer": active_name,
			"active_packer_user": active_user,
			"draft_scan_count": draft_scans,
			"has_dry": bool(has_dry),
			"has_frozen": bool(has_frozen),
		})
	return out


def _get_wpl_order(wpl_name):
	_require_wpl_read()
	if not wpl_name or not frappe.db.exists(PACKING_LIST, wpl_name):
		frappe.throw(_("Warehouse Packing List {0} tidak ditemukan.").format(frappe.bold(wpl_name or "")))
	wpl = frappe.get_doc(PACKING_LIST, wpl_name)
	wpl.check_permission("read")
	if wpl.docstatus != 0:
		frappe.throw(_("Warehouse Packing List {0} bukan berstatus Draft.").format(frappe.bold(wpl.name)))

	run_name = getattr(wpl, "fulfillment_run", None) or ""
	run_status = ""
	if run_name and frappe.db.exists("DocType", FULFILLMENT_RUN) and frappe.db.exists(FULFILLMENT_RUN, run_name):
		run_status = frappe.db.get_value(FULFILLMENT_RUN, run_name, "status") or ""

	customer_name = wpl.customer or ""
	if wpl.customer and frappe.has_permission("Customer", "read"):
		customer_name = frappe.db.get_value("Customer", wpl.customer, "customer_name") or wpl.customer

	lineage, _ = _wpl_lineage(wpl)
	if not lineage:
		frappe.throw(_("Warehouse Packing List {0} tidak memiliki item.").format(frappe.bold(wpl.name)))

	item_docs = _item_uom_meta([entry["item_code"] for entry in lineage])
	group = wpl.fulfillment_group or "Dry"
	rows = []
	for idx, entry in enumerate(lineage, start=1):
		item_doc = item_docs.get(entry["item_code"])
		stock_uom = getattr(item_doc, "stock_uom", None) or entry["uom"]
		uom = entry["uom"] or stock_uom
		cf = flt(conversion_factor(item_doc, uom), 6) if item_doc and uom else 1.0
		target_qty = flt(entry["target_qty"], 6)
		rows.append({
			"dn_detail": entry["key"],
			"pick_list_item": entry["pick_list_item"],
			"sales_order_item": entry["sales_order_item"],
			"idx": idx,
			"item_code": entry["item_code"],
			"item_name": entry["item_name"],
			"batch_no": entry["batch_no"],
			"warehouse": entry["warehouse"],
			"uom": uom,
			"stock_uom": stock_uom,
			"conversion_factor": cf,
			"qty": target_qty,
			"packed_qty": 0.0,
			"remaining_qty": target_qty,
			"remaining_stock_qty": flt(target_qty * cf, 6),
			"category": group,
		})

	started_at = getattr(wpl, "packing_started_at", None)
	saved_draft = _parse_pack_state(getattr(wpl, "custom_scanner_pack_state", None), wpl.modified)
	return {
		"mode": "wpl",
		"name": wpl.name,
		"company": wpl.company,
		"customer": wpl.customer or "",
		"customer_name": customer_name,
		"modified": str(wpl.modified),
		"fulfillment_run": run_name,
		"fulfillment_group": group,
		"pick_list": wpl.pick_list or "",
		"run_status": run_status,
		"sales_orders": [wpl.sales_order] if wpl.sales_order else [],
		"allow_cross_group_packing": False,
		"next_case_no": 1,
		"existing_slip_count": 0,
		"packing_started_at": str(started_at) if started_at else "",
		"packed_by": getattr(wpl, "packed_by", None) or "",
		"saved_draft": saved_draft,
		"can_submit": bool(
			frappe.has_permission(PACKING_LIST, "write") and frappe.has_permission(PACKING_LIST, "submit")
		),
		"items": rows,
	}


@frappe.whitelist(methods=["GET"])
def get_order(delivery_note=None, packing_list=None):
	"""Load a draft Warehouse Packing List (overhaul) or legacy draft Delivery Note."""
	target = str(packing_list or delivery_note or "").strip()
	if _has_wpl_schema() and (packing_list or (target and frappe.db.exists(PACKING_LIST, target))):
		return _get_wpl_order(target)

	_require_order_pack_read()
	delivery_note = target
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

	saved_draft = _parse_pack_state(getattr(dn, "custom_scanner_pack_state", None), dn.modified)
	return {
		"mode": "dn",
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
		"saved_draft": saved_draft,
		"can_submit": bool(
			frappe.has_permission("Packing Slip", "create") and frappe.has_permission("Packing Slip", "submit")
		),
		"items": rows,
	}


@frappe.whitelist(methods=["POST"])
def save_progress(delivery_note=None, packing_list=None, modified=None, boxes=None):
	"""Persist in-progress packing boxes on the server so another device can resume and see active packer."""
	target = str(packing_list or delivery_note or "").strip()
	is_wpl = _has_wpl_schema() and bool(packing_list or (target and frappe.db.exists(PACKING_LIST, target)))
	doctype = PACKING_LIST if is_wpl else "Delivery Note"
	if is_wpl:
		_require_wpl_read()
	else:
		_require_order_pack_read()
	if not target or not frappe.db.exists(doctype, target):
		frappe.throw(_("{0} {1} tidak ditemukan.").format(doctype, frappe.bold(target or "")))
	if not _has_pack_state_column(doctype):
		return {"saved": False, "scan_count": 0}

	if isinstance(boxes, str):
		try:
			boxes = json.loads(boxes)
		except (TypeError, ValueError):
			frappe.throw(_("Data box packing tidak valid."))
	if boxes is None:
		boxes = []
	if not isinstance(boxes, list) or len(boxes) > 200:
		frappe.throw(_("Data box packing tidak valid."))

	current = frappe.db.get_value(doctype, target, ["modified", "docstatus"], as_dict=True, for_update=True)
	if not current or current.docstatus != 0 or str(current.modified) != str(modified):
		frappe.throw(_("Dokumen telah berubah di perangkat lain atau ERPNext. Muat ulang terlebih dahulu."))

	sanitized_boxes = []
	total_scans = 0
	for idx, box in enumerate(boxes, start=1):
		if not isinstance(box, dict):
			continue
		cat = "Frozen" if str(box.get("category") or "").strip().lower() == "frozen" else "Dry"
		clean_scans = []
		for scan in box.get("scans") or []:
			if not isinstance(scan, dict):
				continue
			qty = flt(scan.get("qty"), 6)
			if not math.isfinite(qty) or qty <= 0:
				continue
			total_scans += 1
			if total_scans > 5000:
				frappe.throw(_("Jumlah scan packing terlalu banyak."))
			clean_scans.append({
				"dn_detail": str(scan.get("dn_detail") or "")[:140],
				"pick_list_item": str(scan.get("pick_list_item") or scan.get("dn_detail") or "")[:140],
				"item_code": str(scan.get("item_code") or "")[:140],
				"item_name": str(scan.get("item_name") or "")[:200],
				"batch_no": str(scan.get("batch_no") or "")[:140],
				"qty": qty,
				"uom": str(scan.get("uom") or "")[:60],
				"qr_value": str(scan.get("qr_value") or "")[:500],
			})
		sanitized_boxes.append({
			"id": cint(box.get("id")) or idx,
			"caseNo": cint(box.get("caseNo")) or idx,
			"category": cat,
			"scans": clean_scans,
		})

	actor = _current_user()
	actor_name = _user_full_name(actor)
	now_str = str(now_datetime())
	payload = (
		{
			"modified": str(current.modified),
			"updated_by": actor,
			"updated_by_name": actor_name,
			"updated_at": now_str,
			"boxes": sanitized_boxes,
		}
		if total_scans > 0
		else None
	)
	_write_pack_state(doctype, target, payload)
	return {
		"saved": True,
		"updated_by": actor if total_scans > 0 else "",
		"updated_by_name": actor_name if total_scans > 0 else "",
		"updated_at": now_str if total_scans > 0 else "",
		"scan_count": total_scans,
	}


@frappe.whitelist(methods=["POST"])
def start_packing_timer(packing_list):
	"""Start packer manpower timer on first barcode scan without bumping modified timestamp."""
	if not _has_wpl_schema():
		return {"packing_started_at": ""}
	_require_wpl_read()
	packing_list = str(packing_list or "").strip()
	if not packing_list or not frappe.db.exists(PACKING_LIST, packing_list):
		frappe.throw(_("Warehouse Packing List {0} tidak ditemukan.").format(frappe.bold(packing_list or "")))
	info = frappe.db.get_value(
		PACKING_LIST,
		packing_list,
		["docstatus", "packing_started_at", "packed_by"],
		as_dict=True,
	)
	if not info or info.docstatus != 0:
		return {"packing_started_at": str(info.packing_started_at) if info and info.packing_started_at else ""}
	if info.packing_started_at:
		return {"packing_started_at": str(info.packing_started_at), "packed_by": info.packed_by or ""}
	now = now_datetime()
	actor = _current_user()
	frappe.db.set_value(
		PACKING_LIST,
		packing_list,
		{"packing_started_at": now, "packed_by": info.packed_by or actor},
		update_modified=False,
	)
	return {"packing_started_at": str(now), "packed_by": info.packed_by or actor}


@frappe.whitelist(methods=["GET"])
def lookup_item(code, company=None):
	"""Resolve scanned Product QR (Parent/Unit), Item barcode, or Batch for Order Packing."""
	_require_order_pack_read()
	return resolve_item(code, company)


def _submit_wpl_packing(wpl_name, modified, boxes, request_key=None):
	_require_wpl_write()
	if not wpl_name or not frappe.db.exists(PACKING_LIST, wpl_name):
		frappe.throw(_("Warehouse Packing List {0} tidak ditemukan.").format(frappe.bold(wpl_name or "")))

	if existing := _idempotency_get("order_pack_wpl", request_key, PACKING_LIST, 1):
		info = frappe.db.get_value(
			PACKING_LIST,
			existing,
			["total_packages", "fulfillment_run", "packing_duration_label"],
			as_dict=True,
		)
		return {
			"mode": "wpl",
			"packing_list": existing,
			"total_packages": cint(info.total_packages if info else 0),
			"dry_packages": cint(info.total_packages if info else 0),
			"frozen_packages": 0,
			"fully_packed": True,
			"packing_duration_label": (info.packing_duration_label if info else "") or "",
			"run_name": (info.fulfillment_run if info else "") or "",
			"deduplicated": True,
		}

	if isinstance(boxes, str):
		try:
			boxes = json.loads(boxes)
		except (TypeError, ValueError):
			frappe.throw(_("Data box packing tidak valid."))
	if not isinstance(boxes, list) or not 0 < len(boxes) <= 200:
		frappe.throw(_("Buat minimal 1 koli (maksimal 200 koli) sebelum submit."))

	current = frappe.db.get_value(PACKING_LIST, wpl_name, ["modified", "docstatus"], as_dict=True, for_update=True)
	if not current or current.docstatus != 0 or str(current.modified) != str(modified):
		frappe.throw(_("Warehouse Packing List telah berubah di perangkat lain atau ERPNext. Muat ulang terlebih dahulu."))

	wpl = frappe.get_doc(PACKING_LIST, wpl_name)
	wpl.check_permission("write")
	wpl.check_permission("submit")
	group = wpl.fulfillment_group or "Dry"
	lineage, by_key = _wpl_lineage(wpl)
	if not lineage:
		frappe.throw(_("Warehouse Packing List {0} tidak memiliki item.").format(frappe.bold(wpl.name)))

	allocated_by_key = {entry["key"]: 0.0 for entry in lineage}
	seen_qr = set()
	validated_boxes = []

	for box_idx, raw_box in enumerate(boxes, start=1):
		if not isinstance(raw_box, dict):
			frappe.throw(_("Koli #{0} tidak valid.").format(box_idx))
		raw_items = raw_box.get("items") or []
		if not isinstance(raw_items, list) or not raw_items:
			frappe.throw(_("Koli #{0} masih kosong. Hapus koli kosong atau scan barang terlebih dahulu.").format(box_idx))

		merged = {}
		box_qrs = []
		for item_idx, raw_it in enumerate(raw_items, start=1):
			if not isinstance(raw_it, dict):
				frappe.throw(_("Koli #{0} baris #{1} tidak valid.").format(box_idx, item_idx))
			key = str(raw_it.get("pick_list_item") or raw_it.get("dn_detail") or "").strip()
			if key not in by_key:
				frappe.throw(_("Koli #{0}: baris item tidak ditemukan pada Warehouse Packing List.").format(box_idx))
			base = by_key[key]
			item_code = str(raw_it.get("item_code") or "").strip()
			if item_code and item_code != base["item_code"]:
				frappe.throw(_("Koli #{0}: item {1} tidak cocok dengan baris Packing List.").format(box_idx, item_code))
			qty = flt(raw_it.get("qty"), 6)
			if not math.isfinite(qty) or qty <= 0 or qty > 1000000000:
				frappe.throw(_("Koli #{0}: qty untuk {1} tidak valid.").format(box_idx, base["item_code"]))
			allocated_by_key[key] = flt(allocated_by_key[key] + qty, 6)
			if allocated_by_key[key] > base["target_qty"] + EPS:
				frappe.throw(_("Total qty packing untuk {0} melebihi target Pick List.").format(base["item_code"]))
			merged[key] = flt(merged.get(key, 0.0) + qty, 6)
			raw_qrs = [str(qr or "").strip() for qr in (raw_it.get("qr_values") or []) if str(qr or "").strip()]
			box_qrs.extend(validate_product_qr_codes(raw_qrs, base["item_code"], base["batch_no"], seen_qr))

		validated_boxes.append({
			"package_no": box_idx,
			"package_type": str(raw_box.get("package_type") or "").strip() or _default_package_type(group),
			"weight": max(0.0, flt(raw_box.get("weight", 0))),
			"items": merged,
			"qr_values": box_qrs,
		})

	for entry in lineage:
		packed_sum = allocated_by_key[entry["key"]]
		if abs(packed_sum - entry["target_qty"]) > EPS:
			frappe.throw(
				_("Total qty packing {0} ({1:g}) harus sama persis dengan target Pick List ({2:g}).").format(
					entry["item_code"], packed_sum, entry["target_qty"]
				)
			)

	item_weight_map = {}
	item_codes = sorted({entry["item_code"] for entry in lineage if entry["item_code"]})
	if item_codes:
		for row in frappe.get_all(
			"Item",
			filters={"name": ("in", item_codes)},
			fields=["name", "weight_per_unit"],
			limit_page_length=0,
		):
			item_weight_map[row.name] = flt(row.weight_per_unit)

	now = now_datetime()
	actor = _current_user()

	wpl.set("packages", [])
	wpl.set("items", [])
	history_details = []
	for box in validated_boxes:
		wpl.append("packages", {
			"package_no": box["package_no"],
			"package_type": box["package_type"],
			"weight": box["weight"],
		})
		for key, qty in box["items"].items():
			base = by_key[key]
			wpl.append("items", {
				"package_no": box["package_no"],
				"item_code": base["item_code"],
				"item_name": base["item_name"],
				"uom": base["uom"],
				"batch_no": base["batch_no"] or None,
				"warehouse": base["warehouse"] or None,
				"target_qty": base["target_qty"],
				"packed_qty": qty,
				"weight": flt(item_weight_map.get(base["item_code"], 0.0) * qty),
				"is_verified": 1,
				"scanned_at": now,
				"pick_list_item": base["pick_list_item"] or None,
				"sales_order_item": base["sales_order_item"] or None,
			})
			history_details.append({
				"item_code": base["item_code"],
				"item_name": base["item_name"],
				"batch_no": base["batch_no"],
				"qty": qty,
				"uom": base["uom"],
				"box_case_no": box["package_no"],
				"box_category": group,
				"qr_values": box["qr_values"],
			})

	# Finalize packer manpower timer identically to warehouse_app.fulfillment.packing.
	finished_at = get_datetime(wpl.packing_finished_at) if getattr(wpl, "packing_finished_at", None) else now
	started_at = get_datetime(wpl.packing_started_at) if getattr(wpl, "packing_started_at", None) else finished_at
	wpl.packing_started_at = started_at
	wpl.packing_finished_at = finished_at
	wpl.packed_by = getattr(wpl, "packed_by", None) or actor
	wpl.packing_duration_seconds = max(0, int((finished_at - started_at).total_seconds()))
	wpl.packing_duration_label = format_duration_id(wpl.packing_duration_seconds)

	if _has_pack_state_column(PACKING_LIST) and getattr(wpl, "meta", None) and wpl.meta.has_field("custom_scanner_pack_state"):
		wpl.custom_scanner_pack_state = ""
	wpl.save()
	wpl.submit()
	mark_mother_labels_empty(seen_qr)

	run_name = getattr(wpl, "fulfillment_run", None) or ""
	run_status = ""
	if run_name and frappe.db.exists("DocType", FULFILLMENT_RUN) and frappe.db.exists(FULFILLMENT_RUN, run_name):
		frappe.db.get_value(FULFILLMENT_RUN, run_name, "name", for_update=True)
		run_doc = frappe.get_doc(FULFILLMENT_RUN, run_name)
		if run_doc.company == wpl.company:
			active_pls = [pl for pl in (run_doc.dry_pick_list, run_doc.frozen_pick_list) if pl]
			all_pls_submitted = bool(active_pls) and all(
				frappe.db.get_value("Pick List", pl_name, "docstatus") == 1 for pl_name in active_pls
			)
			dry_wpl_name = getattr(run_doc, "dry_packing_list", None)
			all_packed = (not run_doc.dry_pick_list) or bool(
				dry_wpl_name and (dry_wpl_name == wpl.name or frappe.db.get_value(PACKING_LIST, dry_wpl_name, "docstatus") == 1)
			)
			if run_doc.delivery_note and frappe.db.get_value("Delivery Note", run_doc.delivery_note, "docstatus") == 0:
				total_pkgs = len(validated_boxes)
				frappe.db.set_value(
					"Delivery Note",
					run_doc.delivery_note,
					{
						"custom_dry_packages": total_pkgs if group != "Frozen" else 0,
						"custom_frozen_packages": total_pkgs if group == "Frozen" else 0,
						"custom_total_packages": total_pkgs,
					},
					update_modified=False,
				)
			if run_doc.status != "DISPATCHED":
				if all_pls_submitted and all_packed:
					next_status = "READY"
				elif all_pls_submitted:
					next_status = "PACKING"
				else:
					next_status = "PICKING"
				if run_doc.status != next_status:
					run_doc.status = next_status
					run_doc.save(ignore_permissions=True)
			run_status = run_doc.status

	record_history(
		wpl,
		"Order Packing",
		history_details,
		source_doctype=FULFILLMENT_RUN if run_name else None,
		source_name=run_name or None,
	)
	_idempotency_set("order_pack_wpl", request_key, wpl.name)

	total_packages = len(validated_boxes)
	return {
		"mode": "wpl",
		"packing_list": wpl.name,
		"packages": [
			{"package_no": b["package_no"], "package_type": b["package_type"], "item_count": len(b["items"])}
			for b in validated_boxes
		],
		"dry_packages": total_packages if group != "Frozen" else 0,
		"frozen_packages": total_packages if group == "Frozen" else 0,
		"total_packages": total_packages,
		"fully_packed": True,
		"packing_duration_label": wpl.packing_duration_label,
		"run_name": run_name,
		"run_status": run_status,
	}


@frappe.whitelist(methods=["POST"])
def submit_packing(delivery_note=None, modified=None, boxes=None, request_key=None, packing_list=None):
	"""Submit Warehouse Packing List (overhaul) or legacy native Packing Slips per scanned box."""
	target = str(packing_list or delivery_note or "").strip()
	if _has_wpl_schema() and (packing_list or (target and frappe.db.exists(PACKING_LIST, target))):
		return _submit_wpl_packing(target, modified, boxes, request_key=request_key)

	_require_order_pack_write()
	delivery_note = target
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
				"mode": "dn",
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
			raw_qrs = [str(qr or "").strip() for qr in (raw_it.get("qr_values") or []) if str(qr or "").strip()]
			box_qrs.extend(
				validate_product_qr_codes(raw_qrs, dn_row.item_code, getattr(dn_row, "batch_no", None) or "", seen_qr)
			)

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
	mark_mother_labels_empty(seen_qr)

	prev_dry = cint(getattr(dn, "custom_dry_packages", 0)) if dn.meta.has_field("custom_dry_packages") else 0
	prev_frozen = cint(getattr(dn, "custom_frozen_packages", 0)) if dn.meta.has_field("custom_frozen_packages") else 0
	total_dry = prev_dry + new_dry
	total_frozen = prev_frozen + new_frozen
	dn_updates = {}
	if dn.meta.has_field("custom_dry_packages") and dn.meta.has_field("custom_frozen_packages") and dn.meta.has_field("custom_total_packages"):
		dn_updates.update({
			"custom_dry_packages": total_dry,
			"custom_frozen_packages": total_frozen,
			"custom_total_packages": total_dry + total_frozen,
		})
	if dn.meta.has_field("custom_scanner_pack_state"):
		dn_updates["custom_scanner_pack_state"] = ""
	if dn_updates:
		frappe.db.set_value("Delivery Note", dn.name, dn_updates, update_modified=False)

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
		"mode": "dn",
		"delivery_note": dn.name,
		"packing_slips": created_slips,
		"dry_packages": total_dry,
		"frozen_packages": total_frozen,
		"total_packages": total_dry + total_frozen,
		"fully_packed": fully_packed,
		"run_name": run_name,
		"run_status": run_status,
	}
