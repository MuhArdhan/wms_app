"""Unit tests for manual Repack Stock Entry submission in wms_app."""

import importlib
import unittest
from types import SimpleNamespace
from unittest import mock


class FakeDoc:
	def __init__(self):
		self.name = "MAT-STE-REPACK-001"
		self.docstatus = 0
		self.company = None
		self.purpose = None
		self.stock_entry_type = None
		self.from_warehouse = None
		self.to_warehouse = None
		self.items = []

	def set_stock_entry_type(self):
		self.stock_entry_type = self.purpose

	def append(self, table, row):
		assert table == "items"
		self.items.append(row)

	def insert(self):
		return self

	def submit(self):
		self.docstatus = 1
		return self


class TestManualRepack(unittest.TestCase):
	def setUp(self):
		self.api = importlib.import_module("wms_app.wms_app.stock_entry_scan")

	def _fake_item(self, code):
		return SimpleNamespace(
			name=code,
			item_name=code,
			stock_uom="Pcs",
			disabled=0,
			is_stock_item=1,
			has_variants=0,
			end_of_life=None,
			has_batch_no=0,
			has_serial_no=0,
			barcodes=[],
			uoms=[],
			check_permission=lambda *a, **kw: True,
		)

	def _fake_db(self):
		return SimpleNamespace(exists=lambda *a, **kw: True, get_value=lambda *a, **kw: None)

	def test_manual_repack_submits_source_and_target_in_same_warehouse(self):
		created = FakeDoc()
		items_by_code = {
			"TEPUNG-ZAK": self._fake_item("TEPUNG-ZAK"),
			"TEPUNG-1KG": self._fake_item("TEPUNG-1KG"),
		}
		with (
			mock.patch.object(self.api, "_require_stock_entry_access"),
			mock.patch.object(self.api.frappe, "db", self._fake_db()),
			mock.patch.object(
				self.api.frappe,
				"get_doc",
				side_effect=lambda dt, name=None: SimpleNamespace(check_permission=lambda *a, **kw: True)
				if dt == "Company"
				else items_by_code[name],
			),
			mock.patch.object(self.api.frappe, "new_doc", return_value=created),
			mock.patch.object(self.api, "_check_warehouse"),
			mock.patch.object(self.api, "verified_rack", side_effect=lambda code, company, expected=None: code),
			mock.patch.object(self.api, "_conversion_factor", return_value=1.0),
			mock.patch.object(self.api, "default_inventory_uom", return_value="Pcs"),
			mock.patch.object(self.api, "assert_source_stock") as assert_stock,
			mock.patch.object(self.api, "record_stock_history"),
		):
			res = self.api.submit_entry(
				purpose="Repack",
				company="Test Co",
				from_warehouse="Gudang Utama - TC",
				to_warehouse="Gudang Utama - TC",
				items=[
					{
						"item_code": "TEPUNG-ZAK",
						"qty": 1,
						"uom": "Pcs",
						"repack_role": "source",
						"s_warehouse": "Gudang Utama - TC",
						"source_rack_code": "Gudang Utama - TC",
					},
					{
						"item_code": "TEPUNG-1KG",
						"qty": 25,
						"uom": "Pcs",
						"repack_role": "target",
						"t_warehouse": "Gudang Utama - TC",
						"target_rack_code": "Gudang Utama - TC",
					},
				],
			)

		self.assertEqual(res["docstatus"], 1)
		self.assertIsNone(created.from_warehouse)
		self.assertIsNone(created.to_warehouse)
		self.assertEqual(len(created.items), 2)
		self.assertEqual(created.items[0]["s_warehouse"], "Gudang Utama - TC")
		self.assertIsNone(created.items[0]["t_warehouse"])
		self.assertEqual(created.items[0]["is_finished_item"], 0)
		self.assertIsNone(created.items[1]["s_warehouse"])
		self.assertEqual(created.items[1]["t_warehouse"], "Gudang Utama - TC")
		self.assertEqual(created.items[1]["is_finished_item"], 1)
		assert_stock.assert_called_once_with("TEPUNG-ZAK", "Gudang Utama - TC", "Test Co", 1.0, "")

	def _raise_val(self, msg, *a, **kw):
		raise ValueError(msg)

	def test_manual_repack_requires_both_source_and_target(self):
		created = FakeDoc()
		with (
			mock.patch.object(self.api, "_require_stock_entry_access"),
			mock.patch.object(self.api.frappe, "db", self._fake_db()),
			mock.patch.object(self.api.frappe, "throw", side_effect=self._raise_val),
			mock.patch.object(
				self.api.frappe,
				"get_doc",
				side_effect=lambda dt, name=None: SimpleNamespace(check_permission=lambda *a, **kw: True)
				if dt == "Company"
				else self._fake_item(name),
			),
			mock.patch.object(self.api.frappe, "new_doc", return_value=created),
			mock.patch.object(self.api, "_check_warehouse"),
			mock.patch.object(self.api, "verified_rack", side_effect=lambda code, company, expected=None: code),
			mock.patch.object(self.api, "_conversion_factor", return_value=1.0),
			mock.patch.object(self.api, "default_inventory_uom", return_value="Pcs"),
			mock.patch.object(self.api, "assert_source_stock"),
		):
			with self.assertRaises(ValueError) as ctx:
				self.api.submit_entry(
					purpose="Repack",
					company="Test Co",
					items=[
						{
							"item_code": "TEPUNG-ZAK",
							"qty": 1,
							"uom": "Pcs",
							"repack_role": "source",
							"s_warehouse": "Gudang Utama - TC",
							"source_rack_code": "Gudang Utama - TC",
						}
					],
				)
			self.assertIn("source item and one target item", str(ctx.exception))

	def test_manual_repack_rejects_multiple_target_item_types(self):
		created = FakeDoc()
		with (
			mock.patch.object(self.api, "_require_stock_entry_access"),
			mock.patch.object(self.api.frappe, "db", self._fake_db()),
			mock.patch.object(self.api.frappe, "throw", side_effect=self._raise_val),
			mock.patch.object(
				self.api.frappe,
				"get_doc",
				side_effect=lambda dt, name=None: SimpleNamespace(check_permission=lambda *a, **kw: True)
				if dt == "Company"
				else self._fake_item(name),
			),
			mock.patch.object(self.api.frappe, "new_doc", return_value=created),
			mock.patch.object(self.api, "_check_warehouse"),
			mock.patch.object(self.api, "verified_rack", side_effect=lambda code, company, expected=None: code),
			mock.patch.object(self.api, "_conversion_factor", return_value=1.0),
			mock.patch.object(self.api, "default_inventory_uom", return_value="Pcs"),
			mock.patch.object(self.api, "assert_source_stock"),
		):
			with self.assertRaises(Exception) as ctx:
				self.api.submit_entry(
					purpose="Repack",
					company="Test Co",
					items=[
						{
							"item_code": "TEPUNG-ZAK",
							"qty": 1,
							"uom": "Pcs",
							"repack_role": "source",
							"s_warehouse": "Gudang Utama - TC",
							"source_rack_code": "Gudang Utama - TC",
						},
						{
							"item_code": "TEPUNG-1KG",
							"qty": 10,
							"uom": "Pcs",
							"repack_role": "target",
							"t_warehouse": "Gudang Utama - TC",
							"target_rack_code": "Gudang Utama - TC",
						},
						{
							"item_code": "TEPUNG-500G",
							"qty": 10,
							"uom": "Pcs",
							"repack_role": "target",
							"t_warehouse": "Gudang Utama - TC",
							"target_rack_code": "Gudang Utama - TC",
						},
					],
				)
			self.assertIn("one target item type", str(ctx.exception))
