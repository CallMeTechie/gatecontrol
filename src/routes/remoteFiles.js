'use strict';

/**
 * The file area of an SSH session, behind the page (public/js/remote-files.js, docs/feature-ssh-files.md), mounted
 * by routes/remoteSession.js below the address of the ticket, and for the apps by routes/api/client/remoteFiles.js.
 *
 *   POST  <base>/do                 { op, … } → the operations below, JSON in and out
 *                                   as: 'root' → „Als Administrator“; the same as ?as=root below
 *   PUT   <base>/upload/:id?at=     one part of an upload, the raw bytes (≤ 8 MiB)
 *   GET   <base>/download/:key      one file or a ZIP, always as a download; the key from op download or zip, good once
 *
 * What a caller has to do before it is mounted is in the contract („Pflichten“); handlers() refuses to start without
 * a check of the request (CSRF) and without knowing who asks.
 *
 * What comes from the device is never shown as a page: a download is an attachment of unknown type in a sandbox.
 * The text of a device's error goes nowhere; a refusal is a code.
 */

const logger = require('../utils/logger');
const { SftpError } = require('../services/remote/files/sftp');
const { show } = require('../services/remote/files/workspace');

const STATUS = new Map(Object.entries({
  invalid: 400, source: 400, too_large: 413, offset: 409, exists: 409, is_folder: 409, busy: 429, not_found: 404, not_file: 409, no_place: 409, is_link: 409, special: 409, login: 409, no_rights: 409, partly: 409, no_text: 409, zip_slow: 409, zip_large: 413, stale: 409, keeps_owner: 409, stopped: 409, into_itself: 409, same_place: 409, too_many: 409, changed: 409, denied: 403, read_only: 403, system: 409,
  in_trash: 409, mounted: 409, moved: 409, idle: 409, no_trash: 409, no_own_trash: 409, account_lost: 409, account_unclear: 409, account_none: 409, account_trash: 409, no_space: 507, size: 409, unsupported: 409, failure: 409, no_sftp: 409, exec_refused: 409, exec_failed: 409, ended: 410, timeout: 504, closed: 502, protocol: 502, short: 502,
  // „Als Administrator“ (open.js, tries.js)
  sudo_off: 403, password_needed: 409, password_wrong: 403, account_locked: 403, sudo_wait: 429, second_factor: 409, no_sudo: 403, sudo_limited: 403, sudo_tty: 409, sudo_missing: 409, sudo_failed: 502, root_over: 409,
  areas: 429, limit: 429, offline: 502,
  // connectSsh, secretOf (term.js)
  auth_failed: 502, unreachable: 502, host_key_mismatch: 409, host_key_unpinned: 409, key_unreadable: 409, credential_unreadable: 409, credential_not_found: 409, credential_required: 409,
}));

// these are asked of the area itself, never „as root“
const PLAIN = new Set(['start', 'root_on', 'root_off', 'bye']);
const OPS = new Map(Object.entries({
  start: (w) => w.start(),
  root_on: (w, b, password) => {
    if (password != null && typeof password !== 'string') throw new SftpError('invalid');
    return w.rootOn(password == null ? null : password);
  },
  root_off: (w) => w.rootOff(),
  bye: (w) => { if (w.bye) w.bye(); return {}; }, // the page is closed (remoteSession.js)
  list: async (w, b) => { const r = await w.list(b.dir); w.sweep(b.dir); return r; },
  find: (w, b) => w.find(b.dir, b.text, b.hidden === true),
  find_go: (w, b) => w.findGo(b.search),
  find_stop: (w, b) => w.findStop(b.search),
  rights: (w, b) => w.rights(b.dir, b.id),
  chmod: (w, b) => w.chmod(b.dir, b.id, b.mode, b.seen, { confirm: typeof b.confirm === 'string' ? b.confirm : null, special: b.special === true, login: b.login === true }),
  mkdir: (w, b) => w.mkdir(b.dir, b.name),
  folders: (w, b) => w.folders(b.dir, b.names, b.owner),
  rename: (w, b) => w.rename(b.dir, b.id, b.name, typeof b.confirm === 'string' ? b.confirm : null),
  remove: (w, b) => w.remove(b.dir, b.ids, { forever: b.forever === true, confirm: typeof b.confirm === 'string' ? b.confirm : null }),
  paste: (w, b) => w.paste(b.dir, b.ids, b.to, { move: b.move === true, taken: ['both', 'replace', 'skip'].includes(b.taken) ? b.taken : 'ask', confirm: typeof b.confirm === 'string' ? b.confirm : null }),
  paste_go: (w, b) => w.pasteGo(b.job, b.answer && typeof b.answer === 'object' ? { taken: b.answer.taken, all: b.answer.all } : null),
  paste_stop: (w, b) => w.pasteStop(b.job),
  has_bin: (w, b) => w.hasBin(b.dir),
  bin: (w, b) => w.bin(b.dir),
  bin_do: (w, b) => w.binDo(b.dir, b.what, b.ids),
  download: (w, b) => w.downloadAsk(b.dir, b.id, b.view === true),
  zip: (w, b) => w.zipAsk(b.dir, b.ids, { seen: b.seen, to: b.to, lang: b.lang }),
  text: (w, b) => w.text(b.dir, b.id),
  upload: (w, b) => w.uploadStart(b.dir, b.name, b.size, ['both', 'replace'].includes(b.taken) ? b.taken : 'ask', b.owner, { id: b.id == null ? null : b.id, stamp: b.stamp == null ? null : b.stamp, rights: b.rights == null ? null : b.rights }),
  upload_finish: (w, b) => w.uploadFinish(b.upload, b.stamp == null ? null : b.stamp),
  upload_cancel: (w, b) => w.uploadCancel(b.upload),
}));

function refuse(req, res, e) {
  if (res.headersSent) { res.destroy(); return; }
  const code = e && STATUS.has(e.code) ? e.code : 'failed';
  // the rest of a part nobody wants any more: answer, then hang up
  if (!req.complete) { res.set('Connection', 'close'); res.once('finish', () => req.destroy()); }
  if (code === 'failed') logger.warn({ err: e && e.message }, 'file area: request failed');
  res.status(STATUS.get(code) || 500).json({ ok: false, error: code, ...Object.fromEntries(['at', 'left', 'wait'].filter((k) => e && Number.isSafeInteger(e[k])).map((k) => [k, e[k]])) });
}

function disposition(raw) {
  const name = show(raw); // as the page shows it: no name that reads differently in the browser's list
  const enc = encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  // the plain name without anything that could end the header, the real one encoded
  return `attachment; filename="${name.replace(/[^A-Za-z0-9 ._-]/g, '_')}"; filename*=UTF-8''${enc}`;
}

/** `p`, but not longer than the area: when the access ends the answer does not wait for a slow browser. */
function within(signal, p) {
  if (signal.aborted) { p.catch(() => {}); return Promise.reject(signal.reason); }
  let off;
  const end = new Promise((resolve, reject) => { off = () => reject(signal.reason); signal.addEventListener('abort', off); });
  return Promise.race([p, end]).finally(() => signal.removeEventListener('abort', off));
}

/**
 * The bytes of `source` as the answer; `size`: what was announced (0: not known) — what grows meanwhile is cut there. With the
 * last announced byte the answer is over, not only when the device has closed the file: the next request may already be on
 * the same connection, and an area that ends then („Beenden“) must not take it away. Until then its end cuts the answer off.
 * An answer that stands behind another one on its connection has no connection of its own yet and says nothing when that is
 * lost: every wait here ends with the connection of the request and with `signal` as well.
 */
async function pour(source, req, res, size, signal) {
  const line = req.socket;
  let over;
  const ended = new Promise((r) => { over = r; });
  const cut = () => { if (!res.writableFinished) res.destroy(); over(); };
  const till = async (event) => {
    let on;
    await Promise.race([new Promise((r) => { on = r; res.once(event, on); }), ended]);
    res.off(event, on);
  };
  signal.addEventListener('abort', cut);
  res.once('close', over);
  line.once('close', over);
  res.on('error', () => {}); // it shows in writableFinished
  const still = () => {
    if (signal.aborted) throw signal.reason;
    if (res.destroyed || line.destroyed) throw new SftpError('closed'); // the browser went away
  };
  try {
    let left = size || Infinity;
    still();
    for await (const x of source) {
      still();
      if (x.length >= left) { res.end(x.subarray(0, left)); break; }
      left -= x.length;
      if (!res.write(x)) await till('drain');
    }
    if (!res.writableEnded) { still(); if (size) throw new SftpError('short'); res.end(); }
    if (!res.writableFinished) await till('finish');
    if (!res.writableFinished) throw new SftpError('closed');
  } finally {
    signal.removeEventListener('abort', cut);
    res.off('close', over);
    line.off('close', over);
  }
}

// The sudo password leaves the body before anything else looks at the request, whatever becomes of it.
const secrets = new WeakMap(); // request → password
function secret(req, res, next) {
  if (req.body && typeof req.body === 'object' && 'password' in req.body) { secrets.set(req, req.body.password); delete req.body.password; }
  next();
}

/**
 * → { act: [middleware …], part: [middleware …], download }
 * workspaceOf(req) → Workspace | null (no such ticket for this person and login, or not any more: "ended")
 * personOf(req) → the id of the signed-in person; an area of somebody else is none ("ended")
 * csrf             the middleware that checks where a changing request comes from (middleware/csrf.js; an app: its token)
 */
function handlers({ workspaceOf, personOf, csrf } = {}) {
  if (typeof workspaceOf !== 'function' || typeof personOf !== 'function' || typeof csrf !== 'function') throw new TypeError('remote files: workspaceOf, personOf and csrf are needed');
  const wrap = (fn) => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');
    try {
      const w = await workspaceOf(req);
      const person = personOf(req);
      if (!w || person == null || w.person !== person) throw new SftpError('ended');
      await fn(w, req, res);
    } catch (e) { refuse(req, res, e); }
  };
  return {
    act: [secret, csrf, wrap(async (w, req, res) => {
      const b = req.body && typeof req.body === 'object' ? req.body : {};
      const password = secrets.get(req);
      secrets.delete(req);
      const op = typeof b.op === 'string' && OPS.has(b.op) ? OPS.get(b.op) : null;
      if (typeof op !== 'function') throw new SftpError('invalid');
      const run = () => op(PLAIN.has(b.op) ? w : w.as(b.as), b, password);
      // „Beenden“ does not stand in line: what is in front may be what hangs
      res.json({ ok: true, ...await (b.op === 'root_off' ? run() : w.turn(run)) });
    })],
    part: [csrf, wrap(async (w, req, res) => {
      const at = /^\d{1,16}$/.test(String(req.query.at)) ? Number(req.query.at) : -1;
      const area = w.as(req.query.as);
      res.json({ ok: true, ...await within(area.signal, area.uploadPart(String(req.params.id), at, req)) });
    })],
    download: wrap(async (w, req, res) => {
      const area = w.as(req.query.as);
      const d = await area.downloadTake(String(req.params.key));
      res.set('Content-Type', 'application/octet-stream');
      res.set('Content-Security-Policy', "sandbox; default-src 'none'");
      res.set('Content-Disposition', disposition(d.name));
      // /proc and the like: no size, no length. A log that grows meanwhile is cut at the size announced
      if (d.size) res.set('Content-Length', String(d.size));
      try { await pour(d.body, req, res, d.size, d.signal); } catch (e) {
        if (!res.writableFinished) res.destroy(); // the browser must see that something is missing
        logger.debug({ code: e && e.code }, 'file area: download broke off');
      } finally { await d.close().catch(() => {}); }
    }),
  };
}

module.exports = { handlers, OPS, STATUS };
