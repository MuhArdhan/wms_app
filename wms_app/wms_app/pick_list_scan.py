"""Scan an existing draft Pick List and submit that same document."""

import hashlib
import json
import math

import frappe
from frappe import _
from frappe.utils import flt, get_datetime, now_datetime, today

from wms_app.wms_app.scan_uom import conversion_factor, default_inventory_uom, mark_mother_labels_empty
from wms_app.wms_app.stock_entry_scan import _get_item, resolve_item, verified_rack, validate_source_code, assert_source_stock
from wms_app.wms_app.scan_history import record_history


FULFILLMENT_RUN = "Warehouse Fulfillment Run"
FULFILLMENT_PROFILE = "Warehouse Fulfillment Profile"
PACKING_LIST = "Warehouse Packing List"
FULFILLMENT_GROUPS = {"dry": "Dry", "frozen": "Frozen"}


def format_duration_id(seconds):
	"""Format duration in Indonesian natural units matching warehouse_app."""
	total = max(0, int(seconds or 0))
	hours = total // 3600
	mins = (total % 3600) // 60
	secs = total % 60
	parts = []
	if hours:
		parts.append(f"{hours} jam")
	if mins or (hours and secs):
		parts.append(f"{mins} menit")
	if secs or not parts:
		parts.append(f"{secs} detik")
	return " ".join(parts)


def _has_fulfillment_fields():
	has_column = getattr(frappe.db, "has_column", None)
	return bool(
		callable(has_column)
		and has_column("Pick List", "custom_fulfillment_group")
		and has_column("Pick List", "custom_fulfillment_run")
	)


def _pl_has_timer_fields(doc=None):
	meta = getattr(doc, "meta", None) if doc is not None else None
	has_field = getattr(meta, "has_field", None)
	if callable(has_field) and has_field("custom_picking_started_at"):
		return True
	has_column = getattr(frappe.db, "has_column", None)
	if callable(has_column) and has_column("Pick List", "custom_picking_started_at"):
		return True
	return False


def _has_wpl_schema():
	exists = getattr(frappe.db, "exists", None)
	return bool(callable(exists) and exists("DocType", PACKING_LIST))


def _is_packing_required(run_doc):
	"""Dry-only packing rule aligned with warehouse_app feat/fulfillment-overhaul."""
	if not getattr(run_doc, "dry_pick_list", None):
		return False
	profile_name = getattr(run_doc, "profile", None)
	if profile_name and frappe.db.exists(FULFILLMENT_PROFILE, profile_name):
		enabled = frappe.db.get_value(FULFILLMENT_PROFILE, profile_name, "enable_packing_slip")
		if enabled is not None:
			return bool(enabled)
	policy_snapshot = getattr(run_doc, "policy_snapshot", None)
	if policy_snapshot:
		try:
			snap = json.loads(policy_snapshot)
			if "enable_packing_slip" in snap:
				return bool(snap.get("enable_packing_slip"))
		except (TypeError, ValueError):
			pass
	return True


def _short_rows(rows):
	"""Return rows with 0 < custom_picked_qty < qty (matching warehouse_app short_pick.py)."""
	short = []
	for row in rows:
		qty = float(row.get("qty") or 0)
		picked = float(row.get("custom_picked_qty") or 0)
		if 0 < picked < qty - 1e-6:
			short.append({
				"pick_list": row.get("pick_list"),
				"row": row.get("row"),
				"item_code": row.get("item_code"),
				"qty": qty,
				"custom_picked_qty": picked,
			})
	return short


def _short_fingerprint(rows):
	"""SHA-256 fingerprint identical to warehouse_app.fulfillment.short_pick.short_fingerprint."""
	values = [
		[
			row["pick_list"],
			row["row"],
			row["item_code"],
			round(row["qty"], 6),
			round(row["custom_picked_qty"], 6),
		]
		for row in _short_rows(rows)
	]
	payload = json.dumps(sorted(values), separators=(",", ":"))
	return hashlib.sha256(payload.encode()).hexdigest()


def _finish_blocker(short, approval_required, status, fingerprint):
	"""Return short-pick blocker code matching warehouse_app.fulfillment.short_pick.finish_blocker."""
	if not short:
		return None
	if status == "Approved" and fingerprint == _short_fingerprint(short):
		return None
	if not approval_required:
		return "SHORT_PICK_BLOCKED"
	if status == "Rejected":
		return "SHORT_PICK_APPROVAL_REJECTED"
	if status != "Approved":
		return "SHORT_PICK_APPROVAL_PENDING"
	if not fingerprint or fingerprint != _short_fingerprint(short):
		return "SHORT_PICK_STALE_APPROVAL"
	return None


def _get_run_doc(doc, lock=False):
	run_name = getattr(doc, "custom_fulfillment_run", None)
	if not run_name:
		return None
	exists = getattr(frappe.db, "exists", None)
	if not callable(exists) or not exists("DocType", FULFILLMENT_RUN) or not exists(FULFILLMENT_RUN, run_name):
		return None
	if lock:
		frappe.db.get_value(FULFILLMENT_RUN, run_name, "name", for_update=True)
	run_doc = frappe.get_doc(FULFILLMENT_RUN, run_name)
	if run_doc.company != doc.company:
		return None
	run_pl_names = [pl for pl in (run_doc.dry_pick_list, run_doc.frozen_pick_list) if pl]
	if doc.name not in run_pl_names:
		return None
	return run_doc


def _collect_run_short_rows(run_doc, current_doc, current_progress_uom):
	"""Collect all Pick List rows across a Run for consistent short-pick fingerprinting."""
	all_rows = []
	for pl_name in (run_doc.dry_pick_list, run_doc.frozen_pick_list):
		if not pl_name:
			continue
		if pl_name == current_doc.name:
			for loc in current_doc.locations:
				all_rows.append({
					"pick_list": current_doc.name,
					"row": loc.name,
					"item_code": loc.item_code,
					"qty": flt(getattr(loc, "qty", 0)) or flt(current_progress_uom.get(loc.name, (0, 0))[1]),
					"custom_picked_qty": flt(current_progress_uom.get(loc.name, (0, 0))[0]),
				})
		elif frappe.db.exists("Pick List", pl_name):
			other = frappe.get_doc("Pick List", pl_name)
			for loc in other.locations:
				all_rows.append({
					"pick_list": other.name,
					"row": loc.name,
					"item_code": loc.item_code,
					"qty": flt(loc.qty),
					"custom_picked_qty": flt(getattr(loc, "custom_picked_qty", 0)),
				})
	return all_rows


def _current_user():
	try:
		return getattr(frappe.session, "user", None) or "Administrator"
	except RuntimeError:
		return "Administrator"


def _create_fallback_dry_wpl(run_doc, pl_doc):
	"""Create a Draft Dry Warehouse Packing List directly if warehouse_app write gate rejects Stock User."""
	existing = getattr(run_doc, "dry_packing_list", None)
	if existing and frappe.db.exists(PACKING_LIST, existing):
		if frappe.db.get_value(PACKING_LIST, existing, "docstatus") in (0, 1):
			return existing
	reusable = frappe.db.get_value(
		PACKING_LIST,
		{"fulfillment_run": run_doc.name, "pick_list": pl_doc.name, "docstatus": ("in", [0, 1])},
		"name",
	)
	if reusable:
		run_doc.dry_packing_list = reusable
		return reusable
	wpl = frappe.new_doc(PACKING_LIST)
	wpl.company = run_doc.company
	wpl.fulfillment_run = run_doc.name
	wpl.fulfillment_group = "Dry"
	wpl.sales_order = getattr(run_doc, "sales_order", None)
	wpl.customer = getattr(run_doc, "customer", None)
	wpl.pick_list = pl_doc.name
	wpl.packing_date = today()
	wpl.append("packages", {"package_no": 1, "package_type": "Kardus", "weight": 0})
	barcode_mode = False
	profile_name = getattr(run_doc, "profile", None)
	if profile_name and frappe.db.exists(FULFILLMENT_PROFILE, profile_name):
		barcode_mode = bool(frappe.db.get_value(FULFILLMENT_PROFILE, profile_name, "barcode_mode_packing"))
	for loc in pl_doc.locations:
		target_qty = flt(getattr(loc, "custom_picked_qty", 0)) or flt(getattr(loc, "qty", 0))
		if target_qty <= 0:
			continue
		wpl.append("items", {
			"package_no": 1,
			"item_code": loc.item_code,
			"item_name": getattr(loc, "item_name", None) or loc.item_code,
			"uom": getattr(loc, "uom", None),
			"batch_no": getattr(loc, "batch_no", None),
			"warehouse": getattr(loc, "warehouse", None),
			"target_qty": target_qty,
			"packed_qty": target_qty,
			"weight": 0,
			"is_verified": 0 if barcode_mode else 1,
			"pick_list_item": loc.name,
			"sales_order_item": getattr(loc, "sales_order_item", None),
		})
	if not wpl.items:
		return None
	wpl.insert(ignore_permissions=True)
	run_doc.dry_packing_list = wpl.name
	return wpl.name


def _ensure_dry_wpl(run_doc, actor, pl_doc=None):
	"""Trigger Warehouse Packing List creation via warehouse_app, with safe Stock User fallback."""
	try:
		from warehouse_app.warehouse_app.fulfillment.packing import ensure_packing_lists

		ensure_packing_lists(run_doc.name, actor=actor, commit=False)
		if hasattr(run_doc, "reload") and callable(run_doc.reload):
			run_doc.reload()
		return getattr(run_doc, "dry_packing_list", None)
	except (ImportError, frappe.PermissionError):
		dry_pl_name = getattr(run_doc, "dry_pick_list", None)
		if not dry_pl_name or frappe.db.get_value("Pick List", dry_pl_name, "docstatus") != 1:
			return getattr(run_doc, "dry_packing_list", None)
		target_pl = pl_doc if (pl_doc and pl_doc.name == dry_pl_name) else frappe.get_doc("Pick List", dry_pl_name)
		return _create_fallback_dry_wpl(run_doc, target_pl)


def _apply_picking_timer(doc, actor, finalize=False):
	"""Populate warehouse_app picking timer fields so mobile pickers appear in SPV Leaderboard."""
	if not _pl_has_timer_fields(doc):
		return
	now = now_datetime()
	existing_started = getattr(doc, "custom_picking_started_at", None)
	existing_actor = getattr(doc, "custom_picked_by", None)
	if not existing_started:
		doc.custom_picking_started_at = now
	if not existing_actor:
		doc.custom_picked_by = actor
	if finalize:
		finished_at = get_datetime(getattr(doc, "custom_picking_finished_at", None)) if getattr(doc, "custom_picking_finished_at", None) else now
		started_at = get_datetime(doc.custom_picking_started_at) if doc.custom_picking_started_at else finished_at
		dur = max(0, int((finished_at - started_at).total_seconds()))
		doc.custom_picking_started_at = started_at
		doc.custom_picking_finished_at = finished_at
		doc.custom_picked_by = doc.custom_picked_by or actor
		doc.custom_picking_duration_seconds = dur
		doc.custom_picking_duration_label = format_duration_id(dur)


def _sync_fulfillment_run(doc, submitted=False, run_doc=None, current_progress_uom=None):
	"""Keep Warehouse Fulfillment Run status and Dry Packing List aligned with warehouse_app."""
	run_doc = run_doc or _get_run_doc(doc, lock=True)
	if not run_doc or run_doc.delivery_note:
		return {"run_name": "", "run_status": "", "dry_packing_list": ""}
	run_pl_names = [pl for pl in (run_doc.dry_pick_list, run_doc.frozen_pick_list) if pl]
	actor = _current_user()

	# Invalidate stale short-pick approval when draft quantities change.
	if not submitted and current_progress_uom is not None:
		old_fp = getattr(run_doc, "short_pick_fingerprint", None) or ""
		old_status = getattr(run_doc, "short_pick_status", None)
		if old_fp or old_status not in (None, "None", ""):
			all_rows = _collect_run_short_rows(run_doc, doc, current_progress_uom)
			new_fp = _short_fingerprint(_short_rows(all_rows))
			if old_fp != new_fp:
				run_doc.short_pick_status = None
				run_doc.short_pick_fingerprint = ""
				run_doc.short_pick_approved_by = ""
				run_doc.short_pick_approved_on = None

	dry_wpl = getattr(run_doc, "dry_packing_list", None) or ""
	wpl_changed = False
	if submitted:
		has_wpl = _has_wpl_schema()
		packing_required = has_wpl and _is_packing_required(run_doc)
		if packing_required:
			prev_wpl = dry_wpl
			dry_wpl = _ensure_dry_wpl(run_doc, actor, pl_doc=doc) or getattr(run_doc, "dry_packing_list", None) or ""
			wpl_changed = bool(dry_wpl and dry_wpl != prev_wpl)
		all_submitted = all(
			frappe.db.get_value("Pick List", pl_name, "docstatus") == 1
			for pl_name in run_pl_names
		)
		if all_submitted:
			if packing_required:
				wpl_submitted = bool(dry_wpl and frappe.db.get_value(PACKING_LIST, dry_wpl, "docstatus") == 1)
				next_status = "READY" if wpl_submitted else "PACKING"
			else:
				next_status = "PICKED"
		else:
			next_status = "PICKING" if run_doc.status == "PLANNING" else run_doc.status
	else:
		next_status = "PICKING" if run_doc.status == "PLANNING" else run_doc.status

	if (next_status and next_status != run_doc.status) or wpl_changed:
		if next_status:
			run_doc.status = next_status
		run_doc.save(ignore_permissions=True)
	return {
		"run_name": run_doc.name,
		"run_status": run_doc.status or "",
		"dry_packing_list": dry_wpl or "",
	}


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
	started_at = getattr(doc, "custom_picking_started_at", None)
	return {
		"name": doc.name, "company": doc.company, "purpose": doc.purpose,
		"modified": str(doc.modified), "items": _guide(doc),
		"picking_status": doc.custom_picking_status or "Not Picked",
		"fulfillment_group": getattr(doc, "custom_fulfillment_group", None) or "",
		"fulfillment_run": getattr(doc, "custom_fulfillment_run", None) or "",
		"picking_started_at": str(started_at) if started_at else "",
		"picked_by": getattr(doc, "custom_picked_by", None) or "",
		"scans": json.loads(doc.custom_scanner_pick_state or "[]"),
		**customer_context(doc),
	}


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
def start_picking_timer(name):
	"""Start picker manpower timer when operator opens a draft Pick List, without bumping modified."""
	doc = _draft(name, "write")
	if not _pl_has_timer_fields(doc):
		return {"picking_started_at": "", "picked_by": ""}
	existing_started = getattr(doc, "custom_picking_started_at", None)
	existing_actor = getattr(doc, "custom_picked_by", None)
	if existing_started:
		return {"picking_started_at": str(existing_started), "picked_by": existing_actor or ""}
	now = now_datetime()
	actor = _current_user()
	frappe.db.set_value(
		"Pick List",
		doc.name,
		{"custom_picking_started_at": now, "custom_picked_by": existing_actor or actor},
		update_modified=False,
	)
	return {"picking_started_at": str(now), "picked_by": existing_actor or actor}


@frappe.whitelist(methods=["POST"])
def submit_draft(name, modified, scans, short_pick_reason=None):
	return _save_progress(name, modified, scans, submit=True, short_pick_reason=short_pick_reason)


@frappe.whitelist(methods=["POST"])
def save_progress(name, modified, scans):
	return _save_progress(name, modified, scans)


def _save_progress(name, modified, scans, submit=False, short_pick_reason=None):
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
		frappe.throw(_("Pick List sudah berubah di perangkat lain atau ERPNext. Muat ulang terlebih dahulu."))
	doc = _draft(name, "write")
	guide = {row["name"]: row for row in _guide(doc)}
	rows = {row.name: row for row in doc.locations}
	# The scanner replaces the draft picking result, including any old picked quantity.
	progress = {key: 0.0 for key in guide}
	batch_order = {key: [] for key in guide}
	batch_progress = {key: {} for key in guide}
	batch_serials = {key: {} for key in guide}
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
			frappe.throw(_("Barang hasil scan tidak merujuk ke baris Pick List yang valid."))
		row = rows[scan["row_name"]]
		expected = guide[row.name]
		raw_rack = scan.get("source_rack_code")
		if raw_rack not in rack_cache:
			rack_cache[raw_rack] = verified_rack(raw_rack, doc.company)
		rack = rack_cache[raw_rack]
		if row.name in selected_racks and selected_racks[row.name] != rack:
			frappe.throw(_("Baris Pick List #{0} tidak boleh diambil dari beberapa gudang sekaligus.").format(row.idx))
		selected_racks[row.name] = rack
		code = str(scan.get("code") or "").strip()
		if not code or len(code) > 500:
			frappe.throw(_("Kode scan tidak valid."))
		if code not in code_cache:
			code_cache[code] = resolve_item(code, doc.company)
		found = code_cache[code]
		if found.get("warehouse") or found.get("item_code") != row.item_code:
			frappe.throw(_("Scan {0} tidak cocok dengan baris Pick List #{1}.").format(frappe.bold(code), row.idx))
		batch = found.get("batch_no") or ""
		if row.item_code not in item_cache:
			item_cache[row.item_code] = _get_item(row.item_code)
		item = item_cache[row.item_code]
		if item.has_batch_no and not batch:
			frappe.throw(_("Scan Batch atau Product QR untuk baris Pick List #{0}.").format(row.idx))
		if item.has_serial_no and not found.get("serial_no"):
			frappe.throw(_("Scan Serial No untuk baris Pick List #{0}.").format(row.idx))
		if batch not in batch_progress[row.name]:
			batch_order[row.name].append(batch)
			batch_progress[row.name][batch] = 0.0
			batch_serials[row.name][batch] = []
		if found.get("qr_value"):
			if found["qr_value"] in seen_qr:
				frappe.throw(_("QR {0} sudah discan lebih dari sekali.").format(frappe.bold(code)))
			seen_qr.add(found["qr_value"])
		qty = flt(scan.get("qty"))
		if not math.isfinite(qty) or qty <= 0 or qty > 1000000000:
			frappe.throw(_("Jumlah scan tidak valid."))
		scan_stock_qty = qty * expected["conversion_factor"]
		if found.get("serial_no"):
			serial = found["serial_no"]
			if serial in seen_serials or frappe.db.get_value("Serial No", serial, "item_code") != row.item_code:
				frappe.throw(_("Serial No {0} duplikat atau bukan milik item ini.").format(serial))
			seen_serials.add(serial)
			batch_serials[row.name][batch].append(serial)
			assert_source_stock(row.item_code, rack, doc.company, scan_stock_qty, batch, serial)
		progress[row.name] += scan_stock_qty
		batch_progress[row.name][batch] += scan_stock_qty
		normalized.append({"row_name": row.name, "code": code, "qty": qty,
			"source_rack_code": rack, "batch_no": batch, "serial_no": found.get("serial_no") or "",
			"qr_value": found.get("qr_value") or ""})
		history.append({"item_code": row.item_code, "batch_no": batch,
			"serial_no": found.get("serial_no"), "qty": qty, "uom": expected["uom"],
			"stock_qty": scan_stock_qty, "stock_uom": item.stock_uom,
			"source_warehouse": rack, "target_warehouse": None,
			"qr_values": [code]})
		key = (row.item_code, rack, batch)
		source_totals[key] = source_totals.get(key, 0) + scan_stock_qty
		if progress[row.name] > expected["stock_qty"] + 0.000001:
			frappe.throw(_("Jumlah scan melebihi target baris Pick List #{0}.").format(row.idx))
	for (item_code, rack, batch), total_stock_qty in source_totals.items():
		assert_source_stock(item_code, rack, doc.company, total_stock_qty, batch, None)

	progress_uom = {
		key: (round(flt(progress[key]) / flt(expected["conversion_factor"]), 9), round(flt(expected["stock_qty"]) / flt(expected["conversion_factor"]), 9))
		for key, expected in guide.items()
	}
	reason_text = str(short_pick_reason or "").strip()[:500]
	actor = _current_user()
	run_doc = _get_run_doc(doc, lock=True) if (submit or normalized) else None

	# Validate completeness or fail-closed short-pick rules before mutating/submitting.
	short_keys = []
	if submit:
		for key, expected in guide.items():
			if progress[key] <= 0.000001:
				frappe.throw(_("Scan seluruh jumlah untuk baris Pick List #{0} terlebih dahulu.").format(rows[key].idx))
			if abs(progress[key] - expected["stock_qty"]) > 0.000001:
				short_keys.append(key)
		if short_keys:
			if run_doc:
				all_rows = _collect_run_short_rows(run_doc, doc, progress_uom)
				short = _short_rows(all_rows)
				if reason_text:
					now_ts = now_datetime()
					run_doc.short_pick_reason = reason_text
					run_doc.short_pick_status = "Approved"
					run_doc.short_pick_fingerprint = _short_fingerprint(short)
					run_doc.short_pick_requested_by = actor
					run_doc.short_pick_requested_on = now_ts
					run_doc.short_pick_approved_by = actor
					run_doc.short_pick_approved_on = now_ts
					run_doc.save(ignore_permissions=True)
				else:
					blocker = _finish_blocker(
						short,
						bool(getattr(run_doc, "short_pick_approval_required_snapshot", 0)),
						getattr(run_doc, "short_pick_status", None),
						getattr(run_doc, "short_pick_fingerprint", None),
					)
					if blocker:
						frappe.throw(_("Short pick memerlukan alasan atau persetujuan SPV ({0}).").format(blocker))
			elif not reason_text:
				frappe.throw(_("Scan seluruh jumlah untuk baris Pick List #{0} terlebih dahulu.").format(rows[short_keys[0]].idx))

	split_additions = []
	for key, expected in guide.items():
		row = rows[key]
		if key in selected_racks:
			row.warehouse = selected_racks[key]
		batches = batch_order.get(key) or []
		cf = flt(expected["conversion_factor"]) or 1.0
		item_for_uom = item_cache.get(row.item_code) or (_get_item(row.item_code) if row.meta.has_field("custom_picked_qty_warehouse_uom") else None)
		warehouse_factor = conversion_factor(item_for_uom, default_inventory_uom(item_for_uom)) if item_for_uom else 1.0

		if submit and len(batches) > 1:
			# Split one Pick List row into one row per scanned batch while keeping total target qty intact.
			shortfall_stock = max(0.0, flt(expected["stock_qty"] - progress[key], 9))
			base_template = row.as_dict()
			for strip_key in ("name", "idx", "creation", "modified", "modified_by", "owner", "docstatus"):
				base_template.pop(strip_key, None)
			for b_idx, b_code in enumerate(batches):
				b_stock = flt(batch_progress[key][b_code], 9)
				b_target_stock = flt(b_stock + (shortfall_stock if b_idx == len(batches) - 1 else 0.0), 9)
				b_target_uom = flt(b_target_stock / cf, 9)
				b_picked_uom = flt(b_stock / cf, 9)
				b_serials = "\n".join(batch_serials[key].get(b_code) or []) or None
				if b_idx == 0:
					row.batch_no = b_code or None
					row.serial_no = b_serials
					row.qty = b_target_uom
					row.stock_qty = b_target_stock
					row.picked_qty = b_stock
					if row.meta.has_field("custom_picked_qty"):
						row.custom_picked_qty = b_picked_uom
					if row.meta.has_field("custom_picked_qty_warehouse_uom"):
						row.custom_picked_qty_warehouse_uom = flt(b_stock / warehouse_factor, 9)
					row.use_serial_batch_fields = 1 if (row.batch_no or row.serial_no) else 0
				else:
					clone_vals = dict(base_template)
					clone_vals.update({
						"warehouse": row.warehouse,
						"batch_no": b_code or None,
						"serial_no": b_serials,
						"qty": b_target_uom,
						"stock_qty": b_target_stock,
						"picked_qty": b_stock,
						"use_serial_batch_fields": 1 if (b_code or b_serials) else 0,
					})
					if row.meta.has_field("custom_picked_qty"):
						clone_vals["custom_picked_qty"] = b_picked_uom
					if row.meta.has_field("custom_picked_qty_warehouse_uom"):
						clone_vals["custom_picked_qty_warehouse_uom"] = flt(b_stock / warehouse_factor, 9)
					split_additions.append(clone_vals)
		else:
			single_batch = batches[0] if len(batches) == 1 else ""
			row.batch_no = single_batch or None
			row.serial_no = "\n".join(batch_serials[key].get(single_batch) or []) or None if len(batches) == 1 else None
			row.picked_qty = progress[key]
			if row.meta.has_field("custom_picked_qty"):
				row.custom_picked_qty = progress_uom[key][0]
			if row.meta.has_field("custom_picked_qty_warehouse_uom"):
				row.custom_picked_qty_warehouse_uom = flt(progress[key] / warehouse_factor, 9)
			row.use_serial_batch_fields = 1 if (row.batch_no or row.serial_no) else 0
	for clone_vals in split_additions:
		doc.append("locations", clone_vals)
	if split_additions:
		for new_idx, loc in enumerate(doc.locations, start=1):
			loc.idx = new_idx
	# Keep header Warehouse consistent with the actual picks.
	actual_racks = set(selected_racks.values())
	doc.parent_warehouse = next(iter(actual_racks)) if len(actual_racks) == 1 else None
	# Disable scan_mode on short-pick submit so ERPNext validate_picked_items permits picked < stock_qty.
	doc.pick_manually = 1
	doc.scan_mode = 0 if (submit and short_keys) else 1
	doc.custom_scanner_pick_state = json.dumps(normalized)
	doc.custom_picking_status = picking_status(progress, guide)
	if submit:
		_apply_picking_timer(doc, actor, finalize=True)
		doc.submit()
		mark_mother_labels_empty([s["qr_value"] for s in normalized if s.get("qr_value")])
		sync_info = _sync_fulfillment_run(doc, submitted=True, run_doc=run_doc)
		if reason_text:
			history.append({"short_pick_reason": reason_text})
		record_history(doc, "Pick List", history)
		return {
			"name": doc.name,
			"docstatus": doc.docstatus,
			"picking_duration_label": getattr(doc, "custom_picking_duration_label", "") or "",
			**sync_info,
		}
	if normalized:
		_apply_picking_timer(doc, actor, finalize=False)
	doc.save()
	if normalized:
		_sync_fulfillment_run(doc, submitted=False, run_doc=run_doc, current_progress_uom=progress_uom)
	return draft_payload(doc)


def picking_status(progress, guide):
	if all(abs(progress[key] - row["stock_qty"]) <= 0.000001 for key, row in guide.items()):
		return "Picked"
	return "Partially Picked" if any(qty > 0 for qty in progress.values()) else "Not Picked"
