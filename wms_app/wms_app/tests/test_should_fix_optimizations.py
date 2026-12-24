"""Unit tests for Should Fix optimizations #6 (history indexes & batched perms) and #7 (no N+1 get_doc)."""

import json
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from wms_app.wms_app import order_packing, scan_history, stock_entry_source, stock_opname
from wms_app.wms_app.doctype.scanner_scan_history import scanner_scan_history


class ShouldFixOptimizationTests(unittest.TestCase):
	def test_scan_history_on_doctype_update_adds_composite_indexes(self):
		added = []
		fake_db = SimpleNamespace(add_index=lambda dt, cols: added.append((dt, tuple(cols))))
		with patch.object(scanner_scan_history.frappe, "db", fake_db):
			scanner_scan_history.on_doctype_update()
		self.assertEqual(added, [
			("Scanner Scan History", ("scanned_by", "recorded_at")),
			("Scanner Scan History", ("scanned_by", "reference_doctype", "recorded_at")),
		])

	def test_get_history_batches_permission_checks_and_honors_custom_hooks(self):
		rows = [
			SimpleNamespace(
				name="H1", recorded_at="2026-12-24 10:00:00", scanned_by="kru@ropi.co.id",
				company="ROPI", operation="Material Transfer",
				reference_doctype="Stock Entry", reference_name="STE-001",
				source_doctype=None, source_name=None,
				details=json.dumps([{"item_code": "BB-01", "qty": 1}]),
			),
			SimpleNamespace(
				name="H2", recorded_at="2026-12-24 09:59:00", scanned_by="kru@ropi.co.id",
				company="ROPI", operation="Material Transfer",
				reference_doctype="Stock Entry", reference_name="STE-DENIED",
				source_doctype=None, source_name=None,
				details=json.dumps([{"item_code": "BB-02", "qty": 1}]),
			),
			SimpleNamespace(
				name="H3", recorded_at="2026-12-24 09:58:00", scanned_by="kru@ropi.co.id",
				company="ROPI", operation="Pick List",
				reference_doctype="Pick List", reference_name="PL-001",
				source_doctype=None, source_name=None,
				details=json.dumps([{"item_code": "BB-01", "qty": 2}]),
			),
		]
		get_list_calls = []

		def fake_get_list(dt, **kw):
			get_list_calls.append((dt, kw.get("filters")))
			return ["STE-001"]

		def fake_has_perm(dt, ptype="read", doc=None):
			if doc is None:
				return True
			return dt == "Pick List" and doc == "PL-001"

		with (
			patch.object(scan_history.frappe, "session", SimpleNamespace(user="kru@ropi.co.id")),
			patch.object(scan_history.frappe, "get_all", side_effect=lambda dt, **kw: rows if dt == "Scanner Scan History" else [SimpleNamespace(name="BB-01", item_name="Tepung")]),
			patch.object(scan_history.frappe, "get_hooks", return_value={"Pick List": ["custom.perm"]}),
			patch.object(scan_history.frappe, "has_permission", side_effect=fake_has_perm) as perm_mock,
			patch.object(scan_history.frappe, "get_list", side_effect=fake_get_list),
		):
			out = scan_history.get_history()

		# Stock Entry used 1 batched get_list instead of per-doc has_permission; Pick List fell back to custom hook
		self.assertEqual([r.reference_name for r in out["rows"]], ["STE-001", "PL-001"])
		self.assertEqual(len(get_list_calls), 1)
		self.assertEqual(get_list_calls[0][0], "Stock Entry")
		self.assertEqual(out["rows"][0].details[0]["item_name"], "Tepung")
		per_doc_calls = [c for c in perm_mock.call_args_list if c.kwargs.get("doc") is not None]
		self.assertEqual(len(per_doc_calls), 1)
		self.assertEqual(per_doc_calls[0].kwargs["doc"], "PL-001")

	def test_list_source_documents_batches_non_mr_sources_without_get_doc(self):
		se_headers = [
			SimpleNamespace(
				name="STE-TR-1", company="ROPI", status="Submitted", purpose="Material Transfer",
				posting_date="2026-12-24", modified="2026-12-24 10:00:00",
				from_warehouse="", to_warehouse="",
				get=lambda k, d=None: getattr(se_headers[0], k, d),
			),
			SimpleNamespace(
				name="STE-TR-2", company="ROPI", status="Submitted", purpose="Material Transfer",
				posting_date="2026-12-24", modified="2026-12-24 09:00:00",
				from_warehouse="WH-SRC", to_warehouse="WH-TGT",
				get=lambda k, d=None: getattr(se_headers[1], k, d),
			),
		]
		detail_rows = [
			SimpleNamespace(parent="STE-TR-1", s_warehouse="WH-A", t_warehouse="WH-TRANSIT"),
		]
		meta = SimpleNamespace(has_field=lambda f: f in ("company", "status", "purpose", "posting_date", "modified", "from_warehouse", "to_warehouse"))
		with (
			patch.object(stock_entry_source.frappe, "get_meta", return_value=meta),
			patch.object(stock_entry_source.frappe, "get_list", return_value=se_headers),
			patch.object(stock_entry_source.frappe, "get_all", return_value=detail_rows),
			patch.object(stock_entry_source.frappe, "get_doc", side_effect=AssertionError("must not call get_doc in N+1 loop")),
		):
			res = stock_entry_source.list_source_names("Transit Entry", company="ROPI", purpose="Material Transfer", details=True)

		self.assertEqual(len(res), 2)
		self.assertEqual(res[0]["source_warehouses"], ["WH-A"])
		self.assertEqual(res[0]["target_warehouses"], ["WH-TRANSIT"])
		self.assertEqual(res[1]["source_warehouses"], ["WH-SRC"])
		self.assertEqual(res[1]["target_warehouses"], ["WH-TGT"])

	def test_order_packing_and_stock_opname_use_get_cached_doc_for_items(self):
		item_a = SimpleNamespace(
			name="BB-01", item_name="Ragi", stock_uom="g", has_batch_no=1,
			uoms=[SimpleNamespace(uom="Kg", conversion_factor=1000.0)],
			get=lambda f, d=None: "Kg" if f == "custom_default_inventory_unit_of_measure" else d,
			check_permission=Mock(),
		)
		# 1. order_packing._item_uom_meta uses get_cached_doc
		with (
			patch.object(order_packing.frappe.db, "exists", return_value=True),
			patch.object(order_packing.frappe, "get_cached_doc", return_value=item_a) as cached_mock,
			patch.object(order_packing.frappe, "get_doc", side_effect=AssertionError("must use get_cached_doc")),
		):
			meta = order_packing._item_uom_meta(["BB-01", "BB-01"])
		self.assertIs(meta["BB-01"], item_a)
		cached_mock.assert_called_once_with("Item", "BB-01")

		# 2. stock_opname.create_stock_reconciliation uses get_cached_doc and batched Item/Batch queries
		wh = SimpleNamespace(name="WH-1", company="ROPI")
		sr = SimpleNamespace(
			name="SR-001", docstatus=0, items=[],
			meta=SimpleNamespace(has_field=lambda f: False),
			insert=Mock(), add_comment=Mock(),
		)
		sr.get = lambda k, d=None: getattr(sr, k, d)
		sr.append = lambda _f, r: sr.items.append(r)

		def fake_get_all(dt, **kw):
			if dt == "Item":
				return ["BB-01"]
			if dt == "Batch":
				return [SimpleNamespace(name="B-1", item="BB-01")]
			return []

		with (
			patch.object(stock_opname, "_require_opname_create"),
			patch.object(stock_opname, "_idempotency_get", return_value=None),
			patch.object(stock_opname, "_idempotency_set"),
			patch.object(stock_opname, "_check_warehouse", return_value=wh),
			patch.object(stock_opname, "_collect_warehouse_snapshot", return_value=[{"item_code": "BB-01", "batch_no": "B-1", "system_qty": 1000.0}]),
			patch.object(stock_opname, "_resolve_adjustment_account", return_value="5110.020 - ROPI"),
			patch.object(stock_opname.frappe, "get_all", side_effect=fake_get_all),
			patch.object(stock_opname.frappe, "new_doc", return_value=sr),
			patch.object(stock_opname.frappe, "get_meta", return_value=SimpleNamespace(has_field=lambda f: False)),
			patch.object(stock_opname.frappe, "get_cached_doc", return_value=item_a) as op_cached,
			patch.object(stock_opname.frappe, "get_doc", side_effect=AssertionError("must use get_cached_doc for items")),
			patch.object(stock_opname, "record_history"),
		):
			out = stock_opname.create_stock_reconciliation(
				warehouse="WH-1", company="ROPI",
				entries=[{"item_code": "BB-01", "batch_no": "B-1", "stock_qty": 2000.0, "entry_type": "scan"}],
			)
		self.assertEqual(out["name"], "SR-001")
		op_cached.assert_called_once_with("Item", "BB-01")
