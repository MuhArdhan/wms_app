const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.resolve(__dirname, '../www/wms/index.html'), 'utf8');
const css = fs.readFileSync(path.resolve(__dirname, '../public/wms/app.css'), 'utf8');
const script = fs.readFileSync(path.resolve(__dirname, '../public/wms/app.js'), 'utf8');
const PackingLabel = require('../public/packing.js');

function harness(options={}) {
  const elements = new Map(),listeners=new Map(),main={inert:false},calls=[];let created=0;
  const element = id => {
    if (!elements.has(id)) {
      const classes=new Set(),attributes={};
      const node={id,textContent:'',value:'',dataset:{},style:{},attributes,children:[],
        classList:{add:name=>classes.add(name),remove:name=>classes.delete(name),toggle:(name,force)=>force?classes.add(name):classes.delete(name),contains:name=>classes.has(name)},
        addEventListener:(event,fn)=>listeners.set(id+':'+event,fn),replaceChildren(){this.children=[];},append(...children){this.children.push(...children);},reportValidity(){return true;},focus(){},setAttribute:(key,value)=>{attributes[key]=value;}};
      elements.set(id,node);
    }
    return elements.get(id);
  };
  const context = {
    document:{getElementById:id=>[...elements.values()].reverse().find(node=>node.id===id)||element(id),createElement:()=>element('created-'+created++),querySelector:selector=>selector==='main'?main:({content:''}),addEventListener(){},documentElement:{dataset:{}}},
    window:{addEventListener(){},mockCall:async (method,args)=>{calls.push({method,args});if(method==='get_layout')return {layout:{...PackingLabel.defaults,qr_scale:8},can_write:!!options.layoutWritable};if(method==='save_layout')return {layout:args.layout,can_write:true};if(method==='get_label_settings')return {available:true,can_read:true,can_write:!!options.layoutWritable,layouts:{unit:{width_mm:50,height_mm:20,columns:2,gap_mm:0,dpi:203,margin_mm:0,code_format:'Barcode 1D (Code 128)',qr_size_mm:16,qr_x_mm:0,qr_y_mm:0,text_x_mm:0,text_y_mm:0,product_font_pt:9.22,detail_font_pt:7.45,footer:''},mother:{width_mm:60,height_mm:40,columns:1,gap_mm:0,dpi:203,margin_mm:2,qr_size_mm:22,qr_x_mm:0,qr_y_mm:0,text_x_mm:0,text_y_mm:0,product_font_pt:10.5,detail_font_pt:8,footer:''}},defaults:{unit:{},mother:{}}};if(method==='list_boxes')return options.listBoxes?options.listBoxes():[];if(method==='read_box')return options.box;if(method==='get_history')return {rows:[],next_start:0,can_view_all:false,has_more:false};throw Error('Unexpected '+method);}},localStorage:{getItem:key=>key==='scanner-packing-pending'&&options.savedPending?JSON.stringify({children:options.savedPending}):null,setItem(){},removeItem(){}},
    PackingLabel,location:{hash:'#packing'},history:{replaceState(){}},navigator:{},URLSearchParams,console,setTimeout,clearTimeout,
  };
  const instrumented = script.replace(/init\(\);\s*\}\)\(\);\s*$/, `
    initPackingQzSettings=()=>{};
    call=async (method,args)=>window.mockCall(method,args);message=()=>{};
    window.packingUI={render:renderPacking,setPending:children=>{packingBox=null;packingPending=children;},setBox:box=>{packingBox=box;},confirm:confirmPackingPrint,close:closePackingPrint,history:loadHistory,historyPanel:setHistoryPanel,boxEntry:renderBoxHistoryEntry,loadLayout:loadPackingLayout,saveLayout:savePackingLayout};
  })();`);
  for(const id of ['camera-modal','source-modal','review-modal','history-panel','settings-panel','settings-menu'])element(id).classList.add('hidden');
  vm.runInNewContext(instrumented, context);
  return {ui:context.window.packingUI,elements,listeners,main,calls};
}

test('WMS stylesheet is served as cached static asset with packing rules intact', () => {
  assert.ok(html.includes('/assets/wms_app/wms/app.css?v='));
  assert.ok(html.includes('/assets/wms_app/wms/app.js?v='));
  assert.ok(css.includes('#packing .packing-heading'));
  assert.ok(!css.includes('{#'));
  assert.ok(!html.includes('scanner-ui.css'));
});

test('single workspace preserves every packing action without a preview', () => {
  const packing = html.slice(html.indexOf('<section id="packing"'),html.indexOf('<section id="pick"'));
  assert.equal((packing.match(/class="card packing-workspace"/g)||[]).length,1);
  for (const id of ['packing-camera-button','packing-input','packing-scan','packing-seal','packing-print','packing-create']) {
    assert.equal((packing.match(new RegExp(`id="${id}"`,'g'))||[]).length,1,id);
  }
  assert.ok(!packing.includes('packing-preview'));
  assert.ok(!packing.includes('Petunjuk packing'));
  assert.ok(!html.includes('packing-reload'));
  assert.match(packing,/id="packing-summary"[^>]*aria-live="polite"/);
});

test('overview updates for empty, scanned, and sealed boxes', () => {
  const app=harness();app.ui.render();
  assert.equal(app.elements.get('packing-total').textContent,'0');
  assert.equal(app.elements.get('packing-state').textContent,'Siap scan');
  app.ui.setPending([{product_qr_serial:'PQR-1',item_name:'Tes Air Galon Produksi',item_code:'AIR',batch_no:null,label_uom:'Galon'}]);app.ui.render();
  assert.equal(app.elements.get('packing-total').textContent,'1');
  assert.equal(app.elements.get('packing-uom').textContent,'Galon');
  assert.equal(app.elements.get('packing-product-name').textContent,'Tes Air Galon Produksi');
  assert.equal(app.elements.get('packing-state').dataset.state,'active');
  app.ui.setBox({name:'BOX-1210261',box_id:'BOX-1210261',item_name:'Tes Air Galon Produksi',item_code:'AIR',total_qty:12,status:'Sealed',children:[],label_uom:'Galon'});app.ui.render();
  assert.equal(app.elements.get('packing-total').textContent,'12');
  assert.equal(app.elements.get('packing-uom').textContent,'Galon');
  assert.equal(app.elements.get('packing-state').textContent,'Selesai');
  assert.equal(app.elements.get('packing-state').dataset.state,'sealed');
  assert.equal(app.elements.get('packing-product-meta').textContent,'BOX-1210261 · AIR');
});
test('new packing action is in the header and back retains a border',()=>{
  const heading=html.slice(html.indexOf('<div class="packing-heading">'),html.indexOf('<div class="card packing-workspace">'));
  assert.match(heading,/id="packing-create"/);
  assert.match(heading,/id="packing-back"/);
  assert.ok(heading.indexOf('id="packing-create"')<heading.indexOf('id="packing-back"'));
  assert.match(heading,/id="packing-back"[^>]*class="[^"]*back-btn/);
  assert.match(css,/\.back-btn\{[^}]*border-color:var\(--border\)/);
});
test('gear dropdown opens scanner modal and dedicated printer & layout page without dark mode toggle',()=>{
  const packing=html.slice(html.indexOf('<section id="packing"'),html.indexOf('<section id="pick"'));
  const printerPage=html.slice(html.indexOf('<section id="printer"'),html.indexOf('</main>'));
  const menu=html.slice(html.indexOf('<div id="settings-menu"'),html.indexOf('<div id="status"'));
  assert.ok(!packing.includes('packing-qz-mode'));assert.ok(!html.includes('id="packing-list"'));
  for(const id of ['printer-method','packing-qz-mode','packing-qz-connect','packing-qz-printer','label-layout-card','label-tab-unit','label-tab-mother','label-layout-save'])assert.ok(printerPage.includes(`id="${id}"`),id);
  for(const id of ['settings-scanner-open','settings-printer-open'])assert.ok(menu.includes(`id="${id}"`));
  assert.ok(!menu.includes('theme-toggle'));assert.ok(!printerPage.includes('theme-toggle'));
  const header=html.slice(html.indexOf('<header class="app-header"'),html.indexOf('</header>'));
  assert.ok(header.indexOf('id="open-settings"')>header.indexOf('id="open-history"'));
  assert.ok(html.includes('<option>Packing Box</option>'));
});
test('app enforces light theme permanently with dark mode removed',()=>{
 const app=harness();
 assert.equal(app.listeners.has('theme-toggle:click'),false);
 assert.ok(html.includes("document.documentElement.dataset.theme = 'light'"));
 assert.ok(!html.includes('id="theme-toggle"'));
});
test('navbar history can open and close with accessible toggle state',async()=>{
  const app=harness(),click=app.listeners.get('open-history:click');
  await click();
  assert.equal(app.elements.get('open-history').attributes['aria-expanded'],'true');
  assert.equal(app.elements.get('history-panel').classList.contains('hidden'),false);
  await click();
  assert.equal(app.elements.get('open-history').attributes['aria-expanded'],'false');
  assert.equal(app.elements.get('history-panel').classList.contains('hidden'),true);
});
test('closing history during loading prevents a late response from reopening it',async()=>{
  let resolve;
  const app=harness({listBoxes:()=>new Promise(done=>{resolve=done;})});
  app.elements.get('history-activity').value='Packing Box';app.ui.historyPanel(true);
  const opening=app.ui.history();
  app.ui.historyPanel(false);resolve([]);await opening;
  assert.equal(app.elements.get('history-panel').classList.contains('hidden'),true);
  assert.equal(app.elements.get('open-history').attributes['aria-expanded'],'false');
  assert.equal(app.elements.get('history-list').children.length,0);
});
test('box history uses its API and supports search and pagination',async()=>{
 const app=harness({listBoxes:()=>Array.from({length:20},(_,i)=>({name:'BOX-'+i,status:'Sealed',item_code:'AIR',total_qty:1}))});
 app.elements.get('history-activity').value='Packing Box';app.elements.get('history-search').value='AIR';
 await app.ui.history();await app.ui.history(true);
 assert.equal(app.calls[0].method,'list_boxes');assert.equal(app.calls[0].args.search,'AIR');
 assert.equal(app.calls[1].args.start,20);assert.equal(app.elements.get('history-list').children.length,40);
});
test('gear toggles dropdown and printer action opens dedicated printer page',()=>{
 const app=harness();app.ui.historyPanel(true);
 app.listeners.get('open-settings:click')();
 assert.equal(app.elements.get('settings-menu').classList.contains('hidden'),false);
 assert.equal(app.elements.get('history-panel').classList.contains('hidden'),true);
 app.listeners.get('open-settings:click')();
 assert.equal(app.elements.get('settings-menu').classList.contains('hidden'),true);
 app.listeners.get('open-settings:click')();app.listeners.get('settings-printer-open:click')();
 assert.equal(app.elements.get('settings-menu').classList.contains('hidden'),true);
 assert.equal(app.elements.get('printer').classList.contains('hidden'),false);
 assert.equal(app.elements.get('home').classList.contains('hidden'),true);
});
test('opening a history box loads it without printing and protects locally saved scans',async()=>{
 const box={name:'BOX-1210261',box_id:'BOX-1210261',item_code:'AIR',item_name:'Air',total_qty:12,label_uom:'Galon',status:'Sealed',children:[]};
 const app=harness({box}),card=app.ui.boxEntry(box),button=card.children[2];
 await app.listeners.get(button.id+':click')();
 assert.deepEqual(app.calls.map(call=>call.method),['read_box']);
 assert.equal(app.elements.get('packing-total').textContent,'12');
 const protectedApp=harness({box,savedPending:[{qr_payload:'QR-1'}]});
 const protectedButton=protectedApp.ui.boxEntry(box).children[2];
 await protectedApp.listeners.get(protectedButton.id+':click')();
 assert.equal(protectedApp.calls.length,0);
});
test('layout form respects server permissions and resets only after explicit save',async()=>{
 for(const writable of [false,true]){
  const app=harness({layoutWritable:writable});app.listeners.get('settings-printer-open:click')();await app.ui.loadLayout();
  assert.equal(app.elements.get('packing-layout-save').disabled,!writable);
  assert.equal(app.elements.get('packing-layout-fields').children.length,14);
  if(!writable){await app.ui.saveLayout();assert.ok(!app.calls.some(call=>call.method==='save_layout'));continue;}
  app.listeners.get('packing-layout-reset:click')();
  assert.ok(!app.calls.some(call=>call.method==='save_layout'));
  for(const wrapper of app.elements.get('packing-layout-fields').children)wrapper.children[1].value=String(wrapper.children[1].value);
  await app.ui.saveLayout();
  assert.equal(app.calls.at(-1).method,'save_layout');assert.equal(app.calls.at(-1).args.layout.qr_scale,9);
 }
});
test('custom popup shows pending item, unit and printer and supports cancel',async()=>{
 const app=harness();
 app.ui.setPending([{item_name:'Air Galon',item_code:'AIR',label_uom:'Galon'}]);
 app.elements.get('packing-qz-printer').value='BP-TR110';
 const result=app.ui.confirm();
 assert.equal(app.main.inert,true);
 assert.equal(app.elements.get('packing-confirm-item').textContent,'Air Galon');
 assert.equal(app.elements.get('packing-confirm-qty').textContent,'1 Galon');
 assert.equal(app.elements.get('packing-confirm-printer').textContent,'BP-TR110');
 assert.equal(app.elements.get('packing-confirm-box').textContent,'Dibuat setelah konfirmasi');
 app.ui.close();assert.equal(await result,false);assert.equal(app.main.inert,false);
});
test('reprint popup keeps duplicate-label warning and requires explicit confirmation',async()=>{
 const app=harness();app.ui.setBox({box_id:'BOX-1210261',item_name:'Air',total_qty:12,label_uom:'Galon',status:'Sealed'});
 const result=app.ui.confirm(true);
 assert.equal(app.elements.get('packing-confirm-box').textContent,'BOX-1210261');
 assert.match(app.elements.get('packing-print-warning').textContent,/label tambahan/);
 assert.equal(await app.ui.confirm(true),false);
 app.ui.close(true);assert.equal(await result,true);
});
test('PWA manifest uses white theme and service worker caches only /assets/wms_app/ GET assets',async()=>{
 const manifest=JSON.parse(fs.readFileSync(path.resolve(__dirname,'../public/wms/manifest.json'),'utf8'));
 assert.equal(manifest.theme_color,'#ffffff');
 assert.equal(manifest.background_color,'#ffffff');
 const swCode=fs.readFileSync(path.resolve(__dirname,'../www/wms/sw.min.js'),'utf8');
 const listeners={};
 const store=new Map();
 const fakeCache={
  match:async req=>store.get(req.url),
  put:async(req,res)=>{store.set(req.url,res);},
  keys:async()=>[...store.keys()].map(url=>({url})),
  delete:async key=>store.delete(typeof key==='string'?key:key.url),
 };
 let fetchCount=0;
 const ctx={
  self:{location:{origin:'https://wms.test'},addEventListener:(e,fn)=>{listeners[e]=fn;},skipWaiting(){},clients:{claim:async()=>{}}},
  caches:{open:async()=>fakeCache,keys:async()=>['wms-static-v0','wms-static-v1'],delete:async()=>{}},
  fetch:async req=>{fetchCount++;return {ok:true,type:'basic',body:'ok:'+req.url,clone(){return this;}};},
  URL,Promise,
 };
 vm.runInNewContext(swCode,ctx);
 // API & HTML shell are not intercepted (network-only)
 let responded=false;
 listeners.fetch({request:{method:'GET',url:'https://wms.test/api/method/test'},respondWith(){responded=true;},waitUntil(){}});
 listeners.fetch({request:{method:'GET',url:'https://wms.test/wms/'},respondWith(){responded=true;},waitUntil(){}});
 assert.equal(responded,false);
 // Versioned static asset is cached and served cache-first on repeat fetch
 let pending;
 listeners.fetch({request:{method:'GET',url:'https://wms.test/assets/wms_app/wms/app.js?v=abc123'},respondWith(p){pending=p;},waitUntil(){}});
 await pending;
 assert.equal(fetchCount,1);
 listeners.fetch({request:{method:'GET',url:'https://wms.test/assets/wms_app/wms/app.js?v=abc123'},respondWith(p){pending=p;},waitUntil(){}});
 await pending;
 assert.equal(fetchCount,1);
});
