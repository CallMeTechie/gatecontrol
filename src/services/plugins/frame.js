'use strict';

// The document a plugin page or portal tab is shown in (docs/plugins.md
// "Oberfläche"). Plugin HTML is untrusted, so it never becomes part of a
// GateControl page: it is served on its own URL with
//   * CSP `sandbox allow-scripts allow-forms` (+ the iframe's sandbox
//     attribute): an opaque origin — no cookies, no storage, no access to
//     the GateControl page or its session, even when the URL is opened
//     directly in a tab;
//   * connect-src 'none', form-action 'none': the frame cannot talk to any
//     server; it asks the parent page instead (window.GC.call → postMessage),
//     and the parent (public/js/plugin-bridge.js) calls this plugin's own
//     API with the user's session, CSRF token and rate limit.
// The host adds a small base stylesheet (aurora colours for light and dark)
// and the bridge client below; the plugin's fragment goes into <body>.
//
// Maps (plugin.json `ui.maps: true`, docs/plugins.md "Maps"), for those
// plugins' frames only:
//   * img-src <origin>/plugins/_shared/tiles/ — OpenStreetMap tiles through
//     this server (tiles.js), the frame finds the URL template in
//     window.GC.tiles. Loaded directly, OpenStreetMap answers 403: the frame
//     has an opaque origin, and Chromium sends no Referer from one, whatever
//     the Referrer-Policy says;
//   * img-src https://tile.openstreetmap.org — still allowed for plugins
//     that load the tiles directly;
//   * the host's vendored Leaflet (public/vendor/leaflet) from
//     /plugins/_shared/leaflet/{leaflet.js, leaflet.css, images/} — exactly
//     these URLs of this server's origin are allowed (script-src / style-src
//     / img-src with a path; 'self' would mean every script of the server);
//   * Referrer-Policy strict-origin-when-cross-origin: never the frame URL
//     (Chromium sends none at all from the opaque origin, see above);
//   * sandbox + allow-popups allow-popups-to-escape-sandbox: a plain
//     <a href="https://www.openstreetmap.org/…" target="_blank" rel="noopener">
//     opens in a new tab as a normal page.
//
// Profile pictures (docs/feature-avatars.md): gc.users hands out avatarUrl
// (/avatars/<id>.<ext>); every plugin frame (admin page, portal tab, wall)
// may show them — img-src <origin>/avatars/ (this origin, this path only;
// nothing else of the server). The pictures need no cookie.
//
// Media (plugin.json `media`, docs/plugins.md "Media"), for those plugins'
// frames only: img-src and media-src <origin>/plugin-media/ — the signed
// capability URLs of gc.media.url (pictures, voice messages; no cookie).
// window.GC.upload(file) hands a file to the parent page, which uploads it
// with the session (public/js/plugin-bridge.js); the parent's <iframe> gets
// allow="microphone *" for such plugins (voice recording in the portal).
// Their sandbox (CSP and <iframe> attribute alike) adds allow-downloads: a
// file that is no picture, audio or video is answered as a download
// (Content-Disposition: attachment), which a sandbox without that flag
// silently drops. Nothing else of the sandbox changes.
//
// Realtime events (permissions.events): window.GC.on('event', fn) — the
// parent page holds the plugin's event stream and passes each event on.
//
// Location (plugin.json `ui.geolocation`): the parent's <iframe> gets
// allow="geolocation *", so navigator.geolocation works in the frame — the
// browser still asks the person (for GateControl's origin). Nothing in the
// CSP or the sandbox changes; without the flag the Permissions Policy keeps
// the frame from asking at all.
//
// Camera (plugin.json `ui.camera`, since 1.188.0): the parent's <iframe> gets
// allow="camera *" (after microphone / geolocation). Chromium (Chrome, Edge,
// Android) still refuses getUserMedia in the sandboxed frame ("SecurityError:
// Invalid security origin" — the frame's origin is opaque), so the flag also
// grants GC.scanQr (below) since 1.196.0.
//
// QR codes (plugin.json `ui.scanQr`, or `ui.camera`; since 1.196.0):
// window.GC.scanQr({ hint, accept, timeout }) → { text, code }. The frame never
// gets the camera: it asks the parent page (gc-scan), and GateControl's own
// page (its origin, a secure context) opens its camera dialog
// (public/js/qr-scan.js), reads the code there and answers only the text.
// The frame document has GC.scanQr only for such plugins (scanQrOf), and the
// parent only takes the request from an <iframe data-plugin-scanqr> — an
// attribute the server renders, which the frame cannot set.
//
// People and groups (plugin.json `permissions.groups`): window.GC.pickPrincipals({
// groups, users, multiple, title }) → [{ type: 'group'|'user', id, label }] |
// null. The frame never gets a list of people: it asks the parent page
// (gc-pick), which opens GateControl's own picker (public/js/principal-picker.js)
// with what the viewer may see (admins: every group and person; portal: the
// groups by name and the viewer), and answers only the chosen entries. The
// frame document has GC.pickPrincipals only for such plugins
// (pickPrincipalsOf), and the parent only takes the request from an
// <iframe data-plugin-groups> — an attribute the server renders.
//
// Keys (since 1.211.0): window.GC.keys.get / put / remove — WebCrypto keys the
// parent page keeps in its own IndexedDB (the frame's opaque origin has no
// storage), per plugin and name, e.g. an end-to-end encryption's device key.
// Only CryptoKey objects (or { publicKey, privateKey } of them) travel; a
// secret or private key only when not extractable, so neither the parent nor
// the frame can ever read its bytes.
//
// Media bytes (since 1.211.0): window.GC.mediaBytes(url, { start, end }) — the
// parent fetches one of the plugin's own /plugin-media/<token> URLs (a range,
// ≤ 16 MiB a call) and hands the bytes over (connect-src 'none' keeps the frame
// from fetching), e.g. to decrypt a file in the frame.
//
// Tabs (since 1.211.0): window.GC.openTab(url) — the parent opens one of the
// plugin's public endpoints (/plugin-public/<id>/…, publicEndpoints.js) in a
// new tab, only during a click (the sandbox allows no popups).
//
// Portal tabs (since 1.254.0, portal frames only): window.GC.openPortal({ plugin,
// query }) — the parent opens another plugin's portal tab with a short query
// (the address of a direct link, "/portal?<key>=<value>#plg-<id>"), only during
// a click, e.g. a to-do of Mail in the Notizen hub opening its mail.
//
// Zugriffsziele (plugin.json `permissions.network.assignTargets`, admin frames only, since
// 1.324.0): window.GC.targets.get() → { targets, routes, peers } and
// GC.targets.set(id, assigned) → { assigned } — the plugin's own declared home targets, the same
// choices and checks as Einstellungen › Plugins › <plugin> › Zugriffsziele. The parent page
// (plugin-bridge.js) calls the admin API (…/plugins/<id>/page-targets) with the administrator's
// session and CSRF token, only for an <iframe data-plugin-targets> — an attribute the server
// renders on the admin pages only; the frame document has GC.targets only for such plugins in
// admin frames (assignTargetsOf).
//
// Inbox (plugin.json `ui.inbox`, portal frames only): window.GC.inbox.on(fn)
// gets { available, unread, latest: { title, createdAt, priority } | null }
// of the viewer's own notification inbox — the portal page's own state
// (public/js/portal.js), handed on by the parent (plugin-bridge.js): never
// another person's inbox, never bodies or data of the notifications, and no
// way to change anything there. GC.inbox.open() asks the portal to show its
// own inbox (#mitteilungen). Frames of other plugins, the admin pages and a
// portal without the notification center get { available: false }.

const OSM_TILES = 'https://tile.openstreetmap.org';
const SHARED_LEAFLET = '/plugins/_shared/leaflet/';
const SHARED_TILES = '/plugins/_shared/tiles/';
const AVATARS = '/avatars/';
const PLUGIN_MEDIA = '/plugin-media/';
const CAMERA_MEDIA = '/camera-media/';
// the live player of the cameras (MSE for browsers without HLS — Firefox, Chrome/Edge on the PC)
const SHARED_CAMERA_PLAYER = '/plugins/_shared/camera-player/camera-player.js';
const SANDBOX = 'sandbox allow-scripts allow-forms';
const SANDBOX_MAPS = SANDBOX + ' allow-popups allow-popups-to-escape-sandbox';
const SANDBOX_DOWNLOADS = ' allow-downloads';

/** The CSP sandbox directive: the base flags, + popups for maps, + downloads for media. */
function sandboxOf(maps, media) { return (maps ? SANDBOX_MAPS : SANDBOX) + (media ? SANDBOX_DOWNLOADS : ''); }

function directives({ script = [], style = [], img = [], media = [], connect = [], sandbox = SANDBOX } = {}) {
  return [
    "default-src 'none'",
    ["script-src 'unsafe-inline'", ...script].join(' '),
    ["style-src 'unsafe-inline'", ...style].join(' '),
    ['img-src data:', ...img].join(' '),
    ...(media.length ? [['media-src', ...media].join(' ')] : []),
    'font-src data:',
    connect.length ? ['connect-src', ...connect].join(' ') : "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'self'",
    sandbox,
  ].join('; ');
}

const CSP = directives();

// "https://gc.example.com[:port]" of the request that loads the frame, or
// null when the Host header is not a plain host[:port] (then the frame gets
// the direct tiles but no shared Leaflet and no tile relay). The value goes
// into a header: nothing but host characters passes.
const HOST_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,62})(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}))*|\[[0-9A-Fa-f:.]{2,45}\])(?::\d{1,5})?$/;
function originOf(req) {
  const proto = req && (req.protocol === 'https' ? 'https' : (req.protocol === 'http' ? 'http' : null));
  const host = req && typeof req.get === 'function' ? req.get('host') : null;
  return proto && typeof host === 'string' && host.length <= 260 && HOST_RE.test(host) ? `${proto}://${host.toLowerCase()}` : null;
}

/**
 * The frame CSP: the base one, with maps for a `ui.maps` plugin, with the
 * profile pictures of this origin (`avatars` + a known `origin`), with the
 * plugin media of this origin (`media` + a known `origin`).
 */
function cspFor({ maps = false, origin = null, avatars = false, media = false, cameras = false } = {}) {
  // Kameras im Heimnetz (permissions.cameras, phase 3c step 4): pictures, live video and clips of
  // /camera-media/<token>/… of this origin (services/homeCameras.js — the token is the permission)
  const camSrc = cameras && origin ? [origin + CAMERA_MEDIA] : [];
  const mediaSrc = [...(media && origin ? [origin + PLUGIN_MEDIA] : []), ...camSrc];
  const pics = [...(avatars && origin ? [origin + AVATARS] : []), ...mediaSrc];
  // the live player: its script, fetch of /camera-media/ (live.mp4 for MSE) and the blob: of the MediaSource
  const camScript = camSrc.length ? [origin + SHARED_CAMERA_PLAYER] : [];
  const camMedia = camSrc.length ? [...mediaSrc, 'blob:'] : mediaSrc;
  if (!maps) return pics.length || media ? directives({ script: camScript, img: pics, media: camMedia, connect: camSrc, sandbox: sandboxOf(false, media) }) : CSP;
  const base = origin ? origin + SHARED_LEAFLET : null;
  return directives({
    script: [...(base ? [base + 'leaflet.js'] : []), ...camScript],
    style: base ? [base + 'leaflet.css'] : [],
    img: [OSM_TILES, ...(base ? [base + 'images/', origin + SHARED_TILES] : []), ...pics],
    media: camMedia,
    connect: camSrc,
    sandbox: sandboxOf(true, media),
  });
}

/**
 * The allow attribute of the <iframe> showing a plugin frame: microphone for a
 * `media` plugin, geolocation for `ui.geolocation`, camera for `ui.camera`
 * ('' when none — then the iframe gets no allow attribute).
 */
function allowAttr({ media = false, geolocation = false, camera = false, fullscreen = false } = {}) {
  // fullscreen: permissions.cameras (phase 3c step 4) — "Vollbild" of a live picture or clip; also a plugin whose
  // media may be videos (fullscreenOf)
  return [media && 'microphone *', geolocation && 'geolocation *', camera && 'camera *', fullscreen && 'fullscreen *'].filter(Boolean).join('; ');
}

/**
 * May the plugin's frames go full screen (<iframe allow="fullscreen *">)? permissions.cameras (live pictures, clips),
 * and a plugin whose `media.types` take videos (a `video/…` type, `video/*` or every type): a <video> of its own
 * media URLs plays in full screen (Drive's viewer, a messenger's video).
 */
function fullscreenOf(manifest) {
  const m = manifest || {};
  if (m.permissions && m.permissions.cameras) return true;
  const types = m.media && Array.isArray(m.media.types) ? m.media.types : [];
  return types.some((t) => typeof t === 'string' && (t === '*/*' || /^video\//i.test(t)));
}

/** May the plugin's frames open a cloud connection in the page (GC.openUrl)? permissions.cloudImport. */
function openUrlOf(manifest) {
  return !!(manifest && manifest.permissions && manifest.permissions.cloudImport);
}

/** May the plugin's frames open a session page of gc.remote (GC.openSession)? permissions.remote. */
function openSessionOf(manifest) {
  return !!(manifest && manifest.permissions && manifest.permissions.remote === true);
}

/** May the plugin's frames read QR codes through the page (GC.scanQr)? `ui.scanQr`, or the older `ui.camera`. */
function scanQrOf(manifest) {
  const ui = manifest && manifest.ui;
  return !!(ui && (ui.scanQr === true || ui.camera === true));
}

/** May the plugin's frames open the picker for groups and people (GC.pickPrincipals)? `permissions.groups`. */
function pickPrincipalsOf(manifest) {
  const g = manifest && manifest.permissions && manifest.permissions.groups;
  return g === 'read' || g === 'manage';
}

/** May the plugin's admin frames assign its declared home targets (GC.targets)? permissions.network.assignTargets. */
function assignTargetsOf(manifest) {
  const n = manifest && manifest.permissions && manifest.permissions.network;
  return !!(n && !Array.isArray(n) && n.assignTargets === true);
}

/** sandbox attribute of the <iframe> showing a plugin frame (`media`: a plugin declaring media). */
function sandboxAttr(maps, media = false) { return sandboxOf(maps, media).replace(/^sandbox /, ''); }

const BASE_CSS = `
:root{color-scheme:dark;--bg:#0a0e14;--surface:#111a24;--surface-2:#0f1720;--line:rgba(255,255,255,.08);--line-2:rgba(255,255,255,.14);
--text:#e9eff6;--muted:#9aaabb;--accent:#34dcc6;--accent-soft:rgba(52,220,198,.12);--good:#4ade80;--warn:#f5c451;--crit:#ff8585;
--btn-bg:linear-gradient(145deg,#34dcc6,#1f9c8e);--btn-text:#04201d;--radius:14px;
--font:"Hanken Grotesk",system-ui,-apple-system,"Segoe UI",sans-serif;--mono:"JetBrains Mono",ui-monospace,monospace}
:root[data-theme="light"]{color-scheme:light;--bg:#f3efe6;--surface:#fffdf8;--surface-2:#f6f1e7;--line:rgba(60,45,25,.10);--line-2:rgba(60,45,25,.18);
--text:#2c2720;--muted:#6e6456;--accent:#0b7d70;--accent-soft:rgba(14,155,138,.10);--good:#0f7a41;--warn:#8a5f10;--crit:#b52f2f;
--btn-bg:#0b7d70;--btn-text:#fff}
*{box-sizing:border-box}
html,body{margin:0;background:transparent;color:var(--text);font:14px/1.5 var(--font)}
a{color:var(--accent)}
h1,h2,h3{margin:0 0 .5em;line-height:1.2}
.card{background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);padding:16px}
.muted{color:var(--muted)}
button,.btn{display:inline-flex;align-items:center;gap:6px;min-height:38px;padding:0 14px;border-radius:10px;border:1px solid var(--line-2);
background:transparent;color:var(--text);font:600 13px var(--font);cursor:pointer}
button.primary,.btn.primary{background:var(--btn-bg);color:var(--btn-text);border:0}
input,select,textarea{min-height:38px;padding:0 10px;border-radius:10px;border:1px solid var(--line-2);background:var(--surface-2);color:var(--text);font:14px var(--font)}
table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:8px;border-bottom:1px solid var(--line)}
`;

// Runs inside the sandboxed frame. Talks to window.parent only.
const BRIDGE_CLIENT = `(function(){
  var seq = 0, pending = {}, listeners = [], inboxListeners = [], inboxLast = null, viewport = null;
  // This script can be faster than the page around the frame: a message sent before plugin-bridge.js listens is lost.
  // Only gc-hello goes out at once; the rest waits for the first message of the bridge (it answers gc-hello and greets
  // the frames that were there before it with gc-theme), then it is sent, once and in order.
  var waiting = [], unsavedNow = false;
  function send(msg){ try { window.parent.postMessage(msg, '*'); } catch (e) { /* no parent */ } }
  function post(msg){ if (waiting) waiting.push(msg); else send(msg); }
  window.addEventListener('message', function (e) {
    if (e.source !== window.parent) return;
    var m = e.data;
    if (!m || typeof m !== 'object') return;
    if (waiting && typeof m.type === 'string' && m.type.indexOf('gc-') === 0) {
      var early = waiting;
      waiting = null;
      for (var w = 0; w < early.length; w++) send(early[w]);
    }
    if (m.type === 'gc-result' && pending[m.id]) {
      var p = pending[m.id]; delete pending[m.id];
      if (p.timer) clearTimeout(p.timer);
      if (m.ok) p.resolve(m.data); else p.reject(Object.assign(new Error(m.error || 'request failed'), { status: m.status, data: m.data }));
    } else if (m.type === 'gc-upload-progress' && pending[m.id] && pending[m.id].progress) {
      try { pending[m.id].progress({ loaded: Number(m.loaded) || 0, total: Number(m.total) || 0 }); } catch (e) { /* the plugin's callback */ }
    } else if (m.type === 'gc-event' && m.event && typeof m.event === 'object') {
      for (var i = 0; i < listeners.length; i++) { try { listeners[i](m.event); } catch (e) { /* the plugin's listener */ } }
    } else if (m.type === 'gc-inbox' && m.inbox && typeof m.inbox === 'object') {
      inboxLast = m.inbox;
      var ls = inboxListeners.slice();
      for (var k = 0; k < ls.length; k++) { try { ls[k](m.inbox); } catch (e) { /* the plugin's listener */ } }
    } else if (m.type === 'gc-unsaved-ask') {
      // the frame has loaded and the page has forgotten what was open: say it again
      if (unsavedNow) send({ type: 'gc-unsaved', is: true });
    } else if (m.type === 'gc-theme') {
      document.documentElement.setAttribute('data-theme', m.theme === 'light' ? 'light' : 'dark');
    } else if (m.type === 'gc-viewport') {
      // since 1.199.0: the height this frame can take without the page scrolling
      var vh = Math.floor(Number(m.height)), vw = Math.floor(Number(m.width));
      if (!(vh >= 200 && vh <= 20000)) return;
      viewport = Object.freeze({ height: vh, width: vw >= 0 && vw <= 20000 ? vw : 0 });
      document.documentElement.style.setProperty('--gc-viewport-height', vh + 'px');
      try { window.dispatchEvent(new CustomEvent('gc:viewport', { detail: viewport })); } catch (e) { /* old browsers */ }
    }
  });
  function call(method, path, body) {
    return new Promise(function (resolve, reject) {
      var id = ++seq;
      pending[id] = { resolve: resolve, reject: reject };
      post({ type: 'gc-call', id: id, method: String(method || 'GET').toUpperCase(), path: String(path || ''), body: body === undefined ? null : body });
      setTimeout(function () { if (pending[id]) { delete pending[id]; reject(new Error('timeout')); } }, 60000);
    });
  }
  // plugin.json media: the parent page uploads the file with the session → { mediaId, mime, bytes }
  function upload(file, opts) {
    return new Promise(function (resolve, reject) {
      if (typeof Blob === 'undefined' || !(file instanceof Blob)) { reject(new Error('GC.upload needs a File or Blob')); return; }
      var id = ++seq;
      var progress = opts && typeof opts.onProgress === 'function' ? opts.onProgress : null;
      pending[id] = { resolve: resolve, reject: reject, progress: progress };
      pending[id].timer = setTimeout(function () { if (pending[id]) { delete pending[id]; reject(new Error('timeout')); } }, 15 * 60000);
      post({ type: 'gc-upload', id: id, file: file, mime: String(file.type || ''), progress: !!progress });
    });
  }
  // since 1.186.0: hand a file (Blob) to the page, which offers it as a download → { ok: true }
  function saveFile(file, name) {
    return new Promise(function (resolve, reject) {
      if (typeof Blob === 'undefined' || !(file instanceof Blob)) { reject(new Error('GC.saveFile needs a Blob')); return; }
      var id = ++seq;
      pending[id] = { resolve: resolve, reject: reject };
      pending[id].timer = setTimeout(function () { if (pending[id]) { delete pending[id]; reject(new Error('timeout')); } }, 60000);
      post({ type: 'gc-save', id: id, file: file, name: String(name == null ? '' : name) });
    });
  }
  // ui.scanQr (since 1.196.0): GateControl's page reads a QR code with its camera → { text, code }.
  // Never rejects: text is the code's content, or null with a code (cancelled, timeout, denied, …).
  function scanQr(opts) {
    return new Promise(function (resolve) {
      var o = opts && typeof opts === 'object' ? opts : {};
      var accept = o.accept == null ? [] : (Array.isArray(o.accept) ? o.accept : [o.accept]);
      var id = ++seq;
      var done = function (d) { resolve({ text: d && typeof d.text === 'string' ? d.text : null, code: d && d.code ? String(d.code) : (d && typeof d.text === 'string' ? null : 'failed') }); };
      pending[id] = { resolve: done, reject: function (e) { done({ code: (e && e.data && e.data.code) || 'failed' }); } };
      pending[id].timer = setTimeout(function () { if (pending[id]) { delete pending[id]; done({ code: 'timeout' }); } }, 11 * 60000);
      post({ type: 'gc-scan', id: id, hint: o.hint == null ? '' : String(o.hint), accept: accept.map(function (a) { return String(a); }), timeout: Number(o.timeout) || 0 });
    });
  }
  // permissions.groups: GateControl's picker for groups and people → [{ type, id, label }] | null (cancelled).
  // Never rejects.
  function pickPrincipals(opts) {
    return new Promise(function (resolve) {
      var o = opts && typeof opts === 'object' ? opts : {};
      var id = ++seq;
      var done = function (d) { resolve(Array.isArray(d) ? d : null); };
      pending[id] = { resolve: done, reject: function () { done(null); } };
      pending[id].timer = setTimeout(function () { if (pending[id]) { delete pending[id]; done(null); } }, 30 * 60000);
      post({ type: 'gc-pick', id: id, groups: o.groups !== false, users: o.users === true, multiple: o.multiple === true,
        title: o.title == null ? '' : String(o.title).slice(0, 120) });
    });
  }
  // permissions.cloudImport: open the address of gc.cloud.connectUrl in this tab (the page checks it:
  // <GC_BASE_URL>/oauth/cloud/start?flow=… only) → { ok: true }; rejects anything else
  function openUrl(url) {
    return new Promise(function (resolve, reject) {
      var id = ++seq;
      pending[id] = { resolve: resolve, reject: reject };
      pending[id].timer = setTimeout(function () { if (pending[id]) { delete pending[id]; reject(new Error('timeout')); } }, 10000);
      post({ type: 'gc-open', id: id, url: String(url == null ? '' : url) });
    });
  }
  // since 1.211.0: keys of WebCrypto (CryptoKey, or { publicKey, privateKey }) kept by the parent page in its own
  // IndexedDB, per plugin and name — the frame has no storage of its own. Secret and private keys only when not
  // extractable. get(name) → the key | null; put(name, key) → true; remove(name) → boolean
  function keyOp(op, name, value) {
    return new Promise(function (resolve, reject) {
      var id = ++seq;
      pending[id] = { resolve: resolve, reject: reject };
      pending[id].timer = setTimeout(function () { if (pending[id]) { delete pending[id]; reject(new Error('timeout')); } }, 30000);
      post({ type: 'gc-keys', id: id, op: op, name: String(name == null ? '' : name), value: value === undefined ? null : value });
    });
  }
  var keys = Object.freeze({
    get: function (name) { return keyOp('get', name); },
    put: function (name, key) { return keyOp('put', name, key); },
    remove: function (name) { return keyOp('remove', name); }
  });
  // since 1.211.0: the bytes of one of the plugin's media URLs (/plugin-media/<token>, gc.media.url), fetched by the
  // parent page — opts { start, end } (a range, ≤ 16 MiB) → { data: ArrayBuffer, start, end, total }
  function mediaBytes(url, opts) {
    return new Promise(function (resolve, reject) {
      var o = opts && typeof opts === 'object' ? opts : {};
      var id = ++seq;
      pending[id] = { resolve: resolve, reject: reject };
      pending[id].timer = setTimeout(function () { if (pending[id]) { delete pending[id]; reject(new Error('timeout')); } }, 5 * 60000);
      post({ type: 'gc-media-bytes', id: id, url: String(url || ''), start: o.start == null ? null : Number(o.start), end: o.end == null ? null : Number(o.end) });
    });
  }
  // since 1.211.0: open one of the plugin's public endpoints (/plugin-public/<id>/…) in a new tab — call it in a click
  // → { ok: true } | { ok: false, code: 'no_gesture' | 'invalid' }
  function openTab(url) {
    return new Promise(function (resolve) {
      var id = ++seq;
      var done = function (d) { resolve(d && typeof d === 'object' ? d : { ok: false, code: 'failed' }); };
      pending[id] = { resolve: done, reject: function (e) { done({ ok: false, code: (e && e.data && e.data.code) || 'failed' }); } };
      pending[id].timer = setTimeout(function () { if (pending[id]) { delete pending[id]; done({ ok: false, code: 'timeout' }); } }, 30000);
      post({ type: 'gc-open-tab', id: id, url: String(url || '') });
    });
  }
  // permissions.remote (gc.remote version 1): open the session page of a ticket of gc.remote.session (its ref)
  // in a new tab — the page belongs to GateControl, not to this frame. Call it in a click
  // → { ok: true } | { ok: false, code: 'no_gesture' | 'invalid' | 'not_allowed' }
  function openSession(ref) {
    return new Promise(function (resolve) {
      var id = ++seq;
      var done = function (d) { resolve(d && typeof d === 'object' ? d : { ok: false, code: 'failed' }); };
      pending[id] = { resolve: done, reject: function (e) { done({ ok: false, code: (e && e.data && e.data.code) || 'failed' }); } };
      pending[id].timer = setTimeout(function () { if (pending[id]) { delete pending[id]; done({ ok: false, code: 'timeout' }); } }, 30000);
      post({ type: 'gc-open-session', id: id, ref: String(ref == null ? '' : ref) });
    });
  }
  function openPortal(o) {
    return new Promise(function (resolve) {
      var id = ++seq;
      var done = function (d) { resolve(d && typeof d === 'object' ? d : { ok: false, code: 'failed' }); };
      var t = o && typeof o === 'object' ? o : {};
      var query = t.query && typeof t.query === 'object' ? t.query : {};
      pending[id] = { resolve: done, reject: function (e) { done({ ok: false, code: (e && e.data && e.data.code) || 'failed' }); } };
      pending[id].timer = setTimeout(function () { if (pending[id]) { delete pending[id]; done({ ok: false, code: 'timeout' }); } }, 30000);
      try { query = JSON.parse(JSON.stringify(query)); } catch (_) { query = null; }
      post({ type: 'gc-open-portal', id: id, plugin: String(t.plugin || ''), query: query });
    });
  }
  // permissions.events: realtime events of the plugin ({ plugin, type, data })
  function on(name, fn) {
    if (name !== 'event' || typeof fn !== 'function') return;
    if (listeners.indexOf(fn) < 0) listeners.push(fn);
    if (listeners.length === 1) post({ type: 'gc-subscribe' });
  }
  function off(name, fn) {
    var i = listeners.indexOf(fn);
    if (name === 'event' && i >= 0) listeners.splice(i, 1);
    if (name === 'event' && i >= 0 && !listeners.length) post({ type: 'gc-unsubscribe' });
  }
  // ui.inbox: the viewer's inbox summary ({ available, unread, latest }) and a way to open it
  var inbox = Object.freeze({
    on: function (fn) {
      if (typeof fn !== 'function' || inboxListeners.indexOf(fn) >= 0) return;
      inboxListeners.push(fn);
      if (inboxListeners.length === 1) post({ type: 'gc-inbox-subscribe' });
      else if (inboxLast) { var last = inboxLast; setTimeout(function () { try { fn(last); } catch (e) { /* the plugin's listener */ } }, 0); }
    },
    off: function (fn) {
      var i = inboxListeners.indexOf(fn);
      if (i < 0) return;
      inboxListeners.splice(i, 1);
      if (!inboxListeners.length) { inboxLast = null; post({ type: 'gc-inbox-unsubscribe' }); }
    },
    open: function () { post({ type: 'gc-inbox-open' }); }
  });
  // Height of the frame content: the document's own height (scrollHeight is
  // never below the frame's current height, so the frame could not shrink
  // again), plus fixed elements (a plugin's own dialogs), which count towards
  // neither: an open dialog taller than the page would be cut off by the frame.
  // A visible fixed element covering the frame is a dialog backdrop: the
  // parent then dims its own page around the frame (gc-modal).
  var modal = false;
  function height() {
    var h = document.documentElement.offsetHeight;
    var m = false;
    var all = document.body ? document.body.querySelectorAll('*') : [];
    for (var i = 0; i < all.length; i++) {
      var el = all[i], cs = window.getComputedStyle(el);
      if (cs.position !== 'fixed' || cs.display === 'none' || cs.visibility === 'hidden') continue;
      var r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      h = Math.max(h, Math.max(0, r.top) + el.scrollHeight);
      if (r.width >= window.innerWidth * 0.9 && r.height >= window.innerHeight * 0.9) m = true;
    }
    modal = m;
    return Math.ceil(h);
  }
  var queued = false, last = -1, lastModal = false;
  function size() {
    if (queued) return;
    queued = true;
    (window.requestAnimationFrame || setTimeout)(function () {
      queued = false;
      var h = height();
      if (h !== last) { last = h; post({ type: 'gc-resize', height: h }); }
      if (modal !== lastModal) { lastModal = modal; post({ type: 'gc-modal', open: modal }); }
    });
  }
  // permissions.network.assignTargets (since 1.324.0, admin frames only): the plugin's declared home targets.
  // get() → { targets: [{ id, label, protocols, multiple, assigned: [{ index, kind, …, display }] }], routes, peers };
  // set(id, assigned) replaces the list of target id → { assigned } (routes and peers; an address only as assigned)
  function targetOp(op, target, assigned) {
    return new Promise(function (resolve, reject) {
      var id = ++seq;
      pending[id] = { resolve: resolve, reject: reject };
      pending[id].timer = setTimeout(function () { if (pending[id]) { delete pending[id]; reject(new Error('timeout')); } }, 60000);
      post({ type: 'gc-targets', id: id, op: op, target: String(target == null ? '' : target), assigned: assigned === undefined ? null : assigned });
    });
  }
  var targetsApi = Object.freeze({
    get: function () { return targetOp('get'); },
    set: function (target, assigned) { return targetOp('set', target, assigned); }
  });
  var api = {
    call: call,
    get: function (p) { return call('GET', p); },
    post: function (p, b) { return call('POST', p, b); },
    put: function (p, b) { return call('PUT', p, b); },
    del: function (p) { return call('DELETE', p); },
    navigate: function (page) { post({ type: 'gc-nav', page: String(page || '') }); },
    // since 1.185.0: the plugin's settings (Einstellungen › Plugins › <plugin> › Einstellungen); admin pages only
    openSettings: function () { post({ type: 'gc-settings' }); },
    // the page „Rechner verbinden“ of GateControl (permissions.remote, admin pages only): nothing goes along, the code is typed there
    openLinuxPairing: function () { post({ type: 'gc-linux-pairing' }); },
    // GateControl's page „Claude Code“ of a computer (permissions.remote, admin pages only): only the number of the device goes along
    openClaudeCode: function (peerId) { post({ type: 'gc-claude-code', peer: Number(peerId) }); },
    upload: upload,
    saveFile: saveFile,
    keys: keys,
    mediaBytes: mediaBytes,
    openTab: openTab,
    openPortal: openPortal,
    on: on,
    off: off,
    inbox: inbox,
    // something typed here is not saved (true) / nothing any more (false): the page around the frame asks before somebody leaves it
    unsaved: function (is) { var v = is === true; if (v !== unsavedNow) { unsavedNow = v; post({ type: 'gc-unsaved', is: v }); } },
    lang: document.documentElement.lang || 'de',
    // since 1.199.0: { height, width } — what the frame can take without the page scrolling (null until known)
    get viewport() { return viewport; },
    tiles: /*GC_TILES*/null
  };
  if (/*GC_SCANQR*/false) api.scanQr = scanQr;
  if (/*GC_PICK*/false) api.pickPrincipals = pickPrincipals;
  if (/*GC_OPENURL*/false) api.openUrl = openUrl;
  if (/*GC_SESSION*/false) api.openSession = openSession;
  if (/*GC_TARGETS*/false) api.targets = targetsApi;
  window.GC = Object.freeze(api);
  if (window.ResizeObserver) new ResizeObserver(size).observe(document.documentElement);
  // a dialog shown or hidden changes no document size: watch the DOM as well
  if (window.MutationObserver) new MutationObserver(size).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden', 'class', 'style', 'open'] });
  window.addEventListener('load', size);
  send({ type: 'gc-hello' });
})();`;

function escAttr(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const REFERRER = 'no-referrer';
const REFERRER_MAPS = 'strict-origin-when-cross-origin';

// window.GC.tiles of a maps frame: the tile relay's URL template (tiles.js
// template(): a path of this server). Nothing but path characters passes, so
// it is safe inside the script.
const TILES_RE = /^\/plugins\/_shared\/tiles\/[A-Za-z0-9._-]+\/\{z\}\/\{x\}\/\{y\}\.png$/;

/**
 * The full frame document around a plugin fragment. `tiles` (maps frames
 * only) becomes window.GC.tiles, otherwise GC.tiles is null; `scanQr`
 * (scanQrOf the plugin) gives the frame window.GC.scanQr, `pickPrincipals`
 * (pickPrincipalsOf) window.GC.pickPrincipals, `openUrl` (permissions.cloudImport,
 * openUrlOf) window.GC.openUrl, `openSession` (permissions.remote, openSessionOf) window.GC.openSession,
 * `targets` (permissions.network.assignTargets, assignTargetsOf; admin frames only) window.GC.targets.
 */
function document({ html, lang, maps = false, tiles = null, scanQr = false, pickPrincipals = false, openUrl = false, openSession = false, targets = false }) {
  const l = lang === 'en' ? 'en' : 'de';
  const t = maps && typeof tiles === 'string' && TILES_RE.test(tiles) ? JSON.stringify(tiles) : 'null';
  const client = BRIDGE_CLIENT.replace('/*GC_TILES*/null', () => t).replace('/*GC_SCANQR*/false', scanQr === true ? 'true' : 'false')
    .replace('/*GC_PICK*/false', pickPrincipals === true ? 'true' : 'false').replace('/*GC_OPENURL*/false', openUrl === true ? 'true' : 'false')
    .replace('/*GC_SESSION*/false', openSession === true ? 'true' : 'false').replace('/*GC_TARGETS*/false', targets === true ? 'true' : 'false');
  return '<!doctype html>\n<html lang="' + escAttr(l) + '" data-theme="dark"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="' + (maps ? REFERRER_MAPS : REFERRER) + '">'
    + '<style>' + BASE_CSS + '</style><script>' + client + '</script></head><body>'
    + String(html || '') + '</body></html>';
}

/**
 * Headers of a frame response. `opts.maps` (plugin with ui.maps) with
 * `opts.origin` (originOf(req)) relaxes the CSP for the map, `opts.avatars`
 * with `opts.origin` allows the profile pictures, `opts.media` with
 * `opts.origin` the plugin's media URLs, see above.
 */
function headers(res, opts = {}) {
  res.set('Content-Security-Policy', cspFor(opts));
  res.set('Cache-Control', 'no-store');
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', opts.maps ? REFERRER_MAPS : REFERRER);
  res.set('X-Frame-Options', 'SAMEORIGIN');
  res.type('html');
}

module.exports = { CSP, cspFor, originOf, sandboxAttr, allowAttr, fullscreenOf, scanQrOf, pickPrincipalsOf, openUrlOf, openSessionOf, assignTargetsOf, document, headers, escAttr, OSM_TILES, SHARED_LEAFLET, SHARED_TILES, AVATARS, PLUGIN_MEDIA, CAMERA_MEDIA };
