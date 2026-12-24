"""Append-only snapshots written in the same transaction as scanner submissions."""

import json

import frappe
from frappe import _
from frappe.utils import cint, flt, now_datetime


def record_history(doc, operation, details, source_doctype=None, source_name=None):
	log = frappe.get_doc({
		"doctype": "Scanner Scan History",
		"recorded_at": now_datetime(),
		"scanned_by": frappe.session.user,
		"company": doc.company,
		"operation": operation,
		"reference_doctype": doc.doctype,
		"reference_name": doc.name,
		"source_doctype": source_doctype or None,
		"source_name": source_name or None,
		"details": json.dumps(details, ensure_ascii=False),
	})
	log.flags.from_scanner = True
	log.insert(ignore_permissions=True)
	return log.name


def record_stock_history(doc, scans, source_doctype=None, source_name=None):
	# Item/quantity/racks come from the validated document, not browser display data.
	# Match qr_values resiliently if ERPNext hooks split or append rows during submit.
	scan_list = list(scans or [])
	by_key = {}
	by_item_batch = {}
	if len(doc.items) != len(scan_list):
		for scan in scan_list:
			if not isinstance(scan, dict):
				continue
			qrs = list(scan.get("qr_values") or [])
			if not qrs:
				continue
			k = (scan.get("item_code") or "", scan.get("batch_no") or "", scan.get("s_warehouse") or "", scan.get("t_warehouse") or "")
			by_key.setdefault(k, []).extend(qrs)
			by_item_batch.setdefault((scan.get("item_code") or "", scan.get("batch_no") or ""), []).extend(qrs)
	details = []
	for idx, row in enumerate(doc.items):
		if len(doc.items) == len(scan_list):
			qr_vals = (scan_list[idx].get("qr_values") or []) if isinstance(scan_list[idx], dict) else []
		else:
			k = (row.item_code or "", row.batch_no or "", row.s_warehouse or "", row.t_warehouse or "")
			qr_vals = by_key.pop(k, None)
			if qr_vals is None:
				qr_vals = by_item_batch.pop((row.item_code or "", row.batch_no or ""), [])
			else:
				by_item_batch.pop((row.item_code or "", row.batch_no or ""), None)
		details.append({
			"item_code": row.item_code, "batch_no": row.batch_no,
			"serial_no": row.serial_no, "qty": row.qty, "uom": row.uom,
			"stock_qty": flt(row.qty) * flt(row.conversion_factor), "stock_uom": row.stock_uom,
			"source_warehouse": row.s_warehouse, "target_warehouse": row.t_warehouse,
			"qr_values": qr_vals,
			"barcode": row.barcode,
		})
	return record_history(doc, doc.purpose, details, source_doctype, source_name)


@frappe.whitelist(methods=["GET"])
def get_history(start=0, search="", activity="", scope="mine"):
	if frappe.session.user == "Guest":
		frappe.throw(_("Please log in to view scanner history."), frappe.PermissionError)
	start = max(0, min(cint(start), 1000000))
	search = str(search or "").strip()[:100]
	filters = {"scanned_by": frappe.session.user}
	if activity:
		if activity not in ("Stock Entry", "Pick List", "Delivery Note", "Stock Reconciliation", "Warehouse Packing List"):
			frappe.throw(_("Invalid scanner activity."))
		filters["reference_doctype"] = activity
	or_filters = None
	if search:
		pattern = "%" + search.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
		or_filters = {field: ["like", pattern] for field in ("reference_name", "source_name", "details")}
	rows = frappe.get_all("Scanner Scan History", filters=filters, or_filters=or_filters,
		fields=["name", "recorded_at", "scanned_by", "company", "operation", "reference_doctype",
			"reference_name", "source_doctype", "source_name", "details"],
		order_by="recorded_at desc, creation desc, name desc", start=start, page_length=21)
	page = rows[:20]
	names_by_dt = {}
	for row in page:
		if row.reference_doctype and row.reference_name:
			names_by_dt.setdefault(row.reference_doctype, set()).add(row.reference_name)
	perm_hooks = frappe.get_hooks("has_permission") or {}
	allowed_by_dt = {}
	for dt, names in names_by_dt.items():
		if not frappe.has_permission(dt, "read"):
			allowed_by_dt[dt] = set()
		elif perm_hooks.get(dt):
			allowed_by_dt[dt] = {name for name in names if frappe.has_permission(dt, "read", doc=name)}
		else:
			allowed_by_dt[dt] = set(
				frappe.get_list(dt, filters={"name": ("in", list(names))}, pluck="name", limit_page_length=0)
			)

	result = []
	item_codes = set()
	for row in page:
		# Even a user's own history must respect current access to the document.
		if row.reference_name not in allowed_by_dt.get(row.reference_doctype, ()):
			continue
		row.details = json.loads(row.details)
		for detail in row.details or []:
			if detail.get("item_code") and not detail.get("item_name"):
				item_codes.add(detail["item_code"])
		result.append(row)
	if item_codes:
		try:
			item_names = {
				d.name: d.item_name
				for d in frappe.get_all("Item", filters={"name": ["in", list(item_codes)]}, fields=["name", "item_name"])
				if getattr(d, "name", None)
			}
			for row in result:
				for detail in row.details or []:
					code = detail.get("item_code")
					if code and not detail.get("item_name") and item_names.get(code):
						detail["item_name"] = item_names[code]
		except Exception:
			pass
	return {"rows": result, "has_more": len(rows) > 20, "next_start": start + 20, "can_view_all": False}
