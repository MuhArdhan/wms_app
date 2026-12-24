"""Permission-aware WMS Stock Opname API (scan sealed QR/barcodes + Kg/Gram weighing -> Draft Stock Reconciliation)."""

import json
import math
from collections import defaultdict

import frappe
from frappe import _
from frappe.utils import cint, flt, nowdate

from erpnext.stock.doctype.batch.batch import get_batch_qty
from erpnext.stock.utils import get_incoming_rate, scan_barcode
from wms_app.wms_app.scan_history import record_history
from wms_app.wms_app.scan_uom import conversion_factor as _conversion_factor
from wms_app.wms_app.scan_uom import default_inventory_uom, find_product_qr, is_product_qr_pattern
from wms_app.wms_app.stock_entry_scan import _idempotency_get, _idempotency_set


def _require_opname_read():
	if not (
		frappe.has_permission("Stock Reconciliation", "read")
		or frappe.has_permission("Stock Reconciliation", "create")
	):
		frappe.throw(_("Tidak ada izin mengakses Stock Opname / Stock Reconciliation."), frappe.PermissionError)


def _require_opname_create():
	if not frappe.has_permission("Stock Reconciliation", "create"):
		frappe.throw(_("Tidak ada izin membuat Stock Reconciliation."), frappe.PermissionError)


def _check_warehouse(warehouse, company=None):
	if not warehouse or not frappe.db.exists("Warehouse", {"name": warehouse, "is_group": 0, "disabled": 0}):
		frappe.throw(_("Pilih gudang aktif terlebih dahulu."))
	wh = frappe.get_doc("Warehouse", warehouse)
	wh.check_permission("read")
	if company and wh.company != company:
		frappe.throw(_("Gudang {0} tidak termasuk perusahaan {1}.").format(warehouse, company))
	return wh


def _find_product_qr(code):
	return find_product_qr(code)


def _item_uoms(item):
	"""Return item UOM list plus convenient Gram option when Stock UOM is Kg."""
	uoms = [{"uom": item.stock_uom, "conversion_factor": 1.0}]
	seen = {item.stock_uom}
	for row in item.get("uoms") or []:
		if row.uom and row.uom not in seen and flt(row.conversion_factor) > 0:
			seen.add(row.uom)
			uoms.append({"uom": row.uom, "conversion_factor": flt(row.conversion_factor, 6)})
	stock_lower = (item.stock_uom or "").strip().lower()
	if stock_lower in ("kg", "kilogram", "kilograms"):
		if not any((u["uom"] or "").strip().lower() in ("g", "gr", "gram", "grams") for u in uoms):
			uoms.append({"uom": "Gram", "conversion_factor": 0.001, "virtual": True})
	return uoms


def _is_kg_uom(uom):
	return (uom or "").strip().lower() in ("kg", "kilogram", "kilograms")


def _active_item_batches(item_code, warehouse=None):
	"""Return batches with stock in warehouse first, plus recent non-disabled batches for item."""
	out = []
	seen = set()
	if warehouse:
		try:
			rows = get_batch_qty(item_code=item_code, warehouse=warehouse) or []
		except Exception:
			rows = []
		if isinstance(rows, list):
			for row in rows:
				bno = row.get("batch_no")
				qty = flt(row.get("qty"), 6)
				if bno and bno not in seen and qty != 0:
					seen.add(bno)
					out.append(
						{
							"batch_no": bno,
							"qty": qty,
							"expiry_date": str(row.get("expiry_date") or "") or None,
						}
					)
	recent = frappe.get_all(
		"Batch",
		filters={"item": item_code, "disabled": 0},
		fields=["name", "expiry_date"],
		order_by="creation desc",
		limit_page_length=25,
	)
	for b in recent:
		if b.name not in seen:
			seen.add(b.name)
			out.append(
				{
					"batch_no": b.name,
					"qty": 0.0,
					"expiry_date": str(b.expiry_date or "") or None,
				}
			)
	return out


def _resolve_adjustment_account(company):
	"""Prefer ROPI's 5110.020 - Penyesuaian Stock, then Company.stock_adjustment_account."""
	acc = frappe.db.get_value(
		"Account",
		{"company": company, "account_number": "5110.020", "is_group": 0, "disabled": 0},
		"name",
	)
	if acc:
		return acc
	acc = frappe.db.get_value(
		"Account",
		{"company": company, "account_name": ("like", "%Penyesuaian Stock%"), "is_group": 0, "disabled": 0},
		"name",
	)
	if acc:
		return acc
	return frappe.db.get_value("Company", company, "stock_adjustment_account") or None


def _resolve_valuation_rate(item_code, warehouse, company, batch_no=None):
	"""Find a sensible fallback valuation rate so newly counted stock passes SR validation."""
	try:
		rate = flt(
			get_incoming_rate(
				{
					"item_code": item_code,
					"warehouse": warehouse,
					"posting_date": nowdate(),
					"company": company,
					"batch_no": batch_no or None,
				}
			),
			6,
		)
		if rate > 0:
			return rate
	except Exception:
		pass
	bin_rate = flt(frappe.db.get_value("Bin", {"item_code": item_code, "warehouse": warehouse}, "valuation_rate"), 6)
	if bin_rate > 0:
		return bin_rate
	item_vals = frappe.db.get_value("Item", item_code, ["valuation_rate", "standard_rate", "last_purchase_rate"], as_dict=True) or {}
	for key in ("valuation_rate", "last_purchase_rate", "standard_rate"):
		if flt(item_vals.get(key)) > 0:
			return flt(item_vals.get(key), 6)
	return 0.0


def _collect_warehouse_snapshot(warehouse, item_group=None):
	"""Return current positive/non-zero system stock rows by (item_code, batch_no) in warehouse."""
	bins = frappe.get_all(
		"Bin",
		filters={"warehouse": warehouse, "actual_qty": ("!=", 0)},
		fields=["item_code", "actual_qty", "valuation_rate"],
		order_by="item_code asc",
		limit_page_length=0,
	)
	if not bins:
		return []

	item_codes = list({b.item_code for b in bins})
	item_filters = {"name": ("in", item_codes), "is_stock_item": 1, "disabled": 0}
	if item_group:
		item_filters["item_group"] = item_group
	items = frappe.get_all(
		"Item",
		filters=item_filters,
		fields=["name", "item_name", "item_group", "stock_uom", "has_batch_no"],
		limit_page_length=0,
	)
	item_map = {row.name: row for row in items}
	if not item_map:
		return []

	batch_rows_by_item = defaultdict(list)
	has_any_batch_item = any(cint(it.has_batch_no) for it in item_map.values())
	if has_any_batch_item:
		raw_batches = get_batch_qty(warehouse=warehouse) or []
		if isinstance(raw_batches, list) and raw_batches:
			bnames = list({r.get("batch_no") for r in raw_batches if r.get("batch_no")})
			bmeta = {}
			if bnames:
				for b in frappe.get_all(
					"Batch",
					filters={"name": ("in", bnames)},
					fields=["name", "item", "expiry_date"],
					limit_page_length=0,
				):
					bmeta[b.name] = b
			for r in raw_batches:
				bno = r.get("batch_no")
				qty = flt(r.get("qty"), 6)
				meta = bmeta.get(bno)
				if not meta or meta.item not in item_map or qty == 0:
					continue
				batch_rows_by_item[meta.item].append(
					{
						"batch_no": bno,
						"qty": qty,
						"expiry_date": str(meta.expiry_date or r.get("expiry_date") or "") or None,
					}
				)

	snapshot = []
	for b in bins:
		it = item_map.get(b.item_code)
		if not it:
			continue
		if cint(it.has_batch_no):
			b_entries = batch_rows_by_item.get(it.name) or []
			if b_entries:
				for be in sorted(b_entries, key=lambda x: x["batch_no"]):
					snapshot.append(
						{
							"item_code": it.name,
							"item_name": it.item_name or it.name,
							"item_group": it.item_group or "",
							"stock_uom": it.stock_uom or "",
							"is_kg": _is_kg_uom(it.stock_uom),
							"has_batch_no": 1,
							"batch_no": be["batch_no"],
							"expiry_date": be["expiry_date"],
							"system_qty": flt(be["qty"], 6),
						}
					)
				continue
		snapshot.append(
			{
				"item_code": it.name,
				"item_name": it.item_name or it.name,
				"item_group": it.item_group or "",
				"stock_uom": it.stock_uom or "",
				"is_kg": _is_kg_uom(it.stock_uom),
				"has_batch_no": cint(it.has_batch_no),
				"batch_no": "",
				"expiry_date": None,
				"system_qty": flt(b.actual_qty, 6),
			}
		)
	return snapshot


@frappe.whitelist(methods=["GET"])
def get_opname_setup(company=None):
	"""Return companies, active leaf warehouses, item groups, and existing Draft Stock Reconciliations."""
	_require_opname_read()
	companies = frappe.get_list("Company", pluck="name", order_by="name asc", limit_page_length=0)
	default_company = (
		company
		if company in companies
		else (
			frappe.defaults.get_user_default("Company")
			or frappe.db.get_single_value("Global Defaults", "default_company")
			or (companies[0] if companies else "")
		)
	)
	if default_company not in companies:
		default_company = companies[0] if companies else ""

	wh_filters = {"disabled": 0, "is_group": 0}
	if default_company:
		wh_filters["company"] = default_company
	warehouses = frappe.get_list(
		"Warehouse",
		filters=wh_filters,
		fields=["name", "warehouse_name", "company"],
		order_by="name asc",
		limit_page_length=0,
	)

	item_groups = frappe.get_all(
		"Item",
		filters={"is_stock_item": 1, "disabled": 0, "item_group": ("is", "set")},
		pluck="item_group",
		distinct=True,
		order_by="item_group asc",
		limit_page_length=0,
	)

	draft_filters = {"docstatus": 0}
	if default_company:
		draft_filters["company"] = default_company
	drafts = frappe.get_list(
		"Stock Reconciliation",
		filters=draft_filters,
		fields=["name", "set_warehouse", "posting_date", "posting_time", "modified"],
		order_by="modified desc",
		limit_page_length=15,
	)

	return {
		"companies": companies,
		"default_company": default_company,
		"warehouses": warehouses,
		"item_groups": item_groups,
		"can_create": bool(frappe.has_permission("Stock Reconciliation", "create")),
		"drafts": [
			{
				"name": d.name,
				"warehouse": d.set_warehouse or "",
				"posting_date": str(d.posting_date or ""),
				"modified": str(d.modified or ""),
			}
			for d in drafts
		],
	}


@frappe.whitelist(methods=["GET"])
def get_warehouse_snapshot(warehouse, company=None, item_group=None):
	"""Return current system stock snapshot for a warehouse (used for review diff & uncounted-zero)."""
	_require_opname_read()
	wh = _check_warehouse(warehouse, company=company)
	items = _collect_warehouse_snapshot(wh.name, item_group=item_group or None)
	return {
		"warehouse": wh.name,
		"warehouse_name": wh.warehouse_name or wh.name,
		"company": wh.company,
		"item_group": item_group or "",
		"item_count": len(items),
		"items": items,
	}


@frappe.whitelist(methods=["GET"])
def resolve_opname_scan(code, warehouse, company=None):
	"""Resolve a Product QR Serial (Unit/Mother), Item barcode, or Item code for Stock Opname."""
	_require_opname_read()
	wh = _check_warehouse(warehouse, company=company)
	raw = (code or "").strip()
	if not raw:
		frappe.throw(_("Scan barcode, QR, atau ketik kode item terlebih dahulu."))

	qr_doc = _find_product_qr(raw)
	if qr_doc:
		item = frappe.get_doc("Item", qr_doc.item_code)
		item.check_permission("read")
		if item.disabled or not item.is_stock_item:
			frappe.throw(_("Item {0} tidak aktif atau bukan stock item.").format(item.name))
		label_type = qr_doc.get("label_type") or "Unit"
		label_status = qr_doc.get("status") or "Active"
		label_uom = qr_doc.get("uom") or item.stock_uom
		cf = flt(qr_doc.get("conversion_factor"))
		if cf <= 0:
			try:
				cf = flt(_conversion_factor(item, label_uom))
			except Exception:
				cf = 1.0
		# For a partially unpacked Mother box, default to its remaining stock qty (operator can override by weighing).
		if label_type == "Mother" and label_status == "Partial":
			rem_child = flt(qr_doc.get("remaining_child_qty"))
			child_cf = flt(qr_doc.get("child_conversion_factor"))
			if rem_child > 0 and child_cf > 0:
				stock_qty = flt(rem_child * child_cf, 6)
			else:
				stock_qty = flt(cf, 6)
		else:
			stock_qty = flt(cf, 6)
		return {
			"is_serialized_qr": True,
			"qr_value": qr_doc.qr_value or raw,
			"serial_no": qr_doc.name,
			"label_type": label_type,
			"label_status": label_status,
			"item_code": item.name,
			"item_name": item.item_name or item.name,
			"item_group": item.item_group or "",
			"stock_uom": item.stock_uom,
			"is_kg": _is_kg_uom(item.stock_uom),
			"uom": label_uom,
			"conversion_factor": flt(cf, 6),
			"stock_qty": stock_qty,
			"has_batch_no": cint(item.has_batch_no),
			"batch_no": qr_doc.get("batch_no") or "",
			"uoms": _item_uoms(item),
			"batches": _active_item_batches(item.name, warehouse=wh.name) if cint(item.has_batch_no) else [],
		}

	if is_product_qr_pattern(raw) and frappe.db.exists("DocType", "Product QR Serial"):
		if not frappe.has_permission("Product QR Serial", "read"):
			frappe.throw(_("Anda tidak memiliki izin membaca label Product QR."), frappe.PermissionError)
		if not frappe.db.exists("Item", {"name": raw, "is_stock_item": 1, "disabled": 0}):
			frappe.throw(_("Label QR {0} tidak terdaftar sebagai Product QR.").format(raw))

	scanned = scan_barcode(raw) or {}
	item_code = scanned.get("item_code")
	batch_no = scanned.get("batch_no") or ""
	matched_uom = scanned.get("uom") or ""
	if not item_code:
		if frappe.db.exists("Item", {"name": raw, "is_stock_item": 1, "disabled": 0}):
			item_code = raw
		else:
			frappe.throw(_("Kode {0} tidak ditemukan sebagai Product QR, barcode, atau item stok.").format(raw))

	item = frappe.get_doc("Item", item_code)
	item.check_permission("read")
	if item.disabled or not item.is_stock_item:
		frappe.throw(_("Item {0} tidak aktif atau bukan stock item.").format(item.name))

	uom = matched_uom or default_inventory_uom(item) or item.stock_uom
	try:
		cf = flt(_conversion_factor(item, uom), 6)
	except Exception:
		uom = item.stock_uom
		cf = 1.0

	batches = _active_item_batches(item.name, warehouse=wh.name) if cint(item.has_batch_no) else []
	if cint(item.has_batch_no) and not batch_no and len([b for b in batches if flt(b["qty"]) > 0]) == 1:
		batch_no = next(b["batch_no"] for b in batches if flt(b["qty"]) > 0)

	return {
		"is_serialized_qr": False,
		"qr_value": "",
		"serial_no": "",
		"label_type": "",
		"label_status": "",
		"item_code": item.name,
		"item_name": item.item_name or item.name,
		"item_group": item.item_group or "",
		"stock_uom": item.stock_uom,
		"is_kg": _is_kg_uom(item.stock_uom),
		"uom": uom,
		"conversion_factor": cf,
		"stock_qty": cf,
		"has_batch_no": cint(item.has_batch_no),
		"batch_no": batch_no,
		"uoms": _item_uoms(item),
		"batches": batches,
	}


@frappe.whitelist(methods=["GET"])
def search_opname_items(query="", warehouse=None, item_group=None):
	"""Search active stock items for manual weighing / bulk Kg counting (batch-loaded, no N+1)."""
	_require_opname_read()
	q = (query or "").strip()
	filters = {"is_stock_item": 1, "disabled": 0}
	if item_group:
		filters["item_group"] = item_group
	or_filters = None
	if q:
		like = f"%{q}%"
		or_filters = [["Item", "name", "like", like], ["Item", "item_name", "like", like]]
	rows = frappe.get_list(
		"Item",
		filters=filters,
		or_filters=or_filters,
		fields=["name", "item_name", "item_group", "stock_uom", "has_batch_no"],
		order_by="item_name asc",
		limit_page_length=20,
	)
	if not rows:
		return []

	item_codes = [r.name for r in rows]
	uoms_by_item = defaultdict(list)
	for u in frappe.get_all(
		"UOM Conversion Detail",
		filters={"parent": ("in", item_codes), "parenttype": "Item"},
		fields=["parent", "uom", "conversion_factor"],
		limit_page_length=0,
	):
		if u.uom and flt(u.conversion_factor) > 0:
			uoms_by_item[u.parent].append(u)

	batched_codes = [r.name for r in rows if cint(r.has_batch_no)]
	batches_by_item = defaultdict(list)
	if batched_codes:
		wh_qty_by_batch = {}
		if warehouse:
			try:
				wh_batches = get_batch_qty(warehouse=warehouse) or []
			except Exception:
				wh_batches = []
			if isinstance(wh_batches, list):
				for b in wh_batches:
					bno = b.get("batch_no")
					if bno:
						wh_qty_by_batch[bno] = flt(b.get("qty"), 6)
		all_batches = frappe.get_all(
			"Batch",
			filters={"item": ("in", batched_codes), "disabled": 0},
			fields=["name", "item", "expiry_date"],
			order_by="creation desc",
			limit_page_length=200,
		)
		for b in all_batches:
			q_val = flt(wh_qty_by_batch.get(b.name, 0.0), 6)
			batches_by_item[b.item].append(
				{
					"batch_no": b.name,
					"qty": q_val,
					"expiry_date": str(b.expiry_date or "") or None,
				}
			)
		for code in batched_codes:
			batches_by_item[code].sort(key=lambda x: (0 if x["qty"] != 0 else 1, x["batch_no"]))
			batches_by_item[code] = batches_by_item[code][:25]

	out = []
	for row in rows:
		uoms = [{"uom": row.stock_uom, "conversion_factor": 1.0}]
		seen = {row.stock_uom}
		for u in uoms_by_item.get(row.name, []):
			if u.uom not in seen:
				seen.add(u.uom)
				uoms.append({"uom": u.uom, "conversion_factor": flt(u.conversion_factor, 6)})
		if _is_kg_uom(row.stock_uom) and not any(
			(x["uom"] or "").strip().lower() in ("g", "gr", "gram", "grams") for x in uoms
		):
			uoms.append({"uom": "Gram", "conversion_factor": 0.001, "virtual": True})
		out.append(
			{
				"item_code": row.name,
				"item_name": row.item_name or row.name,
				"item_group": row.item_group or "",
				"stock_uom": row.stock_uom,
				"is_kg": _is_kg_uom(row.stock_uom),
				"has_batch_no": cint(row.has_batch_no),
				"uoms": uoms,
				"batches": batches_by_item.get(row.name, []) if cint(row.has_batch_no) else [],
			}
		)
	return out


@frappe.whitelist(methods=["POST"])
def create_stock_reconciliation(
	warehouse,
	company,
	entries,
	include_uncounted_zero=0,
	item_group=None,
	note="",
	remarks="",
	request_key=None,
):
	"""Aggregate scanned & weighed opname entries into a Draft Stock Reconciliation (never auto-submits)."""
	_require_opname_create()
	if existing := _idempotency_get("opname_sr", request_key, "Stock Reconciliation", 0):
		return {
			"name": existing,
			"docstatus": 0,
			"warehouse": warehouse,
			"company": company,
			"deduplicated": True,
		}
	wh = _check_warehouse(warehouse, company=company)
	if isinstance(entries, str):
		try:
			entries = json.loads(entries)
		except (TypeError, ValueError):
			frappe.throw(_("Data hasil opname tidak valid."))
	if not isinstance(entries, list) or len(entries) > 2000:
		frappe.throw(_("Data hasil opname tidak valid (maksimal 2000 baris)."))

	include_zero = cint(include_uncounted_zero) == 1
	grouped = {}
	breakdown = defaultdict(lambda: {"scan_count": 0, "scan_qty": 0.0, "weigh_count": 0, "weigh_qty": 0.0, "serials": []})
	seen_serials = set()

	raw_codes = sorted({(raw.get("item_code") or "").strip() for raw in entries if isinstance(raw, dict) and (raw.get("item_code") or "").strip()})
	valid_items = set(
		frappe.get_all(
			"Item",
			filters={"name": ("in", raw_codes), "is_stock_item": 1, "disabled": 0},
			pluck="name",
			limit_page_length=0,
		)
	) if raw_codes else set()

	for idx, raw in enumerate(entries, start=1):
		if not isinstance(raw, dict):
			continue
		item_code = (raw.get("item_code") or "").strip()
		if not item_code or item_code not in valid_items:
			frappe.throw(_("Baris #{0}: Item {1} tidak valid.").format(idx, item_code or "-"))
		qty = flt(raw.get("stock_qty"), 6)
		if not math.isfinite(qty) or qty < 0 or qty > 1000000000:
			frappe.throw(_("Baris #{0}: Qty fisik tidak valid atau negatif.").format(idx))
		batch_no = (raw.get("batch_no") or "").strip()
		qr_value = (raw.get("qr_value") or "").strip()
		if qr_value:
			if len(qr_value) > 500:
				frappe.throw(_("Baris #{0}: Nilai QR tidak valid.").format(idx))
			if qr_value in seen_serials:
				frappe.throw(_("Label serial {0} tercatat lebih dari sekali.").format(qr_value))
			qr_doc = _find_product_qr(qr_value)
			if not qr_doc:
				frappe.throw(_("Baris #{0}: Label QR {1} tidak terdaftar.").format(idx, qr_value))
			if qr_doc.get("label_type") == "Mother" and (
				qr_doc.get("status") == "Empty"
				or (cint(qr_doc.get("child_qty")) > 0 and qr_doc.get("remaining_child_qty") is not None and cint(qr_doc.get("remaining_child_qty")) <= 0)
			):
				frappe.throw(_("Baris #{0}: Barcode Parent {1} sudah habis (Empty).").format(idx, qr_value))
			if qr_doc.get("item_code") != item_code or (qr_doc.get("batch_no") or "") != batch_no:
				frappe.throw(_("Baris #{0}: Label QR {1} tidak cocok dengan Item/Batch.").format(idx, qr_value))
			seen_serials.add(qr_value)

		key = (item_code, batch_no)
		grouped[key] = flt(grouped.get(key, 0.0) + qty, 6)
		b = breakdown[key]
		if (raw.get("entry_type") or "") == "weigh":
			b["weigh_count"] += 1
			b["weigh_qty"] = flt(b["weigh_qty"] + qty, 6)
		else:
			b["scan_count"] += 1
			b["scan_qty"] = flt(b["scan_qty"] + qty, 6)
		if qr_value:
			b["serials"].append(qr_value)

	snapshot = _collect_warehouse_snapshot(wh.name, item_group=item_group or None)
	snap_map = {(r["item_code"], r["batch_no"] or ""): flt(r["system_qty"], 6) for r in snapshot}

	if include_zero:
		for row in snapshot:
			key = (row["item_code"], row["batch_no"] or "")
			if key not in grouped and flt(row["system_qty"]) > 0:
				grouped[key] = 0.0

	if not grouped:
		frappe.throw(_("Belum ada item yang dihitung untuk disimpan ke Stock Reconciliation."))

	sr = frappe.new_doc("Stock Reconciliation")
	sr.purpose = "Stock Reconciliation"
	sr.company = wh.company
	sr.set_warehouse = wh.name
	expense_account = _resolve_adjustment_account(wh.company)
	if expense_account:
		sr.expense_account = expense_account
	note_text = str(note if note else remarks or "").strip()
	if note_text and sr.meta.has_field("custom_note"):
		sr.custom_note = note_text

	sri_meta = frappe.get_meta("Stock Reconciliation Item")
	has_custom_uom = sri_meta.has_field("custom_uom") and sri_meta.has_field("custom_qty_after")
	has_custom_rate = sri_meta.has_field("custom_valuation_rate_per_uom")

	batch_names = sorted({batch_no for (_, batch_no) in grouped if batch_no})
	batch_item_map = {
		b.name: b.item
		for b in frappe.get_all("Batch", filters={"name": ("in", batch_names)}, fields=["name", "item"], limit_page_length=0)
	} if batch_names else {}
	uom_whole_cache = {}

	summary_items = []
	comment_lines = []
	for (item_code, batch_no), physical_qty in sorted(grouped.items()):
		item = frappe.get_cached_doc("Item", item_code)
		item.check_permission("read")
		if cint(item.has_batch_no) and not batch_no:
			frappe.throw(
				_("Item {0} wajib memiliki Batch. Pilih batch terlebih dahulu sebelum menyimpan opname.").format(
					item.name
				)
			)
		if batch_no and batch_item_map.get(batch_no) != item.name:
			frappe.throw(_("Batch {0} tidak cocok dengan Item {1}.").format(batch_no, item.name))

		row_data = {
			"item_code": item.name,
			"warehouse": wh.name,
			"qty": flt(physical_qty, 6),
		}
		if cint(item.has_batch_no):
			row_data["use_serial_batch_fields"] = 1
			row_data["batch_no"] = batch_no

		row_uom = item.stock_uom
		row_factor = 1.0
		if has_custom_uom:
			try:
				pref_uom = default_inventory_uom(item) or item.stock_uom
				pref_factor = flt(_conversion_factor(item, pref_uom), 6)
				if pref_factor > 0:
					qty_in_pref = flt(physical_qty / pref_factor, 6)
					if pref_uom not in uom_whole_cache:
						uom_whole_cache[pref_uom] = cint(frappe.db.get_value("UOM", pref_uom, "must_be_whole_number"))
					whole_only = uom_whole_cache[pref_uom]
					if pref_uom == item.stock_uom or not (whole_only and abs(qty_in_pref - round(qty_in_pref)) > 1e-6):
						row_uom = pref_uom
						row_factor = pref_factor
			except Exception:
				row_uom = item.stock_uom
				row_factor = 1.0
			row_data["custom_uom"] = row_uom
			row_data["custom_qty_after"] = flt(physical_qty / row_factor, 6)

		sys_qty = flt(snap_map.get((item.name, batch_no), 0.0), 6)
		if flt(physical_qty) > 0 and sys_qty <= 0:
			rate = _resolve_valuation_rate(item.name, wh.name, wh.company, batch_no=batch_no)
			if rate > 0:
				row_data["valuation_rate"] = rate
				if has_custom_uom and has_custom_rate:
					row_data["custom_valuation_rate_per_uom"] = flt(rate * row_factor, 6)

		sr.append("items", row_data)
		diff = flt(physical_qty - sys_qty, 6)
		summary_items.append(
			{
				"item_code": item.name,
				"item_name": item.item_name or item.name,
				"stock_uom": item.stock_uom,
				"batch_no": batch_no,
				"system_qty": sys_qty,
				"physical_qty": flt(physical_qty, 6),
				"difference": diff,
			}
		)
		bd = breakdown.get((item.name, batch_no))
		parts = []
		if bd and bd["scan_count"]:
			parts.append(f"{bd['scan_count']} scan ({bd['scan_qty']:g} {item.stock_uom})")
		if bd and bd["weigh_count"]:
			parts.append(f"{bd['weigh_count']} timbang ({bd['weigh_qty']:g} {item.stock_uom})")
		if not parts:
			parts.append("tidak ter-scan -> 0")
		batch_tag = f" [{batch_no}]" if batch_no else ""
		comment_lines.append(
			f"- {item.name}{batch_tag}: {' + '.join(parts)} = {flt(physical_qty, 6):g} {item.stock_uom} (sistem: {sys_qty:g}, selisih: {diff:+g})"
		)

	sr.insert()

	header = f"WMS Stock Opname oleh {frappe.session.user} di {wh.name}"
	if item_group:
		header += f" (Grup: {item_group})"
	if note_text:
		header += f"\nNote: {note_text}"
	sr.add_comment("Comment", text=header + "\n" + "\n".join(comment_lines))
	history_details = [
		{
			"item_code": r["item_code"],
			"item_name": r["item_name"],
			"batch_no": r["batch_no"],
			"qty": r["physical_qty"],
			"uom": r["stock_uom"],
			"stock_qty": r["physical_qty"],
			"stock_uom": r["stock_uom"],
			"source_warehouse": wh.name,
			"target_warehouse": None,
			"qr_values": breakdown[(r["item_code"], r["batch_no"])]["serials"],
		}
		for r in summary_items
	]
	record_history(sr, "Stock Opname", history_details)
	_idempotency_set("opname_sr", request_key, sr.name)

	return {
		"name": sr.name,
		"docstatus": sr.docstatus,
		"warehouse": wh.name,
		"company": wh.company,
		"note": sr.get("custom_note") or note_text,
		"expense_account": sr.expense_account or "",
		"item_count": len(summary_items),
		"diff_count": sum(1 for row in summary_items if abs(row["difference"]) > 1e-6),
		"items": summary_items,
	}
