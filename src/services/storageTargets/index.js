'use strict';

// Storage targets (docs/storage-targets.md): places outside GateControl's
// own data folder where it can keep files — a folder of this server (another
// disk), a NAS over SMB or WebDAV, an S3-compatible bucket, a folder in Google
// Drive or OneDrive (an account the administrator connects with OAuth,
// services/cloudAccounts/ — its token is the target's secret). The plugin media
// store moves the files of a plugin's areas there (media.js, plugin.json
// `media.areas`); nothing else uses them yet.
//
// One row per target in `storage_targets`: kind, label, the settings
// (config_json) and the secret fields (password, secret key) as JSON
// encrypted with GC_ENCRYPTION_KEY (utils/crypto, like the directory
// secrets) — never sent to the browser or a plugin, the admin API only says
// whether they are set. check() writes, reads and deletes a small test file
// and asks for the free space; the result is kept on the row.

const crypto = require('node:crypto');
const path = require('node:path');
const { getDb } = require('../../db/connection');
const { encrypt, decrypt } = require('../../utils/crypto');
const logger = require('../../utils/logger');
const { StorageError } = require('./errors');
const net = require('./net');
const viaMod = require('./via');
const trustMod = require('./trust');
const storedSecret = require('../storedSecret');

const KINDS = ['local', 'smb', 'webdav', 's3', 'gdrive', 'onedrive'];
const SECRET_FIELDS = { local: [], smb: ['password'], webdav: ['password'], s3: ['secretAccessKey'], gdrive: [], onedrive: [] };
// kinds that hold sealed blocks only (no readable files): remote object stores and cloud drives
const BLOCKS_ONLY = new Set(['s3', 'gdrive', 'onedrive']);
// cloud drives: the account is connected with OAuth (cloudAccounts), the token is the secret
const CLOUD = { gdrive: 'google', onedrive: 'microsoft' };
const CLOUD_ID_RE = { gdrive: /^[A-Za-z0-9_-]{1,200}$/, onedrive: /^[A-Za-z0-9!._-]{1,200}$/ };
const LABEL_MAX = 60;
const MAX_TARGETS = 50;
const CHECK_BYTES = 64 * 1024 + 17; // more than one media chunk, not a multiple of it
const HOST_RE = /^(?=.{1,253}$)[a-z0-9_](?:[a-z0-9_-]{0,62})(?:\.[a-z0-9_](?:[a-z0-9_-]{0,62}))*$/i;
const SHARE_RE = /^[^\\/"<>|?*:\u0000-\u001f]{1,80}$/;
const SEG_RE = /^[^\\/"<>|?*:\u0000-\u001f]{1,120}$/;
const USER_RE = /^[^\u0000-\u001f]{0,120}$/;
const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const REGION_RE = /^[a-z0-9-]{2,40}$/;
// a folder of this server may not be one of the system's own
const SYSTEM_DIRS = ['/bin', '/boot', '/dev', '/etc', '/lib', '/lib32', '/lib64', '/libx32', '/proc', '/root', '/run', '/sbin', '/sys', '/usr', '/var/lib', '/var/run', '/app'];

function invalid(field, message) { return new StorageError('invalid', message || `${field}: invalid`, { field }); }

function dataRoot() { return require('../plugins/constants').dataRoot(); }

// ─── Validation ─────────────────────────────────

function str(v) { return v == null ? '' : String(v).trim(); }

function folderPath(v, field) {
  const segs = str(v).replace(/\\/g, '/').split('/').filter(Boolean);
  if (segs.length > 16 || segs.some((s) => !SEG_RE.test(s) || s === '.' || s === '..')) throw invalid(field);
  return segs.join('/');
}

function localPath(v) {
  const p = str(v);
  if (!p || !path.isAbsolute(p) || p.length > 400 || /[\u0000-\u001f]/.test(p)) throw invalid('path');
  const n = path.resolve(p);
  if (n === '/' || SYSTEM_DIRS.some((d) => n === d || n.startsWith(d + '/'))) throw invalid('path', 'a system folder cannot be a storage target');
  // inside GateControl's data folder only below <data>/storage (never plugin code, data or media)
  const root = path.resolve(dataRoot());
  if (n === root || (n.startsWith(root + '/') && !n.startsWith(path.join(root, 'storage') + '/'))) {
    throw invalid('path', 'inside the data folder only below ' + path.join(root, 'storage'));
  }
  return n;
}

function httpUrl(v, field) {
  let u;
  try { u = new URL(str(v)); } catch { throw invalid(field); }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password || u.search || u.hash || u.href.length > 400) throw invalid(field);
  return u;
}

function port(v, dflt) {
  if (v == null || v === '') return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw invalid('port');
  return n;
}

/** A target's own trust anchor (PEM, one or more certificates) or null. */
function tlsCa(v) {
  const text = str(v);
  if (!text) return null;
  if (text.length > 64 * 1024) throw invalid('tlsCa');
  try { return net.parseCa(text).map((c) => c.pem).join('\n'); } catch { throw invalid('tlsCa'); }
}

/** SMB: where to connect — host (+ port), a VPN peer or an L4 route. */
function via(v, input) {
  const k = v && v.kind ? v.kind : 'host';
  if (k === 'host') {
    const host = str(input.host).toLowerCase().replace(/^\[|\]$/g, '');
    if (!(require('../plugins/netPolicy').isIpLiteral(host) || HOST_RE.test(host))) throw invalid('host');
    return { kind: 'host', host, port: port(input.port, 445) };
  }
  // the peer's port is the form's `port` (not one inside `via`)
  return viaMod.tcpVia(Object.assign({}, v, { port: undefined }), input.port, 445);
}

/** WebDAV: where to connect — the URL's own host, a VPN peer (+ port) or a route. */
function webdavVia(v, input, url) { return viaMod.webdavVia(v, input.port, url); }

const { webdavViaOf, viaLabel, routeOf } = viaMod;

/**
 * Admin input → { label, config, secret } (secret: only the fields given;
 * an empty or missing secret field keeps the stored one — `prev`).
 * `before`: the stored config of the target being changed (null for a new
 * one) — while the destination stays, the stored secret does (destinationOf); SMB's `encrypt` left out keeps its value (new targets: on), and
 * `tlsSeen` (trust.js) stays while the server is the same.
 */
function normalise(kind, input, prev = null, before = null) {
  if (!KINDS.includes(kind)) throw invalid('kind');
  const i = input && typeof input === 'object' ? input : {};
  const label = str(i.label);
  if (!label || label.length > LABEL_MAX || /[\u0000-\u001f]/.test(label)) throw invalid('label');
  let config;
  if (CLOUD[kind]) return normaliseCloud(kind, i, label, prev);
  if (kind === 'local') config = { path: localPath(i.path) };
  else if (kind === 'smb') {
    const share = str(i.share);
    if (!SHARE_RE.test(share)) throw invalid('share');
    if (!USER_RE.test(str(i.username)) || !USER_RE.test(str(i.domain)) || /[=\n]/.test(str(i.username) + str(i.domain))) throw invalid('username');
    const v = via(i.via, i);
    if (i.encrypt !== undefined && typeof i.encrypt !== 'boolean') throw invalid('encrypt');
    // SMB3 encryption: on for new targets; a target from before keeps its behaviour until it is changed
    const encrypt = i.encrypt !== undefined ? i.encrypt : (before ? before.encrypt === true : true);
    config = { via: v, share, folder: folderPath(i.folder, 'folder'), username: str(i.username), domain: str(i.domain), encrypt };
  } else if (kind === 'webdav') {
    const u = httpUrl(i.url, 'url');
    if (!USER_RE.test(str(i.username)) || str(i.username).includes(':')) throw invalid('username');
    config = { url: u.href, via: webdavVia(i.via, i, u), username: str(i.username), tlsCa: tlsCa(i.tlsCa) };
  } else {
    const u = httpUrl(i.endpoint, 'endpoint');
    const bucket = str(i.bucket);
    if (!BUCKET_RE.test(bucket)) throw invalid('bucket');
    const region = str(i.region) || 'us-east-1';
    if (!REGION_RE.test(region)) throw invalid('region');
    const keyId = str(i.accessKeyId);
    if (!/^[A-Za-z0-9+/=_-]{3,128}$/.test(keyId)) throw invalid('accessKeyId');
    config = { endpoint: u.origin + u.pathname.replace(/\/+$/, ''), region, bucket, prefix: folderPath(i.prefix, 'prefix'),
      pathStyle: i.pathStyle !== false, accessKeyId: keyId, tlsCa: tlsCa(i.tlsCa) };
  }
  if (before && before.tlsSeen && JSON.stringify(tlsPlaceOf(kind, before)) === JSON.stringify(tlsPlaceOf(kind, config))) config.tlsSeen = true;
  const secret = Object.assign({}, prev || {});
  for (const f of SECRET_FIELDS[kind]) {
    const v = i[f];
    if (v == null || v === '') continue;
    if (typeof v !== 'string' || v.length > 512 || /[\n\r\u0000]/.test(v)) throw invalid(f);
    secret[f] = v;
  }
  // the stored secret never goes to another address or account: entered again (without an account it is of no use)
  if (before && (storedSecret.unprotected(before, config) || !storedSecret.samePlace(destinationOf(kind, before), destinationOf(kind, config)))) {
    for (const f of SECRET_FIELDS[kind]) {
      if (!secret[f] || (i[f] != null && i[f] !== '')) continue;
      if (kind !== 's3' && !config.username) delete secret[f];
      else throw new StorageError('secret_again', 'the address or the account changed: enter the password again', { field: f });
    }
  }
  for (const f of SECRET_FIELDS[kind]) {
    if (f === 'password' && kind !== 's3') continue; // an SMB / WebDAV account may have no password
    if (!secret[f]) throw invalid(f, `${f} is required`);
  }
  return { label, config, secret };
}

/**
 * Google Drive / OneDrive: { draft (a freshly connected account, cloudAccounts.draft),
 * folderId, folderPath, driveId (OneDrive) } — a new target needs a draft, an
 * existing one keeps its token (`prev`) unless a draft connects it again.
 */
function normaliseCloud(kind, i, label, prev) {
  const cloud = require('../cloudAccounts');
  let secret = prev && prev.refresh ? Object.assign({}, prev) : null;
  let account = str(i.account) || null;
  if (i.draft != null && i.draft !== '') {
    const d = cloud.draft(String(i.draft));
    if (!d || d.provider !== CLOUD[kind]) throw invalid('draft', 'connect the account again');
    secret = Object.assign({}, d.token);
    account = d.account;
  }
  if (!secret) throw invalid('draft', 'connect the account first');
  const folderId = str(i.folderId);
  if (!CLOUD_ID_RE[kind].test(folderId)) throw invalid('folderId');
  const folderPath = str(i.folderPath).slice(0, 400).replace(/[\u0000-\u001f]/g, '') || '/';
  const config = { account: (account || '').slice(0, 200), folderId, folderPath };
  if (kind === 'onedrive') {
    const driveId = str(i.driveId);
    if (driveId && !CLOUD_ID_RE.onedrive.test(driveId)) throw invalid('folderId');
    config.driveId = driveId || null;
  }
  return { label, config, secret };
}

// ─── Rows ───────────────────────────────────────

function rowOf(id) {
  const n = Number(id);
  return Number.isSafeInteger(n) ? getDb().prepare('SELECT * FROM storage_targets WHERE id = ?').get(n) || null : null;
}

function configOf(row) {
  try { return JSON.parse(row.config_json || '{}'); } catch { return {}; }
}

/** The stored secret fields, {} when none / not decryptable (another GC_ENCRYPTION_KEY). */
function secretOf(row) {
  if (!row.secret_enc) return {};
  try { return JSON.parse(decrypt(String(row.secret_enc))); } catch { return {}; }
}

/** A short address for lists ("smb://nas/drive/Familie"). */
function display(kind, cfg) {
  if (kind === 'local') return cfg.path;
  if (kind === 'webdav') {
    const v = webdavViaOf(cfg);
    return v.kind === 'host' ? cfg.url : `${cfg.url} · ${viaLabel(v)}`;
  }
  if (kind === 's3') return `${cfg.endpoint.replace(/^https?:\/\//, '')}/${cfg.bucket}${cfg.prefix ? '/' + cfg.prefix : ''}`;
  if (CLOUD[kind]) return `${kind === 'gdrive' ? 'Google Drive' : 'OneDrive'} · ${cfg.account || '?'} · ${cfg.folderPath || '/'}`;
  const v = cfg.via || {};
  const host = v.kind === 'peer' || v.kind === 'route' ? viaLabel(v, true) : v.host;
  return `smb://${host}${v.kind !== 'route' && v.port && v.port !== 445 ? ':' + v.port : ''}/${cfg.share}${cfg.folder ? '/' + cfg.folder : ''}`;
}

// what keeps a target in use (plugins/mediaAreas.js registers the areas assigned to it)
const usageProviders = [];
function registerUsage(fn) { usageProviders.push(fn); }

/** [{ kind: 'area', plugin, area, label }] — what uses target `id`. */
function usedBy(id) {
  const out = [];
  // the media areas register themselves when loaded — make sure they are
  try { require('../plugins/mediaAreas'); } catch (e) { logger.warn({ err: e.message }, 'media areas not loaded'); }
  for (const fn of usageProviders) {
    try { out.push(...(fn(Number(id)) || [])); } catch (e) { logger.warn({ err: e.message }, 'storage target usage lookup failed'); }
  }
  return out;
}

/** The certificates of a target's own trust anchor, for the page. */
function caInfo(pem) {
  if (!pem) return null;
  const iso = (d) => { const t = new Date(d); return Number.isNaN(t.getTime()) ? d : t.toISOString(); };
  try { return net.parseCa(pem).map((c) => ({ subject: c.subject, device: trustMod.cn(c.subject), fingerprint: c.fingerprint, validTo: iso(c.validTo) })); } catch { return null; }
}

/** What the admin API answers for a row — never a secret. */
function view(row) {
  const cfg = configOf(row);
  const sec = secretOf(row);
  const secretSet = {};
  for (const f of SECRET_FIELDS[row.kind] || []) secretSet[f] = !!sec[f];
  const pub = Object.assign({}, cfg);
  delete pub.tlsSeen; // internal (trust.js)
  return {
    id: row.id, kind: row.kind, label: row.label, config: pub, secretSet,
    needsSecret: !!row.secret_enc && !Object.keys(sec).length,
    display: display(row.kind, cfg),
    tlsCaInfo: caInfo(cfg.tlsCa),
    encrypted: BLOCKS_ONLY.has(row.kind),
    ranges: row.kind !== 'smb',
    check: row.checked_at ? { at: row.checked_at, ok: row.check_ok === 1, error: row.check_error || null,
      free: row.free_bytes == null ? null : row.free_bytes, total: row.total_bytes == null ? null : row.total_bytes } : null,
    // retired by the administrator (plugins/mediaAreas.js retire): since when, null = in use as always
    retired: row.retired_at || null,
    failing: row.failing_since != null,
    removing: row.removing_at ? { at: row.removing_at, total: row.removing_total, kept: row.removing_kept, lost: row.removing_lost,
      error: row.removing_error && row.removing_error !== 'copies_accepted' ? row.removing_error : null } : null,
    usedBy: usedBy(row.id),
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function list() {
  return getDb().prepare('SELECT * FROM storage_targets ORDER BY label COLLATE NOCASE, id').all().map(view);
}

function get(id) {
  const r = rowOf(id);
  return r ? view(r) : null;
}

/**
 * The few fields other services show of a target (label, kind, address, the
 * free space of its last check) — without usedBy (which counts every file
 * stored there) and without decrypting secrets. null when it does not exist.
 */
function brief(id) {
  const row = rowOf(id);
  if (!row) return null;
  return { id: row.id, kind: row.kind, label: row.label, display: display(row.kind, configOf(row)),
    check: row.checked_at ? { free: row.free_bytes == null ? null : row.free_bytes } : null };
}

function create(kind, input) {
  if (getDb().prepare('SELECT COUNT(*) AS n FROM storage_targets').get().n >= MAX_TARGETS) throw new StorageError('limit', 'too many storage targets');
  const { label, config, secret } = normalise(kind, input);
  const r = getDb().prepare(`INSERT INTO storage_targets (kind, label, config_json, secret_enc) VALUES (?, ?, ?, ?)`)
    .run(kind, label, JSON.stringify(config), Object.keys(secret).length ? encrypt(JSON.stringify(secret)) : null);
  return get(r.lastInsertRowid);
}

/**
 * Change a target. The kind stays; a secret field left empty keeps the
 * stored one (secret_again when it would go to another address or account). Changing where it points (path, host, share, URL, bucket …)
 * is refused while an area uses it — files would be lost from view.
 */
function update(id, input) {
  const row = rowOf(id);
  if (!row) throw new StorageError('not_found', 'no such storage target');
  const before = configOf(row);
  // WebDAV: input without `via` (API callers from before 1.218.0) keeps the stored one
  const inp = row.kind === 'webdav' && input && typeof input === 'object' && input.via === undefined && before.via
    ? Object.assign({}, input, { via: before.via }) : input;
  const { label, config, secret } = normalise(row.kind, inp, secretOf(row), before);
  const moved = JSON.stringify(placeOf(row.kind, before)) !== JSON.stringify(placeOf(row.kind, config));
  if (moved && usedBy(row.id).length) throw new StorageError('in_use', 'in use: the place cannot change');
  getDb().prepare(`UPDATE storage_targets SET label = ?, config_json = ?, secret_enc = ?, updated_at = datetime('now'),
    checked_at = CASE WHEN ? THEN NULL ELSE checked_at END WHERE id = ?`)
    .run(label, JSON.stringify(config), Object.keys(secret).length ? encrypt(JSON.stringify(secret)) : null, moved ? 1 : 0, row.id);
  return get(row.id);
}

/**
 * Where a stored secret goes: server, way there, account — not the folder on it, and not the own
 * certificate (`tlsCa`): trusting the NAS's new one keeps the address and its password.
 */
function destinationOf(kind, cfg) {
  const { viaOf, originOf } = storedSecret;
  if (kind === 'smb') return [...viaOf(cfg.via), cfg.username, cfg.domain];
  if (kind === 'webdav') return [originOf(cfg.url), ...viaOf(webdavViaOf(cfg)), cfg.username];
  if (kind === 's3') return [originOf(cfg.endpoint), cfg.pathStyle === false ? cfg.bucket : null, cfg.accessKeyId];
  return [];
}

/** The settings that say WHERE the files are (not how to sign in). */
function placeOf(kind, cfg) {
  if (kind === 'local') return [cfg.path];
  if (kind === 'smb') return [cfg.via, cfg.share, cfg.folder];
  if (kind === 'webdav') return [cfg.url, webdavViaOf(cfg)];
  if (CLOUD[kind]) return [cfg.account, cfg.driveId || null, cfg.folderId];
  return [cfg.endpoint, cfg.bucket, cfg.prefix, cfg.pathStyle];
}

/** Do two targets lead to one place by their settings alone? false: they may all the same, by another way. */
function samePoint(a, b) {
  const [x, y] = [rowOf(a), rowOf(b)];
  return !!x && !!y && x.kind === y.kind && JSON.stringify(placeOf(x.kind, configOf(x))) === JSON.stringify(placeOf(y.kind, configOf(y)));
}

/**
 * The server a WebDAV / S3 target talks TLS with (host and port of the URL,
 * how it is reached): while it stays, so does `tlsSeen` (trust.js).
 */
function tlsPlaceOf(kind, cfg) {
  try {
    if (kind === 'webdav') return [new URL(cfg.url).host, webdavViaOf(cfg)];
    if (kind === 's3') return [new URL(cfg.endpoint).host, cfg.pathStyle === false ? cfg.bucket : null];
  } catch { /* no URL */ }
  return null;
}

function remove(id) {
  const row = rowOf(id);
  if (!row) return false;
  if (usedBy(row.id).length) throw new StorageError('in_use', 'still in use');
  getDb().prepare('DELETE FROM storage_targets WHERE id = ?').run(row.id);
  return true;
}

// ─── Drivers ────────────────────────────────────

/** SMB: the address and port to dial for `via` (peer IP, L4 route listener). */
function smbDial(v) { return viaMod.tcpDial(v, { port: 445 }); }

function driverModule(kind) {
  switch (kind) {
    case 'local': return require('./drivers/local');
    case 'smb': return require('./drivers/smb');
    case 'webdav': return require('./drivers/webdav');
    case 's3': return require('./drivers/s3');
    case 'gdrive': return require('./drivers/gdrive');
    case 'onedrive': return require('./drivers/onedrive');
    default: throw new StorageError('invalid', 'unknown kind', { field: 'kind' });
  }
}

/** A driver for a stored row or for a { kind, config, secret } not saved yet. */
async function driverOf(t) {
  const kind = t.kind;
  const cfg = t.config || configOf(t);
  const sec = t.secret || secretOf(t);
  if (t.secret_enc && !Object.keys(sec).length) throw new StorageError('auth', 'the stored secret cannot be decrypted — enter it again');
  const c = Object.assign({}, cfg);
  if (kind === 'smb') {
    const d = smbDial(cfg.via);
    if (!d.host || !d.port) throw new StorageError('unreachable', 'no address');
    try { c.dial = { address: (await net.resolve(d.host, d.port)).address, port: d.port }; } catch (e) { throw StorageError.from(e); }
  }
  if (kind === 'webdav' && webdavViaOf(cfg).kind !== 'host') {
    const dial = viaMod.webdavDialer(webdavViaOf(cfg), new URL(cfg.url));
    // the route or peer is there and its address allowed: fails the "connect" step, not a later one
    const first = dial();
    try { await net.resolve(first.host, first.port); } catch (e) { throw StorageError.from(e); }
    c.dial = async () => dial();
  }
  if (CLOUD[kind]) {
    if (!sec.refresh) throw new StorageError('auth', 'the account has to be connected again');
    // a refreshed token is kept: on the row of a stored target, else in the settings being checked
    const id = t.id;
    c.saveToken = (tok) => {
      if (id) getDb().prepare('UPDATE storage_targets SET secret_enc = ? WHERE id = ?').run(encrypt(JSON.stringify(tok)), id);
      else if (t.secret) Object.assign(t.secret, tok);
    };
  }
  return driverModule(kind).create(c, sec);
}

/** The driver of target `id` (throws not_found). */
async function open(id) {
  const row = rowOf(id);
  if (!row) throw new StorageError('not_found', 'no such storage target');
  return driverOf(row);
}

/** A readable over a Buffer for driver.put. */
function bufferSource(buf) {
  const { Readable } = require('node:stream');
  return { length: buf.length, open: (start, end) => Readable.from([buf.subarray(start, end + 1)]) };
}

async function collect(stream) {
  const parts = [];
  for await (const c of stream) parts.push(c);
  return Buffer.concat(parts);
}

/**
 * A check that failed with `tls`, `not_tls` or `tls_handshake` (WebDAV, S3):
 * the certificate the server presents and why it is not trusted
 * (net.inspectTls — handshake only, the same way as the driver's
 * connections), what helps, what the page may offer to store as the
 * target's own certificate. → null when nothing can be read.
 *   hints  'route_decrypts'  a certificate of Caddy's internal CA, or the L4
 *                            route terminates TLS: GateControl decrypts itself
 *          'intermediate'    the server sends its leaf without the intermediate
 *   state  trust.js assess(): 'untrusted' | 'changed' | 'name' | 'expired' | … | null
 *   device the name of the device in the certificate ("synology")
 *   trust  { leaf, chain }   offer to pin the leaf ("Diesem Gerät vertrauen" /
 *                            "Neues Zertifikat vertrauen") / the CA
 *                            certificates the server sent (experts)
 */
async function tlsDiagnosis(t, d) {
  if (!d || typeof d.inspectTls !== 'function') return null;
  let r;
  try { r = await d.inspectTls(); } catch (e) {
    logger.debug({ err: e.message }, 'storage target certificate not readable');
    return null;
  }
  if (!r) return null;
  let decrypts = trustMod.caddyDecrypts(r);
  const cfg = t.config || configOf(t);
  if (t.kind === 'webdav' && webdavViaOf(cfg).kind === 'route') {
    try {
      const route = routeOf(webdavViaOf(cfg).routeId);
      if (route.route_type === 'l4' && route.l4_tls_mode === 'terminate') decrypts = true;
    } catch { /* the check said why */ }
  }
  const hints = [];
  if (decrypts) hints.push('route_decrypts');
  if (r.reason === 'missing_intermediate') hints.push('intermediate');
  const state = trustMod.assess(r, { stored: !!cfg.tlsCa, decrypts });
  // pinning helps only against a certificate GateControl does not know — not
  // against a date, a wrong name, or when GateControl answers instead of the NAS
  const pinnable = trustMod.trustable(state);
  const sentCas = r.chain.slice(1).filter((c) => c.ca);
  return Object.assign(r, { hints, state, device: trustMod.deviceName(r.cert), trust: { leaf: pinnable, chain: pinnable && sentCas.length > 0 } });
}

/**
 * Does a WebDAV target go through a VPN device or a route to a non-public
 * address (trust.js tunnelled)? S3 targets connect to their endpoint itself.
 */
async function tunnelOf(t) {
  if (t.kind !== 'webdav') return false;
  const cfg = t.config || configOf(t);
  const v = webdavViaOf(cfg);
  if (v.kind === 'host') return false;
  return trustMod.tunnelled(v.kind, () => viaMod.webdavDialer(v, new URL(cfg.url))());
}

/** Was this target reached with a trusted certificate before (trust.js)? A stored row's last check counts. */
function seenOf(row) {
  const cfg = configOf(row);
  return cfg.tlsSeen === true || (!!row.checked_at && row.check_ok === 1);
}

/**
 * 'self_address' when the check could not connect (refused, no answer) to
 * the settings' own address and that name points at this server itself: a
 * NAS behind the VPN entered by a domain that GateControl serves (via.js).
 */
async function selfHintOf(t, err) {
  if (err.code !== 'unreachable') return null;
  const cfg = t.config || configOf(t);
  try {
    if (t.kind === 'webdav') return await viaMod.selfHint(err, webdavViaOf(cfg), new URL(cfg.url).hostname);
    if (t.kind === 'smb') return await viaMod.selfHint(err, cfg.via, cfg.via && cfg.via.host);
  } catch { /* no hint */ }
  return null;
}

/**
 * Check a target: reach it, write a test file, read it back whole and as a
 * range, delete it, ask for the free space.
 * → { ok, error: code|null, message, free, total, steps: [{ step, ok }],
 *     sys (not_tls, tls_handshake: the system's code), tls (after a TLS failure: tlsDiagnosis),
 *     hint ('self_address': refused / no answer at an address of this server itself) }
 */
async function runCheck(t, opts = {}) {
  const steps = [];
  const step = async (name, fn) => {
    try { const v = await fn(); steps.push({ step: name, ok: true }); return v; } catch (e) {
      steps.push({ step: name, ok: false });
      throw StorageError.from(e);
    }
  };
  const key = `.gatecontrol-check-${crypto.randomBytes(8).toString('hex')}`;
  const data = crypto.randomBytes(CHECK_BYTES);
  let d;
  let written = false;
  try {
    d = await step('connect', () => driverOf(t));
    await step('folder', () => d.prepare());
    await step('write', async () => { await d.put(key, bufferSource(data)); written = true; });
    await step('read', async () => {
      const h = await d.head(key);
      if (!h || h.size !== data.length) throw new StorageError('failed', 'the test file has the wrong size');
      const back = await collect(await d.get(key, null));
      if (!back.equals(data)) throw new StorageError('failed', 'the test file came back different');
      const part = await collect(await d.get(key, { start: 65530, end: 65540 }));
      if (!part.equals(data.subarray(65530, 65541))) throw new StorageError('failed', 'a part of the test file came back different');
    });
    await step('delete', async () => { await d.remove(key); written = false; });
    const s = await d.space();
    return { ok: true, error: null, message: null, free: s.free, total: s.total, steps };
  } catch (e) {
    if (written && d) { try { await d.remove(key); } catch { /* best effort */ } }
    const err = StorageError.from(e);
    const out = { ok: false, error: err.code, message: err.message, free: null, total: null, steps };
    if (err.sys) out.sys = err.sys;
    if (['tls', 'not_tls', 'tls_handshake'].includes(err.code)) out.tls = await tlsDiagnosis(t, d);
    const hint = await selfHintOf(t, err);
    if (hint) out.hint = hint;
    const state = out.tls && out.tls.state;
    if (state === 'changed') {
      // never accepted on its own: the page asks ("Neues Zertifikat vertrauen")
      out.error = 'tls_changed';
      out.message = `${trustMod.CHANGED_TEXT} (new: SHA-256 ${out.tls.cert.fingerprint})`;
    }
    // the first contact through a VPN device or a route: remember the certificate (trust.js)
    if (state === 'untrusted' && opts.firstContact && trustMod.autoTrust({ state, stored: false, seen: false, tunnel: await tunnelOf(t) })) {
      const pem = out.tls.cert.pem.trim();
      const cfg = t.config || configOf(t);
      const again = await runCheck(Object.assign({}, t, { config: Object.assign({}, cfg, { tlsCa: pem }) }));
      // the certificate was the problem only if the connection gets past it now
      if (!['tls', 'tls_changed', 'not_tls', 'tls_handshake'].includes(again.error)) {
        again.trusted = { auto: true, cert: trustMod.card(out.tls.cert) };
        return again;
      }
    }
    return out;
  }
}

function activityLog(event, message, details, severity = 'warning') {
  try { require('../activity').log(event, message, { source: 'system', severity, details }); } catch { /* activity log unavailable */ }
}

/** Set fields of a stored target's config (the certificate remembered, `tlsSeen`). */
function patchConfig(id, fields) {
  const row = rowOf(id);
  if (!row) return;
  const cfg = Object.assign(configOf(row), fields);
  getDb().prepare('UPDATE storage_targets SET config_json = ? WHERE id = ?').run(JSON.stringify(cfg), row.id);
}

/**
 * Check a stored target and keep the result on its row. The first contact
 * through a VPN device or a route stores the certificate the NAS presents
 * (trust.js, `trusted.auto`); a certificate that changed is logged once.
 */
async function check(id) {
  const row = rowOf(id);
  if (!row) throw new StorageError('not_found', 'no such storage target');
  const cfg = configOf(row);
  const r = await runCheck(row, { firstContact: !cfg.tlsCa && !seenOf(row) });
  if (r.trusted && r.trusted.auto) {
    patchConfig(row.id, { tlsCa: r.trusted.cert.pem.trim() });
    activityLog('storage_target_cert_remembered', `Storage target "${row.label}": certificate of the NAS remembered on first contact through the VPN (SHA-256 ${r.trusted.cert.fingerprint})`,
      { id: row.id, fingerprint: r.trusted.cert.fingerprint }, 'info');
  } else if (r.ok && !cfg.tlsSeen && (row.kind === 'webdav' || row.kind === 's3')) patchConfig(row.id, { tlsSeen: true });
  const error = r.ok ? null : `${r.error}: ${String(r.message || '').slice(0, 300)}`;
  if (r.error === 'tls_changed' && row.check_error !== error) {
    activityLog('storage_target_cert_changed', `Storage target "${row.label}": the NAS presents another certificate than the stored one (SHA-256 ${r.tls.cert.fingerprint}) — not accepted until trusted`,
      { id: row.id, fingerprint: r.tls.cert.fingerprint });
  }
  getDb().prepare(`UPDATE storage_targets SET checked_at = datetime('now'), check_ok = ?, check_error = ?, free_bytes = ?, total_bytes = ? WHERE id = ?`)
    .run(r.ok ? 1 : 0, error, r.free, r.total, row.id);
  return r;
}

/**
 * Check settings before they are saved ("Prüfen" in the dialog); for an
 * existing target its stored secret fills the gaps. A certificate remembered
 * on first contact comes back as `trusted` (with its PEM): the page puts it
 * into the target's own certificate, saved with it.
 */
async function checkInput(kind, input, id = null) {
  const prev = id ? rowOf(id) : null;
  if (id && (!prev || prev.kind !== kind)) throw new StorageError('not_found', 'no such storage target');
  const before = prev ? configOf(prev) : null;
  const { config, secret } = normalise(kind, input, prev ? secretOf(prev) : null, before);
  const samePlace = !!before && JSON.stringify(tlsPlaceOf(kind, before)) === JSON.stringify(tlsPlaceOf(kind, config));
  return runCheck({ kind, config, secret }, { firstContact: !config.tlsCa && !(samePlace && seenOf(prev)) });
}

/**
 * "Diesem Gerät vertrauen" / "Neues Zertifikat vertrauen" for a stored
 * WebDAV or S3 target: reads the certificate the server presents now and
 * stores it as the target's own certificate — only when it is the one the
 * page showed (`fingerprint`, SHA-256 hex) and a click may trust it
 * (trust.js). → { cert: trust.card, replaced (an own certificate was stored before) }
 * Throws StorageError cert_mismatch (the server presents another one by now),
 * not_trustable (`reason`: name, expired, decrypts …), not_found.
 */
async function trustCert(id, fingerprint) {
  const row = rowOf(id);
  if (!row) throw new StorageError('not_found', 'no such storage target');
  const fp = String(fingerprint || '').toLowerCase().replace(/[^0-9a-f]/g, '');
  if (!/^[0-9a-f]{64}$/.test(fp)) throw invalid('fingerprint');
  const cfg = configOf(row);
  if (row.kind !== 'webdav' && row.kind !== 's3') throw new StorageError('not_trustable', 'only WebDAV and S3 targets have a certificate', { reason: 'no_tls' });
  let d;
  try { d = await driverOf(row); } catch (e) { throw StorageError.from(e); }
  const diag = await tlsDiagnosis(row, d);
  if (!diag || !diag.cert) throw new StorageError('not_trustable', 'no certificate to read', { reason: diag ? diag.reason : 'no_tls' });
  if (diag.cert.fingerprint !== fp) throw new StorageError('cert_mismatch', 'the server presents another certificate by now');
  if (!diag.reason) return { cert: trustMod.card(diag.cert), replaced: false, already: true };
  if (!trustMod.trustable(diag.state)) throw new StorageError('not_trustable', `cannot be trusted: ${diag.state || diag.reason}`, { reason: diag.state || diag.reason });
  patchConfig(row.id, { tlsCa: diag.cert.pem.trim() });
  return { cert: trustMod.card(diag.cert), replaced: !!cfg.tlsCa };
}

module.exports = {
  KINDS, SECRET_FIELDS, BLOCKS_ONLY, CLOUD, StorageError, normalise, list, get, create, update, remove, check, checkInput, trustCert, open, driverOf,
  registerUsage, usedBy, samePoint, display, bufferSource, rowOf, configOf, secretOf, brief, tlsCa, caInfo,
};
