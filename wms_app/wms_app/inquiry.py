"""Read-only WMS Inquiry API: inspect Item, Barcode, Product QR (Unit/Mother), or Warehouse/Rack."""

import frappe
from frappe import _
from frappe.utils import cint, flt

from erpnext.stock.utils import scan_barcode
from wms_app.wms_app.scan_uom import conversion_factor, default_inventory_uom, find_product_qr

_INVENTORY_UOM_FIELDS = (
	"custom_default_inventory_unit_of_measure",
	"custom_default_uom",
	"custom_default_uom_warehouse",
)


def _require_inquiry_access():
	if not (frappe.has_permission("Item", "read") or frappe.has_permission("Warehouse", "read")):
		frappe.throw(_("Tidak ada izin membaca data Item atau Gudang."), frappe.PermissionError)


def _find_product_qr(code):
	return find_product_qr(code)


def _find_warehouse(code, company=None):
	if not frappe.has_permission("Warehouse", "read"):
		return None
	if frappe.db.exists("Warehouse", {"name": code, "disabled": 0, "is_group": 0}):
		wh = frappe.get_doc("Warehouse", code)
		if not company or wh.company == company:
			wh.check_permission("read")
			return wh
	filters = {"warehouse_name": code, "disabled": 0, "is_group": 0}
	if company:
		filters["company"] = company
	matches = frappe.get_list("Warehouse", filters=filters, fields=["name"], limit_page_length=2)
	if len(matches) == 1:
		wh = frappe.get_doc("Warehouse", matches[0].name)
		wh.check_permission("read")
		return wh
	return None


def _item_bins(item_code, company=None):
	filters = {"item_code": item_code, "actual_qty": ("!=", 0)}
	bins = frappe.get_all(
		"Bin",
		filters=filters,
		fields=["warehouse", "actual_qty", "reserved_qty", "projected_qty"],
		order_by="actual_qty desc, warehouse asc",
		limit_page_length=100,
	)
	if not bins:
		return []
	wh_names = [b.warehouse for b in bins]
	wh_filters = {"name": ("in", wh_names), "disabled": 0}
	if company:
		wh_filters["company"] = company
	allowed_whs = set(
		frappe.get_list("Warehouse", filters=wh_filters, pluck="name", limit_page_length=0)
	)
	return [
		{
			"warehouse": b.warehouse,
			"actual_qty": flt(b.actual_qty, 4),
			"reserved_qty": flt(b.reserved_qty, 4),
			"projected_qty": flt(b.projected_qty, 4),
		}
		for b in bins
		if b.warehouse in allowed_whs
	]


def _item_uoms(item):
	uoms = [{"uom": item.stock_uom, "conversion_factor": 1.0}]
	seen = {item.stock_uom}
	for row in item.get("uoms") or []:
		if row.uom and row.uom not in seen and flt(row.conversion_factor) > 0:
			seen.add(row.uom)
			uoms.append({"uom": row.uom, "conversion_factor": flt(row.conversion_factor, 6)})
	return uoms


def _item_barcodes(item):
	return [
		{
			"barcode": (b.barcode or "").strip(),
			"barcode_type": b.barcode_type or "",
			"uom": b.uom or "",
		}
		for b in (item.get("barcodes") or [])
		if (b.barcode or "").strip()
	]


def _build_item_payload(item, *, scan_source, matched_code="", matched_uom="", batch_no=None, serial_no=None, qr_info=None, company=None):
	bins = _item_bins(item.name, company=company)
	total_qty = flt(sum(b["actual_qty"] for b in bins), 4)
	inv_uom = default_inventory_uom(item)
	inv_factor = flt(conversion_factor(item, inv_uom), 6) or 1.0
	for b in bins:
		b["display_actual_qty"] = flt(b["actual_qty"] / inv_factor, 4)
		b["display_reserved_qty"] = flt(b["reserved_qty"] / inv_factor, 4)
	expiry_date = None
	if batch_no and frappe.db.exists("Batch", batch_no):
		expiry_date = frappe.db.get_value("Batch", batch_no, "expiry_date")
		expiry_date = str(expiry_date) if expiry_date else None
	if qr_info and qr_info.get("expiry_date") and not expiry_date:
		expiry_date = str(qr_info["expiry_date"])

	return {
		"kind": "item",
		"scan_source": scan_source,
		"matched_code": matched_code,
		"matched_uom": matched_uom or "",
		"item_code": item.name,
		"item_name": item.item_name or item.name,
		"item_group": item.item_group or "",
		"stock_uom": item.stock_uom,
		"default_inventory_uom": inv_uom,
		"display_uom": inv_uom,
		"display_conversion_factor": inv_factor,
		"display_total_qty": flt(total_qty / inv_factor, 4),
		"batch_no": batch_no or None,
		"expiry_date": expiry_date,
		"serial_no": serial_no or None,
		"qr_info": qr_info,
		"total_qty": total_qty,
		"bins": bins,
		"uoms": _item_uoms(item),
		"barcodes": _item_barcodes(item),
	}


def _resolve_warehouse_item_uoms(item_codes):
	item_meta = {}
	if not item_codes:
		return item_meta
	has_col = getattr(frappe.db, "has_column", None)
	extra_fields = [f for f in _INVENTORY_UOM_FIELDS if has_col and has_col("Item", f)]
	for row in frappe.get_all(
		"Item",
		filters={"name": ("in", item_codes)},
		fields=["name", "item_name", "stock_uom", *extra_fields],
		limit_page_length=0,
	):
		item_meta[row.name] = row

	factors_by_item = {}
	for row in frappe.get_all(
		"UOM Conversion Detail",
		filters={"parent": ("in", item_codes), "parenttype": "Item"},
		fields=["parent", "uom", "conversion_factor"],
		limit_page_length=0,
	):
		if row.uom and flt(row.conversion_factor) > 0:
			factors_by_item.setdefault(row.parent, {})[row.uom] = flt(row.conversion_factor, 6)

	for code, meta in item_meta.items():
		stock_uom = meta.get("stock_uom") or ""
		factors = factors_by_item.get(code, {})
		display_uom = stock_uom
		display_factor = 1.0
		for field in _INVENTORY_UOM_FIELDS:
			candidate = meta.get(field)
			if not candidate:
				continue
			if candidate == stock_uom:
				display_uom = stock_uom
				display_factor = 1.0
				break
			if candidate in factors:
				display_uom = candidate
				display_factor = factors[candidate]
				break
		meta["display_uom"] = display_uom
		meta["display_conversion_factor"] = display_factor
	return item_meta


def _build_warehouse_payload(wh):
	bins = frappe.get_all(
		"Bin",
		filters={"warehouse": wh.name, "actual_qty": ("!=", 0)},
		fields=["item_code", "actual_qty", "reserved_qty"],
		order_by="actual_qty desc, item_code asc",
		limit_page_length=100,
	)
	item_meta = _resolve_warehouse_item_uoms([b.item_code for b in bins])

	items = []
	for b in bins:
		meta = item_meta.get(b.item_code, {})
		stock_uom = meta.get("stock_uom") or ""
		display_uom = meta.get("display_uom") or stock_uom
		factor = flt(meta.get("display_conversion_factor"), 6) or 1.0
		actual_qty = flt(b.actual_qty, 4)
		reserved_qty = flt(b.reserved_qty, 4)
		items.append(
			{
				"item_code": b.item_code,
				"item_name": meta.get("item_name") or b.item_code,
				"stock_uom": stock_uom,
				"display_uom": display_uom,
				"display_conversion_factor": factor,
				"actual_qty": actual_qty,
				"reserved_qty": reserved_qty,
				"display_actual_qty": flt(actual_qty / factor, 4),
				"display_reserved_qty": flt(reserved_qty / factor, 4),
			}
		)
	return {
		"kind": "warehouse",
		"warehouse": wh.name,
		"warehouse_name": wh.warehouse_name or wh.name,
		"company": wh.company or "",
		"parent_warehouse": wh.parent_warehouse or "",
		"item_count": len(items),
		"items": items,
	}


@frappe.whitelist(methods=["GET"])
def lookup(code, company=None):
	"""Resolve any scanned QR/barcode/SKU/warehouse into a read-only stock & location summary."""
	_require_inquiry_access()
	code = str(code or "").strip()
	if not code or len(code) > 500:
		frappe.throw(_("Scan atau ketik kode barcode, QR, SKU, atau gudang/rak."))

	# 1. Product QR Serial (Unit or Mother)
	qr = _find_product_qr(code)
	if qr:
		item = frappe.get_doc("Item", qr["item_code"])
		item.check_permission("read")
		qr_info = {
			"name": qr.get("name"),
			"label_type": qr.get("label_type") or "Unit",
			"status": qr.get("status") or "Active",
			"uom": qr.get("uom") or "",
			"conversion_factor": flt(qr.get("conversion_factor")) if qr.get("conversion_factor") else None,
			"child_uom": qr.get("child_uom") or "",
			"child_qty": cint(qr.get("child_qty")) if qr.get("label_type") == "Mother" else None,
			"issued_child_qty": cint(qr.get("issued_child_qty")) if qr.get("label_type") == "Mother" else None,
			"remaining_child_qty": cint(qr.get("remaining_child_qty")) if qr.get("label_type") == "Mother" else None,
			"parent_serial": qr.get("parent_serial"),
			"child_number": cint(qr.get("child_number")) if qr.get("parent_serial") else None,
			"receipt_date": str(qr.get("receipt_date")) if qr.get("receipt_date") else None,
			"expiry_date": str(qr.get("expiry_date")) if qr.get("expiry_date") else None,
		}
		return _build_item_payload(
			item,
			scan_source="Barcode Parent" if qr_info["label_type"] == "Mother" else "Product QR",
			matched_code=qr.get("qr_value") or code,
			matched_uom=qr_info["uom"],
			batch_no=qr.get("batch_no"),
			serial_no=qr.get("serial_no"),
			qr_info=qr_info,
			company=company,
		)

	# 2. Native ERPNext barcode / batch / serial / warehouse scan
	scanned = scan_barcode(code, ctx={"company": company} if company else None)
	if scanned:
		if scanned.get("warehouse"):
			wh = _find_warehouse(scanned["warehouse"], company=company)
			if wh:
				return _build_warehouse_payload(wh)
		if scanned.get("item_code"):
			item = frappe.get_doc("Item", scanned["item_code"])
			item.check_permission("read")
			matched_uom = scanned.get("uom") or ""
			if not matched_uom and scanned.get("barcode"):
				hit = next(
					(b for b in (item.get("barcodes") or []) if (b.barcode or "").strip() == scanned["barcode"]),
					None,
				)
				if hit and hit.uom:
					matched_uom = hit.uom
			source = (
				"Batch"
				if scanned.get("batch_no") and not scanned.get("barcode")
				else "Serial No"
				if scanned.get("serial_no")
				else "Barcode Item"
			)
			return _build_item_payload(
				item,
				scan_source=source,
				matched_code=scanned.get("barcode") or scanned.get("batch_no") or scanned.get("serial_no") or code,
				matched_uom=matched_uom,
				batch_no=scanned.get("batch_no"),
				serial_no=scanned.get("serial_no"),
				company=company,
			)

	# 3. Warehouse / Rack QR by name or warehouse_name
	wh = _find_warehouse(code, company=company)
	if wh:
		return _build_warehouse_payload(wh)

	# 4. Direct Item Code lookup (handy when typing SKU manually)
	if frappe.has_permission("Item", "read") and frappe.db.exists("Item", {"name": code, "disabled": 0}):
		item = frappe.get_doc("Item", code)
		item.check_permission("read")
		return _build_item_payload(
			item,
			scan_source="Kode Item",
			matched_code=item.name,
			company=company,
		)

	frappe.throw(_("Kode {0} tidak ditemukan pada Item, Barcode, Product QR, maupun Gudang/Rak.").format(frappe.bold(code)))


@frappe.whitelist(methods=["GET"])
def get_dashboard_counts(company=None):
	"""Return lightweight pending task counts for Odoo-style WMS home tile badges."""
	counts = {"pending_transfers": 0, "pending_picks": 0, "pending_receipts": 0, "pending_packings": 0}
	base_company = {"company": company} if company else {}

	if frappe.has_permission("Material Request", "read"):
		mr_transfer_filters = {
			"docstatus": 1,
			"material_request_type": "Material Transfer",
			"status": ("in", ["Pending", "Partially Ordered", "Partially Received"]),
			**base_company,
		}
		counts["pending_transfers"] = len(
			frappe.get_list("Material Request", filters=mr_transfer_filters, pluck="name", limit_page_length=100)
		)

	if frappe.has_permission("Pick List", "read"):
		pick_filters = {"docstatus": 0, **base_company}
		counts["pending_picks"] = len(
			frappe.get_list("Pick List", filters=pick_filters, pluck="name", limit_page_length=100)
		)

	if frappe.db.exists("DocType", "Warehouse Packing List"):
		if frappe.has_permission("Warehouse Packing List", "read"):
			counts["pending_packings"] = len(
				frappe.get_list(
					"Warehouse Packing List",
					filters={"docstatus": 0, **base_company},
					pluck="name",
					limit_page_length=100,
				)
			)
	elif frappe.has_permission("Delivery Note", "read") and frappe.has_permission("Packing Slip", "read"):
		draft_dns = frappe.get_list(
			"Delivery Note",
			filters={"docstatus": 0, "is_return": 0, **base_company},
			pluck="name",
			limit_page_length=100,
		)
		if draft_dns:
			unpacked_parents = {
				r.parent
				for r in frappe.get_all(
					"Delivery Note Item",
					filters={"parent": ("in", draft_dns)},
					fields=["parent", "qty", "packed_qty"],
					limit_page_length=0,
				)
				if flt(r.qty) - flt(r.packed_qty) > 1e-6
			}
			counts["pending_packings"] = len(unpacked_parents)

	if frappe.has_permission("Purchase Order", "read"):
		po_filters = {
			"docstatus": 1,
			"status": ("in", ["To Receive and Bill", "To Receive"]),
			**base_company,
		}
		counts["pending_receipts"] = len(
			frappe.get_list("Purchase Order", filters=po_filters, pluck="name", limit_page_length=100)
		)

	return counts


@frappe.whitelist(methods=["GET"])
def list_check_docs(company=None, query=""):
	"""Read-only list of open Material Requests for crew pick-checking (no ERPNext writes)."""
	if not frappe.has_permission("Material Request", "read"):
		frappe.throw(_("Tidak ada izin membaca Material Request."), frappe.PermissionError)

	filters = {
		"docstatus": 1,
		"material_request_type": ("in", ["Material Transfer", "Material Issue"]),
		"status": ("not in", ["Transferred", "Issued", "Cancelled", "Stopped"]),
	}
	if company:
		filters["company"] = company

	rows = frappe.get_list(
		"Material Request",
		filters=filters,
		fields=[
			"name",
			"material_request_type",
			"status",
			"company",
			"schedule_date",
			"set_from_warehouse",
			"set_warehouse",
		],
		order_by="modified desc",
		limit_page_length=100,
	)
	q = str(query or "").strip().lower()
	if q:
		rows = [
			r
			for r in rows
			if q in (r.name or "").lower()
			or q in (r.set_from_warehouse or "").lower()
			or q in (r.set_warehouse or "").lower()
			or q in (r.material_request_type or "").lower()
		]
	if not rows:
		return []

	mr_names = [r.name for r in rows]
	counts_by_mr = {}
	for row in frappe.get_all(
		"Material Request Item",
		filters={"parent": ("in", mr_names)},
		fields=["parent"],
		limit_page_length=0,
	):
		counts_by_mr[row.parent] = counts_by_mr.get(row.parent, 0) + 1

	return [
		{
			"name": r.name,
			"material_request_type": r.material_request_type or "",
			"status": r.status or "",
			"company": r.company or "",
			"schedule_date": str(r.schedule_date) if r.schedule_date else "",
			"from_warehouse": r.set_from_warehouse or "",
			"to_warehouse": r.set_warehouse or "",
			"item_count": counts_by_mr.get(r.name, 0),
		}
		for r in rows
	]


@frappe.whitelist(methods=["GET"])
def get_check_items(mr_name):
	"""Read-only item checklist for a submitted Material Request (never edits any document)."""
	if not frappe.has_permission("Material Request", "read"):
		frappe.throw(_("Tidak ada izin membaca Material Request."), frappe.PermissionError)
	mr_name = str(mr_name or "").strip()
	if not mr_name or not frappe.db.exists("Material Request", mr_name):
		frappe.throw(_("Material Request {0} tidak ditemukan.").format(frappe.bold(mr_name or "")))
	doc = frappe.get_doc("Material Request", mr_name)
	doc.check_permission("read")
	if doc.docstatus != 1:
		frappe.throw(_("Pilih Material Request yang sudah disubmit."))
	if doc.status in ("Transferred", "Issued", "Cancelled", "Stopped"):
		frappe.throw(_("Material Request {0} sudah selesai atau dibatalkan.").format(frappe.bold(doc.name)))

	items = []
	for row in doc.get("items") or []:
		cf = flt(row.conversion_factor) or 1.0
		total_qty = flt(row.qty, 6)
		ordered_qty = flt(row.ordered_qty, 6)
		remaining_qty = flt(max(0.0, total_qty - ordered_qty), 6)
		if remaining_qty <= 0:
			continue
		items.append(
			{
				"row_name": row.name,
				"idx": cint(row.idx),
				"item_code": row.item_code,
				"item_name": row.item_name or row.item_code,
				"qty": remaining_qty,
				"uom": row.uom or row.stock_uom,
				"stock_uom": row.stock_uom or row.uom,
				"conversion_factor": cf,
				"stock_qty": flt(remaining_qty * cf, 6),
				"from_warehouse": row.from_warehouse or doc.set_from_warehouse or "",
				"to_warehouse": row.warehouse or doc.set_warehouse or "",
			}
		)

	return {
		"name": doc.name,
		"material_request_type": doc.material_request_type or "",
		"status": doc.status or "",
		"company": doc.company or "",
		"schedule_date": str(doc.schedule_date) if doc.schedule_date else "",
		"from_warehouse": doc.set_from_warehouse or "",
		"to_warehouse": doc.set_warehouse or "",
		"items": items,
	}


@frappe.whitelist(methods=["GET"])
def lookup_check_item(code, company=None):
	"""Read-only product lookup (Mother/Unit QR + Item Barcode UOM) for Ambil Barang checklist."""
	if not frappe.has_permission("Item", "read"):
		frappe.throw(_("Tidak ada izin membaca data Item."), frappe.PermissionError)
	from wms_app.wms_app.stock_entry_scan import resolve_item

	return resolve_item(code, company)
