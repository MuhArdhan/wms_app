"""UOM rules shared by manual scans and Get Items From rows."""

import re

import frappe
from frappe import _
from frappe.utils import cint, flt, now_datetime


def conversion_factor(item, uom):
	if uom == item.stock_uom:
		return 1
	factor = next((flt(row.conversion_factor) for row in item.uoms if row.uom == uom), 0)
	if factor <= 0:
		frappe.throw(_("UOM {0} has no conversion factor for item {1}.").format(uom, item.name))
	return factor


def default_inventory_uom(item):
	"""Prefer the current Item field, then older custom fields, then Stock UOM."""
	fields = (
		"custom_default_inventory_unit_of_measure",
		"custom_default_uom",
		"custom_default_uom_warehouse",
	)
	for field in fields:
		uom = item.get(field)
		if not uom:
			continue
		if uom == item.stock_uom or any(row.uom == uom and flt(row.conversion_factor) > 0 for row in item.uoms):
			return uom
		if field == fields[0]:
			frappe.throw(_("Default Inventory UOM {0} is invalid for item {1}.").format(uom, item.name))
	return item.stock_uom


PRODUCT_QR_CODE_RE = re.compile(r".+-(?:S|M|C)[0-9]+")


def is_product_qr_pattern(code):
	"""Return True if code looks like a Unit (-S), Parent (-M), or Child (-C) Product QR payload."""
	return bool(PRODUCT_QR_CODE_RE.fullmatch(str(code or "").strip()))


def find_product_qr(code):
	"""Shared Product QR Serial lookup honoring read permission."""
	if not frappe.db.exists("DocType", "Product QR Serial") or not frappe.has_permission("Product QR Serial", "read"):
		return None
	from product_qr.api import find_serial

	return find_serial(code)


def validate_product_qr_codes(codes, item_code, batch_no, seen_qr, *, finder=None):
	"""Validate scanned Product QR codes against duplicates, registry, item/batch, and Empty Parent state."""
	if not codes:
		return []
	if not isinstance(codes, list) or len(codes) > 10000:
		frappe.throw(_("Daftar QR hasil scan tidak valid."))
	exists = getattr(frappe.db, "exists", None)
	has_pqr = bool(callable(exists) and exists("DocType", "Product QR Serial"))
	if has_pqr and not frappe.has_permission("Product QR Serial", "read"):
		frappe.throw(_("Anda tidak memiliki izin membaca label Product QR."), frappe.PermissionError)
	lookup = finder or find_product_qr
	clean_codes = []
	for code in codes:
		if not isinstance(code, str) or not code or len(code) > 500 or code != code.strip():
			frappe.throw(_("Nilai QR hasil scan tidak valid."))
		if code in seen_qr:
			frappe.throw(_("QR {0} sudah discan lebih dari sekali pada transaksi ini.").format(frappe.bold(code)))
		if has_pqr:
			label = lookup(code)
			if not label:
				frappe.throw(_("QR {0} belum terdaftar di sistem.").format(frappe.bold(code)))
			if label.get("label_type") == "Mother" and (
				label.get("status") == "Empty"
				or (
					cint(label.get("child_qty")) > 0
					and label.get("remaining_child_qty") is not None
					and cint(label.get("remaining_child_qty")) <= 0
				)
			):
				frappe.throw(_("Barcode Parent {0} sudah habis (Empty).").format(frappe.bold(code)))
			if label.get("item_code") != item_code:
				frappe.throw(
					_("QR {0} tidak cocok dengan Item {1}.").format(frappe.bold(code), frappe.bold(item_code))
				)
			if batch_no and (label.get("batch_no") or "") != batch_no:
				frappe.throw(
					_("QR {0} tidak cocok dengan Batch {1}.").format(frappe.bold(code), frappe.bold(batch_no))
				)
		seen_qr.add(code)
		clean_codes.append(code)
	return clean_codes


def mark_mother_labels_empty(qr_codes):
	"""Transition fully consumed Barcode Parent (Mother) serials to Empty inside the active transaction."""
	unique = sorted({str(c or "").strip() for c in (qr_codes or []) if str(c or "").strip()})
	if not unique:
		return []
	exists = getattr(frappe.db, "exists", None)
	if not callable(exists) or not exists("DocType", "Product QR Serial"):
		return []
	try:
		from product_qr.product_qr.doctype.product_qr_serial.product_qr_serial import (
			allow_mother_state_update,
		)
	except ImportError:
		return []
	names = frappe.get_all(
		"Product QR Serial",
		filters={
			"qr_payload": ("in", unique),
			"label_type": "Mother",
			"status": ("!=", "Empty"),
		},
		pluck="name",
		limit_page_length=0,
	)
	if not names:
		return []
	actor = getattr(getattr(frappe, "session", None), "user", None) or "Administrator"
	now = now_datetime()
	updated = []
	for serial_name in sorted(names):
		frappe.db.get_value("Product QR Serial", serial_name, "status", for_update=True)
		doc = frappe.get_doc("Product QR Serial", serial_name)
		if doc.label_type != "Mother" or doc.status == "Empty":
			continue
		doc.issued_child_qty = cint(doc.child_qty)
		doc.remaining_child_qty = 0
		doc.status = "Empty"
		if not doc.opened_at:
			doc.opened_at = now
		if not doc.opened_by:
			doc.opened_by = actor
		with allow_mother_state_update():
			doc.save(ignore_permissions=True)
		updated.append(doc.name)
	return updated
