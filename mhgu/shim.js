// Web-app bridge (iPad): the page's /api/ requests go to the Go engine in a worker instead of the Windows app's
// local server. Files the engine reads and writes are kept in IndexedDB; "Device files" imports and exports them.
'use strict';
(() => {
  const APP = window.ASS_APP;
  const DB = 'ass-' + APP.id;
  const idb = () => new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('files');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  const tx = async (mode, fn) => {
    const db = await idb();
    return new Promise((res, rej) => {
      const t = db.transaction('files', mode), s = t.objectStore('files');
      const out = fn(s);
      t.oncomplete = () => res(out && out.result !== undefined ? out.result : out);
      t.onerror = () => rej(t.error);
    });
  };
  const dbAll = async () => {
    const db = await idb();
    return new Promise((res, rej) => {
      const out = [], t = db.transaction('files', 'readonly'), c = t.objectStore('files').openCursor();
      c.onsuccess = () => { const cur = c.result; if (cur) { out.push([cur.key, cur.value]); cur.continue(); } };
      t.oncomplete = () => res(out);
      t.onerror = () => rej(t.error);
    });
  };
  const dbPut = (path, data, mtime) => tx('readwrite', s => s.put({ data, mtime }, path));
  const dbDel = path => tx('readwrite', s => s.delete(path));

  // loading overlay
  const cover = document.createElement('div');
  cover.id = 'assLoading';
  cover.innerHTML = '<div><b>Loading the search engine…</b><span id="assLoadMsg">This takes a few seconds the first time.</span></div>';
  const css = document.createElement('style');
  css.textContent = `#assLoading{position:fixed;inset:0;z-index:9999;display:grid;place-items:center;background:rgba(244,246,248,.92);font:15px/1.5 system-ui,sans-serif;color:#1f3a56}
#assLoading div{display:grid;gap:4px;text-align:center;padding:24px}
#assFiles table{width:100%;border-collapse:collapse;font-size:13px;margin:6px 0 10px}
#assFiles td{padding:5px 4px;border-top:1px solid var(--line,#dde3ea);vertical-align:middle}
#assFiles td:last-child{text-align:right;white-space:nowrap}
#assFiles .muted{color:#7a8794}
#assFiles label.btn{display:inline-block;cursor:pointer}
#assFiles input[type=file]{display:none}`;
  document.head.appendChild(css);
  const showCover = () => { if (!cover.isConnected) document.body.appendChild(cover); };
  if (document.body) showCover(); else document.addEventListener('DOMContentLoaded', showCover);

  let worker, ready, readyRes;
  ready = new Promise(r => { readyRes = r; });
  const pending = new Map();
  let nextId = 1;
  const fileInfo = new Map(); // path -> {size, mtime}
  // Searches are much slower in the browser than on the PC (one thread, no native code), so the damage builder's
  // searches run on several engines at once: the main one (which owns your files) plus helpers, started the first
  // time they're needed. Helpers only take requests that change nothing.
  const POOL = APP.pool ? Math.max(1, Math.min(APP.pool, navigator.hardwareConcurrency || 2)) : 1;
  window.ASS_POOL = POOL;
  window.ASS_TSCALE = 3;
  const helpers = []; // {w, busy, ready}

  const start = async () => {
    try { navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch (e) {}
    let rows = [];
    try { rows = await dbAll(); } catch (e) { console.warn('IndexedDB unavailable', e); }
    for (const [p, v] of rows) fileInfo.set(p, { size: v.data.length, mtime: v.mtime });
    worker = new Worker('worker.js');
    worker.onmessage = ev => {
      const m = ev.data;
      if (m.type === 'ready') { cover.remove(); readyRes(); }
      else if (m.type === 'api') { const p = pending.get(m.id); pending.delete(m.id); if (p) p(m); }
      else if (m.type === 'log') console.log(m.text);
      else if (m.type === 'write') { fileInfo.set(m.path, { size: m.data.length, mtime: m.mtime }); dbPut(m.path, m.data, m.mtime).catch(e => console.warn(e)); }
      else if (m.type === 'remove') { fileInfo.delete(m.path); dbDel(m.path).catch(e => console.warn(e)); }
      else if (m.type === 'fatal') {
        showCover();
        cover.innerHTML = `<div><b>The search engine stopped.</b><span>${String(m.error).replace(/[<>&]/g, '')}</span><span>Reload the page to start it again.</span></div>`;
      }
    };
    worker.postMessage({ type: 'init', files: rows.map(([p, v]) => [p, v.data, v.mtime]), dirs: APP.dirs || [], env: APP.env || {}, wasm: 'app.wasm' });
  };
  start();

  const toBytes = async b => {
    if (b == null) return null;
    if (typeof b === 'string') return new TextEncoder().encode(b);
    if (b instanceof ArrayBuffer) return new Uint8Array(b);
    if (ArrayBuffer.isView(b)) return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    if (b instanceof Blob) return new Uint8Array(await b.arrayBuffer());
    return new TextEncoder().encode(String(b));
  };
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const u = new URL(url, location.href);
    const i = u.pathname.indexOf('/api/');
    if (i < 0 || u.origin !== location.origin) return realFetch(input, init);
    let path = u.pathname.slice(i) + u.search;
    if (APP.dropQuery && APP.dropQuery.some(p => path.startsWith(p))) path = path.split('?')[0];
    const method = (init.method || (typeof input !== 'string' && input.method) || 'GET').toUpperCase();
    let ctype = '';
    const h = init.headers;
    if (h) ctype = h instanceof Headers ? h.get('Content-Type') || '' : h['Content-Type'] || h['content-type'] || '';
    const body = await toBytes(init.body);
    await ready;
    const route = path.split('?')[0];
    let m;
    if (POOL > 1 && method === 'POST' && route === '/api/screen') m = await screenSplit(path, body, ctype);
    else if (POOL > 1 && method === 'POST' && route === '/api/best') m = await onHelper(path, body, ctype);
    else {
      m = await send(worker, path, method, body, ctype);
      // changes the helpers must see too: your charms; a stop
      if (method === 'POST' && (route === '/api/charms' || route === '/api/beststop'))
        for (const h of helpers) if (h.ready) h.ready.then(() => send(h.w, path, method, body, ctype));
    }
    return new Response(m.body, { status: m.status, headers: { 'Content-Type': m.ctype || 'application/octet-stream' } });
  };
  function send(w, url, method, body, ctype) {
    const id = nextId++;
    return new Promise(res => {
      pending.set(id, res);
      w.postMessage({ type: 'api', id, method, url, body: body ? body.slice().buffer : null, ctype });
    });
  }
  function newHelper() {
    const w = new Worker('worker.js');
    const h = { w, busy: 0 };
    h.ready = new Promise(res => {
      w.onmessage = ev => {
        const m = ev.data;
        if (m.type === 'ready') res();
        else if (m.type === 'api') { const p = pending.get(m.id); pending.delete(m.id); if (p) p(m); }
        // a helper's own file writes (settings it saves) are dropped: the main engine owns your files
      };
    });
    // the helper gets the files as they are now (charms saved since start included)
    dbAll().then(rows => w.postMessage({ type: 'init', files: rows.map(([p, v]) => [p, v.data, v.mtime]), dirs: APP.dirs || [], env: APP.env || {}, wasm: 'app.wasm' }));
    helpers.push(h);
    return h;
  }
  // the least busy engine: main first, then helpers (started up to POOL - 1)
  let mainBusy = 0;
  async function onHelper(path, body, ctype) {
    let pick = null;
    if (mainBusy === 0) pick = 'main';
    else {
      pick = helpers.find(h => h.busy === 0);
      if (!pick && helpers.length < POOL - 1) pick = newHelper();
      if (!pick) pick = mainBusy <= Math.min(...helpers.map(h => h.busy)) ? 'main' : helpers.reduce((a, b) => (b.busy < a.busy ? b : a));
    }
    if (pick === 'main') { mainBusy++; try { return await send(worker, path, 'POST', body, ctype); } finally { mainBusy--; } }
    pick.busy++;
    try { await pick.ready; return await send(pick.w, path, 'POST', body, ctype); } finally { pick.busy--; }
  }
  // "rate every weapon": the work is per weapon slot count, so each slot count goes to its own engine
  async function screenSplit(path, body, ctype) {
    const req = JSON.parse(new TextDecoder().decode(body));
    const n = (req.calcs || []).length, groups = new Map();
    for (let i = 0; i < n; i++) { const k = (req.slots || [])[i] ?? -1; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(i); }
    if (groups.size < 2) return onHelper(path, body, ctype);
    const parts = [...groups.values()];
    const enc = idx => new TextEncoder().encode(JSON.stringify({ ...req,
      calcs: idx.map(i => req.calcs[i]), slots: idx.map(i => (req.slots || [])[i]), needs: idx.map(i => (req.needs || [])[i] || []) }));
    const outs = await Promise.all(parts.map(idx => onHelper(path, enc(idx), ctype)));
    const merged = new Array(n);
    for (let g = 0; g < parts.length; g++) {
      if (outs[g].status !== 200) return outs[g];
      const arr = JSON.parse(new TextDecoder().decode(outs[g].body));
      parts[g].forEach((i, k) => { merged[i] = arr[k]; });
    }
    return { status: 200, ctype: 'application/json', body: new TextEncoder().encode(JSON.stringify(merged)) };
  }

  // ---- Device files: import / export what the engine keeps ----
  const fmtSize = n => n >= 1e6 ? (n / 1e6).toFixed(1) + ' MB' : n >= 1e3 ? Math.round(n / 1e3) + ' KB' : n + ' B';
  const fmtTime = t => t ? new Date(t).toLocaleString() : '';
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pathFor = name => {
    for (const f of APP.files) if (f.match ? new RegExp(f.match, 'i').test(name) : f.name.toLowerCase() === name.toLowerCase()) return f.dir ? f.dir + '/' + name : '/' + f.name;
    return null;
  };
  const putFile = async (path, file) => {
    const data = new Uint8Array(await file.arrayBuffer()), mtime = file.lastModified || Date.now();
    await dbPut(path, data, mtime);
    fileInfo.set(path, { size: data.length, mtime });
    worker.postMessage({ type: 'put', path, data, mtime });
  };
  const download = async path => {
    const rows = await dbAll(), r = rows.find(x => x[0] === path); if (!r) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([r[1].data]));
    a.download = path.split('/').pop();
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  };
  const dlg = document.createElement('dialog');
  dlg.id = 'assFiles';
  const render = () => {
    const known = APP.files.filter(f => !f.match).map(f => '/' + f.name);
    const extra = [...fileInfo.keys()].filter(p => !known.includes(p)).sort();
    const rows = [...known, ...extra].map(p => {
      const fi = fileInfo.get(p), def = APP.files.find(f => '/' + f.name === p);
      const note = def ? def.note : (APP.files.find(f => f.match && new RegExp(f.match, 'i').test(p.split('/').pop())) || {}).note || '';
      return `<tr><td><b>${esc(p.split('/').pop())}</b><br><span class="muted">${esc(note)}</span></td>
        <td class="muted">${fi ? fmtSize(fi.size) + '<br>' + esc(fmtTime(fi.mtime)) : 'not on this device'}</td>
        <td>${fi ? `<button class="btn" data-dl="${esc(p)}">Save a copy</button>` : ''}</td></tr>`;
    }).join('');
    dlg.innerHTML = `<div class="dlg"><h3>Device files</h3>
      <p>${esc(APP.filesIntro)}</p>
      <table>${rows}</table>
      <p class="muted" id="assFilesMsg">&nbsp;</p>
      <div class="acts"><label class="btn">Add files…<input type="file" id="assAdd" multiple></label><button class="btn p" id="assClose">Close</button></div></div>`;
    dlg.querySelector('#assClose').onclick = () => dlg.close();
    dlg.querySelectorAll('[data-dl]').forEach(b => b.onclick = () => download(b.dataset.dl));
    dlg.querySelector('#assAdd').onchange = async ev => {
      const msg = [], skipped = [];
      let reload = false;
      for (const f of ev.target.files) {
        const p = pathFor(f.name);
        if (!p) { skipped.push(f.name); continue; }
        await putFile(p, f);
        msg.push(f.name);
        const def = APP.files.find(d => '/' + d.name === p);
        if (def && def.reload) reload = true;
      }
      render();
      dlg.querySelector('#assFilesMsg').textContent = (msg.length ? 'Added ' + msg.join(', ') + '. ' : '') + (skipped.length ? 'Not used by this app: ' + skipped.join(', ') + '.' : '') + (reload ? ' Reloading…' : '');
      if (reload) setTimeout(() => location.reload(), 800);
    };
  };
  const addButton = () => {
    const anchor = document.getElementById('openCharms');
    const b = document.createElement('button');
    b.className = 'link'; b.id = 'openFiles'; b.textContent = 'Device files';
    b.title = 'Import or save copies of your settings, charms and save files';
    b.onclick = () => { render(); dlg.showModal(); };
    if (anchor && anchor.parentElement) anchor.parentElement.appendChild(b); else { b.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:50'; document.body.appendChild(b); }
    // buttons that open a folder on the PC open Device files here instead
    for (const id of APP.filesButtons || []) {
      const old = document.getElementById(id); if (!old) continue;
      const nb = old.cloneNode(true); nb.textContent = 'Device files'; nb.onclick = () => { render(); dlg.showModal(); };
      old.replaceWith(nb);
    }
    document.body.appendChild(dlg);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', addButton); else addButton();

  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    const had = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register('sw.js').catch(e => console.warn('offline cache unavailable', e));
    // a new version was just downloaded (only happens online): offer to switch to it
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!had || document.getElementById('assUpdate')) return;
      const b = document.createElement('div');
      b.id = 'assUpdate';
      b.style.cssText = 'position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:9998;background:#1a222d;color:#fff;padding:10px 14px;border-radius:10px;font:14px system-ui,sans-serif;display:flex;gap:12px;align-items:center;box-shadow:0 6px 24px rgba(0,0,0,.25)';
      b.innerHTML = '<span>A new version of the app is ready.</span><button style="font:inherit;padding:6px 12px;border-radius:8px;border:0;background:#f0b850;color:#1a222d;cursor:pointer">Reload</button>';
      b.querySelector('button').onclick = () => location.reload();
      document.body.appendChild(b);
    });
  }
})();
