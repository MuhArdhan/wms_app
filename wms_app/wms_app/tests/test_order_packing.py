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
				exists=lambda dt, name: False if dt == "DocType" and name == api.PACKING_LIST else True,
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
			exists=lambda dt, name: False if dt == "DocType" and name == api.PACKING_LIST else True,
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
			patch.object(api.frappe, "get_cached_doc", side_effect=fake_get_doc),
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
			with patch.object(
				api.frappe.db, "exists",
				side_effect=lambda dt, name: False if dt == "DocType" and name in (api.PACKING_LIST, "Product QR Serial") else True,
			):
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
			exists=lambda dt, name: False if dt == "DocType" and name == api.PACKING_LIST else True,
			has_column=lambda dt, col: True,
			get_value=lambda dt, name, *a, **kw: SimpleNamespace(modified=dn.modified, docstatus=0) if dt == "Delivery Note" else run_doc.name,
			set_value=set_value_mock,
		)

		qr_registry = {
			"QR-D1": {"item_code": "ITEM-DRY", "batch_no": "B-DRY", "label_type": "Mother", "status": "Sealed", "child_qty": 2, "remaining_child_qty": 2},
			"QR-F1": {"item_code": "ITEM-FRZ", "batch_no": "B-FRZ", "label_type": "Unit", "status": "Sealed"},
		}
		with (
			patch.object(api.frappe, "has_permission", return_value=True),
			patch.object(api, "_idempotency_get", return_value=None),
			patch.object(api, "_idempotency_set") as idemp_set,
			patch.object(api.frappe, "db", fake_db),
			patch.object(api.frappe, "get_doc", side_effect=fake_get_doc),
			patch.object(api.frappe, "new_doc", side_effect=fake_new_doc),
			patch.object(api.frappe, "get_all", return_value=[]),
			patch.object(api, "_load_profile_rules", return_value=(False, set(), set())),
			patch("wms_app.wms_app.scan_uom.find_product_qr", side_effect=lambda code: qr_registry.get(code)),
			patch.object(api, "mark_mother_labels_empty") as mark_empty,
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
			mark_empty.assert_called_once_with({"QR-D1", "QR-F1"})
			rec_hist.assert_called_once()
			idemp_set.assert_called_once_with("order_pack", "req-pack-12345", "DN-0001")

	def _make_wpl(self):
		from datetime import datetime

		row1 = SimpleNamespace(
			name="WPLI-1", pick_list_item="PLI-1", sales_order_item="SOI-1",
			item_code="ITEM-DRY", item_name="Kopi Bubuk", uom="Pack",
			batch_no="B-DRY", warehouse="Gudang Dry - R", target_qty=3.0, packed_qty=3.0, weight=0.0,
		)
		wpl = SimpleNamespace(
			doctype=api.PACKING_LIST, name="WPL-2026-00001", company="ROPI",
			fulfillment_run="WFR-2026-00001", fulfillment_group="Dry",
			sales_order="SO-001", customer="CUST-1", pick_list="PL-DRY-1",
			modified="2026-12-20 11:00:00", docstatus=0,
			packing_started_at=datetime(2026, 12, 20, 11, 0, 0),
			packing_finished_at=None, packed_by="packer@example.com",
			packing_duration_seconds=0, packing_duration_label="",
			packages=[], items=[row1],
			check_permission=Mock(), save=Mock(), submit=Mock(),
		)
		wpl.get = lambda key, default=None: getattr(wpl, key, default)
		wpl.set = lambda key, val: setattr(wpl, key, list(val))
		wpl.append = lambda key, val: getattr(wpl, key).append(val)
		return wpl

	def test_wpl_get_order_and_submit_packing_finalizes_timer_and_advances_run_to_ready(self):
		from datetime import datetime

		wpl = self._make_wpl()
		run_doc = SimpleNamespace(
			name="WFR-2026-00001", company="ROPI", status="PACKING",
			dry_pick_list="PL-DRY-1", frozen_pick_list=None,
			dry_packing_list="WPL-2026-00001", delivery_note=None, save=Mock(),
		)
		item_doc = SimpleNamespace(name="ITEM-DRY", stock_uom="Pcs", uoms=[SimpleNamespace(uom="Pack", conversion_factor=12.0)])
		t_finish = datetime(2026, 12, 20, 11, 2, 10)

		def fake_get_doc(doctype, name):
			if doctype == api.PACKING_LIST:
				return wpl
			if doctype == api.FULFILLMENT_RUN:
				return run_doc
			return item_doc

		def fake_get_value(dt, name, fields=None, **kw):
			if dt == api.PACKING_LIST and fields == ["modified", "docstatus"]:
				return SimpleNamespace(modified=wpl.modified, docstatus=0)
			if dt == api.PACKING_LIST and fields == "docstatus":
				return 1
			if dt == "Pick List" and fields == "docstatus":
				return 1
			if dt == api.FULFILLMENT_RUN and fields == "status":
				return run_doc.status
			if dt == api.FULFILLMENT_RUN:
				return run_doc.name
			if dt == "Customer":
				return "Outlet Klaten"
			return None

		fake_db = SimpleNamespace(
			exists=lambda dt, name: True,
			has_column=lambda dt, col: True,
			get_value=fake_get_value,
			set_value=Mock(),
		)

		wpl_qr_registry = {
			"QR-1": {"item_code": "ITEM-DRY", "batch_no": "B-DRY", "label_type": "Unit", "status": "Sealed"},
			"QR-2": {"item_code": "ITEM-DRY", "batch_no": "B-DRY", "label_type": "Mother", "status": "Sealed", "child_qty": 1, "remaining_child_qty": 1},
		}
		with (
			patch.object(api.frappe, "has_permission", return_value=True),
			patch.object(api.frappe, "session", SimpleNamespace(user="packer@example.com")),
			patch.object(api, "_", side_effect=lambda t: t),
			patch.object(api, "_idempotency_get", return_value=None),
			patch.object(api, "_idempotency_set") as idemp_set,
			patch.object(api, "now_datetime", return_value=t_finish),
			patch.object(api.frappe, "db", fake_db),
			patch.object(api.frappe, "get_doc", side_effect=fake_get_doc),
			patch.object(api.frappe, "get_cached_doc", side_effect=fake_get_doc),
			patch.object(api.frappe, "get_all", return_value=[]),
			patch("wms_app.wms_app.scan_uom.find_product_qr", side_effect=lambda code: wpl_qr_registry.get(code)),
			patch.object(api, "mark_mother_labels_empty") as mark_empty,
			patch.object(api, "record_history") as rec_hist,
		):
			loaded = api.get_order(packing_list="WPL-2026-00001")
			self.assertEqual(loaded["mode"], "wpl")
			self.assertEqual(loaded["fulfillment_group"], "Dry")
			self.assertEqual(loaded["items"][0]["conversion_factor"], 12.0)
			self.assertEqual(loaded["items"][0]["remaining_qty"], 3.0)

			res = api.submit_packing(
				packing_list="WPL-2026-00001",
				modified=wpl.modified,
				boxes=[
					{"package_type": "Kardus", "items": [{"pick_list_item": "PLI-1", "item_code": "ITEM-DRY", "qty": 2, "qr_values": ["QR-1"]}]},
					{"package_type": "Kardus", "items": [{"pick_list_item": "PLI-1", "item_code": "ITEM-DRY", "qty": 1, "qr_values": ["QR-2"]}]},
				],
				request_key="req-wpl-12345",
			)

			self.assertEqual(res["mode"], "wpl")
			self.assertEqual(res["total_packages"], 2)
			self.assertEqual(res["dry_packages"], 2)
			self.assertEqual(res["frozen_packages"], 0)
			self.assertEqual(res["packing_duration_label"], "2 menit 10 detik")
			self.assertEqual(res["run_status"], "READY")
			self.assertEqual(wpl.packing_duration_seconds, 130)
			self.assertEqual(len(wpl.packages), 2)
			self.assertEqual(len(wpl.items), 2)
			self.assertTrue(all(it["is_verified"] == 1 for it in wpl.items))
			wpl.save.assert_called_once()
			wpl.submit.assert_called_once()
			mark_empty.assert_called_once_with({"QR-1", "QR-2"})
			run_doc.save.assert_called_once_with(ignore_permissions=True)
			rec_hist.assert_called_once()
			idemp_set.assert_called_once_with("order_pack_wpl", "req-wpl-12345", "WPL-2026-00001")

	def test_submit_packing_rejects_unregistered_wrong_item_wrong_batch_and_empty_mother_qr(self):
		dn = self._make_dn()
		run_doc = self._make_run()
		qr_registry = {
			"QR-WRONG-ITEM": {"item_code": "OTHER-ITEM", "batch_no": "B-DRY", "label_type": "Unit", "status": "Sealed"},
			"QR-WRONG-BATCH": {"item_code": "ITEM-DRY", "batch_no": "B-OTHER", "label_type": "Unit", "status": "Sealed"},
			"QR-EMPTY-M": {"item_code": "ITEM-DRY", "batch_no": "B-DRY", "label_type": "Mother", "status": "Empty", "child_qty": 10, "remaining_child_qty": 0},
		}
		fake_db = SimpleNamespace(
			exists=lambda dt, name: False if dt == "DocType" and name == api.PACKING_LIST else True,
			has_column=lambda dt, col: True,
			get_value=lambda dt, name, *a, **kw: SimpleNamespace(modified=dn.modified, docstatus=0) if dt == "Delivery Note" else run_doc.name,
			set_value=Mock(),
		)
		with (
			patch.object(api.frappe, "has_permission", return_value=True),
			patch.object(api.frappe, "throw", side_effect=lambda msg, *a, **kw: (_ for _ in ()).throw(ValueError(msg))),
			patch.object(api.frappe, "bold", side_effect=lambda v: str(v)),
			patch.object(api, "_", side_effect=lambda t: t),
			patch.object(api, "_idempotency_get", return_value=None),
			patch.object(api.frappe, "db", fake_db),
			patch.object(api.frappe, "get_doc", side_effect=lambda dt, n: run_doc if dt == api.FULFILLMENT_RUN else dn),
			patch.object(api.frappe, "get_all", return_value=[]),
			patch.object(api, "_load_profile_rules", return_value=(False, set(), set())),
			patch("wms_app.wms_app.scan_uom.find_product_qr", side_effect=lambda code: qr_registry.get(code)),
		):
			for bad_qr, pattern in (
				("QR-UNKNOWN", "belum terdaftar"),
				("QR-WRONG-ITEM", "tidak cocok dengan Item"),
				("QR-WRONG-BATCH", "tidak cocok dengan Batch"),
				("QR-EMPTY-M", "sudah habis"),
			):
				with self.subTest(bad_qr=bad_qr):
					with self.assertRaisesRegex(ValueError, pattern):
						api.submit_packing("DN-0001", dn.modified, [
							{"category": "Dry", "items": [{"dn_detail": "DNI-DRY-1", "item_code": "ITEM-DRY", "qty": 2, "qr_values": [bad_qr]}]},
						])

	def test_save_progress_persists_server_draft_and_surfaces_active_packer(self):
		dn = self._make_dn()
		run_doc = self._make_run()
		stored_state = {}

		def fake_set_value(dt, name, field, val=None, **kw):
			if isinstance(field, dict):
				stored_state.update(field)
			else:
				stored_state[field] = val

		def fake_get_value(dt, name, fields=None, **kw):
			if dt == "Delivery Note":
				return SimpleNamespace(modified=dn.modified, docstatus=0)
			if dt == "User" and name == "budi@ropi.co.id":
				return "Budi Packer"
			return None

		fake_db = SimpleNamespace(
			exists=lambda dt, name: False if dt == "DocType" and name == api.PACKING_LIST else True,
			has_column=lambda dt, col: True,
			get_value=fake_get_value,
			set_value=fake_set_value,
		)
		boxes = [{
			"id": 1, "caseNo": 1, "category": "Dry",
			"scans": [{"dn_detail": "DNI-DRY-1", "item_code": "ITEM-DRY", "item_name": "Kopi Bubuk", "qty": 1, "uom": "Pack", "qr_value": "QR-D1"}],
		}]
		with (
			patch.object(api.frappe, "has_permission", return_value=True),
			patch.object(api.frappe, "session", SimpleNamespace(user="budi@ropi.co.id")),
			patch.object(api.frappe, "db", fake_db),
		):
			res = api.save_progress(delivery_note="DN-0001", modified=dn.modified, boxes=boxes)
			self.assertTrue(res["saved"])
			self.assertEqual(res["scan_count"], 1)
			self.assertEqual(res["updated_by_name"], "Budi Packer")
			self.assertIn("custom_scanner_pack_state", stored_state)

			# Verify get_order returns saved_draft and list_orders surfaces active_packer
			dn.custom_scanner_pack_state = stored_state["custom_scanner_pack_state"]
			dn_list_row = SimpleNamespace(
				name="DN-0001", company="ROPI", customer="CUST-1", customer_name="Outlet Klaten",
				posting_date="2026-12-24", modified=dn.modified,
				custom_fulfillment_run="", custom_scanner_pack_state=stored_state["custom_scanner_pack_state"],
			)
			dn_list_row.get = lambda k, default=None: getattr(dn_list_row, k, default)
			with (
				patch.object(api.frappe, "get_doc", side_effect=lambda dt, n: run_doc if dt == api.FULFILLMENT_RUN else dn),
				patch.object(api.frappe, "get_list", return_value=[dn_list_row]),
				patch.object(api.frappe, "get_all", side_effect=lambda dt, **kw: (
					[SimpleNamespace(parent="DN-0001", item_code="ITEM-DRY", qty=2, packed_qty=0, against_sales_order="SO-001", against_pick_list="")]
					if dt == "Delivery Note Item" else []
				)),
				patch.object(api, "_load_profile_rules", return_value=(False, set(), set())),
			):
				listed = api.list_orders()
				self.assertEqual(len(listed), 1)
				self.assertEqual(listed[0]["active_packer"], "Budi Packer")
				self.assertEqual(listed[0]["draft_scan_count"], 1)

				loaded = api.get_order("DN-0001")
				self.assertIsNotNone(loaded["saved_draft"])
				self.assertEqual(loaded["saved_draft"]["updated_by"], "budi@ropi.co.id")
				self.assertEqual(len(loaded["saved_draft"]["boxes"][0]["scans"]), 1)

			# Resetting to empty boxes clears server draft state
			cleared = api.save_progress(delivery_note="DN-0001", modified=dn.modified, boxes=[{"id": 1, "caseNo": 1, "category": "Dry", "scans": []}])
			self.assertEqual(cleared["scan_count"], 0)
			self.assertEqual(stored_state["custom_scanner_pack_state"], "")
