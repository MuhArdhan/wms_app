"""Keep the WMS App Desk entry in sync after install and migrate."""

import frappe


SIDEBAR = "WMS App"
ITEMS = [
	{"label": "WMS App", "link_to": "WMS App", "link_type": "Workspace", "type": "Link", "icon": "scan-barcode", "idx": 1},
	{"label": "WMS PWA", "url": "/wms/", "link_type": "URL", "type": "Link", "icon": "scan-barcode", "idx": 2},
]


def apply():
	from wms_app.picking_upgrade import apply as apply_picking
	apply_picking()
	if frappe.db.exists("DocType", "Scanner Scan History"):
		from wms_app.wms_app.doctype.scanner_scan_history.scanner_scan_history import (
			on_doctype_update as add_history_indexes,
		)
		add_history_indexes()
	if not frappe.db.exists("Workspace Sidebar", SIDEBAR):
		frappe.get_doc({
			"doctype": "Workspace Sidebar",
			"title": SIDEBAR,
			"header_icon": "scan-barcode",
			"app": "wms_app",
			"standard": 1,
			"items": [dict(item, doctype="Workspace Sidebar Item") for item in ITEMS],
		}).insert(ignore_permissions=True)
	else:
		sidebar = frappe.get_doc("Workspace Sidebar", SIDEBAR)
		if sidebar.app == "wms_app" and sidebar.standard:
			current = [
				{key: row.get(key) for key in item}
				for item, row in zip(ITEMS, sorted(sidebar.items, key=lambda row: row.idx or 0), strict=False)
			]
			if len(sidebar.items) != len(ITEMS) or current != ITEMS or sidebar.header_icon != "scan-barcode":
				sidebar.header_icon = "scan-barcode"
				sidebar.set("items", [dict(item, doctype="Workspace Sidebar Item") for item in ITEMS])
				sidebar.save(ignore_permissions=True)

	if not frappe.db.exists("Desktop Icon", {"label": SIDEBAR}):
		frappe.get_doc({
			"doctype": "Desktop Icon",
			"label": SIDEBAR,
			"icon_type": "Link",
			"link_type": "Workspace Sidebar",
			"link_to": SIDEBAR,
			"icon": "scan-barcode",
			"standard": 0,
			"app": "wms_app",
		}).insert(ignore_permissions=True)

	# Retire legacy "Scanner App" Desk entries after rename to WMS App.
	for legacy_icon in frappe.get_all("Desktop Icon", filters={"label": "Scanner App"}, pluck="name"):
		frappe.delete_doc("Desktop Icon", legacy_icon, ignore_permissions=True)
	if frappe.db.exists("Workspace Sidebar", "Scanner App"):
		frappe.delete_doc("Workspace Sidebar", "Scanner App", ignore_permissions=True)
	if frappe.db.exists("Workspace", "Scanner App"):
		frappe.delete_doc("Workspace", "Scanner App", ignore_permissions=True)
