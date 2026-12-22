import unittest
from unittest.mock import patch

import frappe
from wms_app.wms_app.stock_entry_source import source_list_detail


class SourceListTests(unittest.TestCase):
	def document(self, request_type, rows, **values):
		return frappe._dict(name="MR-1", material_request_type=request_type, company="ROPI",
			status="Pending", transaction_date="2026-10-08", items=[frappe._dict(row) for row in rows],
			check_permission=lambda permission: None, **values)

	def test_transfer_preserves_multiple_destinations_without_item_summary(self):
		doc = self.document("Material Transfer", [
			{"warehouse": "T1", "from_warehouse": "S"},
			{"warehouse": "T2", "from_warehouse": "S"},
		])
		data = source_list_detail(doc, "Material Request")
		self.assertEqual(data["group_label"], "Tujuan: T1, T2")
		self.assertEqual(data["source_warehouses"], ["S"])
		self.assertEqual(data["target_warehouses"], ["T1", "T2"])
		self.assertNotIn("item_summary", data)

	def test_material_issue_warehouse_is_source_not_destination(self):
		data = source_list_detail(self.document("Material Issue", [{"warehouse": "S"}]), "Material Request")
		self.assertEqual(data["group_label"], "Asal: S")
		self.assertEqual(data["target_warehouses"], [])

	def test_customer_name_lookup_respects_read_permissions(self):
		doc = self.document("Customer Provided", [{"warehouse": "T"}], customer="C1")
		with patch.object(frappe, "has_permission", return_value=False), patch.object(frappe, "get_list") as lookup:
			self.assertEqual(source_list_detail(doc, "Material Request")["group_label"], "C1")
			lookup.assert_not_called()
		with patch.object(frappe, "has_permission", return_value=True), patch.object(frappe, "get_list", return_value=[frappe._dict(customer_name="Toko A")]):
			self.assertEqual(source_list_detail(doc, "Material Request")["group_label"], "Toko A")

	def test_transit_entry_clears_add_to_transit_for_v16_51(self):
		from types import SimpleNamespace
		from wms_app.wms_app import stock_entry_source as mod

		draft = SimpleNamespace(company="", purpose="", set_stock_entry_type=lambda: None, as_dict=lambda: {"doctype": "Stock Entry"})
		item_row = SimpleNamespace(item_code="ITEM-1", qty=2, stock_uom="Nos", uom="Nos", conversion_factor=1)
		mapped = SimpleNamespace(company="ROPI", purpose="Material Transfer", add_to_transit=1, items=[item_row])
		mapped.set = lambda field, value: setattr(mapped, field, value)
		stock_item = SimpleNamespace(name="ITEM-1", is_stock_item=1, disabled=0, stock_uom="Nos", uoms=[], check_permission=lambda p: None)
		with (
			patch.object(mod, "_check_source", return_value=SimpleNamespace()),
			patch.object(frappe, "new_doc", return_value=draft),
			patch.object(mod, "make_stock_in_entry", return_value=mapped),
			patch.object(frappe, "get_doc", return_value=stock_item),
		):
			doc = mod.make_source_doc("Transit Entry", "SE-TRANSIT-1", "ROPI", "Material Transfer")
		self.assertEqual(doc.add_to_transit, 0)

	def test_subcontracting_inward_receive_calls_make_rm_stock_entry_inward(self):
		from types import SimpleNamespace
		from wms_app.wms_app import stock_entry_source as mod

		draft = SimpleNamespace(company="", purpose="", set_stock_entry_type=lambda: None, as_dict=lambda: {"doctype": "Stock Entry"})
		item_row = SimpleNamespace(item_code="ITEM-1", qty=1, stock_uom="Nos", uom="Nos", conversion_factor=1)
		mapped = SimpleNamespace(doctype="Stock Entry", company="ROPI", purpose="Receive from Customer", items=[item_row])
		mapped.as_dict = lambda: {"doctype": "Stock Entry"}
		mapped.set = lambda field, value: setattr(mapped, field, value)
		called = []
		source = SimpleNamespace(make_rm_stock_entry_inward=lambda: (called.append("make_rm_stock_entry_inward"), mapped)[1])
		stock_item = SimpleNamespace(name="ITEM-1", is_stock_item=1, disabled=0, stock_uom="Nos", uoms=[], check_permission=lambda p: None)
		with (
			patch.object(mod, "_check_source", return_value=source),
			patch.object(frappe, "new_doc", return_value=draft),
			patch.object(frappe, "get_doc", return_value=stock_item),
		):
			doc = mod.make_source_doc("Subcontracting Inward Order — Receive from Customer", "SCIO-1", "ROPI", "Receive from Customer")
		self.assertEqual(called, ["make_rm_stock_entry_inward"])
		self.assertEqual(doc.purpose, "Receive from Customer")
