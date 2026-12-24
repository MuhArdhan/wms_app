"""Unit tests for Mother QR and Item Barcode UOM resolution in stock_entry_scan."""

import importlib
import unittest
from types import SimpleNamespace
from unittest import mock


class TestMotherAndBarcodeResolution(unittest.TestCase):
	def setUp(self):
		self.api = importlib.import_module("wms_app.wms_app.stock_entry_scan")

	def _item(self):
		return SimpleNamespace(
			name="BB-TEPUNG",
			item_name="Tepung Terigu",
			stock_uom="Kg",
			disabled=0,
			is_stock_item=1,
			has_variants=0,
			end_of_life=None,
			has_batch_no=0,
			has_serial_no=0,
			uoms=[
				SimpleNamespace(uom="Kg", conversion_factor=1),
				SimpleNamespace(uom="Pack", conversion_factor=2),
				SimpleNamespace(uom="Zak", conversion_factor=25),
			],
			barcodes=[],
			get=lambda field, default=None: None,
			check_permission=lambda *a, **kw: True,
		)

	def _raise_val(self, msg, *a, **kw):
		raise ValueError(msg)

	def test_sealed_mother_matches_item_uom(self):
		item = self._item()
		label = {
			"item_code": "BB-TEPUNG",
			"batch_no": None,
			"qr_value": "BB-TEPUNG-NOBATCH-S001",
			"serial_no": "S001",
			"label_type": "Mother",
			"status": "Sealed",
			"uom": "Zak",
			"conversion_factor": 25.0,
			"child_uom": "Kg",
			"child_qty": 25,
			"child_conversion_factor": 1.0,
			"remaining_child_qty": 25,
		}
		with (
			mock.patch.object(self.api, "_find_product_label", return_value=label),
			mock.patch.object(self.api, "_get_item", return_value=item),
		):
			res = self.api.resolve_item("BB-TEPUNG-NOBATCH-S001", "Test Co")

		self.assertEqual(res["label_type"], "Mother")
		self.assertEqual(res["uom"], "Zak")
		self.assertEqual(res["conversion_factor"], 25.0)
		self.assertEqual(res["scan_qty"], 1.0)
		self.assertTrue(res["explicit_uom"])

	def test_sealed_mother_with_adhoc_uom_uses_child_uom_and_qty(self):
		item = self._item()
		label = {
			"item_code": "BB-TEPUNG",
			"batch_no": None,
			"qr_value": "BB-TEPUNG-NOBATCH-S002",
			"serial_no": "S002",
			"label_type": "Mother",
			"status": "Sealed",
			"uom": "Dus Custom",
			"conversion_factor": 24.0,
			"child_uom": "Pack",
			"child_qty": 12,
			"child_conversion_factor": 2.0,
			"remaining_child_qty": 12,
		}
		with (
			mock.patch.object(self.api, "_find_product_label", return_value=label),
			mock.patch.object(self.api, "_get_item", return_value=item),
		):
			res = self.api.resolve_item("BB-TEPUNG-NOBATCH-S002", "Test Co")

		self.assertEqual(res["label_type"], "Mother")
		self.assertEqual(res["uom"], "Pack")
		self.assertEqual(res["conversion_factor"], 2.0)
		self.assertEqual(res["scan_qty"], 12.0)
		self.assertEqual(res["child_conversion_factor"], 2.0)

	def test_partial_mother_resolves_only_remaining_child_qty(self):
		item = self._item()
		label = {
			"item_code": "BB-TEPUNG",
			"batch_no": None,
			"qr_value": "BB-TEPUNG-NOBATCH-S003",
			"serial_no": "S003",
			"label_type": "Mother",
			"status": "Partial",
			"uom": "Zak",
			"conversion_factor": 24.0,
			"child_uom": "Pack",
			"child_qty": 12,
			"child_conversion_factor": 2.0,
			"remaining_child_qty": 7,
		}
		with (
			mock.patch.object(self.api, "_find_product_label", return_value=label),
			mock.patch.object(self.api, "_get_item", return_value=item),
		):
			res = self.api.resolve_item("BB-TEPUNG-NOBATCH-S003", "Test Co")

		self.assertEqual(res["label_type"], "Mother")
		self.assertEqual(res["mother_status"], "Partial")
		self.assertEqual(res["uom"], "Pack")
		self.assertEqual(res["conversion_factor"], 2.0)
		self.assertEqual(res["scan_qty"], 7.0)

	def test_empty_mother_is_rejected(self):
		item = self._item()
		label = {
			"item_code": "BB-TEPUNG",
			"batch_no": None,
			"qr_value": "BB-TEPUNG-NOBATCH-S004",
			"serial_no": "S004",
			"label_type": "Mother",
			"status": "Empty",
			"uom": "Zak",
			"conversion_factor": 25.0,
			"child_uom": "Kg",
			"child_qty": 25,
			"child_conversion_factor": 1.0,
			"remaining_child_qty": 0,
		}
		with (
			mock.patch.object(self.api, "_find_product_label", return_value=label),
			mock.patch.object(self.api, "_get_item", return_value=item),
			mock.patch.object(self.api.frappe, "throw", side_effect=self._raise_val),
		):
			with self.assertRaises(ValueError) as ctx:
				self.api.resolve_item("BB-TEPUNG-NOBATCH-S004", "Test Co")
			self.assertIn("Empty", str(ctx.exception))

	def test_item_barcode_uses_barcode_uom_when_present(self):
		item = self._item()
		with (
			mock.patch.object(self.api, "_find_product_label", return_value=None),
			mock.patch.object(self.api, "scan_barcode", return_value={"item_code": "BB-TEPUNG", "barcode": "8990001", "uom": "Zak"}),
			mock.patch.object(self.api, "_get_item", return_value=item),
		):
			res = self.api.resolve_item("8990001", "Test Co")

		self.assertEqual(res["label_type"], "Barcode")
		self.assertEqual(res["uom"], "Zak")
		self.assertEqual(res["conversion_factor"], 25.0)
		self.assertEqual(res["scan_qty"], 1.0)
		self.assertTrue(res["explicit_uom"])

	def test_item_barcode_without_uom_falls_back_to_default_inventory_uom(self):
		item = self._item()
		with (
			mock.patch.object(self.api, "_find_product_label", return_value=None),
			mock.patch.object(self.api, "scan_barcode", return_value={"item_code": "BB-TEPUNG", "barcode": "8990002", "uom": None}),
			mock.patch.object(self.api, "_get_item", return_value=item),
			mock.patch.object(self.api, "default_inventory_uom", return_value="Kg"),
		):
			res = self.api.resolve_item("8990002", "Test Co")

		self.assertEqual(res["label_type"], "Barcode")
		self.assertEqual(res["uom"], "Kg")
		self.assertEqual(res["conversion_factor"], 1.0)
		self.assertFalse(res["explicit_uom"])

	def test_submit_entry_deduplicates_on_request_key(self):
		with (
			mock.patch.object(self.api, "_require_stock_entry_access"),
			mock.patch.object(self.api, "_idempotency_get", return_value="MAT-STE-0001"),
			mock.patch.object(self.api.frappe, "get_doc", side_effect=AssertionError("should not create new SE")),
		):
			res = self.api.submit_entry(
				purpose="Material Transfer",
				company="Test Co",
				items="[]",
				request_key="req-dup-123",
			)
		self.assertEqual(res["name"], "MAT-STE-0001")
		self.assertTrue(res["deduplicated"])

	def test_unregistered_mother_and_child_qr_rejected_with_specific_error(self):
		for code in ("BB-TEPUNG-B01-M001", "BB-TEPUNG-B01-C002"):
			with (
				self.subTest(code=code),
				mock.patch.object(self.api, "_find_product_label", return_value=None),
				mock.patch.object(self.api.frappe.db, "exists", return_value=True),
				mock.patch.object(self.api.frappe, "has_permission", return_value=True),
				mock.patch.object(self.api, "scan_barcode", side_effect=AssertionError("should not fall through to scan_barcode")),
				mock.patch.object(self.api.frappe, "throw", side_effect=self._raise_val),
			):
				with self.assertRaisesRegex(ValueError, "tidak terdaftar sebagai label Product QR"):
					self.api.resolve_item(code, "Test Co")
