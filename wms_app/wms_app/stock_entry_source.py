"""Native Get Items From sources for the Stock Entry scanner."""

import json
import math

import frappe
from frappe import _
from frappe.utils import flt, nowdate, nowtime

from erpnext.accounts.doctype.purchase_invoice.purchase_invoice import make_stock_entry as from_invoice
from erpnext.manufacturing.doctype.bom.bom import get_bom_items
from erpnext.stock.doctype.material_request.material_request import make_stock_entry as from_request
from erpnext.stock.doctype.stock_entry.stock_entry import get_expired_batch_items, make_stock_in_entry

from wms_app.wms_app.scan_uom import conversion_factor, default_inventory_uom


SOURCE_TYPES = ("Material Request", "BOM", "Purchase Invoice", "Transit Entry", "Expired Batches")

INWARD_PURPOSES = {
	"Subcontracting Inward Order — Receive from Customer": "Receive from Customer",
	"Subcontracting Inward Order — Return Raw Material to Customer": "Return Raw Material to Customer",
	"Subcontracting Inward Order — Subcontracting Delivery": "Subcontracting Delivery",
	"Subcontracting Inward Order — Subcontracting Return": "Subcontracting Return",
}
INWARD_SOURCE_TYPES = tuple(INWARD_PURPOSES)
SOURCE_PURPOSES = {
	"Material Receipt": ("Material Request", "Purchase Invoice"),
	"Material Issue": ("Material Request", "BOM", "Expired Batches"),
	"Material Transfer": ("Material Request", "BOM", "Transit Entry"),
	"Material Transfer for Manufacture": ("Work Order", "Job Card", "BOM"),
	"Material Consumption for Manufacture": ("Work Order", "BOM"),
	"Manufacture": ("Work Order", "BOM"),
	"Repack": ("BOM",),
	"Send to Subcontractor": ("Purchase Order", "Subcontracting Order"),
	"Disassemble": ("Work Order", "Source Stock Entry", "BOM"),
	"Receive from Customer": ("Subcontracting Inward Order — Receive from Customer",),
	"Return Raw Material to Customer": ("Subcontracting Inward Order — Return Raw Material to Customer",),
	"Subcontracting Delivery": ("Subcontracting Inward Order — Subcontracting Delivery",),
	"Subcontracting Return": ("Subcontracting Inward Order — Subcontracting Return",),
}
SOURCE_DOCTYPES = {
	"Transit Entry": "Stock Entry",
	"Source Stock Entry": "Stock Entry",
	"Work Order": "Work Order",
	"Job Card": "Job Card",
	"Purchase Order": "Purchase Order",
	"Subcontracting Order": "Subcontracting Order",
	**{source_type: "Subcontracting Inward Order" for source_type in INWARD_SOURCE_TYPES},
}


def allowed_sources(purpose):
	return list(SOURCE_PURPOSES.get(purpose, ()))


def all_source_types():
	return list(dict.fromkeys(source for sources in SOURCE_PURPOSES.values() for source in sources))


def source_purposes(source_type):
	return [purpose for purpose, sources in SOURCE_PURPOSES.items() if source_type in sources]


def default_source_purpose(source_type):
	if source_type in ("BOM", "Work Order"):
		return "Manufacture"
	purposes = source_purposes(source_type)
	return purposes[0] if len(purposes) == 1 else None


def source_options(value):
	if isinstance(value, str):
		try:
			value = json.loads(value)
		except ValueError:
			frappe.throw(_("Invalid source options."))
	if value is None:
		value = {}
	if not isinstance(value, dict):
		frappe.throw(_("Invalid source options."))
	qty_value = value.get("qty", 1)
	qty = None if qty_value in (None, "") else flt(qty_value)
	if qty is not None and (not math.isfinite(qty) or qty <= 0 or qty > 1000000):
		frappe.throw(_("Quantity must be positive and at most 1,000,000."))
	return {
		"qty": qty,
		"fetch_exploded": 1 if str(value.get("fetch_exploded", 1)) not in ("0", "false", "False") else 0,
		"source_stock_entry": str(value.get("source_stock_entry") or "").strip(),
	}


def _source_doctype(source_type):
	return SOURCE_DOCTYPES.get(source_type, source_type)


def _as_document(value):
	if isinstance(value, dict):
		return frappe.get_doc(dict(value))
	return value if hasattr(value, "doctype") and hasattr(value, "as_dict") else frappe.get_doc(value)


def _check_source(source_type, source_name, company, purpose, *, lock=False):
	if source_type not in allowed_sources(purpose):
		frappe.throw(_("This source is not available for the selected Stock Entry purpose."))
	if source_type == "Expired Batches":
		if not frappe.has_permission("Batch", "read"):
			frappe.throw(_("You do not have permission to read batches."), frappe.PermissionError)
		return None
	if not source_name:
		frappe.throw(_("Select a source document."))
	doctype = _source_doctype(source_type)
	if lock:
		frappe.db.get_value(doctype, source_name, "name", for_update=True)
	source = frappe.get_doc(doctype, source_name)
	source.check_permission("read")
	if source_type == "BOM":
		if not source.is_active or source.docstatus != 1:
			frappe.throw(_("Select an active, submitted BOM."))
		if source.company and source.company != company:
			frappe.throw(_("Select a BOM for this company."))
		return source
	if (source.company and source.company != company) or source.docstatus != 1:
		frappe.throw(_("Select a submitted source document for this company."))
	if source_type == "Material Request":
		request_type = {
			"Material Receipt": "Customer Provided",
			"Material Issue": "Material Issue",
			"Material Transfer": "Material Transfer",
		}[purpose]
		if source.material_request_type != request_type or source.status in ("Transferred", "Issued", "Cancelled", "Stopped"):
			frappe.throw(_("This Material Request is not available for the selected purpose."))
		if source.work_order or source.job_card:
			frappe.throw(_("Use the Work Order or Job Card source for manufacturing requests."))
	elif source_type == "Transit Entry":
		if source.purpose != "Material Transfer" or not source.add_to_transit or flt(source.per_transferred) >= 100:
			frappe.throw(_("Select an open Transit Entry."))
	elif source_type == "Work Order":
		if source.status in ("Stopped", "Cancelled"):
			frappe.throw(_("Select an open Work Order."))
	elif source_type == "Job Card":
		if source.status in ("Completed", "Cancelled"):
			frappe.throw(_("Select an open Job Card."))
	elif source_type == "Source Stock Entry":
		if source.purpose != "Manufacture":
			frappe.throw(_("Disassembly source must be a submitted Manufacture Stock Entry."))
	elif source_type == "Purchase Order":
		if not source.is_subcontracted or source.status in ("Completed", "Cancelled", "Closed"):
			frappe.throw(_("Select an open subcontracted Purchase Order."))
	elif source_type == "Subcontracting Order":
		if source.status in ("Completed", "Cancelled", "Closed"):
			frappe.throw(_("Select an open Subcontracting Order."))
	return source


def list_source_names(source_type, company=None, purpose=None, query="", details=False):
	if source_type not in all_source_types() or (purpose and source_type not in allowed_sources(purpose)):
		frappe.throw(_("This source is not available for the selected Stock Entry purpose."))
	if source_type == "Expired Batches":
		return []
	doctype = _source_doctype(source_type)
	filters = {"docstatus": 1}
	if company and source_type != "BOM":
		filters["company"] = company
	if source_type == "Material Request":
		request_types = {
			"Material Receipt": "Customer Provided",
			"Material Issue": "Material Issue",
			"Material Transfer": "Material Transfer",
		}
		filters["material_request_type"] = request_types[purpose] if purpose else ["in", list(request_types.values())]
		filters["status"] = ["not in", ["Transferred", "Issued", "Cancelled", "Stopped"]]
	elif source_type == "BOM":
		filters["is_active"] = 1
	elif source_type == "Transit Entry":
		filters.update({"purpose": "Material Transfer", "add_to_transit": 1, "per_transferred": ["<", 100]})
	elif source_type == "Work Order":
		filters["status"] = ["not in", ["Stopped", "Cancelled"]]
	elif source_type == "Job Card":
		filters["status"] = ["not in", ["Completed", "Cancelled"]]
	elif source_type == "Source Stock Entry":
		filters["purpose"] = "Manufacture"
	elif source_type == "Purchase Order":
		filters.update({"is_subcontracted": 1, "status": ["not in", ["Completed", "Cancelled", "Closed"]]})
	elif source_type == "Subcontracting Order":
		filters["status"] = ["not in", ["Completed", "Cancelled", "Closed"]]
	query = str(query or "").strip()[:100]
	or_filters = None
	if query:
		pattern = "%" + query.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
		meta = frappe.get_meta(doctype)
		fields = ["name"] + [field for field in ("title", "customer", "supplier", "set_warehouse", "set_from_warehouse") if meta.has_field(field)]
		or_filters = [[doctype, field, "like", pattern] for field in fields]
		if source_type == "Material Request":
			or_filters.extend([["Material Request Item", field, "like", pattern] for field in ("warehouse", "from_warehouse")])
	if not details:
		return frappe.get_list(doctype, filters=filters, or_filters=or_filters, pluck="name",
			order_by="modified desc", limit_page_length=30, distinct=True)
	if source_type == "Material Request":
		headers = frappe.get_list(
			doctype, filters=filters, or_filters=or_filters,
			fields=["name", "company", "status", "material_request_type", "transaction_date", "modified", "set_from_warehouse", "set_warehouse"],
			order_by="modified desc", limit_page_length=30, distinct=True,
		)
		if not headers:
			return []
		mr_names = [h.name for h in headers]
		wh_by_mr = {}
		from_by_mr = {}
		for row in frappe.get_all(
			"Material Request Item",
			filters={"parent": ("in", mr_names)},
			fields=["parent", "warehouse", "from_warehouse"],
			limit_page_length=0,
		):
			if row.warehouse:
				wh_by_mr.setdefault(row.parent, set()).add(row.warehouse)
			if row.from_warehouse:
				from_by_mr.setdefault(row.parent, set()).add(row.from_warehouse)
		result = []
		for h in headers:
			req_type = h.get("material_request_type")
			warehouses = sorted(wh_by_mr.get(h.name, ())) or ([h.set_warehouse] if h.get("set_warehouse") else [])
			sources = sorted(from_by_mr.get(h.name, ())) or ([h.set_from_warehouse] if h.get("set_from_warehouse") else [])
			if req_type == "Material Issue":
				sources, targets = warehouses, []
			else:
				targets = warehouses
			label = ("Tujuan: " + ", ".join(targets)) if targets else ("Asal: " + ", ".join(sources)) if sources else req_type or source_type
			key = ("target:" + "|".join(targets)) if targets else ("source:" + "|".join(sources)) if sources else source_type
			result.append({
				"name": h.name, "group_key": key, "group_label": label,
				"company": h.get("company"), "status": h.get("status"),
				"purpose": req_type or source_type,
				"date": h.get("transaction_date") or h.modified,
				"source_warehouses": sources, "target_warehouses": targets,
			})
		return result
	meta = frappe.get_meta(doctype)
	candidate_fields = (
		"name", "company", "status", "purpose", "transaction_date", "posting_date", "modified",
		"from_warehouse", "to_warehouse", "source_warehouse", "wip_warehouse", "fg_warehouse",
		"customer", "customer_name", "supplier", "supplier_name",
	)
	header_fields = [f for f in candidate_fields if f == "name" or meta.has_field(f)]
	headers = frappe.get_list(
		doctype, filters=filters, or_filters=or_filters, fields=header_fields,
		order_by="modified desc", limit_page_length=30, distinct=True,
	)
	if not headers:
		return []

	names = [h.name for h in headers]
	s_by_doc = {}
	t_by_doc = {}
	if doctype == "Stock Entry":
		for row in frappe.get_all(
			"Stock Entry Detail",
			filters={"parent": ("in", names)},
			fields=["parent", "s_warehouse", "t_warehouse"],
			limit_page_length=0,
		):
			if row.s_warehouse:
				s_by_doc.setdefault(row.parent, set()).add(row.s_warehouse)
			if row.t_warehouse:
				t_by_doc.setdefault(row.parent, set()).add(row.t_warehouse)

	party_names = {}
	for party_type, id_field, name_field in (
		("Customer", "customer", "customer_name"),
		("Supplier", "supplier", "supplier_name"),
	):
		missing_ids = sorted({
			h.get(id_field) for h in headers
			if h.get(id_field) and not h.get(name_field)
		})
		if missing_ids and frappe.has_permission(party_type, "read"):
			for p in frappe.get_list(
				party_type,
				filters={"name": ("in", missing_ids)},
				fields=["name", name_field],
				limit_page_length=0,
			):
				party_names[(party_type, p.name)] = p.get(name_field) or p.name

	result = []
	for h in headers:
		sources = sorted(s_by_doc.get(h.name, ()))
		targets = sorted(t_by_doc.get(h.name, ()))
		if not sources:
			src_wh = h.get("from_warehouse") or h.get("source_warehouse")
			if src_wh:
				sources = [src_wh]
		if not targets:
			tgt_wh = h.get("to_warehouse") or h.get("fg_warehouse") or h.get("wip_warehouse")
			if tgt_wh:
				targets = [tgt_wh]
		party = h.get("customer") or h.get("supplier")
		party_name = h.get("customer_name") or h.get("supplier_name")
		if party and not party_name:
			party_type = "Customer" if h.get("customer") else "Supplier"
			party_name = party_names.get((party_type, party)) or party
		label = party_name or ("Tujuan: " + ", ".join(targets) if targets else "Asal: " + ", ".join(sources) if sources else source_type)
		key = ("party:" + party) if party else ("target:" + "|".join(targets)) if targets else ("source:" + "|".join(sources)) if sources else source_type
		result.append({
			"name": h.name, "group_key": key, "group_label": label,
			"company": h.get("company"), "status": h.get("status"),
			"purpose": h.get("purpose") or source_type,
			"date": h.get("transaction_date") or h.get("posting_date") or h.modified,
			"source_warehouses": sources, "target_warehouses": targets,
		})
	return result


def source_list_detail(doc, source_type, party_cache=None):
	doc.check_permission("read")
	request_type = doc.get("material_request_type")
	items = doc.get("items") or []
	if source_type == "Material Request":
		warehouses = sorted({row.warehouse for row in items if row.warehouse})
		sources = sorted({row.from_warehouse for row in items if row.from_warehouse})
		if request_type == "Material Issue":
			sources, targets = warehouses, []
		else:
			targets = warehouses
	else:
		sources = sorted({row.get("s_warehouse") for row in items if row.get("s_warehouse")})
		targets = sorted({row.get("t_warehouse") for row in items if row.get("t_warehouse")})
		if not sources and doc.get("from_warehouse"):
			sources = [doc.from_warehouse]
		if not targets and doc.get("to_warehouse"):
			targets = [doc.to_warehouse]
	party = doc.get("customer") or doc.get("supplier")
	party_name = doc.get("customer_name") or doc.get("supplier_name") or party
	if party and not (doc.get("customer_name") or doc.get("supplier_name")):
		party_type = "Customer" if doc.get("customer") else "Supplier"
		cache_key = (party_type, party)
		if party_cache is not None and cache_key in party_cache:
			party_name = party_cache[cache_key]
		else:
			field = "customer_name" if party_type == "Customer" else "supplier_name"
			if frappe.has_permission(party_type, "read"):
				matches = frappe.get_list(party_type, filters={"name": party}, fields=[field], limit_page_length=1)
				if matches:
					party_name = matches[0].get(field) or party
			if party_cache is not None:
				party_cache[cache_key] = party_name
	label = party_name or ("Tujuan: " + ", ".join(targets) if targets else "Asal: " + ", ".join(sources) if sources else request_type or source_type)
	key = ("party:" + party) if party else ("target:" + "|".join(targets)) if targets else ("source:" + "|".join(sources)) if sources else source_type
	return {"name": doc.name, "group_key": key, "group_label": label,
		"company": doc.get("company"), "status": doc.get("status"),
		"purpose": request_type or doc.get("purpose") or source_type,
		"date": doc.get("transaction_date") or doc.get("posting_date") or doc.modified,
		"source_warehouses": sources, "target_warehouses": targets}


def source_context(source_type, source_name, company=None, purpose=None):
	"""Use the selected document for company and any purpose it fixes."""
	if source_type == "Expired Batches":
		return company, "Material Issue"
	if source_type not in SOURCE_TYPES + tuple(SOURCE_DOCTYPES) or (source_type != "Expired Batches" and not source_name):
		frappe.throw(_("Select a source document."))
	if source_type in INWARD_SOURCE_TYPES:
		purpose = INWARD_PURPOSES[source_type]
	elif source_type == "Job Card":
		purpose = "Material Transfer for Manufacture"
	elif source_type == "Source Stock Entry":
		purpose = "Disassemble"
	elif source_type in ("Purchase Order", "Subcontracting Order"):
		purpose = "Send to Subcontractor"
	elif source_type == "Purchase Invoice":
		purpose = "Material Receipt"
	elif source_type == "Material Request":
		source = frappe.get_doc("Material Request", source_name)
		source.check_permission("read")
		purpose = {"Customer Provided": "Material Receipt", "Material Issue": "Material Issue", "Material Transfer": "Material Transfer"}.get(source.material_request_type)
	elif source_type in ("BOM", "Work Order"):
		if purpose not in source_purposes(source_type):
			purpose = default_source_purpose(source_type)
		if purpose not in source_purposes(source_type):
			frappe.throw(_("Choose a compatible Stock Entry purpose for this source."))
	source = frappe.get_doc(_source_doctype(source_type), source_name)
	source.check_permission("read")
	if source_type == "Transit Entry":
		purpose = "Material Transfer"
	return getattr(source, "company", None) or company, purpose


def _fill_missing_uom(row, item):
	"""Use the Item inventory UOM without changing the source stock quantity."""
	if row.uom:
		return
	stock_qty = flt(row.qty) * flt(row.conversion_factor or 1)
	row.uom = default_inventory_uom(item)
	row.conversion_factor = conversion_factor(item, row.uom)
	row.qty = flt(stock_qty / row.conversion_factor)


def make_source_doc(source_type, source_name, company, purpose, options=None, *, lock=False):
	"""Build a fresh unsaved Stock Entry using the same source mappers as Desk."""
	options = source_options(options)
	source = _check_source(source_type, source_name, company, purpose, lock=lock)
	doc = frappe.new_doc("Stock Entry")
	doc.company = company
	doc.purpose = purpose
	doc.set_stock_entry_type()
	if source_type == "Material Request":
		doc = from_request(source_name, target_doc=frappe.as_json(doc.as_dict()))
	elif source_type == "Purchase Invoice":
		doc = from_invoice(source_name, target_doc=frappe.as_json(doc.as_dict()))
	elif source_type == "Transit Entry":
		doc = make_stock_in_entry(source_name, target_doc=frappe.as_json(doc.as_dict()))
		doc.add_to_transit = 0
	elif source_type == "BOM":
		qty = options["qty"] or 1
		if purpose in ("Disassemble", "Manufacture", "Repack", "Material Transfer for Manufacture", "Material Consumption for Manufacture"):
			doc.bom_no = source_name
			doc.from_bom = 1
			doc.use_multi_level_bom = options["fetch_exploded"]
			doc.fg_completed_qty = qty
			doc.posting_date = nowdate()
			doc.posting_time = nowtime()
			doc.get_items()
		else:
			for item in get_bom_items(source_name, company, qty, options["fetch_exploded"]):
				doc.append("items", {"item_code": item.item_code, "qty": item.qty, "uom": item.stock_uom,
					"stock_uom": item.stock_uom, "conversion_factor": item.conversion_factor or 1,
					"expense_account": item.expense_account, "project": item.project})
	elif source_type == "Work Order":
		from erpnext.manufacturing.doctype.work_order.work_order import make_stock_entry

		qty = options["qty"] or (1 if purpose == "Disassemble" else None)
		doc = _as_document(make_stock_entry(
			source_name,
			purpose,
			qty,
			target_warehouse=None,
			source_stock_entry=options["source_stock_entry"] or None,
		))
	elif source_type == "Job Card":
		from erpnext.manufacturing.doctype.job_card.job_card import make_stock_entry

		doc = _as_document(make_stock_entry(source_name))
	elif source_type == "Source Stock Entry":
		doc.source_stock_entry = source_name
		doc.fg_completed_qty = options["qty"] or 1
		doc.get_items()
	elif source_type in ("Purchase Order", "Subcontracting Order"):
		from erpnext.stock.doctype.stock_entry.stock_entry import get_items_from_subcontract_order

		if source_type == "Purchase Order":
			doc.purchase_order = source_name
		else:
			doc.subcontracting_order = source_name
		doc = _as_document(get_items_from_subcontract_order(source_name, target_doc=frappe.as_json(doc.as_dict())))
	elif source_type in INWARD_SOURCE_TYPES:
		method = {
			"Subcontracting Inward Order — Receive from Customer": "make_rm_stock_entry_inward",
			"Subcontracting Inward Order — Return Raw Material to Customer": "make_rm_return",
			"Subcontracting Inward Order — Subcontracting Delivery": "make_subcontracting_delivery",
			"Subcontracting Inward Order — Subcontracting Return": "make_subcontracting_return",
		}[source_type]
		doc = _as_document(getattr(source, method)())
	elif source_type == "Expired Batches":
		for row in get_expired_batch_items():
			warehouse = frappe.get_doc("Warehouse", row.warehouse)
			if warehouse.company == company and frappe.has_permission("Warehouse", "read", doc=warehouse):
				doc.append("items", {"item_code": row.item, "qty": row.qty, "uom": row.stock_uom,
					"stock_uom": row.stock_uom, "conversion_factor": 1,
					"s_warehouse": row.warehouse, "batch_no": row.batch_no,
					"use_serial_batch_fields": 1})
	if not doc.company:
		doc.company = company
	if doc.purpose != purpose or doc.company != company:
		frappe.throw(_("The source document maps to a different company or Stock Entry purpose."))

	rows = []
	for row in list(doc.items):
		if flt(row.qty) <= 0:
			continue
		item = frappe.get_doc("Item", row.item_code)
		item.check_permission("read")
		if not item.is_stock_item or item.disabled:
			continue
		if not row.stock_uom:
			row.stock_uom = item.stock_uom
		_fill_missing_uom(row, item)
		if not row.conversion_factor:
			row.conversion_factor = conversion_factor(item, row.uom)
		if flt(row.conversion_factor) <= 0:
			frappe.throw(_("Invalid UOM conversion in source item {0}.").format(item.name))
		rows.append(row)
	doc.set("items", rows)
	if not rows:
		frappe.throw(_("No stock items remain in this source document."))
	if len(rows) > 200:
		frappe.throw(_("This source has more than 200 item rows."))
	return doc


def guide_rows(doc):
	return [{
		"key": str(i), "item_code": row.item_code, "item_name": row.item_name or row.item_code,
		"qty": flt(row.qty), "uom": row.uom, "stock_qty": flt(row.qty) * flt(row.conversion_factor),
		"s_warehouse": row.s_warehouse or "", "t_warehouse": row.t_warehouse or "",
		"batch_no": row.batch_no or "",
		"is_finished_item": bool(row.is_finished_item),
		"secondary_item_type": row.secondary_item_type or "",
		"valuation_type": row.valuation_type or "",
	} for i, row in enumerate(doc.items)]
