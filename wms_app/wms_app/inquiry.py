"""Read-only WMS Inquiry API: inspect Item, Barcode, Product QR (Unit/Mother), or Warehouse/Rack."""

import frappe
from frappe import _
from frappe.utils import cint, flt

from erpnext.stock.utils import scan_barcode
from wms_app.wms_app.scan_uom import default_inventory_uom


def _require_inquiry_access():
	if not (frappe.has_permission("Item", "read") or frappe.has_permission("Warehouse", "read")):
		frappe.throw(_("Tidak ada izin membaca data Item atau Gudang."), frappe.PermissionError)


def _find_product_qr(code):
	if not frappe.db.exists("DocType", "Product QR Serial") or not frappe.has_permission("Product QR Serial", "read"):
		return None
	from product_qr.api import find_serial

	return find_serial(code)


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
		"default_inventory_uom": default_inventory_uom(item),
		"batch_no": batch_no or None,
		"expiry_date": expiry_date,
		"serial_no": serial_no or None,
		"qr_info": qr_info,
		"total_qty": total_qty,
		"bins": bins,
		"uoms": _item_uoms(item),
		"barcodes": _item_barcodes(item),
	}


def _build_warehouse_payload(wh):
	bins = frappe.get_all(
		"Bin",
		filters={"warehouse": wh.name, "actual_qty": ("!=", 0)},
		fields=["item_code", "actual_qty", "reserved_qty"],
		order_by="actual_qty desc, item_code asc",
		limit_page_length=100,
	)
	item_codes = [b.item_code for b in bins]
	item_meta = {}
	if item_codes:
		for row in frappe.get_all(
			"Item",
			filters={"name": ("in", item_codes)},
			fields=["name", "item_name", "stock_uom"],
			limit_page_length=0,
		):
			item_meta[row.name] = row

	items = [
		{
			"item_code": b.item_code,
			"item_name": item_meta.get(b.item_code, {}).get("item_name") or b.item_code,
			"stock_uom": item_meta.get(b.item_code, {}).get("stock_uom") or "",
			"actual_qty": flt(b.actual_qty, 4),
			"reserved_qty": flt(b.reserved_qty, 4),
		}
		for b in bins
	]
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
			scan_source="Product QR Mother" if qr_info["label_type"] == "Mother" else "Product QR",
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
	counts = {"pending_transfers": 0, "pending_picks": 0, "pending_receipts": 0}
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
