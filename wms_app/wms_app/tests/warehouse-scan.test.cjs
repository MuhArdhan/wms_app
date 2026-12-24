const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const appScript = fs.readFileSync(path.resolve(__dirname, '../../public/wms/app.js'), 'utf8').replace(/\r\n/g, '\n');
assert.ok(appScript, 'main app script exists');

function makeNode(tag = 'div') {
  const classes = new Set();
  const children = [];
  const nodeListeners = new Map();
  const node = {
    tagName: tag.toUpperCase(),
    id: '',
    get className() { return [...classes].join(' '); },
    set className(v) { classes.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach(n => classes.add(n)); },
    value: '',
    textContent: '',
    innerHTML: '',
    disabled: false,
    options: [],
    dataset: {},
    style: {},
    children,
    classList: {
      add: (...names) => names.forEach(n => classes.add(n)),
      remove: (...names) => names.forEach(n => classes.delete(n)),
      toggle: (name, force) => {
        const next = force === undefined ? !classes.has(name) : !!force;
        if (next) classes.add(name);
        else classes.delete(name);
        return next;
      },
      contains: name => classes.has(name),
    },
    addEventListener(name, cb) {
      if (!nodeListeners.has(name)) nodeListeners.set(name, []);
      nodeListeners.get(name).push(cb);
    },
    click() {
      for (const cb of nodeListeners.get('click') || []) cb({ target: node, preventDefault() {}, stopPropagation() {} });
    },
    setAttribute() {},
    focus() {},
    replaceChildren(...items) {
      children.length = 0;
      children.push(...items);
      node.options = children.filter(c => c && c.tagName === 'OPTION');
    },
    add(opt) {
      children.push(opt);
      node.options.push(opt);
    },
    append(...items) {
      children.push(...items);
    },
  };
  return node;
}

function harness(handlers = {}) {
  const elements = new Map();
  const listeners = new Map();
  const calls = [];
  const getEl = (id) => {
    if (!elements.has(id)) {
      const node = makeNode();
      node.id = id;
      node.addEventListener = (name, cb) => { listeners.set(id + ':' + name, cb); };
      elements.set(id, node);
    }
    return elements.get(id);
  };
  for (const id of ['camera-modal', 'source-modal', 'review-modal', 'history-panel', 'settings-panel', 'scanner-settings-panel', 'mother-unpack-modal', 'pickcheck-done-modal', 'alert-modal', 'status']) {
    getEl(id).classList.add('hidden');
  }
  const OptionCtor = function (text, value) {
    return { tagName: 'OPTION', textContent: text, value: value === undefined ? text : value };
  };
  const docListeners = new Map();
  const storage = new Map();
  const mainNode = makeNode('main');
  const findById = (root, id) => {
    if (!root || typeof root !== 'object') return null;
    if (root.id === id) return root;
    for (const child of root.children || []) {
      const hit = findById(child, id);
      if (hit) return hit;
    }
    return null;
  };
  const lookupEl = (id) => findById(elements.get('review-content'), id) || getEl(id);
  const context = {
    Option: OptionCtor,
    document: {
      cookie: '',
      body: makeNode('body'),
      activeElement: null,
      getElementById: lookupEl,
      createElement: (tag) => makeNode(tag),
      createTextNode: (t) => ({ textContent: t }),
      documentElement: { dataset: {} },
      querySelector: (sel) => sel === 'main' ? mainNode : ({ content: '' }),
      querySelectorAll: () => [],
      addEventListener(name, cb) {
        if (!docListeners.has(name)) docListeners.set(name, []);
        docListeners.get(name).push(cb);
      },
    },
    window: { frappe: {}, addEventListener() {}, confirm: () => true },
    location: { pathname: '/wms/', search: '', hash: '#stock' },
    history: { replaceState() {} },
    navigator: {},
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => { storage.set(k, String(v)); },
      removeItem: (k) => { storage.delete(k); },
    },
    fetch: async () => ({ ok: true, json: async () => ({ message: 'Administrator' }) }),
    URLSearchParams,
    Set,
    Map,
    JSON,
    Date,
    Number,
    Math,
    console,
    setTimeout,
    clearTimeout,
  };
  const instrumented = appScript.replace('init();\n})();', `
call = async (method, args = {}, post = false, namespace = api) => {
  window.__calls.push({ method, args, post, namespace });
  const key = namespace + method;
  if (window.__handlers[key]) return window.__handlers[key](args);
  if (window.__handlers[method]) return window.__handlers[method](args);
  throw new Error('Unexpected call: ' + key);
};
setup = {
  companies: ['Test Co'],
  default_company: 'Test Co',
  purposes: ['Material Transfer', 'Material Receipt', 'Material Issue', 'Repack'],
  warehouses: [
    { name: 'Gudang Utama - TC', company: 'Test Co' },
    { name: 'Gudang Produksi - TC', company: 'Test Co' },
  ],
  sources: {},
};
sessionUser = 'tester';
routeReady = true;
fillPurposes();
fill($('company'), setup.companies, 'Pilih perusahaan');
$('company').value = 'Test Co';
updateWarehouses();
$('purpose').value = 'Material Transfer';
updatePurpose();
window.test = {
  resolveScan,
  resolvePickScan,
  startCamera,
  stopCamera,
  cameraScannerOptions,
  cameraScanConfig,
  setRoute,
  save,
  openPickCheckDoc,
  resolvePickCheckScan,
  loadOrderPackList,
  openOrderPack,
  clearOrderPack,
  resetOrderPackBoxes,
  undoOrderPackLastScan,
  resolveOrderPackScan,
  submitOrderPack,
  openReview,
  submitPick,
  orderPackBoxes: () => orderPackBoxes,
  currentRoute: () => lastRoute,
  rows: () => [...rows.values()],
  setPickDraft(doc) {
    pickDraft = doc;
    pickScans = doc.scans || [];
    pickWarehouse = '';
    rebuildQrSets();
    renderPick();
  },
  getPickScans: () => pickScans,
};
})();`);
  context.window.__calls = calls;
  context.window.__handlers = handlers;
  vm.runInNewContext(instrumented, context);
  return {
    getEl,
    listeners,
    docListeners,
    storage,
    body: context.document.body,
    setActiveElement(el) { context.document.activeElement = el; },
    dispatchDoc(name, event) {
      for (const cb of (docListeners.get(name) || [])) cb(event);
    },
    calls,
    context,
    api: context.window.test,
  };
}

test('Material Transfer requires selected source and target warehouses before scanning product', async () => {
  const app = harness({
    lookup_item: async () => ({ item_code: 'ITEM-001', item_name: 'Tepung Terigu', uom: 'Pcs', conversion_factor: 1, barcode: '8990001' }),
    validate_source_scan: async () => ({ ok: true }),
  });

  await assert.rejects(() => app.api.resolveScan('8990001'), /Pilih Gudang asal terlebih dahulu/);

  app.getEl('source').value = 'Gudang Utama - TC';
  await assert.rejects(() => app.api.resolveScan('8990001'), /Pilih Gudang tujuan terlebih dahulu/);

  app.getEl('target').value = 'Gudang Utama - TC';
  await assert.rejects(() => app.api.resolveScan('8990001'), /Gudang asal dan gudang tujuan harus berbeda/);
});

test('Material Transfer scans product label directly without rack QR and increments qty on repeat scan', async () => {
  const app = harness({
    lookup_item: async ({ code }) => ({
      item_code: 'ITEM-001',
      item_name: 'Tepung Terigu',
      uom: 'Pcs',
      conversion_factor: 1,
      barcode: code,
    }),
    validate_source_scan: async () => ({ ok: true }),
  });

  app.getEl('source').value = 'Gudang Utama - TC';
  app.getEl('target').value = 'Gudang Produksi - TC';
  app.listeners.get('source:change')();
  app.listeners.get('target:change')();
  assert.equal(app.getEl('warehouse-context').classList.contains('hidden'), true);

  const first = await app.api.resolveScan('8990001');
  assert.match(first, /Tepung Terigu.*\+1 Pcs.*total 1/);
  assert.equal(app.api.rows().length, 1);
  assert.equal(app.api.rows()[0].s_warehouse, 'Gudang Utama - TC');
  assert.equal(app.api.rows()[0].source_rack_code, 'Gudang Utama - TC');
  assert.equal(app.api.rows()[0].t_warehouse, 'Gudang Produksi - TC');
  assert.equal(app.api.rows()[0].target_rack_code, 'Gudang Produksi - TC');
  assert.equal(app.getEl('save').disabled, false);

  const second = await app.api.resolveScan('8990001');
  assert.match(second, /total 2/);
  assert.equal(app.api.rows().length, 1);
  assert.equal(app.api.rows()[0].qty, 2);
  const rowNode = app.getEl('items').children[0];
  assert.equal(rowNode.children.some(c => c.tagName === 'INPUT' || c.className === 'qty-stepper'), false, 'qty is scan-only without stepper or manual input');
  assert.equal(rowNode.children.find(c => c.className === 'item-qty')?.textContent, '2 Pcs');

  const validations = app.calls.filter(c => c.method === 'validate_source_scan');
  assert.equal(validations.length, 2);
  assert.deepEqual(validations.map(v => ({ wh: v.args.warehouse, qty: v.args.stock_qty })), [
    { wh: 'Gudang Utama - TC', qty: 1 },
    { wh: 'Gudang Utama - TC', qty: 2 },
  ]);
});

test('Scanning a Warehouse QR in Stock Entry mode shows friendly product-only message', async () => {
  const app = harness({
    lookup_item: async () => ({ warehouse: 'Gudang Utama - TC' }),
  });
  app.getEl('source').value = 'Gudang Utama - TC';
  app.getEl('target').value = 'Gudang Produksi - TC';

  await assert.rejects(() => app.api.resolveScan('Gudang Utama - TC'), /Scan label produk, bukan QR gudang/);
});

test('Material Receipt and Material Issue only require target or source warehouse respectively', async () => {
  const app = harness({
    lookup_item: async ({ code }) => ({
      item_code: 'ITEM-002',
      item_name: 'Gula Pasir',
      uom: 'Kg',
      conversion_factor: 1,
      barcode: code,
    }),
    validate_source_scan: async () => ({ ok: true }),
  });

  app.getEl('purpose').value = 'Material Receipt';
  app.listeners.get('purpose:change')();
  app.getEl('target').value = 'Gudang Utama - TC';
  await app.api.resolveScan('8990002');
  assert.equal(app.api.rows()[0].t_warehouse, 'Gudang Utama - TC');
  assert.equal(app.api.rows()[0].target_rack_code, 'Gudang Utama - TC');
  assert.equal(app.api.rows()[0].s_warehouse, '');
  assert.equal(app.calls.filter(c => c.method === 'validate_source_scan').length, 0);

  const issueApp = harness({
    lookup_item: async ({ code }) => ({
      item_code: 'ITEM-003',
      item_name: 'Mentega',
      uom: 'Kg',
      conversion_factor: 1,
      barcode: code,
    }),
    validate_source_scan: async () => ({ ok: true }),
  });
  issueApp.getEl('purpose').value = 'Material Issue';
  issueApp.listeners.get('purpose:change')();
  issueApp.getEl('source').value = 'Gudang Produksi - TC';
  await issueApp.api.resolveScan('8990003');
  assert.equal(issueApp.api.rows()[0].s_warehouse, 'Gudang Produksi - TC');
  assert.equal(issueApp.api.rows()[0].source_rack_code, 'Gudang Produksi - TC');
  assert.equal(issueApp.api.rows()[0].t_warehouse, '');
  assert.equal(issueApp.calls.filter(c => c.method === 'validate_source_scan').length, 1);
});

test('Pick List scans product directly without rack QR using Pick List warehouse or dropdown override', async () => {
  const savedPayloads = [];
  const app = harness({
    lookup_item: async ({ code }) => {
      if (code === 'WH-QR') return { warehouse: 'Gudang Utama - TC' };
      return { item_code: 'ITEM-001', item_name: 'Tepung Terigu', uom: 'Pcs', conversion_factor: 1, barcode: code };
    },
    validate_source_scan: async () => ({ ok: true }),
    save_progress: async (args) => {
      savedPayloads.push(args);
      return {
        name: 'PL-001',
        company: 'Test Co',
        purpose: 'Delivery',
        modified: '2026-12-11',
        items: [{ name: 'ROW-1', item_code: 'ITEM-001', item_name: 'Tepung Terigu', warehouse: 'Gudang Utama - TC', qty: 2, stock_qty: 2, uom: 'Pcs', conversion_factor: 1 }],
        scans: args.scans,
      };
    },
  });

  app.api.setPickDraft({
    name: 'PL-001',
    company: 'Test Co',
    purpose: 'Delivery',
    modified: '2026-12-11',
    items: [{ name: 'ROW-1', item_code: 'ITEM-001', item_name: 'Tepung Terigu', warehouse: 'Gudang Utama - TC', qty: 2, stock_qty: 2, uom: 'Pcs', conversion_factor: 1 }],
    scans: [],
  });

  await assert.rejects(() => app.api.resolvePickScan('WH-QR'), /Scan label produk, bukan QR gudang/);

  // Direct scan without selecting dropdown uses row.warehouse
  const msg = await app.api.resolvePickScan('8990001');
  assert.match(msg, /Tepung Terigu.*\+1 Pcs/);
  assert.equal(savedPayloads.length, 1);
  assert.equal(savedPayloads[0].scans[0].source_rack_code, 'Gudang Utama - TC');

  // Override via dropdown on a fresh Pick List
  app.api.setPickDraft({
    name: 'PL-002',
    company: 'Test Co',
    purpose: 'Delivery',
    modified: '2026-12-11',
    items: [{ name: 'ROW-2', item_code: 'ITEM-001', item_name: 'Tepung Terigu', warehouse: 'Gudang Utama - TC', qty: 1, stock_qty: 1, uom: 'Pcs', conversion_factor: 1 }],
    scans: [],
  });
  app.getEl('pick-warehouse-select').value = 'Gudang Produksi - TC';
  app.listeners.get('pick-warehouse-select:change')();
  await app.api.resolvePickScan('8990001');
  assert.equal(savedPayloads[1].scans[0].source_rack_code, 'Gudang Produksi - TC');
});

test('Camera config enables native BarcodeDetector, wide rectangular qrbox, HD fallback, and torch toggle', async () => {
  const app = harness();
  app.context.window.Html5QrcodeSupportedFormats = {
    QR_CODE: 0, CODE_128: 5, EAN_13: 9, EAN_8: 10, UPC_A: 14, UPC_E: 15, CODE_39: 3, CODE_93: 4, ITF: 8, CODABAR: 2, DATA_MATRIX: 6,
  };
  const opts = app.api.cameraScannerOptions();
  assert.equal(opts.useBarCodeDetectorIfSupported, true);
  assert.ok(opts.formatsToSupport.includes(0));
  assert.ok(opts.formatsToSupport.includes(5));
  assert.ok(opts.formatsToSupport.includes(9));

  const cfg = app.api.cameraScanConfig(true);
  assert.equal(cfg.videoConstraints.width.ideal, 1280);
  const box = cfg.qrbox(360, 270);
  assert.ok(box.width > box.height, 'qrbox is wide for 1D barcodes');
  assert.ok(box.width >= 280 && box.height >= 120);

  let startAttempts = 0;
  let torchApplied = null;
  let ctorOpts = null;
  app.context.Html5Qrcode = app.context.window.Html5Qrcode = class {
    constructor(_id, o) { ctorOpts = o; }
    async start(_cam, scanCfg) {
      startAttempts++;
      if (startAttempts === 1 && scanCfg.videoConstraints) throw new Error('Overconstrained');
    }
    getRunningTrackCameraCapabilities() {
      return { torchFeature: () => ({ isSupported: () => true, apply: async (v) => { torchApplied = v; } }) };
    }
    getRunningTrackCapabilities() { return { focusMode: ['continuous'] }; }
    async applyVideoConstraints() {}
    async stop() {}
    clear() {}
  };

  app.getEl('source').value = 'Gudang Utama - TC';
  app.getEl('target').value = 'Gudang Produksi - TC';
  await app.api.startCamera();
  assert.equal(startAttempts, 2, 'falls back to standard constraints if HD fails');
  assert.equal(ctorOpts.useBarCodeDetectorIfSupported, true);
  assert.equal(app.getEl('torch-camera').classList.contains('hidden'), false);
  await app.listeners.get('torch-camera:click')();
  assert.equal(torchApplied, true);
  assert.equal(app.getEl('torch-camera').title, 'Senter nyala');
  await app.api.stopCamera();
  assert.equal(app.getEl('torch-camera').classList.contains('hidden'), true);
});

test('Transfer, Receive, and Issue open as separate focused pages with isolated scan drafts', async () => {
  const app = harness({
    lookup_item: async ({ code }) => ({ item_code: 'ITEM-001', item_name: 'Tepung', uom: 'Pcs', conversion_factor: 1, barcode: code }),
    validate_source_scan: async () => ({ ok: true }),
  });

  app.api.setRoute('transfer', true);
  assert.equal(app.api.currentRoute(), 'transfer');
  assert.equal(app.getEl('stock-title').textContent, 'Pindah Gudang');
  assert.equal(app.getEl('stock').dataset.action, 'transfer');
  assert.equal(app.getEl('stock-mode-pills').classList.contains('hidden'), true);
  assert.equal(app.getEl('source-wrap').classList.contains('hidden'), false);
  assert.equal(app.getEl('target-wrap').classList.contains('hidden'), false);

  app.getEl('source').value = 'Gudang Utama - TC';
  app.getEl('target').value = 'Gudang Produksi - TC';
  await app.api.resolveScan('8990001');
  assert.equal(app.api.rows().length, 1);

  // Switch to Receive page -> fresh empty draft, only target warehouse visible
  app.api.setRoute('receive', true);
  assert.equal(app.api.currentRoute(), 'receive');
  assert.equal(app.getEl('stock-title').textContent, 'Terima Barang');
  assert.equal(app.getEl('stock').dataset.action, 'receive');
  assert.equal(app.getEl('source-wrap').classList.contains('hidden'), true);
  assert.equal(app.getEl('target-wrap').classList.contains('hidden'), false);
  assert.equal(app.api.rows().length, 0);

  // Switch to Issue page -> only source warehouse visible
  app.api.setRoute('issue', true);
  assert.equal(app.api.currentRoute(), 'issue');
  assert.equal(app.getEl('stock-title').textContent, 'Keluarkan Barang');
  assert.equal(app.getEl('stock').dataset.action, 'issue');
  assert.equal(app.getEl('source-wrap').classList.contains('hidden'), false);
  assert.equal(app.getEl('target-wrap').classList.contains('hidden'), true);
  assert.equal(app.api.rows().length, 0);

  // Return to Transfer page -> previous scanned item preserved
  app.api.setRoute('transfer', true);
  assert.equal(app.api.rows().length, 1);
  assert.equal(app.getEl('source').value, 'Gudang Utama - TC');
  assert.equal(app.getEl('target').value, 'Gudang Produksi - TC');
});

test('Repack page supports 2-step source & target scanning in same warehouse and submits clean Repack payload', async () => {
  let submittedPayload = null;
  const app = harness({
    lookup_item: async ({ code }) => {
      if (code === 'ZAK-25') return { item_code: 'TEPUNG-ZAK', item_name: 'Tepung 25Kg', uom: 'Zak', conversion_factor: 1, barcode: code };
      if (code === 'PCS-1') return { item_code: 'TEPUNG-1KG', item_name: 'Tepung 1Kg', uom: 'Pcs', conversion_factor: 1, barcode: code };
      return { item_code: 'GULA-1KG', item_name: 'Gula 1Kg', uom: 'Pcs', conversion_factor: 1, barcode: code };
    },
    validate_source_scan: async () => ({ ok: true }),
    submit_entry: async (args) => {
      submittedPayload = args;
      return { name: 'MAT-STE-0001', docstatus: 1 };
    },
  });

  app.api.setRoute('repack', true);
  assert.equal(app.api.currentRoute(), 'repack');
  assert.equal(app.getEl('stock-title').textContent, 'Repack');
  assert.equal(app.getEl('stock').dataset.action, 'repack');
  assert.equal(app.getEl('repack-role-tabs').classList.contains('hidden'), false);

  // Same warehouse for source & target is allowed on Repack
  app.getEl('source').value = 'Gudang Utama - TC';
  app.getEl('target').value = 'Gudang Utama - TC';

  // Step 1: Scan source item
  await app.api.resolveScan('ZAK-25');
  assert.equal(app.api.rows().length, 1);
  assert.equal(app.api.rows()[0].repack_role, 'source');
  assert.equal(app.api.rows()[0].s_warehouse, 'Gudang Utama - TC');
  assert.equal(app.api.rows()[0].t_warehouse, '');
  // Cannot submit yet without target item
  assert.equal(app.getEl('save').disabled, true);

  // Step 2: Switch to target item tab and scan output item
  app.listeners.get('repack-role-target:click')();
  await app.api.resolveScan('PCS-1');
  assert.equal(app.api.rows().length, 2);
  assert.equal(app.api.rows()[1].repack_role, 'target');
  assert.equal(app.api.rows()[1].s_warehouse, '');
  assert.equal(app.api.rows()[1].t_warehouse, 'Gudang Utama - TC');
  assert.equal(app.getEl('save').disabled, false);

  // Second different output item is blocked cleanly
  await assert.rejects(() => app.api.resolveScan('GULA-1'), /1 jenis barang hasil/);

  // Submit sends Repack payload cleanly
  await app.api.save();
  assert.ok(submittedPayload);
  assert.equal(submittedPayload.purpose, 'Repack');
  assert.equal(submittedPayload.items.length, 2);
  assert.equal(submittedPayload.items[0].repack_role, 'source');
  assert.equal(submittedPayload.items[1].repack_role, 'target');
});

test('Mother label scan applies Mother UOM/qty in Transfer and blocks over-pick in Pick List', async () => {
  const savedPicks = [];
  const app = harness({
    lookup_item: async ({ code }) => {
      if (code === 'MOTHER-1') {
        return {
          item_code: 'ITEM-X',
          item_name: 'Susu UHT',
          stock_uom: 'Pcs',
          uom: 'Pcs',
          conversion_factor: 1,
          scan_qty: 24,
          explicit_uom: true,
          label_type: 'Mother',
          qr_value: 'ITEM-X-NOBATCH-S001',
        };
      }
      if (code === 'MOTHER-2') {
        return {
          item_code: 'ITEM-X',
          item_name: 'Susu UHT',
          stock_uom: 'Pcs',
          uom: 'Pcs',
          conversion_factor: 1,
          scan_qty: 24,
          explicit_uom: true,
          label_type: 'Mother',
          qr_value: 'ITEM-X-NOBATCH-S002',
        };
      }
      return { item_code: 'ITEM-X', item_name: 'Susu UHT', stock_uom: 'Pcs', uom: 'Pcs', conversion_factor: 1, scan_qty: 1, label_type: 'Barcode', barcode: code };
    },
    validate_source_scan: async () => ({ ok: true }),
    save_progress: async (args) => {
      savedPicks.push(args);
      return {
        name: 'PL-MOTHER',
        company: 'Test Co',
        purpose: 'Delivery',
        modified: '2026-12-11',
        items: [{ name: 'ROW-1', item_code: 'ITEM-X', item_name: 'Susu UHT', warehouse: 'Gudang Utama - TC', qty: 30, stock_qty: 30, uom: 'Pcs', conversion_factor: 1 }],
        scans: args.scans,
      };
    },
  });

  // Transfer: 1 Mother scan adds full 24 Pcs & validates stock_qty = 24
  app.api.setRoute('transfer', true);
  app.getEl('source').value = 'Gudang Utama - TC';
  app.getEl('target').value = 'Gudang Produksi - TC';
  const toast = await app.api.resolveScan('MOTHER-1');
  assert.match(toast, /Parent · Susu UHT.*\+24 Pcs/);
  assert.equal(app.api.rows()[0].qty, 24);
  assert.equal(app.api.rows()[0].label_type, 'Mother');
  const valCall = app.calls.find(c => c.method === 'validate_source_scan');
  assert.equal(valCall.args.stock_qty, 24);

  // Pick List needing 30 Pcs: 1st Mother (24) succeeds; 2nd Mother (24 > 6 remaining) is blocked
  app.api.setPickDraft({
    name: 'PL-MOTHER',
    company: 'Test Co',
    purpose: 'Delivery',
    modified: '2026-12-11',
    items: [{ name: 'ROW-1', item_code: 'ITEM-X', item_name: 'Susu UHT', warehouse: 'Gudang Utama - TC', qty: 30, stock_qty: 30, uom: 'Pcs', conversion_factor: 1 }],
    scans: [],
  });
  const pickMsg = await app.api.resolvePickScan('MOTHER-1');
  assert.match(pickMsg, /Parent · Susu UHT.*\+24 Pcs/);
  assert.equal(savedPicks[0].scans[0].qty, 24);
  await assert.rejects(() => app.api.resolvePickScan('MOTHER-2'), /melebihi sisa Pick List.*Buka Barcode Parent/);
});

test('Ambil Barang (#pickcheck) verifies MR items read-only with zero POST writes', async () => {
  const app = harness({
    list_check_docs: async () => [],
    get_check_items: async () => ({
      name: 'MAT-MR-0001',
      material_request_type: 'Material Transfer',
      status: 'Pending',
      company: 'Test Co',
      from_warehouse: 'Gudang Utama - TC',
      to_warehouse: 'Gudang Produksi - TC',
      items: [
        { row_name: 'MRI-1', idx: 1, item_code: 'TEPUNG', item_name: 'Tepung Terigu', qty: 2, uom: 'Zak', stock_uom: 'Kg', conversion_factor: 25, stock_qty: 50, from_warehouse: 'Gudang Utama - TC', to_warehouse: 'Gudang Produksi - TC' },
      ],
    }),
    lookup_check_item: async ({ code }) => {
      if (code === 'SALAH-99') return { item_code: 'GULA', item_name: 'Gula Pasir', uom: 'Kg', stock_uom: 'Kg', conversion_factor: 1, scan_qty: 1, label_type: 'Barcode' };
      if (code === 'MOTHER-ZAK-1') return { item_code: 'TEPUNG', item_name: 'Tepung Terigu', uom: 'Zak', stock_uom: 'Kg', conversion_factor: 25, scan_qty: 1, explicit_uom: true, label_type: 'Mother', qr_value: 'TEPUNG-NOBATCH-S001' };
      return { item_code: 'TEPUNG', item_name: 'Tepung Terigu', uom: 'Zak', stock_uom: 'Kg', conversion_factor: 25, scan_qty: 1, explicit_uom: true, label_type: 'Barcode', barcode: code };
    },
  });

  app.api.setRoute('pickcheck', true);
  assert.equal(app.api.currentRoute(), 'pickcheck');
  await app.api.openPickCheckDoc('MAT-MR-0001');
  assert.equal(app.getEl('pickcheck-done-banner').classList.contains('hidden'), true);

  // Wrong item rejected immediately
  await assert.rejects(() => app.api.resolvePickCheckScan('SALAH-99'), /SALAH BARANG.*Gula Pasir/);

  // 1st scan (Mother Zak) -> 1 / 2 Zak
  const m1 = await app.api.resolvePickCheckScan('MOTHER-ZAK-1');
  assert.match(m1, /✓ Parent.*1 \/ 2 Zak/);
  assert.equal(app.getEl('pickcheck-done-banner').classList.contains('hidden'), true);

  // Duplicate Mother QR rejected
  await assert.rejects(() => app.api.resolvePickCheckScan('MOTHER-ZAK-1'), /sudah discan/);

  // 2nd scan (Barcode Zak) -> 2 / 2 Zak -> complete banner, Selesai button, and completion popup visible
  const m2 = await app.api.resolvePickCheckScan('BARCODE-ZAK');
  assert.match(m2, /✓ Tepung Terigu.*2 \/ 2 Zak/);
  assert.equal(app.getEl('pickcheck-done-banner').classList.contains('hidden'), false);
  assert.equal(app.getEl('pickcheck-finish').classList.contains('hidden'), false);
  assert.equal(app.getEl('pickcheck-done-modal').classList.contains('hidden'), false);
  assert.match(app.getEl('pickcheck-done-sub').textContent, /MAT-MR-0001.*1 item lengkap/);

  // Over-scan rejected
  await assert.rejects(() => app.api.resolvePickCheckScan('BARCODE-ZAK'), /sudah lengkap/);

  // Closing popup keeps MR active, clicking Selesai re-opens popup
  app.listeners.get('pickcheck-done-cancel:click')();
  assert.equal(app.getEl('pickcheck-done-modal').classList.contains('hidden'), true);
  assert.equal(app.getEl('pickcheck-active-wrap').classList.contains('hidden'), false);
  app.listeners.get('pickcheck-finish:click')();
  assert.equal(app.getEl('pickcheck-done-modal').classList.contains('hidden'), false);

  // Confirming "Kembali ke Daftar" closes popup, clears saved scans, and returns to MR list
  const listCallsBefore = app.calls.filter(c => c.method === 'list_check_docs').length;
  app.listeners.get('pickcheck-done-confirm:click')();
  assert.equal(app.getEl('pickcheck-done-modal').classList.contains('hidden'), true);
  assert.equal(app.getEl('pickcheck-picker-wrap').classList.contains('hidden'), false);
  assert.equal(app.getEl('pickcheck-active-wrap').classList.contains('hidden'), true);
  assert.equal(app.calls.filter(c => c.method === 'list_check_docs').length, listCallsBefore + 1);
  assert.equal(app.storage.has('wms-pickcheck-v1:user:MAT-MR-0001'), false);

  // Strictly read-only: ZERO POST calls made to ERPNext!
  assert.equal(app.calls.filter(c => c.post).length, 0);
});

test('Hardware scanner captures barcodes globally without focusing any input and respects settings', async () => {
  const app = harness({
    get_check_items: async () => ({
      name: 'MAT-MR-0010',
      material_request_type: 'Material Transfer',
      company: 'Test Co',
      from_warehouse: 'Gudang Utama - TC',
      to_warehouse: 'Gudang Produksi - TC',
      items: [
        { row_name: 'MRI-1', idx: 1, item_code: 'BB260025', item_name: 'Susu Dough', qty: 1, uom: 'zak', stock_uom: 'g', conversion_factor: 25000, stock_qty: 25000, from_warehouse: 'Gudang Utama - TC', to_warehouse: 'Gudang Produksi - TC' },
      ],
    }),
    lookup_check_item: async ({ code }) => ({
      item_code: 'BB260025',
      item_name: 'Susu Dough',
      uom: 'zak',
      stock_uom: 'g',
      conversion_factor: 25000,
      scan_qty: 1,
      explicit_uom: true,
      label_type: 'Barcode',
      barcode: code,
    }),
  });

  const shoot = (code, suffix = 'Enter') => {
    for (const ch of code) {
      app.dispatchDoc('keydown', { key: ch, ctrlKey: false, altKey: false, metaKey: false, preventDefault() {}, stopPropagation() {} });
    }
    if (suffix) {
      app.dispatchDoc('keydown', { key: suffix, ctrlKey: false, altKey: false, metaKey: false, preventDefault() {}, stopPropagation() {} });
    }
  };

  // 1. Default mode ('auto'): zero-tap hardware scan works directly on Ambil Barang (#pickcheck)
  app.api.setRoute('pickcheck', true);
  await app.api.openPickCheckDoc('MAT-MR-0010');
  assert.equal(app.body.classList.contains('scanner-hardware-only'), false);

  shoot('BB260025', 'Enter');
  await new Promise(r => setTimeout(r, 25));
  assert.equal(app.getEl('pickcheck-done-banner').classList.contains('hidden'), false);
  assert.match(app.getEl('status').textContent, /Susu Dough.*1 \/ 1 zak/);

  // 2. Typing inside an active INPUT is never hijacked by global hardware listener
  const prevCalls = app.calls.length;
  app.setActiveElement({ tagName: 'INPUT' });
  shoot('BB260025', 'Enter');
  await new Promise(r => setTimeout(r, 20));
  assert.equal(app.calls.length, prevCalls);
  app.setActiveElement(null);

  // 3. Switch to 'hardware' mode in Pengaturan scanner -> hides camera buttons & shows ready banners, saves to localStorage
  app.listeners.get('settings-scanner-open:click')();
  assert.equal(app.getEl('scanner-settings-panel').classList.contains('hidden'), false);
  app.getEl('scanner-mode').value = 'hardware';
  app.listeners.get('scanner-mode:change')();
  assert.equal(app.body.classList.contains('scanner-hardware-only'), true);
  assert.equal(app.getEl('stock-hw-banner').classList.contains('hidden'), false);
  assert.equal(app.getEl('pickcheck-hw-banner').classList.contains('hidden'), false);
  assert.equal(JSON.parse(app.storage.get('wms-scanner-settings-v1')).mode, 'hardware');

  // 4. Live scanner tester inside modal reads code WITHOUT triggering any WMS API calls
  const callsBeforeTest = app.calls.length;
  shoot('TEST-QR-123', 'Tab');
  assert.match(app.getEl('scanner-test-result').textContent, /TEST-QR-123.*Tab/);
  assert.equal(app.calls.length, callsBeforeTest);

  // 5. Switch to 'camera' mode -> global hardware scan is disabled after closing modal
  app.getEl('scanner-mode').value = 'camera';
  app.listeners.get('scanner-mode:change')();
  app.listeners.get('close-scanner-settings:click')();
  assert.equal(app.body.classList.contains('scanner-hardware-only'), false);
  assert.equal(app.getEl('stock-hw-banner').classList.contains('hidden'), true);
  shoot('BB260025', 'Enter');
  await new Promise(r => setTimeout(r, 20));
  assert.equal(app.calls.length, callsBeforeTest);

  // 6. Paste mode (PDA clipboard emulation) works when mode is 'auto'
  app.getEl('scanner-mode').value = 'auto';
  app.listeners.get('scanner-mode:change')();
  app.api.setRoute('transfer', true);
  app.getEl('source').value = 'Gudang Utama - TC';
  app.getEl('target').value = 'Gudang Produksi - TC';
  let prevented = false;
  app.dispatchDoc('paste', {
    clipboardData: { getData: () => 'BB260025' },
    preventDefault() { prevented = true; },
  });
  assert.equal(prevented, true);
});

test('Pick List scanning oversized Mother opens Buka Mother Label modal, unpacks, prints or skips print, and saves child scans', async () => {
  const savedPicks = [];
  const unpackCalls = [];
  const app = harness({
    lookup_item: async ({ code }) => ({
      item_code: 'BB260025',
      item_name: 'Susu Dough',
      stock_uom: 'g',
      uom: 'zak',
      conversion_factor: 25000,
      scan_qty: 1,
      explicit_uom: true,
      label_type: 'Mother',
      mother_status: 'Sealed',
      child_uom: 'Kg',
      child_qty: 25,
      child_conversion_factor: 1000,
      remaining_child_qty: 25,
      qr_value: code,
    }),
    validate_source_scan: async () => ({ ok: true }),
    unpack_mother_labels: async (args) => {
      unpackCalls.push(args);
      const labels = Array.from({ length: args.qty }, (_, i) => ({
        name: `PQR-CHILD-${i + 1}`,
        item_code: 'BB260025',
        item_name: 'Susu Dough',
        label_type: 'Unit',
        uom: 'Kg',
        conversion_factor: 1000,
        qr_value: `BB260025-NOBATCH-C00${i + 1}`,
      }));
      return {
        source: 'Mother Unpack',
        mother: { name: 'PQR-M1', status: 'Partial', remaining_child_qty: 25 - args.qty, child_qty: 25, child_uom: 'Kg' },
        label_count: labels.length,
        layouts: { unit: {}, mother: {} },
        labels,
      };
    },
    save_progress: async (args) => {
      savedPicks.push(args);
      return {
        name: 'PL-UNPACK-1',
        company: 'Test Co',
        purpose: 'Material Transfer',
        modified: '2026-12-11',
        items: [{ name: 'ROW-1', item_code: 'BB260025', item_name: 'Susu Dough', warehouse: 'Gudang Utama - TC', qty: 3, stock_qty: 3000, uom: 'Kg', conversion_factor: 1000 }],
        scans: args.scans,
      };
    },
  });

  app.api.setPickDraft({
    name: 'PL-UNPACK-1',
    company: 'Test Co',
    purpose: 'Material Transfer',
    modified: '2026-12-11',
    items: [{ name: 'ROW-1', item_code: 'BB260025', item_name: 'Susu Dough', warehouse: 'Gudang Utama - TC', qty: 3, stock_qty: 3000, uom: 'Kg', conversion_factor: 1000 }],
    scans: [],
  });

  // Scanning Mother (25 Kg) for Pick List needing 3 Kg opens #mother-unpack-modal pre-filled with 3
  const scanMsg = await app.api.resolvePickScan('BB260025-NOBATCH-S001');
  assert.match(scanMsg, /Buka Barcode Parent.*Susu Dough/);
  assert.equal(app.getEl('mother-unpack-modal').classList.contains('hidden'), false);
  assert.equal(app.getEl('mother-unpack-qty').value, '3');
  assert.match(app.getEl('mother-unpack-after').textContent, /Sisa Barcode Parent nanti: 22 Kg/);

  // Confirm "Buka Tanpa Cetak" -> validates stock (3000 g), unpacks 3 children, saves all 3 to Pick List
  await app.listeners.get('mother-unpack-noprint:click')();
  assert.equal(app.getEl('mother-unpack-modal').classList.contains('hidden'), true);
  assert.equal(unpackCalls.length, 1);
  assert.equal(unpackCalls[0].mother_identifier, 'BB260025-NOBATCH-S001');
  assert.equal(unpackCalls[0].qty, 3);
  assert.equal(savedPicks.length, 1);
  assert.equal(savedPicks[0].scans.length, 3);
  assert.equal(savedPicks[0].scans[0].code, 'BB260025-NOBATCH-C001');
  assert.equal(savedPicks[0].scans[0].qty, 1);
  assert.match(app.getEl('status').textContent, /Barcode Parent dibuka \(3 Kg\) tanpa cetak.*sisa 22 Kg/);

  // Also test "Buka & Cetak Barcode Item" in Browser Print mode
  let printedHtml = '';
  let printTriggered = false;
  app.storage.set('wms-printer-method-v1', 'browser');
  app.context.window.product_qr_printer = {
    normalizeLayouts: (x) => x || { unit: {}, mother: {} },
    buildBrowserHtml: (_m, units) => `<html>${units.map(u => u.qr_value).join(',')}</html>`,
    buildZplJobsForGroup: (units) => units.map(u => `^XA^FD${u.qr_value}^FS^XZ`),
  };
  app.context.document.body.appendChild = (frame) => {
    printedHtml = frame.srcdoc;
    frame.contentWindow = {
      addEventListener() {},
      focus() {},
      print() { printTriggered = true; },
    };
    frame.onload();
  };
  app.api.setPickDraft({
    name: 'PL-UNPACK-1',
    company: 'Test Co',
    purpose: 'Material Transfer',
    modified: '2026-12-11',
    items: [{ name: 'ROW-1', item_code: 'BB260025', item_name: 'Susu Dough', warehouse: 'Gudang Utama - TC', qty: 2, stock_qty: 2000, uom: 'Kg', conversion_factor: 1000 }],
    scans: [],
  });
  await app.api.resolvePickScan('BB260025-NOBATCH-S001');
  assert.equal(app.getEl('mother-unpack-qty').value, '2');
  await app.listeners.get('mother-unpack-print:click')();
  assert.equal(printTriggered, true);
  assert.match(printedHtml, /BB260025-NOBATCH-C001,BB260025-NOBATCH-C002/);
  assert.match(app.getEl('status').textContent, /2 label dialog cetak dibuka & masuk Pick List/);

  // Test RawBT Android mode: Pick List unpack + Test Print RawBT trigger intent:// rawbt URL with Base64 ZPL
  const clickedLinks = [];
  app.context.navigator.userAgent = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 Chrome/120.0 Mobile';
  app.context.btoa = (s) => Buffer.from(s, 'binary').toString('base64');
  app.context.TextEncoder = TextEncoder;
  app.context.document.body.appendChild = (node) => {
    if (node.tagName === 'A') {
      node.click = () => clickedLinks.push(node.href);
    }
  };
  app.storage.set('wms-printer-method-v1', 'rawbt');
  await app.listeners.get('printer-rawbt-test:click')();
  assert.equal(clickedLinks.length, 1);
  assert.match(clickedLinks[0], /^intent:base64,[A-Za-z0-9+/=]+#Intent;scheme=rawbt;package=ru\.a402d\.rawbtprinter;end;$/);
  const decodedTspl = Buffer.from(clickedLinks[0].split('base64,')[1].split('#Intent')[0], 'base64').toString('utf8');
  assert.match(decodedTspl, /^SIZE .*mm,.*mm\r\nGAP 2 mm,0 mm\r\n/);
  assert.match(decodedTspl, /BARCODE .*,"128",/);
  assert.match(decodedTspl, /PRINT 1,1\r\n$/);
  assert.match(app.getEl('printer-bt-status').textContent, /Pop-up RawBT \(TSPL\) dibuka/);

  // Test RawBT ESC/POS mode (e.g. Iware MP-58 58mm receipt thermal printer)
  app.storage.set('wms-rawbt-lang-v1', 'escpos');
  await app.listeners.get('printer-rawbt-test:click')();
  assert.equal(clickedLinks.length, 2);
  const decodedEscPos = Buffer.from(clickedLinks[1].split('base64,')[1].split('#Intent')[0], 'base64');
  assert.equal(decodedEscPos[0], 0x1b);
  assert.equal(decodedEscPos[1], 0x40); // ESC @ init
  assert.ok(decodedEscPos.includes(Buffer.from([0x1d, 0x6b, 0x49])), 'includes GS k 73 Code 128 barcode command');
  assert.match(app.getEl('printer-bt-status').textContent, /Pop-up RawBT \(ESCPOS\) dibuka/);

  // Test RawBT CPCL & EPL2 modes
  app.storage.set('wms-rawbt-lang-v1', 'cpcl');
  await app.listeners.get('printer-rawbt-test:click')();
  const decodedCpcl = Buffer.from(clickedLinks[2].split('base64,')[1].split('#Intent')[0], 'base64').toString('utf8');
  assert.match(decodedCpcl, /^! 0 200 200 /);
  assert.match(decodedCpcl, /B 128 /);
  assert.match(decodedCpcl, /FORM\r\nPRINT\r\n$/);

  app.storage.set('wms-rawbt-lang-v1', 'epl2');
  await app.listeners.get('printer-rawbt-test:click')();
  const decodedEpl = Buffer.from(clickedLinks[3].split('base64,')[1].split('#Intent')[0], 'base64').toString('utf8');
  assert.match(decodedEpl, /^N\r\nq\d+\r\nQ\d+,\d+\r\n/);
  assert.match(decodedEpl, /\r\nB\d+,44,0,1,/);
  assert.match(decodedEpl, /\r\nP1\r\n$/);
});

test('Dedicated #printer page loads, switches Barcode Item/Parent tabs, saves Product QR Settings, and test-prints draft layout', async () => {
  const savedPayloads = [];
  const app = harness({
    get_label_settings: async () => ({
      available: true,
      can_read: true,
      can_write: true,
      layouts: {
        unit: { code_format: 'Barcode 1D (Code 128)', width_mm: 50, height_mm: 20, columns: 2, gap_mm: 0, dpi: 203, margin_mm: 0, qr_size_mm: 16, qr_x_mm: 0, qr_y_mm: 0, text_x_mm: 0, text_y_mm: 0, product_font_pt: 9.22, detail_font_pt: 7.45, footer: '' },
        mother: { width_mm: 60, height_mm: 40, columns: 1, gap_mm: 0, dpi: 203, margin_mm: 2, qr_size_mm: 22, qr_x_mm: 0, qr_y_mm: 0, text_x_mm: 0, text_y_mm: 0, product_font_pt: 10.5, detail_font_pt: 8, footer: '' },
      },
      defaults: {
        unit: { code_format: 'Barcode 1D (Code 128)', width_mm: 50, height_mm: 20, columns: 2, gap_mm: 0, dpi: 203, margin_mm: 0, qr_size_mm: 16, qr_x_mm: 0, qr_y_mm: 0, text_x_mm: 0, text_y_mm: 0, product_font_pt: 9.22, detail_font_pt: 7.45, footer: '' },
        mother: { width_mm: 60, height_mm: 40, columns: 1, gap_mm: 0, dpi: 203, margin_mm: 2, qr_size_mm: 22, qr_x_mm: 0, qr_y_mm: 0, text_x_mm: 0, text_y_mm: 0, product_font_pt: 10.5, detail_font_pt: 8, footer: '' },
      },
    }),
    save_label_settings: async (args) => {
      savedPayloads.push(args.layouts);
      return { available: true, can_read: true, can_write: true, layouts: args.layouts };
    },
  });

  app.api.setRoute('printer', true);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(app.api.currentRoute(), 'printer');
  assert.equal(app.getEl('printer').classList.contains('hidden'), false);
  assert.equal(app.getEl('lbl-unit-width_mm').value, '50');
  assert.equal(app.getEl('lbl-mother-width_mm').value, '60');
  assert.equal(app.getEl('label-layout-save').disabled, false);

  // Switch to Barcode Parent tab
  app.listeners.get('label-tab-mother:click')();
  assert.equal(app.getEl('label-form-unit').classList.contains('hidden'), true);
  assert.equal(app.getEl('label-form-mother').classList.contains('hidden'), false);

  // Edit dimensions and save
  app.getEl('lbl-unit-width_mm').value = '45';
  app.getEl('lbl-mother-width_mm').value = '70';
  await app.listeners.get('label-layout-save:click')();
  assert.equal(savedPayloads.length, 1);
  assert.equal(savedPayloads[0].unit.width_mm, 45);
  assert.equal(savedPayloads[0].mother.width_mm, 70);
  assert.match(app.getEl('label-layout-status').textContent, /Layout tersimpan/);
});

test('Stock Opname (#opname) scans sealed QR with anti-duplicate, accumulates Gram/Kg weighing, and saves Draft SR', async () => {
  const submitted = [];
  const app = harness({
    'wms_app.wms_app.stock_opname.get_opname_setup': async () => ({
      companies: ['PT. JUARA ROTI INDONESIA'],
      default_company: 'PT. JUARA ROTI INDONESIA',
      warehouses: [{ name: 'Gudang Bahan Baku - JURI', warehouse_name: 'Gudang Bahan Baku', company: 'PT. JUARA ROTI INDONESIA' }],
      item_groups: ['Bahan Baku'],
      can_create: true,
      drafts: [],
    }),
    'wms_app.wms_app.stock_opname.get_warehouse_snapshot': async () => ({
      warehouse: 'Gudang Bahan Baku - JURI',
      company: 'PT. JUARA ROTI INDONESIA',
      items: [{ item_code: 'BB-TEPUNG', item_name: 'Tepung Terigu', stock_uom: 'Kg', has_batch_no: 1, batch_no: 'B-01', system_qty: 30 }],
    }),
    'wms_app.wms_app.stock_opname.resolve_opname_scan': async () => ({
      is_serialized_qr: true,
      qr_value: 'BB-TEPUNG-B01-M001',
      serial_no: 'BB-TEPUNG-B01-M001',
      label_type: 'Mother',
      item_code: 'BB-TEPUNG',
      item_name: 'Tepung Terigu',
      stock_uom: 'Kg',
      is_kg: true,
      uom: 'Sak',
      conversion_factor: 25,
      stock_qty: 25,
      has_batch_no: 1,
      batch_no: 'B-01',
      uoms: [{ uom: 'Kg', conversion_factor: 1 }, { uom: 'Gram', conversion_factor: 0.001 }],
      batches: [{ batch_no: 'B-01', qty: 30 }],
    }),
    'wms_app.wms_app.stock_opname.search_opname_items': async () => ([
      {
        item_code: 'BB-TEPUNG',
        item_name: 'Tepung Terigu',
        stock_uom: 'Kg',
        is_kg: true,
        has_batch_no: 1,
        uoms: [{ uom: 'Kg', conversion_factor: 1 }, { uom: 'Gram', conversion_factor: 0.001 }],
        batches: [{ batch_no: 'B-01', qty: 30 }],
      },
    ]),
    'wms_app.wms_app.stock_opname.create_stock_reconciliation': async (args) => {
      submitted.push(args);
      return { name: 'MAT-RECO-2026-00001', docstatus: 0, item_count: 1, diff_count: 1 };
    },
  });

  app.api.setRoute('opname', true);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(app.api.currentRoute(), 'opname');

  app.getEl('opname-warehouse').value = 'Gudang Bahan Baku - JURI';
  app.getEl('opname-company').value = 'PT. JUARA ROTI INDONESIA';
  await app.listeners.get('opname-start:click')();
  assert.equal(app.getEl('opname-work-card').classList.contains('hidden'), false);

  // Scan 1 sealed Mother QR (+25 Kg)
  app.getEl('opname-scan-input').value = 'BB-TEPUNG-B01-M001';
  await app.listeners.get('opname-scan-btn:click')();
  assert.match(app.getEl('opname-stats').textContent, /1 item\/batch · 1 scan utuh · 0 timbang/);

  // Re-scanning exact same serial must be blocked
  app.getEl('opname-scan-input').value = 'BB-TEPUNG-B01-M001';
  await app.listeners.get('opname-scan-btn:click')();
  assert.match(app.getEl('status').textContent, /sudah di-scan/);

  // Weigh 450 Gram of same item & batch (+0.45 Kg -> total 25.45 Kg)
  app.getEl('opname-item-search').value = 'Tepung';
  app.listeners.get('opname-item-search:input')();
  await new Promise(r => setTimeout(r, 280));
  const hitBtn = app.getEl('opname-item-results').children[0];
  assert.ok(hitBtn, 'search result rendered');
  hitBtn.click();
  assert.equal(app.getEl('opname-weigh-form').classList.contains('hidden'), false);
  app.getEl('opname-weigh-batch').value = 'B-01';
  app.getEl('opname-weigh-uom').value = 'Gram';
  app.getEl('opname-weigh-qty').value = '450';
  app.listeners.get('opname-weigh-qty:input')();
  assert.match(app.getEl('opname-weigh-preview').textContent, /0\.45 Kg/);
  app.listeners.get('opname-weigh-add:click')();
  assert.match(app.getEl('opname-stats').textContent, /1 item\/batch · 1 scan utuh · 1 timbang/);

  // Open Review modal and submit Draft Stock Reconciliation
  await app.listeners.get('opname-review-btn:click')();
  assert.equal(app.getEl('opname-review-modal').classList.contains('hidden'), false);
  assert.match(app.getEl('opname-review-summary').textContent, /1 item dihitung · 1 berselisih/);
  app.getEl('opname-remarks').value = 'SO Mingguan Bahan Baku';
  await app.listeners.get('confirm-opname-submit:click')();
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].note, 'SO Mingguan Bahan Baku');
  assert.equal(submitted[0].entries.length, 2);
  assert.equal(submitted[0].entries[0].stock_qty, 25);
  assert.equal(submitted[0].entries[1].stock_qty, 0.45);
  assert.match(app.getEl('status').textContent, /MAT-RECO-2026-00001/);
});

test('save() reuses idempotency request_key on retry and resets after success', async () => {
  const keys = [];
  let attempt = 0;
  const app = harness({
    lookup_item: async ({ code }) => ({ item_code: 'ITEM-001', item_name: 'Tepung', uom: 'Pcs', conversion_factor: 1, barcode: code }),
    validate_source_scan: async () => ({ ok: true }),
    submit_entry: async (args) => {
      keys.push(args.request_key);
      attempt++;
      if (attempt === 1) throw new Error('Koneksi terputus saat mengirim.');
      return { name: 'MAT-STE-0001', docstatus: 1 };
    },
  });
  app.getEl('source').value = 'Gudang Utama - TC';
  app.getEl('target').value = 'Gudang Produksi - TC';
  await app.api.resolveScan('8990001');
  await app.api.save();
  assert.equal(keys.length, 1);
  assert.ok(keys[0] && keys[0].length >= 8);
  await app.api.save();
  assert.equal(keys.length, 2);
  assert.equal(keys[1], keys[0], 'retry sends identical request_key');
  assert.match(app.getEl('status').textContent, /MAT-STE-0001/);
});

test('call() reports friendly HTTP error when proxy returns HTML instead of JSON', async () => {
  const app = harness();
  const realCallMatch = appScript.match(/async function call\([\s\S]*?\n\}/);
  assert.ok(realCallMatch);
  const ctx = {
    URLSearchParams,
    api: 'wms_app.wms_app.stock_entry_scan.',
    csrf: () => 'tok',
    fetch: async () => ({ ok: false, status: 502, text: async () => '<html><body>502 Bad Gateway</body></html>' }),
  };
  vm.runInNewContext(realCallMatch[0] + '; globalThis._call = call;', ctx);
  await assert.rejects(() => ctx._call('get_setup'), /Server bermasalah \(HTTP 502\)/);
});

test('Pick List filters by Dry/Frozen fulfillment group and renders group badge & Run summary', async () => {
  const listCalls = [];
  const sampleDocs = [
    {
      name: 'PL-DRY-1', company: 'Test Co', purpose: 'Delivery',
      modified: '2026-12-17 12:00:00', customer: 'C1', customer_name: 'Outlet Klaten',
      custom_picking_status: 'Not Picked',
      fulfillment_group: 'Dry', fulfillment_run: 'WFR-2026-00001',
      customers: [{ name: 'C1', customer_name: 'Outlet Klaten' }], sales_orders: ['SO-001'],
    },
    {
      name: 'PL-FRZ-1', company: 'Test Co', purpose: 'Delivery',
      modified: '2026-12-17 12:01:00', customer: 'C1', customer_name: 'Outlet Klaten',
      custom_picking_status: 'Partially Picked',
      fulfillment_group: 'Frozen', fulfillment_run: 'WFR-2026-00001',
      customers: [{ name: 'C1', customer_name: 'Outlet Klaten' }], sales_orders: ['SO-001'],
    },
  ];
  const app = harness({
    list_drafts: async (args) => {
      listCalls.push(args);
      return args.group ? sampleDocs.filter(d => d.fulfillment_group === args.group) : sampleDocs;
    },
    get_draft: async ({ name }) => ({
      ...sampleDocs.find(d => d.name === name),
      items: [{ name: 'r1', item_code: 'FG-1', item_name: 'Roti Beku', warehouse: 'Cold Storage - TC', uom: 'Pack', conversion_factor: 1, stock_qty: 2, qty: 2, picked_qty: 0 }],
      scans: [],
    }),
  });

  app.listeners.get('pick-filter-frozen:click')();
  await new Promise(r => setTimeout(r, 0));
  assert.equal(listCalls.at(-1).group, 'Frozen');
  assert.equal(app.getEl('pick-filter-frozen').classList.contains('active'), true);
  assert.equal(app.getEl('pick-filter-all').classList.contains('active'), false);
  const renderedCards = app.getEl('pick-document-list').children[0].children.filter(c => c.className === 'pick-document-card');
  assert.equal(renderedCards.length, 1);
  const badgeRow = renderedCards[0].children[0].children[1];
  assert.equal(badgeRow.children[0].textContent, 'Frozen');
  assert.equal(badgeRow.children[0].className, 'pick-group-badge frozen');
  assert.ok(renderedCards[0].children.some(c => c.textContent === 'Run: WFR-2026-00001'));

  app.getEl('pick-document').value = 'PL-FRZ-1';
  await app.listeners.get('pick-load:click')();
  assert.match(app.getEl('pick-summary').textContent, /^Frozen · Outlet Klaten · PL-FRZ-1 · Run: WFR-2026-00001/);
  assert.equal(app.getEl('pick-group-filter').classList.contains('hidden'), true);
});

test('Pick List warns operator to finish open Partial Parent before opening or taking a Sealed Parent', async () => {
  let savedCount = 0;
  const openPartial = {
    name: 'PQR-0001', qr_value: 'ITEM-1-B1-S001', batch_no: 'B1',
    remaining_child_qty: 4, child_qty: 10, child_uom: 'Pack', expiry_date: '2027-01-15',
  };
  const app = harness({
    lookup_item: async ({ code }) => ({
      item_code: 'ITEM-1', item_name: 'Tepung', stock_uom: 'Pack', uom: 'Box',
      conversion_factor: 10, scan_qty: 1, explicit_uom: true,
      label_type: 'Mother', mother_status: 'Sealed',
      child_uom: 'Pack', child_qty: 10, child_conversion_factor: 1, remaining_child_qty: 10,
      batch_no: 'B1', qr_value: code,
      open_partial_parents: [openPartial],
    }),
    validate_source_scan: async () => ({ ok: true }),
    save_progress: async ({ scans }) => {
      savedCount++;
      return {
        name: 'PL-PARTIAL-1', company: 'Test Co', purpose: 'Delivery', modified: '2026-12-17',
        items: [{ name: 'r1', item_code: 'ITEM-1', item_name: 'Tepung', warehouse: 'Gudang - TC', uom: 'Pack', conversion_factor: 1, stock_qty: 15, qty: 15, picked_qty: 10 }],
        scans,
      };
    },
  });

  // Case A: Oversized Sealed Parent (10 Pack > 3 Pack needed) shows amber warning inside #mother-unpack-modal
  app.api.setPickDraft({
    name: 'PL-PARTIAL-1', company: 'Test Co', purpose: 'Delivery', modified: '2026-12-17',
    items: [{ name: 'r1', item_code: 'ITEM-1', item_name: 'Tepung', warehouse: 'Gudang - TC', uom: 'Pack', conversion_factor: 1, stock_qty: 3, qty: 3, picked_qty: 0 }],
    scans: [],
  });
  await app.api.resolvePickScan('ITEM-1-B1-S002');
  assert.equal(app.getEl('mother-unpack-modal').classList.contains('hidden'), false);
  assert.equal(app.getEl('mother-unpack-partial-warning').classList.contains('hidden'), false);
  assert.match(app.getEl('mother-unpack-partial-warning').textContent, /ITEM-1-B1-S001.*sisa 4 Pack/);
  app.listeners.get('close-mother-unpack:click')();

  // Case B1: Full Sealed Parent fits (10 Pack <= 15 Pack needed) -> opens #pick-partial-modal; cancel aborts save
  app.api.setPickDraft({
    name: 'PL-PARTIAL-1', company: 'Test Co', purpose: 'Delivery', modified: '2026-12-17',
    items: [{ name: 'r1', item_code: 'ITEM-1', item_name: 'Tepung', warehouse: 'Gudang - TC', uom: 'Pack', conversion_factor: 1, stock_qty: 15, qty: 15, picked_qty: 0 }],
    scans: [],
  });
  const pendingCancel = app.api.resolvePickScan('ITEM-1-B1-S002');
  await new Promise(r => setTimeout(r, 0));
  assert.equal(app.getEl('pick-partial-modal').classList.contains('hidden'), false);
  assert.match(app.getEl('pick-partial-list').textContent, /ITEM-1-B1-S001.*sisa 4 Pack/);
  app.listeners.get('pick-partial-cancel:click')();
  const cancelMsg = await pendingCancel;
  assert.match(cancelMsg, /Dibatalkan.*ITEM-1-B1-S001/);
  assert.equal(savedCount, 0);

  // Case B2: Continue anyway saves the Sealed Parent
  const pendingContinue = app.api.resolvePickScan('ITEM-1-B1-S002');
  await new Promise(r => setTimeout(r, 0));
  app.listeners.get('pick-partial-continue:click')();
  const okMsg = await pendingContinue;
  assert.match(okMsg, /Parent · Tepung/);
  assert.equal(savedCount, 1);

  // Case B3: If the open Partial Parent is already scanned in this Pick List, no modal warning is shown
  app.api.setPickDraft({
    name: 'PL-PARTIAL-1', company: 'Test Co', purpose: 'Delivery', modified: '2026-12-17',
    items: [{ name: 'r1', item_code: 'ITEM-1', item_name: 'Tepung', warehouse: 'Gudang - TC', uom: 'Pack', conversion_factor: 1, stock_qty: 15, qty: 15, picked_qty: 4 }],
    scans: [{ row_name: 'r1', code: 'ITEM-1-B1-S001', qty: 4, source_rack_code: 'Gudang - TC', batch_no: 'B1', qr_value: 'ITEM-1-B1-S001' }],
  });
  const directMsg = await app.api.resolvePickScan('ITEM-1-B1-S003');
  assert.equal(app.getEl('pick-partial-modal').classList.contains('hidden'), true);
  assert.match(directMsg, /Parent · Tepung/);
  assert.equal(savedCount, 2);
});

test('Order Packing (#orderpack) enforces Dry/Frozen boxes, blocks duplicate QR, and submits Packing Slips', async () => {
  const submitted = [];
  const app = harness({
    list_orders: async () => [],
    get_order: async () => ({
      name: 'DN-PACK-1', company: 'Test Co', customer: 'C1', customer_name: 'Outlet Klaten',
      modified: '2026-12-17 17:00:00', fulfillment_run: 'WFR-2026-00001', run_status: 'DN_DRAFT',
      sales_orders: ['SO-001'], allow_cross_group_packing: false, next_case_no: 1,
      existing_slip_count: 0, can_submit: true,
      items: [
        { dn_detail: 'DNI-1', idx: 1, item_code: 'ITEM-DRY', item_name: 'Kopi', batch_no: 'B1', uom: 'Pack', stock_uom: 'Pack', conversion_factor: 1, qty: 2, packed_qty: 0, remaining_qty: 2, remaining_stock_qty: 2, category: 'Dry' },
        { dn_detail: 'DNI-2', idx: 2, item_code: 'ITEM-FRZ', item_name: 'Roti Beku', batch_no: 'B2', uom: 'Pack', stock_uom: 'Pack', conversion_factor: 1, qty: 1, packed_qty: 0, remaining_qty: 1, remaining_stock_qty: 1, category: 'Frozen' },
      ],
    }),
    lookup_item: async ({ code }) => {
      if (code.startsWith('QR-DRY')) return { item_code: 'ITEM-DRY', item_name: 'Kopi', uom: 'Pack', conversion_factor: 1, scan_qty: 1, batch_no: 'B1', qr_value: code, label_type: 'Unit' };
      return { item_code: 'ITEM-FRZ', item_name: 'Roti Beku', uom: 'Pack', conversion_factor: 1, scan_qty: 1, batch_no: 'B2', qr_value: code, label_type: 'Unit' };
    },
    submit_packing: async (args) => {
      submitted.push(args);
      return {
        delivery_note: args.delivery_note,
        packing_slips: [{ name: 'MAT-PAC-001', case_no: 1, category: 'Dry' }, { name: 'MAT-PAC-002', case_no: 2, category: 'Frozen' }],
        dry_packages: 1, frozen_packages: 1, total_packages: 2, fully_packed: true, run_status: 'READY',
      };
    },
  });

  await app.api.openOrderPack('DN-PACK-1');
  assert.equal(app.api.orderPackBoxes().length, 1);
  assert.equal(app.api.orderPackBoxes()[0].category, 'Dry');
  assert.equal(app.getEl('orderpack-submit').disabled, true);

  // Frozen item rejected inside Box #1 Dry
  await assert.rejects(() => app.api.resolveOrderPackScan('QR-FRZ-1'), /Item Frozen tidak boleh masuk ke Box Dry/);

  // Scan 2 Dry units into Box #1 Dry; duplicate QR rejected
  await app.api.resolveOrderPackScan('QR-DRY-1');
  await assert.rejects(() => app.api.resolveOrderPackScan('QR-DRY-1'), /QR ini sudah discan/);
  await app.api.resolveOrderPackScan('QR-DRY-2');
  assert.equal(app.getEl('orderpack-submit').disabled, true);

  // Create Box #2 Frozen and scan Frozen item -> order 100% packed -> submit enabled
  app.listeners.get('orderpack-add-frozen:click')();
  assert.equal(app.api.orderPackBoxes().length, 2);
  await app.api.resolveOrderPackScan('QR-FRZ-1');
  assert.equal(app.getEl('orderpack-submit').disabled, false);

  await app.api.submitOrderPack();
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].boxes.length, 2);
  assert.equal(submitted[0].boxes[0].category, 'Dry');
  assert.equal(submitted[0].boxes[0].items[0].qty, 2);
  assert.equal(submitted[0].boxes[1].category, 'Frozen');
  assert.equal(submitted[0].boxes[1].items[0].qty, 1);
  assert.ok(submitted[0].request_key && submitted[0].request_key.length >= 8);
  assert.match(app.getEl('status').textContent, /Packing DN-PACK-1 selesai.*MAT-PAC-001, MAT-PAC-002.*Run READY/);
});

test('Pick List enables Short Pick submission with required reason and displays timer & Packing List feedback', async () => {
  const submitted = [];
  const app = harness({
    list_drafts: async () => [],
    get_dashboard_counts: async () => ({ pending_transfers: 0, pending_picks: 0, pending_receipts: 0, pending_packings: 1 }),
    submit_draft: async (args) => {
      submitted.push(args);
      return {
        name: args.name, docstatus: 1,
        picking_duration_label: '1 menit 20 detik',
        dry_packing_list: 'WPL-2026-00001',
        run_status: 'PACKING',
      };
    },
  });

  app.api.setPickDraft({
    name: 'PL-SHORT-1', company: 'Test Co', purpose: 'Delivery', modified: '2026-12-20',
    fulfillment_group: 'Dry', fulfillment_run: 'WFR-2026-00001', picking_started_at: '2026-12-20 10:00:00',
    items: [{ name: 'r1', item_code: 'ITEM-1', item_name: 'Tepung', warehouse: 'Gudang - TC', uom: 'Pack', conversion_factor: 1, stock_qty: 5, qty: 5, picked_qty: 3 }],
    scans: [{ row_name: 'r1', code: 'QR-1', qty: 3, source_rack_code: 'Gudang - TC', batch_no: 'B1', qr_value: 'QR-1' }],
  });

  assert.equal(app.getEl('pick-save').disabled, false);
  assert.equal(app.getEl('pick-save').textContent, 'Submit Short Pick');
  assert.match(app.getEl('pick-progress-status').textContent, /Timer aktif/);

  app.api.openReview('pick');
  assert.equal(app.getEl('confirm-review').textContent, 'Submit Short Pick');

  // Empty reason blocks submit and keeps review modal open
  await app.listeners.get('confirm-review:click')();
  assert.equal(submitted.length, 0);
  assert.equal(app.getEl('review-modal').classList.contains('hidden'), false);

  // Fill reason and confirm -> submits short_pick_reason
  const reasonEl = app.context.document.getElementById('pick-short-reason');
  assert.ok(reasonEl, 'short pick reason textarea rendered');
  reasonEl.value = 'Stok kurang 2 pack';
  await app.listeners.get('confirm-review:click')();
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].short_pick_reason, 'Stok kurang 2 pack');
  assert.match(app.getEl('status').textContent, /Durasi: 1 menit 20 detik.*Packing: WPL-2026-00001.*Run PACKING/);
});

test('Order Packing in WPL mode (Dry-only) starts packing timer on first scan and submits Warehouse Packing List', async () => {
  const timerCalls = [];
  const submitted = [];
  const app = harness({
    list_orders: async () => [],
    get_dashboard_counts: async () => ({ pending_transfers: 0, pending_picks: 0, pending_receipts: 0, pending_packings: 0 }),
    get_order: async () => ({
      mode: 'wpl', name: 'WPL-2026-00001', company: 'Test Co', customer: 'C1', customer_name: 'Outlet Klaten',
      modified: '2026-12-20 11:00:00', fulfillment_run: 'WFR-2026-00001', fulfillment_group: 'Dry',
      pick_list: 'PL-DRY-1', run_status: 'PACKING', sales_orders: ['SO-001'],
      allow_cross_group_packing: false, next_case_no: 1, existing_slip_count: 0,
      packing_started_at: '', can_submit: true,
      items: [
        { dn_detail: 'PLI-1', pick_list_item: 'PLI-1', idx: 1, item_code: 'ITEM-DRY', item_name: 'Kopi', batch_no: 'B1', uom: 'Pack', stock_uom: 'Pack', conversion_factor: 1, qty: 2, packed_qty: 0, remaining_qty: 2, remaining_stock_qty: 2, category: 'Dry' },
      ],
    }),
    lookup_item: async ({ code }) => ({ item_code: 'ITEM-DRY', item_name: 'Kopi', uom: 'Pack', conversion_factor: 1, scan_qty: 1, batch_no: 'B1', qr_value: code, label_type: 'Unit' }),
    start_packing_timer: async (args) => {
      timerCalls.push(args);
      return { packing_started_at: '2026-12-20 11:01:00', packed_by: 'tester' };
    },
    submit_packing: async (args) => {
      submitted.push(args);
      return {
        mode: 'wpl', packing_list: args.packing_list,
        dry_packages: 1, frozen_packages: 0, total_packages: 1,
        fully_packed: true, packing_duration_label: '1 menit 5 detik', run_status: 'READY',
      };
    },
  });

  await app.api.openOrderPack('WPL-2026-00001');
  assert.equal(app.getEl('orderpack-add-frozen').classList.contains('hidden'), true);
  assert.equal(app.getEl('orderpack-add-dry').textContent, '+ Tambah Koli');

  await app.api.resolveOrderPackScan('QR-DRY-1');
  await app.api.resolveOrderPackScan('QR-DRY-2');
  assert.equal(timerCalls.length, 1, 'packing timer started once on first scan');
  assert.equal(timerCalls[0].packing_list, 'WPL-2026-00001');
  assert.equal(app.getEl('orderpack-submit').disabled, false);
  assert.match(app.getEl('orderpack-submit').textContent, /Submit Packing List \(1 Koli\)/);

  await app.api.submitOrderPack();
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].packing_list, 'WPL-2026-00001');
  assert.equal(submitted[0].boxes[0].package_type, 'Kardus');
  assert.equal(submitted[0].boxes[0].items[0].pick_list_item, 'PLI-1');
  assert.match(app.getEl('status').textContent, /Packing List WPL-2026-00001 selesai \(1 koli · 1 menit 5 detik\) · Run READY/);
});

test('Pick List Print Label modal issues and reprints Barcode Item labels via WMS printer settings', async () => {
  const issueCalls = [];
  const reprintCalls = [];
  const clickedLinks = [];
  const app = harness({
    get_draft: async () => ({
      name: 'PL-PRINT-1', company: 'Test Co', purpose: 'Delivery', modified: '2026-12-21',
      items: [{ name: 'PLI-1', item_code: 'ITEM-1', item_name: 'Roti Susu', warehouse: 'Gudang - TC', uom: 'Pack', conversion_factor: 1, stock_qty: 2, qty: 2, picked_qty: 0 }],
      scans: [],
    }),
    start_picking_timer: async () => ({ picking_started_at: '2026-12-21 09:00:00' }),
    get_pick_list_label_data: async ({ pick_list_name }) => ({
      pick_list: pick_list_name,
      can_create: true,
      layouts: { unit: { code_format: 'Barcode 1D (Code 128)', width_mm: 50, height_mm: 20, columns: 2, gap_mm: 0, dpi: 203, margin_mm: 0 }, mother: {} },
      issued_count: 1,
      issued_serial_names: ['PQR-EXIST-1'],
      rows: [
        { row_name: 'PLI-1', idx: 1, item_code: 'ITEM-1', item_name: 'Roti Susu', uom: 'Pack', qty: 2, default_label_count: 2, batch_no: 'B1', expiry_date: '2027-01-01', issued_count: 1 },
      ],
    }),
    issue_pick_list_unit_labels: async (args) => {
      issueCalls.push(args);
      return {
        source: 'Pick List', pick_list: args.pick_list_name, label_count: 2,
        layouts: { unit: { code_format: 'Barcode 1D (Code 128)', width_mm: 50, height_mm: 20, columns: 2, gap_mm: 0, dpi: 203, margin_mm: 0 }, mother: {} },
        labels: [
          { name: 'PQR-NEW-1', item_code: 'ITEM-1', item_name: 'Roti Susu', label_type: 'Unit', uom: 'Pack', qr_value: 'ITEM-1-B1-001' },
          { name: 'PQR-NEW-2', item_code: 'ITEM-1', item_name: 'Roti Susu', label_type: 'Unit', uom: 'Pack', qr_value: 'ITEM-1-B1-002' },
        ],
      };
    },
    reprint_labels: async (args) => {
      reprintCalls.push(args);
      return {
        source: 'Reprint', label_count: 1,
        layouts: { unit: { code_format: 'Barcode 1D (Code 128)', width_mm: 50, height_mm: 20, columns: 2, gap_mm: 0, dpi: 203, margin_mm: 0 }, mother: {} },
        labels: [{ name: 'PQR-EXIST-1', item_code: 'ITEM-1', item_name: 'Roti Susu', label_type: 'Unit', uom: 'Pack', qr_value: 'ITEM-1-B1-000' }],
      };
    },
  });

  app.storage.set('wms-printer-method-v1', 'rawbt');
  app.storage.set('wms-rawbt-lang-v1', 'tspl');
  app.context.window.product_qr_printer = {
    normalizeLayouts: (x) => x || { unit: {}, mother: {} },
    buildBrowserHtml: (_m, units) => `<html>${units.map(u => u.qr_value).join(',')}</html>`,
    buildZplJobsForGroup: (units) => units.map(u => `^XA^FD${u.qr_value}^FS^XZ`),
  };
  app.context.navigator.userAgent = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 Chrome/120.0 Mobile';
  app.context.btoa = (s) => Buffer.from(s, 'binary').toString('base64');
  app.context.TextEncoder = TextEncoder;
  app.context.document.body.appendChild = (node) => {
    if (node.tagName === 'A') node.click = () => clickedLinks.push(node.href);
  };

  app.getEl('pick-document').value = 'PL-PRINT-1';
  await app.listeners.get('pick-load:click')();
  assert.equal(app.getEl('pick-print-labels').classList.contains('hidden'), false);

  await app.listeners.get('pick-print-labels:click')();
  assert.equal(app.getEl('pick-print-modal').classList.contains('hidden'), false);
  assert.equal(app.getEl('pick-print-confirm').disabled, false);
  assert.equal(app.getEl('pick-print-confirm').textContent, 'Cetak Barcode Item (2)');
  assert.equal(app.getEl('pick-print-reprint').classList.contains('hidden'), false);
  assert.equal(app.getEl('pick-print-reprint').textContent, 'Cetak Ulang (1 label)');

  await app.listeners.get('pick-print-confirm:click')();
  assert.equal(issueCalls.length, 1);
  assert.deepEqual(JSON.parse(issueCalls[0].plans), [{ row_name: 'PLI-1', label_count: 2 }]);
  assert.equal(clickedLinks.length, 1);
  assert.match(clickedLinks[0], /^intent:base64,/);
  assert.equal(app.getEl('pick-print-modal').classList.contains('hidden'), true);

  await app.listeners.get('pick-print-labels:click')();
  await app.listeners.get('pick-print-reprint:click')();
  assert.equal(reprintCalls.length, 1);
  assert.deepEqual(JSON.parse(reprintCalls[0].serial_names), ['PQR-EXIST-1']);
  assert.equal(clickedLinks.length, 2);
});

test('Error message opens blocking alert popup while success uses floating toast', async () => {
  const app = harness({
    get_order: async () => ({
      mode: 'dn', name: 'DN-ALERT-1', company: 'Test Co', customer: 'Cust', customer_name: 'Cust',
      modified: '2026-12-24', next_case_no: 1, allow_cross_group_packing: false, can_submit: true,
      items: [{ dn_detail: 'row-1', idx: 1, item_code: 'BB260023', item_name: 'Ragi Basah', batch_no: '', uom: 'Kg', stock_uom: 'g', conversion_factor: 1000, qty: 2, packed_qty: 0, remaining_qty: 2, remaining_stock_qty: 2000, category: 'Dry' }],
    }),
    lookup_item: async ({ code }) => {
      if (code === 'BB260023') return { item_code: 'BB260023', item_name: 'Ragi Basah', uom: 'Kg', stock_uom: 'g', conversion_factor: 1000, scan_qty: 1, explicit_uom: false, label_type: 'Barcode', batch_no: '' };
      throw new Error('Barcode tidak ditemukan.');
    },
  });
  app.getEl('alert-modal').classList.add('hidden');
  await app.api.openOrderPack('DN-ALERT-1');

  app.getEl('orderpack-manual-input').value = 'BB260023';
  await app.listeners.get('orderpack-manual-add:click')();
  assert.equal(app.getEl('status').classList.contains('hidden'), false);
  assert.equal(app.getEl('status').classList.contains('success'), true);
  assert.match(app.getEl('status').textContent, /Ragi Basah \+1 Kg/);
  assert.equal(app.getEl('alert-modal').classList.contains('hidden'), true);
  app.listeners.get('status:click')();
  assert.equal(app.getEl('status').classList.contains('hidden'), true);

  app.getEl('orderpack-manual-input').value = 'BAD-CODE';
  await app.listeners.get('orderpack-manual-add:click')();
  assert.equal(app.getEl('alert-modal').classList.contains('hidden'), false);
  assert.equal(app.getEl('alert-message').textContent, 'Barcode tidak ditemukan.');
  assert.equal(app.getEl('status').classList.contains('error'), true);
  assert.equal(app.getEl('status').classList.contains('hidden'), true);

  app.listeners.get('alert-ok:click')();
  assert.equal(app.getEl('alert-modal').classList.contains('hidden'), true);
});

test('Order Packing sorts pending items first, shows remaining in camera prompt, and confirms via review modal', async () => {
  const submitted = [];
  const app = harness({
    get_order: async () => ({
      mode: 'dn', name: 'DN-UX-1', company: 'Test Co', customer: 'RS Test', customer_name: 'RS Test',
      modified: '2026-12-24', next_case_no: 1, allow_cross_group_packing: false, can_submit: true,
      items: [
        { dn_detail: 'row-1', idx: 1, item_code: 'BB260023', item_name: 'Ragi Basah', batch_no: '', uom: 'Kg', stock_uom: 'g', conversion_factor: 1000, qty: 1, packed_qty: 0, remaining_qty: 1, remaining_stock_qty: 1000, category: 'Dry' },
        { dn_detail: 'row-2', idx: 2, item_code: 'BB260025', item_name: 'Susu Dough', batch_no: '', uom: 'zak', stock_uom: 'g', conversion_factor: 25000, qty: 1, packed_qty: 0, remaining_qty: 1, remaining_stock_qty: 25000, category: 'Dry' },
      ],
    }),
    lookup_item: async ({ code }) => {
      if (code === 'BB260023') return { item_code: 'BB260023', item_name: 'Ragi Basah', uom: 'Kg', stock_uom: 'g', conversion_factor: 1000, scan_qty: 1, explicit_uom: false, label_type: 'Barcode', batch_no: '' };
      if (code === 'BB260025') return { item_code: 'BB260025', item_name: 'Susu Dough', uom: 'zak', stock_uom: 'g', conversion_factor: 25000, scan_qty: 1, explicit_uom: false, label_type: 'Barcode', batch_no: '' };
      throw new Error('Barcode atau QR tidak terdaftar di sistem.');
    },
    submit_packing: async (args) => {
      submitted.push(args);
      return { mode: 'dn', delivery_note: args.delivery_note, packing_slips: [{ name: 'MAT-PAC-9', case_no: 1 }], total_packages: 1, fully_packed: true };
    },
    list_orders: async () => [],
    get_dashboard_counts: async () => ({ pending_transfers: 0, pending_picks: 0, pending_receipts: 0, pending_packings: 0 }),
  });

  app.context.location.hash = '#orderpack';
  app.listeners.get('choose-orderpack:click')();
  await app.api.openOrderPack('DN-UX-1');

  // Scan first item (Ragi Basah complete) -> incomplete item (Susu Dough) must move to top
  await app.api.resolveOrderPackScan('BB260023');
  const rowsAfterFirst = app.getEl('orderpack-guide-list').children;
  assert.equal(rowsAfterFirst.length, 2);
  assert.equal(rowsAfterFirst[0].classList.contains('done'), false);
  assert.equal(rowsAfterFirst[1].classList.contains('done'), true);
  assert.match(app.getEl('camera-expected').textContent, /Box #1 \(Dry\).*Sisa: Susu Dough \(1 zak\)/);
  assert.equal(app.getEl('camera-expected').classList.contains('done'), false);

  // Scan second item -> all complete -> camera expected marks done, submit opens review modal first
  await app.api.resolveOrderPackScan('BB260025');
  assert.match(app.getEl('camera-expected').textContent, /Semua barang lengkap/);
  assert.equal(app.getEl('camera-expected').classList.contains('done'), true);

  app.listeners.get('orderpack-submit:click')();
  assert.equal(submitted.length, 0, 'clicking submit opens confirmation modal before sending');
  assert.equal(app.getEl('review-modal').classList.contains('hidden'), false);
  assert.equal(app.getEl('review-modal').dataset.kind, 'orderpack');
  assert.equal(app.getEl('confirm-review').textContent, 'Ya, buat Packing Slip');

  await app.listeners.get('confirm-review:click')();
  assert.equal(submitted.length, 1);
  assert.equal(app.getEl('review-modal').classList.contains('hidden'), true);
});

test('Pick List allows multiple batches on one row, lists both batches, and notes auto-split on review', async () => {
  const savedPayloads = [];
  const app = harness({
    lookup_item: async ({ code }) => ({
      item_code: 'BB-RAGI', item_name: 'Ragi Basah', uom: 'Kg', stock_uom: 'g',
      conversion_factor: 1000, scan_qty: 1, explicit_uom: false, label_type: 'Unit',
      has_batch_no: 1, batch_no: code === 'QR-A' ? 'BATCH-A' : 'BATCH-B', qr_value: code,
    }),
    validate_source_scan: async () => ({ ok: true }),
    save_progress: async (args) => {
      savedPayloads.push(args);
      return {
        name: 'PL-MB-1', company: 'Test Co', purpose: 'Delivery', modified: '2026-12-24',
        items: [{ name: 'ROW-1', item_code: 'BB-RAGI', item_name: 'Ragi Basah', warehouse: 'Gudang Utama - TC', qty: 2, stock_qty: 2000, uom: 'Kg', conversion_factor: 1000 }],
        scans: args.scans.map(s => ({ ...s, batch_no: s.code === 'QR-A' ? 'BATCH-A' : 'BATCH-B', qr_value: s.code })),
      };
    },
  });

  app.api.setPickDraft({
    name: 'PL-MB-1', company: 'Test Co', purpose: 'Delivery', modified: '2026-12-24',
    items: [{ name: 'ROW-1', item_code: 'BB-RAGI', item_name: 'Ragi Basah', warehouse: 'Gudang Utama - TC', qty: 2, stock_qty: 2000, uom: 'Kg', conversion_factor: 1000 }],
    scans: [],
  });

  await app.api.resolvePickScan('QR-A');
  await app.api.resolvePickScan('QR-B');
  assert.equal(app.api.getPickScans().length, 2);
  const rowText = app.getEl('pick-guide-list').children[0].children.map(c => c.textContent).join(' ');
  assert.match(rowText, /Batch: BATCH-A, BATCH-B/);

  app.api.openReview('pick');
  const reviewText = app.getEl('review-content').children.map(c => c.textContent).join('\n');
  assert.match(reviewText, /BATCH-A, BATCH-B \(pecah otomatis\)/);
});

test('Order Packing shows active packer badge, restores server draft first, and syncs progress via save_progress', async () => {
  const synced = [];
  const app = harness({
    list_orders: async () => ([{
      mode: 'dn', name: 'DN-SYNC-1', company: 'Test Co', customer: 'RS Test', customer_name: 'RS Test',
      posting_date: '2026-12-24', modified: '2026-12-24 10:00:00', unpacked_rows: 1,
      active_packer: 'Budi Packer', active_packer_user: 'budi@ropi.co.id', draft_scan_count: 1,
      has_dry: true, has_frozen: false,
    }]),
    get_order: async () => ({
      mode: 'dn', name: 'DN-SYNC-1', company: 'Test Co', customer: 'RS Test', customer_name: 'RS Test',
      modified: '2026-12-24 10:00:00', next_case_no: 1, allow_cross_group_packing: false, can_submit: true,
      saved_draft: {
        modified: '2026-12-24 10:00:00', updated_by: 'budi@ropi.co.id', updated_by_name: 'Budi Packer',
        boxes: [{
          id: 1, caseNo: 1, category: 'Dry',
          scans: [{ dn_detail: 'row-1', item_code: 'BB260023', item_name: 'Ragi Basah', batch_no: '', qty: 1, uom: 'Kg', qr_value: 'QR-1' }],
        }],
      },
      items: [{ dn_detail: 'row-1', idx: 1, item_code: 'BB260023', item_name: 'Ragi Basah', batch_no: '', uom: 'Kg', stock_uom: 'g', conversion_factor: 1000, qty: 2, packed_qty: 0, remaining_qty: 2, remaining_stock_qty: 2000, category: 'Dry' }],
    }),
    lookup_item: async () => ({
      item_code: 'BB260023', item_name: 'Ragi Basah', uom: 'Kg', stock_uom: 'g',
      conversion_factor: 1000, scan_qty: 1, explicit_uom: false, label_type: 'Unit', qr_value: 'QR-2',
    }),
    save_progress: async (args) => {
      synced.push(args);
      return { saved: true, scan_count: args.boxes.reduce((s, b) => s + b.scans.length, 0) };
    },
  });

  await app.api.loadOrderPackList();
  const card = app.getEl('orderpack-doc-list').children[0];
  const flatten = (n) => [n.textContent || '', ...(n.children || []).flatMap(flatten)].join(' ');
  const cardText = flatten(card);
  assert.match(cardText, /Dipacking: Budi Packer/);
  assert.match(cardText, /1 scan tersimpan di server/);
  assert.match(cardText, /Lanjutkan Packing/);

  await app.api.openOrderPack('DN-SYNC-1');
  assert.equal(app.api.orderPackBoxes()[0].scans.length, 1, 'restored scan from server draft');
  assert.match(app.getEl('status').textContent, /Melanjutkan progres packing dari Budi Packer \(1 scan\)/);
  assert.equal(synced.length, 0, 'opening a draft does not re-post save_progress');

  await app.api.resolveOrderPackScan('QR-2');
  assert.equal(synced.length, 1);
  assert.equal(synced[0].delivery_note, 'DN-SYNC-1');
  assert.equal(synced[0].boxes[0].scans.length, 2);

  app.api.resetOrderPackBoxes();
  assert.equal(synced.length, 2);
  assert.equal(synced[1].boxes[0].scans.length, 0);
});

test('Service Worker caches html5-qrcode and pr_label_printer assets while keeping API/HTML network-only, and index defers scripts', () => {
  const swSource = fs.readFileSync(path.resolve(__dirname, '../../www/wms/sw.min.js'), 'utf8');
  const htmlSource = fs.readFileSync(path.resolve(__dirname, '../../www/wms/index.html'), 'utf8');
  const listeners = {};
  const ctx = {
    self: {
      location: { origin: 'https://wms.ropi.co.id' },
      addEventListener: (ev, fn) => { listeners[ev] = fn; },
      skipWaiting() {},
      clients: { claim: () => Promise.resolve() },
    },
    URL,
    Set,
    Promise,
    caches: { open: () => Promise.resolve({ match: () => Promise.resolve(null), keys: () => Promise.resolve([]), put: () => Promise.resolve() }), keys: () => Promise.resolve([]) },
    fetch: () => Promise.resolve({ ok: true, type: 'basic', clone: () => ({}) }),
  };
  vm.runInNewContext(swSource, ctx);

  const handled = (url) => {
    let called = false;
    listeners.fetch({
      request: { method: 'GET', url },
      respondWith: () => { called = true; },
      waitUntil: () => {},
    });
    return called;
  };
  assert.equal(handled('https://wms.ropi.co.id/assets/wms_app/wms/app.js?v=1'), true);
  assert.equal(handled('https://wms.ropi.co.id/assets/frappe/node_modules/html5-qrcode/html5-qrcode.min.js'), true);
  assert.equal(handled('https://wms.ropi.co.id/assets/product_qr/js/pr_label_printer.js?v=2'), true);
  assert.equal(handled('https://wms.ropi.co.id/api/method/wms_app.wms_app.order_packing.list_orders'), false);
  assert.equal(handled('https://wms.ropi.co.id/wms/'), false);

  assert.match(htmlSource, /html5-qrcode\.min\.js"\s+defer><\/script>/);
  assert.match(htmlSource, /wms\/app\.js\?v=\{\{\s*wms_js_version\s*\}\}"\s+defer><\/script>/);
});








