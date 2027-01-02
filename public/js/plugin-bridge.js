'use strict';

// Parent side of a plugin frame (docs/plugins.md "Oberfläche"). The frame is
// sandboxed (opaque origin, connect-src 'none'); it asks this page to call
// its plugin's API (window.GC.call inside the frame → postMessage). Only
// messages from the frame's own window are taken, only relative paths below
// that plugin's API base are called, with this page's session and CSRF token.
// Used by the admin plugin page (plugin.njk), the portal (portal.njk) and the
// plugin area (plugins.njk: a plugin's settings page in its settings tab,
// attached later with window.GCPluginBridge.attach).
//
// Downloads (GC.saveFile, since 1.186.0): the frame posts a Blob and a name,
// this page checks type (csv, pdf, txt, json, png, jpeg, ics) and size
// (≤ 20 MB, one per 1.5 s), cleans the name and offers the file as a download
// from its own (not sandboxed) document — any plugin, no `media` needed.
//
// Uploads (GC.upload, plugin.json `media`): the frame posts the File/Blob,
// this page PUTs it raw to the plugin's media endpoint (…/plugins/<id>/media)
// with the session and CSRF token, reports progress and answers
// { mediaId, mime, bytes }. Realtime events (GC.on('event'), frames with
// data-plugin-events): one EventSource per plugin and page
// (…/plugins/<id>/events), opened when the first frame subscribes, each
// event passed to the subscribed frames of that plugin.
//
// Inbox (GC.inbox, frames with data-plugin-inbox = plugin.json `ui.inbox`,
// portal frames only): this page's own inbox state, never fetched here. The
// portal (public/js/portal.js) announces it as a `gc:inbox` DOM event
// ({ unread, latest }); a frame's gc-inbox-subscribe asks it with
// `gc:inbox-request` (the portal sets detail.handled and announces its state,
// polling first when it has none), gc-inbox-open with `gc:inbox-open` (the
// portal shows #mitteilungen). Only the unread count and the newest item's
// title, time and priority reach the frame; a page without the notification
// center, the admin pages and frames without the attribute get
// { available: false }.
//
// Something not saved (GC.unsaved): the sandboxed frame cannot ask before it is left; it says yes or no, and this page lets the
// browser ask. Nothing of the plugin stands in the question.
//
// QR codes (GC.scanQr, frames with data-plugin-scanqr = plugin.json
// `ui.scanQr` or `ui.camera`, since 1.196.0): the frame cannot use the camera
// (opaque origin), so this page reads the code in its own dialog
// (public/js/qr-scan.js) and answers only { text, code }. One scan at a time
// on the page, only while the page and the frame are shown, at most one start
// per 1.5 s per frame. A call that comes with a click in the frame (the
// click's transient user activation reaches this page too) starts the camera
// at once; one without asks the person to press "Kamera starten" first, and
// is refused (no_gesture) when it repeats within 10 s. A new document in the
// frame (gc-hello) ends its scan.
//
// People and groups (GC.pickPrincipals, frames with data-plugin-groups =
// plugin.json `permissions.groups`): the frame gets no list of people. This
// page opens GateControl's own picker (public/js/principal-picker.js) with
// what the viewer may see — admin pages every group and person, the portal
// the groups by name and the viewer — and answers only the chosen entries
// [{ type: 'group'|'user', id, label }], or null when cancelled. One picker
// at a time on the page; a new document in the frame (gc-hello) closes its own.
//
// Cloud connections (GC.openUrl, frames with data-plugin-cloud = plugin.json
// `permissions.cloudImport`, the attribute holds GC_BASE_URL): the sandboxed
// frame may neither open a popup nor navigate the page. It hands this page the
// address of gc.cloud.connectUrl, and this page opens it in the same tab —
// only <GC_BASE_URL>/oauth/cloud/start?flow=<id>, nothing else (refused with
// `not allowed`); at most one per 1.5 s per frame. The provider sends the
// browser back to the plugin's returnTo afterwards.
//
// Navigation (GC.navigate, GC.openSettings): admin frames only. A page of
// data-plugin-pages opens /plugins/<id>/<page>; a page of
// data-plugin-settings-pages (plugin.json `ui.settingsPages`, since 1.225.0)
// and GC.openSettings open their tab under Einstellungen › Plugins › <plugin>.
// The plugin area (plugins-page.js) switches to that tab itself when it shows
// this plugin already (`gc:plugin-tab` DOM event, detail.handled) — no reload.
//
// Since 1.324.0 both close the page's open dialogs and the frame's dim first (the dim of a frame
// dialog stayed over the new tab: nothing could be used until a reload), and load the page in the
// top window.
//
// Zugriffsziele (GC.targets, frames with data-plugin-targets = plugin.json
// `permissions.network.assignTargets`, admin pages only, since 1.324.0): get → GET
// …/plugins/<id>/page-targets, set → PUT …/page-targets/<target> { assigned } with the session and
// CSRF token; the admin API checks the permission again and records every change.
//
// Viewport (since 1.199.0): every frame learns the height it can take
// without the page scrolling — the window's height minus what stands above
// the frame and below it on the page (gc-viewport { height, width }; in the
// frame window.GC.viewport, the CSS variable --gc-viewport-height on its
// root and a `gc:viewport` event). Sent on load, a new document, a resize of
// the window, and when the page around the frame changes (a banner, the
// frame shown in another tab); only when the value changes. A frame that
// does not use it still grows with its content as before.
(function () {
  const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
  const MAX_UPLOAD = 100 * 1024 * 1024;
  // GC.saveFile (since 1.186.0): the types a frame may hand over as a download, with their extension
  const SAVE_TYPES = {
    'text/csv': 'csv', 'application/pdf': 'pdf', 'text/plain': 'txt', 'application/json': 'json',
    'image/png': 'png', 'image/jpeg': 'jpg', 'text/calendar': 'ics',
  };
  const MAX_SAVE = 20 * 1024 * 1024;
  const SAVE_GAP_MS = 1500;

  /** A safe download name: letters, digits, space, . _ ( ) - (umlauts kept), ≤ 100, with the type's extension. */
  function saveName(raw, ext) {
    let n = String(raw || '').split(/[\\/]/).pop().normalize('NFC')
      .replace(/[^\p{L}\p{N} ._()-]+/gu, '_').replace(/^[ .]+|[ .]+$/g, '').slice(0, 100);
    if (!n) n = 'download';
    if (!n.toLowerCase().endsWith('.' + ext)) n = n.replace(/\.[A-Za-z0-9]{1,5}$/, '') + '.' + ext;
    return n;
  }
  // GC.keys (since 1.211.0): WebCrypto keys of the frames in this page's IndexedDB "gc-plugin-keys" (store "keys",
  // key "<plugin id>/<name>"), ≤ KEYS_MAX per plugin. Only CryptoKey objects travel — a secret or private key only
  // when it is not extractable — so nobody can read the key's bytes, neither this page nor the frame.
  const KEY_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
  const KEYS_MAX = 32;
  const isKey = (k) => typeof CryptoKey !== 'undefined' && k instanceof CryptoKey && (k.type === 'public' || k.extractable === false);
  function storableKey(v) {
    if (isKey(v)) return true;
    return !!v && typeof v === 'object' && Object.keys(v).length === 2 && isKey(v.publicKey) && isKey(v.privateKey)
      && v.publicKey.type === 'public' && v.privateKey.type === 'private';
  }
  let keyDb = null;
  function openKeyDb() {
    if (keyDb) return keyDb;
    keyDb = new Promise((resolve, reject) => {
      let req;
      try { req = indexedDB.open('gc-plugin-keys', 1); } catch (e) { reject(e); return; }
      req.onupgradeneeded = () => { req.result.createObjectStore('keys'); };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('storage unavailable'));
    });
    keyDb.catch(() => { keyDb = null; });
    return keyDb;
  }
  async function keyStore(op, key, value) {
    const db = await openKeyDb();
    const run = (mode, fn) => new Promise((resolve, reject) => {
      const tx = db.transaction('keys', mode);
      const r = fn(tx.objectStore('keys'));
      tx.oncomplete = () => resolve(r ? r.result : undefined);
      tx.onerror = () => reject(tx.error || new Error('storage unavailable'));
      tx.onabort = () => reject(tx.error || new Error('storage unavailable'));
    });
    if (op === 'get') { const v = await run('readonly', (s) => s.get(key)); return v === undefined ? null : v; }
    if (op === 'remove') {
      const had = await run('readonly', (s) => s.count(key));
      await run('readwrite', (s) => s.delete(key));
      return had > 0;
    }
    const prefix = key.slice(0, key.indexOf('/') + 1);
    const count = await run('readonly', (s) => s.count(IDBKeyRange.bound(prefix, prefix + '\uffff')));
    const exists = await run('readonly', (s) => s.count(key));
    if (!exists && count >= KEYS_MAX) throw Object.assign(new Error('too many keys'), { status: 429 });
    await run('readwrite', (s) => s.put(value, key));
    return true;
  }
  // GC.mediaBytes (since 1.211.0): the plugin's own media URLs, ≤ 16 MiB a call
  const MEDIA_PATH_RE = /^\/plugin-media\/[0-9a-f]{32}\.\d{1,12}\.\d{1,12}\.[A-Za-z0-9_-]{22}$/;
  const MAX_MEDIA_BYTES = 16 * 1024 * 1024;
  // GC.scanQr: one start per 1.5 s per frame; without a click, one per 10 s
  const SCAN_GAP_MS = 1500;
  const SCAN_NO_GESTURE_GAP_MS = 10000;
  const streams = {}; // plugin id → { es, frames: Set<reply fn> }

  function subscribe(pluginId, url, sink) {
    let s = streams[pluginId];
    if (!s) {
      s = { es: null, frames: new Set() };
      streams[pluginId] = s;
      try {
        s.es = new EventSource(url, { withCredentials: true });
        s.es.addEventListener('plugin', (ev) => {
          let data = null;
          try { data = JSON.parse(ev.data); } catch (_) { return; }
          s.frames.forEach((fn) => fn({ type: 'gc-event', event: data }));
        });
      } catch (_) { s.es = null; }
    }
    s.frames.add(sink);
  }

  function unsubscribe(pluginId, sink) {
    const s = streams[pluginId];
    if (!s) return;
    s.frames.delete(sink);
    if (!s.frames.size) {
      if (s.es) s.es.close();
      delete streams[pluginId];
    }
  }
  // ── inbox (portal) ──
  const inboxSinks = new Set(); // reply fns of the frames subscribed to the inbox
  const INBOX_OFF = { available: false, unread: 0, latest: null };
  const PRIORITIES = ['info', 'normal', 'high', 'critical'];
  function cleanInbox(d) {
    if (!d || typeof d !== 'object') return null;
    const unread = Math.max(0, Math.min(1000000, Math.floor(Number(d.unread) || 0)));
    const l = d.latest && typeof d.latest === 'object' ? d.latest : null;
    const latest = l && typeof l.title === 'string' ? {
      title: l.title.slice(0, 200),
      createdAt: typeof l.createdAt === 'string' ? l.createdAt.slice(0, 40) : null,
      priority: PRIORITIES.indexOf(l.priority) >= 0 ? l.priority : 'normal',
    } : null;
    return { available: true, unread, latest };
  }
  /** Ask the page (portal.js) — true when it took the request. */
  function askPage(type) {
    if (typeof CustomEvent !== 'function' || !document.dispatchEvent) return false;
    const ev = new CustomEvent(type, { detail: { handled: false } });
    document.dispatchEvent(ev);
    return !!(ev.detail && ev.detail.handled === true);
  }
  if (document.addEventListener) {
    document.addEventListener('gc:inbox', (e) => {
      const st = cleanInbox(e && e.detail);
      if (st) inboxSinks.forEach((fn) => fn({ type: 'gc-inbox', inbox: st }));
    });
  }

  const PATH_RE = /^[A-Za-z0-9._~!$&'()*+,;=:@%/-]*(\?[A-Za-z0-9._~!$&'()*+,;=:@%/?-]*)?$/;

  function csrf() {
    if (window.GC && window.GC.csrfToken) return window.GC.csrfToken;
    try {
      const ctx = document.getElementById('portal-ctx');
      return ctx ? (JSON.parse(ctx.textContent || '{}').csrf || '') : '';
    } catch (_) { return ''; }
  }

  function theme() {
    return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
  }

  /**
   * A tab of the plugin under Einstellungen › Plugins › <plugin> ('settings' or a page of
   * ui.settingsPages): the plugin area switches itself when it shows that plugin, else the page loads.
   */
  function openPluginTab(pluginId, tab) {
    // since 1.324.0: open dialogs of this page go first (a frame's own dialog ends with its frame), and the
    // page itself opens in the top window — never inside a frame that shows this page
    closeDialogs();
    if (typeof CustomEvent === 'function' && document.dispatchEvent) {
      const ev = new CustomEvent('gc:plugin-tab', { detail: { plugin: pluginId, tab, handled: false } });
      document.dispatchEvent(ev);
      if (ev.detail && ev.detail.handled === true) return;
    }
    topWindow().location.assign('/settings/plugins/manage/' + encodeURIComponent(pluginId) + '?tab=' + encodeURIComponent(tab));
  }

  /** The top window when it shows this origin (a page of GateControl), else this one. */
  function topWindow() {
    try {
      if (window.top && window.top !== window && window.top.location.origin === window.location.origin) return window.top;
    } catch (_) { /* another origin */ }
    return window;
  }

  /** Close the open <dialog> elements of this page (GC.openSettings, a settings tab of GC.navigate). */
  function closeDialogs() {
    if (!document.querySelectorAll) return;
    document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch (_) { d.removeAttribute('open'); } });
  }

  // GC.unsaved: frames in which something is not saved. Each sets and clears only its own mark; one that is gone or shows a new
  // document has none. While there is a mark the browser asks before the page is left (its own words, once for each attempt, and
  // „leave“ always works). A tab of the portal that is hidden goes on running: switching tabs asks nothing and loses nothing.
  const unsaved = new Set();
  let listening = false;
  let leaving = 0; // until then somebody signs out or is signed out: that never waits for an answer
  let switching = { frame: null, until: 0 }; // the frame that changes the page itself: its own mark does not count for that
  let lastSwitch = 0;
  function openIn(except) {
    unsaved.forEach((f) => { if (!f.isConnected || !f.contentWindow) unsaved.delete(f); });
    return Array.from(unsaved).some((f) => f !== except);
  }
  function askFirst(e) {
    if (!openIn(Date.now() < switching.until ? switching.frame : null) || Date.now() < leaving) return;
    e.preventDefault();
    e.returnValue = ''; // browsers before 2024
  }
  function setUnsaved(frame, is) {
    if (is) unsaved.add(frame); else unsaved.delete(frame);
    // only while it is needed: a page with this listener is not kept for „back“
    const need = unsaved.size > 0;
    if (need === listening) return;
    listening = need;
    if (need) window.addEventListener('beforeunload', askFirst); else window.removeEventListener('beforeunload', askFirst);
  }
  /**
   * May this frame change the page now? As ever while no other frame has something open. Else the browser will ask, and a plugin
   * must not make it ask again and again: only after a click or a key, and not twice within 1.5 seconds.
   * The browser counts a click for the whole page, so the focus must be in this frame: typing in another one is not for it.
   */
  function maySwitch(frame) {
    const now = Date.now();
    if (openIn(frame)) {
      const ua = navigator.userActivation;
      if ((ua && ua.isActive !== true) || document.activeElement !== frame || now - lastSwitch < 1500) return false;
      lastSwitch = now;
    }
    switching = { frame, until: now + 1000 };
    return true;
  }
  // 10 seconds: a slow server has answered by then. If signing out fails, the page does not ask for that long either.
  const letGo = () => { leaving = Date.now() + 10000; };
  window.addEventListener('gc:signing-out', letGo); // session-guard.js, portal.js
  const SIGN_OUT = ['/logout', '/portal/switch', '/portal/identify', '/portal/kiosk/logout'];
  window.addEventListener('submit', (e) => {
    const f = e.target;
    if (!e.defaultPrevented && f && typeof f.getAttribute === 'function' && SIGN_OUT.indexOf(f.getAttribute('action')) >= 0) letGo();
  });

  function attach(frame) {
    if (!frame || frame.__gcBridge) return;
    frame.__gcBridge = true;
    const base = frame.getAttribute('data-plugin-api') || '';
    const pluginId = frame.getAttribute('data-plugin-id') || '';
    let pages = [];
    try { pages = JSON.parse(frame.getAttribute('data-plugin-pages') || '[]'); } catch (_) { pages = []; }
    let settingsPages = [];
    try { settingsPages = JSON.parse(frame.getAttribute('data-plugin-settings-pages') || '[]'); } catch (_) { settingsPages = []; }
    if (!Array.isArray(pages)) pages = [];
    if (!Array.isArray(settingsPages)) settingsPages = [];
    if (!/^\/api\/v1\/(portal\/)?plugins\/[a-z0-9-]+\/api\/$/.test(base)) return;

    function reply(msg) {
      // The frame has an opaque origin ("null"): '*' is the only target that
      // reaches it; the receiver is pinned by contentWindow.
      if (frame.contentWindow) frame.contentWindow.postMessage(msg, '*');
    }
    const mediaUrl = base.replace(/api\/$/, 'media');
    const eventsUrl = base.replace(/api\/$/, 'events');
    const eventsOn = frame.getAttribute('data-plugin-events') != null;
    let subscribed = false;
    function setSubscribed(on) {
      if (!eventsOn || on === subscribed) return;
      subscribed = on;
      if (on) subscribe(pluginId, eventsUrl, reply); else unsubscribe(pluginId, reply);
    }

    // GC.inbox: portal frames of plugins with ui.inbox only
    const inboxOn = frame.getAttribute('data-plugin-inbox') != null && base.indexOf('/api/v1/portal/') === 0;
    let inboxSub = false;
    function setInbox(on) {
      if (!on) { inboxSub = false; inboxSinks.delete(reply); return; }
      if (inboxSub) return;
      if (!inboxOn) { reply({ type: 'gc-inbox', inbox: INBOX_OFF }); return; }
      inboxSub = true;
      inboxSinks.add(reply);
      if (!askPage('gc:inbox-request')) { setInbox(false); reply({ type: 'gc-inbox', inbox: INBOX_OFF }); }
    }

    function upload(m) {
      const file = m.file;
      if (typeof Blob === 'undefined' || !(file instanceof Blob) || !file.size || file.size > MAX_UPLOAD) {
        reply({ type: 'gc-result', id: m.id, ok: false, status: 400, error: 'invalid file' });
        return;
      }
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', mediaUrl);
      xhr.withCredentials = true;
      xhr.setRequestHeader('Accept', 'application/json');
      xhr.setRequestHeader('X-CSRF-Token', csrf());
      xhr.setRequestHeader('Content-Type', String(file.type || m.mime || 'application/octet-stream'));
      if (m.progress) {
        xhr.upload.onprogress = (e) => reply({ type: 'gc-upload-progress', id: m.id, loaded: e.loaded, total: e.lengthComputable ? e.total : file.size });
      }
      xhr.onload = () => {
        let data = null;
        try { data = JSON.parse(xhr.responseText); } catch (_) { data = null; }
        const ok = xhr.status >= 200 && xhr.status < 300 && !!data && data.ok === true;
        const out = ok ? { mediaId: data.mediaId, mime: data.mime, bytes: data.bytes } : data;
        // virus scan (1.223.0): the state of the stored file, as the media upload answered it
        if (ok && data.scan && typeof data.scan === 'object') {
          out.scan = { state: String(data.scan.state || ''), blocked: !!data.scan.blocked, finding: data.scan.finding ? String(data.scan.finding) : null };
        }
        reply({ type: 'gc-result', id: m.id, ok, status: xhr.status, data: out, error: ok ? null : ((data && (data.code || data.error)) || ('HTTP ' + xhr.status)) });
      };
      xhr.onerror = () => reply({ type: 'gc-result', id: m.id, ok: false, status: 0, error: 'network error' });
      xhr.send(file);
    }

    // GC.saveFile: a Blob of an allowed type, offered as a download by this page (not sandboxed)
    let lastSave = 0;
    function save(m) {
      const file = m.file;
      const type = file && typeof file.type === 'string' ? file.type.split(';')[0].trim().toLowerCase() : '';
      const ext = SAVE_TYPES[type];
      if (typeof Blob === 'undefined' || !(file instanceof Blob) || !file.size || file.size > MAX_SAVE || !ext) {
        reply({ type: 'gc-result', id: m.id, ok: false, status: 400, error: 'invalid file' });
        return;
      }
      const now = Date.now();
      if (now - lastSave < SAVE_GAP_MS) {
        reply({ type: 'gc-result', id: m.id, ok: false, status: 429, error: 'too many downloads' });
        return;
      }
      lastSave = now;
      const url = URL.createObjectURL(new Blob([file], { type }));
      const a = document.createElement('a');
      a.href = url;
      a.download = saveName(m.name, ext);
      a.rel = 'noopener';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      reply({ type: 'gc-result', id: m.id, ok: true, status: 200, data: { ok: true, name: a.download } });
    }

    // GC.keys (since 1.211.0): WebCrypto keys of the frame in this page's IndexedDB, per plugin and name
    function keys(m) {
      const fail = (status, error) => reply({ type: 'gc-result', id: m.id, ok: false, status, error });
      const name = typeof m.name === 'string' ? m.name : '';
      if (!KEY_NAME_RE.test(name) || ['get', 'put', 'remove'].indexOf(m.op) < 0) { fail(400, 'invalid request'); return; }
      if (m.op === 'put' && !storableKey(m.value)) { fail(400, 'invalid key'); return; }
      keyStore(m.op, pluginId + '/' + name, m.value).then(
        (data) => reply({ type: 'gc-result', id: m.id, ok: true, status: 200, data }),
        (e) => fail(e && e.status ? e.status : 500, (e && e.message) || 'storage unavailable'));
    }

    // GC.mediaBytes (since 1.211.0): one of the plugin's media URLs, fetched here, the bytes handed over — the server
    // checks that the file is this frame's plugin's (X-GC-Plugin)
    let mediaBusy = 0;
    async function mediaBytes(m) {
      const fail = (status, error) => reply({ type: 'gc-result', id: m.id, ok: false, status, error });
      let u = null;
      try { u = new URL(String(m.url || ''), window.location.href); } catch (_) { u = null; }
      const start = m.start == null ? null : m.start;
      const end = m.end == null ? null : m.end;
      const ranged = start != null || end != null;
      if (!u || u.origin !== window.location.origin || !MEDIA_PATH_RE.test(u.pathname) || u.search || u.hash
        || (ranged && !(Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end >= start && end - start < MAX_MEDIA_BYTES))) {
        fail(400, 'invalid request');
        return;
      }
      if (mediaBusy >= 4) { fail(429, 'busy'); return; }
      mediaBusy++;
      try {
        // X-GC-Plugin: the server answers 404 for a file of another plugin (routes/plugins.js) — a frame reads only its own
        const headers = { 'X-GC-Plugin': pluginId };
        if (ranged) headers.Range = 'bytes=' + start + '-' + end;
        const res = await fetch(u.pathname, { credentials: 'omit', cache: 'no-store', headers });
        if (!res.ok) { fail(res.status, 'HTTP ' + res.status); return; }
        const len = Number(res.headers.get('content-length'));
        if (Number.isFinite(len) && len > MAX_MEDIA_BYTES) { fail(413, 'too large'); return; }
        const data = await res.arrayBuffer();
        if (data.byteLength > MAX_MEDIA_BYTES) { fail(413, 'too large'); return; }
        const cr = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get('content-range') || '');
        const out = cr ? { data, start: Number(cr[1]), end: Number(cr[2]), total: Number(cr[3]) } : { data, start: 0, end: data.byteLength - 1, total: data.byteLength };
        if (frame.contentWindow) frame.contentWindow.postMessage({ type: 'gc-result', id: m.id, ok: true, status: res.status, data: out }, '*', [data]);
      } catch (_) {
        fail(0, 'network error');
      } finally { mediaBusy--; }
    }

    // GC.openTab (since 1.211.0): one of the plugin's public endpoints in a new tab, during a click only
    function openTab(m) {
      const answer = (data) => reply({ type: 'gc-result', id: m.id, ok: true, status: 200, data });
      let u = null;
      try { u = new URL(String(m.url || ''), window.location.href); } catch (_) { u = null; }
      if (!u || u.origin !== window.location.origin || u.pathname.indexOf('/plugin-public/' + pluginId + '/') !== 0 || u.username || u.password) { answer({ ok: false, code: 'invalid' }); return; }
      const ua = navigator.userActivation;
      if (ua && ua.isActive !== true) { answer({ ok: false, code: 'no_gesture' }); return; }
      // with noopener the browser answers null even when it opened the tab: no way to tell a blocked one
      window.open(u.href, '_blank', 'noopener,noreferrer');
      answer({ ok: true });
    }

    // GC.openSession (permissions.remote, gc.remote version 1): the session page of a ticket of
    // gc.remote.session in a new tab — /remote/session/<ref> of this origin only, during a click only.
    // The ticket itself is bound to the person and, on first use, to this browser session (server side).
    const remoteOn = frame.getAttribute('data-plugin-remote') != null;
    function openSession(m) {
      const answer = (data) => reply({ type: 'gc-result', id: m.id, ok: true, status: 200, data });
      if (!remoteOn) { answer({ ok: false, code: 'not_allowed' }); return; }
      const ref = typeof m.ref === 'string' ? m.ref : '';
      if (!/^[A-Za-z0-9_-]{43}$/.test(ref)) { answer({ ok: false, code: 'invalid' }); return; }
      const ua = navigator.userActivation;
      if (ua && ua.isActive !== true) { answer({ ok: false, code: 'no_gesture' }); return; }
      window.open('/remote/session/' + ref, '_blank', 'noopener,noreferrer');
      answer({ ok: true });
    }

    // GC.openPortal (since 1.254.0): portal frames only — another plugin's portal tab with a short query, the same
    // address as a direct link ("/portal?<key>=<value>#plg-<id>"), during a click only and at most every 1.5 s
    const portalFrame = base.indexOf('/api/v1/portal/') === 0;
    let lastPortal = 0;
    function openPortal(m) {
      const answer = (data) => reply({ type: 'gc-result', id: m.id, ok: true, status: 200, data });
      if (!portalFrame) { answer({ ok: false, code: 'not_allowed' }); return; }
      const target = typeof m.plugin === 'string' ? m.plugin : '';
      const query = m.query == null ? {} : m.query;
      const q = [];
      let ok = target.length <= 64 && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(target) && typeof query === 'object' && !Array.isArray(query);
      if (ok) {
        const keys = Object.keys(query);
        ok = keys.length <= 8 && keys.every((k) => {
          const v = query[k];
          if (k === 'section' || !/^[a-z][A-Za-z0-9_]{0,31}$/.test(k) || (typeof v !== 'string' && typeof v !== 'number') || String(v).length > 200) return false;
          q.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v)));
          return true;
        });
      }
      if (!ok) { answer({ ok: false, code: 'invalid' }); return; }
      const panel = document.getElementById('panel-plg-' + target);
      if (!panel || !panel.querySelector || !panel.querySelector('iframe[data-plugin-frame]')) { answer({ ok: false, code: 'not_found' }); return; }
      const ua = navigator.userActivation;
      if (ua && ua.isActive !== true) { answer({ ok: false, code: 'no_gesture' }); return; }
      if (Date.now() - lastPortal < 1500) { answer({ ok: false, code: 'rate_limited' }); return; }
      if (!maySwitch(frame)) { answer({ ok: false, code: 'rate_limited' }); return; }
      lastPortal = Date.now();
      answer({ ok: true });
      window.location.assign('/portal' + (q.length ? '?' + q.join('&') : '') + '#plg-' + target);
    }

    // GC.scanQr: the page's own camera dialog, the frame gets the text only
    const scanOn = frame.getAttribute('data-plugin-scanqr') != null;
    let lastScan = 0;
    let lastAsk = 0;
    let myScan = null;
    function frameShown() {
      if (document.visibilityState && document.visibilityState !== 'visible') return false;
      if (frame.isConnected === false) return false;
      if (typeof frame.checkVisibility === 'function') return frame.checkVisibility();
      return !!(frame.getClientRects && frame.getClientRects().length);
    }
    function scan(m) {
      const answer = (text, code) => reply({ type: 'gc-result', id: m.id, ok: true, status: 200, data: { text: typeof text === 'string' ? text : null, code: code || null } });
      const Q = window.GCQrScan;
      if (!scanOn) { answer(null, 'not_allowed'); return; }
      if (!Q || typeof Q.open !== 'function') { answer(null, 'unsupported'); return; }
      const o = Q.normalize(m);
      if (!o.ok) { answer(null, 'invalid'); return; }
      if (!frameShown()) { answer(null, 'hidden'); return; }
      if (Q.active()) { answer(null, 'busy'); return; }
      const now = Date.now();
      if (now - lastScan < SCAN_GAP_MS) { answer(null, 'rate_limited'); return; }
      const ua = typeof navigator !== 'undefined' ? navigator.userActivation : null;
      const gesture = !ua || ua.isActive === true; // a browser without the API: the dialog is the check
      if (!gesture && now - lastAsk < SCAN_NO_GESTURE_GAP_MS) { answer(null, 'no_gesture'); return; }
      lastScan = now;
      if (!gesture) lastAsk = now;
      const name = (frame.getAttribute('data-plugin-name') || pluginId).slice(0, 80);
      const run = Q.open({ name, hint: o.hint, accept: o.accept, timeoutMs: o.timeoutMs, gesture, visible: frameShown });
      myScan = run;
      run.promise.then((r) => {
        if (myScan === run) myScan = null;
        const text = r && typeof r.text === 'string' && r.text.length <= Q.MAX_TEXT ? r.text : null;
        answer(text, text ? null : ((r && r.code) || 'cancelled'));
      });
    }
    function endScan() { if (myScan) myScan.cancel('cancelled'); }

    // GC.pickPrincipals: the page's picker for groups and people, the frame gets the chosen entries only
    // GC.openUrl: only gc.cloud.connectUrl's address on GC_BASE_URL (docs/cloud-accounts.md)
    const cloudAttr = frame.getAttribute('data-plugin-cloud');
    let cloudOrigin = null;
    if (cloudAttr != null) { try { cloudOrigin = new URL(cloudAttr || window.location.href).origin; } catch (_) { cloudOrigin = null; } }
    let lastOpen = 0;
    function openUrl(m) {
      let u = null;
      try { u = new URL(String(m.url || ''), cloudOrigin || window.location.href); } catch (_) { u = null; }
      const ok = !!cloudOrigin && !!u && u.origin === cloudOrigin && !u.username && !u.password && u.pathname === '/oauth/cloud/start'
        && /^\?flow=[A-Za-z0-9_-]{16,64}$/.test(u.search) && !u.hash && Date.now() - lastOpen >= 1500 && maySwitch(frame);
      if (!ok) { reply({ type: 'gc-result', id: m.id, ok: false, status: 400, error: 'not allowed' }); return; }
      lastOpen = Date.now();
      reply({ type: 'gc-result', id: m.id, ok: true, status: 200, data: { ok: true } });
      window.location.assign(u.href);
    }

    const pickOn = frame.getAttribute('data-plugin-groups') != null;
    let myPick = null;
    function pick(m) {
      const answer = (list) => reply({ type: 'gc-result', id: m.id, ok: true, status: 200, data: Array.isArray(list) ? list : null });
      const P = window.GCPrincipalPicker;
      if (!pickOn || !P || typeof P.open !== 'function' || !frameShown()) { answer(null); return; }
      const run = P.open({
        name: (frame.getAttribute('data-plugin-name') || pluginId).slice(0, 80),
        title: typeof m.title === 'string' ? m.title : '',
        groups: m.groups !== false, users: m.users === true, multiple: m.multiple === true,
        portal: base.indexOf('/api/v1/portal/') === 0,
      });
      myPick = run;
      run.promise.then((list) => { if (myPick === run) myPick = null; answer(list); }, () => { if (myPick === run) myPick = null; answer(null); });
    }
    function endPick() { if (myPick) { myPick.cancel(); myPick = null; } }

    function sendTheme() { reply({ type: 'gc-theme', theme: theme() }); }

    // GC.viewport: the height this frame can take without the page scrolling.
    // What stands below the frame: from the frame up to body, the siblings
    // after it (a list, a footer) with their bottom margins, plus each
    // ancestor's bottom padding and border — not the ancestors' own bottoms,
    // which a min-height fills up to the window (body of the portal, .app of
    // the admin pages: min-height: 100vh). That filler is no content: counted,
    // the frame was told its own height while the page is shorter than the
    // window (a plugin's dialog kept to it was cut short).
    const px = (v) => parseFloat(v) || 0;
    function inFlow(el) {
      if (el.tagName === 'SCRIPT' || el.tagName === 'STYLE') return false;
      const cs = getComputedStyle(el);
      return cs.display !== 'none' && cs.position !== 'fixed' && cs.position !== 'absolute';
    }
    function belowFrame() {
      const body = document.body;
      const bottom = frame.getBoundingClientRect().bottom;
      let end = bottom + px(getComputedStyle(frame).marginBottom);
      let el = frame;
      while (body && el !== body && el.parentElement) {
        const p = el.parentElement;
        for (let s = el.nextElementSibling; s; s = s.nextElementSibling) {
          if (inFlow(s)) end = Math.max(end, s.getBoundingClientRect().bottom + px(getComputedStyle(s).marginBottom));
        }
        const cs = getComputedStyle(p);
        end += px(cs.paddingBottom) + px(cs.borderBottomWidth) + px(cs.marginBottom);
        el = p;
      }
      return Math.max(0, end - bottom);
    }
    let lastView = '';
    function sendViewport(force) {
      if (!frame.isConnected || !frame.offsetParent) return; // not shown (another tab): later
      const r = frame.getBoundingClientRect();
      const top = r.top + window.scrollY;
      const below = belowFrame();
      const height = Math.max(200, Math.min(20000, Math.floor(window.innerHeight - top - below)));
      const width = Math.max(0, Math.floor(r.width));
      const key = height + 'x' + width;
      if (!force && key === lastView) return;
      lastView = key;
      reply({ type: 'gc-viewport', height, width });
    }
    let viewQueued = false;
    function viewSoon() {
      if (viewQueued) return;
      viewQueued = true;
      (window.requestAnimationFrame || setTimeout)(() => { viewQueued = false; sendViewport(false); });
    }
    window.addEventListener('resize', viewSoon);
    if (window.ResizeObserver) {
      // the frame itself (shown in another tab, its width) and what stands around it: body's children (a
      // banner above, a list below) — body alone would not do with min-height: 100vh
      const ro = new ResizeObserver(viewSoon);
      ro.observe(frame);
      if (document.body) {
        ro.observe(document.body);
        for (const el of document.body.children) ro.observe(el);
        new MutationObserver(() => { for (const el of document.body.children) ro.observe(el); viewSoon(); }).observe(document.body, { childList: true });
      }
    }

    // A dialog open in the frame (gc-modal): dim this page around the frame
    // the way the plugin dims its own frame, so the dialog reads as a dialog
    // of the whole page. A shadow of an element laid over the frame, above
    // everything and click-through, so the frame stays usable.
    // The part left out is the frame where it can be seen: below the page's
    // sticky header (admin topbar, portal header) and above the bottom
    // navigation (admin, narrow window). A frame taller than the window slides
    // under the header when the page scrolls; left out there, the
    // see-through header stayed undimmed — a light band over the dialog.
    let dim = null;
    function barEdge(sel, side) {
      const el = document.querySelector(sel);
      if (!el || !el.getClientRects().length) return null;
      const b = el.getBoundingClientRect();
      if (!b.height || !b.width) return null;
      return side === 'top' ? b.bottom : b.top;
    }
    function placeDim() {
      if (!dim) return;
      const r = frame.getBoundingClientRect();
      const head = barEdge('.topbar, .pt-header', 'top');
      const foot = barEdge('.bottom-nav', 'bottom');
      const top = Math.max(r.top, head != null && head > 0 ? head : r.top);
      const bottom = Math.max(top, Math.min(r.bottom, foot != null && foot < window.innerHeight ? foot : r.bottom));
      dim.style.top = top + 'px';
      dim.style.left = r.left + 'px';
      dim.style.width = r.width + 'px';
      dim.style.height = (bottom - top) + 'px';
      // a cut edge is straight: rounded there, the corners would show the frame's area under the bar
      const fs = getComputedStyle(frame);
      dim.style.borderTopLeftRadius = top > r.top ? '0' : fs.borderTopLeftRadius;
      dim.style.borderTopRightRadius = top > r.top ? '0' : fs.borderTopRightRadius;
      dim.style.borderBottomLeftRadius = bottom < r.bottom ? '0' : fs.borderBottomLeftRadius;
      dim.style.borderBottomRightRadius = bottom < r.bottom ? '0' : fs.borderBottomRightRadius;
    }
    // the frame left the page or is hidden (a tab switch, GC.openSettings): its dialog is gone, so is the dim
    let dimWatch = null;
    function frameGone() { return !frame.isConnected || !frame.getClientRects().length; }
    function setModal(open) {
      if (open && frameGone()) open = false;
      if (open && !dim) {
        dim = document.createElement('div');
        dim.className = 'plugin-frame-dim';
        dim.setAttribute('aria-hidden', 'true');
        Object.assign(dim.style, {
          position: 'fixed', zIndex: '2147483000', pointerEvents: 'none',
          boxShadow: '0 0 0 200vmax rgba(5, 8, 12, 0.55)',
        });
        document.body.appendChild(dim);
        placeDim();
        window.addEventListener('scroll', placeDim, true);
        window.addEventListener('resize', placeDim);
        if (typeof MutationObserver === 'function') {
          // only looks (placing the dim here would change its style and wake this observer again)
          dimWatch = new MutationObserver(() => { if (frameGone()) setModal(false); });
          dimWatch.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden', 'class', 'style', 'open'] });
        }
      } else if (!open && dim) {
        dim.remove();
        dim = null;
        if (dimWatch) { dimWatch.disconnect(); dimWatch = null; }
        window.removeEventListener('scroll', placeDim, true);
        window.removeEventListener('resize', placeDim);
      }
    }

    // GC.targets (permissions.network.assignTargets, since 1.324.0): the plugin's declared home targets from its
    // admin page — <iframe data-plugin-targets> of an admin page only; the admin API checks the permission again
    const targetsOn = frame.getAttribute('data-plugin-targets') != null && base.indexOf('/api/v1/plugins/') === 0;
    const pageTargetsUrl = base.replace(/api\/$/, 'page-targets');
    async function targetOp(m) {
      const refuse = (status, error) => reply({ type: 'gc-result', id: m.id, ok: false, status, error });
      if (!targetsOn) { refuse(403, 'not allowed'); return; }
      const opts = { method: 'GET', credentials: 'same-origin', headers: { Accept: 'application/json' } };
      let url = pageTargetsUrl;
      if (m.op === 'set') {
        const target = typeof m.target === 'string' ? m.target : '';
        if (!/^[a-z][a-z0-9-]{0,31}$/.test(target) || !Array.isArray(m.assigned) || m.assigned.length > 32) { refuse(400, 'invalid request'); return; }
        url += '/' + encodeURIComponent(target);
        opts.method = 'PUT';
        opts.headers['X-CSRF-Token'] = csrf();
        opts.headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify({ assigned: m.assigned });
      } else if (m.op !== 'get') { refuse(400, 'invalid request'); return; }
      try {
        const res = await fetch(url, opts);
        let data = null;
        try { data = await res.json(); } catch (_) { data = null; }
        const ok = res.ok && !!data && data.ok === true;
        if (ok) delete data.ok;
        reply({ type: 'gc-result', id: m.id, ok, status: res.status, data, error: ok ? null : ((data && (data.error || data.code)) || ('HTTP ' + res.status)) });
      } catch (_) {
        reply({ type: 'gc-result', id: m.id, ok: false, status: 0, error: 'network error' });
      }
    }

    async function call(m) {
      const method = METHODS.indexOf(String(m.method)) >= 0 ? String(m.method) : null;
      const path = String(m.path || '').replace(/^\/+/, '');
      if (!method || path.length > 1000 || !PATH_RE.test(path) || path.split('/').indexOf('..') >= 0) {
        reply({ type: 'gc-result', id: m.id, ok: false, status: 400, error: 'invalid request' });
        return;
      }
      const opts = { method, credentials: 'same-origin', headers: { Accept: 'application/json' } };
      if (method !== 'GET') {
        opts.headers['X-CSRF-Token'] = csrf();
        // Only objects/arrays travel as JSON: the host's JSON parser is strict
        // and rejects a bare null, which a call without a body used to send.
        if (m.body && typeof m.body === 'object') {
          opts.headers['Content-Type'] = 'application/json';
          opts.body = JSON.stringify(m.body);
        }
      }
      try {
        const res = await fetch(base + path, opts);
        let data = null;
        try { data = await res.json(); } catch (_) { data = null; }
        reply({ type: 'gc-result', id: m.id, ok: res.ok, status: res.status, data, error: res.ok ? null : ((data && data.error) || ('HTTP ' + res.status)) });
      } catch (_) {
        reply({ type: 'gc-result', id: m.id, ok: false, status: 0, error: 'network error' });
      }
    }

    window.addEventListener('message', (e) => {
      if (e.source !== frame.contentWindow || e.origin !== 'null') return;
      const m = e.data;
      if (!m || typeof m !== 'object') return;
      if (m.type === 'gc-call' && Number.isInteger(m.id)) call(m);
      else if (m.type === 'gc-upload' && Number.isInteger(m.id)) upload(m);
      else if (m.type === 'gc-save' && Number.isInteger(m.id)) save(m);
      else if (m.type === 'gc-scan' && Number.isInteger(m.id)) scan(m);
      else if (m.type === 'gc-pick' && Number.isInteger(m.id)) pick(m);
      else if (m.type === 'gc-open' && Number.isInteger(m.id)) openUrl(m);
      else if (m.type === 'gc-keys' && Number.isInteger(m.id)) keys(m);
      else if (m.type === 'gc-media-bytes' && Number.isInteger(m.id)) mediaBytes(m);
      else if (m.type === 'gc-open-tab' && Number.isInteger(m.id)) openTab(m);
      else if (m.type === 'gc-open-portal' && Number.isInteger(m.id)) openPortal(m);
      else if (m.type === 'gc-open-session' && Number.isInteger(m.id)) openSession(m);
      else if (m.type === 'gc-targets' && Number.isInteger(m.id)) targetOp(m);
      else if (m.type === 'gc-subscribe') setSubscribed(true);
      else if (m.type === 'gc-unsubscribe') setSubscribed(false);
      else if (m.type === 'gc-inbox-subscribe') setInbox(true);
      else if (m.type === 'gc-inbox-unsubscribe') setInbox(false);
      else if (m.type === 'gc-inbox-open') { if (inboxOn) askPage('gc:inbox-open'); }
      else if (m.type === 'gc-resize') {
        const h = Math.max(120, Math.min(20000, Number(m.height) || 0));
        frame.style.height = h + 'px';
        placeDim();
      } else if (m.type === 'gc-modal') setModal(m.open === true);
      else if (m.type === 'gc-unsaved') setUnsaved(frame, m.is === true && frame.isConnected);
      else if (m.type === 'gc-hello') {
        // a new document in the frame (first load, reload): it subscribes again when it wants events
        setUnsaved(frame, false);
        greeted = true;
        setSubscribed(false);
        setInbox(false);
        endScan();
        endPick();
        sendTheme();
        sendViewport(true);
      }
      else if (m.type === 'gc-settings') {
        // the frame's dialog (gc-modal) ends with the switch: the dim must not stay over the new tab
        if (pluginId && !base.includes('/portal/') && maySwitch(frame)) { setModal(false); openPluginTab(pluginId, 'settings'); }
      }
      else if (m.type === 'gc-linux-pairing') {
        // one fixed address of this origin (docs/feature-linux-pairing.md); nothing of the message is used
        if (remoteOn && !base.includes('/portal/') && maySwitch(frame)) { setModal(false); window.location.assign('/rechner-verbinden'); }
      }
      else if (m.type === 'gc-nav') {
        const tab = settingsPages.find((p) => typeof p === 'string' && p === m.page);
        const target = pages.find((p) => typeof p === 'string' && p === m.page);
        if (!pluginId || base.includes('/portal/')) { /* admin frames only */ }
        else if (!(tab || target) || !maySwitch(frame)) { /* no such page, or not now */ }
        else if (tab) { setModal(false); openPluginTab(pluginId, tab); }
        else window.location.assign('/plugins/' + encodeURIComponent(pluginId) + '/' + encodeURIComponent(target));
      }
      else if (m.type === 'gc-claude-code') {
        // GateControl's own page of one computer (docs/feature-mcp.md); of the message only the number of the device
        if (remoteOn && !base.includes('/portal/') && Number.isSafeInteger(m.peer) && m.peer > 0 && maySwitch(frame)) { setModal(false); window.location.assign('/settings/mcp/computers/' + m.peer); }
      }
    });
    // a document without the client of the bridge says no gc-hello: what the one before it said is over as well
    let greeted = true; // the first document may have greeted before this script ran
    frame.addEventListener('load', () => {
      // a little later: the load of a small document can be here before its gc-hello
      setTimeout(() => { if (!greeted) setUnsaved(frame, false); greeted = false; }, 100);
      setModal(false); sendTheme(); sendViewport(true);
    });
    new MutationObserver(sendTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    // A frame that loaded before this script ran sent its gc-hello and fired its load to nobody: tell it now
    // (a frame still loading drops this and gets both on its own load).
    sendTheme();
    sendViewport(true);
  }

  function init() { document.querySelectorAll('iframe[data-plugin-frame]').forEach(attach); }
  // a frame a page adds later (the settings tab's ui.settingsPage frame, public/js/plugins-page.js)
  window.GCPluginBridge = Object.freeze({ attach });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
}());
