"""Unit tests for Must Fix hardening items #1 (Mother -> Empty), #3 (Pick List multi-batch split), and #4 (Source SE lock)."""

import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from wms_app.wms_app import pick_list_scan, scan_uom, stock_entry_scan, stock_entry_source


class TestMustFixHardening(unittest.TestCase):
	def _raise_val(self, msg, *a, **kw):
		raise ValueError(msg)

	def test_mark_mother_labels_empty_updates_consumed_parents_with_lock(self):
		mother_doc = SimpleNamespace(
			name="PQR-M001",
			label_type="Mother",
			status="Partial",
			child_qty=10,
			issued_child_qty=4,
			remaining_child_qty=6,
			opened_at=None,
			opened_by=None,
			save=Mock(),
		)
		lock_calls = []
		fake_db = SimpleNamespace(
			exists=lambda dt, name: True,
			get_value=lambda dt, name, field, **kw: (lock_calls.append((dt, name, kw.get("for_update"))), "Partial")[1],
		)
		with (
			patch.object(scan_uom.frappe, "db", fake_db),
			patch.object(scan_uom.frappe, "get_all", return_value=["PQR-M001"]),
			patch.object(scan_uom.frappe, "get_doc", return_value=mother_doc),
			patch.object(scan_uom.frappe, "session", SimpleNamespace(user="picker@ropi.co.id")),
		):
			updated = scan_uom.mark_mother_labels_empty(["BB-01-B1-M001", "BB-01-B1-M001"])

		self.assertEqual(updated, ["PQR-M001"])
		self.assertEqual(lock_calls, [("Product QR Serial", "PQR-M001", True)])
		self.assertEqual(mother_doc.status, "Empty")
		self.assertEqual(mother_doc.issued_child_qty, 10)
		self.assertEqual(mother_doc.remaining_child_qty, 0)
		self.assertEqual(mother_doc.opened_by, "picker@ropi.co.id")
		self.assertIsNotNone(mother_doc.opened_at)
		mother_doc.save.assert_called_once_with(ignore_permissions=True)

	def test_stock_entry_marks_mother_empty_on_issue_and_repack_source_only(self):
		item_src = SimpleNamespace(
			name="BB-SRC", item_name="Bahan Asal", stock_uom="Kg",
			disabled=0, is_stock_item=1, has_variants=0, end_of_life=None,
			has_batch_no=0, has_serial_no=0, barcodes=[],
			uoms=[SimpleNamespace(uom="Kg", conversion_factor=1.0)],
			get=lambda f, d=None: None,
		)
		item_tgt = SimpleNamespace(
			name="BB-TGT", item_name="Bahan Hasil", stock_uom="Kg",
			disabled=0, is_stock_item=1, has_variants=0, end_of_life=None,
			has_batch_no=0, has_serial_no=0, barcodes=[],
			uoms=[SimpleNamespace(uom="Kg", conversion_factor=1.0)],
			get=lambda f, d=None: None,
		)

		def run_submit(purpose, rows):
			se_doc = SimpleNamespace(
				name="MAT-STE-TEST", docstatus=1, company="ROPI", purpose=purpose,
				stock_entry_type=purpose, from_warehouse=None, to_warehouse=None,
				items=[],
				set_stock_entry_type=Mock(),
				append=lambda _f, v: se_doc.items.append(v),
				insert=Mock(),
				submit=Mock(),
			)
			with (
				patch.object(stock_entry_scan, "_require_stock_entry_access"),
				patch.object(stock_entry_scan, "_idempotency_get", return_value=None),
				patch.object(stock_entry_scan, "_idempotency_set"),
				patch.object(stock_entry_scan.frappe.db, "exists", return_value=True),
				patch.object(stock_entry_scan.frappe, "get_doc", return_value=SimpleNamespace(check_permission=Mock())),
				patch.object(stock_entry_scan.frappe, "new_doc", return_value=se_doc),
				patch.object(stock_entry_scan, "_check_warehouse"),
				patch.object(stock_entry_scan, "_get_item", side_effect=lambda code: item_src if code == "BB-SRC" else item_tgt),
				patch.object(stock_entry_scan, "verified_rack", side_effect=lambda r, *a: r),
				patch.object(stock_entry_scan, "_validate_label_scans"),
				patch.object(stock_entry_scan, "assert_source_stock"),
				patch.object(stock_entry_scan, "record_stock_history"),
				patch.object(stock_entry_scan, "mark_mother_labels_empty") as mark_empty,
			):
				stock_entry_scan.submit_entry(
					purpose=purpose,
					company="ROPI",
					items=rows,
					from_warehouse="WH-A",
					to_warehouse="WH-B" if purpose != "Material Issue" else None,
				)
				return mark_empty

		# Material Transfer: box moves intact -> must NOT mark Mother Empty
		m_transfer = run_submit("Material Transfer", [{
			"item_code": "BB-SRC", "qty": 1, "uom": "Kg",
			"s_warehouse": "WH-A", "t_warehouse": "WH-B",
			"source_rack_code": "WH-A", "target_rack_code": "WH-B",
			"qr_values": ["BB-SRC-NOBATCH-M001"],
		}])
		m_transfer.assert_not_called()

		# Material Issue: consumed outbound -> MUST mark Mother Empty
		m_issue = run_submit("Material Issue", [{
			"item_code": "BB-SRC", "qty": 1, "uom": "Kg",
			"s_warehouse": "WH-A", "source_rack_code": "WH-A",
			"qr_values": ["BB-SRC-NOBATCH-M002"],
		}])
		m_issue.assert_called_once_with(["BB-SRC-NOBATCH-M002"])

		# Repack: only source QR consumed, NOT target QR
		m_repack = run_submit("Repack", [
			{
				"item_code": "BB-SRC", "qty": 1, "uom": "Kg", "repack_role": "source",
				"s_warehouse": "WH-A", "source_rack_code": "WH-A",
				"qr_values": ["BB-SRC-NOBATCH-M003"],
			},
			{
				"item_code": "BB-TGT", "qty": 1, "uom": "Kg", "repack_role": "target",
				"t_warehouse": "WH-A", "target_rack_code": "WH-A",
				"qr_values": ["BB-TGT-NOBATCH-M009"],
			},
		])
		m_repack.assert_called_once_with(["BB-SRC-NOBATCH-M003"])

	def test_pick_list_multi_batch_auto_splits_row_and_preserves_shortfall(self):
		class FakeLoc(SimpleNamespace):
			def as_dict(self):
				return {
					"name": self.name, "idx": self.idx, "item_code": self.item_code,
					"item_name": self.item_name, "warehouse": self.warehouse,
					"uom": self.uom, "stock_uom": self.stock_uom,
					"conversion_factor": self.conversion_factor,
					"qty": self.qty, "stock_qty": self.stock_qty,
					"picked_qty": self.picked_qty, "batch_no": self.batch_no,
					"serial_no": self.serial_no, "sales_order": self.sales_order,
					"sales_order_item": self.sales_order_item,
				}

		row_meta = SimpleNamespace(has_field=lambda f: f in ("custom_picked_qty", "custom_picked_qty_warehouse_uom"))
		loc = FakeLoc(
			name="PLI-1", idx=1, item_code="BB-RAGI", item_name="Ragi Basah",
			warehouse="WH-1", uom="Kg", stock_uom="g", conversion_factor=1000.0,
			qty=5.0, stock_qty=5000.0, picked_qty=0.0, batch_no="", serial_no=None,
			serial_and_batch_bundle=None, sales_order="SO-1", sales_order_item="SOI-1",
			use_serial_batch_fields=0, meta=row_meta,
		)
		pl = SimpleNamespace(
			name="PL-SPLIT-1", company="ROPI", purpose="Delivery", docstatus=0,
			modified="2026-12-24 10:00:00", locations=[loc],
			meta=SimpleNamespace(has_field=lambda f: False),
			check_permission=Mock(), save=Mock(), submit=Mock(),
		)

		def fake_append(_field, vals):
			pl.locations.append(FakeLoc(meta=row_meta, name=f"PLI-{len(pl.locations) + 1}", idx=len(pl.locations) + 1, **vals))

		pl.append = fake_append
		item_doc = SimpleNamespace(
			name="BB-RAGI", item_name="Ragi Basah", stock_uom="g",
			has_batch_no=1, has_serial_no=0,
			uoms=[SimpleNamespace(uom="Kg", conversion_factor=1000.0)],
			get=lambda f, d=None: "Kg" if f == "custom_default_inventory_unit_of_measure" else d,
		)
		code_map = {
			"QR-B1": {"item_code": "BB-RAGI", "batch_no": "BATCH-A", "qr_value": "QR-B1", "serial_no": ""},
			"QR-B2": {"item_code": "BB-RAGI", "batch_no": "BATCH-B", "qr_value": "QR-B2", "serial_no": ""},
		}
		fake_db = SimpleNamespace(
			get_value=lambda dt, name, *a, **kw: SimpleNamespace(modified=pl.modified, docstatus=0),
		)

		# 2 Kg from BATCH-A + 2 Kg from BATCH-B on a 5 Kg row (short-pick shortfall = 1 Kg on last batch row)
		scans = [
			{"row_name": "PLI-1", "code": "QR-B1", "qty": 2, "source_rack_code": "WH-1"},
			{"row_name": "PLI-1", "code": "QR-B2", "qty": 2, "source_rack_code": "WH-1"},
		]
		with (
			patch.object(pick_list_scan.frappe, "has_permission", return_value=True),
			patch.object(pick_list_scan.frappe, "db", fake_db),
			patch.object(pick_list_scan, "_draft", return_value=pl),
			patch.object(pick_list_scan, "_get_item", return_value=item_doc),
			patch.object(pick_list_scan, "verified_rack", side_effect=lambda r, c: r),
			patch.object(pick_list_scan, "resolve_item", side_effect=lambda code, c: code_map[code]),
			patch.object(pick_list_scan, "assert_source_stock"),
			patch.object(pick_list_scan, "_get_run_doc", return_value=None),
			patch.object(pick_list_scan, "_sync_fulfillment_run", return_value={"run_name": "", "run_status": "", "dry_packing_list": ""}),
			patch.object(pick_list_scan, "mark_mother_labels_empty") as mark_empty,
			patch.object(pick_list_scan, "record_history"),
		):
			pick_list_scan._save_progress("PL-SPLIT-1", pl.modified, scans, submit=True, short_pick_reason="Stok kurang 1 Kg")

		self.assertEqual(len(pl.locations), 2)
		r1, r2 = pl.locations
		self.assertEqual((r1.idx, r1.batch_no, r1.qty, r1.stock_qty, r1.picked_qty), (1, "BATCH-A", 2.0, 2000.0, 2000.0))
		self.assertEqual((r2.idx, r2.batch_no, r2.qty, r2.stock_qty, r2.picked_qty), (2, "BATCH-B", 3.0, 3000.0, 2000.0))
		self.assertEqual(r1.use_serial_batch_fields, 1)
		self.assertEqual(r2.use_serial_batch_fields, 1)
		self.assertEqual(pl.scan_mode, 0)
		pl.submit.assert_called_once()
		mark_empty.assert_called_once_with(["QR-B1", "QR-B2"])

	def test_source_stock_entry_locks_source_doc_and_rejects_empty_rows(self):
		# 1. Verify _check_source acquires FOR UPDATE lock when lock=True
		lock_calls = []
		mr_doc = SimpleNamespace(
			doctype="Material Request", name="MR-001", docstatus=1, company="ROPI",
			material_request_type="Material Transfer", status="Pending", per_ordered=0,
			work_order=None, job_card=None,
			check_permission=Mock(),
		)
		fake_db = SimpleNamespace(
			get_value=lambda dt, name, field, **kw: (lock_calls.append((dt, name, kw.get("for_update"))), name)[1],
		)
		with (
			patch.object(stock_entry_source.frappe, "db", fake_db),
			patch.object(stock_entry_source.frappe, "get_doc", return_value=mr_doc),
		):
			res = stock_entry_source._check_source("Material Request", "MR-001", "ROPI", "Material Transfer", lock=True)
		self.assertIs(res, mr_doc)
		self.assertEqual(lock_calls, [("Material Request", "MR-001", True)])

		# 2. Verify _submit_source_entry passes lock=True and rejects empty source rows (already completed concurrently)
		empty_se = SimpleNamespace(from_warehouse=None, to_warehouse=None, items=[])
		with (
			patch.object(stock_entry_scan, "make_source_doc", return_value=empty_se) as make_mock,
			patch.object(stock_entry_scan.frappe, "throw", side_effect=self._raise_val),
		):
			with self.assertRaisesRegex(ValueError, "sudah selesai diproses di perangkat lain"):
				stock_entry_scan._submit_source_entry(
					"Material Transfer", "ROPI",
					[{"guide_key": "0", "item_code": "BB-01", "uom": "Kg", "qty": 1}],
					"Material Request", "MR-001", None, None, None,
				)
		make_mock.assert_called_once_with("Material Request", "MR-001", "ROPI", "Material Transfer", None, lock=True)
