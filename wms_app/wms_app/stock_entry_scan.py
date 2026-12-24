"""Permission-aware Stock Entry PWA API using ERPNext's native scan resolver."""

import json
import math
import re

import frappe
from frappe import _
from frappe.utils import flt, nowdate

from erpnext.stock.utils import scan_barcode, get_stock_balance
from wms_app.wms_app.scan_history import record_stock_history
from erpnext.stock.doctype.batch.batch import get_batch_qty

from wms_app.wms_app.scan_uom import conversion_factor as _conversion_factor
from wms_app.wms_app.scan_uom import (
	default_inventory_uom,
	find_product_qr,
	is_product_qr_pattern,
	mark_mother_labels_empty,
)
from wms_app.wms_app.stock_entry_source import (
	allowed_sources,
	guide_rows,
	list_source_names,
	make_source_doc,
	source_context,
)


PURPOSES = (
	"Material Receipt",
	"Material Issue",
	"Material Transfer",
	"Material Transfer for Manufacture",
	"Material Consumption for Manufacture",
	"Manufacture",
	"Repack",
	"Send to Subcontractor",
	"Disassemble",
	"Receive from Customer",
	"Return Raw Material to Customer",
	"Subcontracting Delivery",
	"Subcontracting Return",
)

SOURCE_WAREHOUSE_PURPOSES = {
	"Material Issue", "Material Transfer", "Send to Subcontractor",
	"Material Transfer for Manufacture", "Material Consumption for Manufacture",
	"Return Raw Material to Customer", "Subcontracting Delivery",
}
TARGET_WAREHOUSE_PURPOSES = {
	"Material Receipt", "Material Transfer", "Send to Subcontractor",
	"Material Transfer for Manufacture", "Receive from Customer", "Subcontracting Return",
}
MANUAL_PURPOSES = {"Material Receipt", "Material Issue", "Material Transfer", "Repack"}
OUTBOUND_CONSUME_PURPOSES = {
	"Material Issue",
	"Material Consumption for Manufacture",
	"Send to Subcontractor",
	"Subcontracting Delivery",
	"Return Raw Material to Customer",
}


def _require_stock_entry_access():
	if not frappe.has_permission("Stock Entry", "create"):
		frappe.throw(_("You do not have permission to create Stock Entries."), frappe.PermissionError)
	if not frappe.has_permission("Stock Entry", "submit"):
		frappe.throw(_("You do not have permission to submit Stock Entries."), frappe.PermissionError)


def _get_item(item_code):
	if not item_code or not frappe.db.exists("Item", item_code):
		frappe.throw(_("Item {0} was not found.").format(frappe.bold(item_code or "")))
	item = frappe.get_doc("Item", item_code)
	item.check_permission("read")
	if (
		item.disabled
		or not item.is_stock_item
		or (
			item.end_of_life
			and "1900-01-01" <= str(item.end_of_life) <= nowdate()
		)
	):
		frappe.throw(_("Item {0} is inactive or is not a stock item.").format(frappe.bold(item.name)))
	return item


def _check_warehouse(name, company):
	if not name or not frappe.db.exists(
		"Warehouse", {"name": name, "company": company, "is_group": 0, "disabled": 0}
	):
		frappe.throw(_("Select an active warehouse for this company."))
	frappe.get_doc("Warehouse", name).check_permission("read")


def _rack_warehouse_name(code, company):
	"""Resolve a rack QR (Warehouse name or warehouse_name) to its document ID."""
	if frappe.db.exists("Warehouse", code):
		_check_warehouse(code, company)
		return code
	filters = {"warehouse_name": code, "disabled": 0, "is_group": 0}
	if company:
		filters["company"] = company
	matches = frappe.get_list("Warehouse", filters=filters, fields=["name"], limit_page_length=2)
	if len(matches) > 1:
		frappe.throw(_("Rack QR {0} matches more than one warehouse. Select a company.").format(frappe.bold(code)))
	if matches:
		_check_warehouse(matches[0].name, company)
		return matches[0].name
	return None


def _find_product_label(code):
	"""Resolve the complete Product QR value without splitting Item or Batch codes."""
	return find_product_qr(code)


def _idempotency_get(prefix, request_key, doctype, expected_docstatus):
	if not request_key:
		return None
	if not isinstance(request_key, str) or not re.fullmatch(r"[A-Za-z0-9_-]{8,64}", request_key):
		frappe.throw(_("Invalid request key."))
	cache_fn = getattr(frappe, "cache", None)
	if not cache_fn:
		return None
	try:
		key = f"wms:{prefix}:{frappe.session.user}:{request_key}"
		existing = cache_fn().get_value(key)
		if existing and frappe.db.get_value(doctype, existing, "docstatus") == expected_docstatus:
			return existing
	except Exception:
		return None
	return None


def _idempotency_set(prefix, request_key, doc_name):
	if not request_key:
		return
	cache_fn = getattr(frappe, "cache", None)
	if not cache_fn:
		return
	try:
		key = f"wms:{prefix}:{frappe.session.user}:{request_key}"
		cache_fn().set_value(key, doc_name, expires_in_sec=900)
	except Exception:
		pass


def _item_uom_factor(item, uom):
	"""Return item's conversion factor for uom, or 0 if uom is not configured on item."""
	if not uom:
		return 0.0
	if uom == item.stock_uom:
		return 1.0
	return next((flt(row.conversion_factor) for row in (item.uoms or []) if row.uom == uom and flt(row.conversion_factor) > 0), 0.0)


def _resolve_label_uom_qty(item, label):
	"""Resolve UOM, conversion_factor, scan_qty, and explicit_uom for a Product QR Serial."""
	label_type = (label.get("label_type") or "Unit").strip()
	status = (label.get("status") or ("Sealed" if label_type == "Mother" else "Active")).strip()

	if label_type == "Mother":
		child_qty = int(label.get("child_qty") or 0)
		remaining_qty = label.get("remaining_child_qty")
		remaining_qty = child_qty if remaining_qty is None else int(remaining_qty)
		if status == "Empty" or (child_qty > 0 and remaining_qty <= 0):
			frappe.throw(_("Barcode Parent {0} sudah habis (Empty).").format(frappe.bold(label.get("qr_value") or "")))

		label_uom = (label.get("uom") or "").strip()
		label_cf = flt(label.get("conversion_factor"))
		child_uom = (label.get("child_uom") or "").strip()
		child_cf = flt(label.get("child_conversion_factor"))
		is_partial = status == "Partial" or (child_qty > 0 and remaining_qty < child_qty)

		if not is_partial:
			item_cf = _item_uom_factor(item, label_uom)
			if item_cf > 0 and (label_cf <= 0 or abs(item_cf - label_cf) <= 1e-4):
				return label_uom, item_cf, 1.0, True
			child_item_cf = _item_uom_factor(item, child_uom)
			if child_qty > 0 and child_item_cf > 0 and (child_cf <= 0 or abs(child_item_cf - child_cf) <= 1e-4):
				return child_uom, child_item_cf, float(child_qty), True
			total_stock = label_cf if label_cf > 0 else (flt(child_qty * child_cf, 6) if child_qty > 0 and child_cf > 0 else 1.0)
			return item.stock_uom, 1.0, flt(total_stock, 6), True

		child_item_cf = _item_uom_factor(item, child_uom)
		if remaining_qty > 0 and child_item_cf > 0 and (child_cf <= 0 or abs(child_item_cf - child_cf) <= 1e-4):
			return child_uom, child_item_cf, float(remaining_qty), True
		rem_stock = flt(remaining_qty * (child_cf if child_cf > 0 else 1.0), 6)
		return item.stock_uom, 1.0, max(rem_stock, 0.000001), True

	label_uom = (label.get("uom") or "").strip()
	item_cf = _item_uom_factor(item, label_uom)
	if item_cf > 0:
		return label_uom, item_cf, 1.0, True
	uom = default_inventory_uom(item)
	return uom, _conversion_factor(item, uom), 1.0, False


def _validate_label_scans(row, item, batch_no, seen_labels):
	"""Reject reused or empty QR labels within this Stock Entry before posting stock."""
	labels = row.get("qr_values")
	if labels is None:
		return
	if not isinstance(labels, list) or len(labels) > 10000:
		frappe.throw(_("Invalid scanned QR list."))
	if labels and not frappe.has_permission("Product QR Serial", "read"):
		frappe.throw(_("You do not have permission to read Product QR labels."), frappe.PermissionError)
	for code in labels:
		if not isinstance(code, str) or not code or len(code) > 500 or code != code.strip():
			frappe.throw(_("Invalid scanned QR value."))
		if code in seen_labels:
			frappe.throw(_("QR {0} sudah discan lebih dari sekali pada transaksi ini.").format(frappe.bold(code)))
		label = _find_product_label(code)
		if not label:
			frappe.throw(_("QR {0} belum terdaftar di sistem.").format(frappe.bold(code)))
		if label.get("label_type") == "Mother" and (
			label.get("status") == "Empty"
			or (int(label.get("child_qty") or 0) > 0 and label.get("remaining_child_qty") is not None and int(label.get("remaining_child_qty")) <= 0)
		):
			frappe.throw(_("Barcode Parent {0} sudah habis (Empty).").format(frappe.bold(code)))
		if label["item_code"] != item.name or (label["batch_no"] or "") != batch_no:
			frappe.throw(_("QR {0} tidak cocok dengan Item dan Batch yang dipilih.").format(frappe.bold(code)))
		seen_labels.add(code)


@frappe.whitelist(methods=["GET"])
def get_setup():
	_require_stock_entry_access()
	companies = frappe.get_list("Company", fields=["name"], order_by="name asc", limit_page_length=0)
	warehouses = frappe.get_list(
		"Warehouse", filters={"is_group": 0, "disabled": 0},
		fields=["name", "company"], order_by="name asc", limit_page_length=0,
	)
	return {
		"companies": [row.name for row in companies],
		"warehouses": warehouses,
		"default_company": frappe.defaults.get_user_default("Company"),
		"purposes": list(PURPOSES),
		"sources": {
			purpose: [source for source in allowed_sources(purpose)
				if frappe.has_permission(
					"Stock Entry" if source in ("Transit Entry", "Source Stock Entry")
					else "Batch" if source == "Expired Batches"
					else "Subcontracting Inward Order" if source.startswith("Subcontracting Inward Order")
					else source,
					"read",
				)]
			for purpose in PURPOSES
		},
	}


@frappe.whitelist(methods=["GET"])
def list_sources(source_type, company=None, purpose=None, query=""):
	_require_stock_entry_access()
	if purpose and purpose not in PURPOSES:
		frappe.throw(_("Unsupported Stock Entry purpose."))
	if company:
		frappe.get_doc("Company", company).check_permission("read")
	return list_source_names(source_type, company, purpose, query, details=True)


@frappe.whitelist(methods=["GET"])
def get_source_items(source_type, company=None, purpose=None, source_name=None, options=None):
	_require_stock_entry_access()
	company, purpose = source_context(source_type, source_name, company, purpose)
	if purpose not in PURPOSES:
		frappe.throw(_("Unsupported Stock Entry purpose."))
	if not company:
		frappe.throw(_("Select a company."))
	frappe.get_doc("Company", company).check_permission("read")
	doc = make_source_doc(source_type, source_name, company, purpose, options)
	def common_warehouse(field):
		values = {row.get(field) for row in doc.items if row.get(field)}
		return values.pop() if len(values) == 1 else ""
	return {
		"items": guide_rows(doc),
		"company": company,
		"purpose": purpose,
		"from_warehouse": doc.from_warehouse or common_warehouse("s_warehouse"),
		"to_warehouse": doc.to_warehouse or common_warehouse("t_warehouse"),
	}


@frappe.whitelist(methods=["GET"])
def lookup_item(code, company=None):
	"""Resolve Product QR labels and native ERPNext scan values."""
	_require_stock_entry_access()
	return resolve_item(code, company)


def resolve_item(code, company=None):
	"""Shared scan resolver; callers enforce their document permissions."""
	code = str(code or "").strip()
	if not code or len(code) > 500:
		frappe.throw(_("Scan a valid barcode, serial, batch, or warehouse code."))
	label = _find_product_label(code)
	if label:
		item = _get_item(label["item_code"])
		batch = label["batch_no"] or ""
		if batch and (not item.has_batch_no or frappe.db.get_value("Batch", batch, "item") != item.name):
			frappe.throw(_("Batch pada QR tidak cocok dengan pengaturan stok Item ini."))
		if item.has_batch_no and not batch:
			frappe.throw(_("Item ini memerlukan Batch, tetapi QR tidak memiliki Batch (NOBATCH)."))
		uom, cf, scan_qty, explicit_uom = _resolve_label_uom_qty(item, label)
		label_type = (label.get("label_type") or "Unit").strip()
		return {
			"item_code": item.name,
			"item_name": item.item_name,
			"stock_uom": item.stock_uom,
			"uom": uom,
			"conversion_factor": cf,
			"scan_qty": scan_qty,
			"explicit_uom": explicit_uom,
			"label_type": label_type,
			"mother_status": label.get("status") if label_type == "Mother" else "",
			"child_uom": label.get("child_uom") or "",
			"child_qty": label.get("child_qty"),
			"child_conversion_factor": flt(label.get("child_conversion_factor")),
			"remaining_child_qty": label.get("remaining_child_qty"),
			"barcode": "",
			"serial_no": "",
			"batch_no": batch,
			"has_serial_no": bool(item.has_serial_no),
			"has_batch_no": bool(item.has_batch_no),
			"qr_value": label["qr_value"],
			"product_serial": label["serial_no"],
		}
	if is_product_qr_pattern(code) and frappe.db.exists("DocType", "Product QR Serial"):
		if not frappe.has_permission("Product QR Serial", "read"):
			frappe.throw(_("Anda tidak memiliki izin membaca label Product QR."), frappe.PermissionError)
		frappe.throw(_("QR {0} tidak terdaftar sebagai label Product QR.").format(frappe.bold(code)))
	result = scan_barcode(code, ctx={"company": company} if company else None)
	if not result:
		if warehouse := _rack_warehouse_name(code, company):
			return {"warehouse": warehouse}
		frappe.throw(_("Barcode atau QR tidak terdaftar di sistem."))
	if result.get("warehouse"):
		warehouse = result["warehouse"]
		_check_warehouse(warehouse, company)
		return {"warehouse": warehouse}

	item = _get_item(result.get("item_code"))
	barcode_uom = (result.get("uom") or "").strip()
	barcode_cf = _item_uom_factor(item, barcode_uom)
	if barcode_cf > 0:
		uom, cf, explicit_uom = barcode_uom, barcode_cf, True
	else:
		uom = default_inventory_uom(item)
		cf, explicit_uom = _conversion_factor(item, uom), False
	return {
		"item_code": item.name,
		"item_name": item.item_name,
		"stock_uom": item.stock_uom,
		"uom": uom,
		"conversion_factor": cf,
		"scan_qty": 1.0,
		"explicit_uom": explicit_uom,
		"label_type": "Barcode" if result.get("barcode") else "Unit",
		"barcode": result.get("barcode") or "",
		"serial_no": result.get("serial_no") or "",
		"batch_no": result.get("batch_no") or "",
		"has_serial_no": bool(item.has_serial_no),
		"has_batch_no": bool(item.has_batch_no),
	}


def verified_rack(code, company, expected=None):
	"""Validate a rack QR against its company and the canonical Warehouse ID."""
	code = str(code or "").strip()
	if not code or len(code) > 500:
		frappe.throw(_("Scan QR gudang terlebih dahulu sebelum scan barang."))
	warehouse = _rack_warehouse_name(code, company)
	if not warehouse:
		frappe.throw(_("QR gudang {0} tidak cocok dengan gudang yang aktif.").format(frappe.bold(code)))
	if expected and warehouse != expected:
		frappe.throw(_("Gudang yang discan ({0}) tidak cocok dengan gudang dokumen ({1}).").format(
			frappe.bold(warehouse), frappe.bold(expected)
		))
	return warehouse


def assert_source_stock(item_code, warehouse, company, stock_qty, batch_no=None, serial_no=None):
	"""Reject a physical pick from the wrong rack before counting or submitting."""
	_check_warehouse(warehouse, company)
	item = _get_item(item_code)
	stock_qty = flt(stock_qty)
	if not math.isfinite(stock_qty) or stock_qty <= 0 or stock_qty > 1000000000:
		frappe.throw(_("Jumlah stok yang diminta tidak valid."))
	if item.has_batch_no:
		if not batch_no or frappe.db.get_value("Batch", batch_no, "item") != item_code:
			frappe.throw(_("Scan Batch yang valid untuk item ini sebelum mengambil stok."))
		available = flt(get_batch_qty(batch_no=batch_no, warehouse=warehouse, item_code=item_code,
			for_stock_levels=True, ignore_reserved_stock=True))
	else:
		available = flt(get_stock_balance(item_code, warehouse))
	if serial_no:
		serial = frappe.db.get_value("Serial No", serial_no, ["item_code", "warehouse", "batch_no"], as_dict=True)
		if not serial or serial.item_code != item_code or serial.warehouse != warehouse or (batch_no and serial.batch_no != batch_no):
			frappe.throw(_("Serial No {0} tidak berada di gudang {1} untuk item dan batch ini.").format(serial_no, warehouse))
	if available <= 0 or stock_qty > available + 0.000001:
		frappe.throw(_("Stok {0} (Batch {1}) di gudang {2} hanya {3} {4}; scan membutuhkan {5} {4}.").format(
			item_code, batch_no or "-", warehouse, available, item.stock_uom, stock_qty))
	return available


def validate_source_code(code, company, warehouse, stock_qty):
	item = resolve_item(code, company)
	if item.get("warehouse"):
		frappe.throw(_("Scan label barang, bukan QR gudang."))
	available = assert_source_stock(item["item_code"], warehouse, company, stock_qty, item.get("batch_no"), item.get("serial_no"))
	return {"available_stock_qty": available, "warehouse": warehouse}


@frappe.whitelist(methods=["GET"])
def validate_source_scan(code, company, warehouse, stock_qty):
	_require_stock_entry_access()
	return validate_source_code(code, company, warehouse, stock_qty)


def _submit_source_entry(purpose, company, items, source_type, source_name, options, from_warehouse, to_warehouse):
	"""Submit verified scan quantities while locking the source document to prevent concurrent double-transfers."""
	doc = make_source_doc(source_type, source_name, company, purpose, options, lock=True)
	if doc.from_warehouse and from_warehouse and doc.from_warehouse != from_warehouse:
		frappe.throw(_("Source warehouse differs from the source document."))
	if doc.to_warehouse and to_warehouse and doc.to_warehouse != to_warehouse:
		frappe.throw(_("Target warehouse differs from the source document."))
	if from_warehouse:
		_check_warehouse(from_warehouse, company)
		doc.from_warehouse = from_warehouse
	if to_warehouse:
		_check_warehouse(to_warehouse, company)
		doc.to_warehouse = to_warehouse
	source_rows = list(doc.items)
	if not source_rows:
		frappe.throw(_("Dokumen sumber sudah selesai diproses di perangkat lain. Muat ulang terlebih dahulu."))
	doc.set("items", [])
	totals = [0.0] * len(source_rows)
	seen_serials = set()
	seen_labels = set()
	consumed_qrs = []
	source_totals = {}
	for scan in items:
		if not isinstance(scan, dict):
			frappe.throw(_("Invalid scanned item row."))
		try:
			index = int(scan.get("guide_key"))
		except (TypeError, ValueError):
			frappe.throw(_("Scanned item has no source row."))
		if index < 0 or index >= len(source_rows) or str(index) != str(scan.get("guide_key")):
			frappe.throw(_("Dokumen sumber sudah berubah di perangkat lain. Muat ulang terlebih dahulu."))
		mapped = source_rows[index]
		item = _get_item(scan.get("item_code"))
		if item.name != mapped.item_code:
			frappe.throw(_("Dokumen sumber sudah berubah di perangkat lain. Muat ulang terlebih dahulu."))
		uom = str(mapped.uom)
		if scan.get("uom") != uom:
			frappe.throw(_("Scanned UOM must match the source row UOM for {0}.").format(item.name))
		factor = _conversion_factor(item, uom)
		qty = flt(scan.get("qty"))
		if not math.isfinite(qty) or qty <= 0:
			frappe.throw(_("Scanned quantity must be positive."))
		totals[index] += qty * factor
		if totals[index] > flt(mapped.qty) * flt(mapped.conversion_factor) + 0.000001:
			frappe.throw(_("Sisa jumlah untuk {0} pada dokumen sumber sudah berkurang di perangkat lain. Muat ulang terlebih dahulu.").format(item.name))

		need_source, need_target = _source_row_warehouse_roles(purpose, mapped)
		source = verified_rack(scan.get("source_rack_code"), company, mapped.s_warehouse or doc.from_warehouse) if need_source else None
		target = verified_rack(scan.get("target_rack_code"), company, mapped.t_warehouse or doc.to_warehouse) if need_target else None
		if (need_source and scan.get("s_warehouse") != source) or (need_target and scan.get("t_warehouse") != target):
			frappe.throw(_("Scanned rack does not match the scanned item warehouses."))
		if need_source and need_target and source == target:
			frappe.throw(_("Source and target racks must be different."))
		if need_source and source:
			_check_warehouse(source, company)
		if need_target and target:
			_check_warehouse(target, company)
		if (need_source and not source) or (need_target and not target):
			frappe.throw(_("Select warehouses for every scanned item."))
		if source and target and source == target and purpose not in ("Material Transfer", "Material Transfer for Manufacture"):
			frappe.throw(_("Source and target warehouses must be different."))
		barcode = str(scan.get("barcode") or "").strip()
		if barcode:
			match = next((b for b in item.barcodes if b.barcode == barcode), None)
			if not match:
				frappe.throw(_("Barcode does not match this item."))
		batch = str(scan.get("batch_no") or "").strip()
		if batch and (not item.has_batch_no or frappe.db.get_value("Batch", batch, "item") != item.name):
			frappe.throw(_("Batch does not belong to the source item."))
		if mapped.batch_no and batch != mapped.batch_no:
			frappe.throw(_("Scanned batch differs from the source row."))
		_validate_label_scans(scan, item, batch, seen_labels)
		if scan.get("qr_values") and (purpose in OUTBOUND_CONSUME_PURPOSES or (need_source and not need_target)):
			consumed_qrs.extend(scan.get("qr_values"))
		if need_source:
			key = (item.name, source, batch)
			source_totals[key] = source_totals.get(key, 0) + qty * factor
			assert_source_stock(item.name, source, company, source_totals[key], batch)
		serials = [value.strip() for value in str(scan.get("serial_no") or "").splitlines() if value.strip()]
		if serials and not item.has_serial_no:
			frappe.throw(_("Item {0} does not use serial numbers.").format(item.name))
		for serial in serials:
			if serial in seen_serials or frappe.db.get_value("Serial No", serial, "item_code") != item.name:
				frappe.throw(_("Serial No is duplicate or belongs to another item."))
			seen_serials.add(serial)

		values = mapped.as_dict()
		for field in ("name", "parent", "parentfield", "parenttype", "idx", "docstatus", "creation", "modified", "modified_by", "owner"):
			values.pop(field, None)
		values.update({
			"qty": qty, "uom": uom, "stock_uom": item.stock_uom, "conversion_factor": factor,
			"s_warehouse": source, "t_warehouse": target,
			"barcode": barcode or None, "batch_no": batch or None,
			"serial_no": "\n".join(serials) or None,
			"serial_and_batch_bundle": None,
			"use_serial_batch_fields": 1 if item.has_serial_no or item.has_batch_no else 0,
		})
		doc.append("items", values)
	for index, mapped in enumerate(source_rows):
		if abs(totals[index] - flt(mapped.qty) * flt(mapped.conversion_factor)) > 0.000001:
			frappe.throw(_("Scan all required quantities before submitting the Stock Entry."))
	doc.set_stock_entry_type()
	doc.insert()
	doc.submit()
	if consumed_qrs:
		mark_mother_labels_empty(consumed_qrs)
	record_stock_history(doc, items, source_type, source_name)
	return {"name": doc.name, "docstatus": doc.docstatus}


def _source_row_warehouse_roles(purpose, row):
	"""Return which row warehouses ERPNext expects for this purpose and item role."""
	if purpose in ("Manufacture", "Repack"):
		is_output = bool(row.is_finished_item or row.secondary_item_type or row.valuation_type)
		return (not is_output, is_output)
	if purpose == "Disassemble":
		# Native disassembly rows already mark the warehouse side when sourced from
		# a manufacture entry, Work Order, or BOM.
		is_source_item = bool(row.s_warehouse or row.is_finished_item or row.secondary_item_type or row.valuation_type)
		return is_source_item, not is_source_item
	return purpose in SOURCE_WAREHOUSE_PURPOSES, purpose in TARGET_WAREHOUSE_PURPOSES


@frappe.whitelist(methods=["POST"])
def submit_entry(purpose, company, items, from_warehouse=None, to_warehouse=None, source_type=None, source_name=None, source_options=None, request_key=None):
	_require_stock_entry_access()
	if existing := _idempotency_get("submit_se", request_key, "Stock Entry", 1):
		return {"name": existing, "docstatus": 1, "deduplicated": True}
	if purpose not in PURPOSES:
		frappe.throw(_("Unsupported Stock Entry purpose."))
	if not frappe.db.exists("Company", company):
		frappe.throw(_("Select a valid company."))
	frappe.get_doc("Company", company).check_permission("read")

	if isinstance(items, str):
		try:
			items = json.loads(items)
		except (TypeError, ValueError):
			frappe.throw(_("Invalid item list."))
	if not isinstance(items, list) or not 0 < len(items) <= 200:
		frappe.throw(_("Add between 1 and 200 item rows."))
	if source_type:
		result = _submit_source_entry(
			purpose, company, items, source_type, source_name, source_options,
			from_warehouse, to_warehouse,
		)
		_idempotency_set("submit_se", request_key, result["name"])
		return result
	if purpose not in MANUAL_PURPOSES:
		frappe.throw(_("Use Get Items From to prepare this Stock Entry purpose."))

	is_repack = purpose == "Repack"
	need_source = is_repack or purpose in SOURCE_WAREHOUSE_PURPOSES
	need_target = is_repack or purpose in TARGET_WAREHOUSE_PURPOSES
	if need_source and from_warehouse:
		_check_warehouse(from_warehouse, company)
	if need_target and to_warehouse:
		_check_warehouse(to_warehouse, company)
	if purpose == "Material Transfer" and from_warehouse and from_warehouse == to_warehouse:
		frappe.throw(_("Source and target warehouses must be different."))

	doc = frappe.new_doc("Stock Entry")
	doc.company = company
	doc.purpose = purpose
	doc.set_stock_entry_type()
	if not doc.stock_entry_type:
		frappe.throw(_("No standard Stock Entry Type exists for {0}.").format(purpose))
	doc.from_warehouse = from_warehouse if (need_source and not is_repack) else None
	doc.to_warehouse = to_warehouse if (need_target and not is_repack) else None
	seen_serials = set()
	seen_labels = set()
	consumed_qrs = []
	source_totals = {}
	repack_source_count = 0
	repack_target_items = set()
	for row in items:
		if not isinstance(row, dict):
			frappe.throw(_("Invalid item row."))
		item = _get_item(row.get("item_code"))
		uom = str(row.get("uom") or default_inventory_uom(item))
		factor = _conversion_factor(item, uom)
		try:
			qty = flt(row.get("qty"))
		except (TypeError, ValueError):
			frappe.throw(_("Invalid quantity for item {0}.").format(frappe.bold(item.name)))
		if not math.isfinite(qty) or qty <= 0 or qty > 1000000000:
			frappe.throw(_("Enter a positive quantity for item {0}.").format(frappe.bold(item.name)))

		if is_repack:
			role = str(row.get("repack_role") or "").strip().lower()
			if not role:
				has_s = bool(row.get("s_warehouse") or row.get("source_rack_code"))
				has_t = bool(row.get("t_warehouse") or row.get("target_rack_code"))
				if has_s and not has_t:
					role = "source"
				elif has_t and not has_s:
					role = "target"
			if role not in ("source", "target"):
				frappe.throw(_("Each Repack row must specify either a source item or a target item."))
			row_need_source = role == "source"
			row_need_target = role == "target"
			source = verified_rack(row.get("source_rack_code") or row.get("s_warehouse"), company) if row_need_source else None
			target = verified_rack(row.get("target_rack_code") or row.get("t_warehouse"), company) if row_need_target else None
			if (row_need_source and row.get("s_warehouse") != source) or (row_need_target and row.get("t_warehouse") != target):
				frappe.throw(_("Scanned rack does not match the scanned item warehouses."))
			if row_need_source:
				_check_warehouse(source, company)
				repack_source_count += 1
			if row_need_target:
				_check_warehouse(target, company)
				repack_target_items.add(item.name)
		else:
			row_need_source = need_source
			row_need_target = need_target
			source = verified_rack(row.get("source_rack_code"), company, doc.from_warehouse) if row_need_source else None
			target = verified_rack(row.get("target_rack_code"), company, doc.to_warehouse) if row_need_target else None
			if (row_need_source and row.get("s_warehouse") != source) or (row_need_target and row.get("t_warehouse") != target):
				frappe.throw(_("Scanned rack does not match the scanned item warehouses."))
			if row_need_source:
				_check_warehouse(source, company)
			if row_need_target:
				_check_warehouse(target, company)
			if source and target and source == target:
				frappe.throw(_("Source and target warehouses must be different."))

		barcode = str(row.get("barcode") or "").strip()
		if barcode:
			matched_barcode = next((b for b in item.barcodes if b.barcode == barcode), None)
			if not matched_barcode:
				frappe.throw(_("Barcode does not belong to item {0}.").format(item.name))
			if matched_barcode.uom and matched_barcode.uom != uom and uom != default_inventory_uom(item):
				frappe.throw(_("Barcode UOM does not match item row UOM."))

		batch_no = str(row.get("batch_no") or "").strip()
		if batch_no and (not item.has_batch_no or frappe.db.get_value("Batch", batch_no, "item") != item.name):
			frappe.throw(_("Batch {0} does not belong to item {1}.").format(batch_no, item.name))
		_validate_label_scans(row, item, batch_no, seen_labels)
		if row.get("qr_values") and (purpose in OUTBOUND_CONSUME_PURPOSES or (row_need_source and not row_need_target)):
			consumed_qrs.extend(row.get("qr_values"))
		if row_need_source:
			key = (item.name, source, batch_no)
			source_totals[key] = source_totals.get(key, 0) + qty * factor
			assert_source_stock(item.name, source, company, source_totals[key], batch_no)
		serials = [value.strip() for value in str(row.get("serial_no") or "").splitlines() if value.strip()]
		if serials and not item.has_serial_no:
			frappe.throw(_("Item {0} does not use serial numbers.").format(item.name))
		for serial in serials:
			if serial in seen_serials or frappe.db.get_value("Serial No", serial, "item_code") != item.name:
				frappe.throw(_("Serial No {0} is duplicate or does not belong to item {1}.").format(serial, item.name))
			seen_serials.add(serial)

		entry_row = {
			"item_code": item.name, "qty": qty, "uom": uom,
			"stock_uom": item.stock_uom, "conversion_factor": factor,
			"s_warehouse": source, "t_warehouse": target,
			"barcode": barcode or None, "batch_no": batch_no or None,
			"serial_no": "\n".join(serials) or None,
			"use_serial_batch_fields": 1 if item.has_serial_no or item.has_batch_no else 0,
		}
		if is_repack:
			entry_row["is_finished_item"] = 1 if row_need_target else 0
		doc.append("items", entry_row)
	if is_repack:
		if repack_source_count < 1 or not repack_target_items:
			frappe.throw(_("Repack requires at least one source item and one target item."))
		if len(repack_target_items) > 1:
			frappe.throw(_("Manual Repack supports one target item type per entry. Use ERPNext Desk for multiple finished goods."))
	doc.insert()
	doc.submit()
	if consumed_qrs:
		mark_mother_labels_empty(consumed_qrs)
	record_stock_history(doc, items)
	_idempotency_set("submit_se", request_key, doc.name)
	return {"name": doc.name, "docstatus": doc.docstatus}
