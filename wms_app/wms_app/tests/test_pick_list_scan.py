"""Unit tests for pick_list_scan.py: optimistic lock, full submit + Run sync, short-pick rules, and Dry WPL auto-creation."""

import unittest
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import Mock, patch

from wms_app.wms_app import pick_list_scan as api


class PickListScanTests(unittest.TestCase):
	def _raise_val(self, msg, *a, **kw):
		raise ValueError(msg)

	def _make_item(self, code="ITEM-DRY", stock_uom="g", uom="Kg", factor=1000.0, has_batch=0):
		return SimpleNamespace(
			name=code,
			item_name="Tepung Terigu",
			stock_uom=stock_uom,
			has_batch_no=has_batch,
			has_serial_no=0,
			uoms=[SimpleNamespace(uom=uom, conversion_factor=factor)],
			get=lambda f, d=None: uom if f == "custom_default_inventory_unit_of_measure" else d,
		)

	def _make_pl(self, *, name="PL-DRY-1", group="Dry", run_name="WFR-2026-00001", qty=2.0, factor=1000.0, started_at=None):
		row_meta = SimpleNamespace(has_field=lambda f: f in ("custom_picked_qty", "custom_picked_qty_warehouse_uom"))
		loc = SimpleNamespace(
			name="PLI-1", idx=1, item_code="ITEM-DRY", item_name="Tepung Terigu",
			warehouse="Gudang Dry - ROPI", uom="Kg", stock_uom="g",
			conversion_factor=factor, qty=qty, stock_qty=qty * factor, picked_qty=0.0,
			custom_picked_qty=0.0, custom_picked_qty_warehouse_uom=0.0,
			batch_no="", serial_no=None, serial_and_batch_bundle=None,
			sales_order="SO-001", sales_order_item="SOI-1",
			use_serial_batch_fields=0, meta=row_meta,
		)
		pl = SimpleNamespace(
			doctype="Pick List", name=name, company="ROPI", purpose="Delivery",
			docstatus=0, modified="2026-12-24 09:00:00",
			customer="CUST-1", customer_name="Outlet Klaten",
			custom_fulfillment_group=group, custom_fulfillment_run=run_name,
			custom_picking_status="Not Picked", custom_scanner_pick_state="[]",
			custom_picking_started_at=started_at, custom_picking_finished_at=None,
			custom_picked_by="picker@ropi.co.id" if started_at else "",
			custom_picking_duration_seconds=0, custom_picking_duration_label="",
			parent_warehouse=None, pick_manually=0, scan_mode=1,
			locations=[loc],
			meta=SimpleNamespace(has_field=lambda f: f == "custom_picking_started_at"),
			check_permission=Mock(), save=Mock(),
		)

		def do_submit():
			pl.docstatus = 1

		pl.submit = Mock(side_effect=do_submit)
		return pl

	def test_save_progress_and_submit_reject_stale_modified_with_for_update_lock(self):
		lock_calls = []
		fake_db = SimpleNamespace(
			get_value=lambda dt, name, fields, **kw: (
				lock_calls.append((dt, name, kw.get("for_update"))),
				SimpleNamespace(modified="2026-12-24 09:05:00", docstatus=0),
			)[1],
		)
		with (
			patch.object(api.frappe, "has_permission", return_value=True),
			patch.object(api.frappe, "db", fake_db),
			patch.object(api.frappe, "throw", side_effect=self._raise_val),
			patch.object(api, "_", side_effect=lambda t: t),
		):
			with self.assertRaisesRegex(ValueError, "telah berubah|sudah berubah"):
				api.save_progress("PL-DRY-1", "2026-12-24 09:00:00", [])
			with self.assertRaisesRegex(ValueError, "telah berubah|sudah berubah"):
				api.submit_draft("PL-DRY-1", "2026-12-24 09:00:00", [])
		self.assertEqual(lock_calls, [("Pick List", "PL-DRY-1", True), ("Pick List", "PL-DRY-1", True)])

	def test_full_submit_finalizes_timer_marks_mother_empty_and_syncs_run_to_packing(self):
		t_start = datetime(2026, 12, 24, 9, 0, 0)
		t_finish = datetime(2026, 12, 24, 9, 3, 25)
		pl = self._make_pl(started_at=t_start)
		run_doc = SimpleNamespace(
			name="WFR-2026-00001", company="ROPI", status="PICKING",
			sales_order="SO-001", customer="CUST-1", delivery_note=None,
			dry_pick_list="PL-DRY-1", frozen_pick_list=None,
			dry_packing_list="", profile=None, policy_snapshot=None,
			save=Mock(),
		)
		item_doc = self._make_item()

		def fake_get_value(dt, name, fields=None, **kw):
			if dt == "Pick List" and fields == ["modified", "docstatus"]:
				return SimpleNamespace(modified=pl.modified, docstatus=0)
			if dt == "Pick List" and fields == "docstatus":
				return 1
			if dt == api.PACKING_LIST and fields == "docstatus":
				return 0
			return name

		fake_db = SimpleNamespace(
			exists=lambda dt, name: True,
			has_column=lambda dt, col: True,
			get_value=fake_get_value,
		)
		scans = [{"row_name": "PLI-1", "code": "ITEM-DRY-NOBATCH-M001", "qty": 2, "source_rack_code": "Gudang Dry - ROPI"}]
		with (
			patch.object(api.frappe, "has_permission", return_value=True),
			patch.object(api.frappe, "session", SimpleNamespace(user="picker@ropi.co.id")),
			patch.object(api.frappe, "db", fake_db),
			patch.object(api, "_draft", return_value=pl),
			patch.object(api, "_get_item", return_value=item_doc),
			patch.object(api, "verified_rack", side_effect=lambda r, c: r),
			patch.object(api, "resolve_item", return_value={"item_code": "ITEM-DRY", "batch_no": "", "qr_value": "ITEM-DRY-NOBATCH-M001", "serial_no": ""}),
			patch.object(api, "assert_source_stock"),
			patch.object(api, "now_datetime", return_value=t_finish),
			patch.object(api, "_get_run_doc", return_value=run_doc),
			patch.object(api, "_ensure_dry_wpl", return_value="WPL-2026-00001") as ensure_wpl,
			patch.object(api, "mark_mother_labels_empty") as mark_empty,
			patch.object(api, "record_history") as rec_hist,
		):
			res = api.submit_draft("PL-DRY-1", pl.modified, scans)

		self.assertEqual(res["docstatus"], 1)
		self.assertEqual(res["picking_duration_label"], "3 menit 25 detik")
		self.assertEqual(res["run_status"], "PACKING")
		self.assertEqual(res["dry_packing_list"], "WPL-2026-00001")
		self.assertEqual(pl.custom_picking_duration_seconds, 205)
		self.assertEqual(pl.custom_picking_status, "Picked")
		self.assertEqual(run_doc.status, "PACKING")
		ensure_wpl.assert_called_once()
		mark_empty.assert_called_once_with(["ITEM-DRY-NOBATCH-M001"])
		rec_hist.assert_called_once()
		run_doc.save.assert_called_once_with(ignore_permissions=True)

	def test_short_pick_enforces_approval_or_reason_and_invalidates_stale_approval_on_draft_change(self):
		pl = self._make_pl(qty=4.0)
		item_doc = self._make_item()
		run_doc = SimpleNamespace(
			name="WFR-2026-00001", company="ROPI", status="PICKING",
			sales_order="SO-001", customer="CUST-1", delivery_note=None,
			dry_pick_list="PL-DRY-1", frozen_pick_list=None,
			dry_packing_list="", profile=None, policy_snapshot=None,
			short_pick_approval_required_snapshot=1,
			short_pick_status="Pending",
			short_pick_fingerprint="old-fp",
			short_pick_approved_by="spv@ropi.co.id",
			short_pick_approved_on=datetime(2026, 12, 24, 8, 55, 0),
			save=Mock(),
		)
		fake_db = SimpleNamespace(
			exists=lambda dt, name: False if dt == "DocType" and name == api.PACKING_LIST else True,
			has_column=lambda dt, col: True,
			get_value=lambda dt, name, fields=None, **kw: (
				SimpleNamespace(modified=pl.modified, docstatus=0)
				if dt == "Pick List" and fields == ["modified", "docstatus"]
				else 1
			),
		)
		partial_scans = [{"row_name": "PLI-1", "code": "QR-1", "qty": 2, "source_rack_code": "Gudang Dry - ROPI"}]
		with (
			patch.object(api.frappe, "has_permission", return_value=True),
			patch.object(api.frappe, "session", SimpleNamespace(user="picker@ropi.co.id")),
			patch.object(api.frappe, "db", fake_db),
			patch.object(api.frappe, "throw", side_effect=self._raise_val),
			patch.object(api, "_", side_effect=lambda t: t),
			patch.object(api, "_draft", return_value=pl),
			patch.object(api, "_get_item", return_value=item_doc),
			patch.object(api, "verified_rack", side_effect=lambda r, c: r),
			patch.object(api, "resolve_item", return_value={"item_code": "ITEM-DRY", "batch_no": "", "qr_value": "QR-1", "serial_no": ""}),
			patch.object(api, "assert_source_stock"),
			patch.object(api, "_get_run_doc", return_value=run_doc),
			patch.object(api, "draft_payload", return_value={"name": pl.name, "scans": partial_scans}),
			patch.object(api, "mark_mother_labels_empty"),
			patch.object(api, "record_history"),
		):
			# 1. Saving changed draft progress invalidates stale SPV short-pick approval
			api.save_progress("PL-DRY-1", pl.modified, partial_scans)
			self.assertIsNone(run_doc.short_pick_status)
			self.assertEqual(run_doc.short_pick_fingerprint, "")

			# 2. Submitting short pick without reason and without approval is blocked
			with self.assertRaisesRegex(ValueError, "SHORT_PICK_APPROVAL_PENDING"):
				api.submit_draft("PL-DRY-1", pl.modified, partial_scans)
			pl.submit.assert_not_called()

			# 3. Submitting short pick with explicit reason approves fingerprint, disables scan_mode, and submits
			res = api.submit_draft("PL-DRY-1", pl.modified, partial_scans, short_pick_reason="Stok fisik kurang 2 Kg")
			self.assertEqual(res["docstatus"], 1)
			self.assertEqual(pl.scan_mode, 0)
			self.assertEqual(run_doc.short_pick_status, "Approved")
			self.assertEqual(run_doc.short_pick_reason, "Stok fisik kurang 2 Kg")
			self.assertTrue(len(run_doc.short_pick_fingerprint) == 64)

	def test_dry_pick_list_creates_fallback_wpl_and_frozen_only_run_skips_wpl(self):
		pl_dry = self._make_pl(name="PL-DRY-1", group="Dry", qty=3.0)
		pl_dry.locations[0].custom_picked_qty = 3.0
		run_dry = SimpleNamespace(
			name="WFR-2026-00002", company="ROPI", status="PICKING",
			sales_order="SO-002", customer="CUST-2", delivery_note=None,
			dry_pick_list="PL-DRY-1", frozen_pick_list=None,
			dry_packing_list="", profile=None, policy_snapshot=None,
			save=Mock(),
		)
		created_wpls = []

		def fake_new_doc(dt):
			wpl = SimpleNamespace(doctype=dt, name="WPL-FALLBACK-1", packages=[], items=[], insert=Mock())
			wpl.append = lambda key, val: getattr(wpl, key).append(val)
			created_wpls.append(wpl)
			return wpl

		fake_db_dry = SimpleNamespace(
			exists=lambda dt, name: False if dt == api.PACKING_LIST else True,
			get_value=lambda dt, name, fields=None, **kw: None if dt == api.PACKING_LIST else 1,
		)
		with (
			patch.object(api.frappe, "db", fake_db_dry),
			patch.object(api.frappe, "new_doc", side_effect=fake_new_doc),
		):
			wpl_name = api._create_fallback_dry_wpl(run_dry, pl_dry)

		self.assertEqual(wpl_name, "WPL-FALLBACK-1")
		self.assertEqual(run_dry.dry_packing_list, "WPL-FALLBACK-1")
		self.assertEqual(len(created_wpls), 1)
		self.assertEqual(created_wpls[0].fulfillment_group, "Dry")
		self.assertEqual(created_wpls[0].items[0]["target_qty"], 3.0)
		self.assertEqual(created_wpls[0].items[0]["pick_list_item"], "PLI-1")
		created_wpls[0].insert.assert_called_once_with(ignore_permissions=True)

		# Frozen-only Run must NOT require Dry WPL and moves straight to PICKED
		pl_frz = self._make_pl(name="PL-FRZ-1", group="Frozen", run_name="WFR-2026-00003")
		run_frz = SimpleNamespace(
			name="WFR-2026-00003", company="ROPI", status="PICKING",
			sales_order="SO-003", customer="CUST-3", delivery_note=None,
			dry_pick_list=None, frozen_pick_list="PL-FRZ-1",
			dry_packing_list="", profile=None, policy_snapshot=None,
			save=Mock(),
		)
		fake_db_frz = SimpleNamespace(
			exists=lambda dt, name: True,
			get_value=lambda dt, name, fields=None, **kw: 1,
		)
		with (
			patch.object(api.frappe, "db", fake_db_frz),
			patch.object(api, "_ensure_dry_wpl", side_effect=AssertionError("Frozen-only run must not create WPL")),
		):
			info = api._sync_fulfillment_run(pl_frz, submitted=True, run_doc=run_frz)
		self.assertEqual(info["run_status"], "PICKED")
		self.assertEqual(info["dry_packing_list"], "")
