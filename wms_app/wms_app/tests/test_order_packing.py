"""Unit tests for mobile/PDA scan-to-box Order Packing API (Dry/Frozen boxes -> Packing Slip)."""

import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from wms_app.wms_app import order_packing as api


class OrderPackingTests(unittest.TestCase):
	def _make_dn(self):
		row_dry = SimpleNamespace(
			name="DNI-DRY-1", idx=1, item_code="ITEM-DRY", item_name="Kopi Bubuk",
			description="Kopi Bubuk", batch_no="B-DRY", uom="Pack", stock_uom="Pack",
			conversion_factor=1.0, qty=2.0, packed_qty=0.0,
			against_pick_list="PL-DRY-1", against_sales_order="SO-001", item_group="Dry Goods",
		)
		row_frz = SimpleNamespace(
			name="DNI-FRZ-1", idx=2, item_code="ITEM-FRZ", item_name="Roti Beku",
			description="Roti Beku", batch_no="B-FRZ", uom="Pack", stock_uom="Pack",
			conversion_factor=1.0, qty=3.0, packed_qty=0.0,
			against_pick_list="PL-FRZ-1", against_sales_order="SO-001", item_group="Frozen Goods",
		)
		dn = SimpleNamespace(
			name="DN-0001", company="ROPI", customer="CUST-1", customer_name="Outlet Klaten",
			modified="2026-12-17 17:00:00", docstatus=0,
			custom_fulfillment_run="WFR-2026-00001",
			custom_dry_packages=0, custom_frozen_packages=0, custom_total_packages=0,
			items=[row_dry, row_frz],
			meta=SimpleNamespace(has_field=lambda f: f in (
				"custom_fulfillment_run", "custom_dry_packages", "custom_frozen_packages", "custom_total_packages"
			)),
			check_permission=Mock(),
		)

		def reload_dn():
			row_dry.packed_qty = row_dry.qty
			row_frz.packed_qty = row_frz.qty

		dn.reload = reload_dn
		return dn

	def _make_run(self):
		return SimpleNamespace(
			name="WFR-2026-00001", company="ROPI", status="DN_DRAFT",
			sales_order="SO-001", delivery_note="DN-0001",
			dry_pick_list="PL-DRY-1", frozen_pick_list="PL-FRZ-1",
			profile=None, save=Mock(),
		)

	def test_get_order_classifies_dry_and_frozen_rows(self):
		dn = self._make_dn()
		run_doc = self._make_run()

		def fake_get_doc(doctype, name):
			return run_doc if doctype == api.FULFILLMENT_RUN else dn

		with (
			patch.object(api.frappe, "has_permission", return_value=True),
			patch.object(api.frappe, "db", SimpleNamespace(
				exists=lambda dt, name: True,
				has_column=lambda dt, col: True,
			)),
			patch.object(api.frappe, "get_doc", side_effect=fake_get_doc),
			patch.object(api.frappe, "get_all", return_value=[]),
			patch.object(api, "_load_profile_rules", return_value=(False, set(), set())),
		):
			res = api.get_order("DN-0001")
			self.assertEqual(res["name"], "DN-0001")
			self.assertEqual(res["fulfillment_run"], "WFR-2026-00001")
			self.assertEqual(res["next_case_no"], 1)
			self.assertFalse(res["allow_cross_group_packing"])
			by_code = {r["item_code"]: r["category"] for r in res["items"]}
			self.assertEqual(by_code, {"ITEM-DRY": "Dry", "ITEM-FRZ": "Frozen"})

	def test_submit_packing_rejects_cross_category_overpack_and_dup_qr(self):
		dn = self._make_dn()
		run_doc = self._make_run()

		def fake_get_doc(doctype, name):
			return run_doc if doctype == api.FULFILLMENT_RUN else dn

		fake_db = SimpleNamespace(
			exists=lambda dt, name: True,
			has_column=lambda dt, col: True,
			get_value=lambda dt, name, *a, **kw: SimpleNamespace(modified=dn.modified, docstatus=0) if dt == "Delivery Note" else run_doc.name,
			set_value=Mock(),
		)

		with (
			patch.object(api.frappe, "has_permission", return_value=True),
			patch.object(api.frappe, "throw", side_effect=lambda msg, *a, **kw: (_ for _ in ()).throw(ValueError(msg))),
			patch.object(api, "_", side_effect=lambda t: t),
			patch.object(api, "_idempotency_get", return_value=None),
			patch.object(api.frappe, "db", fake_db),
			patch.object(api.frappe, "get_doc", side_effect=fake_get_doc),
			patch.object(api.frappe, "get_all", return_value=[]),
			patch.object(api, "_load_profile_rules", return_value=(False, set(), set())),
		):
			# Cross-category (Frozen item inside Dry box) rejected
			with self.assertRaisesRegex(ValueError, "tidak boleh berisi item"):
				api.submit_packing("DN-0001", dn.modified, [
					{"category": "Dry", "items": [{"dn_detail": "DNI-FRZ-1", "item_code": "ITEM-FRZ", "qty": 1}]}
				])

			# Over-pack (> remaining qty) rejected
			with self.assertRaisesRegex(ValueError, "melebihi sisa"):
				api.submit_packing("DN-0001", dn.modified, [
					{"category": "Dry", "items": [{"dn_detail": "DNI-DRY-1", "item_code": "ITEM-DRY", "qty": 5}]}
				])

			# Duplicate QR across boxes rejected
			with self.assertRaisesRegex(ValueError, "lebih dari sekali"):
				api.submit_packing("DN-0001", dn.modified, [
					{"category": "Dry", "items": [{"dn_detail": "DNI-DRY-1", "item_code": "ITEM-DRY", "qty": 1, "qr_values": ["QR-1"]}]},
					{"category": "Dry", "items": [{"dn_detail": "DNI-DRY-1", "item_code": "ITEM-DRY", "qty": 1, "qr_values": ["QR-1"]}]},
				])

	def test_submit_packing_creates_slips_updates_dn_and_advances_run_to_ready(self):
		dn = self._make_dn()
		run_doc = self._make_run()
		created_slips = []

		def fake_new_doc(doctype):
			idx = len(created_slips) + 1
			ps = SimpleNamespace(
				doctype=doctype, name=f"MAT-PAC-000{idx}", items=[],
				meta=SimpleNamespace(has_field=lambda f: f == "custom_fulfillment_run"),
				insert=Mock(), submit=Mock(),
			)
			ps.append = lambda _field, row: ps.items.append(row)
			created_slips.append(ps)
			return ps

		def fake_get_doc(doctype, name):
			return run_doc if doctype == api.FULFILLMENT_RUN else dn

		set_value_mock = Mock()
		fake_db = SimpleNamespace(
			exists=lambda dt, name: True,
			has_column=lambda dt, col: True,
			get_value=lambda dt, name, *a, **kw: SimpleNamespace(modified=dn.modified, docstatus=0) if dt == "Delivery Note" else run_doc.name,
			set_value=set_value_mock,
		)

		with (
			patch.object(api.frappe, "has_permission", return_value=True),
			patch.object(api, "_idempotency_get", return_value=None),
			patch.object(api, "_idempotency_set") as idemp_set,
			patch.object(api.frappe, "db", fake_db),
			patch.object(api.frappe, "get_doc", side_effect=fake_get_doc),
			patch.object(api.frappe, "new_doc", side_effect=fake_new_doc),
			patch.object(api.frappe, "get_all", return_value=[]),
			patch.object(api, "_load_profile_rules", return_value=(False, set(), set())),
			patch.object(api, "record_history") as rec_hist,
		):
			res = api.submit_packing("DN-0001", dn.modified, [
				{"category": "Dry", "items": [{"dn_detail": "DNI-DRY-1", "item_code": "ITEM-DRY", "qty": 2, "qr_values": ["QR-D1"]}]},
				{"category": "Frozen", "items": [{"dn_detail": "DNI-FRZ-1", "item_code": "ITEM-FRZ", "qty": 3, "qr_values": ["QR-F1"]}]},
			], request_key="req-pack-12345")

			self.assertEqual(len(created_slips), 2)
			self.assertEqual(created_slips[0].from_case_no, 1)
			self.assertEqual(created_slips[1].from_case_no, 2)
			self.assertEqual(created_slips[0].custom_fulfillment_run, "WFR-2026-00001")
			self.assertEqual(res["dry_packages"], 1)
			self.assertEqual(res["frozen_packages"], 1)
			self.assertEqual(res["total_packages"], 2)
			self.assertTrue(res["fully_packed"])
			self.assertEqual(run_doc.status, "READY")
			run_doc.save.assert_called_once_with(ignore_permissions=True)
			set_value_mock.assert_called_once_with(
				"Delivery Note", "DN-0001",
				{"custom_dry_packages": 1, "custom_frozen_packages": 1, "custom_total_packages": 2},
				update_modified=False,
			)
			rec_hist.assert_called_once()
			idemp_set.assert_called_once_with("order_pack", "req-pack-12345", "DN-0001")
