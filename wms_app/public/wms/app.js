(() => {
'use strict';
const $ = id => document.getElementById(id);
const api = 'wms_app.wms_app.stock_entry_scan.';
const pickApi = 'wms_app.wms_app.pick_list_scan.';
const packingApi = 'wms_app.wms_app.box_packing.';
const inquiryApi = 'wms_app.wms_app.inquiry.';
const opnameApi = 'wms_app.wms_app.stock_opname.';
const orderPackApi = 'wms_app.wms_app.order_packing.';
let packingBox=null, packingBusy=false, packingSubmitting=false, inquiryBusy=false;
let opnameSetup=null, opnameActive=false, opnameBusy=false, opnameReviewOpen=false, opnameWarehouse='', opnameCompany='', opnameItemGroup='', opnameBlind=true, opnameSnapshot=[], opnameEntries=[], opnameEntrySeq=0, opnameWeighItem=null, opnameSearchTimer=null, opnameSearchSeq=0;
const opnameQrValues=new Set();
 let packingPrintConfirming=false,packingPrintResolve=null,packingPrintReturnFocus=null,packingMainWasInert=false;
 let printerSettingsOpen=false,printerSettingsMainWasInert=false;
 let scannerSettingsOpen=false,scannerSettingsMainWasInert=false;
 let motherUnpackOpen=false,motherUnpackBusy=false,motherUnpackCtx=null,motherUnpackMainWasInert=false,productQrPrinterLoading=null,unitPrintFrame=null;
 let pickPartialOpen=false,pickPartialResolve=null,pickPartialMainWasInert=false;
let pickPrintOpen=false,pickPrintBusy=false,pickPrintData=null,pickPrintItems=[],pickPrintMainWasInert=false;
 let packingPending=[], packingRequestKey=null, stockRequestKey=null, opnameRequestKey=null, orderPackRequestKey=null;
function makeRequestKey() {
 if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
 return 'req_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 12);
}
 let packingQzClient=null, packingQzLoading=null, packingQzSettingsLoaded=false, packingPrintBoxName=null;
let setup, rows = new Map(), rowId = 0, scannedWarehouse = '', sourceGuide = null, sourceSearchTimer = null, sourceListRequest = 0, busy = false, camera = null, cameraActive = false, lastCode = '', lastSeen = 0, scanTask = null, sourceRack = '';
let mode='stock', pickDraft=null, pickScans=[], pickWarehouse='', pickListRequest=0, pickSearchTimer=null, pickBusy=false;
let pickCheckDoc=null, pickCheckScans=[], pickCheckQrValues=new Set(), pickCheckBusy=false, pickCheckListRequest=0, pickCheckSearchTimer=null, pickCheckDoneOpen=false;
let orderPackDoc=null, orderPackBoxes=[], orderPackActiveBoxId=0, orderPackNextBoxId=1, orderPackBusy=false, orderPackListRequest=0, orderPackSearchTimer=null, orderPackSyncSeq=0, orderPackSyncPromise=null;
const orderPackQrValues=new Set();
 let routeReady=false, lastRoute='home', sourceLoading=false, pickLoading=false, cameraStarting=false;
 const STOCK_ROUTES={transfer:'Material Transfer',receive:'Material Receipt',issue:'Material Issue',repack:'Repack'};
 const topSections=['home','stock','pick','orderpack','pickcheck','delivery','packing','inquiry','printer','opname'];
 const routes=new Set(['home','stock','transfer','receive','issue','repack','pick','orderpack','pickcheck','delivery','packing','inquiry','printer','opname']);
 const stockWorkspaces={transfer:null,receive:null,issue:null,repack:null};
 let activeStockKey='transfer', repackRole='source';
 function stockKeyForPurpose(purpose) {
  return purpose==='Material Receipt'?'receive':purpose==='Material Issue'?'issue':purpose==='Repack'?'repack':'transfer';
 }
 function isManualRepack() { return $('purpose').value==='Repack' && !sourceGuide; }
 function repackReady() {
  if(!isManualRepack()) return true;
  const list=[...rows.values()];
  return list.some(r=>r.repack_role==='source') && list.some(r=>r.repack_role==='target');
 }
 function saveActiveStockWorkspace() {
  stockWorkspaces[activeStockKey]={
   rows:new Map(rows), rowId, sourceRack, sourceGuide, repackRole,
   stockUndo:[...stockUndo], source:$('source').value, target:$('target').value, purpose:$('purpose').value,
  };
 }
 function switchStockWorkspace(key) {
  if(!STOCK_ROUTES[key]) return;
  if(activeStockKey!==key) {
   saveActiveStockWorkspace();
   activeStockKey=key;
   const ws=stockWorkspaces[key];
   rows=ws?new Map(ws.rows):new Map();
   rowId=ws?ws.rowId:0;
   sourceRack=ws?ws.sourceRack:'';
   sourceGuide=ws?ws.sourceGuide:null;
   repackRole=ws?.repackRole || 'source';
   stockUndo=ws?[...ws.stockUndo]:[];
   rebuildQrSets();
   const targetPurpose=ws?.purpose || STOCK_ROUTES[key];
   if(!setup?.purposes || setup.purposes.includes(targetPurpose)) $('purpose').value=targetPurpose;
   $('source').value=ws?.source || '';
   $('target').value=ws?.target || '';
   for(const id of ['company','purpose']) $(id).disabled=!!sourceGuide || !!rows.size;
   $('open-source').disabled=!!sourceGuide;
   $('clear-source').classList.toggle('hidden',!sourceGuide);
   $('source-summary').classList.toggle('hidden',!sourceGuide);
   if(sourceGuide) $('source-summary').textContent=sourceGuide.type+(sourceGuide.name?' · '+sourceGuide.name:'')+' · '+$('purpose').value+' · '+$('company').value;
  } else {
   const targetPurpose=STOCK_ROUTES[key];
   if(!sourceGuide && !rows.size && (!setup?.purposes || setup.purposes.includes(targetPurpose))) $('purpose').value=targetPurpose;
  }
  $('stock').dataset.action=key;
  clearStatus();
  updatePurpose();
  updateSourceTypes();
  render();
 }
 function routeFromHash() { const route=location.hash.slice(1).toLowerCase(); return routes.has(route)?route:'home'; }
 function navigationBusy() {
   return packingBusy || packingSubmitting || packingPrintConfirming || printerSettingsOpen || scannerSettingsOpen || motherUnpackOpen || motherUnpackBusy || pickPartialOpen || pickPrintOpen || pickPrintBusy || inquiryBusy || pickCheckBusy || orderPackBusy || opnameBusy || opnameReviewOpen || camera || cameraActive || cameraStarting || scanTask || busy || pickBusy || deliveryBusy || restoringSession || sourceLoading || pickLoading || !$('camera-modal').classList.contains('hidden');
 }
 function setRoute(route, replace=false) {
  if(!routeReady) return;
  if(!routes.has(route)) route='home';
  if(route!==lastRoute && navigationBusy()) { applyRoute(route); return; }
  const hash='#'+route;
  if(replace || location.hash===hash) {
   history.replaceState(null,'',location.pathname+location.search+hash);
   applyRoute(route);
  } else location.hash=route;
 }
 function applyRoute(route) {
  if(!routeReady) return;
  if(navigationBusy() && route!==lastRoute) {
   history.replaceState(null,'',location.pathname+location.search+'#'+lastRoute);
   message('Selesaikan pemindaian atau pengiriman yang sedang berjalan sebelum berpindah menu.','error');return;
  }
  if(location.hash!=='#'+route) history.replaceState(null,'',location.pathname+location.search+'#'+route);
  for(const name of ['stock','pick']) $(name).inert=!!savedSession;
  if(route!==lastRoute) {
   if(!$('source-modal').classList.contains('hidden')) closeSource();
   if(!$('review-modal').classList.contains('hidden')) closeReview();
   if(pickCheckDoneOpen) closePickCheckDoneModal();
  }
  const isStockRoute=route==='stock' || route in STOCK_ROUTES;
  const visibleSection=isStockRoute?'stock':route;
  lastRoute=route;mode=route==='home' || isStockRoute?'stock':route;
  for(const name of topSections) $(name).classList.toggle('hidden',name!==visibleSection);
  if(route in STOCK_ROUTES && !restoringSession && !savedSession) switchStockWorkspace(route);
  else if(route==='stock') $('stock').dataset.action=stockKeyForPurpose($('purpose').value);
  if(route==='delivery') {clearStatus();renderDeliveryHistory();}
  if(route==='pick' && !pickDraft && !savedSession) loadPickNames();
  if(route==='orderpack') {clearStatus();if(!orderPackDoc) loadOrderPackList(); else renderOrderPack();}
  if(route==='pickcheck') {clearStatus();if(!pickCheckDoc) loadPickCheckDocs(); else renderPickCheck();}
  if(route==='delivery' && scannerSettings.mode==='camera') $('delivery-input').focus();
  if(route==='inquiry') {clearStatus();if(scannerSettings.mode==='camera') $('inquiry-input').focus();}
  if(route==='printer') {clearStatus();initPackingQzSettings();loadLabelSettings();}
  if(route==='opname') {clearStatus();loadOpnameSetup();}
   if(route==='packing' && !packingBox) {
    try{const pending=JSON.parse(localStorage.getItem('scanner-packing-pending')||'null');if(pending && Array.isArray(pending.children)){packingPending=pending.children;packingRequestKey=pending.request_key;}}catch{}
   const saved = localStorage.getItem('scanner-packing-box');
   if(saved) call('read_box', {name:saved}, false, packingApi).then(b=>{packingBox=b;renderPacking();}).catch(()=>localStorage.removeItem('scanner-packing-box'));
   else renderPacking();
  }
 }
 function navigate(route) { if(routeReady) setRoute(route); }
 let deliveryBusy=false, deliveryLastScan=0;
const deliveryApi='wms_app.wms_app.delivery_note_scan.';
const pickQrValues=new Set();
const scannedQrValues = new Set();
const scanQueue = [];
let historyStart=0, historyRequest=0;
function confirmPackingPrint(reprint=false) {
 if(packingPrintConfirming)return Promise.resolve(false);
 const item=packingBox||packingPending[0];
 $('packing-print-title').textContent=reprint?'Cetak ulang label?':'Selesaikan & cetak label?';
 $('packing-print-intro').textContent=reprint?'Satu label akan dikirim ke printer yang dipilih.':'Box akan disimpan, lalu satu label dikirim ke printer yang dipilih.';
 $('packing-confirm-item').textContent=item?.item_name||item?.item_code||'-';
 $('packing-confirm-qty').textContent=`${packingBox?packingBox.total_qty:packingPending.length} ${item?.label_uom||'produk'}`;
 $('packing-confirm-box').textContent=packingBox?.box_id||'Dibuat setelah konfirmasi';
 $('packing-confirm-printer').textContent=$('packing-qz-printer').value||'Belum dipilih, atur printer sebelum mencetak.';
 $('packing-print-warning').textContent=reprint?'Periksa label fisik sebelum melanjutkan. Cetak ulang bisa menghasilkan label tambahan jika printer sudah menerima permintaan sebelumnya.':'Jika cetak gagal, box tetap tersimpan dan bisa dicetak ulang. Ukuran label 60 × 40 mm.';
 $('packing-print-confirm').textContent=reprint?'Cetak ulang':'Selesai & cetak';
 packingPrintReturnFocus=document.activeElement;
 const main=document.querySelector('main');packingMainWasInert=!!main.inert;main.inert=true;
 packingPrintConfirming=true;$('packing-print-modal').classList.remove('hidden');
 const result=new Promise(resolve=>{packingPrintResolve=resolve;});
 $('packing-print-cancel').focus();
 return result;
}
function closePackingPrint(confirmed=false) {
 if(!packingPrintConfirming)return;
 packingPrintConfirming=false;$('packing-print-modal').classList.add('hidden');
 document.querySelector('main').inert=packingMainWasInert;
 packingPrintReturnFocus?.focus();packingPrintReturnFocus=null;
 const resolve=packingPrintResolve;packingPrintResolve=null;resolve(confirmed);
}
function renderPacking() {
 initPackingQzSettings();
 const overview=packingBox||packingPending[0];
 $('packing-total').textContent=String(packingBox?packingBox.total_qty:packingPending.length);
 $('packing-uom').textContent=overview?.label_uom||'produk';
 $('packing-product-name').textContent=overview?(overview.item_name||overview.item_code||'Box tersimpan'):'Siapkan isi box';
 $('packing-product-meta').textContent=packingBox?[packingBox.box_id,packingBox.item_code].filter(Boolean).join(' · '):overview?overview.item_code:'Scan produk untuk mulai.';
 $('packing-state').textContent=packingBox?(packingBox.status==='Sealed'?'Selesai':packingBox.status):packingPending.length?'Sedang packing':'Siap scan';
 $('packing-state').dataset.state=packingBox?.status==='Sealed'?'sealed':overview?'active':'empty';
 if(packingPrintBoxName!==packingBox?.name){packingPrintBoxName=packingBox?.name;$('packing-print-status').textContent='';}
 $('packing-scan-area').classList.toggle('hidden',!!packingBox);
 $('packing-contents-title').textContent=`Lihat isi box · ${packingBox?packingBox.total_qty:packingPending.length} produk`;
 $('packing-box-detail').classList.toggle('hidden',!packingBox);
 if(!packingBox) {
  const list=$('packing-children');list.replaceChildren();
  const batches=new Set(packingPending.map(c=>c.batch_no||'NOBATCH'));
  $('packing-summary').textContent=packingPending.length
    ? `${packingPending.length} produk · ${batches.size} batch\n${packingPending[0].item_name} · ${packingPending[0].item_code}`
    : 'Box masih kosong\nScan produk untuk mulai packing.';
  for(const c of packingPending){const row=document.createElement('div');row.className='history-entry';const text=document.createElement('span');text.textContent=`${c.product_qr_serial} · ${c.batch_no||'NOBATCH'} · EXP ${c.expiry_date||'belum tersedia'}`;const remove=document.createElement('button');remove.className='secondary';remove.textContent='Hapus';remove.onclick=()=>{if(packingBusy||packingSubmitting)return;packingPending=packingPending.filter(p=>p.product_qr_serial!==c.product_qr_serial);packingRequestKey=null;savePackingPending();renderPacking();};row.append(text,remove);list.append(row);}
  $('packing-seal').disabled=!packingPending.length||packingBusy||packingSubmitting;
  $('packing-seal').classList.remove('hidden');$('packing-print').classList.add('hidden');
  $('packing-input').disabled=false;$('packing-scan').disabled=false;
  return;
 }
 const b=packingBox;
 $('packing-box-detail').textContent=`SKU: ${b.item_code || '-'} · Batch: ${b.batches_summary || '-'} · EXP terawal: ${b.earliest_expiry || 'Belum tersedia'}${b.expiry_unknown?` · ${b.expiry_unknown} tanpa EXP`:''}`;
 $('packing-summary').textContent=`${b.total_qty} produk · ${b.status==='Sealed'?'Selesai':b.status}\n${b.item_name || b.item_code || '-'}\n${b.box_id}`;
 const list=$('packing-children');list.replaceChildren();
 for(const c of b.children||[]) {const row=document.createElement('div');row.className='history-entry';const text=document.createElement('span');text.textContent=`${c.product_qr_serial} · ${c.item_code} · ${c.batch_no||'NOBATCH'} · exp ${c.expiry_date||'unknown'}`;row.append(text);if(b.status!=='Sealed'){const button=document.createElement('button');button.className='secondary';button.textContent='Hapus';button.addEventListener('click',()=>packingAction('remove_child',{box_name:b.name,product_qr_serial:c.product_qr_serial}));row.append(button);}list.append(row);}
 $('packing-seal').disabled=b.status==='Sealed'||!b.total_qty;$('packing-reopen').disabled=b.status!=='Sealed';$('packing-print').disabled=b.status!=='Sealed';
 $('packing-seal').classList.add('hidden');$('packing-print').classList.remove('hidden');
 $('packing-input').disabled=true;$('packing-scan').disabled=true;
 try{localStorage.setItem('scanner-packing-box',b.name);}catch{}
}
function savePackingPending(){try{localStorage.setItem('scanner-packing-pending',JSON.stringify({children:packingPending,request_key:packingRequestKey}));}catch{message('Daftar scan tidak dapat disimpan di perangkat. Jangan tutup halaman.','error');}}
function newPackingRequestKey(){if(typeof crypto.randomUUID==='function')return crypto.randomUUID();const bytes=crypto.getRandomValues(new Uint8Array(16));bytes[6]=(bytes[6]&15)|64;bytes[8]=(bytes[8]&63)|128;const hex=Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;}
async function packingAction(method,args={}) {if(packingBusy)return;packingBusy=true;try{packingBox=await call(method,args,true,packingApi);renderPacking();}finally{packingBusy=false;}}
async function submitPackingScan(code) {if(packingSubmitting||packingBusy||packingPrintConfirming)return 'Scan sedang diproses';packingSubmitting=true;try{return await packingScan(code);}finally{packingSubmitting=false;renderPacking();}}
async function packingScan(value) {
 const code=String(value||'').trim();$('packing-input').value='';if(!code)return '';
 if(/^BOX:/.test(code)||/^BOX-/.test(code)) {if(packingPending.length)throw Error('Selesaikan daftar scan dahulu sebelum membuka riwayat box.');packingBox=await call('read_box',{name:code},false,packingApi);renderPacking();return `Opened ${packingBox.box_id}`;}
 if(packingBox) throw Error('Pilih Packing baru untuk mulai scan produk.');
 if(packingBusy) throw Error('Packing sedang diselesaikan.');
 const child=await call('validate_scan',{qr_payload:code},true,packingApi);
 if(packingPending.some(c=>c.product_qr_serial===child.product_qr_serial))throw Error('QR produk sudah ada di daftar scan.');
 if(packingPending.length && packingPending[0].item_code!==child.item_code)throw Error('Satu box hanya boleh satu Item; Batch boleh berbeda.');
 packingPending.push(child);packingRequestKey=null;savePackingPending();renderPacking();$('packing-input').focus();return `Produk ditambahkan · ${packingPending.length} total`;
}
function normalizePrinterMethod(raw) {
 if(raw==='bluetooth' || raw==='rawbt') return 'rawbt';
 if(raw==='browser') return 'browser';
 return 'qz';
}
function getPrinterMethod() {
 try { return normalizePrinterMethod(localStorage.getItem('wms-printer-method-v1')); }
 catch { return 'qz'; }
}
const RAWBT_LANGS=['tspl','zpl','cpcl','epl2','escpos'];
function getRawBtLang() {
 try {
  const v=localStorage.getItem('wms-rawbt-lang-v1');
  return RAWBT_LANGS.includes(v)?v:'tspl';
 } catch { return 'tspl'; }
}
function applyPrinterMethodUI(method) {
 const m=normalizePrinterMethod(method);
 if($('printer-method')) $('printer-method').value=m;
 if($('printer-rawbt-lang')) $('printer-rawbt-lang').value=getRawBtLang();
 $('printer-qz-section')?.classList?.toggle('hidden',m!=='qz');
 $('printer-bt-section')?.classList?.toggle('hidden',m!=='rawbt');
 $('printer-browser-section')?.classList?.toggle('hidden',m!=='browser');
}
function initPackingQzSettings() {
 if(packingQzSettingsLoaded)return;packingQzSettingsLoaded=true;
 let saved=null;try{saved=JSON.parse(localStorage.getItem('scanner-packing-qz')||'null');if(saved&&!saved.mode)saved.mode='remote';if(saved)localStorage.setItem('scanner-packing-qz-'+saved.mode,JSON.stringify(saved));}catch{}
 applyPackingQzSettings(saved||{mode:'local'});
 applyPrinterMethodUI(getPrinterMethod());
}
function applyPackingQzSettings(config) {
 const local=config.mode==='local',secure=local?location.protocol!=='http:':true;
 const rawPort=Number(config.port);
 const port=(local && (!rawPort || rawPort===8181 || rawPort===8182))?(secure?8181:8182):(rawPort || (secure?8181:8182));
 $('packing-qz-mode').value=local?'local':'remote';
 $('packing-qz-host').value=local?'localhost':config.host||'';$('packing-qz-host').readOnly=local;
 $('packing-qz-port').value=port;
 $('packing-qz-port-label').textContent=secure?'Port WSS':'Port WS lokal';
 const select=$('packing-qz-printer');select.replaceChildren();
 const placeholder=document.createElement('option');placeholder.value='';placeholder.textContent='Pilih setelah terhubung';select.append(placeholder);select.value='';
 if(config.printer){const option=document.createElement('option');option.value=option.textContent=config.printer;select.append(option);select.value=config.printer;}
 $('packing-qz-status').textContent='QZ Tray harus aktif di PC ini (mendukung printer USB maupun Bluetooth). Klik Hubungkan & Cari Printer.';
}
function getPackingQzSettings() {
 return RemotePackingQz.settings({mode:$('packing-qz-mode').value,host:$('packing-qz-host').value,port:$('packing-qz-port').value,printer:$('packing-qz-printer').value});
}
function savePackingQzSettings(config) {
 try{localStorage.setItem('scanner-packing-qz',JSON.stringify(config));localStorage.setItem('scanner-packing-qz-'+config.mode,JSON.stringify(config));}catch{message('Pengaturan printer tidak dapat disimpan di browser.','error');}
}
function lockPackingQzSettings(locked){for(const id of ['packing-qz-mode','packing-qz-host','packing-qz-port','packing-qz-printer','packing-qz-connect'])$(id).disabled=locked;}
function loadPackingQz() {
 if(window.qz)return Promise.resolve(window.qz);
 if(!packingQzLoading)packingQzLoading=(async()=>{
  for(const src of ['/assets/product_qr/js/qz-tray.js','/assets/frappe/node_modules/qz-tray/qz-tray.js']) {
   try {
    await new Promise((resolve,reject)=>{
     const script=document.createElement('script');script.src=src;
     script.onload=()=>window.qz?resolve():reject(Error('QZ Tray library tidak termuat.'));
     script.onerror=()=>reject(Error('Pustaka QZ Tray tidak tersedia.'));
     document.head.append(script);
    });
    if(window.qz)return window.qz;
   } catch {}
  }
  throw Error('Pustaka QZ Tray tidak tersedia.');
 })().catch(e=>{packingQzLoading=null;throw e;});
 return packingQzLoading;
}
function getPackingQzClient() {
 if(!packingQzClient)packingQzClient=new RemotePackingQz.RemoteQz({load:loadPackingQz,call:(method,args)=>call(method,args,method.includes('sign'),'wms_app.wms_app.qz_signing.')});
 return packingQzClient;
}
async function printPackingBox() {
 if(!packingBox||packingBox.status!=='Sealed')throw Error('Selesaikan packing sebelum meminta cetak.');
 lockPackingQzSettings(true);
 try{
  const config=getPackingQzSettings();
  const box=await call('print_data',{box_name:packingBox.name},false,packingApi);
  $('packing-print-status').textContent=`Menghubungi QZ Tray ${config.host}:${config.port}…`;
   const {layout}=await call('get_layout',{},false,'wms_app.wms_app.packing_layout.');
   await getPackingQzClient().print(config,box,PackingLabel.zpl(box,layout));savePackingQzSettings(config);
  $('packing-print-status').textContent=`Terkirim ke ${config.printer} melalui ${config.host}. Periksa label fisik.`;
  message('Permintaan cetak diterima QZ Tray di PC.');
 }catch(e){$('packing-print-status').textContent='Cetak belum berhasil dikonfirmasi. Box tetap tersimpan; periksa koneksi, sertifikat dan label fisik sebelum mencoba lagi.';throw e;}
 finally{lockPackingQzSettings(false);}
}
function historyLink(type,name) {
 const routes={'Stock Entry':'stock-entry','Pick List':'pick-list','Stock Reconciliation':'stock-reconciliation','Delivery Note':'delivery-note','Delivery Trip':'delivery-trip','Material Request':'material-request','Work Order':'work-order'};
 if(!routes[type] || !name) return null;
 const tag=document.createElement('span');tag.textContent=name;return tag;
}
function formatHistoryTime(ts) {
 const raw=String(ts || '').trim();
 const m=raw.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
 if(!m) return raw;
 const months=['Jan','Feb','Mar','Apr','Mei','Jun','Jul','Agu','Sep','Okt','Nov','Des'];
 return `${Number(m[3])} ${months[Number(m[2])-1] || m[2]}, ${m[4]}:${m[5]}`;
}
function historyOpMeta(op) {
 const v=String(op || '');
 if(v==='Material Transfer') return {label:'Pindah Gudang',cls:'transfer'};
 if(v==='Material Receipt') return {label:'Terima Barang',cls:'receipt'};
 if(v==='Material Issue') return {label:'Keluar Barang',cls:'issue'};
 if(v==='Repack') return {label:'Repack',cls:'repack'};
 if(v==='Pick List') return {label:'Pick List',cls:'pick'};
 if(v==='Order Packing') return {label:'Packing Order',cls:'opname'};
 if(v==='Stock Opname' || v==='Stock Reconciliation') return {label:'Stock Opname',cls:'opname'};
 return {label:v || 'Transaksi',cls:'transfer'};
}
function renderHistoryEntry(entry) {
 const card=document.createElement('details');card.className='history-entry';
 const summary=document.createElement('summary');
 const main=document.createElement('div');main.className='history-entry-main';
 const top=document.createElement('div');top.className='history-entry-top';
 const op=historyOpMeta(entry.operation);
 const badge=document.createElement('span');badge.className='history-op-badge '+op.cls;badge.textContent=op.label;
 const docId=document.createElement('span');docId.className='history-doc-id';docId.textContent=entry.reference_name || '';
 top.append(badge,docId);
 const details=entry.details || [];
 const meta=document.createElement('div');meta.className='history-meta-line';
 meta.textContent=[formatHistoryTime(entry.recorded_at),details.length?details.length+' item':''].filter(Boolean).join(' · ');
 main.append(top,meta);
 const chevron=document.createElement('span');chevron.className='history-chevron';chevron.setAttribute('aria-hidden','true');
 summary.append(main,chevron);
 card.append(summary);

 const body=document.createElement('div');body.className='history-body';
 const links=document.createElement('div');links.className='history-links';
 const link=historyLink(entry.reference_doctype,entry.reference_name);if(link) links.append(link);
 const source=historyLink(entry.source_doctype,entry.source_name);if(source) links.append(source);
 if(links.children.length) body.append(links);
 for(const row of details) {
  const detail=document.createElement('div');detail.className='history-detail';
  const head=document.createElement('div');head.className='history-detail-head';
  const item=document.createElement('strong');item.textContent=row.item_name || row.item_code || 'Delivery Note';
  head.append(item);
  if(row.qty!=null) {
   const qty=document.createElement('span');qty.className='history-detail-qty';
   qty.textContent=Number(Number(row.qty).toFixed(3))+' '+(row.uom || '');
   head.append(qty);
  }
  detail.append(head);
  const route=[row.source_warehouse,row.target_warehouse].filter(Boolean).join(' → ');
  const extras=[row.item_name && row.item_code?row.item_code:'',route,row.batch_no?'Batch: '+row.batch_no:'',row.serial_no?'Serial: '+row.serial_no:'',row.qr_values?.length?'QR: '+row.qr_values.join(', '):row.barcode?'Barcode: '+row.barcode:'',row.trip?'Trip: '+row.trip:''].filter(Boolean);
  for(const text of extras) {
   const sub=document.createElement('div');sub.className='history-detail-sub';sub.textContent=text;detail.append(sub);
  }
  body.append(detail);
 }
 card.append(body);
 return card;
}
function setHistoryPanel(open) {
 $('history-panel').classList.toggle('hidden',!open);$('open-history').setAttribute('aria-expanded',String(open));
 if(!open){historyRequest++;setHistoryFilterMenu(false);}
}
function setSettingsPanel(open) {
 $('settings-menu').classList.toggle('hidden',!open);$('open-settings').setAttribute('aria-expanded',String(open));
}
function openPrinterSettings() {
 if(navigationBusy())return;
 setSettingsPanel(false);
 setHistoryPanel(false);
 if(routeReady) { navigate('printer'); return; }
 initPackingQzSettings();
 for(const name of topSections) $(name)?.classList?.toggle('hidden',name!=='printer');
 lastRoute='printer';
 loadLabelSettings();
}
const labelSettingsApi='wms_app.wms_app.label_settings.';
const LABEL_UNIT_KEYS=['code_format','width_mm','height_mm','columns','gap_mm','dpi','margin_mm','qr_size_mm','qr_x_mm','qr_y_mm','text_x_mm','text_y_mm','product_font_pt','detail_font_pt','footer'];
const LABEL_MOTHER_KEYS=['width_mm','height_mm','columns','gap_mm','dpi','margin_mm','qr_size_mm','qr_x_mm','qr_y_mm','text_x_mm','text_y_mm','product_font_pt','detail_font_pt','footer'];
const LABEL_DEFAULTS_FALLBACK={
 unit:{code_format:'Barcode 1D (Code 128)',width_mm:50,height_mm:20,columns:2,gap_mm:0,dpi:203,margin_mm:0,qr_size_mm:16,qr_x_mm:0,qr_y_mm:0,text_x_mm:0,text_y_mm:0,product_font_pt:9.22,detail_font_pt:7.45,footer:''},
 mother:{width_mm:60,height_mm:40,columns:1,gap_mm:0,dpi:203,margin_mm:2,qr_size_mm:22,qr_x_mm:0,qr_y_mm:0,text_x_mm:0,text_y_mm:0,product_font_pt:10.5,detail_font_pt:8,footer:''},
};
let labelSettingsRequest=0, labelSettingsWritable=false, labelSettingsSaving=false, labelSettingsDefaults=LABEL_DEFAULTS_FALLBACK, activeLabelTab='unit';
function switchLabelTab(tab) {
 activeLabelTab=tab==='mother'?'mother':'unit';
 $('label-tab-unit')?.classList?.toggle('active',activeLabelTab==='unit');
 $('label-tab-mother')?.classList?.toggle('active',activeLabelTab==='mother');
 $('label-tab-unit')?.setAttribute?.('aria-selected',String(activeLabelTab==='unit'));
 $('label-tab-mother')?.setAttribute?.('aria-selected',String(activeLabelTab==='mother'));
 $('label-form-unit')?.classList?.toggle('hidden',activeLabelTab!=='unit');
 $('label-form-mother')?.classList?.toggle('hidden',activeLabelTab!=='mother');
}
function populateLabelProfile(prefix, data, writable) {
 const keys=prefix==='unit'?LABEL_UNIT_KEYS:LABEL_MOTHER_KEYS;
 const fallback=labelSettingsDefaults[prefix] || LABEL_DEFAULTS_FALLBACK[prefix];
 for(const key of keys) {
  const el=$('lbl-'+prefix+'-'+key);
  if(!el) continue;
  const val=data?.[key]!==undefined && data?.[key]!==null ? data[key] : fallback[key];
  el.value=String(val ?? '');
  el.disabled=!writable;
 }
}
function collectLabelProfile(prefix) {
 const keys=prefix==='unit'?LABEL_UNIT_KEYS:LABEL_MOTHER_KEYS;
 const fallback=labelSettingsDefaults[prefix] || LABEL_DEFAULTS_FALLBACK[prefix];
 const out={};
 for(const key of keys) {
  const el=$('lbl-'+prefix+'-'+key);
  const raw=el ? el.value : fallback[key];
  if(key==='footer' || key==='code_format') out[key]=String(raw ?? '').trim();
  else if(key==='dpi' || key==='columns') out[key]=Math.round(Number(raw) || fallback[key]);
  else {
   const n=Number(raw);
   out[key]=Number.isFinite(n)?n:fallback[key];
  }
 }
 return out;
}
function syncLabelLayoutButtons() {
 if($('label-layout-save')) $('label-layout-save').disabled=!labelSettingsWritable || labelSettingsSaving;
 if($('label-layout-reset')) $('label-layout-reset').disabled=!labelSettingsWritable || labelSettingsSaving;
}
async function loadLabelSettings() {
 const request=++labelSettingsRequest;
 labelSettingsWritable=false;
 syncLabelLayoutButtons();
 if($('label-layout-status')) $('label-layout-status').textContent='Memuat layout label…';
 try {
  const data=await call('get_label_settings',{},false,labelSettingsApi);
  if(request!==labelSettingsRequest) return;
  if(!data?.available) {
   $('label-layout-card')?.classList?.add('hidden');
   return;
  }
  $('label-layout-card')?.classList?.remove('hidden');
  if(!data.can_read) {
   if($('label-layout-status')) $('label-layout-status').textContent='Akun ini tidak memiliki izin membaca Product QR Settings.';
   return;
  }
  if(data.defaults) labelSettingsDefaults=data.defaults;
  labelSettingsWritable=!!data.can_write;
  populateLabelProfile('unit',data.layouts?.unit,labelSettingsWritable);
  populateLabelProfile('mother',data.layouts?.mother,labelSettingsWritable);
  syncLabelLayoutButtons();
  if($('label-layout-status')) {
   $('label-layout-status').textContent=labelSettingsWritable
    ? 'Disimpan di Product QR Settings (berlaku untuk semua perangkat).'
    : 'Hanya Stock Manager / System Manager yang dapat mengubah layout.';
  }
 } catch(e) {
  if(request===labelSettingsRequest && $('label-layout-status')) {
   $('label-layout-status').textContent='Gagal memuat layout: '+(e.message || e);
  }
 }
}
async function saveLabelSettings() {
 if(!labelSettingsWritable || labelSettingsSaving) return;
 const layouts={unit:collectLabelProfile('unit'),mother:collectLabelProfile('mother')};
 labelSettingsSaving=true;
 syncLabelLayoutButtons();
 if($('label-layout-status')) $('label-layout-status').textContent='Menyimpan layout…';
 try {
  const data=await call('save_label_settings',{layouts},true,labelSettingsApi);
  populateLabelProfile('unit',data.layouts?.unit,true);
  populateLabelProfile('mother',data.layouts?.mother,true);
  if($('label-layout-status')) $('label-layout-status').textContent='✓ Layout tersimpan untuk semua perangkat.';
 } catch(e) {
  if($('label-layout-status')) $('label-layout-status').textContent='Gagal menyimpan: '+(e.message || e);
 } finally {
  labelSettingsSaving=false;
  syncLabelLayoutButtons();
 }
}
function resetActiveLabelTab() {
 if(!labelSettingsWritable || labelSettingsSaving) return;
 populateLabelProfile(activeLabelTab,labelSettingsDefaults[activeLabelTab],true);
 if($('label-layout-status')) $('label-layout-status').textContent='Default dimuat ke form. Klik Simpan Layout untuk menyimpan.';
}
async function testPrintLayoutTab() {
 const btn=$('label-layout-test');
 const status=$('label-layout-status');
 const isMother=activeLabelTab==='mother';
 const draftLayouts={unit:collectLabelProfile('unit'),mother:collectLabelProfile('mother')};
 if(btn) btn.disabled=true;
 if(status) status.textContent='Menyiapkan test cetak…';
 try {
  let payload=null;
  try {
   payload=await call('get_test_label_payload',{kind:isMother?'Mother':'Unit'},false,motherUnpackApi);
  } catch {}
  const fallback=isMother
   ? [{item_code:'TEST-PARENT',sku:'TEST-PARENT',item_name:'TEST BARCODE PARENT',qr_value:'TEST-PARENT-NOBATCH-S001',label_type:'Mother',uom:'zak',child_uom:'Kg',child_qty:25,receipt_date:'2026-12-14'}]
   : [{item_code:'TEST-ITEM',sku:'TEST-ITEM',item_name:'TEST BARCODE ITEM',barcode:'TEST-ITEM',qr_value:'TEST-ITEM',label_type:'Unit',receipt_date:'2026-12-14'}];
  const labels=payload?.labels?.length?payload.labels:fallback;
  const method=getPrinterMethod();
  let printer=null;
  try { printer=await loadProductQrPrinter(); } catch {}
  const normLayouts=printer?printer.normalizeLayouts(draftLayouts):draftLayouts;
  if(method==='rawbt') {
   const lang=getRawBtLang();
   const cfg=isMother?{...normLayouts.mother,code_format:'QR Code'}:normLayouts.unit;
   let cmd;
   if(lang==='zpl' && printer) {
    cmd=printer.buildZplJobsForGroup(labels,isMother?'Mother':'Unit',isMother?normLayouts.mother:normLayouts.unit).join('\n');
   } else {
    cmd=buildRawBtCommand(lang,labels,cfg,printer);
   }
   const res=printRawViaRawBt(cmd);
   if(status) status.textContent=res.isAndroid?`Pop-up RawBT (${lang.toUpperCase()}) dibuka.`:`Perintah RawBT (${lang.toUpperCase()}) dikirim (buka di Chrome Android untuk pop-up RawBT).`;
   return;
  }
  if(!printer) throw new Error('Modul cetak Product QR belum termuat.');
  if(method==='qz') {
   try {
    initPackingQzSettings();
    const config=getPackingQzSettings();
    const qz=await getPackingQzClient().connect(config);
    const targetPrinter=config.printer || await qz.printers.getDefault();
    if(!targetPrinter) throw new Error('Printer QZ belum dipilih.');
    const jobs=printer.buildZplJobsForGroup(labels,isMother?'Mother':'Unit',isMother?normLayouts.mother:normLayouts.unit);
    await qz.print(qz.configs.create(targetPrinter,{encoding:'UTF-8'}),jobs);
    if(status) status.textContent=`Terkirim ke printer QZ: ${targetPrinter}`;
    return;
   } catch(qzErr) {
    console.warn('WMS layout test QZ fallback to browser:',qzErr);
   }
  }
  const html=printer.buildBrowserHtml(isMother?labels:[],isMother?[]:labels,normLayouts);
  await printUnitLabelsViaBrowser(html);
  if(status) status.textContent='Dialog cetak browser dibuka.';
 } catch(e) {
  if(status) status.textContent='Test cetak gagal: '+(e.message || e);
 } finally {
  if(btn) btn.disabled=false;
 }
}
const packingLayoutFields=[['width_mm','Lebar label (mm)',20,150],['height_mm','Tinggi label (mm)',20,150],['offset_x','Offset horizontal (dots)',-100,100],['offset_y','Offset vertikal (dots)',-100,100],['qr_x','Posisi QR X (dots)',0,1200],['qr_y','Posisi QR Y (dots)',0,1200],['qr_scale','Ukuran QR (1–10)',1,10],['text_x','Kolom teks X (dots)',0,1200],['text_y','Kolom teks Y (dots)',0,1200],['text_width','Lebar kolom teks (dots)',1,1200],['field_gap','Jarak detail (dots)',1,1200],['id_x','Box ID X (dots)',0,1200],['id_y','Box ID Y (dots)',0,1200],['id_width','Lebar Box ID (dots)',1,1200]];
let packingLayoutRequest=0,packingLayoutWritable=false,packingLayoutSaving=false;
function renderPackingLayout(layout) {
 const fields=$('packing-layout-fields');fields.replaceChildren();
 for(const [key,title,min,max] of packingLayoutFields){
  const wrapper=document.createElement('div'),label=document.createElement('label'),input=document.createElement('input');
  input.id='packing-layout-'+key;input.type='number';input.min=min;input.max=max;input.step=key.endsWith('_mm')?'0.1':'1';input.value=layout[key];input.disabled=!packingLayoutWritable;
  label.htmlFor=input.id;label.textContent=title;wrapper.append(label,input);fields.append(wrapper);
 }
 $('packing-layout-save').disabled=!packingLayoutWritable||packingLayoutSaving;$('packing-layout-reset').disabled=!packingLayoutWritable||packingLayoutSaving;
}
async function loadPackingLayout() {
 const request=++packingLayoutRequest;packingLayoutWritable=false;
 $('packing-layout-save').disabled=true;$('packing-layout-reset').disabled=true;$('packing-layout-fields').replaceChildren();
 $('packing-layout-status').textContent='Memuat layout server…';
 try{
  const data=await call('get_layout',{},false,'wms_app.wms_app.packing_layout.');
  if(request!==packingLayoutRequest)return;
  packingLayoutWritable=data.can_write;renderPackingLayout(data.layout);
  $('packing-layout-status').textContent=data.can_write?'Perubahan berlaku setelah disimpan. Periksa hasil label fisik.':'Hanya Stock Manager/System Manager yang dapat mengubah layout.';
 }catch(e){if(request===packingLayoutRequest)$('packing-layout-status').textContent='Gagal memuat layout: '+e.message;}
}
async function savePackingLayout() {
 if(!packingLayoutWritable||packingLayoutSaving)return;
 const layout={};
 for(const [key] of packingLayoutFields){const input=$('packing-layout-'+key);if(!input.value.trim()||!input.reportValidity())return;layout[key]=Number(input.value);}
 packingLayoutSaving=true;$('packing-layout-save').disabled=true;$('packing-layout-reset').disabled=true;
 try{
  const data=await call('save_layout',{layout},true,'wms_app.wms_app.packing_layout.');
  renderPackingLayout(data.layout);$('packing-layout-status').textContent='Layout tersimpan untuk semua perangkat. Berlaku pada cetak berikutnya.';
 }catch(e){$('packing-layout-status').textContent='Layout belum tersimpan: '+e.message;}
 finally{packingLayoutSaving=false;$('packing-layout-save').disabled=!packingLayoutWritable;$('packing-layout-reset').disabled=!packingLayoutWritable;}
}
function closePrinterSettings() {
 if(!printerSettingsOpen)return;
 if(packingLayoutSaving)return;
 packingLayoutRequest++;
 printerSettingsOpen=false;$('settings-panel').classList.add('hidden');
 document.querySelector('main').inert=printerSettingsMainWasInert;$('open-settings').focus();
}
const SCANNER_SETTINGS_KEY='wms-scanner-settings-v1';
const DEFAULT_SCANNER_SETTINGS={mode:'auto',suffix:'enter',maxGap:80};
function loadScannerSettings() {
 try {
  const raw=JSON.parse(localStorage.getItem(SCANNER_SETTINGS_KEY) || 'null');
  const mode=['auto','hardware','camera'].includes(raw?.mode)?raw.mode:DEFAULT_SCANNER_SETTINGS.mode;
  const suffix=['enter','enter_tab','tab','idle'].includes(raw?.suffix)?raw.suffix:DEFAULT_SCANNER_SETTINGS.suffix;
  const maxGap=[50,80,150].includes(Number(raw?.maxGap))?Number(raw.maxGap):DEFAULT_SCANNER_SETTINGS.maxGap;
  return {mode,suffix,maxGap};
 } catch { return {...DEFAULT_SCANNER_SETTINGS}; }
}
let scannerSettings=loadScannerSettings();
function saveScannerSettings() {
 try { localStorage.setItem(SCANNER_SETTINGS_KEY,JSON.stringify(scannerSettings)); } catch {}
}
function applyScannerSettingsUI() {
 const hwOnly=scannerSettings.mode==='hardware';
 document.body?.classList?.toggle('scanner-hardware-only',hwOnly);
 for(const id of ['stock-hw-banner','pickcheck-hw-banner','pick-hw-banner','orderpack-hw-banner','opname-hw-banner']) $(id)?.classList?.toggle('hidden',!hwOnly);
 if($('scanner-mode')) $('scanner-mode').value=scannerSettings.mode;
 if($('scanner-suffix')) $('scanner-suffix').value=scannerSettings.suffix;
 if($('scanner-max-gap')) $('scanner-max-gap').value=String(scannerSettings.maxGap);
 if($('scanner-feedback-setting')) $('scanner-feedback-setting').checked=feedbackEnabled;
}
function openScannerSettings() {
 if(navigationBusy())return;
 setSettingsPanel(false);
 applyScannerSettingsUI();
 const testRes=$('scanner-test-result');
 if(testRes){testRes.textContent='Menunggu scan…';testRes.className='';}
 const main=document.querySelector('main');scannerSettingsMainWasInert=!!main.inert;main.inert=true;
 scannerSettingsOpen=true;$('scanner-settings-panel').classList.remove('hidden');$('close-scanner-settings').focus();
}
function closeScannerSettings() {
 if(!scannerSettingsOpen)return;
 scannerSettingsOpen=false;$('scanner-settings-panel').classList.add('hidden');
 document.querySelector('main').inert=scannerSettingsMainWasInert;$('open-settings').focus();
}
function ensureAudioUnlocked() {
 try {
  const Audio=window.AudioContext || window.webkitAudioContext;
  if(Audio && !audioContext) audioContext=new Audio();
  audioContext?.resume?.().catch(()=>{});
 } catch {}
}
let hwBuffer='', hwLastTime=0, hwGaps=[], hwIdleTimer=null, hwResetTimer=null;
const hwScanQueue=[];
let hwScanRunning=false;
function resetHardwareBuffer() {
 hwBuffer=''; hwLastTime=0; hwGaps=[];
 clearTimeout(hwIdleTimer); hwIdleTimer=null;
 clearTimeout(hwResetTimer); hwResetTimer=null;
}
function isEditableTarget(el) {
 if(!el) return false;
 const tag=String(el.tagName || '').toUpperCase();
 return tag==='INPUT' || tag==='TEXTAREA' || tag==='SELECT' || !!el.isContentEditable;
}
function hasBlockingOverlayForHardware() {
 return alertModalOpen || printerSettingsOpen || motherUnpackOpen || pickPartialOpen || pickPrintOpen || packingPrintConfirming || pickCheckDoneOpen || opnameReviewOpen
  || !$('camera-modal').classList.contains('hidden')
  || !$('source-modal').classList.contains('hidden')
  || !$('review-modal').classList.contains('hidden')
  || !$('history-panel').classList.contains('hidden');
}
async function processHardwareScan(code) {
 if(lastRoute==='opname') {
  try { const text=await resolveOpnameScan(code); message(text,'success'); scanFeedback(false); }
  catch(e) { message(e.message || String(e),'error'); scanFeedback(true); }
  return;
 }
 if(lastRoute==='home') {
  setRoute('inquiry',true);
  if(lastRoute!=='inquiry') return;
  try { await runInquiry(code); scanFeedback(false); } catch { scanFeedback(true); }
  return;
 }
 if(lastRoute==='inquiry') {
  try { await runInquiry(code); scanFeedback(false); } catch { scanFeedback(true); }
  return;
 }
 if(lastRoute==='pickcheck') {
  try { const text=await resolvePickCheckScan(code); message(text,'success'); scanFeedback(false); }
  catch(e) { message(e.message || String(e),'error'); scanFeedback(true); }
  return;
 }
 if(lastRoute==='pick') {
  try { const text=await resolvePickScan(code); message(text,'success'); scanFeedback(false); }
  catch(e) { message(e.message || String(e),'error'); scanFeedback(true); }
  return;
 }
 if(lastRoute==='orderpack') {
  try { const text=await resolveOrderPackScan(code); message(text,'success'); scanFeedback(false); }
  catch(e) { message(e.message || String(e),'error'); scanFeedback(true); }
  return;
 }
 if(lastRoute==='delivery') {
  await submitDelivery(code);
  scanFeedback($('status').classList.contains('error'));
  return;
 }
 if(lastRoute==='packing') {
  try { const text=await submitPackingScan(code); if(text) message(text,'success'); scanFeedback(false); }
  catch(e) { message(e.message || String(e),'error'); scanFeedback(true); }
  return;
 }
 try { const text=await resolveScan(code); message(text,'success'); scanFeedback(false); }
 catch(e) { message(e.message || String(e),'error'); scanFeedback(true); }
}
function enqueueHardwareScan(code) {
 const cleaned=String(code || '').trim();
 if(!cleaned) return;
 if(hwScanQueue.length>=30) { message('Terlalu banyak scan menunggu. Tunggu sebentar.','error'); return; }
 hwScanQueue.push(cleaned);
 if(hwScanRunning) return;
 hwScanRunning=true;
 (async () => {
  while(hwScanQueue.length) {
   const next=hwScanQueue.shift();
   await processHardwareScan(next);
  }
 })().finally(()=>{ hwScanRunning=false; });
}
function dispatchHardwareScan(rawCode, meta={}) {
 const code=String(rawCode || '').trim();
 if(!code) return;
 ensureAudioUnlocked();
 if(scannerSettingsOpen) {
  const testRes=$('scanner-test-result');
  if(testRes) {
   const speed=meta.avgGap ? ` · ~${Math.round(meta.avgGap)} ms/kar` : '';
   const suffixLabel=meta.suffix || '-';
   testRes.textContent=`✓ ${code} (${code.length} kar${speed} · Akhiran: ${suffixLabel})`;
   testRes.className='ok';
  }
  scanFeedback(false);
  return;
 }
 enqueueHardwareScan(code);
}
function flushHardwareBuffer(suffixLabel) {
 const code=hwBuffer;
 const avgGap=hwGaps.length ? hwGaps.reduce((a,b)=>a+b,0)/hwGaps.length : 0;
 resetHardwareBuffer();
 if(code.length>=2) dispatchHardwareScan(code,{suffix:suffixLabel,avgGap});
}
function onHardwareKeyDown(event) {
 if(!routeReady && !scannerSettingsOpen) return;
 if(scannerSettings.mode==='camera' && !scannerSettingsOpen) return;
 if(event.ctrlKey || event.altKey || event.metaKey) return;
 if(!scannerSettingsOpen && hasBlockingOverlayForHardware()) return;
 if(isEditableTarget(document.activeElement)) return;
 const key=event.key;
 if(!key || key==='Shift' || key==='Control' || key==='Alt' || key==='Meta' || key==='CapsLock' || key==='Unidentified') return;
 const maxGap=scannerSettings.maxGap || 80;
 const suffix=scannerSettings.suffix || 'enter';
 const now=Date.now();
 const matchesEnter=key==='Enter' && (suffix==='enter' || suffix==='enter_tab' || scannerSettingsOpen);
 const matchesTab=key==='Tab' && (suffix==='tab' || suffix==='enter_tab' || scannerSettingsOpen);
 if(matchesEnter || matchesTab) {
  if(hwBuffer.length>=2 && (now-hwLastTime)<=Math.max(250,maxGap*2)) {
   event.preventDefault();
   event.stopPropagation();
   flushHardwareBuffer(key);
  } else {
   resetHardwareBuffer();
  }
  return;
 }
 if(key.length===1) {
  const gap=hwLastTime ? (now-hwLastTime) : 0;
  if(hwBuffer && gap>maxGap) { hwBuffer=''; hwGaps=[]; }
  if(hwBuffer && gap>0) hwGaps.push(gap);
  hwBuffer+=key;
  hwLastTime=now;
  clearTimeout(hwResetTimer);
  hwResetTimer=setTimeout(resetHardwareBuffer,Math.max(400,maxGap*3));
  if(suffix==='idle') {
   clearTimeout(hwIdleTimer);
   hwIdleTimer=setTimeout(()=>{ if(hwBuffer.length>=3) flushHardwareBuffer('Jeda otomatis'); },Math.max(120,maxGap+40));
  } else if(scannerSettingsOpen) {
   clearTimeout(hwIdleTimer);
   hwIdleTimer=setTimeout(()=>{ if(hwBuffer.length>=3) flushHardwareBuffer('Tanpa Enter (pilih "Otomatis tanpa Enter")'); },Math.max(220,maxGap+120));
  }
 }
}
function onHardwarePaste(event) {
 if(!routeReady && !scannerSettingsOpen) return;
 if(scannerSettings.mode==='camera' && !scannerSettingsOpen) return;
 if(!scannerSettingsOpen && hasBlockingOverlayForHardware()) return;
 if(isEditableTarget(document.activeElement)) return;
 const text=String(event.clipboardData?.getData?.('text') || '').trim();
 if(text.length>=2) {
  event.preventDefault();
  resetHardwareBuffer();
  dispatchHardwareScan(text,{suffix:'Paste',avgGap:0});
 }
}
function renderBoxHistoryEntry(box) {
 const card=document.createElement('div');card.className='history-entry';
 const name=document.createElement('strong');name.textContent=box.name;
 const meta=document.createElement('small');meta.textContent=`${box.status==='Sealed'?'Selesai':box.status} · ${box.item_code||'-'} · ${box.total_qty} produk`;
 const button=document.createElement('button');button.className='secondary box-history-action';button.type='button';button.textContent='Buka box / cetak ulang';
 button.addEventListener('click',async()=>{
  if(navigationBusy())return;
  let savedPending=[];try{savedPending=JSON.parse(localStorage.getItem('scanner-packing-pending')||'null')?.children||[];}catch{}
  if(packingPending.length||savedPending.length){message('Selesaikan packing aktif dahulu sebelum membuka box lain.','error');return;}
  packingBusy=true;
  try{packingBox=await call('read_box',{name:box.name},false,packingApi);}
  catch(e){message(e.message,'error');return;}
  finally{packingBusy=false;}
  setHistoryPanel(false);renderPacking();navigate('packing');
 });
 card.append(name,meta,button);return card;
}
function setHistoryFilterMenu(open) {
 $('history-filter-menu')?.classList?.toggle('hidden',!open);
 $('history-filter-btn')?.setAttribute?.('aria-expanded',String(Boolean(open)));
}
function syncHistoryFilterUI() {
 const actVal=$('history-activity').value;
 $('history-filter-btn')?.classList?.toggle('active',Boolean(actVal));
 const btns=$('history-filter-menu')?.querySelectorAll?.('.filter-option') || [];
 for(const btn of btns) {
  const active=(btn.dataset?.activity || '')===actVal;
  btn.classList.toggle('active',active);
  btn.setAttribute('aria-checked',String(active));
 }
}
async function loadHistory(more=false) {
 const request=++historyRequest;if(!more) {historyStart=0;$('history-list').replaceChildren();}
 const actVal=$('history-activity').value;
 const actLabel=actVal?($('history-activity').options?.[$('history-activity').selectedIndex]?.textContent || actVal):'';
 syncHistoryFilterUI();
 $('history-status').textContent='Memuat riwayat…';$('history-more').disabled=true;
 try {
  if(actVal==='Packing Box') {
   $('history-scope').classList.add('hidden');
   const boxes=await call('list_boxes',{start:historyStart,search:$('history-search').value},false,packingApi);
   if(request!==historyRequest)return;
   boxes.forEach(box=>$('history-list').append(renderBoxHistoryEntry(box)));
   historyStart+=boxes.length;$('history-more').classList.toggle('hidden',boxes.length<20);
   $('history-status').textContent=$('history-list').children.length+' box'+(!boxes.length&&!more?' · belum ada riwayat yang cocok':'');
   return;
  }
  const data=await call('get_history',{start:historyStart,search:$('history-search').value,activity:actVal,scope:'mine'},false,'wms_app.wms_app.scan_history.');
  if(request!==historyRequest) return;
  data.rows.forEach(entry=>$('history-list').append(renderHistoryEntry(entry)));
  historyStart=data.next_start;$('history-scope').classList.add('hidden');
  $('history-more').classList.toggle('hidden',!data.has_more);
  const prefix=actLabel?actLabel+' · ':'';
  $('history-status').textContent=$('history-list').children.length?prefix+$('history-list').children.length+' transaksi':prefix+'Belum ada riwayat transaksi.';
 } catch(e) {if(request===historyRequest) {$('history-status').textContent=e.message;$('history-more').classList.add('hidden');}}
 finally {if(request===historyRequest) $('history-more').disabled=false;}
}
let sessionUser='', restoringSession=false, savedSession=null, stockUndo=[], audioContext=null, feedbackEnabled=true;
try { feedbackEnabled=localStorage.getItem('scanner-feedback')!=='off'; } catch {}
const clone=value=>JSON.parse(JSON.stringify(value));
function stockSnapshot() { return {rows:[...rows],rowId,sourceRack}; }
function checkpointStock() { stockRequestKey=null; stockUndo.push(clone(stockSnapshot())); if(stockUndo.length>30) stockUndo.shift(); }
function rebuildQrSets() {
 scannedQrValues.clear(); rows.forEach(row=>(row.qr_values || []).forEach(code=>scannedQrValues.add(code)));
 pickQrValues.clear(); pickScans.forEach(scan=>{if(scan.qr_value) pickQrValues.add(scan.qr_value);});
}
async function undoScan() {
 if(scanTask || busy || pickBusy) return;
 if(mode==='pickcheck') { if(!pickCheckScans.length) return; pickCheckScans=pickCheckScans.slice(0,-1); persistPickCheck(); renderPickCheck(); }
 else if(mode==='orderpack') { undoOrderPackLastScan(); }
 else if(mode==='pick') { if(!pickScans.length) return; try {await savePickProgress(pickScans.slice(0,-1));} catch(e) {message(e.message,'error');} }
 else if(stockUndo.length) { const snapshot=stockUndo.pop(); rows=new Map(snapshot.rows);rowId=snapshot.rowId;sourceRack=snapshot.sourceRack;rebuildQrSets();render(); }
 lastCode='';
}
function resetRack() {
 if(scanTask || busy || pickBusy) return;
 if(mode==='pick') {pickWarehouse='';renderPick();}
 else if(!pendingTargetRows().length) {checkpointStock();sourceRack='';renderWarehouse();persistSession();}
 lastCode='';
}
function sessionKey() { return 'scanner-session-v1:'+sessionUser; }
function persistSession() {
 if(!routeReady || !sessionUser || restoringSession || savedSession) return;
 try {
  if(!rows.size && !sourceGuide && !pickDraft) {localStorage.removeItem(sessionKey());return;}
  localStorage.setItem(sessionKey(),JSON.stringify({version:1,time:Date.now(),mode,stock:{...stockSnapshot(),sourceGuide,company:$('company').value,purpose:$('purpose').value,source:$('source').value,target:$('target').value},pick:{draft:pickDraft,scans:pickScans,warehouse:pickWarehouse}}));
 } catch { message('Penyimpanan sesi tidak tersedia. Hindari menutup halaman sebelum selesai.','error'); }
}
function sourceFingerprint(data) { return JSON.stringify({company:data.company,purpose:data.purpose,items:data.items,from_warehouse:data.from_warehouse || '',to_warehouse:data.to_warehouse || ''}); }
async function restoreSession(targetRoute=routeFromHash()) {
 if(!savedSession || navigationBusy()) return;
 const requestedRoute=routes.has(targetRoute)?targetRoute:routeFromHash();
 restoringSession=true; $('restore-session').disabled=true;
 $('restore-session').textContent='Memulihkan sesi…';
 $('restore-session').classList.add('hidden');
 $('discard-session').classList.add('hidden');
 $('session-banner').classList.remove('hidden');
 $('session-info').textContent='Memeriksa dan memulihkan sesi tersimpan…';
 try {
  const s=savedSession.stock, p=savedSession.pick;
  let freshSource=null,freshPick=null;
  if(s.sourceGuide) {
   freshSource=await call('get_source_items',{source_type:s.sourceGuide.type,source_name:s.sourceGuide.name,company:s.company,purpose:s.purpose,options:s.sourceGuide.options});
   if(sourceFingerprint(freshSource)!==s.sourceGuide.fingerprint) throw new Error('Dokumen sumber sudah berubah. Hapus sesi tersimpan dan ambil dokumen kembali.');
  }
  if(p.draft) {freshPick=await call('get_draft',{name:p.draft.name},false,pickApi);if(!Array.isArray(freshPick.scans) && freshPick.modified!==p.draft.modified) throw new Error('Pick List sudah berubah atau disubmit. Hapus sesi tersimpan dan ambil draft kembali.');}
  if(!setup.companies.includes(s.company) || !setup.purposes.includes(s.purpose)) throw new Error('Perusahaan atau transaksi sesi tidak tersedia.');
  $('company').value=s.company;updateWarehouses();$('purpose').value=s.purpose;
  activeStockKey=stockKeyForPurpose(s.purpose);
  sourceGuide=s.sourceGuide;updatePurpose();$('source').value=s.source;$('target').value=s.target;
  rows=new Map(s.rows);rowId=s.rowId;sourceRack=s.sourceRack;stockUndo=[];
  for(const id of ['company','purpose']) $(id).disabled=!!sourceGuide;
  $('open-source').disabled=!!sourceGuide;$('clear-source').classList.toggle('hidden',!sourceGuide);$('source-summary').classList.toggle('hidden',!sourceGuide);
  if(sourceGuide) $('source-summary').textContent=sourceGuide.type+' · '+sourceGuide.name+' · '+s.company;
  pickDraft=freshPick;pickScans=Array.isArray(freshPick?.scans)?freshPick.scans:p.scans;pickWarehouse=p.warehouse || '';
  if(pickDraft) {
   const pickWhs=(setup?.warehouses || []).filter(w=>w.company===pickDraft.company).map(w=>w.name);
   fill($('pick-warehouse-select'),pickWhs,'Sesuai gudang di Pick List');
   $('pick-warehouse-select').value=pickWhs.includes(pickWarehouse)?pickWarehouse:'';
  }
  $('pick-search').disabled=!!pickDraft;$('pick-document').disabled=!!pickDraft;
  $('pick-load').classList.toggle('hidden',!!pickDraft);$('pick-clear').classList.toggle('hidden',!pickDraft);$('pick-print-labels')?.classList?.toggle('hidden',!pickDraft);$('pick-summary').classList.toggle('hidden',!pickDraft);
  if(pickDraft) $('pick-summary').textContent=pickSummary(pickDraft);
  for(const id of ['pick-guide-section','pick-scan-section','pick-submit-section']) $(id).classList.toggle('hidden',!pickDraft);
  // Keep the requested page visible while rebuilding the validated session.
  rebuildQrSets();render();renderPick();$('session-banner').classList.add('hidden');savedSession=null;
  for(const name of ['stock','pick']) $(name).inert=false;
  restoringSession=false;setRoute(requestedRoute,true);
  message('Sesi dipulihkan. Dokumen sumber telah diperiksa kembali; validasi stok dan izin tetap dilakukan saat submit.','success');
 } catch(e) {
  $('session-banner').classList.remove('hidden');
  $('session-info').textContent='Gagal memulihkan sesi tersimpan: '+e.message;
  message(e.message,'error');
 }
 finally {restoringSession=false;$('restore-session').disabled=false;$('restore-session').textContent='Lanjutkan sesi';$('restore-session').classList.remove('hidden');$('discard-session').classList.remove('hidden');}
}
function scanFeedback(error=false) {
 if(!feedbackEnabled) return;
 try {navigator.vibrate?.(error?[120,60,120]:50);} catch {}
 try {if(audioContext?.state!=='running') return;const oscillator=audioContext.createOscillator(),gain=audioContext.createGain();oscillator.frequency.value=error?220:880;gain.gain.value=.06;oscillator.connect(gain);gain.connect(audioContext.destination);oscillator.start();oscillator.stop(audioContext.currentTime+(error ? .18 : .08));} catch {}
}
const SOURCE_PURPOSES = {
 from: new Set(['Material Issue','Material Transfer','Send to Subcontractor','Material Transfer for Manufacture','Material Consumption for Manufacture','Return Raw Material to Customer','Subcontracting Delivery']),
 to: new Set(['Material Receipt','Material Transfer','Send to Subcontractor','Material Transfer for Manufacture','Receive from Customer','Subcontracting Return']),
 manual: new Set(['Material Receipt','Material Issue','Material Transfer','Repack'])
};
document.documentElement.dataset.theme='light';
document.querySelector('meta[name="theme-color"]').content='#ffffff';
let statusToastTimer=null, alertModalOpen=false, alertPrevFocus=null;
function openAlertModal(text) {
 const modal=$('alert-modal'), msgEl=$('alert-message');
 if(!modal || !msgEl) return false;
 if(!alertModalOpen) alertPrevFocus=document.activeElement;
 msgEl.textContent=text;
 modal.classList.remove('hidden');
 alertModalOpen=true;
 const panel=modal.querySelector?.('.alert-panel');
 try { alertPrevFocus?.blur?.(); panel?.focus?.(); } catch {}
 // Re-assert dialog focus after synchronous caller catch blocks that call input.focus().
 Promise.resolve().then(()=>{ if(alertModalOpen) try { panel?.focus?.(); } catch {} });
 return true;
}
function closeAlertModal(restoreFocus=true) {
 const modal=$('alert-modal');
 if(modal) modal.classList.add('hidden');
 const wasOpen=alertModalOpen;
 alertModalOpen=false;
 const prev=alertPrevFocus;
 alertPrevFocus=null;
 if(wasOpen && restoreFocus && prev && prev.isConnected!==false) {
  try { prev.focus?.(); } catch {}
 }
}
function message(text, kind = '') {
 clearTimeout(statusToastTimer); statusToastTimer=null;
 const el=$('status');
 const clean=String(text ?? '').trim();
 if(!clean) { clearStatus(); return; }
 el.textContent=clean;
 if(kind==='error') {
  el.className='status error'+(openAlertModal(clean)?' hidden':'');
  return;
 }
 closeAlertModal(false);
 el.className='status'+(kind?' '+kind:'');
 statusToastTimer=setTimeout(()=>{ statusToastTimer=null; if($('status')===el && !el.classList.contains('error')) el.classList.add('hidden'); },3400);
}
function csrf() { return window.frappe.csrf_token || document.cookie.split('; ').find(v => v.startsWith('csrf_token='))?.split('=')[1] || ''; }
async function call(method, args = {}, post = false, namespace = api) {
 const body = new URLSearchParams(); Object.entries(args).forEach(([k,v]) => body.set(k, typeof v === 'object' ? JSON.stringify(v) : v));
 let response;
 try {response = await fetch('/api/method/' + namespace + method + (post ? '' : '?' + body), {method:post?'POST':'GET', credentials:'include', headers:{'Accept':'application/json','X-Frappe-CSRF-Token':csrf(), ...(post?{'Content-Type':'application/x-www-form-urlencoded'}:{})}, body:post?body:undefined});}
 catch {throw new Error(method==='save_progress'?'Koneksi terputus saat menyimpan scan. Sambungkan internet lalu gunakan Muat ulang progres untuk memeriksa hasil yang tersimpan di server.':post?'Koneksi terputus saat mengirim. Hasil scan tetap tersimpan; periksa dokumen di ERPNext sebelum mengirim ulang.':'Koneksi terputus. Hasil scan tetap tersimpan; sambungkan internet dan coba lagi.');}
 let data = {};
 try {
  if (typeof response.text === 'function') {
   const rawText = await response.text();
   data = rawText ? JSON.parse(rawText) : {};
  } else {
   data = await response.json();
  }
 } catch (e) {
  if (!response.ok) throw new Error('Server bermasalah (HTTP ' + response.status + '). Periksa koneksi atau coba lagi.');
  if (e instanceof SyntaxError) throw new Error('Respons server tidak valid. Muat ulang halaman lalu coba lagi.');
  throw e;
 }
 if (!response.ok) {
  let msg = data.message || data.exc_type || 'Terjadi kesalahan';
   try {
   const messages = JSON.parse(data._server_messages || '[]').map(entry => JSON.parse(entry));
   const failure = messages.filter(entry => entry.raise_exception).pop() || messages.at(-1);
   if (failure?.message) msg = failure.message;
  } catch {}
  throw new Error(String(msg).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim());
 }
 return data.message;
}
function fill(select, options, placeholder) { const old = select.value; select.replaceChildren(new Option(placeholder, '')); options.forEach(x => select.add(new Option(x, x))); if (options.includes(old)) select.value = old; }
function fillPurposes() {
 const purpose=$('purpose').value || 'Material Transfer';
 $('purpose').replaceChildren(...setup.purposes.map(value=>new Option(value,value)));
 $('source-purpose').replaceChildren(new Option('Pilih aksi sumber',''));
 $('purpose').value=setup.purposes.includes(purpose)?purpose:setup.purposes[0];
}
function updateWarehouses() {
 const company = $('company').value; const options = setup.warehouses.filter(x => x.company === company).map(x => x.name);
 fill($('source'), options, 'Pilih gudang asal'); fill($('target'), options, 'Pilih gudang tujuan');
  scannedWarehouse = ''; sourceRack=''; renderWarehouse();
}
function syncStockHeading() {
 const p=$('purpose').value;
 const titles={'Material Transfer':'Pindah Gudang','Material Receipt':'Terima Barang','Material Issue':'Keluarkan Barang','Repack':'Repack'};
 const countSuffix=rows.size?` (${rows.size})`:'';
 const submitLabels={'Material Transfer':'Validasi Pindah'+countSuffix,'Material Receipt':'Validasi Terima'+countSuffix,'Material Issue':'Validasi Keluar'+countSuffix,'Repack':'Validasi Repack'+countSuffix};
 $('stock-title').textContent=titles[p] || p || 'Stock Entry';
 const actionKey=stockKeyForPurpose(p);
 $('stock').dataset.action=actionKey;
 const modeTags={transfer:'TRANSFER',receive:'TERIMA',issue:'KELUAR STOK',repack:'REPACK'};
 if($('stock-mode-tag')) $('stock-mode-tag').textContent=modeTags[actionKey] || actionKey.toUpperCase();
 $('open-source').textContent='Dari Dokumen';
 if(!busy) $('save').textContent=submitLabels[p] || ('Validasi & Simpan'+countSuffix);
 $('stock-mode-pills').classList.add('hidden');
 const manualRepack=isManualRepack();
 $('repack-role-tabs').classList.toggle('hidden',!manualRepack);
 if(manualRepack) {
  const srcCount=[...rows.values()].filter(r=>r.repack_role==='source').length;
  const tgtCount=[...rows.values()].filter(r=>r.repack_role==='target').length;
  $('repack-role-source').textContent='1. Barang Asal'+(srcCount?` (${srcCount})`:'');
  $('repack-role-target').textContent='2. Barang Hasil'+(tgtCount?` (${tgtCount})`:'');
  $('repack-role-source').classList.toggle('active',repackRole==='source');
  $('repack-role-target').classList.toggle('active',repackRole==='target');
 }
 renderRouteStrip();
}
function renderRouteStrip() {
 const p=$('purpose').value;
 const mixed=['Manufacture','Repack','Disassemble'].includes(p);
 const showFrom=!!sourceGuide || SOURCE_PURPOSES.from.has(p) || mixed;
 const showTo=!!sourceGuide || SOURCE_PURPOSES.to.has(p) || mixed;
 $('route-from-box').classList.toggle('hidden',!showFrom);
 $('route-to-box').classList.toggle('hidden',!showTo);
 $('route-arrow').classList.toggle('hidden',!(showFrom && showTo));
 const fromVal=$('source').value || (sourceGuide?'Sesuai dokumen':'');
 const toVal=$('target').value || (sourceGuide?'Sesuai dokumen':'');
 $('route-from-val').textContent=fromVal || 'Belum dipilih';
 $('route-to-val').textContent=toVal || 'Belum dipilih';
 $('route-from-box').dataset.ready=fromVal?'1':'0';
 $('route-to-box').dataset.ready=toVal?'1':'0';
}
function openStockPreset(targetPurpose) {
 navigate(stockKeyForPurpose(targetPurpose));
}
function updatePurpose() {
 const p=$('purpose').value;
 const mixed=['Manufacture','Repack','Disassemble'].includes(p);
 $('source-wrap').classList.toggle('hidden',!SOURCE_PURPOSES.from.has(p) && !mixed);
 $('target-wrap').classList.toggle('hidden',!SOURCE_PURPOSES.to.has(p) && !mixed);
 $('camera-button').disabled=!SOURCE_PURPOSES.manual.has(p) && !sourceGuide;
 $('camera-button').title=$('camera-button').disabled?'Ambil item dari dokumen terlebih dahulu.':'';
 syncStockHeading();
  scannedWarehouse=''; sourceRack=''; renderWarehouse();
}
function rowGuide(row) { return sourceGuide?.items.find(item=>item.key===row.guide_key) || null; }
function pendingTargetRows() { return [...rows.values()].filter(row=>guideNeedsWarehouse(rowGuide(row),$('purpose').value,'t_warehouse') && !row.target_rack_code); }
function requiresSourceRack() {
 return sourceGuide ? sourceGuide.items.some(row=>guideNeedsWarehouse(row,$('purpose').value,'s_warehouse') && guideProgress(row.key)<row.stock_qty-0.000001) : SOURCE_PURPOSES.from.has($('purpose').value);
}
function formatRemainingPreview(pending, maxItems = 3) {
 if(!pending.length) return '';
 const shown=pending.slice(0,maxItems).map(item=>`${item.name} (${item.rem})`);
 if(pending.length>maxItems) shown.push(`+${pending.length-maxItems} lainnya`);
 return 'Sisa: '+shown.join(', ');
}
function updateCameraPrompt() {
  const expEl=$('camera-expected');
  expEl?.classList?.remove('done');
  if(mode==='inquiry') { $('camera-title').textContent='Cek Barang / Gudang';$('camera-help').textContent='Arahkan kamera ke barcode, Product QR, atau QR gudang.';$('camera-steps').replaceChildren();expEl.textContent='';$('camera-count').textContent='';$('undo-camera').classList.add('hidden');$('reset-camera-rack').classList.add('hidden');return; }
  if(mode==='opname') { $('camera-title').textContent='Scan Stock Opname';$('camera-help').textContent='Scan label kemasan utuh (Parent/Item).';$('camera-steps').replaceChildren();expEl.textContent='Gudang: '+(opnameWarehouse || '-');$('camera-count').textContent=opnameEntries.length+' catat';$('undo-camera').classList.add('hidden');$('reset-camera-rack').classList.add('hidden');return; }
  if(mode==='packing') { $('camera-title').textContent='Scan Produk untuk Packing';$('camera-help').textContent='Scan semua QR produk. Setelah selesai, tutup kamera dan pilih Selesai & Cetak QR Box.';$('camera-steps').replaceChildren();expEl.textContent=packingBox?.box_id || 'Scan QR produk, belum dibuat box';$('camera-count').textContent=(packingBox?.total_qty || packingPending.length)+' produk';$('undo-camera').classList.add('hidden');$('reset-camera-rack').classList.add('hidden');return; }
 if(mode==='delivery') {
  $('camera-title').textContent='Scan Delivery Note';
  $('camera-help').textContent='Arahkan kamera ke QR Delivery Note.';
 } else if(mode==='pickcheck') {
  const pending=pickCheckDoc?pickCheckDoc.items.filter(r=>pickCheckProgress(r)<r.stock_qty-0.000001).map(r=>({
   name:r.item_name || r.item_code,
   rem:`${Number(((r.stock_qty-pickCheckProgress(r))/(r.conversion_factor || 1)).toFixed(3))} ${r.uom}`,
  })):[];
  const doneCount=pickCheckDoc?(pickCheckDoc.items.length-pending.length):0;
  $('camera-title').textContent='Ambil Barang';
  $('camera-help').textContent='Scan barcode atau QR produk yang diambil.';
  if(pickCheckDoc && !pending.length) {
   expEl.textContent=`MR ${pickCheckDoc.name} · Semua barang lengkap! Tutup kamera untuk selesai.`;
   expEl?.classList?.add('done');
  } else {
   expEl.textContent=pickCheckDoc?[('MR: '+pickCheckDoc.name),formatRemainingPreview(pending)].filter(Boolean).join(' · '):'';
  }
  $('camera-count').textContent=pickCheckDoc?(doneCount+' / '+pickCheckDoc.items.length+' lengkap'):'';
 } else if(mode==='orderpack') {
  const box=activeOrderPackBox();
  const pending=orderPackDoc?orderPackDoc.items.filter(r=>orderPackRowPacked(r)<r.remaining_qty-1e-6).map(r=>({
   name:r.item_name || r.item_code,
   rem:`${Number((r.remaining_qty-orderPackRowPacked(r)).toFixed(3))} ${r.uom}`,
  })):[];
  const doneRows=orderPackDoc?(orderPackDoc.items.length-pending.length):0;
  $('camera-title').textContent=box?`Scan ke Box #${box.caseNo} (${box.category})`:'Scan ke Box Packing';
  $('camera-help').textContent='Scan barcode atau QR barang yang dimasukkan ke box aktif.';
  if(orderPackDoc && !pending.length) {
   expEl.textContent=(box?`Box #${box.caseNo} (${box.category}) · `:'')+'Semua barang lengkap! Tutup kamera untuk submit.';
   expEl?.classList?.add('done');
  } else {
   const boxInfo=box?`Box #${box.caseNo} (${box.category}) · ${box.scans.length} scan`:'Pilih box terlebih dahulu';
   expEl.textContent=[boxInfo,formatRemainingPreview(pending)].filter(Boolean).join(' · ');
  }
  $('camera-count').textContent=orderPackDoc?`${doneRows} / ${orderPackDoc.items.length} lengkap`:'';
 } else if(mode==='pick') {
  const chosenWh=$('pick-warehouse-select')?.value || pickWarehouse;
  const pending=pickDraft?pickDraft.items.filter(r=>pickProgress(r)<r.stock_qty-0.000001).map(r=>({
   name:r.item_name || r.item_code,
   rem:`${Number(((r.stock_qty-pickProgress(r))/(r.conversion_factor || 1)).toFixed(3))} ${r.uom}`,
  })):[];
  const doneCount=pickDraft?(pickDraft.items.length-pending.length):0;
  $('camera-title').textContent='Scan Label Produk';
  $('camera-help').textContent='Arahkan kamera ke barcode atau QR produk sesuai Pick List.';
  if(pickDraft && !pending.length) {
   expEl.textContent='Semua barang Pick List lengkap! Tutup kamera untuk submit.';
   expEl?.classList?.add('done');
  } else {
   expEl.textContent=['Gudang: '+(chosenWh || 'sesuai Pick List'),formatRemainingPreview(pending)].filter(Boolean).join(' · ');
  }
  $('camera-count').textContent=pickDraft?`${doneCount} / ${pickDraft.items.length} lengkap`:'';
 } else if(isManualRepack()) {
  const isSrc=repackRole==='source';
  $('camera-title').textContent=isSrc?'Scan Barang Asal (Keluar)':'Scan Barang Hasil (Masuk)';
  $('camera-help').textContent=isSrc?'Arahkan kamera ke label barang yang dibuka/dipecah.':'Arahkan kamera ke label barang hasil repack.';
  $('camera-expected').textContent=isSrc?('Gudang asal: '+($('source').value || '-')):('Gudang tujuan: '+($('target').value || '-'));
 } else {
  const p=$('purpose').value;
  const routeText=[SOURCE_PURPOSES.from.has(p)?($('source').value || (sourceGuide?'dokumen':'-')):'',SOURCE_PURPOSES.to.has(p)?($('target').value || (sourceGuide?'dokumen':'-')):''].filter(Boolean).join(' → ');
  $('camera-title').textContent='Scan Label Produk';
  $('camera-help').textContent='Arahkan kamera ke barcode atau QR label produk.';
  if(sourceGuide) {
   const pending=sourceGuide.items.filter(r=>guideProgress(r.key)<r.stock_qty-0.000001).map(r=>({
    name:r.item_name || r.item_code,
    rem:`${Number(((r.stock_qty-guideProgress(r.key))/((r.stock_qty/r.qty) || 1)).toFixed(3))} ${r.uom}`,
   }));
   const doneCount=sourceGuide.items.length-pending.length;
   if(!pending.length) {
    expEl.textContent='Semua barang panduan lengkap! Tutup kamera untuk submit.';
    expEl?.classList?.add('done');
   } else {
    expEl.textContent=[routeText?'Gudang: '+routeText:'',formatRemainingPreview(pending)].filter(Boolean).join(' · ');
   }
   $('camera-count').textContent=`${doneCount} / ${sourceGuide.items.length} lengkap`;
  } else {
   expEl.textContent=routeText?'Gudang: '+routeText:'';
  }
 }
 $('camera-steps').replaceChildren();
 const pick=mode==='pick', pickCheck=mode==='pickcheck', orderPack=mode==='orderpack';
 if(mode==='delivery') $('camera-expected').textContent='';
 const canUndo=mode!=='delivery' && (orderPack?(activeOrderPackBox()?.scans?.length>0):pickCheck?pickCheckScans.length>0:pick?pickScans.length>0:stockUndo.length>0);
 $('undo-camera').classList.toggle('hidden',!canUndo);$('undo-camera').disabled=!!scanTask || busy || pickBusy || !canUndo;
 $('undo-stock').disabled=!!scanTask || busy || !stockUndo.length;
 $('undo-stock').classList.toggle('hidden',!stockUndo.length);
 $('pick-reload').disabled=pickBusy || !!scanTask;
 $('pick-clear').disabled=pickBusy || !!scanTask;
 if($('pick-print-labels')) $('pick-print-labels').disabled=pickBusy || !!scanTask;
 $('reset-camera-rack').classList.add('hidden');
}
function renderWarehouse() {
 const p=$('purpose').value;
 const needFrom=SOURCE_PURPOSES.from.has(p), needTo=SOURCE_PURPOSES.to.has(p);
 const fromWh=$('source').value, toWh=$('target').value;
 let ctx='';
 if(!sourceGuide) {
  if(p==='Repack') {
   ctx=repackRole==='source'?(!fromWh?'Pilih Gudang asal terlebih dahulu.':''):(!toWh?'Pilih Gudang tujuan terlebih dahulu.':'');
  } else if(needFrom && needTo) {
   ctx=(!fromWh || !toWh)?'Pilih Gudang asal dan Gudang tujuan terlebih dahulu.':fromWh===toWh?'Gudang asal dan tujuan harus berbeda.':'';
  } else if(needTo && !toWh) {
   ctx='Pilih Gudang tujuan terlebih dahulu.';
  } else if(needFrom && !fromWh) {
   ctx='Pilih Gudang asal terlebih dahulu.';
  }
 }
 $('warehouse-context').textContent=ctx;
 $('warehouse-context').classList.toggle('hidden',!ctx);
 $('clear-warehouse').classList.add('hidden');
 renderRouteStrip();
 updateCameraPrompt();
}
function updateSourceTypes() {
 const purpose=$('purpose').value;
 const perPurpose=setup?.sources?.[purpose];
 const options=Array.isArray(perPurpose) && perPurpose.length ? [...new Set(perPurpose)] : [...new Set(Object.values(setup?.sources || {}).flat())];
 const selected=$('source-type').value;
 $('source-type').replaceChildren(new Option('Pilih sumber item',''));
 options.forEach(type=>$('source-type').add(new Option(type,type)));
 if(options.includes(selected)) $('source-type').value=selected;
 else if(selected) $('source-search').value='';
 updateSourceFields();
}
function updateSourceFields() {
 const type=$('source-type').value;
 $('source-document-fields').classList.toggle('hidden', !type || type==='Expired Batches');
 const hasPurpose=['BOM','Work Order'].includes(type);
 $('source-purpose-fields').classList.toggle('hidden', !hasPurpose);
 if(hasPurpose) {
  const current=$('source-purpose').value, compatible=setup.purposes.filter(value=>(setup.sources[value] || []).includes(type));
  $('source-purpose').replaceChildren(...compatible.map(value=>new Option(value,value)));
  const preferred=compatible.includes('Manufacture')?'Manufacture':compatible[0] || '';
  $('source-purpose').value=compatible.includes(current)?current:preferred;
 } else $('source-purpose').replaceChildren(new Option('Pilih aksi sumber',''));
 $('source-company-fields').classList.toggle('hidden', type!=='Expired Batches');
 const hasQty=['BOM','Work Order','Source Stock Entry'].includes(type);
 $('source-qty-fields').classList.toggle('hidden',!hasQty);
 $('source-exploded-wrap').classList.toggle('hidden',type!=='BOM');
 if(type==='BOM') $('source-qty').previousElementSibling.textContent='Jumlah BOM';
 else if(type==='Work Order' && $('source-purpose').value==='Disassemble') {
  $('source-qty').previousElementSibling.textContent='Jumlah yang dibongkar';
  if(!$('source-qty').value) $('source-qty').value='1';
 }
 else if(type==='Work Order') $('source-qty').previousElementSibling.textContent='Jumlah produksi (kosong = sisa Work Order)';
 else if(type==='Source Stock Entry') $('source-qty').previousElementSibling.textContent='Jumlah yang dibongkar';
 $('fetch-source').disabled=!type;
 if (type && type!=='Expired Batches') loadSourceNames();
}
async function loadSourceNames() {
 const type=$('source-type').value;
 if (!type || type==='Expired Batches' || $('source-modal').classList.contains('hidden')) return;
  const request=++sourceListRequest;
  $('source-list-status').textContent='Memuat dokumen…';$('source-document-list').replaceChildren();$('source-selected').textContent='';
 try {
  const action=['BOM','Work Order'].includes(type)?$('source-purpose').value:'';
   const result=await call('list_sources',{source_type:type,company:$('company').value,purpose:action,query:$('source-search').value});
  if (request!==sourceListRequest) return;
   const docs=result.map(doc=>typeof doc==='string'?{name:doc,group_key:type,group_label:type,purpose:type}:doc);
   const selected=$('source-document').value;fill($('source-document'),docs.map(doc=>doc.name),'Pilih dokumen');
   $('source-document').value=docs.some(doc=>doc.name===selected)?selected:'';
   renderSourceDocuments(docs);$('source-list-status').textContent=docs.length?docs.length+' dokumen · klik kelompok untuk melihat detail':'Tidak ada dokumen yang cocok.';
 } catch(e) { if (request===sourceListRequest) {$('source-list-status').textContent='Gagal memuat dokumen.';sourceMessage(e.message);} }
}
function renderSourceDocuments(docs) {
 const list=$('source-document-list');list.replaceChildren();const selected=$('source-document').value,groups=new Map();
 docs.forEach(doc=>{if(!groups.has(doc.group_key)) groups.set(doc.group_key,{label:doc.group_label,docs:[]});groups.get(doc.group_key).docs.push(doc);});
 for(const group of groups.values()) {
  const section=document.createElement('details');section.className='pick-customer-group';section.open=group.docs.some(doc=>doc.name===selected);
  const summary=document.createElement('summary'),name=document.createElement('strong'),count=document.createElement('span'),chevron=document.createElement('span');
  name.textContent=group.label;count.className='count';count.textContent=group.docs.length+' dokumen';chevron.className='customer-chevron';chevron.setAttribute('aria-hidden','true');summary.append(name,count,chevron);section.append(summary);
  for(const doc of group.docs) {
   const card=document.createElement('div');card.className='pick-document-card'+(doc.name===selected?' selected':'');
   const bar=document.createElement('div');bar.className='bar';const title=document.createElement('strong');title.textContent=doc.name;bar.append(title);
   if(doc.status) {const badge=document.createElement('span');badge.className='picking-badge';badge.textContent=doc.status;bar.append(badge);}card.append(bar);
   for(const text of [[doc.purpose,doc.company].filter(Boolean).join(' · '),doc.source_warehouses?.length?'Asal: '+doc.source_warehouses.join(', '):'',doc.target_warehouses?.length?'Tujuan: '+doc.target_warehouses.join(', '):'',doc.date?'Tanggal: '+doc.date:'']) {
    if(!text) continue;const line=document.createElement('p');line.textContent=text;card.append(line);
   }
   const button=document.createElement('button');button.type='button';button.textContent=doc.name===selected?'✓ Dokumen dipilih':'Pilih dokumen';button.addEventListener('click',()=>{$('source-document').value=doc.name;renderSourceDocuments(docs);});card.append(button);section.append(card);
  }
  list.append(section);
 }
 $('source-selected').textContent=selected?'Dipilih: '+selected+' · lanjutkan dengan Muat Item':'';
}
function sourceMessage(text) { $('source-error').textContent=text; $('source-error').classList.toggle('hidden',!text); }
function openSource() {
 if (sourceGuide) return;
 $('source-company').value=$('company').value;
 sourceMessage(''); $('source-modal').classList.remove('hidden'); document.body.classList.add('scanning');
 updateSourceTypes(); $('source-type').focus();
}
function closeSource() {
 sourceListRequest++; sourceMessage(''); $('source-modal').classList.add('hidden'); document.body.classList.remove('scanning');
 $('open-source').focus();
}
function sourceOptions() {
 const type=$('source-type').value, value=$('source-qty').value;
 const qty=value?Number(value):(type==='Work Order' && $('source-purpose').value!=='Disassemble'?null:1);
 return {qty,fetch_exploded:$('source-exploded').checked?1:0};
}
async function fetchSource() {
 const type=$('source-type').value, name=type==='Expired Batches'?'':$('source-document').value;
 if (!type || (type!=='Expired Batches' && !name)) { sourceMessage('Pilih dokumen sumber terlebih dahulu.'); return; }
 if (rows.size) { sourceMessage('Hapus daftar scan sebelum mengambil item dari sumber.'); return; }
 sourceLoading=true;const button=$('fetch-source'); button.disabled=true; button.textContent='Memuat...';
 try {
  const options=sourceOptions();
  const action=['BOM','Work Order'].includes(type)?$('source-purpose').value:'';
  const data=await call('get_source_items',{source_type:type,source_name:name,company:type==='Expired Batches' ? $('source-company').value : $('company').value,purpose:action,options});
  if (![...$('company').options].some(option=>option.value===data.company)) throw new Error('Perusahaan sumber tidak tersedia untuk pengguna ini.');
  $('company').value=data.company; updateWarehouses();
  $('source').value=''; $('target').value='';
  $('purpose').value=data.purpose; updatePurpose();
   sourceGuide={type,name,options,items:data.items,fingerprint:sourceFingerprint(data)};stockUndo=[];
  updatePurpose();
  if (data.from_warehouse && [...$('source').options].some(option=>option.value===data.from_warehouse)) $('source').value=data.from_warehouse;
  if (data.to_warehouse && [...$('target').options].some(option=>option.value===data.to_warehouse)) $('target').value=data.to_warehouse;
  for (const id of ['company','purpose']) $(id).disabled=true;
  $('open-source').disabled=true; $('clear-source').classList.remove('hidden');
  $('source-summary').textContent=type+(name ? ' · '+name : '')+' · '+data.purpose+' · '+data.company;
  $('source-summary').classList.remove('hidden');
  closeSource(); render(); message(data.items.length+' baris item dimuat sebagai panduan scan.','success');
 } catch(e) { sourceMessage(e.message); }
 finally { sourceLoading=false;button.disabled=!!sourceGuide || !type; button.textContent='Muat Item'; }
}
function clearSource() {
 if (rows.size && !window.confirm('Hapus sumber dan seluruh hasil scan saat ini?')) return;
  sourceGuide=null; rows.clear(); scannedQrValues.clear(); scannedWarehouse=''; sourceRack=''; renderWarehouse();
  stockUndo=[];updatePurpose();
 for (const id of ['company','purpose']) $(id).disabled=false;
 $('open-source').disabled=false; $('clear-source').classList.add('hidden'); $('source-summary').classList.add('hidden');
  $('source-type').value=''; $('source-search').value=''; $('source-document').replaceChildren(); $('source-purpose').replaceChildren(new Option('Pilih aksi sumber','')); updateSourceTypes(); render(); clearStatus();
}
function guideProgress(key) {
 let total=0;
 rows.forEach(row=>{if(row.guide_key===key) total+=row.qty*row.conversion_factor;});
 return total;
}
function applySourceWarehouse(field) {
 if (!sourceGuide) return;
 const selected=$(field==='s_warehouse'?'source':'target').value;
  rows.forEach(row=>{
   if(row.source_rack_code || row.target_rack_code) return;
   const guide=sourceGuide.items.find(item=>item.key===row.guide_key);
  if (guideNeedsWarehouse(guide,$('purpose').value,field)) row[field]=selected || guide?.[field] || '';
 });
 scannedWarehouse=''; renderWarehouse(); render();
}
function guideNeedsWarehouse(guide,purpose,field) {
 if (!guide) return field==='s_warehouse'?SOURCE_PURPOSES.from.has(purpose):SOURCE_PURPOSES.to.has(purpose);
 if (purpose==='Manufacture' || purpose==='Repack') {
  const output=guide.is_finished_item || guide.secondary_item_type || guide.valuation_type;
  return field===(output?'t_warehouse':'s_warehouse');
 }
 if (purpose==='Disassemble') {
  const from=Boolean(guide.s_warehouse || guide.is_finished_item || guide.secondary_item_type || guide.valuation_type);
  return field===(from?'s_warehouse':'t_warehouse');
 }
 return field==='s_warehouse'?SOURCE_PURPOSES.from.has(purpose):SOURCE_PURPOSES.to.has(purpose);
}
function scanWarehouseField(guide) {
 const purpose=$('purpose').value;
 if (purpose==='Manufacture' || purpose==='Repack') return guideNeedsWarehouse(guide,purpose,'t_warehouse')?'t_warehouse':'s_warehouse';
 if (purpose==='Disassemble') return guideNeedsWarehouse(guide,purpose,'s_warehouse')?'s_warehouse':'t_warehouse';
 if (SOURCE_PURPOSES.to.has(purpose) && !SOURCE_PURPOSES.from.has(purpose)) return 't_warehouse';
 return 's_warehouse';
}
function guideComplete() { return !sourceGuide || sourceGuide.items.every(row=>Math.abs(guideProgress(row.key)-row.stock_qty)<=0.000001); }
function renderGuide() {
 const section=$('guide-section'), list=$('guide-list'); list.replaceChildren();
 section.classList.toggle('hidden',!sourceGuide);
 if (!sourceGuide) return;
 let done=0;
 const gPending=[], gDone=[];
 sourceGuide.items.forEach(row=>{
  const progress=guideProgress(row.key), quantityComplete=Math.abs(progress-row.stock_qty)<=0.000001;
  const scanned=[...rows.values()].filter(item=>item.guide_key===row.key);
  const racksComplete=scanned.every(item=>(!guideNeedsWarehouse(row,$('purpose').value,'s_warehouse') || !!item.source_rack_code) && (!guideNeedsWarehouse(row,$('purpose').value,'t_warehouse') || !!item.target_rack_code));
  const complete=quantityComplete && racksComplete;
  if(complete) { done++; gDone.push({row,progress,quantityComplete,complete}); } else gPending.push({row,progress,quantityComplete,complete});
 });
 [...gPending,...gDone].forEach(({row,progress,quantityComplete,complete})=>{
   const div=document.createElement('div'); div.className='pick-row'+(complete?' done':'');
   const heading=document.createElement('div'); heading.className='bar';
   const name=document.createElement('strong'); name.textContent=(complete?'✓ ':'')+(row.item_name || row.item_code);
   const count=document.createElement('span'); count.textContent=Number((progress/(row.stock_qty/row.qty)).toFixed(3))+' / '+row.qty+' '+row.uom;
   heading.append(name,count);
  const field=guideNeedsWarehouse(row,$('purpose').value,'s_warehouse')?'s_warehouse':'t_warehouse';
  const warehouse=$(field==='s_warehouse'?'source':'target').value || row[field] || '';
   const route=[guideNeedsWarehouse(row,$('purpose').value,'s_warehouse') ? row.s_warehouse || $('source').value || 'pilih gudang asal' : '',guideNeedsWarehouse(row,$('purpose').value,'t_warehouse') ? row.t_warehouse || $('target').value || 'pilih gudang tujuan' : ''].filter(Boolean).join(' → ') || warehouse;
    const meta=document.createElement('small'); meta.textContent=[row.item_code,row.batch_no?'Batch: '+row.batch_no:'',route].filter(Boolean).join(' · ');
    div.append(heading,meta);
    const state=document.createElement('span');state.className='scan-row-state';state.textContent=complete?'Siap submit':quantityComplete?'Jumlah lengkap · pilih gudang asal/tujuan':'Menunggu jumlah scan lengkap';div.append(state);list.append(div);
 });
 $('guide-count').textContent=done+' / '+sourceGuide.items.length+' lengkap';
}
function clearStatus() { clearTimeout(statusToastTimer); statusToastTimer=null; closeAlertModal(false); $('status').className='status hidden'; $('status').textContent=''; }
function deliveryHistory() { try { const saved=JSON.parse(localStorage.getItem('scan_dn_history') || '[]'); return Array.isArray(saved) ? saved : []; } catch { return []; } }
function renderDeliveryHistory() {
 const history=deliveryHistory(), list=$('delivery-history'); list.replaceChildren();
 $('delivery-history-section').classList.toggle('hidden',!history.length);
 history.forEach(entry=>{
  const row=document.createElement('div'); row.className='dn-history-row';
  const name=document.createElement('strong'); name.textContent=entry.delivery_note || entry.dn || '';
  const detail=document.createElement('small'); detail.textContent=[entry.customer,entry.trip,entry.already_visited?'Sudah ditandai':'Visited',entry.ts ? new Date(entry.ts).toLocaleString('id-ID') : ''].filter(Boolean).join(' · ');
  row.append(name,detail); list.append(row);
 });
}
async function submitDelivery(value) {
 const deliveryNote=String(value || '').trim(); if(!deliveryNote || deliveryBusy) return;
 deliveryBusy=true; $('delivery-submit').disabled=true; $('delivery-submit').textContent='Menandai...';
 try {
  const result=await call('mark_stop_visited',{delivery_note:deliveryNote},true,deliveryApi);
  const history=[{...result,ts:new Date().toISOString()},...deliveryHistory()].slice(0,10);
  try { localStorage.setItem('scan_dn_history',JSON.stringify(history)); } catch {}
  renderDeliveryHistory(); $('delivery-input').value='';
  const text=(result.already_visited?'Sudah ditandai: ':'Berhasil: ')+result.delivery_note+' · '+result.customer+' · '+result.trip+' ['+result.trip_status+']';
  message(text,result.already_visited?'':'success'); $('delivery-input').focus();
 } catch(e) { message(e.message,'error'); }
 finally { deliveryBusy=false; $('delivery-submit').disabled=false; $('delivery-submit').textContent='Tandai'; }
}
function render() {
 for(const id of ['company','purpose']) $(id).disabled=!!sourceGuide || !!rows.size;
 const hasSourceRow=[...rows.values()].some(r=>!!r.s_warehouse);
 const hasTargetRow=[...rows.values()].some(r=>!!r.t_warehouse);
 $('source').disabled=hasSourceRow;
 $('target').disabled=hasTargetRow;
 const list = $('items'); list.replaceChildren();
 if (!rows.size) {
  const empty = document.createElement('p');
  empty.className = 'empty-state';
  empty.textContent = 'Belum ada barang. Tekan Scan atau tembak barcode.';
  list.append(empty);
 }
 rows.forEach((item, key) => {
  const div = document.createElement('div'); div.className = 'item';
  const info = document.createElement('div'); info.className = 'item-info';
  const name = document.createElement('strong');
  if(item.repack_role || item.label_type==='Mother') {
   if(item.repack_role) {
    const badge=document.createElement('span');
    badge.className='repack-badge '+item.repack_role;
    badge.textContent=item.repack_role==='source'?'ASAL':'HASIL';
    name.append(badge);
   }
   if(item.label_type==='Mother') {
    const mBadge=document.createElement('span');
    mBadge.className='repack-badge mother';
    mBadge.textContent='PARENT';
    name.append(mBadge);
   }
   name.append(document.createTextNode(item.item_name || item.item_code));
  } else {
   name.textContent = item.item_name || item.item_code;
  }
    const route=item.repack_role ? (item.repack_role==='source' ? 'Keluar: '+item.s_warehouse : 'Masuk: '+item.t_warehouse) : [item.source_rack_code ? item.s_warehouse : '',guideNeedsWarehouse(rowGuide(item),$('purpose').value,'t_warehouse') ? item.t_warehouse || 'pilih gudang tujuan' : ''].filter(Boolean).join(' → ');
   const details = [item.item_code, item.uom, item.batch_no ? 'Batch: ' + item.batch_no : '', item.qr_values?.length ? item.qr_values.length + ' label QR' : '', item.serial_no ? 'Serial: ' + item.serial_no.replaceAll('\n', ', ') : '', route, (item.has_serial_no && !item.serial_no) || (item.has_batch_no && !item.batch_no) ? 'Scan serial/batch sebelum submit' : ''].filter(Boolean);
  const meta = document.createElement('small'); meta.textContent = details.join(' · ');
  info.append(name, meta);
  const qtyBadge = document.createElement('span');
  qtyBadge.className = 'item-qty';
  qtyBadge.textContent = fmtInquiryQty(item.qty) + (item.uom ? ' ' + item.uom : '');
  const remove = document.createElement('button'); remove.type='button'; remove.className='btn-icon-remove'; remove.setAttribute('aria-label','Hapus ' + item.item_code); remove.addEventListener('click', () => {if(scanTask || busy) return; checkpointStock(); (item.qr_values || []).forEach(code=>scannedQrValues.delete(code)); rows.delete(key); render(); });
  div.append(info, qtyBadge, remove); list.append(div);
 });
    $('count').textContent = rows.size + ' item'; $('camera-count').textContent = rows.size + ' baris'; $('save').disabled = !rows.size || busy || !guideComplete() || !!pendingTargetRows().length || !repackReady(); syncStockHeading(); renderGuide(); renderWarehouse();persistSession();
}
function scanStockRack(warehouse) {
 const pending=pendingTargetRows();
 if(pending.length) {
  for(const row of pending) {
   const guide=sourceGuide?.items.find(item=>item.key===row.guide_key);
   const expected=guide?.t_warehouse || $('target').value;
   if(expected && expected!==warehouse) throw new Error('Rak tujuan untuk '+row.item_code+' harus '+expected);
  }
   if(pending.some(row=>row.source_rack_code===warehouse)) throw new Error('Rak asal dan tujuan harus berbeda.');
   checkpointStock();pending.forEach(row=>{row.t_warehouse=warehouse;row.target_rack_code=warehouse;});
   sourceRack=''; render(); return 'Rak tujuan '+warehouse+' cocok. Lanjutkan kelompok berikutnya.';
  }
  if(!requiresSourceRack()) throw new Error('Scan barang dahulu, kemudian rak tujuan.');
  if(sourceGuide && !sourceGuide.items.some(row=>guideNeedsWarehouse(row,$('purpose').value,'s_warehouse') && guideProgress(row.key)<row.stock_qty-0.000001 && (!row.s_warehouse || row.s_warehouse===warehouse))) throw new Error('Rak asal tidak cocok dengan panduan yang belum selesai.');
  if($('source').value && $('source').value!==warehouse && !sourceGuide?.items.some(row=>row.s_warehouse===warehouse)) throw new Error('Rak asal harus sesuai dokumen: '+$('source').value);
  checkpointStock();sourceRack=warehouse; renderWarehouse();persistSession(); return 'Rak asal '+warehouse+' siap. Scan barang.';
}
function scanToast(text, kind = '') {
 scanFeedback(kind==='error');
 if(kind==='error') message(text,'error');
 const toast=document.createElement('div'); toast.className='scan-toast ' + kind; toast.textContent=text;
 $('scan-toasts').append(toast);
 while ($('scan-toasts').children.length > 3) $('scan-toasts').firstElementChild.remove();
 toast.addEventListener('animationend', () => toast.remove(), {once:true});
}
async function resolveScan(code) {
 if (!sourceGuide && !SOURCE_PURPOSES.manual.has($('purpose').value)) throw new Error('Pilih Dari Dokumen dan muat panduan item sebelum scan.');
 if (scannedQrValues.has(code)) throw new Error('QR ini sudah discan dalam Stock Entry ini.');
  const item=await call('lookup_item', {code, company:$('company').value});
  if (item.warehouse) {
    throw new Error('Scan label produk, bukan QR gudang.');
  }
 if (item.qr_value && scannedQrValues.has(item.qr_value)) throw new Error('QR ini sudah discan dalam Stock Entry ini.');
 if (item.serial_no && [...rows.values()].some(row => row.serial_no?.split('\n').includes(item.serial_no))) throw new Error('Serial No ' + item.serial_no + ' sudah discan.');
 let guide=null;
  if (sourceGuide) {
   guide=sourceGuide.items.find(row=>{
     if (row.item_code!==item.item_code || (row.batch_no && row.batch_no!==item.batch_no)) return false;
    return guideProgress(row.key)<row.stock_qty-0.000001;
   });
   if (!guide) throw new Error('Item tidak ada dalam panduan atau jumlahnya sudah terpenuhi.');
  }
   const manualRepack=isManualRepack();
   const needsSource=manualRepack ? repackRole==='source' : guideNeedsWarehouse(guide,$('purpose').value,'s_warehouse');
   const needsTarget=manualRepack ? repackRole==='target' : guideNeedsWarehouse(guide,$('purpose').value,'t_warehouse');
   const selectedSource=needsSource ? (guide?.s_warehouse || $('source').value) : '';
   const selectedTarget=needsTarget ? (guide?.t_warehouse || $('target').value) : '';
   if(needsSource && !selectedSource) throw new Error('Pilih Gudang asal terlebih dahulu.');
   if(needsTarget && !selectedTarget) throw new Error('Pilih Gudang tujuan terlebih dahulu.');
   if(!manualRepack && needsSource && needsTarget && selectedSource===selectedTarget) throw new Error('Gudang asal dan gudang tujuan harus berbeda.');
   if(manualRepack && needsTarget && [...rows.values()].some(r=>r.repack_role==='target' && r.item_code!==item.item_code)) throw new Error('Manual Repack mendukung 1 jenis barang hasil per transaksi.');
   const matchRow=(row,key)=>row.item_code===item.item_code && (!key || row.guide_key===key) && (!manualRepack || row.repack_role===repackRole) && (sourceGuide || !item.explicit_uom || row.uom===item.uom) && (!!row.qr_values?.length===!!item.qr_value) && (item.qr_value ? (row.batch_no || '')===(item.batch_no || '') : (!item.batch_no || !row.batch_no || row.batch_no===item.batch_no)) && (!needsSource || row.s_warehouse===selectedSource) && (!needsTarget || row.t_warehouse===selectedTarget);
 const existing=[...rows.values()].find(row=>matchRow(row,guide?.key));
  const record=existing || {...item, qty:0, qr_values:[], uom:guide?.uom || item.uom, conversion_factor:guide ? guide.stock_qty/guide.qty : item.conversion_factor, guide_key:guide?.key || '', repack_role:manualRepack?repackRole:'', s_warehouse:selectedSource, t_warehouse:selectedTarget};
 const itemScanQty=Number(item.scan_qty)>0?Number(item.scan_qty):1;
 const itemStockQty=itemScanQty*(Number(item.conversion_factor)||1);
 let scanQty=itemScanQty;
 if(guide) {
  const guideFactor=guide.stock_qty/guide.qty;
  const remaining=Math.max(0,guide.stock_qty-guideProgress(guide.key));
  if(item.label_type==='Mother' && itemStockQty>remaining+0.000001) {
   throw new Error('Isi Barcode Parent ('+Number(itemStockQty.toFixed(3))+' '+(item.stock_uom || '')+') melebihi sisa panduan ('+Number(remaining.toFixed(3))+' '+(item.stock_uom || '')+'). Buka Barcode Parent terlebih dahulu untuk ambil sebagian.');
  }
  const desiredStock=(item.label_type==='Mother' || item.explicit_uom)?itemStockQty:guideFactor;
  scanQty=Math.min(desiredStock,remaining)/guideFactor;
 }
  if(needsSource) {
   const total=[...rows.values()].filter(row=>row.item_code===item.item_code && row.s_warehouse===selectedSource && (row.batch_no || '')===(item.batch_no || '')).reduce((sum,row)=>sum+row.qty*row.conversion_factor,0)+scanQty*record.conversion_factor;
   await call('validate_source_scan',{code,company:$('company').value,warehouse:selectedSource,stock_qty:total});
  }
  checkpointStock();
 record.qty=Number((record.qty + scanQty).toFixed(6));
 if (item.label_type==='Mother') record.label_type='Mother';
 if (item.barcode) record.barcode=item.barcode;
 if (item.batch_no) record.batch_no=item.batch_no;
 if (item.qr_value) { record.qr_values.push(item.qr_value); scannedQrValues.add(item.qr_value); }
 if (item.serial_no) record.serial_no=record.serial_no ? record.serial_no + '\n' + item.serial_no : item.serial_no;
 if (needsSource) { record.s_warehouse=selectedSource; record.source_rack_code=selectedSource; }
 if (needsTarget) { record.t_warehouse=selectedTarget; record.target_rack_code=selectedTarget; }
 if (!existing) rows.set(++rowId, record);
 render();
 const tag=item.label_type==='Mother'?'Parent · ':'';
 return tag + (item.item_name || item.item_code) + ' · +' + Number(scanQty.toFixed(3)) + ' ' + record.uom + ' · total ' + record.qty;
}
function enqueueScan(code) {
 if (alertModalOpen) return;
 if (scanQueue.length >= 30) { scanToast('Terlalu banyak scan menunggu. Arahkan kamera sebentar lagi.', 'error'); return; }
 scanQueue.push(code);
 if (!scanTask) {
  scanTask=(async () => {
   while (scanQueue.length) {
    const value=scanQueue.shift();
     try {
      if(mode==='inquiry') {
       const summary=await runInquiry(value);
       scanToast(summary);
       setTimeout(()=>finishCamera(),250);
      } else if(mode==='delivery') { await submitDelivery(value); scanToast($('status').textContent,$('status').classList.contains('error')?'error':''); }
      else scanToast(await (mode==='opname'?resolveOpnameScan(value):mode==='orderpack'?resolveOrderPackScan(value):mode==='pickcheck'?resolvePickCheckScan(value):mode==='packing'?submitPackingScan(value):mode==='pick'?resolvePickScan(value):resolveScan(value)));
     }
    catch(e) { scanToast(e.message || String(e), 'error'); }
   }
   })().finally(() => { scanTask=null;updateCameraPrompt(); });
 }
}
let cameraTorch=null, cameraTorchOn=false;
function cameraScannerOptions() {
 const F=window.Html5QrcodeSupportedFormats;
 const formats=F?[F.QR_CODE,F.CODE_128,F.EAN_13,F.EAN_8,F.UPC_A,F.UPC_E,F.CODE_39,F.CODE_93,F.ITF,F.CODABAR,F.DATA_MATRIX].filter(v=>v!==undefined):undefined;
 return {verbose:false,useBarCodeDetectorIfSupported:true,experimentalFeatures:{useBarCodeDetectorIfSupported:true},...(formats?.length?{formatsToSupport:formats}:{})};
}
function cameraScanConfig(useHd=true) {
 return {
  fps:15,
  qrbox:(vw,vh)=>{
   const width=Math.max(50,Math.min(Math.round(vw*0.86),vw-16));
   const height=Math.max(50,Math.min(Math.round(vh*0.56),Math.round(width*0.68),vh-16));
   return {width,height};
  },
  ...(useHd?{videoConstraints:{facingMode:'environment',width:{ideal:1280},height:{ideal:720}}}:{})
 };
}
function syncTorchButton() {
 const btn=$('torch-camera'); if(!btn) return;
 btn.classList.toggle('hidden',!cameraTorch);
 const label=cameraTorchOn?'Senter nyala':'Senter mati';
 btn.setAttribute('aria-pressed',String(cameraTorchOn));
 btn.setAttribute('aria-label',label);
 btn.title=label;
}
async function toggleTorch() {
 if(!cameraTorch || !cameraActive) return;
 try {
  const next=!cameraTorchOn;
  await cameraTorch.apply(next);
  cameraTorchOn=next;
  syncTorchButton();
 } catch {}
}
async function stopCamera() {
 const current=camera; camera=null; cameraTorch=null; cameraTorchOn=false; syncTorchButton();
 if (current && cameraActive) { try { await current.stop(); } catch {} }
 cameraActive=false;
 if (current) { try { current.clear(); } catch {} }
 lastCode='';
}
async function startCamera() {
  if (mode!=='delivery' && mode!=='packing' && mode!=='inquiry' && (mode==='opname' ? !opnameActive : mode==='orderpack' ? !orderPackDoc : mode==='pickcheck' ? !pickCheckDoc : mode==='pick' ? !pickDraft : !$('company').value)) { message(mode==='opname'?'Pilih gudang dan klik Mulai Opname sebelum scan.':mode==='orderpack'?'Pilih order yang akan dipacking sebelum scan.':mode==='pickcheck'?'Pilih Material Request sebelum scan.':mode==='pick'?'Ambil draft Pick List sebelum scan.':'Pilih perusahaan sebelum scan.', 'error'); return; }
  if (mode==='stock' && !sourceGuide) {
   const p=$('purpose').value;
   if (p==='Repack') {
    if (repackRole==='source' && !$('source').value) { message('Pilih Gudang asal terlebih dahulu.', 'error'); return; }
    if (repackRole==='target' && !$('target').value) { message('Pilih Gudang tujuan terlebih dahulu.', 'error'); return; }
   } else {
    if (SOURCE_PURPOSES.from.has(p) && !$('source').value) { message('Pilih Gudang asal terlebih dahulu.', 'error'); return; }
    if (SOURCE_PURPOSES.to.has(p) && !$('target').value) { message('Pilih Gudang tujuan terlebih dahulu.', 'error'); return; }
    if (p==='Material Transfer' && $('source').value===$('target').value) { message('Gudang asal dan gudang tujuan harus berbeda.', 'error'); return; }
   }
  }
 if (!window.Html5Qrcode) { message('Pemindai kamera belum termuat. Muat ulang halaman dan coba lagi.', 'error'); return; }
 if (camera) return;
 try {const Audio=window.AudioContext || window.webkitAudioContext;if(Audio && !audioContext) audioContext=new Audio();audioContext?.resume().catch(()=>{});} catch {}
  updateCameraPrompt();
 $('scan-toasts').replaceChildren(); $('camera-modal').classList.remove('hidden'); document.body.classList.add('scanning');
  const button=$(mode==='opname'?'opname-camera-button':mode==='orderpack'?'orderpack-camera-button':mode==='inquiry'?'inquiry-camera-button':mode==='pickcheck'?'pickcheck-camera-button':mode==='delivery'?'delivery-camera-button':mode==='pick'?'pick-camera-button':mode==='packing'?'packing-camera-button':'camera-button'); button.disabled=true;
 try {
  cameraStarting=true;
  const current=new Html5Qrcode('scanner-camera',cameraScannerOptions()); camera=current;
  const onSuccess=code=>{
   lastSeen=Date.now();
   if (code !== lastCode && (mode!=='delivery' || Date.now()-deliveryLastScan>2500)) { lastCode=code; if(mode==='delivery') deliveryLastScan=Date.now(); enqueueScan(code); }
  };
  const onFailure=()=>{if (Date.now()-lastSeen > 350) lastCode='';};
  try {
   await current.start({facingMode:'environment'}, cameraScanConfig(true), onSuccess, onFailure);
  } catch(hdErr) {
   if (camera!==current) return;
   await current.start({facingMode:'environment'}, cameraScanConfig(false), onSuccess, onFailure);
  }
  if (camera!==current) { await current.stop(); return; }
  cameraActive=true;
  try {
   const caps=current.getRunningTrackCameraCapabilities?.();
   const torch=caps?.torchFeature?.();
   if (torch?.isSupported?.()) { cameraTorch=torch; cameraTorchOn=false; syncTorchButton(); }
  } catch {}
  try {
   const trackCaps=current.getRunningTrackCapabilities?.();
   if (Array.isArray(trackCaps?.focusMode) && trackCaps.focusMode.includes('continuous')) {
    await current.applyVideoConstraints({advanced:[{focusMode:'continuous'}]});
   }
  } catch {}
 } catch(e) {
  await stopCamera(); $('camera-modal').classList.add('hidden'); document.body.classList.remove('scanning');
   message('Kamera tidak dapat dibuka: ' + e, 'error');
 } finally { cameraStarting=false;button.disabled=false; }
}
async function finishCamera() {
 const button=$('finish-camera'); button.disabled=true; button.textContent='Menyelesaikan...';
 await stopCamera();
 while (scanTask) await scanTask;
 $('camera-modal').classList.add('hidden'); document.body.classList.remove('scanning');
 button.disabled=false; button.textContent='Selesai';
}
function reviewLines(lines) {
 const list=document.createElement('ul');list.style.cssText='padding-left:20px;margin:8px 0';
 lines.forEach(text=>{const item=document.createElement('li');item.textContent=text;list.append(item);});
 return list;
}
function openReview(kind) {
 const content=$('review-content');content.replaceChildren();
 if(kind==='stock') {
  const purpose=$('purpose').value, company=$('company').value;
  const lines=[purpose, 'Perusahaan: '+company];
  if(sourceGuide) lines.push('Sumber: '+sourceGuide.type+' · '+sourceGuide.name);
  else {
   if(purpose!=='Material Receipt') lines.push('Gudang asal: '+($('source').value || 'belum dipilih'));
   if(purpose!=='Material Issue') lines.push('Gudang tujuan: '+($('target').value || 'belum dipilih'));
  }
  lines.push(rows.size+' jenis barang · '+[...rows.values()].reduce((sum,row)=>sum+(Number(row.qty)||0),0)+' total jumlah');
  content.append(document.createTextNode('Periksa ringkasan sebelum Stock Entry dikirim dan disubmit.'),reviewLines(lines));
  for(const row of rows.values()) {const line=document.createElement('p');line.style.cssText='margin:6px 0;color:var(--muted);font-size:13px';const prefix=row.repack_role?(row.repack_role==='source'?'[ASAL] ':'[HASIL] '):'';line.textContent=prefix+(row.item_name || row.item_code)+' · '+row.qty+' '+(row.uom || '');content.append(line);}
 } else if(kind==='orderpack') {
  if(!orderPackDoc || orderPackBusy || !orderPackComplete()) return;
  const isWpl=orderPackDoc.mode==='wpl';
  const nonEmpty=orderPackBoxes.filter(b=>b.scans.length>0);
  if(!nonEmpty.length) return;
  const lines=[
   orderPackDoc.name,
   orderPackDoc.customer_name || orderPackDoc.customer || '',
   `${nonEmpty.length} ${isWpl?'koli':'box'} · ${orderPackDoc.items.length} jenis barang`,
  ].filter(Boolean);
  content.append(
   document.createTextNode(isWpl?'Periksa rincian tiap koli sebelum Warehouse Packing List disubmit.':'Periksa rincian tiap box sebelum Packing Slip dibuat dan disubmit.'),
   reviewLines(lines)
  );
  for(const box of nonEmpty) {
   const card=document.createElement('div'); card.className='review-box-card';
   const title=document.createElement('strong'); title.textContent=`Box #${box.caseNo} (${box.category})`;
   card.append(title);
   const grouped=new Map();
   for(const s of box.scans) {
    const prev=grouped.get(s.dn_detail) || {name:s.item_name || s.item_code, qty:0, uom:s.uom};
    prev.qty=Number((prev.qty + (Number(s.qty) || 0)).toFixed(6));
    grouped.set(s.dn_detail, prev);
   }
   for(const g of grouped.values()) {
    const p=document.createElement('p'); p.textContent=`${g.name} · ${Number(g.qty.toFixed(3))} ${g.uom}`;
    card.append(p);
   }
   content.append(card);
  }
 } else {
  const isShort=!pickComplete() && pickCanShortSubmit();
  const lines=[pickDraft.name,customerLabel(pickDraft),pickDraft.purpose+' · '+pickDraft.company,pickDraft.items.length+' baris item · '+pickScans.length+' scan'];
  content.append(document.createTextNode(isShort?'Ada barang kurang dari target (Short Pick). Isi alasan short pick sebelum disubmit.':'Semua jumlah panduan sudah terpenuhi. Periksa Pick List sebelum disubmit.'),reviewLines(lines));
  for(const row of pickDraft.items) {
   const progress=pickProgress(row), pickedQty=Number((progress/row.conversion_factor).toFixed(3)), targetQty=Number(row.qty.toFixed(3));
   const shortRow=progress<row.stock_qty-0.000001;
   const scannedBatches=[...new Set(pickScans.filter(scan=>scan.row_name===row.name && scan.batch_no).map(scan=>scan.batch_no))];
   const batchNote=scannedBatches.length>1?' · Batch: '+scannedBatches.join(', ')+' (pecah otomatis)':'';
   const line=document.createElement('p');line.style.cssText='margin:6px 0;color:'+(shortRow?'var(--amber, #b45309)':'var(--muted)')+';font-size:13px';
   line.textContent=(row.item_name || row.item_code)+' · '+pickedQty+' / '+targetQty+' '+row.uom+(shortRow?' (Short Pick)':'')+batchNote;
   content.append(line);
  }
  if(isShort) {
   const lbl=document.createElement('label');lbl.setAttribute('for','pick-short-reason');lbl.textContent='Alasan Short Pick (wajib)';lbl.style.cssText='display:block;margin:10px 0 4px;font-weight:600;font-size:13px';
   const ta=document.createElement('textarea');ta.id='pick-short-reason';ta.rows=2;ta.placeholder='Contoh: Stok fisik di gudang tidak mencukupi';ta.style.cssText='width:100%;padding:8px;border-radius:8px;border:1px solid var(--border);font:inherit';
   content.append(lbl,ta);
  }
 }
 $('review-modal').dataset.kind=kind;$('confirm-review').disabled=false;$('confirm-review').textContent=(kind==='pick' && !pickComplete())?'Submit Short Pick':kind==='orderpack'?(orderPackDoc?.mode==='wpl'?'Ya, submit Packing List':'Ya, buat Packing Slip'):'Ya, submit';
 $('review-modal').classList.remove('hidden');(kind==='pick' && !pickComplete()?$('pick-short-reason'):$('close-review'))?.focus();
}
function closeReview() {if(busy || pickBusy || orderPackBusy) return;$('review-modal').classList.add('hidden');}
async function save() {
 if(busy || !rows.size) return;
 const purpose=$('purpose').value, company=$('company').value, source=$('source').value, target=$('target').value;
  const manualRepack=isManualRepack();
  if(manualRepack && !repackReady()) { message('Scan minimal 1 Barang Asal dan 1 Barang Hasil sebelum submit Repack.','error'); return; }
  const items=[...rows.values()].map(x=>({item_code:x.item_code, qty:x.qty, uom:x.uom, barcode:x.barcode, batch_no:x.batch_no, serial_no:x.serial_no, qr_values:x.qr_values || [], s_warehouse:x.s_warehouse, t_warehouse:x.t_warehouse, source_rack_code:x.source_rack_code, target_rack_code:x.target_rack_code, guide_key:x.guide_key, repack_role:x.repack_role || ''}));
  const rowNeedsS=x=>manualRepack?x.repack_role==='source':guideNeedsWarehouse(rowGuide(x),purpose,'s_warehouse');
  const rowNeedsT=x=>manualRepack?x.repack_role==='target':guideNeedsWarehouse(rowGuide(x),purpose,'t_warehouse');
  if(items.some(x=>(rowNeedsS(x) && !x.source_rack_code) || (rowNeedsT(x) && !x.target_rack_code))) { message('Pilih gudang asal/tujuan sesuai kebutuhan setiap barang sebelum submit.','error'); return; }
 if (!guideComplete()) { message('Scan semua jumlah pada panduan item terlebih dahulu.','error'); return; }
 if(!company || (!sourceGuide && !manualRepack && purpose !== 'Material Receipt' && items.some(x=>!x.s_warehouse && !source)) || (!sourceGuide && !manualRepack && purpose !== 'Material Issue' && items.some(x=>!x.t_warehouse && !target))) { message('Pilih perusahaan dan gudang yang diperlukan untuk setiap barang.', 'error'); return; }
 if(['Material Transfer','Send to Subcontractor'].includes(purpose) && items.some(x=>(x.s_warehouse || source)===(x.t_warehouse || target))) { message('Gudang asal dan tujuan harus berbeda.', 'error'); return; }
 if(items.some(x=>!Number.isFinite(x.qty) || x.qty<=0)) { message('Jumlah setiap barang harus positif.', 'error'); return; }
 if([...rows.values()].some(x=>(x.has_serial_no && !x.serial_no) || (x.has_batch_no && !x.batch_no))) { message('Scan serial atau batch untuk setiap barang yang memerlukannya sebelum submit.','error'); return; }
 busy=true; $('save').disabled=true; $('save').textContent='Mengirim...';
  stockRequestKey = stockRequestKey || makeRequestKey();
  try { const result=await call('submit_entry',{purpose,company,from_warehouse:source,to_warehouse:target,items,source_type:sourceGuide?.type || '',source_name:sourceGuide?.name || '',source_options:sourceGuide?.options || {},request_key:stockRequestKey},true); if(result.docstatus!==1) throw new Error('Stock Entry belum berhasil disubmit.'); stockRequestKey=null; rows.clear(); scannedQrValues.clear(); sourceRack='';stockUndo=[]; if(sourceGuide) clearSource(); else render(); stopCamera(); message('Stock Entry ' + result.name + ' berhasil disubmit.', 'success'); }
 catch(e) { message(e.message,'error'); }
 finally { busy=false; $('save').textContent='Selesai · Submit Stock Entry'; render(); }
}
let pickGroupFilter='';
function setPickFilterMenu(open) {
 $('pick-group-filter')?.classList?.toggle('hidden',!open);
 $('pick-filter-toggle')?.setAttribute?.('aria-expanded',String(Boolean(open)));
}
function setPickGroupFilter(group) {
 const next=(group==='Dry' || group==='Frozen')?group:'';
 pickGroupFilter=next;
 for(const [id,val] of [['pick-filter-all',''],['pick-filter-dry','Dry'],['pick-filter-frozen','Frozen']]) {
  const btn=$(id);
  if(!btn) continue;
  btn.classList.toggle('active',next===val);
  btn.setAttribute('aria-pressed',String(next===val));
 }
 const toggle=$('pick-filter-toggle');
 if(toggle) {
  toggle.classList.toggle('active',Boolean(next));
  if(toggle.dataset) toggle.dataset.group=next;
  toggle.setAttribute?.('aria-label',next?'Filter kategori: '+next:'Filter kategori');
 }
 setPickFilterMenu(false);
 if(!pickDraft) loadPickNames();
}
async function loadPickNames() {
 const request=++pickListRequest;
 $('pick-list-status').textContent='Memuat customer…';
 try {
  const args={query:$('pick-search').value};
  if(pickGroupFilter) args.group=pickGroupFilter;
  const docs=await call('list_drafts',args,false,pickApi);
  if(request!==pickListRequest) return;
  const selected=$('pick-document').value;
  $('pick-document').replaceChildren(new Option('Pilih draft',''));
   docs.forEach(doc=>$('pick-document').add(new Option([doc.fulfillment_group,customerLabel(doc),doc.name,doc.custom_picking_status || 'Not Picked',doc.purpose].filter(Boolean).join(' · '),doc.name)));
   if(docs.some(doc=>doc.name===selected)) $('pick-document').value=selected;
   renderPickCustomers(docs);$('pick-list-status').textContent=docs.length?docs.length+' Pick List'+(pickGroupFilter?' ('+pickGroupFilter+')':'')+' · klik customer untuk melihat detail':'Tidak ada draft Pick List'+(pickGroupFilter?' '+pickGroupFilter:'')+' yang cocok.';
 } catch(e) { if(request===pickListRequest) {$('pick-list-status').textContent=e.message;message(e.message,'error');} }
}
function renderPickCustomers(docs) {
 const list=$('pick-document-list');list.replaceChildren();
 const groups=new Map();
 docs.forEach(doc=>{
  const key=doc.customers?.length?doc.customers.map(row=>row.name).sort().join('|'):doc.customer || 'internal:'+doc.purpose;
  if(!groups.has(key)) groups.set(key,{label:customerLabel(doc),docs:[]});
  groups.get(key).docs.push(doc);
 });
 for(const group of groups.values()) {
  const section=document.createElement('details');section.className='pick-customer-group';
  const summary=document.createElement('summary'),name=document.createElement('strong'),count=document.createElement('span'),chevron=document.createElement('span');
  name.textContent=group.label;count.className='count';count.textContent=group.docs.length+' Pick List';chevron.className='customer-chevron';chevron.setAttribute('aria-hidden','true');
  summary.append(name,count,chevron);section.append(summary);
  for(const doc of group.docs) {
   const card=document.createElement('div');card.className='pick-document-card';
   const bar=document.createElement('div');bar.className='bar';const title=document.createElement('strong');title.textContent=doc.name;
   const badges=document.createElement('div');badges.className='pick-badge-row';
   const fg=doc.fulfillment_group || doc.custom_fulfillment_group || '';
   if(fg==='Dry' || fg==='Frozen') {
    const gBadge=document.createElement('span');gBadge.className='pick-group-badge '+fg.toLowerCase();gBadge.textContent=fg;badges.append(gBadge);
   }
   const status=doc.custom_picking_status || 'Not Picked',badge=document.createElement('span');badge.className='picking-badge'+(status==='Picked'?' picked':status==='Partially Picked'?' partial':'');badge.textContent=status;badges.append(badge);
   bar.append(title,badges);card.append(bar);
   const runName=doc.fulfillment_run || doc.custom_fulfillment_run || '';
   for(const text of [doc.purpose+' · '+doc.company,runName?'Run: '+runName:'',doc.sales_orders?.length?'SO: '+doc.sales_orders.join(', '):'',doc.modified?'Diperbarui: '+String(doc.modified).slice(0,16):'']) {
    if(!text) continue;const line=document.createElement('p');line.textContent=text;card.append(line);
   }
   const button=document.createElement('button');button.type='button';button.textContent=status==='Not Picked'?'Mulai picking':status==='Picked'?'Buka / Submit Pick List':'Lanjutkan picking';button.addEventListener('click',()=>{if(pickDraft || $('pick-load').disabled) return;$('pick-document').value=doc.name;loadPick();});card.append(button);section.append(card);
  }
  list.append(section);
 }
}
function customerLabel(doc) {
 const customers=doc.customers?.map(row=>row.customer_name || row.name) || [];
 return customers.length?customers.join(', '):doc.customer_name || doc.customer || (doc.purpose==='Delivery'?'Customer belum ditentukan':'Kebutuhan internal');
}
function pickSummary(doc) {
 const fg=doc.fulfillment_group || doc.custom_fulfillment_group || '';
 const runName=doc.fulfillment_run || doc.custom_fulfillment_run || '';
 return [fg,customerLabel(doc),doc.name,runName?'Run: '+runName:'',doc.purpose,doc.company,doc.sales_orders?.length?'SO: '+doc.sales_orders.join(', '):''].filter(Boolean).join(' · ');
}
async function savePickProgress(nextScans) {
 pickBusy=true;renderPick();
 try {
  const doc=await call('save_progress',{name:pickDraft.name,modified:pickDraft.modified,scans:nextScans.map(({row_name,code,qty,source_rack_code})=>({row_name,code,qty,source_rack_code}))},true,pickApi);
  pickDraft=doc;pickScans=doc.scans;rebuildQrSets();$('pick-summary').textContent=pickSummary(doc);
 } finally {pickBusy=false;renderPick();}
}
async function reloadPickProgress() {
 if(!pickDraft || pickBusy || scanTask) return;
 pickBusy=true;renderPick();
 try {const doc=await call('get_draft',{name:pickDraft.name},false,pickApi);pickDraft=doc;pickScans=doc.scans || [];pickWarehouse='';rebuildQrSets();$('pick-summary').textContent=pickSummary(doc);message('Progres terbaru dimuat dari server.','success');}
 catch(e) {message(e.message,'error');}
 finally {pickBusy=false;renderPick();}
}
function pickProgress(row) { return pickScans.filter(scan=>scan.row_name===row.name).reduce((sum,scan)=>sum+scan.qty*row.conversion_factor,0); }
function pickComplete() { return !!pickDraft && pickDraft.items.every(row=>Math.abs(pickProgress(row)-row.stock_qty)<0.000001); }
function pickCanShortSubmit() { return !!pickDraft && pickDraft.items.length>0 && !pickComplete() && pickDraft.items.every(row=>pickProgress(row)>0.000001); }
function renderPick() {
 const list=$('pick-guide-list'); list.replaceChildren();
 $('pick-picker-wrap')?.classList?.toggle('hidden',!!pickDraft);
 $('pick-document-list').classList.toggle('hidden',!!pickDraft);$('pick-list-status').classList.toggle('hidden',!!pickDraft);
 if(pickDraft) setPickFilterMenu(false);
 if (!pickDraft) return;
 let done=0;
 const pickPendingRows=[], pickDoneRows=[];
 pickDraft.items.forEach(row=>{
  const progress=pickProgress(row), complete=Math.abs(progress-row.stock_qty)<0.000001;
  if(complete) { done++; pickDoneRows.push(row); } else pickPendingRows.push(row);
 });
 [...pickPendingRows,...pickDoneRows].forEach(row=>{
  const progress=pickProgress(row), complete=Math.abs(progress-row.stock_qty)<0.000001;
  const div=document.createElement('div'); div.className='pick-row'+(complete?' done':'');
  const heading=document.createElement('div'); heading.className='bar';
  const name=document.createElement('strong'); name.textContent=(complete?'✓ ':'')+(row.item_name || row.item_code);
  const count=document.createElement('span'); count.textContent=Number((progress/row.conversion_factor).toFixed(3))+' / '+Number(row.qty.toFixed(3))+' '+row.uom;
  heading.append(name,count);
  const scannedBatches=[...new Set(pickScans.filter(scan=>scan.row_name===row.name && scan.batch_no).map(scan=>scan.batch_no))];
  const batch=scannedBatches.length?scannedBatches.join(', '):row.batch_no;
  const actualRack=pickScans.find(scan=>scan.row_name===row.name)?.source_rack_code;
    const meta=document.createElement('small'); meta.textContent=[row.item_code,actualRack?'Gudang: '+actualRack:row.warehouse?'Gudang: '+row.warehouse:'Pilih gudang asal',batch?'Batch: '+batch:''].filter(Boolean).join(' · ');
  div.append(heading,meta);
  let last=-1; for(let i=pickScans.length-1;i>=0;i--) if(pickScans[i].row_name===row.name) {last=i;break;}
   if(last>=0) { const undo=document.createElement('button'); undo.className='secondary'; undo.type='button'; undo.textContent='Batalkan scan terakhir';undo.disabled=pickBusy; undo.addEventListener('click',async()=>{if(scanTask || pickBusy) return;try {await savePickProgress(pickScans.filter((_,index)=>index!==last));}catch(e){message(e.message,'error');}});div.append(undo); }
  list.append(div);
 });
 $('pick-guide-count').textContent=done+' / '+pickDraft.items.length+' lengkap';
 $('camera-count').textContent=pickScans.length+' scan';
  const canShort=pickCanShortSubmit();
  $('pick-save').disabled=pickBusy || !(pickComplete() || canShort);
  $('pick-save').textContent=pickBusy?'Mengirim...':canShort?'Submit Short Pick':'Submit Pick List';
  $('pick-progress-status').textContent=(pickComplete()?'Picked':pickScans.length?'Partially Picked':'Not Picked')+(pickDraft.picking_started_at?' · Timer aktif':'')+' · '+(pickBusy?'Menyimpan…':'Tersimpan di server');
  $('pick-warehouse-context').classList.add('hidden');
  $('pick-clear-warehouse').classList.add('hidden');
   updateCameraPrompt();
   persistSession();
}
async function loadPick() {
 const name=$('pick-document').value;
 if(!name) { message('Pilih draft Pick List terlebih dahulu.','error'); return; }
 pickLoading=true;$('pick-load').disabled=true;
 try {
  const doc=await call('get_draft',{name},false,pickApi);
  if(!doc.picking_started_at) {
   try {
    const t=await call('start_picking_timer',{name:doc.name},true,pickApi);
    if(t?.picking_started_at) doc.picking_started_at=t.picking_started_at;
   } catch {}
  }
   pickDraft=doc; pickScans=doc.scans || [];rebuildQrSets(); pickWarehouse='';
  const pickWhs=(setup?.warehouses || []).filter(w=>w.company===doc.company).map(w=>w.name);
  fill($('pick-warehouse-select'),pickWhs,'Sesuai gudang di Pick List');
  $('pick-search').disabled=true; $('pick-document').disabled=true;
  $('pick-load').classList.add('hidden'); $('pick-clear').classList.remove('hidden'); $('pick-print-labels')?.classList?.remove('hidden');
   $('pick-summary').textContent=pickSummary(doc);
  $('pick-summary').classList.remove('hidden');
  for(const id of ['pick-guide-section','pick-scan-section','pick-submit-section']) $(id).classList.remove('hidden');
   renderPick(); message(doc.items.length+' baris Pick List dimuat · '+pickScans.length+' scan tersimpan.','success');
 } catch(e) { message(e.message,'error'); }
 finally { pickLoading=false;$('pick-load').disabled=false; }
}
function clearPick() {
 if(pickBusy || scanTask) return;
 pickDraft=null; pickScans=[]; pickQrValues.clear(); pickWarehouse='';
 $('pick-search').disabled=false; $('pick-document').disabled=false;
 $('pick-load').classList.remove('hidden'); $('pick-clear').classList.add('hidden'); $('pick-print-labels')?.classList?.add('hidden'); $('pick-summary').classList.add('hidden');
 for(const id of ['pick-guide-section','pick-scan-section','pick-submit-section']) $(id).classList.add('hidden');
   renderPick();loadPickNames(); clearStatus();persistSession();
}
const motherUnpackApi='product_qr.pr_labels.labels.';
function loadProductQrPrinter() {
 window.frappe=window.frappe || {};
 window.frappe.utils=window.frappe.utils || {};
 if(!window.frappe.utils.escape_html) {
  window.frappe.utils.escape_html=s=>String(s ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 }
 if(window.product_qr_printer) return Promise.resolve(window.product_qr_printer);
 if(!productQrPrinterLoading) {
  productQrPrinterLoading=new Promise((resolve,reject)=>{
   const script=document.createElement('script');
   script.src='/assets/product_qr/js/pr_label_printer.js?v=20261214-2';
   script.onload=()=>window.product_qr_printer?resolve(window.product_qr_printer):reject(new Error('Printer label Product QR tidak termuat.'));
   script.onerror=()=>reject(new Error('Gagal memuat modul cetak label Product QR.'));
   document.head?.appendChild?.(script) || document.body?.append?.(script);
  }).catch(e=>{ productQrPrinterLoading=null; throw e; });
 }
 return productQrPrinterLoading;
}
async function printUnitLabelsViaBrowser(html) {
 if(unitPrintFrame) { try { unitPrintFrame.remove(); } catch {} unitPrintFrame=null; }
 const frame=document.createElement('iframe');
 unitPrintFrame=frame;
 frame.title='Cetak Barcode Item';
 frame.setAttribute('aria-hidden','true');
 frame.style.cssText='position:fixed;left:-10000px;top:0;width:1px;height:1px;border:0';
 try {
  await new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>reject(new Error('Halaman cetak tidak selesai dimuat.')),15000);
   frame.onload=()=>{ clearTimeout(timer); resolve(); };
   frame.onerror=()=>{ clearTimeout(timer); reject(new Error('Gagal memuat halaman cetak.')); };
   frame.srcdoc=html;
   document.body.appendChild(frame);
  });
  frame.contentWindow.addEventListener('afterprint',()=>{ try { frame.remove(); } catch {} if(unitPrintFrame===frame) unitPrintFrame=null; },{once:true});
  frame.contentWindow.focus();
  frame.contentWindow.print();
 } catch(e) {
  try { frame.remove(); } catch {}
  if(unitPrintFrame===frame) unitPrintFrame=null;
  throw e;
 }
}
function encodeBytesBase64(bytes) {
 let bin='';
 for(let i=0;i<bytes.length;i++) bin+=String.fromCharCode(bytes[i]);
 return btoa(bin);
}
function encodeUtf8Base64(text) {
 const raw=String(text || '');
 if(typeof TextEncoder==='function') return encodeBytesBase64(new TextEncoder().encode(raw));
 return btoa(unescape(encodeURIComponent(raw)));
}
function buildRawBtUrlFromBase64(b64) {
 const isAndroid=/android/i.test(String(navigator.userAgent || ''));
 if(isAndroid) {
  return 'intent:base64,'+b64+'#Intent;scheme=rawbt;package=ru.a402d.rawbtprinter;end;';
 }
 return 'rawbt:base64,'+b64;
}
function buildRawBtUrl(zplString) {
 return buildRawBtUrlFromBase64(encodeUtf8Base64(zplString));
}
function buildUnitEscPosBytes(labels, rawCfg={}) {
 const list=Array.isArray(labels)?labels:[];
 if(!list.length) return new Uint8Array(0);
 const is1D=String(rawCfg.code_format || 'Barcode 1D (Code 128)').toLowerCase().includes('1d') || String(rawCfg.code_format || 'Barcode 1D (Code 128)').toLowerCase().includes('barcode');
 const out=[];
 const pushBytes=(...vals)=>vals.forEach(v=>out.push(v & 0xff));
 const pushAscii=(str)=>{
  const s=String(str ?? '').replace(/[^\x20-\x7e]/g,' ');
  for(let i=0;i<s.length;i++) out.push(s.charCodeAt(i));
 };
 pushBytes(0x1b,0x40); // ESC @ init
 for(const lbl of list) {
  const codeVal=String(lbl.barcode || lbl.qr_value || lbl.item_code || '').trim().replace(/[^\x20-\x7e]/g,'');
  const nameStr=String(lbl.item_name || lbl.item_code || '').trim().slice(0,32);
  const skuStr=String(lbl.sku || lbl.item_code || codeVal).trim().slice(0,32);
  pushBytes(0x1b,0x61,0x01); // Center align
  pushBytes(0x1b,0x45,0x01); // Bold on
  pushAscii(nameStr); pushBytes(0x0a);
  pushBytes(0x1b,0x45,0x00); // Bold off
  if(is1D && codeVal) {
   const bcData=codeVal.slice(0,22);
   pushBytes(0x1d,0x68,0x40); // GS h 64 height
   pushBytes(0x1d,0x77,bcData.length>14?0x01:0x02); // GS w width
   pushBytes(0x1d,0x48,0x00); // GS H 0 HRI none
   pushBytes(0x1d,0x6b,0x49,bcData.length+2,0x7b,0x42); // GS k 73 Code128 Subset B
   pushAscii(bcData);
   pushBytes(0x0a);
  } else if(codeVal) {
   const qrLen=codeVal.length+3;
   pushBytes(0x1d,0x28,0x6b,0x04,0x00,0x31,0x41,0x32,0x00); // QR Model 2
   pushBytes(0x1d,0x28,0x6b,0x03,0x00,0x31,0x43,0x06); // QR module size 6
   pushBytes(0x1d,0x28,0x6b,0x03,0x00,0x31,0x45,0x31); // QR EC level M
   pushBytes(0x1d,0x28,0x6b,qrLen & 0xff,(qrLen>>8) & 0xff,0x31,0x50,0x30); // Store QR data
   pushAscii(codeVal);
   pushBytes(0x1d,0x28,0x6b,0x03,0x00,0x31,0x51,0x30); // Print QR
   pushBytes(0x0a);
  }
  pushAscii(skuStr); pushBytes(0x0a);
  if(lbl.receipt_date || lbl.expiry_date) {
   const meta=[lbl.receipt_date?`RCP:${shortTsplDate(lbl.receipt_date)}`:'',lbl.expiry_date?`EXP:${shortTsplDate(lbl.expiry_date)}`:''].filter(Boolean).join('  ');
   if(meta) { pushAscii(meta); pushBytes(0x0a); }
  }
  pushAscii('------------------------'); pushBytes(0x0a);
 }
 pushBytes(0x0a,0x0a,0x0a); // Feed paper to tear bar
 return new Uint8Array(out);
}
function tsplEscape(text) {
 return String(text ?? '').replace(/[\r\n]+/g,' ').replace(/"/g,'\\["]');
}
function shortTsplDate(value) {
 if(!value) return '-';
 const parts=String(value).split('-');
 if(parts.length!==3) return String(value);
 return `${parts[2]}-${parts[1]}-${parts[0].slice(-2)}`;
}
function buildUnitTsplJobs(labels, rawCfg={}) {
 const list=Array.isArray(labels)?labels:[];
 if(!list.length) return '';
 const wMm=Number(rawCfg.width_mm)>0?Number(rawCfg.width_mm):50;
 const hMm=Number(rawCfg.height_mm)>0?Number(rawCfg.height_mm):20;
 const cols=Math.max(1,Math.min(4,Math.round(Number(rawCfg.columns) || 1)));
 const colGapMm=Math.max(0,Number(rawCfg.gap_mm) || 0);
 const dpi=Number(rawCfg.dpi)===300?300:203;
 const dpmm=dpi/25.4;
 const labelW=Math.round(wMm*dpmm);
 const labelH=Math.round(hMm*dpmm);
 const colGapDots=Math.round(colGapMm*dpmm);
 const totalWMm=Number((wMm*cols+colGapMm*Math.max(0,cols-1)).toFixed(2));
 const is1D=String(rawCfg.code_format || 'Barcode 1D (Code 128)').toLowerCase().includes('1d') || String(rawCfg.code_format || 'Barcode 1D (Code 128)').toLowerCase().includes('barcode');
 const out=[];
 for(let i=0;i<list.length;i+=cols) {
  const lines=[
   `SIZE ${totalWMm} mm,${hMm} mm`,
   'GAP 2 mm,0 mm',
   'DIRECTION 1',
   'DENSITY 8',
   'CLS',
  ];
  for(let c=0;c<cols && (i+c)<list.length;c++) {
   const lbl=list[i+c];
   const ox=c*(labelW+colGapDots);
   const codeVal=String(lbl.barcode || lbl.qr_value || lbl.item_code || '').trim();
   const nameStr=String(lbl.item_name || lbl.item_code || '').trim().slice(0,26);
   const skuStr=String(lbl.sku || lbl.item_code || codeVal).trim().slice(0,28);
   if(is1D) {
    const nameW=nameStr.length*12;
    const nameX=ox+Math.max(10,Math.round((labelW-nameW)/2));
    lines.push(`TEXT ${nameX},14,"2",0,1,1,"${tsplEscape(nameStr)}"`);
    const bcH=Math.max(40,Math.min(72,labelH-78));
    const narrow=(codeVal.length*11+35)*2<=labelW-24?2:1;
    const bcW=(codeVal.length*11+35)*narrow;
    const bcX=ox+Math.max(12,Math.round((labelW-bcW)/2));
    lines.push(`BARCODE ${bcX},44,"128",${bcH},0,0,${narrow},${narrow},"${tsplEscape(codeVal)}"`);
    const skuW=skuStr.length*12;
    const skuX=ox+Math.max(10,Math.round((labelW-skuW)/2));
    lines.push(`TEXT ${skuX},${44+bcH+10},"2",0,1,1,"${tsplEscape(skuStr)}"`);
   } else {
    const cell=dpi===300?5:4;
    const qrX=ox+16;
    const qrY=Math.max(12,Math.round((labelH-110)/2));
    lines.push(`QRCODE ${qrX},${qrY},M,${cell},A,0,M2,S7,"${tsplEscape(codeVal)}"`);
    const tx=ox+Math.round(labelW*0.38);
    lines.push(`TEXT ${tx},18,"2",0,1,1,"${tsplEscape(nameStr.slice(0,18))}"`);
    lines.push(`TEXT ${tx},48,"1",0,1,1,"SKU: ${tsplEscape(skuStr.slice(0,18))}"`);
    lines.push(`TEXT ${tx},70,"1",0,1,1,"RCP: ${tsplEscape(shortTsplDate(lbl.receipt_date))}"`);
    if(lbl.expiry_date) lines.push(`TEXT ${tx},92,"1",0,1,1,"EXP: ${tsplEscape(shortTsplDate(lbl.expiry_date))}"`);
   }
  }
  lines.push('PRINT 1,1');
  out.push(lines.join('\r\n')+'\r\n');
 }
 return out.join('');
}
function cpclClean(text) {
 return String(text ?? '').replace(/[\r\n]+/g,' ').trim();
}
function buildUnitCpclJobs(labels, rawCfg={}) {
 const list=Array.isArray(labels)?labels:[];
 if(!list.length) return '';
 const wMm=Number(rawCfg.width_mm)>0?Number(rawCfg.width_mm):50;
 const hMm=Number(rawCfg.height_mm)>0?Number(rawCfg.height_mm):20;
 const cols=Math.max(1,Math.min(4,Math.round(Number(rawCfg.columns) || 1)));
 const colGapMm=Math.max(0,Number(rawCfg.gap_mm) || 0);
 const dpi=Number(rawCfg.dpi)===300?300:203;
 const dpmm=dpi/25.4;
 const cpclDpi=dpi===300?300:200;
 const labelW=Math.round(wMm*dpmm);
 const labelH=Math.round(hMm*dpmm);
 const colGapDots=Math.round(colGapMm*dpmm);
 const totalW=labelW*cols+colGapDots*Math.max(0,cols-1);
 const is1D=String(rawCfg.code_format || 'Barcode 1D (Code 128)').toLowerCase().includes('1d') || String(rawCfg.code_format || 'Barcode 1D (Code 128)').toLowerCase().includes('barcode');
 const out=[];
 for(let i=0;i<list.length;i+=cols) {
  const lines=[`! 0 ${cpclDpi} ${cpclDpi} ${labelH} 1`,`PW ${totalW}`];
  for(let c=0;c<cols && (i+c)<list.length;c++) {
   const lbl=list[i+c];
   const ox=c*(labelW+colGapDots);
   const codeVal=cpclClean(lbl.barcode || lbl.qr_value || lbl.item_code || '');
   const nameStr=cpclClean(lbl.item_name || lbl.item_code || '').slice(0,26);
   const skuStr=cpclClean(lbl.sku || lbl.item_code || codeVal).slice(0,28);
   if(is1D) {
    const nameX=ox+Math.max(10,Math.round((labelW-nameStr.length*12)/2));
    lines.push(`T 7 0 ${nameX} 12 ${nameStr}`);
    const bcH=Math.max(40,Math.min(72,labelH-78));
    const narrow=(codeVal.length*11+35)*2<=labelW-24?2:1;
    const bcW=(codeVal.length*11+35)*narrow;
    const bcX=ox+Math.max(12,Math.round((labelW-bcW)/2));
    lines.push(`B 128 ${narrow} 1 ${bcH} ${bcX} 42 ${codeVal}`);
    const skuX=ox+Math.max(10,Math.round((labelW-skuStr.length*12)/2));
    lines.push(`T 7 0 ${skuX} ${42+bcH+8} ${skuStr}`);
   } else {
    const u=dpi===300?5:4;
    const qrX=ox+16;
    const qrY=Math.max(12,Math.round((labelH-110)/2));
    lines.push(`B QR ${qrX} ${qrY} M 2 U ${u}`);
    lines.push(`MA,${codeVal}`);
    lines.push('ENDQR');
    const tx=ox+Math.round(labelW*0.38);
    lines.push(`T 7 0 ${tx} 18 ${nameStr.slice(0,18)}`);
    lines.push(`T 0 2 ${tx} 48 SKU: ${skuStr.slice(0,18)}`);
    lines.push(`T 0 2 ${tx} 70 RCP: ${shortTsplDate(lbl.receipt_date)}`);
    if(lbl.expiry_date) lines.push(`T 0 2 ${tx} 92 EXP: ${shortTsplDate(lbl.expiry_date)}`);
   }
  }
  lines.push('FORM','PRINT');
  out.push(lines.join('\r\n')+'\r\n');
 }
 return out.join('');
}
function eplEscape(text) {
 return String(text ?? '').replace(/[\r\n]+/g,' ').replace(/["\\]/g,' ');
}
function buildUnitEpl2Jobs(labels, rawCfg={}) {
 const list=Array.isArray(labels)?labels:[];
 if(!list.length) return '';
 const wMm=Number(rawCfg.width_mm)>0?Number(rawCfg.width_mm):50;
 const hMm=Number(rawCfg.height_mm)>0?Number(rawCfg.height_mm):20;
 const cols=Math.max(1,Math.min(4,Math.round(Number(rawCfg.columns) || 1)));
 const colGapMm=Math.max(0,Number(rawCfg.gap_mm) || 0);
 const dpi=Number(rawCfg.dpi)===300?300:203;
 const dpmm=dpi/25.4;
 const labelW=Math.round(wMm*dpmm);
 const labelH=Math.round(hMm*dpmm);
 const colGapDots=Math.round(colGapMm*dpmm);
 const totalW=labelW*cols+colGapDots*Math.max(0,cols-1);
 const gapDots=Math.round(2*dpmm);
 const is1D=String(rawCfg.code_format || 'Barcode 1D (Code 128)').toLowerCase().includes('1d') || String(rawCfg.code_format || 'Barcode 1D (Code 128)').toLowerCase().includes('barcode');
 const out=[];
 for(let i=0;i<list.length;i+=cols) {
  const lines=['','N',`q${totalW}`,`Q${labelH},${gapDots}`,'D8'];
  for(let c=0;c<cols && (i+c)<list.length;c++) {
   const lbl=list[i+c];
   const ox=c*(labelW+colGapDots);
   const codeVal=eplEscape(lbl.barcode || lbl.qr_value || lbl.item_code || '').trim();
   const nameStr=eplEscape(lbl.item_name || lbl.item_code || '').trim().slice(0,26);
   const skuStr=eplEscape(lbl.sku || lbl.item_code || codeVal).trim().slice(0,28);
   if(is1D) {
    const nameX=ox+Math.max(10,Math.round((labelW-nameStr.length*12)/2));
    lines.push(`A${nameX},14,0,3,1,1,N,"${nameStr}"`);
    const bcH=Math.max(40,Math.min(72,labelH-78));
    const narrow=(codeVal.length*11+35)*2<=labelW-24?2:1;
    const bcW=(codeVal.length*11+35)*narrow;
    const bcX=ox+Math.max(12,Math.round((labelW-bcW)/2));
    lines.push(`B${bcX},44,0,1,${narrow},${narrow*2},${bcH},N,"${codeVal}"`);
    const skuX=ox+Math.max(10,Math.round((labelW-skuStr.length*12)/2));
    lines.push(`A${skuX},${44+bcH+10},0,3,1,1,N,"${skuStr}"`);
   } else {
    const scale=dpi===300?5:4;
    const qrX=ox+16;
    const qrY=Math.max(12,Math.round((labelH-110)/2));
    lines.push(`b${qrX},${qrY},Q,m2,s${scale},"${codeVal}"`);
    const tx=ox+Math.round(labelW*0.38);
    lines.push(`A${tx},18,0,3,1,1,N,"${nameStr.slice(0,18)}"`);
    lines.push(`A${tx},48,0,2,1,1,N,"SKU: ${skuStr.slice(0,18)}"`);
    lines.push(`A${tx},70,0,2,1,1,N,"RCP: ${shortTsplDate(lbl.receipt_date)}"`);
    if(lbl.expiry_date) lines.push(`A${tx},92,0,2,1,1,N,"EXP: ${shortTsplDate(lbl.expiry_date)}"`);
   }
  }
  lines.push('P1');
  out.push(lines.join('\r\n')+'\r\n');
 }
 return out.join('');
}
function buildRawBtCommand(lang, labels, unitCfg, printer) {
 if(lang==='escpos') return buildUnitEscPosBytes(labels,unitCfg);
 if(lang==='cpcl') return buildUnitCpclJobs(labels,unitCfg);
 if(lang==='epl2') return buildUnitEpl2Jobs(labels,unitCfg);
 if(lang==='zpl') {
  if(printer) return printer.buildZplJobsForGroup(labels,'Unit',unitCfg).join('\n');
  return '^XA\n^PW400\n^LL160\n^FO24,18^A0N,26,26^FDTEST RAWBT WMS^FS\n^FO24,52^BY2,2,52^BCN,52,N,N,N^FD>;12345678^FS\n^FO24,114^A0N,20,20^FDSKU: TEST-RAWBT^FS\n^XZ\n';
 }
 return buildUnitTsplJobs(labels,unitCfg);
}
function printRawViaRawBt(rawCommand) {
 let b64='';
 if(rawCommand instanceof Uint8Array) {
  if(!rawCommand.length) throw new Error('Data cetak kosong.');
  b64=encodeBytesBase64(rawCommand);
 } else {
  const cmd=String(rawCommand || '').trim();
  if(!cmd) throw new Error('Data cetak kosong.');
  b64=encodeUtf8Base64(cmd+'\r\n');
 }
 const url=buildRawBtUrlFromBase64(b64);
 const link=document.createElement('a');
 link.href=url;
 link.style.display='none';
 document.body?.appendChild?.(link);
 link.click?.();
 setTimeout(()=>{ try { link.remove?.(); } catch {} },500);
 return {printed:true,method:'rawbt',url,isAndroid:/android/i.test(String(navigator.userAgent || ''))};
}
async function testPrintFromSettings(targetMethod) {
 const isRawBt=targetMethod==='rawbt';
 const btn=$(isRawBt?'printer-rawbt-test':'printer-browser-test');
 const status=$(isRawBt?'printer-bt-status':'printer-browser-status');
 if(btn) btn.disabled=true;
 if(status) status.textContent='Menyiapkan label test…';
 try {
  let payload=null;
  try {
   payload=await call('get_test_label_payload',{kind:'Unit'},false,motherUnpackApi);
  } catch {}
  if(isRawBt) {
   const lang=getRawBtLang();
   const fallbackLabel=[{item_code:'TEST-RAWBT',sku:'TEST-RAWBT',item_name:'TEST RAWBT WMS',barcode:'TEST-RAWBT',qr_value:'TEST-RAWBT',label_type:'Unit'}];
   const unitLabels=(payload?.labels || []).filter(l=>l.label_type!=='Mother');
   const labelsToPrint=unitLabels.length?unitLabels:(payload?.labels?.length?payload.labels:fallbackLabel);
   let unitCfg=payload?.layouts?.unit || {width_mm:50,height_mm:20,columns:1,gap_mm:0,dpi:203,code_format:'Barcode 1D (Code 128)'};
   let printer=null;
   try {
    printer=await loadProductQrPrinter();
    unitCfg=printer.normalizeLayouts(payload?.layouts).unit;
   } catch {}
   const rawCmd=buildRawBtCommand(lang,labelsToPrint,unitCfg,printer);
   const res=printRawViaRawBt(rawCmd);
   if(status) {
    status.textContent=res.isAndroid
     ? `Pop-up RawBT (${lang.toUpperCase()}) dibuka, pilih cetak pada aplikasi RawBT.`
     : `Perintah RawBT (${lang.toUpperCase()}) dikirim. Untuk memunculkan pop-up RawBT, buka dari Chrome di HP Android yang sudah terinstall RawBT.`;
   }
  } else {
   const printer=await loadProductQrPrinter();
   const testLabels=payload?.labels?.length
    ? payload.labels
    : [{item_code:'TEST-001',item_name:'TEST LABEL WMS',qr_value:'TEST-001',barcode:'TEST-001',label_type:'Unit'}];
   const layouts=printer.normalizeLayouts(payload?.layouts);
   const html=printer.buildBrowserHtml([],testLabels,layouts);
   await printUnitLabelsViaBrowser(html);
   if(status) status.textContent='Dialog cetak browser dibuka.';
  }
 } catch(e) {
  if(status) status.textContent='Test print gagal: '+(e.message || e);
 } finally {
  if(btn) btn.disabled=false;
 }
}
async function printUnitLabelsFromWms(payload) {
 const labels=(payload?.labels || []).filter(l=>l.label_type!=='Mother');
 if(!labels.length) return {printed:false};
 const printer=await loadProductQrPrinter();
 const layouts=printer.normalizeLayouts(payload?.layouts);
 const method=getPrinterMethod();
 if(method==='rawbt') {
  const lang=getRawBtLang();
  return printRawViaRawBt(buildRawBtCommand(lang,labels,layouts.unit,printer));
 }
 if(method==='qz') {
  try {
   initPackingQzSettings();
   const config=getPackingQzSettings();
   const qz=await getPackingQzClient().connect(config);
   const targetPrinter=config.printer || await qz.printers.getDefault();
   if(!targetPrinter) throw new Error('Printer QZ belum dipilih.');
   const jobs=printer.buildZplJobsForGroup(labels,'Unit',layouts.unit);
   await qz.print(qz.configs.create(targetPrinter,{encoding:'UTF-8'}),jobs);
   return {printed:true,method:'qz',printer:targetPrinter};
  } catch(qzErr) {
   console.warn('WMS QZ print fallback to browser:',qzErr);
  }
 }
 const html=printer.buildBrowserHtml([],labels,layouts);
 await printUnitLabelsViaBrowser(html);
 return {printed:true,method:'browser'};
}
function motherUnpackMessage(text='') {
 const el=$('mother-unpack-error');
 if(!el) return;
 el.textContent=text;
 el.classList.toggle('hidden',!text);
}
function updateMotherUnpackPreview() {
 if(!motherUnpackCtx) return;
 const {remainingChildQty,maxPickChildQty,childUom}=motherUnpackCtx;
 const qty=Number($('mother-unpack-qty').value);
 const valid=Number.isInteger(qty) && qty>=1 && qty<=maxPickChildQty;
 const rem=valid?(remainingChildQty-qty):remainingChildQty;
 $('mother-unpack-after').textContent=valid
  ? (rem===0?`Sisa Barcode Parent nanti: 0 ${childUom} (habis / Empty)`:`Sisa Barcode Parent nanti: ${rem} ${childUom} (Partial)`)
  : `Masukkan angka bulat 1 sampai ${maxPickChildQty} ${childUom}.`;
 $('mother-unpack-print').disabled=motherUnpackBusy || !valid;
 $('mother-unpack-noprint').disabled=motherUnpackBusy || !valid;
}
function formatOpenPartialParents(list) {
 return (list || []).map(p=>[
  p.qr_value,
  'sisa '+(p.remaining_child_qty ?? 0)+(p.child_uom?' '+p.child_uom:''),
  p.batch_no?'Batch '+p.batch_no:'',
  p.expiry_date?'EXP '+p.expiry_date:'',
 ].filter(Boolean).join(' · ')).join('\n');
}
function printerMethodSummary() {
 const method=getPrinterMethod();
 if(method==='rawbt') return 'RawBT ('+getRawBtLang().toUpperCase()+')';
 if(method==='qz') {
  initPackingQzSettings();
  const cfg=getPackingQzSettings();
  return 'QZ Tray'+(cfg?.printer?' · '+cfg.printer:'');
 }
 return 'Browser Print';
}
function pickPrintMessage(text='') {
 const el=$('pick-print-error');
 if(!el) return;
 el.textContent=text;
 el.classList.toggle('hidden',!text);
}
function collectPickPrintPlans() {
 const plans=[];
 let total=0, invalid=false;
 for(const item of pickPrintItems) {
  if(!item.checked) continue;
  const count=Number(item.count);
  if(!Number.isInteger(count) || count<1 || count>500) { invalid=true; continue; }
  total+=count;
  plans.push({row_name:item.row_name,label_count:count});
 }
 if(total>500) invalid=true;
 return {plans,total,invalid};
}
function syncPickPrintButtons() {
 const confirmBtn=$('pick-print-confirm');
 const reprintBtn=$('pick-print-reprint');
 const {plans,total,invalid}=collectPickPrintPlans();
 const canCreate=Boolean(pickPrintData && pickPrintData.can_create);
 if(confirmBtn) {
  confirmBtn.disabled=pickPrintBusy || !canCreate || !plans.length || invalid;
  confirmBtn.textContent=pickPrintBusy?'Mencetak…':(total?'Cetak Barcode Item ('+total+')':'Cetak Barcode Item');
 }
 if(reprintBtn) {
  const issued=Number(pickPrintData?.issued_count) || 0;
  reprintBtn.classList.toggle('hidden',!(issued>0 && pickPrintData?.issued_serial_names?.length));
  reprintBtn.disabled=pickPrintBusy;
  reprintBtn.textContent='Cetak Ulang ('+issued+' label)';
 }
 if(total>500) pickPrintMessage('Maksimal 500 label dalam satu kali cetak.');
 else if(invalid) pickPrintMessage('Jumlah label tiap baris harus bilangan bulat 1 sampai 500.');
 else if(pickPrintData && !canCreate) pickPrintMessage('Tidak ada izin membuat Barcode Item (Product QR Serial).');
 else pickPrintMessage('');
}
function renderPickPrintRows() {
 const container=$('pick-print-rows');
 if(!container) return;
 container.replaceChildren();
 if(!pickPrintItems.length) {
  const empty=document.createElement('div');
  empty.className='pick-print-empty';
  empty.textContent='Tidak ada baris item pada Pick List ini.';
  container.append(empty);
  syncPickPrintButtons();
  return;
 }
 for(const item of pickPrintItems) {
  const rowEl=document.createElement('div');
  rowEl.className='pick-print-row';
  const label=document.createElement('label');
  label.className='pick-print-check';
  const cb=document.createElement('input');
  cb.type='checkbox';
  cb.checked=Boolean(item.checked);
  const info=document.createElement('div');
  info.className='pick-print-info';
  const title=document.createElement('strong');
  title.textContent=item.item_name || item.item_code;
  const meta=document.createElement('small');
  meta.textContent=[
   item.item_code,
   item.batch_no?'Batch: '+item.batch_no:'',
   item.expiry_date?'EXP: '+item.expiry_date:'',
   Number((item.qty || 0).toFixed(3))+' '+(item.uom || ''),
   item.issued_count?'Sudah terbit: '+item.issued_count:'',
  ].filter(Boolean).join(' · ');
  info.append(title,meta);
  label.append(cb,info);
  const qtyInput=document.createElement('input');
  qtyInput.type='number';
  qtyInput.className='pick-print-qty';
  qtyInput.min='1';
  qtyInput.max='500';
  qtyInput.step='1';
  qtyInput.inputMode='numeric';
  qtyInput.value=String(item.count);
  qtyInput.disabled=!item.checked;
  qtyInput.setAttribute('aria-label','Jumlah label '+(item.item_name || item.item_code));
  cb.addEventListener('change',()=>{
   item.checked=Boolean(cb.checked);
   qtyInput.disabled=!item.checked;
   syncPickPrintButtons();
  });
  qtyInput.addEventListener('input',()=>{
   item.count=Number(qtyInput.value);
   syncPickPrintButtons();
  });
  rowEl.append(label,qtyInput);
  container.append(rowEl);
 }
 syncPickPrintButtons();
}
function closePickPrintModal() {
 if(!pickPrintOpen || pickPrintBusy) return;
 pickPrintOpen=false;
 pickPrintData=null;
 pickPrintItems=[];
 $('pick-print-modal')?.classList?.add('hidden');
 const main=document.querySelector('main');
 if(main) main.inert=pickPrintMainWasInert;
 document.body.classList.remove('scanning');
 $('pick-print-labels')?.focus();
}
async function openPickPrintModal() {
 if(!pickDraft || pickBusy || scanTask || pickPrintOpen) return;
 pickPrintOpen=true;
 pickPrintBusy=true;
 pickPrintData=null;
 pickPrintItems=[];
 pickPrintMessage('');
 const summary=$('pick-print-summary');
 if(summary) summary.textContent=pickDraft.name+' · '+printerMethodSummary();
 const rowsEl=$('pick-print-rows');
 if(rowsEl) {
  rowsEl.replaceChildren();
  const loading=document.createElement('div');
  loading.className='pick-print-empty';
  loading.textContent='Memuat daftar item untuk dicetak…';
  rowsEl.append(loading);
 }
 const main=document.querySelector('main');
 pickPrintMainWasInert=Boolean(main?.inert);
 if(main) main.inert=true;
 document.body.classList.add('scanning');
 $('pick-print-modal')?.classList?.remove('hidden');
 syncPickPrintButtons();
 $('close-pick-print')?.focus();
 try {
  const data=await call('get_pick_list_label_data',{pick_list_name:pickDraft.name},false,motherUnpackApi);
  if(!pickPrintOpen) return;
  pickPrintData=data;
  pickPrintItems=(data?.rows || []).map(r=>({
   ...r,
   checked:true,
   count:Math.max(1,Math.min(500,Number(r.default_label_count) || 1)),
  }));
  pickPrintBusy=false;
  renderPickPrintRows();
 } catch(e) {
  if(!pickPrintOpen) return;
  pickPrintBusy=false;
  if(rowsEl) rowsEl.replaceChildren();
  pickPrintMessage(e?.message || 'Gagal memuat data label Pick List.');
  syncPickPrintButtons();
 }
}
async function confirmPickPrint() {
 if(!pickPrintOpen || pickPrintBusy || !pickPrintData) return;
 const {plans,invalid}=collectPickPrintPlans();
 if(!plans.length || invalid) { syncPickPrintButtons(); return; }
 pickPrintBusy=true;
 pickPrintMessage('');
 syncPickPrintButtons();
 try {
  const res=await call('issue_pick_list_unit_labels',{
   pick_list_name:pickPrintData.pick_list,
   plans:JSON.stringify(plans),
  },true,motherUnpackApi);
  const printRes=await printUnitLabelsFromWms(res);
  const count=Number(res?.label_count) || (res?.labels || []).length || 0;
  pickPrintBusy=false;
  closePickPrintModal();
  message(count+' Barcode Item siap dicetak'+(printRes?.method?' ('+printRes.method.toUpperCase()+')':'')+'.','success');
 } catch(e) {
  pickPrintBusy=false;
  pickPrintMessage(e?.message || 'Gagal mencetak Barcode Item.');
  syncPickPrintButtons();
 }
}
async function reprintPickLabels() {
 if(!pickPrintOpen || pickPrintBusy || !pickPrintData?.issued_serial_names?.length) return;
 pickPrintBusy=true;
 pickPrintMessage('');
 syncPickPrintButtons();
 try {
  const res=await call('reprint_labels',{
   serial_names:JSON.stringify(pickPrintData.issued_serial_names),
  },true,motherUnpackApi);
  const printRes=await printUnitLabelsFromWms(res);
  const count=Number(res?.label_count) || (res?.labels || []).length || 0;
  pickPrintBusy=false;
  closePickPrintModal();
  message(count+' label dicetak ulang'+(printRes?.method?' ('+printRes.method.toUpperCase()+')':'')+'.','success');
 } catch(e) {
  pickPrintBusy=false;
  pickPrintMessage(e?.message || 'Gagal mencetak ulang label.');
  syncPickPrintButtons();
 }
}
function closePickPartialModal(confirmed=false) {
 if(!pickPartialOpen) return;
 pickPartialOpen=false;
 $('pick-partial-modal').classList.add('hidden');
 const main=document.querySelector('main');
 if(main) main.inert=pickPartialMainWasInert;
 const resolve=pickPartialResolve;
 pickPartialResolve=null;
 if(resolve) resolve(confirmed);
}
function confirmUseSealedOverPartial(openList) {
 if(pickPartialOpen) return Promise.resolve(false);
 $('pick-partial-list').textContent=formatOpenPartialParents(openList);
 pickPartialOpen=true;
 const main=document.querySelector('main');
 pickPartialMainWasInert=!!main?.inert;
 if(main) main.inert=true;
 $('pick-partial-modal').classList.remove('hidden');
 $('pick-partial-cancel').focus();
 if(!$('camera-modal').classList.contains('hidden')) setTimeout(()=>finishCamera(),0);
 return new Promise(resolve=>{pickPartialResolve=resolve;});
}
function openMotherUnpack(ctx) {
 motherUnpackCtx=ctx;
 motherUnpackOpen=true;
 motherUnpackMessage('');
 const partialEl=$('mother-unpack-partial-warning');
 if(partialEl) {
  const openList=ctx.openPartialParents || [];
  if(openList.length) {
   partialEl.textContent='Masih ada Barcode Parent terbuka! Habiskan dulu sebelum membuka yang baru:\n'+formatOpenPartialParents(openList);
   partialEl.classList.remove('hidden');
  } else {
   partialEl.textContent='';
   partialEl.classList.add('hidden');
  }
 }
 const lines=[
  (ctx.item.item_name || ctx.item.item_code)+' · '+ctx.item.item_code,
  'Barcode Parent: '+ctx.item.qr_value+(ctx.item.batch_no?' · Batch '+ctx.item.batch_no:''),
  'Sisa Barcode Parent: '+ctx.remainingChildQty+' / '+(ctx.item.child_qty || ctx.remainingChildQty)+' '+ctx.childUom,
  'Kebutuhan Pick List: '+Number((ctx.remainingStock / ctx.row.conversion_factor).toFixed(3))+' '+ctx.row.uom+' (maks '+ctx.maxPickChildQty+' '+ctx.childUom+')',
 ];
 $('mother-unpack-info').textContent=lines.join('\n');
 $('mother-unpack-qty-label').textContent='Jumlah diambil ('+ctx.childUom+')';
 const input=$('mother-unpack-qty');
 input.min='1';
 input.max=String(ctx.maxPickChildQty);
 input.value=String(ctx.maxPickChildQty);
 updateMotherUnpackPreview();
 const main=document.querySelector('main');
 motherUnpackMainWasInert=!!main?.inert;
 if(main) main.inert=true;
 $('mother-unpack-modal').classList.remove('hidden');
 $('mother-unpack-print').focus();
 if(!$('camera-modal').classList.contains('hidden')) setTimeout(()=>finishCamera(),0);
}
function closeMotherUnpack() {
 if(!motherUnpackOpen || motherUnpackBusy) return;
 motherUnpackOpen=false;
 motherUnpackCtx=null;
 motherUnpackMessage('');
 $('mother-unpack-modal').classList.add('hidden');
 const main=document.querySelector('main');
 if(main) main.inert=motherUnpackMainWasInert;
}
async function confirmMotherUnpack(shouldPrint) {
 if(!motherUnpackCtx || motherUnpackBusy) return;
 const ctx=motherUnpackCtx;
 const qty=Number($('mother-unpack-qty').value);
 if(!Number.isInteger(qty) || qty<1 || qty>ctx.maxPickChildQty) {
  motherUnpackMessage('Jumlah harus bilangan bulat antara 1 sampai '+ctx.maxPickChildQty+' '+ctx.childUom+'.');
  return;
 }
 motherUnpackBusy=true;
 motherUnpackMessage('');
 $('mother-unpack-print').disabled=true;
 $('mother-unpack-noprint').disabled=true;
 $('mother-unpack-print').textContent=shouldPrint?'Membuka & mencetak…':'Buka & Cetak Barcode Item';
 $('mother-unpack-noprint').textContent=shouldPrint?'Buka Tanpa Cetak':'Membuka…';
 try {
  const existingTotal=pickScans.filter(scan=>scan.source_rack_code===ctx.effectiveWh && (scan.batch_no || '')===(ctx.item.batch_no || '') && pickDraft.items.find(entry=>entry.name===scan.row_name)?.item_code===ctx.item.item_code).reduce((sum,scan)=>sum+scan.qty*pickDraft.items.find(entry=>entry.name===scan.row_name).conversion_factor,0);
  const unpackStockQty=qty*ctx.childCf;
  await call('validate_source_scan',{code:ctx.item.qr_value,company:pickDraft.company,warehouse:ctx.effectiveWh,stock_qty:existingTotal+unpackStockQty},false,pickApi);
  const res=await call('unpack_mother_labels',{mother_identifier:ctx.item.qr_value,qty},true,motherUnpackApi);
  const labels=Array.isArray(res?.labels)?res.labels:[];
  if(!labels.length) throw new Error('Tidak ada Barcode Item yang diterbitkan dari Barcode Parent.');
  const addedScans=labels.map(child=>{
   const cStock=Number(child.conversion_factor)>0?Number(child.conversion_factor):ctx.childCf;
   const cRowQty=Number((cStock/ctx.row.conversion_factor).toFixed(6));
   return {
    row_name:ctx.row.name,
    code:child.qr_value,
    qty:cRowQty,
    source_rack_code:ctx.effectiveWh,
    serial_no:'',
    batch_no:child.batch_no || ctx.item.batch_no || '',
    qr_value:child.qr_value || '',
   };
  });
  await savePickProgress([...pickScans,...addedScans]);
  motherUnpackBusy=false;
  closeMotherUnpack();
  const remAfter=res?.mother?.remaining_child_qty ?? (ctx.remainingChildQty-qty);
  if(shouldPrint) {
   try {
    const printed=await printUnitLabelsFromWms(res);
    const via=printed?.method==='qz'?`terkirim ke ${printed.printer}`:printed?.method==='rawbt'?'pop-up RawBT dibuka':'dialog cetak dibuka';
    message(`Barcode Parent dibuka (${qty} ${ctx.childUom}) · ${labels.length} label ${via} & masuk Pick List (sisa ${remAfter} ${ctx.childUom}).`,'success');
   } catch(printErr) {
    message(`Barcode Parent dibuka (${qty} ${ctx.childUom}) & masuk Pick List, namun cetak gagal: ${printErr.message || printErr}`,'error');
   }
  } else {
   message(`Barcode Parent dibuka (${qty} ${ctx.childUom}) tanpa cetak & masuk Pick List (sisa ${remAfter} ${ctx.childUom}).`,'success');
  }
  scanFeedback(false);
 } catch(e) {
  motherUnpackMessage(e.message || String(e));
  scanFeedback(true);
 } finally {
  motherUnpackBusy=false;
  $('mother-unpack-print').textContent='Buka & Cetak Barcode Item';
  $('mother-unpack-noprint').textContent='Buka Tanpa Cetak';
  if(motherUnpackOpen) updateMotherUnpackPreview();
 }
}
async function resolvePickScan(code) {
 if(!pickDraft) throw new Error('Ambil draft Pick List terlebih dahulu.');
 if(pickQrValues.has(code)) throw new Error('QR ini sudah discan dalam Pick List ini.');
 const item=await call('lookup_item',{code,company:pickDraft.company},false,pickApi);
  if(item.warehouse) {
   throw new Error('Scan label produk, bukan QR gudang.');
  }
 const chosenWh=$('pick-warehouse-select')?.value || pickWarehouse;
 if(item.qr_value && pickQrValues.has(item.qr_value)) throw new Error('QR ini sudah discan dalam Pick List ini.');
   const possible=pickDraft.items.filter(row=>{
    const rowWh=chosenWh || row.warehouse;
    return row.item_code===item.item_code && pickProgress(row)<row.stock_qty-0.000001 && (!rowWh || !pickScans.some(scan=>scan.row_name===row.name && scan.source_rack_code!==rowWh));
   });
 if(!possible.length) throw new Error('Item tidak ada dalam panduan atau jumlahnya sudah terpenuhi.');
  const row=possible.find(candidate=>(!chosenWh || candidate.warehouse===chosenWh) && candidate.batch_no && candidate.batch_no===item.batch_no)
   || possible.find(candidate=>(!chosenWh || candidate.warehouse===chosenWh) && item.batch_no && pickScans.some(scan=>scan.row_name===candidate.name && scan.batch_no===item.batch_no))
   || possible.find(candidate=>!chosenWh || candidate.warehouse===chosenWh)
   || possible[0];
 const effectiveWh=chosenWh || row.warehouse;
 if(!effectiveWh) throw new Error('Pilih Gudang asal terlebih dahulu.');
 if(item.has_batch_no && !item.batch_no) throw new Error('Item memerlukan batch. Scan QR atau nomor batch.');
 if(item.has_serial_no && !item.serial_no) throw new Error('Item memerlukan Serial No. Scan nomor serial.');
 if(item.serial_no && pickScans.some(scan=>scan.serial_no===item.serial_no)) throw new Error('Serial No ini sudah discan.');
  const remainingStock=Math.max(0,row.stock_qty-pickProgress(row));
  const itemScanQty=Number(item.scan_qty)>0?Number(item.scan_qty):1;
  const itemStockQty=itemScanQty*(Number(item.conversion_factor)||1);
  const openPartialParents=(item.label_type==='Mother' && item.mother_status==='Sealed' && Array.isArray(item.open_partial_parents))
   ? item.open_partial_parents.filter(p=>p?.qr_value && !pickQrValues.has(p.qr_value))
   : [];
  if(item.label_type==='Mother' && itemStockQty>remainingStock+0.000001) {
   const remainingChildQty=Number(item.remaining_child_qty ?? item.child_qty ?? 0);
   const childCf=Number(item.child_conversion_factor || 0);
   const childUom=item.child_uom || item.stock_uom || '';
   const maxPickChildQty=(remainingChildQty>0 && childCf>0)?Math.min(remainingChildQty,Math.floor((remainingStock+0.000001)/childCf)):0;
   if(maxPickChildQty>=1) {
    openMotherUnpack({item,row,effectiveWh,remainingStock,remainingChildQty,childCf,childUom,maxPickChildQty,openPartialParents});
    return 'Buka Barcode Parent ('+(item.item_name || item.item_code)+')…';
   }
   throw new Error('Isi Barcode Parent ('+Number(itemStockQty.toFixed(3))+' '+(item.stock_uom || '')+') melebihi sisa Pick List ('+Number(remainingStock.toFixed(3))+' '+(item.stock_uom || '')+'). Buka Barcode Parent terlebih dahulu.');
  }
  if(openPartialParents.length) {
   const proceed=await confirmUseSealedOverPartial(openPartialParents);
   if(!proceed) return 'Dibatalkan · habiskan Parent terbuka dulu: '+openPartialParents[0].qr_value;
  }
  const desiredStock=(item.label_type==='Mother' || item.explicit_uom)?itemStockQty:row.conversion_factor;
  const qty=Number((Math.min(desiredStock,remainingStock)/row.conversion_factor).toFixed(6));
  const total=pickScans.filter(scan=>scan.source_rack_code===effectiveWh && (scan.batch_no || '')===(item.batch_no || '') && pickDraft.items.find(entry=>entry.name===scan.row_name)?.item_code===item.item_code).reduce((sum,scan)=>sum+scan.qty*pickDraft.items.find(entry=>entry.name===scan.row_name).conversion_factor,0)+qty*row.conversion_factor;
  await call('validate_source_scan',{code,company:pickDraft.company,warehouse:effectiveWh,stock_qty:total},false,pickApi);
  await savePickProgress([...pickScans,{row_name:row.name,code,qty,source_rack_code:effectiveWh,serial_no:item.serial_no || '',batch_no:item.batch_no || '',qr_value:item.qr_value || ''}]);
 const tag=item.label_type==='Mother'?'Parent · ':'';
 return tag+(item.item_name || item.item_code)+' · +'+Number(qty.toFixed(3))+' '+row.uom;
}
async function submitPick(shortPickReason='') {
 const isShort=!pickComplete() && pickCanShortSubmit();
 if(pickBusy || !(pickComplete() || isShort)) return;
 const reason=String(shortPickReason || '').trim();
 if(isShort && !reason) { message('Isi alasan Short Pick terlebih dahulu.','error'); return; }
 pickBusy=true; renderPick(); $('pick-save').textContent='Mengirim...';
 try {
  const payload={name:pickDraft.name,modified:pickDraft.modified,scans:pickScans.map(({row_name,code,qty,source_rack_code})=>({row_name,code,qty,source_rack_code}))};
  if(reason) payload.short_pick_reason=reason;
  const result=await call('submit_draft',payload,true,pickApi);
  if(result.docstatus!==1) throw new Error('Pick List belum berhasil disubmit.');
  pickDraft=null; pickScans=[]; pickQrValues.clear(); pickWarehouse='';
  $('pick-search').disabled=false; $('pick-document').disabled=false; $('pick-load').classList.remove('hidden'); $('pick-clear').classList.add('hidden'); $('pick-print-labels')?.classList?.add('hidden'); $('pick-summary').classList.add('hidden');
  for(const id of ['pick-guide-section','pick-scan-section','pick-submit-section']) $(id).classList.add('hidden');
  persistSession();loadPickNames();loadDashboardCounts();
  const extras=[
   result.picking_duration_label?'Durasi: '+result.picking_duration_label:'',
   result.dry_packing_list?'Packing: '+result.dry_packing_list:'',
   result.run_status?'Run '+result.run_status:'',
  ].filter(Boolean).join(' · ');
  message('Pick List '+result.name+' berhasil disubmit'+(extras?' ('+extras+')':'')+'.','success');
 } catch(e) { message(e.message,'error'); }
 finally { pickBusy=false; $('pick-save').textContent='Submit Pick List'; renderPick(); }
}
function loadDashboardCounts() {
 const company=$('company')?.value || '';
 call('get_dashboard_counts',company?{company}:{},false,inquiryApi).then(counts=>{
  if(!counts || typeof counts!=='object') return;
  for(const [id,val] of [['badge-pickcheck',counts.pending_transfers],['badge-transfers',counts.pending_transfers],['badge-receipts',counts.pending_receipts],['badge-picks',counts.pending_picks],['badge-orderpack',counts.pending_packings]]) {
   const n=Number(val)||0, el=$(id);
   if(!el) continue;
   el.textContent=n>99?'99+':String(n);
   el.classList.toggle('hidden',n<=0);
  }
 }).catch(()=>{});
}
async function init() {
  try {
   const r=await fetch('/api/method/frappe.auth.get_logged_user',{credentials:'include'}); const data=await r.json(); if(!r.ok || !data.message || data.message==='Guest') return;
   sessionUser=data.message;$('user').textContent=data.message; $('login').classList.add('hidden');
   try { setup=await call('get_setup'); } catch { setup={companies:[],default_company:'',purposes:[],warehouses:[],sources:{}}; }
   if(setup.purposes.length) fillPurposes();
   fill($('company'),setup.companies,'Pilih perusahaan'); fill($('source-company'),setup.companies,'Pilih perusahaan'); if(setup.companies.includes(setup.default_company)) $('company').value=setup.default_company; $('stock-advanced').classList.toggle('hidden',(setup.companies || []).length<=1); updateWarehouses(); updatePurpose(); updateSourceTypes(); loadDashboardCounts();
   try {const saved=JSON.parse(localStorage.getItem(sessionKey()) || 'null');if(saved?.version===1 && Array.isArray(saved.stock?.rows) && Array.isArray(saved.pick?.scans)) savedSession=saved;} catch {}
   const requestedRoute=location.hash ? routeFromHash() : savedSession?.mode==='pick'?'pick':savedSession?'stock':'home';
   routeReady=true;
   setRoute(requestedRoute,true);
   if(savedSession) await restoreSession(requestedRoute);
  }
 catch(e) { message(e.message,'error'); }
}
function fmtInquiryQty(v) {
 const n=Number(v); if(!Number.isFinite(n)) return '0';
 return Number.isInteger(n)?String(n):String(Number(n.toFixed(4)));
}
function renderInquiryResult(data) {
 const box=$('inquiry-result'); box.replaceChildren(); box.classList.remove('hidden');
 const badge=document.createElement('span');
 badge.className='inquiry-badge'+(data.kind==='warehouse'?' warehouse':data.qr_info?.label_type==='Mother'?' mother':'');
 badge.textContent=data.kind==='warehouse'?'Gudang / Rak':(data.scan_source || 'Item');
 const title=document.createElement('h3'); title.className='inquiry-title';
 const sub=document.createElement('p'); sub.className='inquiry-sub';
 box.append(badge,title,sub);

 if(data.kind==='warehouse') {
  title.textContent=data.warehouse_name || data.warehouse;
  sub.textContent=[data.warehouse,data.company,data.parent_warehouse?'Induk: '+data.parent_warehouse:''].filter(Boolean).join(' · ');
  const stat=document.createElement('div'); stat.className='inquiry-stat';
  const statVal=document.createElement('span'); statVal.className='inquiry-stat-val'; statVal.textContent=String(data.item_count || 0);
  const statLbl=document.createElement('span'); statLbl.className='inquiry-stat-lbl'; statLbl.textContent='Jenis item tersimpan';
  stat.append(statVal,statLbl); box.append(stat);
  const listTitle=document.createElement('div'); listTitle.className='inquiry-list-title'; listTitle.textContent='Isi Gudang / Rak';
  box.append(listTitle);
  if(!(data.items || []).length) {
   const empty=document.createElement('p'); empty.className='count'; empty.textContent='Belum ada stok tersimpan di lokasi ini.';
   box.append(empty);
  } else {
   for(const it of data.items) {
    const btn=document.createElement('button'); btn.type='button'; btn.className='inquiry-row clickable';
    const main=document.createElement('span'); main.className='inquiry-row-main';
    const strong=document.createElement('strong'); strong.textContent=it.item_name || it.item_code;
    const small=document.createElement('small'); small.textContent=it.item_code;
    main.append(strong,small);
    const qty=document.createElement('span'); qty.className='inquiry-row-qty';
    const rowQty=it.display_actual_qty ?? it.actual_qty;
    const rowUom=it.display_uom || it.stock_uom || '';
    qty.textContent=fmtInquiryQty(rowQty)+' '+rowUom;
    btn.append(main,qty);
    btn.addEventListener('click',()=>runInquiry(it.item_code));
    box.append(btn);
   }
  }
  return;
 }

 const displayUom=data.display_uom || data.default_inventory_uom || data.stock_uom || '';
 const displayTotal=data.display_total_qty ?? data.total_qty;
 title.textContent=data.item_name || data.item_code;
 sub.textContent=[data.item_code,data.item_group,data.matched_code && data.matched_code!==data.item_code?'Kode: '+data.matched_code:''].filter(Boolean).join(' · ');
 const stat=document.createElement('div'); stat.className='inquiry-stat';
 const statVal=document.createElement('span'); statVal.className='inquiry-stat-val'; statVal.textContent=fmtInquiryQty(displayTotal)+' '+displayUom;
 const statLbl=document.createElement('span'); statLbl.className='inquiry-stat-lbl'; statLbl.textContent='Total stok semua gudang';
 stat.append(statVal,statLbl); box.append(stat);

 const metaLines=[];
 if(data.qr_info?.label_type==='Mother') {
  const st=data.qr_info.status==='Sealed'?'Utuh':data.qr_info.status==='Partial'?'Terbuka':data.qr_info.status==='Empty'?'Habis':data.qr_info.status;
  metaLines.push(`Barcode Parent (${data.qr_info.uom || '-'}) · Status: ${st} · Sisa ${data.qr_info.remaining_child_qty ?? 0}/${data.qr_info.child_qty ?? 0} ${data.qr_info.child_uom || ''}`);
 } else if(data.matched_uom) {
  metaLines.push('UOM Barcode: '+data.matched_uom);
 }
 if(data.batch_no) metaLines.push('Batch: '+data.batch_no);
 if(data.expiry_date) metaLines.push('EXP: '+data.expiry_date);
 if(data.serial_no && !data.qr_info) metaLines.push('Serial: '+data.serial_no);
 if(metaLines.length) {
  const meta=document.createElement('div'); meta.className='inquiry-meta';
  for(const line of metaLines) { const row=document.createElement('div'); row.textContent=line; meta.append(row); }
  box.append(meta);
 }

 const locTitle=document.createElement('div'); locTitle.className='inquiry-list-title'; locTitle.textContent='Stok per Gudang / Rak';
 box.append(locTitle);
 if(!(data.bins || []).length) {
  const empty=document.createElement('p'); empty.className='count'; empty.textContent='Stok saat ini 0 di semua gudang.';
  box.append(empty);
 } else {
  for(const b of data.bins) {
   const row=document.createElement('div'); row.className='inquiry-row';
   const main=document.createElement('span'); main.className='inquiry-row-main';
   const strong=document.createElement('strong'); strong.textContent=b.warehouse;
   main.append(strong);
   const resQty=b.display_reserved_qty ?? b.reserved_qty;
   if(resQty) { const small=document.createElement('small'); small.textContent='Reserved: '+fmtInquiryQty(resQty)+' '+displayUom; main.append(small); }
   const qty=document.createElement('span'); qty.className='inquiry-row-qty'; qty.textContent=fmtInquiryQty(b.display_actual_qty ?? b.actual_qty)+' '+displayUom;
   row.append(main,qty); box.append(row);
  }
 }

 if((data.uoms || []).length>1 || (data.barcodes || []).length) {
  const det=document.createElement('details'); det.className='stock-advanced';
  const sum=document.createElement('summary'); sum.textContent='Detail UOM & Barcodes'; det.append(sum);
  if((data.uoms || []).length>1) {
   const p=document.createElement('p'); p.className='count'; p.style.margin='6px 0';
   p.textContent='UOM: '+data.uoms.map(u=>u.conversion_factor===1?u.uom:`${u.uom} (${fmtInquiryQty(u.conversion_factor)} ${data.stock_uom})`).join(', ');
   det.append(p);
  }
  if((data.barcodes || []).length) {
   const p=document.createElement('p'); p.className='count'; p.style.margin='6px 0';
   p.textContent='Barcodes: '+data.barcodes.map(b=>b.uom?`${b.barcode} (${b.uom})`:b.barcode).join(', ');
   det.append(p);
  }
  box.append(det);
 }

 const actions=document.createElement('div'); actions.className='inquiry-actions';
 const moveBtn=document.createElement('button'); moveBtn.type='button'; moveBtn.textContent='Pindah Gudang';
 moveBtn.addEventListener('click',()=>openStockPreset('Material Transfer'));
 actions.append(moveBtn); box.append(actions);
}
async function runInquiry(rawCode) {
 const code=String(rawCode || '').trim();
 if(!code) { message('Scan atau ketik kode terlebih dahulu.','error'); return ''; }
 if(inquiryBusy) return '';
 inquiryBusy=true; $('inquiry-submit').disabled=true;
 try {
  const data=await call('lookup',{code,company:$('company').value || ''},false,inquiryApi);
  renderInquiryResult(data);
  $('inquiry-input').value='';
  clearStatus();
  const toastUom=data.display_uom || data.default_inventory_uom || data.stock_uom || '';
  const toastQty=data.display_total_qty ?? data.total_qty;
  return data.kind==='warehouse' ? `${data.warehouse_name} · ${data.item_count} item` : `${data.item_name} · ${fmtInquiryQty(toastQty)} ${toastUom}`;
 } catch(e) {
  message(e.message,'error');
  throw e;
 } finally {
  inquiryBusy=false; $('inquiry-submit').disabled=false;
 }
}
async function submitStockManual() {
 const input=$('stock-manual-input'), code=String(input.value || '').trim();
 if(!code) return;
 input.value='';
 try {
  const text=await resolveScan(code);
  message(text,'success');
 } catch(e) {
  message(e.message || String(e),'error');
 }
 input.focus();
}
function pickCheckStorageKey(mrName) { return 'wms-pickcheck-v1:'+(sessionUser || 'user')+':'+mrName; }
function persistPickCheck() {
 if(!pickCheckDoc) return;
 pickCheckQrValues.clear();
 pickCheckScans.forEach(s=>{if(s.qr_value) pickCheckQrValues.add(s.qr_value);});
 try {
  if(!pickCheckScans.length) localStorage.removeItem(pickCheckStorageKey(pickCheckDoc.name));
  else localStorage.setItem(pickCheckStorageKey(pickCheckDoc.name),JSON.stringify({scans:pickCheckScans}));
 } catch {}
}
function pickCheckProgress(row) {
 return pickCheckScans.filter(s=>s.row_name===row.row_name).reduce((sum,s)=>sum+s.stock_qty,0);
}
function isPickCheckComplete() {
 return !!(pickCheckDoc && pickCheckDoc.items.length && pickCheckDoc.items.every(r=>Math.abs(pickCheckProgress(r)-r.stock_qty)<=0.000001));
}
function openPickCheckDoneModal() {
 if(!pickCheckDoc) return;
 const route=[pickCheckDoc.from_warehouse,pickCheckDoc.to_warehouse].filter(Boolean).join(' → ');
 $('pickcheck-done-sub').textContent=[pickCheckDoc.name,pickCheckDoc.items.length+' item lengkap',route].filter(Boolean).join(' · ');
 const ul=$('pickcheck-done-items'); ul.replaceChildren();
 pickCheckDoc.items.forEach(row=>{
  const li=document.createElement('li');
  const title=document.createElement('strong'); title.textContent=row.item_name || row.item_code;
  const qty=document.createElement('span'); qty.textContent=Number((row.qty || 0).toFixed(3))+' '+(row.uom || '');
  li.append(title,qty); ul.append(li);
 });
 pickCheckDoneOpen=true;
 $('pickcheck-done-modal').classList.remove('hidden');
 if(!$('camera-modal').classList.contains('hidden')) setTimeout(()=>finishCamera(),0);
}
function closePickCheckDoneModal() {
 pickCheckDoneOpen=false;
 $('pickcheck-done-modal').classList.add('hidden');
}
function finishPickCheckAndReturn() {
 closePickCheckDoneModal();
 if(pickCheckDoc) {
  pickCheckScans=[];
  persistPickCheck();
 }
 clearPickCheck();
}
function renderPickCheck() {
 const hasDoc=!!pickCheckDoc;
 $('pickcheck-picker-wrap').classList.toggle('hidden',hasDoc);
 $('pickcheck-active-wrap').classList.toggle('hidden',!hasDoc);
 $('pickcheck-guide-section').classList.toggle('hidden',!hasDoc);
 $('pickcheck-scan-section').classList.toggle('hidden',!hasDoc);
 $('pickcheck-submit-section')?.classList?.toggle('hidden',!hasDoc);
 const list=$('pickcheck-guide-list'); list.replaceChildren();
 if(!pickCheckDoc) return;
 const route=[pickCheckDoc.from_warehouse,pickCheckDoc.to_warehouse].filter(Boolean).join(' → ');
 $('pickcheck-summary').textContent=[pickCheckDoc.name,pickCheckDoc.material_request_type,route].filter(Boolean).join(' · ');
 let done=0;
 const pcPending=[], pcDone=[];
 pickCheckDoc.items.forEach(row=>{
  const complete=Math.abs(pickCheckProgress(row)-row.stock_qty)<=0.000001;
  if(complete) { done++; pcDone.push(row); } else pcPending.push(row);
 });
 [...pcPending,...pcDone].forEach(row=>{
  const progressStock=pickCheckProgress(row);
  const complete=Math.abs(progressStock-row.stock_qty)<=0.000001;
  const div=document.createElement('div'); div.className='pick-row'+(complete?' done':'');
  const heading=document.createElement('div'); heading.className='bar';
  const name=document.createElement('strong'); name.textContent=(complete?'✓ ':'')+(row.item_name || row.item_code);
  const scannedUom=Number((progressStock/(row.conversion_factor || 1)).toFixed(3));
  const targetUom=Number((row.qty || 0).toFixed(3));
  const count=document.createElement('span'); count.textContent=scannedUom+' / '+targetUom+' '+row.uom;
  heading.append(name,count);
  const whLine=[row.from_warehouse?'Ambil: '+row.from_warehouse:'',row.to_warehouse?'Ke: '+row.to_warehouse:''].filter(Boolean).join(' → ');
  const meta=document.createElement('small'); meta.textContent=[row.item_code,whLine].filter(Boolean).join(' · ');
  div.append(heading,meta);
  let last=-1; for(let i=pickCheckScans.length-1;i>=0;i--) if(pickCheckScans[i].row_name===row.row_name) {last=i;break;}
  if(last>=0) {
   const undoBtn=document.createElement('button'); undoBtn.type='button'; undoBtn.className='secondary'; undoBtn.textContent='Batalkan scan terakhir';
   undoBtn.addEventListener('click',()=>{ if(scanTask) return; pickCheckScans=pickCheckScans.filter((_,idx)=>idx!==last); persistPickCheck(); renderPickCheck(); });
   div.append(undoBtn);
  }
  list.append(div);
 });
 const allDone=!!(pickCheckDoc.items.length && done>=pickCheckDoc.items.length);
 $('pickcheck-guide-count').textContent=done+' / '+pickCheckDoc.items.length+' lengkap';
 $('pickcheck-done-banner').classList.toggle('hidden',!allDone);
 $('pickcheck-finish').classList.toggle('hidden',!hasDoc);
 $('pickcheck-finish').disabled=!allDone;
 updateCameraPrompt();
}
async function loadPickCheckDocs() {
 const request=++pickCheckListRequest;
 $('pickcheck-list-status').textContent='Memuat Material Request…';
 $('pickcheck-doc-list').replaceChildren();
 try {
  const company=$('company')?.value || '';
  const docs=await call('list_check_docs',{...(company?{company}:{}),query:$('pickcheck-search').value || ''},false,inquiryApi);
  if(request!==pickCheckListRequest) return;
  const list=$('pickcheck-doc-list'); list.replaceChildren();
  docs.forEach(doc=>{
   const card=document.createElement('div'); card.className='pick-document-card'; card.style.cssText='border:1px solid var(--line);border-radius:12px;background:var(--field-bg);margin-top:10px';
   const bar=document.createElement('div'); bar.className='bar';
   const title=document.createElement('strong'); title.textContent=doc.name;
   const badge=document.createElement('span'); badge.className='picking-badge'; badge.textContent=doc.item_count+' item';
   bar.append(title,badge); card.append(bar);
   const route=[doc.from_warehouse?'Asal: '+doc.from_warehouse:'',doc.to_warehouse?'Tujuan: '+doc.to_warehouse:''].filter(Boolean).join(' → ');
   for(const text of [[doc.material_request_type,doc.status].filter(Boolean).join(' · '),route,doc.schedule_date?'Jadwal: '+doc.schedule_date:'']) {
    if(!text) continue; const p=document.createElement('p'); p.textContent=text; card.append(p);
   }
   const btn=document.createElement('button'); btn.type='button'; btn.textContent='Mulai Ambil';
   btn.addEventListener('click',()=>openPickCheckDoc(doc.name));
   card.append(btn); list.append(card);
  });
  $('pickcheck-list-status').textContent=docs.length?docs.length+' Material Request terbuka':'Tidak ada Material Request terbuka.';
 } catch(e) {
  if(request===pickCheckListRequest) { $('pickcheck-list-status').textContent=e.message; message(e.message,'error'); }
 }
}
async function openPickCheckDoc(mrName) {
 if(pickCheckBusy) return;
 pickCheckBusy=true;
 try {
  const doc=await call('get_check_items',{mr_name:mrName},false,inquiryApi);
  pickCheckDoc=doc;
  pickCheckScans=[];
  try {
   const saved=JSON.parse(localStorage.getItem(pickCheckStorageKey(doc.name)) || 'null');
   if(Array.isArray(saved?.scans)) {
    const validRows=new Set(doc.items.map(r=>r.row_name));
    pickCheckScans=saved.scans.filter(s=>validRows.has(s.row_name) && Number(s.stock_qty)>0);
   }
  } catch {}
  persistPickCheck();
  renderPickCheck();
  clearStatus();
 } catch(e) {
  message(e.message,'error');
 } finally {
  pickCheckBusy=false;
 }
}
function clearPickCheck() {
 if(scanTask || pickCheckBusy) return;
 pickCheckDoc=null; pickCheckScans=[]; pickCheckQrValues.clear();
 renderPickCheck(); loadPickCheckDocs(); clearStatus();
}
function resetPickCheck() {
 if(!pickCheckDoc || scanTask || pickCheckBusy) return;
 if(pickCheckScans.length && !window.confirm('Reset daftar ambil untuk '+pickCheckDoc.name+'?')) return;
 pickCheckScans=[]; persistPickCheck(); renderPickCheck(); clearStatus();
}
async function resolvePickCheckScan(code) {
 if(!pickCheckDoc) throw new Error('Pilih Material Request terlebih dahulu.');
 const rawCode=String(code || '').trim();
 if(!rawCode) throw new Error('Kode scan kosong.');
 if(pickCheckQrValues.has(rawCode)) throw new Error('QR ini sudah discan.');
 const item=await call('lookup_check_item',{code:rawCode,company:pickCheckDoc.company || ''},false,inquiryApi);
 if(item.warehouse) throw new Error('Scan label produk, bukan QR gudang.');
 if(item.qr_value && pickCheckQrValues.has(item.qr_value)) throw new Error('QR ini sudah discan.');
 const matching=pickCheckDoc.items.filter(r=>r.item_code===item.item_code);
 if(!matching.length) throw new Error('SALAH BARANG! '+(item.item_name || item.item_code)+' tidak ada di '+pickCheckDoc.name+'.');
 const row=matching.find(r=>pickCheckProgress(r)<r.stock_qty-0.000001);
 if(!row) throw new Error('Jumlah '+(item.item_name || item.item_code)+' sudah lengkap.');
 const remainingStock=Math.max(0,row.stock_qty-pickCheckProgress(row));
 const itemScanQty=Number(item.scan_qty)>0?Number(item.scan_qty):1;
 const itemStockQty=itemScanQty*(Number(item.conversion_factor)||1);
 if(item.label_type==='Mother' && itemStockQty>remainingStock+0.000001) {
  throw new Error('Isi Barcode Parent ('+Number(itemStockQty.toFixed(3))+' '+(item.stock_uom || '')+') melebihi sisa ambil ('+Number(remainingStock.toFixed(3))+' '+(item.stock_uom || '')+'). Buka Barcode Parent terlebih dahulu.');
 }
 const wasComplete=isPickCheckComplete();
 const desiredStock=(item.label_type==='Mother' || item.explicit_uom)?itemStockQty:(row.conversion_factor || 1);
 const addStock=Math.min(desiredStock,remainingStock);
 pickCheckScans.push({row_name:row.row_name,code:rawCode,stock_qty:addStock,qr_value:item.qr_value || ''});
 persistPickCheck();
 renderPickCheck();
 if(!wasComplete && isPickCheckComplete()) openPickCheckDoneModal();
 const nowUom=Number((pickCheckProgress(row)/(row.conversion_factor || 1)).toFixed(3));
 const targetUom=Number((row.qty || 0).toFixed(3));
 const tag=item.label_type==='Mother'?'Parent · ':'';
 return '✓ '+tag+(item.item_name || item.item_code)+' · '+nowUom+' / '+targetUom+' '+row.uom;
}
async function submitPickCheckManual() {
 const input=$('pickcheck-manual-input'), code=String(input.value || '').trim();
 if(!code) return;
 input.value='';
 try {
  const text=await resolvePickCheckScan(code);
  message(text,'success');
 } catch(e) {
  message(e.message || String(e),'error');
 }
 input.focus();
}
for(const name of ['pick','orderpack','pickcheck','delivery','packing','inquiry','opname']) $('choose-'+name).addEventListener('click',()=>navigate(name));

// --- Stock Opname (scan sealed QR/barcodes + Kg/Gram weighing -> Draft Stock Reconciliation) ---
function opnameStorageKey() { return 'wms-opname-session-v1:'+(sessionUser || 'anon'); }
function fmtOpnameQty(v) {
 const n=Number(v); if(!Number.isFinite(n)) return '0';
 return Number(n.toFixed(4)).toString();
}
function persistOpnameSession() {
 opnameRequestKey=null;
 try {
  if(!opnameActive || !opnameWarehouse) { localStorage.removeItem(opnameStorageKey()); return; }
  localStorage.setItem(opnameStorageKey(), JSON.stringify({
   warehouse:opnameWarehouse, company:opnameCompany, itemGroup:opnameItemGroup, blind:opnameBlind,
   entrySeq:opnameEntrySeq, entries:opnameEntries,
  }));
 } catch {}
}
function rebuildOpnameQrSet() {
 opnameQrValues.clear();
 for(const e of opnameEntries) if(e.qr_value) opnameQrValues.add(e.qr_value);
}
function opnameGroupKey(itemCode, batchNo) { return itemCode+'||'+(batchNo || ''); }
function opnameAggregate() {
 const map=new Map();
 for(const e of opnameEntries) {
  const key=opnameGroupKey(e.item_code, e.batch_no);
  if(!map.has(key)) {
   map.set(key,{
    key, item_code:e.item_code, item_name:e.item_name || e.item_code, stock_uom:e.stock_uom || '',
    has_batch_no:!!e.has_batch_no, batch_no:e.batch_no || '', uoms:e.uoms || [{uom:e.stock_uom || '',conversion_factor:1}],
    batches:e.batches || [], total_qty:0, scan_count:0, weigh_count:0, entries:[],
   });
  }
  const g=map.get(key);
  g.total_qty=Number((g.total_qty + (Number(e.stock_qty) || 0)).toFixed(6));
  if(e.entry_type==='weigh') g.weigh_count++; else g.scan_count++;
  g.entries.push(e);
 }
 return map;
}
function fillOpnameWarehouses(company) {
 const list=(opnameSetup?.warehouses || []).filter(w=>!company || w.company===company);
 const sel=$('opname-warehouse'); if(!sel) return;
 const prev=sel.value;
 sel.replaceChildren(new Option('Pilih gudang',''));
 list.forEach(w=>sel.add(new Option(w.name,w.name)));
 if(list.some(w=>w.name===prev)) sel.value=prev;
}
function renderOpnameDrafts() {
 const drafts=opnameSetup?.drafts || [];
 const wrap=$('opname-drafts-wrap'), list=$('opname-drafts-list');
 if(!wrap || !list) return;
 wrap.classList.toggle('hidden', !drafts.length);
 $('opname-drafts-title').textContent='Draft Stock Reconciliation terakhir ('+drafts.length+')';
 list.replaceChildren();
 for(const d of drafts) {
  const row=document.createElement('div');
  row.className='opname-draft-link';
  const left=document.createElement('strong'); left.textContent=d.name;
  const right=document.createElement('span'); right.className='count'; right.textContent=[d.warehouse,d.posting_date].filter(Boolean).join(' · ');
  row.append(left,right);
  list.append(row);
 }
}
async function loadOpnameSetup(company='') {
 if(opnameBusy) return;
 opnameBusy=true;
 try {
  opnameSetup=await call('get_opname_setup',company?{company}:{},false,opnameApi);
  const companies=opnameSetup.companies || [];
  fill($('opname-company'), companies, 'Pilih perusahaan');
  if(companies.includes(opnameSetup.default_company)) $('opname-company').value=opnameSetup.default_company;
  $('opname-company-wrap').classList.toggle('hidden', companies.length<=1);
  fillOpnameWarehouses($('opname-company').value);
  renderOpnameDrafts();
  if(!opnameActive) {
   let saved=null;
   try { saved=JSON.parse(localStorage.getItem(opnameStorageKey()) || 'null'); } catch {}
   if(saved && saved.warehouse && (opnameSetup.warehouses || []).some(w=>w.name===saved.warehouse)) {
    if(saved.company && companies.includes(saved.company)) { $('opname-company').value=saved.company; fillOpnameWarehouses(saved.company); }
    $('opname-warehouse').value=saved.warehouse;
    opnameWarehouse=saved.warehouse; opnameCompany=saved.company || $('opname-company').value;
    opnameItemGroup=''; opnameBlind=true;
    opnameEntries=Array.isArray(saved.entries)?saved.entries:[];
    opnameEntrySeq=Number(saved.entrySeq) || opnameEntries.length;
    rebuildOpnameQrSet();
    opnameActive=true;
    try {
     const snap=await call('get_warehouse_snapshot',{warehouse:opnameWarehouse,company:opnameCompany},false,opnameApi);
     opnameSnapshot=snap.items || [];
    } catch { opnameSnapshot=[]; }
   }
  }
  renderOpname();
 } catch(e) { message(e.message || String(e),'error'); }
 finally { opnameBusy=false; }
}
async function startOpnameSession() {
 const wh=$('opname-warehouse').value, comp=$('opname-company').value;
 if(!wh) { message('Pilih gudang yang akan di-opname terlebih dahulu.','error'); return; }
 opnameBusy=true;
 $('opname-start').disabled=true; $('opname-start').textContent='Memuat stok…';
 try {
  const snap=await call('get_warehouse_snapshot',{warehouse:wh,company:comp},false,opnameApi);
  opnameWarehouse=snap.warehouse; opnameCompany=snap.company; opnameItemGroup=''; opnameBlind=true;
  opnameSnapshot=snap.items || []; opnameEntries=[]; opnameEntrySeq=0; opnameQrValues.clear();
  clearOpnameWeighForm();
  opnameActive=true;
  persistOpnameSession();
  renderOpname();
  message('Sesi Stock Opname dimulai untuk '+opnameWarehouse+'.','success');
 } catch(e) { message(e.message || String(e),'error'); }
 finally { opnameBusy=false; $('opname-start').disabled=false; $('opname-start').textContent='Mulai Opname'; }
}
function resetOpnameSession() {
 if(opnameEntries.length && !window.confirm('Batalkan hasil hitung saat ini dan ganti gudang?')) return;
 opnameActive=false; opnameWarehouse=''; opnameItemGroup=''; opnameSnapshot=[]; opnameEntries=[]; opnameEntrySeq=0; opnameQrValues.clear();
 clearOpnameWeighForm();
 persistOpnameSession();
 renderOpname();
 clearStatus();
}
function updateOpnameWeighPreview() {
 const preview=$('opname-weigh-preview');
 if(!preview || !opnameWeighItem) return;
 const rawQty=Number($('opname-weigh-qty').value);
 const uomSel=$('opname-weigh-uom');
 const chosenUom=uomSel.value || opnameWeighItem.stock_uom;
 const uomObj=(opnameWeighItem.uoms || []).find(u=>u.uom===chosenUom) || {uom:opnameWeighItem.stock_uom,conversion_factor:1};
 if(!Number.isFinite(rawQty) || rawQty<=0) {
  preview.textContent='Masukkan berat/jumlah dalam '+chosenUom+(uomObj.conversion_factor!==1?` (1 ${chosenUom} = ${fmtOpnameQty(uomObj.conversion_factor)} ${opnameWeighItem.stock_uom})`:'');
  return;
 }
 const stockQty=Number((rawQty * Number(uomObj.conversion_factor || 1)).toFixed(6));
 preview.textContent=`Tercatat: ${fmtOpnameQty(stockQty)} ${opnameWeighItem.stock_uom}`+(chosenUom!==opnameWeighItem.stock_uom?` (${fmtOpnameQty(rawQty)} ${chosenUom})`:'');
}
function selectOpnameWeighItem(item, preferredBatch='') {
 opnameWeighItem=item;
 $('opname-item-results').replaceChildren();
 $('opname-item-search').value='';
 $('opname-weigh-name').textContent=item.item_name || item.item_code;
 $('opname-weigh-sku').textContent=item.item_code+' · Stock UOM: '+(item.stock_uom || '');
 const uomSel=$('opname-weigh-uom');
 uomSel.replaceChildren();
 const uoms=item.uoms?.length?item.uoms:[{uom:item.stock_uom || '',conversion_factor:1}];
 for(const u of uoms) uomSel.add(new Option(u.uom,u.uom));
 uomSel.value=item.stock_uom || uoms[0].uom;
 const bWrap=$('opname-weigh-batch-wrap'), bSel=$('opname-weigh-batch');
 if(item.has_batch_no) {
  bWrap.classList.remove('hidden');
  bSel.replaceChildren(new Option('Pilih batch',''));
  const batches=item.batches || [];
  for(const b of batches) {
   const lbl=b.batch_no+(b.expiry_date?' · EXP '+b.expiry_date:'')+(!opnameBlind && b.qty?` (sistem: ${fmtOpnameQty(b.qty)})`:'');
   bSel.add(new Option(lbl,b.batch_no));
  }
  const want=preferredBatch || item.batch_no || (batches.filter(b=>Number(b.qty)>0).length===1?batches.find(b=>Number(b.qty)>0).batch_no:'');
  if(want && !batches.some(b=>b.batch_no===want)) bSel.add(new Option(want,want));
  if(want) bSel.value=want;
 } else {
  bWrap.classList.add('hidden');
  bSel.replaceChildren(new Option('',''));
 }
 $('opname-weigh-qty').value='';
 $('opname-weigh-form').classList.remove('hidden');
 updateOpnameWeighPreview();
 $('opname-weigh-qty').focus();
}
function clearOpnameWeighForm() {
 opnameWeighItem=null;
 $('opname-weigh-form')?.classList?.add('hidden');
 $('opname-item-results')?.replaceChildren?.();
 if($('opname-weigh-qty')) $('opname-weigh-qty').value='';
 if($('opname-weigh-preview')) $('opname-weigh-preview').textContent='';
}
function addOpnameWeighEntry() {
 if(!opnameActive || !opnameWeighItem) return;
 const rawQty=Number($('opname-weigh-qty').value);
 if(!Number.isFinite(rawQty) || rawQty<=0) { message('Masukkan angka berat / qty yang valid (> 0).','error'); return; }
 const batchNo=opnameWeighItem.has_batch_no?($('opname-weigh-batch').value || '').trim():'';
 if(opnameWeighItem.has_batch_no && !batchNo) { message('Item ini menggunakan Batch, pilih Batch terlebih dahulu.','error'); return; }
 const chosenUom=$('opname-weigh-uom').value || opnameWeighItem.stock_uom;
 const uomObj=(opnameWeighItem.uoms || []).find(u=>u.uom===chosenUom) || {uom:opnameWeighItem.stock_uom,conversion_factor:1};
 const stockQty=Number((rawQty * Number(uomObj.conversion_factor || 1)).toFixed(6));
 opnameEntries.push({
  id:++opnameEntrySeq, entry_type:'weigh', item_code:opnameWeighItem.item_code, item_name:opnameWeighItem.item_name || opnameWeighItem.item_code,
  stock_uom:opnameWeighItem.stock_uom, has_batch_no:!!opnameWeighItem.has_batch_no, batch_no:batchNo,
  stock_qty:stockQty, display_qty:rawQty, display_uom:chosenUom, qr_value:'', label_type:'',
  uoms:opnameWeighItem.uoms || [], batches:opnameWeighItem.batches || [],
 });
 $('opname-weigh-qty').value='';
 updateOpnameWeighPreview();
 persistOpnameSession();
 renderOpname();
 message(`+${fmtOpnameQty(stockQty)} ${opnameWeighItem.stock_uom} · ${opnameWeighItem.item_name || opnameWeighItem.item_code}`+(batchNo?` [${batchNo}]`:''),'success');
}
async function resolveOpnameScan(rawCode) {
 if(!opnameActive || !opnameWarehouse) throw new Error('Pilih gudang dan klik Mulai Opname terlebih dahulu.');
 const code=String(rawCode || '').trim();
 if(!code) throw new Error('Kode scan kosong.');
 if(opnameQrValues.has(code)) throw new Error('Label serial '+code+' sudah di-scan pada opname ini.');
 const data=await call('resolve_opname_scan',{code,warehouse:opnameWarehouse,company:opnameCompany},false,opnameApi);
 if(data.qr_value && opnameQrValues.has(data.qr_value)) throw new Error('Label serial '+data.qr_value+' sudah di-scan pada opname ini.');
 if(data.has_batch_no && !data.batch_no) {
  selectOpnameWeighItem(data);
  return (data.item_name || data.item_code)+': pilih Batch dan masukkan qty/berat di formulir timbang.';
 }
 const entry={
  id:++opnameEntrySeq, entry_type:'scan', item_code:data.item_code, item_name:data.item_name || data.item_code,
  stock_uom:data.stock_uom, has_batch_no:!!data.has_batch_no, batch_no:data.batch_no || '',
  stock_qty:Number(data.stock_qty || 1), display_qty:1, display_uom:data.uom || data.stock_uom,
  qr_value:data.qr_value || '', label_type:data.label_type || '',
  uoms:data.uoms || [], batches:data.batches || [],
 };
 opnameEntries.push(entry);
 rebuildOpnameQrSet();
 persistOpnameSession();
 renderOpname();
 const tag=data.label_type==='Mother'?'Parent · ':'';
 return `${tag}${entry.item_name} · +${fmtOpnameQty(entry.stock_qty)} ${entry.stock_uom}`+(entry.batch_no?` [${entry.batch_no}]`:'');
}
async function searchOpnameItems() {
 const q=String($('opname-item-search').value || '').trim();
 const box=$('opname-item-results');
 if(!q) { box.replaceChildren(); return; }
 const seq=++opnameSearchSeq;
 try {
  const rows=await call('search_opname_items',{query:q,warehouse:opnameWarehouse,item_group:opnameItemGroup},false,opnameApi);
  if(seq!==opnameSearchSeq) return;
  box.replaceChildren();
  if(!rows.length) {
   const p=document.createElement('p'); p.className='count'; p.style.margin='6px 0'; p.textContent='Item tidak ditemukan.'; box.append(p); return;
  }
  for(const it of rows) {
   const btn=document.createElement('button'); btn.type='button'; btn.className='opname-search-hit';
   const left=document.createElement('span');
   const st=document.createElement('strong'); st.textContent=it.item_name || it.item_code;
   const sm=document.createElement('small'); sm.textContent=it.item_code+(it.item_group?' · '+it.item_group:'');
   left.append(st,sm);
   const right=document.createElement('span'); right.className='count'; right.textContent=it.stock_uom || '';
   btn.append(left,right);
   btn.addEventListener('click',()=>selectOpnameWeighItem(it));
   box.append(btn);
  }
 } catch(e) { if(seq===opnameSearchSeq) message(e.message || String(e),'error'); }
}
function renderOpname() {
 $('opname-company').disabled=opnameActive;
 $('opname-warehouse').disabled=opnameActive;
 $('opname-start').classList.toggle('hidden', opnameActive);
 $('opname-reset').classList.toggle('hidden', !opnameActive);
 $('opname-work-card').classList.toggle('hidden', !opnameActive);
 $('opname-list-card').classList.toggle('hidden', !opnameActive);
 $('opname-submit-section')?.classList?.toggle('hidden', !opnameActive);
 const info=$('opname-session-info');
 info.classList.toggle('hidden', !opnameActive);
 if(opnameActive) {
  info.textContent=`Aktif: ${opnameWarehouse}`;
 }
 if(!opnameActive) return;
 const groups=opnameAggregate();
 const totalScans=opnameEntries.filter(e=>e.entry_type!=='weigh').length;
 const totalWeighs=opnameEntries.filter(e=>e.entry_type==='weigh').length;
 $('opname-stats').textContent=`${groups.size} item/batch · ${totalScans} scan utuh · ${totalWeighs} timbang`;
 $('opname-undo').classList.toggle('hidden', !opnameEntries.length);
 $('opname-review-btn').disabled=!opnameEntries.length;
 const snapMap=new Map(opnameSnapshot.map(r=>[opnameGroupKey(r.item_code,r.batch_no),Number(r.system_qty) || 0]));
 const list=$('opname-items'); list.replaceChildren();
 if(!groups.size) {
  const empty=document.createElement('p'); empty.className='count'; empty.textContent='Belum ada item dicatat. Scan label utuh atau cari item untuk ditimbang.'; list.append(empty); return;
 }
 for(const g of groups.values()) {
  const card=document.createElement('div'); card.className='opname-item-card';
  const head=document.createElement('div'); head.className='opname-item-head';
  const title=document.createElement('strong'); title.textContent=g.item_name;
  const qty=document.createElement('span'); qty.className='opname-item-qty'; qty.textContent=fmtOpnameQty(g.total_qty)+' '+g.stock_uom;
  head.append(title,qty);
  const metaParts=[g.item_code];
  if(g.batch_no) metaParts.push('Batch: '+g.batch_no);
  const bd=[];
  if(g.scan_count) bd.push(g.scan_count+' scan');
  if(g.weigh_count) bd.push(g.weigh_count+' timbang');
  if(bd.length) metaParts.push(bd.join(' + '));
  if(!opnameBlind) {
   const sys=snapMap.get(g.key) || 0;
   const diff=Number((g.total_qty - sys).toFixed(6));
   metaParts.push(`Sistem: ${fmtOpnameQty(sys)} · Selisih: ${diff>0?'+':''}${fmtOpnameQty(diff)}`);
  }
  const meta=document.createElement('div'); meta.className='opname-item-meta'; meta.textContent=metaParts.join(' · ');
  const actions=document.createElement('div'); actions.className='opname-item-actions';
  const addW=document.createElement('button'); addW.type='button'; addW.className='secondary'; addW.textContent='+ Timbang';
  addW.addEventListener('click',()=>selectOpnameWeighItem(g,g.batch_no));
  actions.append(addW);
  card.append(head,meta,actions);
  const details=document.createElement('details'); details.style.marginTop='6px';
  const sum=document.createElement('summary'); sum.style.cssText='cursor:pointer;font-size:12px;color:var(--muted)'; sum.textContent=`Rincian (${g.entries.length})`;
  const entriesWrap=document.createElement('div'); entriesWrap.className='opname-entries';
  for(const e of g.entries) {
   const erow=document.createElement('div'); erow.className='opname-entry-row';
   const lbl=document.createElement('span');
   const prefix=e.entry_type==='weigh'?'Timbang':(e.label_type==='Mother'?'Parent':'Scan');
   lbl.textContent=`${prefix}: ${fmtOpnameQty(e.stock_qty)} ${e.stock_uom}`+(e.display_uom && e.display_uom!==e.stock_uom?` (${fmtOpnameQty(e.display_qty)} ${e.display_uom})`:'')+(e.qr_value?` · ${e.qr_value}`:'');
   const btns=document.createElement('div'); btns.className='opname-entry-btns';
   const editBtn=document.createElement('button'); editBtn.type='button'; editBtn.className='secondary'; editBtn.textContent='Ubah berat';
   editBtn.addEventListener('click',()=>{
    const raw=window.prompt(`Masukkan berat/qty aktual (${e.stock_uom}) untuk ${e.item_name}:`, fmtOpnameQty(e.stock_qty));
    if(raw===null) return;
    const val=Number(String(raw).replace(',','.'));
    if(!Number.isFinite(val) || val<0) { message('Angka tidak valid.','error'); return; }
    e.stock_qty=Number(val.toFixed(6));
    e.display_qty=e.stock_qty;
    e.display_uom=e.stock_uom;
    e.entry_type='weigh';
    persistOpnameSession(); renderOpname();
   });
   const delBtn=document.createElement('button'); delBtn.type='button'; delBtn.className='secondary icon-button btn-icon-remove';
   delBtn.setAttribute('aria-label','Hapus catatan');
   delBtn.addEventListener('click',()=>{
    opnameEntries=opnameEntries.filter(x=>x.id!==e.id);
    rebuildOpnameQrSet(); persistOpnameSession(); renderOpname();
   });
   btns.append(editBtn,delBtn);
   erow.append(lbl,btns);
   entriesWrap.append(erow);
  }
  details.append(sum,entriesWrap);
  card.append(details);
  list.append(card);
 }
}
async function openOpnameReview() {
 if(!opnameActive || opnameBusy) return;
 opnameBusy=true;
 $('opname-review-btn').disabled=true; $('opname-review-btn').textContent='Menghitung selisih…';
 try {
  const snap=await call('get_warehouse_snapshot',{warehouse:opnameWarehouse,company:opnameCompany,item_group:opnameItemGroup},false,opnameApi);
  opnameSnapshot=snap.items || [];
  const groups=opnameAggregate();
  const snapMap=new Map(opnameSnapshot.map(r=>[opnameGroupKey(r.item_code,r.batch_no),r]));
  const list=$('opname-review-list'); list.replaceChildren();
  let diffCount=0;
  for(const g of groups.values()) {
   const s=snapMap.get(g.key);
   const sysQty=s?Number(s.system_qty) || 0:0;
   const diff=Number((g.total_qty - sysQty).toFixed(6));
   if(Math.abs(diff)>1e-6) diffCount++;
   const row=document.createElement('div'); row.className='opname-diff-row';
   const top=document.createElement('div'); top.className='opname-diff-top';
   const nm=document.createElement('span'); nm.textContent=g.item_name+(g.batch_no?` [${g.batch_no}]`:'');
   const df=document.createElement('span'); df.className=diff>1e-6?'diff-pos':diff<-1e-6?'diff-neg':'diff-zero';
   df.textContent=(diff>0?'+':'')+fmtOpnameQty(diff)+' '+g.stock_uom;
   top.append(nm,df);
   const nums=document.createElement('div'); nums.className='opname-diff-nums';
   nums.textContent=`${g.item_code} · Sistem: ${fmtOpnameQty(sysQty)} ${g.stock_uom} · Fisik: ${fmtOpnameQty(g.total_qty)} ${g.stock_uom}`;
   row.append(top,nums);
   list.append(row);
  }
  $('opname-review-summary').textContent=`${opnameWarehouse} · ${groups.size} item dihitung · ${diffCount} berselisih`;
  $('confirm-opname-submit').disabled=!opnameSetup?.can_create || !groups.size;
  $('confirm-opname-submit').textContent='Simpan Draft';
  opnameReviewOpen=true;
  $('opname-review-modal').classList.remove('hidden');
  $('close-opname-review').focus();
 } catch(e) { message(e.message || String(e),'error'); }
 finally { opnameBusy=false; $('opname-review-btn').disabled=!opnameEntries.length; $('opname-review-btn').textContent='Review & Simpan'; }
}
function closeOpnameReview() {
 if(opnameBusy) return;
 opnameReviewOpen=false;
 $('opname-review-modal').classList.add('hidden');
}
async function submitOpnameDraft() {
 if(opnameBusy || !opnameActive) return;
 if(!opnameEntries.length) { message('Belum ada item yang dihitung.','error'); return; }
 opnameBusy=true;
 $('confirm-opname-submit').disabled=true; $('confirm-opname-submit').textContent='Menyimpan Draft…';
 try {
  const payloadEntries=opnameEntries.map(e=>({
   item_code:e.item_code, batch_no:e.batch_no || '', stock_qty:e.stock_qty,
   entry_type:e.entry_type, display_qty:e.display_qty, display_uom:e.display_uom,
   qr_value:e.qr_value || '', label_type:e.label_type || '',
  }));
  const noteVal=$('opname-remarks').value || '';
  opnameRequestKey = opnameRequestKey || makeRequestKey();
  const res=await call('create_stock_reconciliation',{
   warehouse:opnameWarehouse, company:opnameCompany, entries:payloadEntries,
   include_uncounted_zero:0, item_group:'',
   note:noteVal, remarks:noteVal, request_key:opnameRequestKey,
  },true,opnameApi);
  opnameRequestKey=null;
  opnameReviewOpen=false;
  $('opname-review-modal').classList.add('hidden');
  opnameEntries=[]; opnameEntrySeq=0; opnameQrValues.clear(); opnameActive=false;
  $('opname-remarks').value='';
  clearOpnameWeighForm();
  persistOpnameSession();
  const detailText = res.item_count !== undefined ? ` (${res.item_count} baris, ${res.diff_count} selisih)` : '';
  message(`Draft Stock Reconciliation ${res.name} berhasil disimpan${detailText}.`,'success');
  await loadOpnameSetup(opnameCompany);
 } catch(e) { message(e.message || String(e),'error'); }
 finally { opnameBusy=false; $('confirm-opname-submit').disabled=false; $('confirm-opname-submit').textContent='Simpan Draft'; }
}
$('opname-back').addEventListener('click',()=>navigate('home'));
$('opname-company').addEventListener('change',()=>fillOpnameWarehouses($('opname-company').value));
$('opname-start').addEventListener('click',startOpnameSession);
$('opname-reset').addEventListener('click',resetOpnameSession);
$('opname-camera-button').addEventListener('click',startCamera);
async function submitOpnameManualScan() {
 const inp=$('opname-scan-input'), code=String(inp.value || '').trim();
 if(!code) return;
 inp.value='';
 try { const txt=await resolveOpnameScan(code); message(txt,'success'); scanFeedback(false); }
 catch(e) { message(e.message || String(e),'error'); scanFeedback(true); }
 inp.focus();
}
$('opname-scan-btn').addEventListener('click',submitOpnameManualScan);
$('opname-scan-input').addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();submitOpnameManualScan();}});
$('opname-item-search').addEventListener('input',()=>{clearTimeout(opnameSearchTimer);opnameSearchTimer=setTimeout(searchOpnameItems,250);});
$('opname-weigh-clear').addEventListener('click',clearOpnameWeighForm);
$('opname-weigh-qty').addEventListener('input',updateOpnameWeighPreview);
$('opname-weigh-qty').addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();addOpnameWeighEntry();}});
$('opname-weigh-uom').addEventListener('change',updateOpnameWeighPreview);
$('opname-weigh-add').addEventListener('click',addOpnameWeighEntry);
$('opname-undo').addEventListener('click',()=>{
 if(!opnameEntries.length) return;
 const last=opnameEntries.pop();
 rebuildOpnameQrSet(); persistOpnameSession(); renderOpname();
 message('Dibatalkan: '+(last.item_name || last.item_code)+' ('+fmtOpnameQty(last.stock_qty)+' '+last.stock_uom+')');
});
$('opname-review-btn').addEventListener('click',openOpnameReview);
$('close-opname-review').addEventListener('click',closeOpnameReview);
$('cancel-opname-review').addEventListener('click',closeOpnameReview);
$('opname-review-modal').addEventListener('click',e=>{if(e.target===$('opname-review-modal'))closeOpnameReview();});
$('confirm-opname-submit').addEventListener('click',submitOpnameDraft);
function orderPackStorageKey(dnName) { return 'wms-orderpack-v1:'+(sessionUser || 'user')+':'+dnName; }
function rebuildOrderPackQrSet() {
 orderPackQrValues.clear();
 for(const box of orderPackBoxes) {
  for(const s of (box.scans || [])) {
   if(s.qr_value) orderPackQrValues.add(s.qr_value);
  }
 }
}
function syncOrderPackServer() {
 if(!orderPackDoc) return;
 const doc=orderPackDoc;
 const seq=++orderPackSyncSeq;
 const payload={
  modified: doc.modified,
  boxes: orderPackBoxes.map(b=>({id:b.id, caseNo:b.caseNo, category:b.category, scans:b.scans})),
 };
 if(doc.mode==='wpl') payload.packing_list=doc.name;
 else payload.delivery_note=doc.name;
 const p=call('save_progress',payload,true,orderPackApi).catch(e=>{
  if(seq===orderPackSyncSeq && orderPackDoc && orderPackDoc.name===doc.name && /telah berubah|terlalu banyak/i.test(String(e?.message || ''))) {
   message(e.message,'error');
  }
 }).finally(()=>{
  if(orderPackSyncPromise===p) orderPackSyncPromise=null;
 });
 orderPackSyncPromise=p;
}
function persistOrderPack(syncServer=false) {
 if(!orderPackDoc) return;
 try {
  localStorage.setItem(orderPackStorageKey(orderPackDoc.name), JSON.stringify({
   modified: orderPackDoc.modified,
   boxes: orderPackBoxes,
   activeBoxId: orderPackActiveBoxId,
   nextBoxId: orderPackNextBoxId,
  }));
 } catch {}
 if(syncServer) syncOrderPackServer();
}
function clearOrderPackStorage(dnName) {
 try { localStorage.removeItem(orderPackStorageKey(dnName)); } catch {}
}
function activeOrderPackBox() {
 return orderPackBoxes.find(b=>b.id===orderPackActiveBoxId) || orderPackBoxes[0] || null;
}
function orderPackRowPacked(row) {
 let total=0;
 for(const box of orderPackBoxes) {
  for(const s of (box.scans || [])) {
   if(s.dn_detail===row.dn_detail) total+=Number(s.qty) || 0;
  }
 }
 return Number(total.toFixed(6));
}
function orderPackComplete() {
 return !!orderPackDoc && orderPackDoc.items.length>0 && orderPackDoc.items.every(r=>Math.abs(orderPackRowPacked(r)-r.remaining_qty)<=1e-6);
}
function renumberOrderPackBoxes() {
 const start=Number(orderPackDoc?.next_case_no) || 1;
 orderPackBoxes.forEach((box, idx)=>{ box.caseNo=start+idx; });
}
function addOrderPackBox(category='Dry', announce=true) {
 if(!orderPackDoc || orderPackBusy) return null;
 const cat=category==='Frozen'?'Frozen':'Dry';
 const id=orderPackNextBoxId++;
 const box={id, caseNo:(Number(orderPackDoc.next_case_no) || 1)+orderPackBoxes.length, category:cat, scans:[]};
 orderPackBoxes.push(box);
 orderPackActiveBoxId=id;
 renumberOrderPackBoxes();
 orderPackRequestKey=null;
 persistOrderPack(true);
 renderOrderPack();
 if(announce) message(`Box #${box.caseNo} (${cat}) aktif. Silakan scan barang.`,'success');
 return box;
}
function removeActiveEmptyBox() {
 const box=activeOrderPackBox();
 if(!box || box.scans.length || orderPackBoxes.length<=1 || orderPackBusy) return;
 orderPackBoxes=orderPackBoxes.filter(b=>b.id!==box.id);
 orderPackActiveBoxId=orderPackBoxes[orderPackBoxes.length-1].id;
 renumberOrderPackBoxes();
 orderPackRequestKey=null;
 persistOrderPack(true);
 renderOrderPack();
 message('Box kosong dihapus.');
}
function undoOrderPackLastScan() {
 const box=activeOrderPackBox();
 if(!box || !box.scans.length || orderPackBusy) return;
 const last=box.scans.pop();
 rebuildOrderPackQrSet();
 orderPackRequestKey=null;
 persistOrderPack(true);
 renderOrderPack();
 message(`Dibatalkan dari Box #${box.caseNo}: ${last.item_name || last.item_code} (${Number(last.qty.toFixed(3))} ${last.uom})`);
}
function renderOrderPack() {
 const hasDoc=!!orderPackDoc;
 $('orderpack-picker-wrap')?.classList?.toggle('hidden',hasDoc);
 $('orderpack-active-wrap')?.classList?.toggle('hidden',!hasDoc);
 for(const id of ['orderpack-box-section','orderpack-scan-section','orderpack-guide-section','orderpack-submit-section']) {
  $(id)?.classList?.toggle('hidden',!hasDoc);
 }
 if(!hasDoc) return;

 const isWpl=orderPackDoc.mode==='wpl';
 const hasDry=orderPackDoc.items.some(r=>r.category==='Dry');
 const hasFrozen=orderPackDoc.items.some(r=>r.category==='Frozen');
 if($('orderpack-add-dry')) {
  const dryBtn=$('orderpack-add-dry');
  dryBtn.classList.toggle('hidden',!hasDry && hasFrozen);
  const drySpan=dryBtn.querySelector?.('span');
  if(drySpan) drySpan.textContent=isWpl?'Tambah Koli':'Box Dry';
  else dryBtn.textContent=isWpl?'+ Tambah Koli':'+ Box Dry';
 }
 $('orderpack-add-frozen')?.classList?.toggle('hidden',isWpl || (!hasFrozen && hasDry));

 const summaryParts=[
  orderPackDoc.customer_name || orderPackDoc.customer,
  orderPackDoc.name,
  orderPackDoc.fulfillment_run?'Run: '+orderPackDoc.fulfillment_run:'',
  orderPackDoc.pick_list?'PL: '+orderPackDoc.pick_list:'',
  orderPackDoc.sales_orders?.length?'SO: '+orderPackDoc.sales_orders.join(', '):'',
 ].filter(Boolean);
 $('orderpack-summary').textContent=summaryParts.join(' · ');

 const tabs=$('orderpack-box-tabs'); tabs.replaceChildren();
 const active=activeOrderPackBox();
 if(active) orderPackActiveBoxId=active.id;
 for(const box of orderPackBoxes) {
  const pill=document.createElement('button');
  pill.type='button';
  pill.className='orderpack-box-pill '+(box.category==='Frozen'?'frozen':'dry')+(active && box.id===active.id?' active':'');
  pill.setAttribute('role','tab');
  pill.setAttribute('aria-selected',String(Boolean(active && box.id===active.id)));
  const totalCount=box.scans.length;
  pill.textContent=`Box #${box.caseNo} ${box.category}${totalCount?' ('+totalCount+')':''}`;
  pill.addEventListener('click',()=>{
   if(orderPackBusy) return;
   orderPackActiveBoxId=box.id;
   persistOrderPack();
   renderOrderPack();
  });
  tabs.append(pill);
 }
 const nonEmptyCount=orderPackBoxes.filter(b=>b.scans.length>0).length;
 $('orderpack-box-count').textContent=`${orderPackBoxes.length} box (${nonEmptyCount} terisi)`;

 const banner=$('orderpack-active-box-banner');
 if(active) {
  banner.className='orderpack-active-box '+(active.category==='Frozen'?'frozen':'dry');
  banner.textContent=`Box Aktif: Box #${active.caseNo} · ${active.category.toUpperCase()} · ${active.scans.length} scan`;
 } else {
  banner.className='orderpack-active-box';
  banner.textContent='Belum ada box aktif.';
 }

 const activeItemsEl=$('orderpack-active-items'); activeItemsEl.replaceChildren();
 if(active && active.scans.length) {
  const grouped=new Map();
  for(const s of active.scans) {
   const prev=grouped.get(s.dn_detail) || {...s, qty:0, count:0};
   prev.qty=Number((prev.qty + (Number(s.qty) || 0)).toFixed(6));
   prev.count+=1;
   grouped.set(s.dn_detail, prev);
  }
  for(const g of grouped.values()) {
   const rowDiv=document.createElement('div'); rowDiv.className='orderpack-box-item';
   const left=document.createElement('div');
   const st=document.createElement('strong'); st.textContent=g.item_name || g.item_code;
   const sm=document.createElement('small'); sm.textContent=[g.item_code, g.batch_no?'Batch: '+g.batch_no:''].filter(Boolean).join(' · ');
   left.append(st,sm);
   const right=document.createElement('span'); right.textContent=`${Number(g.qty.toFixed(3))} ${g.uom}`;
   rowDiv.append(left,right);
   activeItemsEl.append(rowDiv);
  }
 } else {
  const empty=document.createElement('p'); empty.className='count'; empty.style.margin='8px 0 0';
  empty.textContent='Box ini masih kosong. Scan barang untuk memasukkan ke box.';
  activeItemsEl.append(empty);
 }
 $('orderpack-undo')?.classList?.toggle('hidden',!(active && active.scans.length));
 $('orderpack-remove-box')?.classList?.toggle('hidden',!(active && !active.scans.length && orderPackBoxes.length>1));

 const guideEl=$('orderpack-guide-list'); guideEl.replaceChildren();
 let doneRows=0;
 const opPending=[], opDone=[];
 for(const row of orderPackDoc.items) {
  const packed=orderPackRowPacked(row);
  const done=Math.abs(packed-row.remaining_qty)<=1e-6;
  if(done) { doneRows++; opDone.push(row); } else opPending.push(row);
 }
 for(const row of [...opPending,...opDone]) {
  const packed=orderPackRowPacked(row);
  const done=Math.abs(packed-row.remaining_qty)<=1e-6;
  const div=document.createElement('div'); div.className='pick-row'+(done?' done':'');
  const head=document.createElement('div'); head.className='bar';
  const nm=document.createElement('strong'); nm.textContent=(done?'✓ ':'')+(row.item_name || row.item_code);
  const right=document.createElement('div'); right.className='pick-badge-row';
  const catBadge=document.createElement('span'); catBadge.className='pick-group-badge '+(row.category==='Frozen'?'frozen':'dry'); catBadge.textContent=row.category;
  const qtySpan=document.createElement('span'); qtySpan.textContent=`${Number(packed.toFixed(3))} / ${Number(row.remaining_qty.toFixed(3))} ${row.uom}`;
  right.append(catBadge,qtySpan);
  head.append(nm,right);
  const meta=document.createElement('small');
  meta.textContent=[row.item_code, row.batch_no?'Batch: '+row.batch_no:''].filter(Boolean).join(' · ');
  div.append(head,meta);
  guideEl.append(div);
 }
 $('orderpack-guide-count').textContent=`${doneRows} / ${orderPackDoc.items.length} lengkap`;

 const submitBtn=$('orderpack-submit');
 const ready=orderPackComplete() && nonEmptyCount>0 && !!orderPackDoc.can_submit;
 submitBtn.disabled=orderPackBusy || !ready;
 submitBtn.textContent=orderPackBusy
  ? (isWpl?'Menyimpan Packing List…':'Membuat Packing Slip…')
  : (!orderPackDoc.can_submit
   ? (isWpl?'Tidak ada izin submit Packing List':'Tidak ada izin submit Packing Slip')
   : (isWpl?`Submit Packing List (${nonEmptyCount} Koli)`:`Buat Packing Slip (${nonEmptyCount} Box)`));
 updateCameraPrompt();
}
async function loadOrderPackList() {
 const request=++orderPackListRequest;
 $('orderpack-list-status').textContent='Memuat order siap packing…';
 try {
  const docs=await call('list_orders',{query:$('orderpack-search')?.value || ''},false,orderPackApi);
  if(request!==orderPackListRequest) return;
  const list=$('orderpack-doc-list'); list.replaceChildren();
  for(const doc of docs) {
   const card=document.createElement('div'); card.className='pick-document-card';
   const bar=document.createElement('div'); bar.className='bar';
   const title=document.createElement('strong'); title.textContent=doc.name;
   const badges=document.createElement('div'); badges.className='pick-badge-row';
   if(doc.has_dry) { const b=document.createElement('span'); b.className='pick-group-badge dry'; b.textContent='Dry'; badges.append(b); }
   if(doc.has_frozen) { const b=document.createElement('span'); b.className='pick-group-badge frozen'; b.textContent='Frozen'; badges.append(b); }
   if(doc.active_packer) { const p=document.createElement('span'); p.className='picking-badge partial'; p.textContent='Dipacking: '+doc.active_packer; badges.append(p); }
   const cnt=document.createElement('span'); cnt.className='picking-badge'; cnt.textContent=doc.unpacked_rows+' item'; badges.append(cnt);
   bar.append(title,badges); card.append(bar);
   for(const text of [
    doc.customer_name || doc.customer,
    doc.fulfillment_run?'Run: '+doc.fulfillment_run+(doc.run_status?' · '+doc.run_status:''):'',
    doc.sales_orders?.length?'SO: '+doc.sales_orders.join(', '):'',
    doc.draft_scan_count?`${doc.draft_scan_count} scan tersimpan di server`:'',
    doc.posting_date?'Tanggal: '+doc.posting_date:'',
   ]) {
    if(!text) continue;
    const p=document.createElement('p'); p.textContent=text; card.append(p);
   }
   const btn=document.createElement('button'); btn.type='button'; btn.textContent=(doc.active_packer || doc.draft_scan_count)?'Lanjutkan Packing':'Mulai Packing';
   btn.addEventListener('click',()=>openOrderPack(doc.name));
   card.append(btn);
   list.append(card);
  }
  const isWplList=docs.some(d=>d.mode==='wpl');
  $('orderpack-list-status').textContent=docs.length
   ? docs.length+(isWplList?' Packing List siap dipacking.':' Delivery Note siap dipacking.')
   : 'Tidak ada order siap dipacking.';
 } catch(e) {
  if(request===orderPackListRequest) {
   $('orderpack-list-status').textContent=e.message || String(e);
   message(e.message || String(e),'error');
  }
 }
}
async function openOrderPack(dnName) {
 if(orderPackBusy) return;
 orderPackBusy=true;
 try {
  const doc=await call('get_order',{delivery_note:dnName},false,orderPackApi);
  orderPackDoc=doc;
  orderPackRequestKey=null;
  const serverDraft=doc.saved_draft && Array.isArray(doc.saved_draft.boxes) && doc.saved_draft.boxes.some(b=>Array.isArray(b?.scans) && b.scans.length) ? doc.saved_draft : null;
  let restored=null;
  let restoredFromServer=false;
  if(serverDraft) {
   restored={
    boxes: serverDraft.boxes.map((b, idx)=>({
     id: Number(b.id) || (idx+1),
     caseNo: Number(b.caseNo) || (idx+1),
     category: b.category==='Frozen'?'Frozen':'Dry',
     scans: Array.isArray(b.scans)?b.scans:[],
    })),
   };
   restored.activeBoxId=restored.boxes[restored.boxes.length-1].id;
   restoredFromServer=true;
  } else {
   try {
    const saved=JSON.parse(localStorage.getItem(orderPackStorageKey(doc.name)) || 'null');
    if(saved && saved.modified===doc.modified && Array.isArray(saved.boxes) && saved.boxes.length) restored=saved;
   } catch {}
  }
  if(restored) {
   orderPackBoxes=restored.boxes;
   orderPackActiveBoxId=restored.activeBoxId || orderPackBoxes[0].id;
   orderPackNextBoxId=restored.nextBoxId || (Math.max(...orderPackBoxes.map(b=>b.id),0)+1);
   renumberOrderPackBoxes();
  } else {
   const defaultCat=doc.items.every(r=>r.category==='Frozen')?'Frozen':'Dry';
   orderPackBoxes=[{id:1, caseNo:Number(doc.next_case_no) || 1, category:defaultCat, scans:[]}];
   orderPackActiveBoxId=1;
   orderPackNextBoxId=2;
  }
  rebuildOrderPackQrSet();
  persistOrderPack(false);
  renderOrderPack();
  if(restoredFromServer) {
   const totalScans=orderPackBoxes.reduce((sum,b)=>sum+b.scans.length,0);
   if(serverDraft.updated_by && serverDraft.updated_by!==sessionUser) {
    message(`Melanjutkan progres packing dari ${serverDraft.updated_by_name || serverDraft.updated_by} (${totalScans} scan).`);
   } else {
    message(`${doc.name} dimuat (${totalScans} scan tersimpan dipulihkan).`,'success');
   }
  } else {
   message(`${doc.name} dimuat (${doc.items.length} baris belum masuk box).`,'success');
  }
 } catch(e) {
  message(e.message || String(e),'error');
 } finally {
  orderPackBusy=false;
  renderOrderPack();
 }
}
function clearOrderPack() {
 if(orderPackBusy || scanTask) return;
 const pendingSync=orderPackSyncPromise;
 orderPackDoc=null; orderPackBoxes=[]; orderPackActiveBoxId=0; orderPackNextBoxId=1; orderPackRequestKey=null;
 orderPackQrValues.clear();
 renderOrderPack();
 if(pendingSync) pendingSync.catch(()=>{}).finally(()=>{ if(!orderPackDoc) loadOrderPackList(); });
 else loadOrderPackList();
 clearStatus();
}
function resetOrderPackBoxes() {
 if(!orderPackDoc || orderPackBusy) return;
 if(orderPackBoxes.some(b=>b.scans.length) && !window.confirm('Reset semua isi box untuk order ini?')) return;
 const defaultCat=orderPackDoc.items.every(r=>r.category==='Frozen')?'Frozen':'Dry';
 orderPackBoxes=[{id:1, caseNo:Number(orderPackDoc.next_case_no) || 1, category:defaultCat, scans:[]}];
 orderPackActiveBoxId=1; orderPackNextBoxId=2; orderPackRequestKey=null;
 rebuildOrderPackQrSet();
 persistOrderPack(true);
 renderOrderPack();
 message('Isi box direset.');
}
async function resolveOrderPackScan(rawCode) {
 if(!orderPackDoc) throw new Error('Pilih order yang akan dipacking terlebih dahulu.');
 const box=activeOrderPackBox();
 if(!box) throw new Error('Buat box terlebih dahulu sebelum scan.');
 const code=String(rawCode || '').trim();
 if(!code) throw new Error('Kode scan kosong.');
 if(orderPackQrValues.has(code)) throw new Error('QR ini sudah discan ke box pada order ini.');
 const item=await call('lookup_item',{code,company:orderPackDoc.company},false,orderPackApi);
 if(item.warehouse) throw new Error('Scan label produk, bukan QR gudang.');
 if(item.qr_value && orderPackQrValues.has(item.qr_value)) throw new Error('QR ini sudah discan ke box pada order ini.');

 const candidates=orderPackDoc.items.filter(r=>r.item_code===item.item_code && orderPackRowPacked(r)<r.remaining_qty-1e-6);
 if(!candidates.length) throw new Error('Barang tidak ada di order ini atau semua qty sudah masuk box.');

 const row=candidates.find(r=>item.batch_no && r.batch_no && r.batch_no===item.batch_no)
  || candidates.find(r=>r.category===box.category)
  || candidates[0];

 if(!orderPackDoc.allow_cross_group_packing && row.category!==box.category) {
  throw new Error(`Item ${row.category} tidak boleh masuk ke Box ${box.category}. Pilih atau buat Box ${row.category} terlebih dahulu.`);
 }
 if(row.batch_no && item.batch_no && row.batch_no!==item.batch_no) {
  throw new Error(`Batch ${item.batch_no} tidak cocok dengan Batch order (${row.batch_no}).`);
 }

 const remQty=Math.max(0, Number((row.remaining_qty - orderPackRowPacked(row)).toFixed(6)));
 const remStock=remQty * (Number(row.conversion_factor) || 1);
 const itemScanQty=Number(item.scan_qty)>0?Number(item.scan_qty):1;
 const itemStockQty=itemScanQty * (Number(item.conversion_factor) || 1);
 if(item.label_type==='Mother' && itemStockQty>remStock+1e-6) {
  throw new Error(`Isi Barcode Parent (${Number(itemStockQty.toFixed(3))} ${item.stock_uom || ''}) melebihi sisa order (${Number(remStock.toFixed(3))} ${row.stock_uom || ''}). Buka Barcode Parent terlebih dahulu.`);
 }
 const desiredStock=(item.label_type==='Mother' || item.explicit_uom)?itemStockQty:(Number(row.conversion_factor) || 1);
 const addQty=Number((Math.min(desiredStock, remStock) / (Number(row.conversion_factor) || 1)).toFixed(6));
 if(addQty<=0) throw new Error('Sisa qty item sudah terpenuhi.');

 if(orderPackDoc.mode==='wpl' && !orderPackDoc.packing_started_at) {
  try {
   const t=await call('start_packing_timer',{packing_list:orderPackDoc.name},true,orderPackApi);
   if(t?.packing_started_at) orderPackDoc.packing_started_at=t.packing_started_at;
  } catch {}
 }
 box.scans.push({
  dn_detail: row.dn_detail,
  pick_list_item: row.pick_list_item || row.dn_detail,
  item_code: row.item_code,
  item_name: row.item_name || item.item_name || row.item_code,
  batch_no: item.batch_no || row.batch_no || '',
  qty: addQty,
  uom: row.uom,
  qr_value: item.qr_value || '',
 });
 if(item.qr_value) orderPackQrValues.add(item.qr_value);
 orderPackRequestKey=null;
 persistOrderPack(true);
 renderOrderPack();
 return `Box #${box.caseNo} (${box.category}) · ${row.item_name || row.item_code} +${Number(addQty.toFixed(3))} ${row.uom}`;
}
async function submitOrderPackManual() {
 const input=$('orderpack-manual-input'), code=String(input.value || '').trim();
 if(!code) return;
 input.value='';
 try { const text=await resolveOrderPackScan(code); message(text,'success'); scanFeedback(false); }
 catch(e) { message(e.message || String(e),'error'); scanFeedback(true); }
 input.focus();
}
async function submitOrderPack() {
 if(!orderPackDoc || orderPackBusy || !orderPackComplete()) return;
 const nonEmpty=orderPackBoxes.filter(b=>b.scans.length>0);
 if(!nonEmpty.length) return;
 orderPackBusy=true;
 orderPackSyncSeq++;
 renderOrderPack();
 try {
  const isWpl=orderPackDoc.mode==='wpl';
  const payloadBoxes=nonEmpty.map(box=>{
   const byRow=new Map();
   for(const s of box.scans) {
    const prev=byRow.get(s.dn_detail) || {dn_detail:s.dn_detail, pick_list_item:s.pick_list_item || s.dn_detail, item_code:s.item_code, qty:0, qr_values:[]};
    prev.qty=Number((prev.qty + (Number(s.qty) || 0)).toFixed(6));
    if(s.qr_value) prev.qr_values.push(s.qr_value);
    byRow.set(s.dn_detail, prev);
   }
   return {case_no:box.caseNo, category:box.category, package_type:box.category==='Frozen'?'Styrofoam':'Kardus', items:[...byRow.values()]};
  });
  orderPackRequestKey=orderPackRequestKey || makeRequestKey();
  const submitArgs={
   modified: orderPackDoc.modified,
   boxes: payloadBoxes,
   request_key: orderPackRequestKey,
  };
  if(isWpl) submitArgs.packing_list=orderPackDoc.name;
  else submitArgs.delivery_note=orderPackDoc.name;
  const res=await call('submit_packing',submitArgs,true,orderPackApi);
  const doneName=orderPackDoc.name;
  orderPackRequestKey=null;
  clearOrderPackStorage(doneName);
  orderPackDoc=null; orderPackBoxes=[]; orderPackActiveBoxId=0; orderPackNextBoxId=1; orderPackQrValues.clear();
  renderOrderPack();
  loadOrderPackList();
  loadDashboardCounts();
  const runNote=res.run_status?` · Run ${res.run_status}`:'';
  if(res.mode==='wpl' || isWpl) {
   const durNote=res.packing_duration_label?` · ${res.packing_duration_label}`:'';
   message(`Packing List ${doneName} selesai (${res.total_packages || payloadBoxes.length} koli${durNote})${runNote}.`,'success');
  } else {
   const slipNames=(res.packing_slips || []).map(s=>s.name).join(', ');
   message(`Packing ${doneName} selesai (${res.total_packages || payloadBoxes.length} box: ${slipNames})${runNote}.`,'success');
  }
 } catch(e) {
  message(e.message || String(e),'error');
 } finally {
  orderPackBusy=false;
  renderOrderPack();
 }
}
$('orderpack-back')?.addEventListener('click',()=>navigate('home'));
$('orderpack-search')?.addEventListener('input',()=>{clearTimeout(orderPackSearchTimer);orderPackSearchTimer=setTimeout(loadOrderPackList,300);});
$('orderpack-clear')?.addEventListener('click',clearOrderPack);
$('orderpack-reset')?.addEventListener('click',resetOrderPackBoxes);
$('orderpack-add-dry')?.addEventListener('click',()=>addOrderPackBox('Dry'));
$('orderpack-add-frozen')?.addEventListener('click',()=>addOrderPackBox('Frozen'));
$('orderpack-undo')?.addEventListener('click',undoOrderPackLastScan);
$('orderpack-remove-box')?.addEventListener('click',removeActiveEmptyBox);
$('orderpack-camera-button')?.addEventListener('click',startCamera);
$('orderpack-manual-add')?.addEventListener('click',submitOrderPackManual);
$('orderpack-manual-input')?.addEventListener('keydown',event=>{if(event.key==='Enter'){event.preventDefault();submitOrderPackManual();}});
$('orderpack-submit')?.addEventListener('click',()=>openReview('orderpack'));
$('pickcheck-back').addEventListener('click',()=>navigate('home'));
$('pickcheck-clear').addEventListener('click',clearPickCheck);
$('pickcheck-reset').addEventListener('click',resetPickCheck);
$('pickcheck-finish').addEventListener('click',openPickCheckDoneModal);
$('pickcheck-done-confirm').addEventListener('click',finishPickCheckAndReturn);
$('pickcheck-done-cancel').addEventListener('click',closePickCheckDoneModal);
$('pickcheck-done-modal').addEventListener('click',event=>{if(event.target===$('pickcheck-done-modal')) closePickCheckDoneModal();});
document.addEventListener('keydown',event=>{if(event.key==='Escape' && pickCheckDoneOpen) closePickCheckDoneModal();});
$('pickcheck-search').addEventListener('input',()=>{clearTimeout(pickCheckSearchTimer);pickCheckSearchTimer=setTimeout(loadPickCheckDocs,300);});
$('pickcheck-camera-button').addEventListener('click',startCamera);
$('pickcheck-manual-add').addEventListener('click',submitPickCheckManual);
$('pickcheck-manual-input').addEventListener('keydown',event=>{if(event.key==='Enter'){event.preventDefault();submitPickCheckManual();}});
$('choose-stock').addEventListener('click',()=>openStockPreset('Material Transfer'));
$('choose-receive').addEventListener('click',()=>openStockPreset('Material Receipt'));
$('choose-issue').addEventListener('click',()=>openStockPreset('Material Issue'));
$('choose-repack').addEventListener('click',()=>openStockPreset('Repack'));
for(const [id,role] of [['repack-role-source','source'],['repack-role-target','target']]) {
 $(id).addEventListener('click',()=>{ repackRole=role; syncStockHeading(); renderWarehouse(); });
}
for(const [id,purposeVal] of [['pill-transfer','Material Transfer'],['pill-receipt','Material Receipt'],['pill-issue','Material Issue']]) {
 $(id).addEventListener('click',()=>{
  if(sourceGuide) return;
  if(rows.size && $('purpose').value!==purposeVal && !window.confirm('Ganti jenis aktivitas? Daftar barang hasil scan akan tetap ada dan perlu dicek ulang.')) return;
  if(setup?.purposes?.includes(purposeVal)) { $('purpose').value=purposeVal; updatePurpose(); }
 });
}
$('home-quick-scan').addEventListener('keydown',event=>{
 if(event.key==='Enter') {
  event.preventDefault();
  const code=String($('home-quick-scan').value || '').trim();
  if(!code) return;
  $('home-quick-scan').value='';
  setRoute('inquiry',true);
  runInquiry(code).catch(()=>{});
 }
});
$('home-quick-cam').addEventListener('click',()=>{
 const code=String($('home-quick-scan').value || '').trim();
 if(code) {
  $('home-quick-scan').value='';
  setRoute('inquiry',true);
  runInquiry(code).catch(()=>{});
  return;
 }
 setRoute('inquiry',true);
 startCamera();
});
$('inquiry-back').addEventListener('click',()=>navigate('home'));
$('inquiry-camera-button').addEventListener('click',()=>{
 const code=String($('inquiry-input').value || '').trim();
 if(code) { runInquiry(code).catch(()=>{}); return; }
 startCamera();
});
$('inquiry-submit').addEventListener('click',()=>runInquiry($('inquiry-input').value).catch(()=>{}));
$('inquiry-input').addEventListener('keydown',event=>{if(event.key==='Enter'){event.preventDefault();runInquiry($('inquiry-input').value).catch(()=>{});}});
$('stock-manual-add').addEventListener('click',()=>submitStockManual());
$('stock-manual-input').addEventListener('keydown',event=>{if(event.key==='Enter'){event.preventDefault();submitStockManual();}});
window.addEventListener('hashchange',()=>applyRoute(routeFromHash()));
$('back').addEventListener('click',()=>navigate('home'));
$('pick-back').addEventListener('click',()=>navigate('home'));
$('delivery-back').addEventListener('click',()=>navigate('home'));
$('packing-back').addEventListener('click',()=>navigate('home'));
$('packing-create').addEventListener('click',()=>{if(packingBusy||packingSubmitting)return;if(packingPending.length&&!window.confirm('Hapus daftar scan yang belum diselesaikan?'))return;packingBox=null;packingPending=[];packingRequestKey=null;localStorage.removeItem('scanner-packing-box');savePackingPending();renderPacking();$('packing-input').focus();});
$('packing-scan').addEventListener('click',async()=>{try{await submitPackingScan($('packing-input').value);}catch(e){message(e.message,'error');}});
$('packing-input').addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();$('packing-scan').click();}});
$('packing-seal').addEventListener('click',async()=>{
 if(packingBusy||packingSubmitting||packingPrintConfirming||packingBox||!packingPending.length)return;
 if(!await confirmPackingPrint())return;
 packingBusy=true;renderPacking();
 try{
  packingRequestKey=packingRequestKey||newPackingRequestKey();savePackingPending();
  packingBox=await call('finish_packing',{qr_payloads:packingPending.map(c=>c.qr_payload),request_key:packingRequestKey},true,packingApi);
  packingPending=[];packingRequestKey=null;savePackingPending();renderPacking();
  message('Box berhasil dibuat. Mengirim label ke QZ Tray di PC…');await printPackingBox();
 }catch(e){message(packingBox?'Box sudah tersimpan. Cetak belum terkonfirmasi; periksa printer / label fisik sebelum Cetak ulang: '+e.message:'Belum dapat memastikan packing selesai. Daftar scan tetap disimpan; coba Selesai kembali: '+e.message,'error');}
 finally{packingBusy=false;renderPacking();}
});
$('packing-reopen').addEventListener('click',async()=>{if(!window.confirm('Reopen box?'))return;try{await packingAction('reopen_box',{box_name:packingBox.name});}catch(e){message(e.message,'error');}});
$('packing-print').addEventListener('click',async()=>{if(packingBusy||packingSubmitting||packingPrintConfirming||packingBox?.status!=='Sealed')return;if(!await confirmPackingPrint(true))return;packingBusy=true;try{await printPackingBox();}catch(e){message('Box tetap tersimpan; cetak belum terkonfirmasi. '+e.message,'error');}finally{packingBusy=false;}});
$('packing-print-close').addEventListener('click',()=>closePackingPrint());
$('packing-print-cancel').addEventListener('click',()=>closePackingPrint());
$('packing-print-confirm').addEventListener('click',()=>closePackingPrint(true));
$('packing-print-modal').addEventListener('click',event=>{if(event.target===$('packing-print-modal'))closePackingPrint();});
document.addEventListener('keydown',event=>{
 if(!packingPrintConfirming)return;
 if(event.key==='Escape'){event.preventDefault();closePackingPrint();}
 if(event.key==='Tab'){
  const first=$('packing-print-close'),last=$('packing-print-confirm');
  if(event.shiftKey&&document.activeElement===first){event.preventDefault();last.focus();}
  else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first.focus();}
 }
});
$('packing-qz-connect').addEventListener('click',async()=>{
 if(packingBusy||packingSubmitting)return;packingBusy=true;lockPackingQzSettings(true);
 try{
  const config=getPackingQzSettings();$('packing-qz-status').textContent=`Menghubungi ${config.usingSecure?'WSS':'WS lokal'} ${config.host}:${config.port}…`;
  const printers=await getPackingQzClient().printers(config), select=$('packing-qz-printer');select.replaceChildren();
  const placeholder=document.createElement('option');placeholder.value='';placeholder.textContent='Pilih printer';select.append(placeholder);
  for(const name of printers){const option=document.createElement('option');option.value=option.textContent=name;select.append(option);}
  if(printers.includes(config.printer))select.value=config.printer;
  savePackingQzSettings({...config,printer:select.value});$('packing-qz-status').textContent=`Terhubung ke QZ Tray. Pilih printer USB / Bluetooth yang tersedia.`;
 }catch(e){$('packing-qz-status').textContent='Tidak terhubung ke QZ Tray: '+e.message+'. Pastikan QZ Tray aktif di PC ini.';}
 finally{packingBusy=false;lockPackingQzSettings(false);renderPacking();}
});
$('printer-method').addEventListener('change',()=>{const m=normalizePrinterMethod($('printer-method').value);try{localStorage.setItem('wms-printer-method-v1',m);}catch{}applyPrinterMethodUI(m);});
$('printer-rawbt-lang').addEventListener('change',()=>{const raw=$('printer-rawbt-lang').value;const l=RAWBT_LANGS.includes(raw)?raw:'tspl';try{localStorage.setItem('wms-rawbt-lang-v1',l);}catch{}});
$('printer-rawbt-test').addEventListener('click',()=>testPrintFromSettings('rawbt'));
$('printer-browser-test').addEventListener('click',()=>testPrintFromSettings('browser'));
$('packing-qz-mode').addEventListener('change',()=>{if(packingBusy)return;const mode=$('packing-qz-mode').value;let saved=null;try{saved=JSON.parse(localStorage.getItem('scanner-packing-qz-'+mode)||'null');}catch{}applyPackingQzSettings(saved||{mode});});
for(const id of ['packing-qz-host','packing-qz-port'])$(id).addEventListener('input',()=>{if(packingBusy)return;$('packing-qz-printer').replaceChildren();$('packing-qz-printer').value='';$('packing-qz-status').textContent='Alamat berubah. Hubungkan kembali dan pilih printer.';});
$('packing-qz-printer').addEventListener('change',()=>{try{savePackingQzSettings(getPackingQzSettings());}catch(e){$('packing-qz-status').textContent=e.message;}});
$('packing-camera-button').addEventListener('click',startCamera);
$('delivery-camera-button').addEventListener('click',startCamera);
$('delivery-submit').addEventListener('click',()=>submitDelivery($('delivery-input').value));
$('delivery-input').addEventListener('keydown',event=>{if(event.key==='Enter'){event.preventDefault();submitDelivery($('delivery-input').value);}});
$('pick-search').addEventListener('input',()=>{clearTimeout(pickSearchTimer);pickSearchTimer=setTimeout(loadPickNames,300);});
$('pick-filter-toggle')?.addEventListener('click',()=>setPickFilterMenu($('pick-group-filter')?.classList?.contains('hidden')));
$('pick-filter-all')?.addEventListener('click',()=>setPickGroupFilter(''));
$('pick-filter-dry')?.addEventListener('click',()=>setPickGroupFilter('Dry'));
$('pick-filter-frozen')?.addEventListener('click',()=>setPickGroupFilter('Frozen'));
$('pick-load').addEventListener('click',loadPick); $('pick-clear').addEventListener('click',clearPick);
$('pick-print-labels')?.addEventListener('click',openPickPrintModal);
$('close-pick-print')?.addEventListener('click',closePickPrintModal);
$('pick-print-modal')?.addEventListener('click',event=>{if(event.target===$('pick-print-modal'))closePickPrintModal();});
$('pick-print-confirm')?.addEventListener('click',confirmPickPrint);
$('pick-print-reprint')?.addEventListener('click',reprintPickLabels);
$('pick-clear-warehouse').addEventListener('click',()=>{pickWarehouse='';renderPick();});
$('pick-warehouse-select').addEventListener('change',e=>{pickWarehouse=$('pick-warehouse-select').value;renderPick();e?.target?.blur?.();});
async function submitPickManual() {
 const input=$('pick-manual-input'), code=String(input.value || '').trim();
 if(!code) return;
 input.value='';
 try {
  const text=await resolvePickScan(code);
  message(text,'success');
 } catch(e) {
  message(e.message || String(e),'error');
 }
 input.focus();
}
$('pick-manual-add').addEventListener('click',()=>submitPickManual());
$('pick-manual-input').addEventListener('keydown',event=>{if(event.key==='Enter'){event.preventDefault();submitPickManual();}});
$('pick-camera-button').addEventListener('click',startCamera); $('pick-save').addEventListener('click',()=>openReview('pick'));
$('pick-reload').addEventListener('click',reloadPickProgress);
$('company').addEventListener('change',e=>{updateWarehouses();e?.target?.blur?.();}); $('purpose').addEventListener('change',updatePurpose);
$('source').addEventListener('change',e=>{applySourceWarehouse('s_warehouse');renderWarehouse();e?.target?.blur?.();});
$('target').addEventListener('change',e=>{applySourceWarehouse('t_warehouse');renderWarehouse();e?.target?.blur?.();});
$('source-type').addEventListener('change',()=>{$('source-purpose').value=''; $('source-search').value=''; $('source-document').replaceChildren(); sourceMessage(''); sourceListRequest++; updateSourceFields();});
$('source-purpose').addEventListener('change',()=>{if($('source-type').value==='Work Order' && $('source-purpose').value!=='Disassemble') $('source-qty').value=''; $('source-search').value=''; $('source-document').replaceChildren(); sourceMessage(''); sourceListRequest++; updateSourceFields();});
$('source-search').addEventListener('input',()=>{clearTimeout(sourceSearchTimer);sourceSearchTimer=setTimeout(loadSourceNames,300);});
$('open-source').addEventListener('click',openSource); $('close-source').addEventListener('click',closeSource);
$('source-modal').addEventListener('click',event=>{if(event.target===$('source-modal')) closeSource();});
document.addEventListener('keydown',event=>{if(event.key==='Escape' && !$('source-modal').classList.contains('hidden')) closeSource();});
$('fetch-source').addEventListener('click',fetchSource); $('clear-source').addEventListener('click',clearSource);
$('clear-warehouse').addEventListener('click',resetRack);
$('undo-camera').addEventListener('click',undoScan);$('undo-stock').addEventListener('click',undoScan);$('reset-camera-rack').addEventListener('click',resetRack);$('torch-camera').addEventListener('click',toggleTorch);
$('restore-session').addEventListener('click',()=>restoreSession(routeFromHash()));
$('discard-session').addEventListener('click',()=>{if(restoringSession) return;savedSession=null;try{localStorage.removeItem(sessionKey());}catch{}$('session-banner').classList.add('hidden');for(const name of ['stock','pick']) $(name).inert=false;applyRoute(routeFromHash());});
$('open-history').addEventListener('click',()=>{if(!$('history-panel').classList.contains('hidden')){setHistoryPanel(false);return;}setSettingsPanel(false);[...($('history-activity').options || [])].forEach(opt=>{if(['Delivery Note','Packing Box'].includes(opt.value)) opt.hidden=true;});setHistoryPanel(true);if(lastRoute==='packing')$('history-activity').value='Packing Box';loadHistory();});
$('close-history').addEventListener('click',()=>{setHistoryPanel(false);$('open-history').focus();});
$('open-settings').addEventListener('click',()=>{if(!$('settings-menu').classList.contains('hidden')){setSettingsPanel(false);return;}if(navigationBusy())return;setHistoryPanel(false);setSettingsPanel(true);});
$('settings-scanner-open').addEventListener('click',openScannerSettings);
$('close-scanner-settings').addEventListener('click',closeScannerSettings);
$('scanner-settings-panel').addEventListener('click',event=>{if(event.target===$('scanner-settings-panel'))closeScannerSettings();});
$('close-mother-unpack').addEventListener('click',closeMotherUnpack);
$('mother-unpack-modal').addEventListener('click',event=>{if(event.target===$('mother-unpack-modal'))closeMotherUnpack();});
$('mother-unpack-qty').addEventListener('input',updateMotherUnpackPreview);
$('mother-unpack-print').addEventListener('click',()=>confirmMotherUnpack(true));
$('mother-unpack-noprint').addEventListener('click',()=>confirmMotherUnpack(false));
$('close-pick-partial')?.addEventListener('click',()=>closePickPartialModal(false));
$('pick-partial-cancel')?.addEventListener('click',()=>closePickPartialModal(false));
$('pick-partial-continue')?.addEventListener('click',()=>closePickPartialModal(true));
$('pick-partial-modal')?.addEventListener('click',event=>{if(event.target===$('pick-partial-modal'))closePickPartialModal(false);});
$('scanner-mode').addEventListener('change',e=>{scannerSettings={...scannerSettings,mode:$('scanner-mode').value};saveScannerSettings();applyScannerSettingsUI();e?.target?.blur?.();});
$('scanner-suffix').addEventListener('change',e=>{scannerSettings={...scannerSettings,suffix:$('scanner-suffix').value};saveScannerSettings();applyScannerSettingsUI();e?.target?.blur?.();});
$('scanner-max-gap').addEventListener('change',e=>{scannerSettings={...scannerSettings,maxGap:Number($('scanner-max-gap').value)||80};saveScannerSettings();applyScannerSettingsUI();e?.target?.blur?.();});
$('scanner-feedback-setting').addEventListener('change',e=>{feedbackEnabled=!!$('scanner-feedback-setting').checked;try{localStorage.setItem('scanner-feedback',feedbackEnabled?'on':'off');}catch{}updateCameraPrompt();e?.target?.blur?.();});
$('printer-back').addEventListener('click',()=>navigate('home'));
$('label-tab-unit').addEventListener('click',()=>switchLabelTab('unit'));
$('label-tab-mother').addEventListener('click',()=>switchLabelTab('mother'));
$('label-layout-save').addEventListener('click',saveLabelSettings);
$('label-layout-test').addEventListener('click',testPrintLayoutTab);
$('label-layout-reset').addEventListener('click',resetActiveLabelTab);
$('settings-printer-open').addEventListener('click',openPrinterSettings);
$('packing-layout-save').addEventListener('click',savePackingLayout);
$('packing-layout-reset').addEventListener('click',()=>{if(!packingLayoutWritable||packingLayoutSaving)return;renderPackingLayout(PackingLabel.defaults);$('packing-layout-status').textContent='Default dimuat ke form. Klik Simpan layout untuk menerapkannya ke semua perangkat.';});
$('close-settings').addEventListener('click',closePrinterSettings);
$('settings-panel').addEventListener('click',event=>{if(event.target===$('settings-panel'))closePrinterSettings();});
document.addEventListener('click',event=>{
 if(!$('settings-menu').classList.contains('hidden')&&!$('settings-menu').contains(event.target)&&!$('open-settings').contains(event.target))setSettingsPanel(false);
 if($('pick-group-filter')&&!$('pick-group-filter').classList.contains('hidden')&&!$('pick-group-filter').contains(event.target)&&!$('pick-filter-toggle')?.contains(event.target))setPickFilterMenu(false);
 if($('history-filter-menu')&&!$('history-filter-menu').classList.contains('hidden')&&!$('history-filter-menu').contains(event.target)&&!$('history-filter-btn')?.contains(event.target))setHistoryFilterMenu(false);
});
$('status')?.addEventListener?.('click',()=>{ clearTimeout(statusToastTimer); statusToastTimer=null; $('status')?.classList?.add('hidden'); });
$('alert-ok')?.addEventListener?.('click',()=>closeAlertModal(true));
$('alert-modal')?.addEventListener?.('click',event=>{ if(event.target===$('alert-modal')) closeAlertModal(true); });
document.addEventListener('keydown',event=>{
 if(event.key==='Escape'){
  if(alertModalOpen){event.preventDefault();closeAlertModal(true);}
  else if(cameraActive){event.preventDefault();finishCamera();}
  else if(opnameReviewOpen){event.preventDefault();closeOpnameReview();}
  else if(motherUnpackOpen){event.preventDefault();closeMotherUnpack();}
  else if(pickPartialOpen){event.preventDefault();closePickPartialModal(false);}
  else if(pickPrintOpen){event.preventDefault();closePickPrintModal();}
  else if(scannerSettingsOpen){event.preventDefault();closeScannerSettings();}
  else if(printerSettingsOpen){event.preventDefault();closePrinterSettings();}
  else if(!$('settings-menu').classList.contains('hidden')){setSettingsPanel(false);$('open-settings').focus();}
  else if($('pick-group-filter')&&!$('pick-group-filter').classList.contains('hidden')){setPickFilterMenu(false);$('pick-filter-toggle')?.focus();}
  else if($('history-filter-menu')&&!$('history-filter-menu').classList.contains('hidden')){setHistoryFilterMenu(false);$('history-filter-btn')?.focus();}
 }
 if(event.key==='Tab'&&printerSettingsOpen){
  const controls=[...$('settings-panel').querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled),summary')];
  const first=controls[0],last=controls.at(-1);
  if(event.shiftKey&&document.activeElement===first){event.preventDefault();last.focus();}
  else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first.focus();}
 }
 if(event.key==='Tab'&&scannerSettingsOpen&&!hwBuffer){
  const controls=[...$('scanner-settings-panel').querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled)')];
  const first=controls[0],last=controls.at(-1);
  if(event.shiftKey&&document.activeElement===first){event.preventDefault();last.focus();}
  else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first.focus();}
 }
});
document.addEventListener('keydown',onHardwareKeyDown,true);
document.addEventListener('paste',onHardwarePaste);
document.addEventListener('pointerdown',ensureAudioUnlocked,{once:true});
applyScannerSettingsUI();
let historySearchTimer;
$('history-refresh').addEventListener('click',()=>loadHistory());$('history-more').addEventListener('click',()=>loadHistory(true));
$('history-filter-btn')?.addEventListener('click',()=>setHistoryFilterMenu($('history-filter-menu')?.classList?.contains('hidden')));
for(const btn of ($('history-filter-menu')?.querySelectorAll?.('.filter-option') || [])) {
 btn.addEventListener('click',()=>{
  $('history-activity').value=btn.dataset.activity || '';
  setHistoryFilterMenu(false);
  loadHistory();
 });
}
for(const id of ['history-activity','history-scope']) $(id).addEventListener('change',()=>loadHistory());
$('history-search').addEventListener('input',()=>{clearTimeout(historySearchTimer);historySearchTimer=setTimeout(()=>loadHistory(),300);});
$('history-search').addEventListener('keydown',event=>{if(event.key==='Enter') {event.preventDefault();clearTimeout(historySearchTimer);loadHistory();}});
window.addEventListener('pagehide',persistSession);
$('camera-button').addEventListener('click',startCamera); $('finish-camera').addEventListener('click',finishCamera); $('save').addEventListener('click',()=>openReview('stock'));
$('close-review').addEventListener('click',closeReview);$('cancel-review').addEventListener('click',closeReview);
$('review-modal').addEventListener('click',event=>{if(event.target===$('review-modal')) closeReview();});
document.addEventListener('keydown',event=>{if(event.key==='Escape' && !$('review-modal').classList.contains('hidden')) closeReview();});
$('confirm-review').addEventListener('click',async()=>{
 const kind=$('review-modal').dataset.kind;
 if(kind==='pick' && !pickComplete()) {
  const shortReason=String($('pick-short-reason')?.value || '').trim();
  if(!shortReason) { message('Isi alasan Short Pick terlebih dahulu.','error'); $('pick-short-reason')?.focus(); return; }
  $('confirm-review').disabled=true;$('confirm-review').textContent='Mengirim...';
  await submitPick(shortReason);
  $('review-modal').classList.add('hidden');
  return;
 }
 $('confirm-review').disabled=true;$('confirm-review').textContent='Mengirim...';
 if(kind==='stock') await save(); else if(kind==='pick') await submitPick(); else if(kind==='orderpack') await submitOrderPack();
 $('review-modal').classList.add('hidden');
});
let deferredInstallPrompt=null;
function isPwaStandalone() {
 return Boolean(window.matchMedia?.('(display-mode: standalone)')?.matches || navigator.standalone===true);
}
function isIosDevice() {
 return /iphone|ipad|ipod/i.test(String(navigator.userAgent || '')) && !window.MSStream;
}
function syncPwaInstallUI() {
 const installed=isPwaStandalone();
 let dismissed=false;
 try { dismissed=localStorage.getItem('wms-pwa-dismissed')==='1'; } catch {}
 $('settings-install-pwa')?.classList?.toggle('hidden',installed);
 $('settings-install-divider')?.classList?.toggle('hidden',installed);
 const showHomeBanner=!installed && !dismissed && (Boolean(deferredInstallPrompt) || isIosDevice());
 $('pwa-install-card')?.classList?.toggle('hidden',!showHomeBanner);
}
async function triggerPwaInstall() {
 setSettingsPanel(false);
 if(isPwaStandalone()) { syncPwaInstallUI(); return; }
 if(deferredInstallPrompt) {
  const promptEvent=deferredInstallPrompt;
  deferredInstallPrompt=null;
  try {
   await promptEvent.prompt();
   const choice=await promptEvent.userChoice;
   if(choice?.outcome==='accepted') {
    message('WMS App sedang diinstall…','success');
   }
  } catch {}
  syncPwaInstallUI();
  return;
 }
 if(isIosDevice()) {
  message('Di Safari iPhone/iPad: tekan tombol Bagikan (Share) lalu pilih "Tambah ke Layar Utama".');
  return;
 }
 message('Buka menu browser (⋮) lalu pilih "Install app" atau "Tambahkan ke layar utama" (pastikan dibuka lewat HTTPS).');
}
window.addEventListener('beforeinstallprompt',event=>{
 event.preventDefault();
 deferredInstallPrompt=event;
 syncPwaInstallUI();
});
window.addEventListener('appinstalled',()=>{
 deferredInstallPrompt=null;
 syncPwaInstallUI();
 message('WMS App berhasil diinstall.','success');
});
$('pwa-install-btn').addEventListener('click',triggerPwaInstall);
$('settings-install-pwa').addEventListener('click',triggerPwaInstall);
$('pwa-install-dismiss').addEventListener('click',()=>{
 try { localStorage.setItem('wms-pwa-dismissed','1'); } catch {}
 $('pwa-install-card')?.classList?.add('hidden');
});
syncPwaInstallUI();
if('serviceWorker' in navigator) navigator.serviceWorker.register('/wms/sw.min.js').catch(()=>{});
init();
})();
