"""Read/write Product QR Settings label layouts directly from the WMS App."""

import json

import frappe
from frappe import _
from frappe.utils import cint, flt

DOCTYPE = "Product QR Settings"


def _get_product_qr_settings_module():
	from product_qr.product_qr.doctype.product_qr_settings import product_qr_settings

	return product_qr_settings


@frappe.whitelist(methods=["GET"])
def get_label_settings():
	if frappe.session.user == "Guest":
		frappe.throw(_("Please log in to view label settings."), frappe.PermissionError)
	if not frappe.db.exists("DocType", DOCTYPE):
		return {"available": False, "can_write": False, "layouts": None, "defaults": None}
	if not frappe.has_permission(DOCTYPE, "read"):
		return {"available": True, "can_read": False, "can_write": False, "layouts": None, "defaults": None}
	mod = _get_product_qr_settings_module()
	return {
		"available": True,
		"can_read": True,
		"can_write": bool(frappe.has_permission(DOCTYPE, "write")),
		"layouts": mod.get_normalized_layouts(),
		"defaults": {
			"unit": dict(mod.UNIT_DEFAULTS),
			"mother": dict(mod.MOTHER_DEFAULTS),
		},
	}


@frappe.whitelist(methods=["POST"])
def save_label_settings(layouts):
	if frappe.session.user == "Guest":
		frappe.throw(_("Please log in to save label settings."), frappe.PermissionError)
	if not frappe.db.exists("DocType", DOCTYPE):
		frappe.throw(_("Product QR Settings tidak tersedia di site ini."))
	if not frappe.has_permission(DOCTYPE, "write"):
		frappe.throw(_("Hanya Stock Manager atau System Manager yang dapat mengubah layout label."), frappe.PermissionError)

	if isinstance(layouts, str):
		try:
			layouts = json.loads(layouts)
		except (TypeError, ValueError):
			frappe.throw(_("Data layout label tidak valid."))
	if not isinstance(layouts, dict):
		frappe.throw(_("Data layout label tidak valid."))

	mod = _get_product_qr_settings_module()
	doc = frappe.get_single(DOCTYPE)

	for prefix, defaults in (("unit", mod.UNIT_DEFAULTS), ("mother", mod.MOTHER_DEFAULTS)):
		section = layouts.get(prefix)
		if not isinstance(section, dict):
			continue
		for key, default in defaults.items():
			if key not in section:
				continue
			val = section.get(key)
			field = f"{prefix}_{key}"
			if key == "footer":
				doc.set(field, str(val or "").strip()[:100])
			elif key == "code_format":
				s = str(val or "").strip()
				doc.set(field, s if s in ("Barcode 1D (Code 128)", "QR Code") else default)
			elif key == "dpi":
				dpi = str(cint(val) or default)
				doc.set(field, dpi)
			elif key == "columns":
				doc.set(field, cint(val))
			else:
				doc.set(field, flt(val))

	doc.save()
	return {
		"available": True,
		"can_read": True,
		"can_write": True,
		"layouts": mod.get_normalized_layouts(),
	}
