"""Unit tests for read-only WMS Inquiry API (Item, Barcode, Product QR, Warehouse)."""

import importlib
import sys
import types
import unittest
from unittest.mock import patch


class _ValidationError(Exception):
	pass


class _PermissionError(Exception):
	pass


class _Doc(dict):
	def __getattr__(self, key):
		try:
			return self[key]
		except KeyError as exc:
			raise AttributeError(key) from exc

	def check_permission(self, _ptype):
		return True


def _install_frappe_stub():
	frappe_mod = types.ModuleType("frappe")
	frappe_mod.ValidationError = _ValidationError
	frappe_mod.PermissionError = _PermissionError
	frappe_mod._ = lambda s: s
	frappe_mod.bold = lambda s: f"**{s}**"
	frappe_mod.whitelist = lambda **_kw: (lambda fn: fn)
	frappe_mod.has_permission = lambda dt, ptype="read": True

	def _throw(msg, exc=None):
		raise (exc or _ValidationError)(msg)

	frappe_mod.throw = _throw

	db = types.SimpleNamespace(
		exists=lambda dt, filt=None: False,
		get_value=lambda dt, name, field: None,
	)
	frappe_mod.db = db
	frappe_mod.get_doc = lambda dt, name: _Doc()
	frappe_mod.get_all = lambda *a, **kw: []
	frappe_mod.get_list = lambda *a, **kw: []

	utils_mod = types.ModuleType("frappe.utils")
	utils_mod.cint = lambda v: int(float(v or 0))
	utils_mod.flt = lambda v, p=None: round(float(v or 0), p) if p is not None else float(v or 0)

	erp_stock_utils = types.ModuleType("erpnext.stock.utils")
	erp_stock_utils.scan_barcode = lambda code, ctx=None: {}

	erp_stock = types.ModuleType("erpnext.stock")
	erp_stock.utils = erp_stock_utils
	erp_mod = types.ModuleType("erpnext")
	erp_mod.stock = erp_stock

	sys.modules["frappe"] = frappe_mod
	sys.modules["frappe.utils"] = utils_mod
	sys.modules["erpnext"] = erp_mod
	sys.modules["erpnext.stock"] = erp_stock
	sys.modules["erpnext.stock.utils"] = erp_stock_utils
	return frappe_mod, erp_stock_utils


class TestWmsInquiry(unittest.TestCase):
	def setUp(self):
		self.frappe, self.stock_utils = _install_frappe_stub()
		sys.modules.pop("wms_app.wms_app.inquiry", None)
		self.inquiry = importlib.import_module("wms_app.wms_app.inquiry")

	def test_lookup_item_barcode_returns_bins_and_uoms(self):
		item = _Doc(
			name="SKU-001",
			item_name="Tepung Terigu",
			item_group="Bahan Baku",
			stock_uom="Kg",
			uoms=[_Doc(uom="Sak", conversion_factor=25)],
			barcodes=[_Doc(barcode="899000111", barcode_type="EAN", uom="Sak")],
		)
		self.frappe.get_doc = lambda dt, name: item
		self.frappe.get_all = lambda dt, **kw: (
			[_Doc(warehouse="Rak A1 - R", actual_qty=50, reserved_qty=5, projected_qty=45)]
			if dt == "Bin"
			else []
		)
		self.frappe.get_list = lambda dt, **kw: ["Rak A1 - R"] if dt == "Warehouse" else []

		with patch.object(
			self.inquiry,
			"scan_barcode",
			side_effect=lambda code, ctx=None: {"item_code": "SKU-001", "barcode": "899000111"}
			if code == "899000111"
			else {},
		):
			res = self.inquiry.lookup("899000111")
		self.assertEqual(res["kind"], "item")
		self.assertEqual(res["scan_source"], "Barcode Item")
		self.assertEqual(res["item_code"], "SKU-001")
		self.assertEqual(res["matched_uom"], "Sak")
		self.assertEqual(res["total_qty"], 50.0)
		self.assertEqual(len(res["bins"]), 1)
		self.assertEqual(res["bins"][0]["warehouse"], "Rak A1 - R")
		self.assertEqual([u["uom"] for u in res["uoms"]], ["Kg", "Sak"])

	def test_lookup_mother_product_qr_includes_remaining_quota(self):
		item = _Doc(
			name="SKU-002",
			item_name="Dough Original",
			item_group="WIP",
			stock_uom="Pcs",
			uoms=[],
			barcodes=[],
		)
		self.frappe.get_doc = lambda dt, name: item
		self.frappe.get_all = lambda dt, **kw: []

		with patch.object(
			self.inquiry,
			"_find_product_qr",
			side_effect=lambda code: {
				"name": "PQR-0001",
				"item_code": "SKU-002",
				"batch_no": "B-01",
				"serial_no": "0001",
				"qr_value": code,
				"label_type": "Mother",
				"status": "Partial",
				"uom": "Ctn",
				"conversion_factor": 100,
				"child_uom": "Slop",
				"child_qty": 10,
				"issued_child_qty": 3,
				"remaining_child_qty": 7,
				"expiry_date": "2027-01-10",
			},
		):
			res = self.inquiry.lookup("SKU-002-B-01-S0001")
		self.assertEqual(res["kind"], "item")
		self.assertEqual(res["scan_source"], "Barcode Parent")
		self.assertEqual(res["qr_info"]["status"], "Partial")
		self.assertEqual(res["qr_info"]["remaining_child_qty"], 7)
		self.assertEqual(res["expiry_date"], "2027-01-10")

	def test_lookup_warehouse_returns_stocked_items(self):
		wh = _Doc(name="Gudang Utama - R", warehouse_name="Gudang Utama", company="ROPI", parent_warehouse="All Warehouses - R")
		self.frappe.db.exists = lambda dt, filt=None: dt == "Warehouse"
		self.frappe.get_doc = lambda dt, name: wh
		self.frappe.get_all = lambda dt, **kw: (
			[_Doc(item_code="SKU-001", actual_qty=12, reserved_qty=0)]
			if dt == "Bin"
			else [_Doc(name="SKU-001", item_name="Tepung Terigu", stock_uom="Kg")]
			if dt == "Item"
			else []
		)

		res = self.inquiry.lookup("Gudang Utama - R")
		self.assertEqual(res["kind"], "warehouse")
		self.assertEqual(res["warehouse"], "Gudang Utama - R")
		self.assertEqual(res["item_count"], 1)
		self.assertEqual(res["items"][0]["item_name"], "Tepung Terigu")
		self.assertEqual(res["items"][0]["display_uom"], "Kg")
		self.assertEqual(res["items"][0]["display_actual_qty"], 12.0)

	def test_lookup_converts_display_qty_to_inventory_uom(self):
		item = _Doc(
			name="SKU-GRAM",
			item_name="Tepung Cakra",
			item_group="Bahan Baku",
			stock_uom="Gram",
			custom_default_inventory_unit_of_measure="Kg",
			uoms=[_Doc(uom="Kg", conversion_factor=1000)],
			barcodes=[],
		)
		self.frappe.db.exists = lambda dt, filt=None: dt == "Item"
		self.frappe.get_doc = lambda dt, name: item
		self.frappe.get_all = lambda dt, **kw: (
			[_Doc(warehouse="Gudang Utama - R", actual_qty=25000, reserved_qty=2500, projected_qty=22500)]
			if dt == "Bin"
			else []
		)
		self.frappe.get_list = lambda dt, **kw: (
			["Gudang Utama - R"] if dt == "Warehouse" and kw.get("pluck") == "name" else []
		)

		res = self.inquiry.lookup("SKU-GRAM")
		self.assertEqual(res["display_uom"], "Kg")
		self.assertEqual(res["display_conversion_factor"], 1000.0)
		self.assertEqual(res["display_total_qty"], 25.0)
		self.assertEqual(res["bins"][0]["display_actual_qty"], 25.0)
		self.assertEqual(res["bins"][0]["display_reserved_qty"], 2.5)
		self.assertEqual(res["total_qty"], 25000.0)

		wh = _Doc(name="Gudang Utama - R", warehouse_name="Gudang Utama", company="ROPI", parent_warehouse="")
		self.frappe.db.exists = lambda dt, filt=None: dt == "Warehouse"
		self.frappe.db.has_column = lambda dt, col: col == "custom_default_inventory_unit_of_measure"
		self.frappe.get_doc = lambda dt, name: wh
		self.frappe.get_all = lambda dt, **kw: (
			[_Doc(item_code="SKU-GRAM", actual_qty=25000, reserved_qty=500)]
			if dt == "Bin"
			else [_Doc(name="SKU-GRAM", item_name="Tepung Cakra", stock_uom="Gram", custom_default_inventory_unit_of_measure="Kg")]
			if dt == "Item"
			else [_Doc(parent="SKU-GRAM", uom="Kg", conversion_factor=1000)]
			if dt == "UOM Conversion Detail"
			else []
		)
		wh_res = self.inquiry.lookup("Gudang Utama - R")
		self.assertEqual(wh_res["items"][0]["display_uom"], "Kg")
		self.assertEqual(wh_res["items"][0]["display_actual_qty"], 25.0)
		self.assertEqual(wh_res["items"][0]["display_reserved_qty"], 0.5)

	def test_lookup_unknown_code_raises_validation_error(self):
		with self.assertRaises(_ValidationError):
			self.inquiry.lookup("TIDAK-ADA-999")

	def test_get_dashboard_counts_respects_permissions(self):
		self.frappe.get_list = lambda dt, **kw: (
			["MR-1", "MR-2"]
			if dt == "Material Request"
			else ["PL-1"]
			if dt == "Pick List"
			else ["DN-1"]
			if dt == "Delivery Note"
			else ["PO-1", "PO-2", "PO-3"]
		)
		self.frappe.get_all = lambda dt, **kw: [_Doc(parent="DN-1", qty=5, packed_qty=0)] if dt == "Delivery Note Item" else []
		res = self.inquiry.get_dashboard_counts(company="ROPI")
		self.assertEqual(res, {"pending_transfers": 2, "pending_picks": 1, "pending_receipts": 3, "pending_packings": 1})

	def test_list_and_get_check_items_are_read_only(self):
		self.frappe.get_list = lambda dt, **kw: [
			_Doc(
				name="MAT-MR-0001",
				material_request_type="Material Transfer",
				status="Pending",
				company="ROPI",
				schedule_date="2026-12-12",
				set_from_warehouse="Gudang Utama - R",
				set_warehouse="Gudang Produksi - R",
			)
		]
		self.frappe.get_all = lambda dt, **kw: [_Doc(parent="MAT-MR-0001"), _Doc(parent="MAT-MR-0001")]
		docs = self.inquiry.list_check_docs(company="ROPI")
		self.assertEqual(len(docs), 1)
		self.assertEqual(docs[0]["item_count"], 2)

		mr_doc = _Doc(
			name="MAT-MR-0001",
			docstatus=1,
			status="Pending",
			material_request_type="Material Transfer",
			company="ROPI",
			schedule_date="2026-12-12",
			set_from_warehouse="Gudang Utama - R",
			set_warehouse="Gudang Produksi - R",
			items=[
				_Doc(
					name="MRI-1",
					idx=1,
					item_code="SKU-001",
					item_name="Tepung Terigu",
					qty=5,
					ordered_qty=2,
					uom="Zak",
					stock_uom="Kg",
					conversion_factor=25,
					from_warehouse="Gudang Utama - R",
					warehouse="Gudang Produksi - R",
				)
			],
		)
		self.frappe.db.exists = lambda dt, name=None: dt == "Material Request"
		self.frappe.get_doc = lambda dt, name: mr_doc
		detail = self.inquiry.get_check_items("MAT-MR-0001")
		self.assertEqual(detail["name"], "MAT-MR-0001")
		self.assertEqual(len(detail["items"]), 1)
		self.assertEqual(detail["items"][0]["qty"], 3.0)
		self.assertEqual(detail["items"][0]["stock_qty"], 75.0)


if __name__ == "__main__":
	unittest.main()
