import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from wms_app.wms_app import label_settings


class LabelSettingsTests(unittest.TestCase):
	def _fake_mod(self):
		unit_defaults = {"width_mm": 50.0, "height_mm": 20.0, "columns": 2, "gap_mm": 0.0, "dpi": 203, "margin_mm": 0.0, "code_format": "Barcode 1D (Code 128)", "qr_size_mm": 16.0, "qr_x_mm": 0.0, "qr_y_mm": 0.0, "text_x_mm": 0.0, "text_y_mm": 0.0, "product_font_pt": 9.22, "detail_font_pt": 7.45, "footer": ""}
		mother_defaults = {"width_mm": 60.0, "height_mm": 40.0, "columns": 1, "gap_mm": 0.0, "dpi": 203, "margin_mm": 2.0, "qr_size_mm": 22.0, "qr_x_mm": 0.0, "qr_y_mm": 0.0, "text_x_mm": 0.0, "text_y_mm": 0.0, "product_font_pt": 10.5, "detail_font_pt": 8.0, "footer": ""}
		return SimpleNamespace(
			UNIT_DEFAULTS=unit_defaults,
			MOTHER_DEFAULTS=mother_defaults,
			get_normalized_layouts=Mock(return_value={"unit": dict(unit_defaults), "mother": dict(mother_defaults)}),
		)

	def test_get_label_settings_returns_layouts_and_permission_flags(self):
		mod = self._fake_mod()
		with (
			patch.object(label_settings.frappe, "session", SimpleNamespace(user="operator@test")),
			patch.object(label_settings.frappe, "db", SimpleNamespace(exists=Mock(return_value=True))),
			patch.object(label_settings.frappe, "has_permission", side_effect=lambda dt, p: p == "read"),
			patch.object(label_settings, "_get_product_qr_settings_module", return_value=mod),
		):
			res = label_settings.get_label_settings()
			self.assertTrue(res["available"])
			self.assertTrue(res["can_read"])
			self.assertFalse(res["can_write"])
			self.assertEqual(res["layouts"]["unit"]["width_mm"], 50.0)
			self.assertEqual(res["layouts"]["mother"]["width_mm"], 60.0)

	def test_save_label_settings_enforces_write_permission_and_saves_fields(self):
		mod = self._fake_mod()
		stored = {}
		fake_doc = SimpleNamespace(set=lambda k, v: stored.__setitem__(k, v), save=Mock())

		with (
			patch.object(label_settings.frappe, "session", SimpleNamespace(user="manager@test")),
			patch.object(label_settings.frappe, "db", SimpleNamespace(exists=Mock(return_value=True))),
			patch.object(label_settings.frappe, "has_permission", return_value=True),
			patch.object(label_settings.frappe, "get_single", return_value=fake_doc),
			patch.object(label_settings, "_get_product_qr_settings_module", return_value=mod),
		):
			res = label_settings.save_label_settings(
				{"unit": {"width_mm": 40, "height_mm": 30, "columns": 1, "dpi": 300, "code_format": "QR Code"}, "mother": {"width_mm": 70}}
			)
			self.assertTrue(res["can_write"])
			self.assertEqual(stored["unit_width_mm"], 40.0)
			self.assertEqual(stored["unit_height_mm"], 30.0)
			self.assertEqual(stored["unit_columns"], 1)
			self.assertEqual(stored["unit_dpi"], "300")
			self.assertEqual(stored["unit_code_format"], "QR Code")
			self.assertEqual(stored["mother_width_mm"], 70.0)
			fake_doc.save.assert_called_once()

	def test_save_label_settings_rejects_readonly_user(self):
		with (
			patch.object(label_settings.frappe, "session", SimpleNamespace(user="crew@test")),
			patch.object(label_settings.frappe, "db", SimpleNamespace(exists=Mock(return_value=True))),
			patch.object(label_settings.frappe, "has_permission", return_value=False),
			patch.object(label_settings.frappe, "throw", side_effect=PermissionError("forbidden")),
			patch.object(label_settings, "_", side_effect=lambda s: s),
		):
			with self.assertRaises(PermissionError):
				label_settings.save_label_settings({"unit": {"width_mm": 50}})
