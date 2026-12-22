app_name = "wms_app"
app_title = "WMS App"
app_publisher = "Muhammad Ardhan"
app_description = "Warehouse Management & QR Scanner App"
app_email = "ropierpnext@gmail.com"
app_license = "mit"
required_apps = ["erpnext"]

website_redirects = [
	{"source": r"/scanner(?:/.*)?", "target": "/wms/"},
]

jinja = {
	"methods": "wms_app.print_qr",
}

after_install = "wms_app.upgrade.apply"
after_migrate = ["wms_app.upgrade.apply"]
