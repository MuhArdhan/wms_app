"""Tests for WMS Stock Opname API (scan + Kg/Gram weighing -> Draft Stock Reconciliation)."""

import frappe
from frappe.tests.utils import FrappeTestCase
from frappe.utils import flt

from wms_app.wms_app.stock_opname import (
	_item_uoms,
	create_stock_reconciliation,
	get_opname_setup,
	get_warehouse_snapshot,
	resolve_opname_scan,
	search_opname_items,
)


class TestStockOpname(FrappeTestCase):
	def setUp(self):
		super().setUp()
		self.company = (
			frappe.db.get_value("Company", {"name": "PT. JUARA ROTI INDONESIA"}, "name")
			or frappe.db.get_value("Company", {}, "name")
		)
		self.warehouse = frappe.db.get_value(
			"Warehouse", {"company": self.company, "is_group": 0, "disabled": 0}, "name"
		)
		self.created_docs = []

	def tearDown(self):
		for doctype, name in reversed(self.created_docs):
			if doctype == "Scanner Scan History":
				frappe.db.delete(doctype, {"name": name})
			elif frappe.db.exists(doctype, name):
				frappe.delete_doc(doctype, name, force=1, ignore_permissions=True)
		super().tearDown()

	def _make_item(self, code, stock_uom="Kg", has_batch_no=0):
		if frappe.db.exists("Item", code):
			return frappe.get_doc("Item", code)
		ig = frappe.db.get_value("Item Group", {"is_group": 0}, "name") or "All Item Groups"
		item = frappe.get_doc(
			{
				"doctype": "Item",
				"item_code": code,
				"item_name": f"Test Opname {code}",
				"item_group": ig,
				"stock_uom": stock_uom,
				"is_stock_item": 1,
				"has_batch_no": has_batch_no,
				"valuation_rate": 15000,
			}
		).insert(ignore_permissions=True)
		self.created_docs.append(("Item", item.name))
		return item

	def _make_qr(self, item_code, label_type="Unit"):
		qr = frappe.get_doc(
			{
				"doctype": "Product QR Serial",
				"item_code": item_code,
				"label_type": label_type,
			}
		).insert(ignore_permissions=True)
		self.created_docs.append(("Product QR Serial", qr.name))
		return qr

	def test_setup_and_kg_virtual_gram_uom(self):
		setup = get_opname_setup(company=self.company)
		self.assertIn(self.company, setup["companies"])
		self.assertTrue(any(w["name"] == self.warehouse for w in setup["warehouses"]))
		self.assertTrue(setup["can_create"])

		kg_item = self._make_item("_TEST-OPNAME-KG-1", stock_uom="Kg")
		uoms = _item_uoms(kg_item)
		gram = next((u for u in uoms if u["uom"] == "Gram"), None)
		self.assertIsNotNone(gram)
		self.assertAlmostEqual(flt(gram["conversion_factor"]), 0.001, places=6)

	def test_resolve_scan_and_search_items(self):
		kg_item = self._make_item("_TEST-OPNAME-KG-2", stock_uom="Kg")
		resolved = resolve_opname_scan(kg_item.name, warehouse=self.warehouse, company=self.company)
		self.assertEqual(resolved["item_code"], kg_item.name)
		self.assertEqual(resolved["stock_uom"], "Kg")
		self.assertTrue(resolved["is_kg"])
		self.assertTrue(any(u["uom"] == "Gram" for u in resolved["uoms"]))

		hits = search_opname_items(query="_TEST-OPNAME-KG-2", warehouse=self.warehouse)
		self.assertTrue(any(h["item_code"] == kg_item.name for h in hits))

		for bad_qr in ("_TEST-OPNAME-KG-2-NOBATCH-M999", "_TEST-OPNAME-KG-2-NOBATCH-C999"):
			with self.subTest(bad_qr=bad_qr), self.assertRaisesRegex(frappe.ValidationError, "tidak terdaftar sebagai Product QR"):
				resolve_opname_scan(bad_qr, warehouse=self.warehouse, company=self.company)

	def test_create_draft_stock_reconciliation_merges_scans_and_weighings_and_rejects_dup_serial(self):
		kg_item = self._make_item("_TEST-OPNAME-KG-3", stock_uom="Kg")
		qr_dup = self._make_qr(kg_item.name)
		qr_sak1 = self._make_qr(kg_item.name)
		qr_sak2 = self._make_qr(kg_item.name)

		# Duplicate serialized QR must be rejected server-side
		with self.assertRaises(frappe.ValidationError):
			create_stock_reconciliation(
				warehouse=self.warehouse,
				company=self.company,
				entries=[
					{"item_code": kg_item.name, "stock_qty": 25, "entry_type": "scan", "qr_value": qr_dup.qr_payload},
					{"item_code": kg_item.name, "stock_qty": 25, "entry_type": "scan", "qr_value": qr_dup.qr_payload},
				],
			)

		# Unregistered QR and non-finite/negative qty must be rejected server-side
		with self.assertRaises(frappe.ValidationError):
			create_stock_reconciliation(
				warehouse=self.warehouse,
				company=self.company,
				entries=[{"item_code": kg_item.name, "stock_qty": 1, "entry_type": "scan", "qr_value": "QR-FAKE-999"}],
			)
		with self.assertRaises(frappe.ValidationError):
			create_stock_reconciliation(
				warehouse=self.warehouse,
				company=self.company,
				entries=[{"item_code": kg_item.name, "stock_qty": -5, "entry_type": "weigh"}],
			)

		# 2 sealed scans (50 Kg) + 2 weighings (7.25 Kg + 0.45 Kg = 7.70 Kg) -> 57.70 Kg Draft SR
		req_key = "test-opname-idemp-key-1"
		res = create_stock_reconciliation(
			warehouse=self.warehouse,
			company=self.company,
			entries=[
				{"item_code": kg_item.name, "stock_qty": 25, "entry_type": "scan", "qr_value": qr_sak1.qr_payload},
				{"item_code": kg_item.name, "stock_qty": 25, "entry_type": "scan", "qr_value": qr_sak2.qr_payload},
				{"item_code": kg_item.name, "stock_qty": 7.25, "entry_type": "weigh", "display_qty": 7.25, "display_uom": "Kg"},
				{"item_code": kg_item.name, "stock_qty": 0.45, "entry_type": "weigh", "display_qty": 450, "display_uom": "Gram"},
			],
			include_uncounted_zero=0,
			note="Tes SO per Kg",
			request_key=req_key,
		)
		self.created_docs.append(("Stock Reconciliation", res["name"]))
		self.assertEqual(res["docstatus"], 0)
		self.assertEqual(res["item_count"], 1)
		self.assertEqual(res["note"], "Tes SO per Kg")
		self.assertAlmostEqual(flt(res["items"][0]["physical_qty"]), 57.7, places=4)

		# Retrying with the same request_key returns the same Draft SR without creating a duplicate
		retry_res = create_stock_reconciliation(
			warehouse=self.warehouse,
			company=self.company,
			entries=[{"item_code": kg_item.name, "stock_qty": 1, "entry_type": "weigh"}],
			request_key=req_key,
		)
		self.assertEqual(retry_res["name"], res["name"])
		self.assertTrue(retry_res.get("deduplicated"))

		# Opname activity is recorded in Scanner Scan History
		hist_name = frappe.db.get_value(
			"Scanner Scan History",
			{"reference_doctype": "Stock Reconciliation", "reference_name": res["name"], "operation": "Stock Opname"},
			"name",
		)
		self.assertTrue(hist_name)
		self.created_docs.append(("Scanner Scan History", hist_name))

		sr = frappe.get_doc("Stock Reconciliation", res["name"])
		self.assertEqual(sr.docstatus, 0)
		self.assertEqual(sr.set_warehouse, self.warehouse)
		if sr.meta.has_field("custom_note"):
			self.assertEqual(sr.custom_note, "Tes SO per Kg")
		self.assertEqual(len(sr.items), 1)
		self.assertAlmostEqual(flt(sr.items[0].qty), 57.7, places=4)
		sri_meta = frappe.get_meta("Stock Reconciliation Item")
		if sri_meta.has_field("custom_uom") and sri_meta.has_field("custom_qty_after"):
			self.assertEqual(sr.items[0].custom_uom, "Kg")
			self.assertAlmostEqual(flt(sr.items[0].custom_qty_after), 57.7, places=4)
			self.assertAlmostEqual(flt(sr.items[0].custom_conversion_factor), 1.0, places=4)

		# Snapshot call must succeed cleanly
		snap = get_warehouse_snapshot(warehouse=self.warehouse, company=self.company)
		self.assertEqual(snap["warehouse"], self.warehouse)
