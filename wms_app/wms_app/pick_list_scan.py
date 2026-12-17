"""Scan an existing draft Pick List and submit that same document."""

import json
import math

import frappe
from frappe import _
from frappe.utils import flt

from wms_app.wms_app.scan_uom import conversion_factor, default_inventory_uom
from wms_app.wms_app.stock_entry_scan import _get_item, resolve_item, verified_rack, validate_source_code, assert_source_stock
from wms_app.wms_app.scan_history import record_history


FULFILLMENT_RUN = "Warehouse Fulfillment Run"
FULFILLMENT_GROUPS = {"dry": "Dry", "frozen": "Frozen"}


def _has_fulfillment_fields():
	has_column = getattr(frappe.db, "has_column", None)
	return bool(
		callable(has_column)
		and has_column("Pick List", "custom_fulfillment_group")
		and has_column("Pick List", "custom_fulfillment_run")
	)


def _sync_fulfillment_run(doc, submitted=False):
	"""Keep Warehouse Fulfillment Run status aligned when Pick List is updated via WMS."""
	run_name = getattr(doc, "custom_fulfillment_run", None)
	if not run_name:
		return
	exists = getattr(frappe.db, "exists", None)
	if not callable(exists) or not exists("DocType", FULFILLMENT_RUN) or not exists(FULFILLMENT_RUN, run_name):
		return
	frappe.db.get_value(FULFILLMENT_RUN, run_name, "name", for_update=True)
	run_doc = frappe.get_doc(FULFILLMENT_RUN, run_name)
	if run_doc.company != doc.company or run_doc.delivery_note:
		return
	run_pl_names = [pl for pl in (run_doc.dry_pick_list, run_doc.frozen_pick_list) if pl]
	if doc.name not in run_pl_names:
		return
	if submitted:
		all_submitted = all(
			frappe.db.get_value("Pick List", pl_name, "docstatus") == 1
			for pl_name in run_pl_names
		)
		next_status = "PICKED" if all_submitted else ("PICKING" if run_doc.status == "PLANNING" else run_doc.status)
	else:
		next_status = "PICKING" if run_doc.status == "PLANNING" else run_doc.status
	if next_status and next_status != run_doc.status:
		run_doc.status = next_status
		run_doc.save(ignore_permissions=True)


def _draft(name, permission="read"):
	if not name:
		frappe.throw(_("Select a Pick List."))
	doc = frappe.get_doc("Pick List", name)
	doc.check_permission(permission)
	if doc.docstatus != 0:
		frappe.throw(_("Pick List {0} is no longer a draft.").format(frappe.bold(name)))
	if not doc.locations:
		frappe.throw(_("Pick List {0} has no item locations.").format(frappe.bold(name)))
	return doc


def _guide(doc):
	items = []
	for row in doc.locations:
		if not row.item_code or flt(row.stock_qty) <= 0:
			frappe.throw(_("Pick List row {0} needs an Item and positive stock quantity.").format(row.idx))
		item = _get_item(row.item_code)
		if row.serial_and_batch_bundle:
			frappe.throw(_("Pick List row {0} already has a Serial and Batch Bundle; finish it in ERPNext.").format(row.idx))
		uom = row.uom or default_inventory_uom(item)
		factor = conversion_factor(item, uom)
		if row.uom and row.conversion_factor and abs(flt(row.conversion_factor) - factor) > 0.000001:
			frappe.throw(_("Pick List row {0} has an invalid UOM conversion factor.").format(row.idx))
		items.append({
			"name": row.name, "item_code": row.item_code,
			"item_name": row.item_name or item.item_name,
			"warehouse": row.warehouse, "batch_no": row.batch_no or "",
			"uom": uom, "conversion_factor": factor,
			"stock_qty": flt(row.stock_qty), "picked_qty": flt(row.picked_qty),
			"qty": flt(row.stock_qty) / factor,
		})
	if len(items) > 200:
		frappe.throw(_("Pick List has more than 200 item rows."))
	return items


@frappe.whitelist(methods=["GET"])
def list_drafts(query="", group=""):
	if not frappe.has_permission("Pick List", "read"):
		frappe.throw(_("You do not have permission to read Pick Lists."), frappe.PermissionError)
	query = str(query or "").strip()[:100]
	raw_group = str(group or "").strip()
	normalized_group = ""
	if raw_group:
		normalized_group = FULFILLMENT_GROUPS.get(raw_group.lower(), "")
		if not normalized_group:
			frappe.throw(_("Invalid Pick List fulfillment group."))
	has_fulfillment = _has_fulfillment_fields()
	filters = {"docstatus": 0}
	if normalized_group:
		if not has_fulfillment:
			return []
		filters["custom_fulfillment_group"] = normalized_group
	or_filters = None
	if query:
		pattern = "%" + query.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
		search_fields = ["name", "customer", "customer_name"]
		if has_fulfillment:
			search_fields.append("custom_fulfillment_run")
		or_filters = [["Pick List", field, "like", pattern] for field in search_fields]
		if frappe.has_permission("Sales Order", "read"):
			orders = frappe.get_list("Sales Order", or_filters={field: ["like", pattern]
				for field in ("customer", "customer_name")}, pluck="name", limit_page_length=0)
			if orders:
				or_filters.append(["Pick List Item", "sales_order", "in", orders])
	fields = ["name", "company", "purpose", "modified", "customer", "customer_name", "custom_picking_status"]
	if has_fulfillment:
		fields.extend(["custom_fulfillment_group", "custom_fulfillment_run"])
	docs = frappe.get_list(
		"Pick List", filters=filters, or_filters=or_filters,
		fields=fields,
		order_by="modified desc", limit_page_length=30, distinct=True,
	)
	if not docs:
		return docs
	pl_names = [d.name for d in docs]
	orders_by_pl = {}
	all_orders = set()
	for row in frappe.get_all(
		"Pick List Item",
		filters={"parent": ("in", pl_names), "sales_order": ("is", "set")},
		fields=["parent", "sales_order"],
		limit_page_length=0,
	):
		if row.sales_order:
			orders_by_pl.setdefault(row.parent, set()).add(row.sales_order)
			all_orders.add(row.sales_order)
	so_customers = {}
	if all_orders and frappe.has_permission("Sales Order", "read"):
		for order in frappe.get_list(
			"Sales Order",
			filters={"name": ("in", sorted(all_orders))},
			fields=["name", "customer", "customer_name"],
			limit_page_length=0,
		):
			if order.customer:
				so_customers[order.name] = (order.customer, order.customer_name or order.customer)
	for summary in docs:
		customers = {}
		if summary.get("customer"):
			customers[summary.customer] = summary.get("customer_name") or summary.customer
		orders = sorted(orders_by_pl.get(summary.name, ()))
		for so_name in orders:
			if so_name in so_customers:
				c_id, c_name = so_customers[so_name]
				customers[c_id] = c_name
		summary.update({
			"customers": [{"name": key, "customer_name": value} for key, value in customers.items()],
			"sales_orders": orders,
			"fulfillment_group": summary.get("custom_fulfillment_group") or "",
			"fulfillment_run": summary.get("custom_fulfillment_run") or "",
		})
	return docs


def customer_context(doc):
	customers = {}
	if doc.customer:
		customers[doc.customer] = doc.customer_name or doc.customer
	orders = sorted({row.sales_order for row in doc.locations if row.sales_order})
	if orders and frappe.has_permission("Sales Order", "read"):
		for order in frappe.get_list("Sales Order", filters={"name": ["in", orders]},
			fields=["customer", "customer_name"], limit_page_length=0):
			if order.customer:
				customers[order.customer] = order.customer_name or order.customer
	return {"customers": [{"name": key, "customer_name": value} for key, value in customers.items()],
		"sales_orders": orders}


def draft_payload(doc):
	return {"name": doc.name, "company": doc.company, "purpose": doc.purpose,
		"modified": str(doc.modified), "items": _guide(doc),
		"picking_status": doc.custom_picking_status or "Not Picked",
		"fulfillment_group": getattr(doc, "custom_fulfillment_group", None) or "",
		"fulfillment_run": getattr(doc, "custom_fulfillment_run", None) or "",
		"scans": json.loads(doc.custom_scanner_pick_state or "[]"), **customer_context(doc)}


@frappe.whitelist(methods=["GET"])
def get_draft(name):
	doc = _draft(name)
	doc.check_permission("write")
	doc.check_permission("submit")
	return draft_payload(doc)


def _find_open_partial_parents(item_code, exclude_qr=None):
	"""Return open (Partial) Parent labels for the same item so Pick List operators finish them first."""
	if not item_code:
		return []
	exists = getattr(frappe.db, "exists", None)
	if not callable(exists) or not exists("DocType", "Product QR Serial"):
		return []
	if not frappe.has_permission("Product QR Serial", "read"):
		return []
	rows = frappe.get_list(
		"Product QR Serial",
		filters={
			"item_code": item_code,
			"label_type": "Mother",
			"status": "Partial",
			"remaining_child_qty": (">", 0),
		},
		fields=[
			"name", "qr_payload", "batch_no",
			"remaining_child_qty", "child_qty", "child_uom", "expiry_date", "opened_at",
		],
		order_by="expiry_date asc, opened_at asc, creation asc",
		limit_page_length=5,
	)
	result = []
	for r in rows or []:
		qr_val = r.get("qr_payload") or ""
		if not qr_val or (exclude_qr and qr_val == exclude_qr):
			continue
		result.append({
			"name": r.get("name") or "",
			"qr_value": qr_val,
			"batch_no": r.get("batch_no") or "",
			"remaining_child_qty": int(r.get("remaining_child_qty") or 0),
			"child_qty": int(r.get("child_qty") or 0),
			"child_uom": r.get("child_uom") or "",
			"expiry_date": str(r.get("expiry_date")) if r.get("expiry_date") else "",
		})
	return result


@frappe.whitelist(methods=["GET"])
def lookup_item(code, company=None):
	if not frappe.has_permission("Pick List", "read"):
		frappe.throw(_("You do not have permission to read Pick Lists."), frappe.PermissionError)
	res = resolve_item(code, company)
	if res.get("label_type") == "Mother" and res.get("mother_status") == "Sealed":
		res["open_partial_parents"] = _find_open_partial_parents(
			res.get("item_code"), exclude_qr=res.get("qr_value")
		)
	return res


@frappe.whitelist(methods=["GET"])
def validate_source_scan(code, company, warehouse, stock_qty):
	if not frappe.has_permission("Pick List", "read"):
		frappe.throw(_("You do not have permission to read Pick Lists."), frappe.PermissionError)
	return validate_source_code(code, company, warehouse, stock_qty)


@frappe.whitelist(methods=["POST"])
def submit_draft(name, modified, scans):
	return _save_progress(name, modified, scans, submit=True)


@frappe.whitelist(methods=["POST"])
def save_progress(name, modified, scans):
	return _save_progress(name, modified, scans)


def _save_progress(name, modified, scans, submit=False):
	if isinstance(scans, str):
		try:
			scans = json.loads(scans)
		except (TypeError, ValueError):
			frappe.throw(_("Invalid scan list."))
	if not isinstance(scans, list) or len(scans) > 10000:
		frappe.throw(_("Invalid scan list."))
	if submit and not frappe.has_permission("Pick List", "submit"):
		frappe.throw(_("You do not have permission to submit Pick Lists."), frappe.PermissionError)
	# Lock and check revision for every save, including undo, across devices.
	current = frappe.db.get_value("Pick List", name, ["modified", "docstatus"], as_dict=True, for_update=True)
	if not current or current.docstatus != 0 or str(current.modified) != str(modified):
		frappe.throw(_("Pick List changed on another device or in ERPNext. Reload it before saving or submitting."))
	doc = _draft(name, "write")
	guide = {row["name"]: row for row in _guide(doc)}
	rows = {row.name: row for row in doc.locations}
	# The scanner replaces the draft picking result, including any old picked quantity.
	progress = {key: 0.0 for key in guide}
	selected_batches = {}
	selected_racks = {}
	source_totals = {}
	seen_qr = set()
	seen_serials = set()
	history = []
	normalized = []
	# Per-request caches prevent O(n^2) DB queries inside the FOR UPDATE lock.
	rack_cache = {}
	code_cache = {}
	item_cache = {}
	for row in doc.locations:
		row.serial_no = None
	for scan in scans:
		if not isinstance(scan, dict) or scan.get("row_name") not in rows:
			frappe.throw(_("Scanned item refers to an invalid Pick List row."))
		row = rows[scan["row_name"]]
		expected = guide[row.name]
		raw_rack = scan.get("source_rack_code")
		if raw_rack not in rack_cache:
			rack_cache[raw_rack] = verified_rack(raw_rack, doc.company)
		rack = rack_cache[raw_rack]
		if row.name in selected_racks and selected_racks[row.name] != rack:
			frappe.throw(_("Pick List row {0} was scanned from multiple racks.").format(row.idx))
		selected_racks[row.name] = rack
		code = str(scan.get("code") or "").strip()
		if not code or len(code) > 500:
			frappe.throw(_("Invalid scanned code."))
		if code not in code_cache:
			code_cache[code] = resolve_item(code, doc.company)
		found = code_cache[code]
		if found.get("warehouse") or found.get("item_code") != row.item_code:
			frappe.throw(_("Scan {0} does not match Pick List row {1}.").format(frappe.bold(code), row.idx))
		batch = found.get("batch_no") or ""
		if row.item_code not in item_cache:
			item_cache[row.item_code] = _get_item(row.item_code)
		item = item_cache[row.item_code]
		if item.has_batch_no and not batch:
			frappe.throw(_("Scan the Batch or Product QR for Pick List row {0}.").format(row.idx))
		if item.has_serial_no and not found.get("serial_no"):
			frappe.throw(_("Scan a Serial No for Pick List row {0}.").format(row.idx))
		if row.name in selected_batches and selected_batches[row.name] != batch:
			frappe.throw(_("Pick List row {0} contains scans from different batches.").format(row.idx))
		selected_batches[row.name] = batch
		row.batch_no = batch or None
		if found.get("qr_value"):
			if found["qr_value"] in seen_qr:
				frappe.throw(_("QR {0} was scanned more than once.").format(frappe.bold(code)))
			seen_qr.add(found["qr_value"])
		if found.get("serial_no"):
			serial = found["serial_no"]
			if serial in seen_serials or frappe.db.get_value("Serial No", serial, "item_code") != row.item_code:
				frappe.throw(_("Serial No {0} is duplicate or does not belong to the Item.").format(serial))
			seen_serials.add(serial)
			row.serial_no = "\n".join(filter(None, [row.serial_no, serial]))
			assert_source_stock(row.item_code, rack, doc.company, flt(scan.get("qty")) * expected["conversion_factor"], batch, serial)
		qty = flt(scan.get("qty"))
		if not math.isfinite(qty) or qty <= 0 or qty > 1000000000:
			frappe.throw(_("Invalid scan quantity."))
		progress[row.name] += qty * expected["conversion_factor"]
		normalized.append({"row_name": row.name, "code": code, "qty": qty,
			"source_rack_code": rack, "batch_no": batch, "serial_no": found.get("serial_no") or "",
			"qr_value": found.get("qr_value") or ""})
		history.append({"item_code": row.item_code, "batch_no": batch,
			"serial_no": found.get("serial_no"), "qty": qty, "uom": expected["uom"],
			"stock_qty": qty * expected["conversion_factor"], "stock_uom": item.stock_uom,
			"source_warehouse": rack, "target_warehouse": None,
			"qr_values": [code]})
		key = (row.item_code, rack, batch)
		source_totals[key] = source_totals.get(key, 0) + qty * expected["conversion_factor"]
		if progress[row.name] > expected["stock_qty"] + 0.000001:
			frappe.throw(_("Scanned quantity exceeds Pick List row {0}.").format(row.idx))
	for (item_code, rack, batch), total_stock_qty in source_totals.items():
		assert_source_stock(item_code, rack, doc.company, total_stock_qty, batch, None)
	for key, expected in guide.items():
		if submit and abs(progress[key] - expected["stock_qty"]) > 0.000001:
			frappe.throw(_("Scan all quantities for Pick List row {0} first.").format(rows[key].idx))
		row = rows[key]
		if key in selected_racks:
			row.warehouse = selected_racks[key]
		row.batch_no = selected_batches.get(key) or None
		row.picked_qty = progress[key]
		if row.meta.has_field("custom_picked_qty"):
			row.custom_picked_qty = flt(progress[key] / expected["conversion_factor"], 9)
		if row.meta.has_field("custom_picked_qty_warehouse_uom"):
			item = _get_item(row.item_code)
			warehouse_uom = default_inventory_uom(item)
			warehouse_factor = conversion_factor(item, warehouse_uom)
			row.custom_picked_qty_warehouse_uom = flt(progress[key] / warehouse_factor, 9)
		row.use_serial_batch_fields = 1 if row.batch_no or row.serial_no else 0
	# The header is also labelled Warehouse in Desk. Keep it consistent with
	# the actual picks instead of retaining the draft's old search warehouse.
	actual_racks = set(selected_racks.values())
	doc.parent_warehouse = next(iter(actual_racks)) if len(actual_racks) == 1 else None
	# Native before_save would regenerate rows/racks for automatic picking.
	# Scanner-managed drafts must retain the exact rows and physical picks.
	doc.pick_manually = 1
	doc.scan_mode = 1
	doc.custom_scanner_pick_state = json.dumps(normalized)
	doc.custom_picking_status = picking_status(progress, guide)
	if submit:
		doc.submit()
		_sync_fulfillment_run(doc, submitted=True)
		record_history(doc, "Pick List", history)
		return {"name": doc.name, "docstatus": doc.docstatus}
	doc.save()
	if normalized:
		_sync_fulfillment_run(doc, submitted=False)
	return draft_payload(doc)


def picking_status(progress, guide):
	if all(abs(progress[key] - row["stock_qty"]) <= 0.000001 for key, row in guide.items()):
		return "Picked"
	return "Partially Picked" if any(qty > 0 for qty in progress.values()) else "Not Picked"
