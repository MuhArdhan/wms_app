import types
import unittest
from unittest.mock import patch

from wms_app.wms_app.tests.test_box_packing import frappe_mock
from wms_app.wms_app import qz_signing


class QzSigningTests(unittest.TestCase):
	def setUp(self):
		frappe_mock.get_roles.return_value = ['Stock User']

	def test_connection_discovery_requires_stock_role(self):
		frappe_mock.get_roles.return_value = ['Guest']
		with patch.object(qz_signing, '_certificate') as certificate, patch.object(qz_signing, '_sign') as sign:
			with self.assertRaises(PermissionError):
				qz_signing.connection_certificate()
			with self.assertRaises(PermissionError):
				qz_signing.connection_sign('a' * 64)
			certificate.assert_not_called()
			sign.assert_not_called()

	def test_discovery_works_before_a_box_exists(self):
		with patch.object(qz_signing, '_certificate', return_value='PUBLIC CERT'), patch.object(qz_signing, '_sign', return_value='SIGNATURE'), patch.object(qz_signing, '_box') as box:
			self.assertEqual(qz_signing.connection_certificate(), 'PUBLIC CERT')
			self.assertEqual(qz_signing.connection_sign('a' * 64), 'SIGNATURE')
			box.assert_not_called()

	def test_box_print_signing_still_requires_sealed_box(self):
		with patch.object(qz_signing, '_box', return_value=types.SimpleNamespace(status='Open')):
			with self.assertRaises(ValueError):
				qz_signing.certificate('BOX-1')
			with self.assertRaises(ValueError):
				qz_signing.sign('BOX-1', 'a' * 64)

	def test_invalid_signing_request_does_not_read_private_key(self):
		with patch.object(qz_signing, '_files') as files:
			with self.assertRaises(ValueError):
				qz_signing.connection_sign('invalid')
			files.assert_not_called()

	def test_files_falls_back_to_product_qr_when_site_dir_empty(self):
		import tempfile
		from pathlib import Path

		with tempfile.TemporaryDirectory() as site_dir, tempfile.TemporaryDirectory() as app_dir:
			(Path(app_dir) / 'digital-certificate.txt').write_text('CERT', encoding='ascii')
			(Path(app_dir) / 'private-key.pem').write_text('KEY', encoding='ascii')
			frappe_mock.get_site_path = lambda *parts: site_dir
			frappe_mock.get_app_path = lambda *parts: app_dir
			cert, key = qz_signing._files()
			self.assertEqual(cert, Path(app_dir) / 'digital-certificate.txt')
			self.assertEqual(key, Path(app_dir) / 'private-key.pem')

			(Path(site_dir) / 'digital-certificate.txt').write_text('SITE_CERT', encoding='ascii')
			cert, key = qz_signing._files()
			self.assertEqual(cert, Path(site_dir) / 'digital-certificate.txt')
			self.assertEqual(key, Path(site_dir) / 'private-key.pem')
