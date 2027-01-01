'use strict';

const { getDb } = require('../db/connection');
const { decrypt, encrypt } = require('../utils/crypto');
const peersService = require('./peers');
const routesService = require('./routes');
const { validatePeerName, validateDomain, validatePort, validateIp, parsePortRange } = require('../utils/validate');
const { validateWebhookUrl } = require('./webhook');
const logger = require('../utils/logger');
const fs = require('node:fs');
const path = require('node:path');
const { writeJson, materialize, Base64Value } = require('../utils/jsonStream');
const jsonSpool = require('../utils/jsonSpool');
const { atomicWriteStreamAsync } = require('../utils/fs');

// 5: + data.plugins (docs/plugins.md "Backup") and data.builtin_integrations
// (tables of the former built-in Smart Home / Klimaanlage / Fahrzeuge,
// services/builtinBackup.js); 2–4 still restore (no plugin data).
const BACKUP_VERSION = 5;
const SUPPORTED_VERSIONS = [2, 3, 4, 5];
// Settings never taken from a backup: the "unsigned plugins" switch needs a
// typed confirmation on this server (a restore must not turn it on).
const RESTORE_SKIP_SETTINGS = new Set(['plugins.allow_unsigned', 'route_list_off', 'route_list_told', 'peers.released_ips', 'peers.access_ended_known', 'peers.access_ended_told']);

// Tables intentionally skipped in backup: they are ephemeral (sessions,
// activity_log, login_attempts, traffic_snapshots, peer_traffic_snapshots,
// rdp_sessions, route_auth_sessions, route_auth_otp) or derived
// (migration_history). Everything else is exported so a restore can
// rebuild a working system without silent data loss.

// Return every column name of a table, preserving declaration order.
function columnsOf(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
}

/**
 * A row out of a backup from before a column was there does not have it: where NULL is not allowed, the default of the
 * column counts, as for rows that were there when it was added.
 */
function older(db, table, row) {
  const out = { ...row };
  for (const c of db.prepare(`PRAGMA table_info(${table})`).all()) {
    if (c.notnull && c.dflt_value !== null && (out[c.name] === undefined || out[c.name] === null)) out[c.name] = db.prepare(`SELECT ${c.dflt_value} AS v`).get().v;
  }
  return out;
}
/** A list out of a backup, row by row; what is no row is left out. */
const olderRows = (db, table, rows) => (Array.isArray(rows) ? rows : []).filter((r) => r && typeof r === 'object').map((r) => older(db, table, r));

// Dynamic row copy: pick only known columns from a source row, coerce
// undefined to null for positional binds.
function pickColumns(row, cols) {
  const out = {};
  for (const c of cols) out[c] = row[c] === undefined ? null : row[c];
  return out;
}

/**
 * Collect a full backup (async). The binary plugin parts (code, database,
 * files, media) are jsonStream Base64Value objects — raw bytes that
 * writeBackup() writes as base64 piece by piece and whose toJSON() gives the
 * same string, so JSON.stringify of the result is the backup file as before.
 * Databases and data files stay in a snapshot folder until they are written
 * (FileBase64Value): call `release()` (non-enumerable) of the result when
 * done — writeBackupFile and the download do.
 * Used for the backup file (writeBackupFile) and the download (writeBackup):
 * neither builds the whole text in memory nor blocks the event loop with it.
 *
 * `plugins_incomplete` (top level, before `data`, so a look at the start of
 * a backup file finds it — readIncomplete): the plugins of which a part is
 * missing, with the reason (plugins/backup.incompleteOf).
 */
async function collectBackup() {
  // every backup says which installation it is from (services/installation.js)
  require('./installation').clientId();
  const missing = [];
  const miss = missingParts(missing);
  const tables = exportTables(getDb(), miss);
  const plugins = await exportPluginsRaw(miss);
  tables.data.plugins = plugins; // filled in place: the key keeps its position in the file
  // the messenger bridges' state (services/bridges/backup.js): encrypted snapshot, master key, rooms — absent before
  // the bridges were ever switched on
  const bridges = await exportBridges(miss);
  if (bridges && bridges.without) miss('bridges', new Error(bridges.without));
  if (bridges) tables.data.bridges = bridges;
  const backup = { version: tables.version, created_at: tables.created_at, plugins_incomplete: [...missing, ...incompleteOf(plugins)], data: tables.data };
  Object.defineProperty(backup, 'release', { enumerable: false, value: async () => {
    if (bridges && bridges.release) await bridges.release();
    if (plugins.release) await plugins.release();
  } });
  return backup;
}

/**
 * A part of GateControl itself that could not be read: in the same list as the parts of plugins, as { id: 'gc:<what>', name }. What
 * would stop a restore, or take data away by it, stops the backup: none is better than one that only looks like one.
 */
function missingParts(list) {
  return (what, err) => {
    const { MUST } = require('./backupParts');
    if ([...MUST, 'users', 'plugins'].includes(what)) throw Object.assign(new Error(`backup stopped: ${what} could not be read: ${err && err.message}`), { code: 'part', part: what, cause: err });
    logger.warn({ err: err && err.message, what }, 'backup: a part could not be read and is not in it');
    if (!list.some((x) => x.id === `gc:${what}`)) list.push(ownPart(what));
  };
}
function ownPart(what) {
  let name = what;
  try { const T = require('./notify/text'); name = T.t(T.serverLang(), `st.bk.part.${what}`); } catch { /* the word itself */ }
  return { id: `gc:${what}`, name, parts: [{ part: 'data', reason: 'read_error' }] };
}
/** … of a file, which may be from anywhere: only what there is */
function ownPartsOf(list) {
  const { LOST } = require('./backupParts');
  return LOST.filter((what) => (Array.isArray(list) ? list : []).some((x) => x && x.id === `gc:${what}`)).map(ownPart);
}

async function exportBridges(miss) {
  try { return await require('./bridges/backup').exportPart(); } catch (err) {
    miss('bridges', err);
    return null;
  }
}

function incompleteOf(plugins) {
  try { return require('./plugins/backup').incompleteOf(plugins); } catch { return []; }
}

/**
 * Create a full backup as a plain JSON object (every binary part as its
 * base64 string) — what JSON.parse of a backup file gives. Async: the plugin
 * files and databases are read without blocking the event loop.
 */
async function createBackup() {
  const b = await collectBackup();
  try { return materialize(b); } finally { await b.release(); }
}

/**
 * Write a backup (createBackup/collectBackup result) as JSON to `out(chunk)`
 * (may return a promise; awaited), in pieces, with the event loop running in
 * between. Byte-identical to JSON.stringify(backup, null, indent).
 */
function writeBackup(out, backup, { indent = 0 } = {}) {
  return writeJson(out, backup, { indent });
}

// free space kept on the backup disk on top of the expected size of a new backup
const DISK_RESERVE_BYTES = 64 * 1024 * 1024;

/** About the size of the backup file (base64 parts × 4/3, the rest as compact JSON + indentation). */
function estimateSize(backup) {
  let bin = 0;
  const walk = (v) => {
    if (v instanceof Base64Value) { bin += Math.ceil(v.length / 3) * 4; return; }
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) for (const k of Object.keys(v)) walk(v[k]);
  };
  walk(backup.data && backup.data.plugins);
  walk(backup.data && backup.data.bridges);
  let rest = 0;
  try {
    const { plugins, bridges, ...tables } = backup.data || {};
    rest = Buffer.byteLength(JSON.stringify(tables) || '') * 1.5 + 1024 * 1024; // + indentation, plugin metadata
  } catch { rest = 32 * 1024 * 1024; }
  return Math.round(bin + rest);
}

/**
 * Enough free space in `dir` for a backup of about `need` bytes (+ reserve)?
 * Throws code NO_SPACE otherwise. Unknown free space (statfs unavailable): no check.
 */
async function checkFreeSpace(dir, need) {
  let free;
  try { const st = await fs.promises.statfs(dir); free = Number(st.bavail) * Number(st.bsize); } catch { return; }
  if (!Number.isFinite(free) || free >= need + DISK_RESERVE_BYTES) return;
  const mb = (n) => Math.ceil(n / 1048576);
  throw Object.assign(new Error(`not enough free disk space for the backup: about ${mb(need + DISK_RESERVE_BYTES)} MB needed, ${mb(free)} MB free`),
    { code: 'NO_SPACE', need: need + DISK_RESERVE_BYTES, free });
}

/**
 * Create a backup and write it to `filepath` (fresh tmp file + fsync +
 * rename, mode `mode`; JSON indented by 2 like the backup files always
 * were). Nothing of it runs as one long synchronous piece. Before writing,
 * the free space of the backup disk is checked (code NO_SPACE).
 * → { incomplete } (plugins_incomplete of the backup)
 */
async function writeBackupFile(filepath, { mode = 0o600, check = false } = {}) {
  const backup = await collectBackup();
  try {
    // one that is made to go back with it: would it be taken?
    const errors = check ? [...validateBackup(backup), ...validateEncryptedFields(backup.data)] : [];
    if (errors.length) throw Object.assign(new Error(`the backup could not be put in again: ${errors.slice(0, 3).join('; ')}`), { code: 'unusable' });
    await checkFreeSpace(path.dirname(filepath), estimateSize(backup));
    await atomicWriteStreamAsync(filepath, (write) => writeBackup(write, backup, { indent: 2 }), { mode });
    return { incomplete: backup.plugins_incomplete };
  } finally {
    await backup.release();
  }
}

/**
 * `plugins_incomplete` of a backup FILE, read from its start only (it comes
 * before `data`). → the list, [] for a complete backup, null when the file
 * has no such entry (older backups) or cannot be read.
 */
async function readIncomplete(file) {
  let fh;
  try {
    fh = await fs.promises.open(file, 'r');
    const buf = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return incompleteInHead(buf.toString('utf8', 0, bytesRead));
  } catch { return null; } finally { if (fh) await fh.close().catch(() => {}); }
}

/** readIncomplete() at once, for a comparison that must not wait. */
function readIncompleteSync(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(HEAD_BYTES);
    return incompleteInHead(buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0)));
  } catch { return null; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* gone */ } }
}

const HEAD_BYTES = 64 * 1024;
/** `plugins_incomplete` in the first part of a backup file, null without. Throws on damaged JSON. */
function incompleteInHead(head) {
  const key = head.indexOf('"plugins_incomplete"');
  const dataAt = head.indexOf('"data"');
  if (key === -1 || (dataAt !== -1 && dataAt < key)) return null;
  const start = head.indexOf('[', key);
  if (start === -1) return null;
  // the end of the array: brackets outside strings
  let depth = 0;
  let inStr = false;
  for (let i = start; i < head.length; i++) {
    const c = head[i];
    if (inStr) { if (c === '\\') i++; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '[' || c === '{') depth++;
    else if ((c === ']' || c === '}') && --depth === 0) {
      const list = JSON.parse(head.slice(start, i + 1));
      return Array.isArray(list) ? list : null;
    }
  }
  return null;
}

/**
 * Read a backup FILE (an upload, a decrypted archive) for validate/restore:
 * parsed in pieces (utils/jsonSpool) — the large plugin parts (database,
 * code, data files, media) stay in the file as SpooledString until the
 * restore writes them; every other long string is read into the object. The
 * file must stay until the backup has been used.
 */
async function readBackupFile(file, { under = [] } = {}) {
  const { value, spooled } = await jsonSpool.parseFile(file);
  if (!spooled) return value;
  // `under`: where the backup is in the file (['backup'] in a decrypted off-site payload)
  return jsonSpool.resolve(value, (at) => under.every((k, i) => at[i] === k) && (isPluginBinary(at.slice(under.length)) || isBridgesBinary(at.slice(under.length))));
}

// data.bridges.snapshot.data — the encrypted snapshot of the messenger bridges stays spooled as well
function isBridgesBinary(at) {
  return at.length === 4 && at[0] === 'data' && at[1] === 'bridges' && at[2] === 'snapshot' && at[3] === 'data';
}

// data.plugins[i].db | .files.<path> | .data_files.<path> | .media[j].data — the parts that stay spooled
function isPluginBinary(at) {
  if (at[0] !== 'data' || at[1] !== 'plugins' || typeof at[2] !== 'number') return false;
  if (at.length === 4 && at[3] === 'db') return true;
  if (at.length === 5 && (at[3] === 'files' || at[3] === 'data_files')) return true;
  return at.length === 6 && at[3] === 'media' && typeof at[4] === 'number' && at[5] === 'data';
}

// All tables of the host database (sync, small); `data.plugins` is filled by collectBackup().
function exportTables(db, miss) {
  const part = (what, run) => { try { return run(); } catch (err) { miss(what, err); return null; } };

  // ── peer_groups ─────────────────────────────────────────────
  const rawPeerGroups = db.prepare('SELECT * FROM peer_groups').all();
  const peerGroups = rawPeerGroups.map(g => ({
    name: g.name,
    color: g.color,
    description: g.description,
    created_at: g.created_at,
    client_policy: g.client_policy,
  }));

  // ── peers (all columns; resolve group_id → group_name) ──────
  const peerCols = columnsOf(db, 'peers');
  const rawPeers = db.prepare('SELECT * FROM peers').all();
  const peers = rawPeers.map(p => {
    const entry = pickColumns(p, peerCols);
    if (require('./deviceAccess').isEndedDone(p.id)) entry.access_ended_done = true; // looked through (deviceAccess.js accessEnded)
    entry.group_name = p.group_id
      ? (db.prepare('SELECT name FROM peer_groups WHERE id = ?').get(p.group_id)?.name || null)
      : null;
    entry.access_rules = require('./backupRules').rulesOf(db, 'peer', p.id);
    delete entry.id;
    delete entry.group_id;
    delete entry.announce_by;
    return entry;
  });

  // ── routes (all columns; resolve peer_id/target_peer_id → names, ACLs) ─
  const routeCols = columnsOf(db, 'routes');
  const rawRoutes = db.prepare('SELECT * FROM routes').all();
  const peerNameById = new Map(rawPeers.map(p => [p.id, p.name]));
  // groups of gateways, and the names beside the numbers of other rows (backupTargets.js)
  const targets = require('./backupTargets');
  const gatewayPools = targets.pools(db);
  const poolNameById = new Map(gatewayPools.map((p) => [p.pool_ref, p.name]));
  const zoneById = new Map(db.prepare('SELECT id, domain FROM domains').all().map((d) => [d.id, d.domain]));
  const byNumber = [(id) => peerNameById.get(id), (id) => poolNameById.get(id)];
  const routes = rawRoutes.map(r => {
    const entry = pickColumns(r, routeCols);
    entry.peer_name = r.peer_id ? (peerNameById.get(r.peer_id) || null) : null;
    entry.target_peer_name = r.target_peer_id ? (peerNameById.get(r.target_peer_id) || null) : null;
    const aclPeerRows = db.prepare(`
      SELECT p.name FROM route_peer_acl rpa
      JOIN peers p ON p.id = rpa.peer_id
      WHERE rpa.route_id = ?
    `).all(r.id);
    entry.acl_peer_names = aclPeerRows.map(p => p.name);
    // Groups released for the route (route_group_acl); group ids are kept.
    try {
      entry.group_refs = db.prepare('SELECT group_id FROM route_group_acl WHERE route_id = ? ORDER BY group_id').all(r.id).map(g => g.group_id);
    } catch { entry.group_refs = []; }
    Object.assign(entry, targets.names(r, ...byNumber));
    entry.access_rules = require('./backupRules').rulesOf(db, 'route', r.id);
    delete entry.id;
    delete entry.peer_id;
    delete entry.target_peer_id;
    // Runtime-only state (rebuilt by monitor / circuit breaker)
    delete entry.circuit_breaker_status;
    delete entry.cb_failure_count;
    delete entry.cb_opened_at;
    return entry;
  });

  // ── rdp_routes (the old stock of the former Remote Desktops, kept until the plugin
  //    „Fernzugriff“ took it over: plugins/legacy.js `remote`) ─────────────────────
  let rdpRoutes = [];
  try {
    const rdpCols = columnsOf(db, 'rdp_routes');
    if (rdpCols.length > 0) {
      const rawRdp = db.prepare('SELECT * FROM rdp_routes').all();
      rdpRoutes = rawRdp.map(rr => {
        const entry = pickColumns(rr, rdpCols);
        entry.gateway_peer_name = rr.gateway_peer_id ? (peerNameById.get(rr.gateway_peer_id) || null) : null;
        entry.target_pool_name = poolNameById.get(rr.gateway_pool_id) || null;
        delete entry.id;
        delete entry.gateway_peer_id;
        // L4-link is re-created by the service layer on sync — don't persist the fk
        delete entry.gateway_l4_route_id;
        return entry;
      });
    }
  } catch (err) { miss('rdp_routes', err); }

  // ── service_bundles (optional feature table) ────────────────
  // bundle_ref keeps the original id so routes' bundle_id can be
  // re-mapped on restore (route rows themselves are exported id-less).
  let serviceBundles = [];
  try {
    const sbCols = columnsOf(db, 'service_bundles');
    if (sbCols.length > 0) {
      serviceBundles = db.prepare('SELECT * FROM service_bundles').all().map(sb => {
        const entry = pickColumns(sb, sbCols);
        entry.bundle_ref = sb.id;
        entry.zone = sb.domain_id == null ? null : zoneById.get(sb.domain_id) || null;
        delete entry.id;
        return entry;
      });
    }
  } catch (err) { miss('service_bundles', err); }

  // ── users ───────────────────────────────────────────────────
  let users = [];
  try {
    const userCols = columnsOf(db, 'users');
    const rawUsers = db.prepare('SELECT * FROM users').all();
    users = rawUsers.map(u => {
      const entry = pickColumns(u, userCols);
      // user_ref: the id is restored as it was, so user ids stored elsewhere
      // (routes/rdp_routes.user_ids, plugin data) keep pointing at the person.
      entry.user_ref = u.id;
      delete entry.id;
      return entry;
    });
  } catch (err) { miss('users', err); }

  // ── user_avatars (profile pictures, docs/feature-avatars.md) ─
  // Owner by username, the picture as base64; avatar_id is kept so the
  // picture URLs stay the same after a restore.
  let userAvatars = [];
  try {
    userAvatars = db.prepare(`SELECT u.username AS user_name, a.avatar_id, a.mime, a.data, a.updated_at
      FROM user_avatars a JOIN users u ON u.id = a.user_id ORDER BY a.user_id`).all()
      .map(a => ({ user_name: a.user_name, avatar_id: a.avatar_id, mime: a.mime, data: Buffer.from(a.data).toString('base64'), updated_at: a.updated_at }));
  } catch (err) { miss('user_avatars', err); }

  // ── the user profile (docs/feature-user-profile.md) ─────────
  // Owner by username. A number stays encrypted with the server's key (number_enc) next to its keyed hash; codes of
  // unconfirmed addresses are not kept (a new one is sent). The hashes of the own messenger logins are not backed up:
  // the next whoami makes them again.
  let userPhones = [];
  let userEmails = [];
  try {
    userPhones = db.prepare(`SELECT u.username AS user_name, p.kind, p.number_enc, p.number_hash, p.visibility, p.use_for_recognition,
        p.state, p.confirmed_at, p.created_at, p.updated_at FROM user_phones p JOIN users u ON u.id = p.user_id ORDER BY p.id`).all();
    userEmails = db.prepare(`SELECT u.username AS user_name, e.address, e.address_lc, e.state, e.confirmed_at, e.created_at
      FROM user_emails e JOIN users u ON u.id = e.user_id ORDER BY e.id`).all();
  } catch (err) { miss('user_profile', err); }
  // "Meine Orte" (services/places.js): with their ids — plugins keep the reference 'profile:<id>'
  let userPlaces = [];
  let userPlaceUsage = [];
  try {
    userPlaces = db.prepare(`SELECT p.id, u.username AS user_name, p.name, p.icon, p.lat, p.lon, p.radius_m, p.address, p.visibility, p.source, p.source_ref,
        p.created_at, p.updated_at, p.last_used_at FROM user_places p JOIN users u ON u.id = p.user_id ORDER BY p.id`).all();
    userPlaceUsage = db.prepare('SELECT place_id, plugin, kind, count, updated_at FROM user_place_usage ORDER BY place_id, plugin, kind').all();
  } catch (err) { miss('user_places', err); }

  // ── person groups (docs/groups.md) ──────────────────────────
  // Group ids are kept (group_ref) — rdp_routes.group_ids, route group_refs
  // and plugin data refer to them. Members and invitation creators by
  // username; invitations as their SHA-256 hashes only.
  const groupsData = exportGroups(db, miss);

  // ── directory sync (docs/groups.md "Verzeichnis-Abgleich") ──
  // Connections with their id (groups' source 'directory:<id>' names it)
  // and the secret exactly as stored (encrypted with GC_ENCRYPTION_KEY);
  // links and conflicts with user_ref + username. The run log is not
  // exported.
  const directoryData = exportDirectories(db, peerNameById, miss);

  // ── storage targets (docs/storage-targets.md) ──
  // With their id (plugin media areas name it) and the secret exactly as
  // stored; an SMB target through a peer / L4 route names it by peer name /
  // route domain (both get new ids on restore). The files on a target are
  // never part of the backup.
  const storageTargets = exportStorageTargets(db, peerNameById, miss);

  // ── api_tokens (resolve peer_id/user_id via names) ──────────
  let apiTokens = [];
  try {
    const tokenCols = columnsOf(db, 'api_tokens');
    const rawTokens = db.prepare('SELECT * FROM api_tokens').all();
    const userNameById = new Map((users.length ? db.prepare('SELECT id, username FROM users').all() : []).map(u => [u.id, u.username]));
    apiTokens = rawTokens.map(t => {
      const entry = pickColumns(t, tokenCols);
      entry.peer_name = t.peer_id ? (peerNameById.get(t.peer_id) || null) : null;
      entry.user_name = t.user_id ? (userNameById.get(t.user_id) || null) : null;
      delete entry.id;
      delete entry.peer_id;
      delete entry.user_id;
      return entry;
    });
  } catch (err) { miss('api_tokens', err); }

  // ── tags registry ───────────────────────────────────────────
  let tags = [];
  try {
    const tagCols = columnsOf(db, 'tags');
    const rawTags = db.prepare('SELECT * FROM tags').all();
    tags = rawTags.map(t => { const e = pickColumns(t, tagCols); delete e.id; return e; });
  } catch (err) { miss('tags', err); }

  // ── gateway_locations (Gateway-Standorte; ids are re-made from the name) ─
  let gatewayLocations = [];
  const locationNameById = new Map();
  try {
    for (const l of db.prepare('SELECT * FROM gateway_locations ORDER BY id').all()) {
      locationNameById.set(l.id, l.name);
      gatewayLocations.push({ name: l.name, street: l.street, postal_code: l.postal_code, city: l.city, country: l.country,
        created_at: l.created_at, updated_at: l.updated_at });
    }
  } catch (err) { miss('gateway_locations', err); }

  // ── gateway_meta (resolve peer_id → peer_name, location_id → location_name) ─
  let gatewayMeta = [];
  try {
    const gmCols = columnsOf(db, 'gateway_meta');
    const rawGm = db.prepare('SELECT * FROM gateway_meta').all();
    gatewayMeta = rawGm.map(g => {
      const entry = pickColumns(g, gmCols);
      // keys waiting for the gateway ("Schlüssel erneuern") are a moment's state, never part of a backup
      for (const k of Object.keys(entry)) if (k.startsWith('rekey_')) delete entry[k];
      entry.peer_name = peerNameById.get(g.peer_id) || null;
      delete entry.peer_id;
      if ('location_id' in entry) {
        entry.location_name = g.location_id ? (locationNameById.get(g.location_id) || null) : null;
        delete entry.location_id;
      }
      return entry;
    });
  } catch (err) { miss('gateway_meta', err); }

  // ── settings / webhooks / route_auth (unchanged) ────────────
  // of a network change on trial the values before it: nobody has said yet that it works (services/netTrial.js)
  // … and without what only holds on this server right now: questions about the home that are open or were answered (backupKeep.js TODAY),
  // which would hold the address of a DNS provider in the clear as well
  const ofToday = require('./backupKeep').TODAY;
  const settings = require('./netTrial').untried(db.prepare('SELECT key, value FROM settings').all()).filter((s) => !ofToday.includes(s.key) && !require('./plugins/counters').ofHere(s.key));

  const rawWebhooks = db.prepare('SELECT * FROM webhooks').all();
  const webhooks = rawWebhooks.map(w => ({
    url: w.url,
    events: w.events,
    description: w.description,
    enabled: w.enabled,
  }));

  const rawRouteAuth = db.prepare('SELECT * FROM route_auth').all();
  const routeAuth = rawRouteAuth.map(ra => {
    const route = db.prepare('SELECT domain FROM routes WHERE id = ?').get(ra.route_id);
    return {
      route_domain: route ? route.domain : null,
      auth_type: ra.auth_type,
      email: ra.email,
      password_hash: ra.password_hash,
      totp_secret_encrypted: ra.totp_secret_encrypted || null,
      two_factor_enabled: ra.two_factor_enabled,
      two_factor_method: ra.two_factor_method,
      session_max_age: ra.session_max_age,
      app_login: ra.app_login ? 1 : 0,
      created_at: ra.created_at,
      updated_at: ra.updated_at,
    };
  }).filter(ra => ra.route_domain);

  return {
    version: BACKUP_VERSION,
    created_at: new Date().toISOString(),
    data: {
      peer_groups: peerGroups,
      peers,
      routes,
      rdp_routes: rdpRoutes,
      service_bundles: serviceBundles,
      users,
      user_avatars: userAvatars,
      user_phones: userPhones,
      user_emails: userEmails,
      user_places: userPlaces,
      user_place_usage: userPlaceUsage,
      groups: groupsData.groups,
      group_members: groupsData.members,
      group_invites: groupsData.invites,
      directories: directoryData.directories,
      directory_links: directoryData.links,
      directory_conflicts: directoryData.conflicts,
      storage_targets: storageTargets,
      // AI service (services/ai/): providers with their keys encrypted as stored, the plugin policy
      ai: part('ai', () => require('./ai').exportBackup()),
      // key vault of gc.remote (services/remote/vault.js): handles of the plugin "Fernzugriff", ciphertext as stored
      remote_vault: part('remote_vault', () => require('./remote/vault').exportBackup()),
      // pinned SSH host keys of gc.remote (stage 3): a restore trusts no key anew
      remote_host_keys: part('remote_host_keys', () => require('./remote/hostKeys').exportBackup()),
      // where lines of the GateControl SSH key stand (services/gatewaySsh/lines.js): addresses, accounts, fingerprints — no key
      core_key_lines: part('core_key_lines', () => require('./gatewaySsh/lines').exportBackup()),
      api_tokens: apiTokens,
      tags,
      gateway_locations: gatewayLocations,
      gateway_meta: gatewayMeta,
      gateway_pools: gatewayPools,
      domains: require('./backupZones').domains(db, ...byNumber),
      egress_routes: require('./backupZones').ways(db, ...byNumber),
      // what is set up at home on the gateways (backupHome.js)
      home: part('home', () => require('./backupHome').exportHome(db)),
      settings,
      webhooks,
      route_auth: routeAuth,
      empty_lists: 'nobody', // what an access list without a device means in this file (emptyLists.asBefore)
      plugins: null, // collectBackup()
      builtin_integrations: exportBuiltin(db, miss),
      // Einstellungen › Sicherheit: bans set by hand (the automatic ones are
      // short-lived) and the "Ist Absicht" confirmations of routes; the
      // settings of these pages are settings rows above.
      security: exportSecurity(miss),
    },
  };
}

function exportSecurity(miss) {
  const out = {};
  try { out.ip_blocks_manual = require('./ipBlock').exportBackup(); } catch (err) { miss('ip_blocks', err); }
  try { out.route_guard_acks = require('./routeGuard').exportBackup(); } catch (err) { miss('route_guard_acks', err); }
  try { out.scan_exceptions = require('./scan').exportBackup(); } catch (err) { miss('scan_exceptions', err); }
  return out;
}

/** Restore what exportSecurity() wrote (after the routes: confirmations map by domain). */
function restoreSecurity(sec, parts) {
  if (!sec || typeof sec !== 'object') return;
  try { require('./ipBlock').rebuild(); } catch (err) { parts.lost('ip_blocks', err); }
  try { require('./routeGuard').restoreBackup(sec.route_guard_acks, parts.skip('route_guard_acks')); } catch (err) { parts.lost('route_guard_acks', err); }
  try { require('./scan').restoreBackup(sec.scan_exceptions, parts.skip('scan_exceptions')); } catch (err) { parts.lost('scan_exceptions', err); }
}

function exportGroups(db, miss) {
  const out = { groups: [], members: [], invites: [] };
  try {
    const userName = new Map(db.prepare('SELECT id, username FROM users').all().map(u => [u.id, u.username]));
    const gCols = columnsOf(db, 'groups');
    out.groups = db.prepare('SELECT * FROM groups ORDER BY id').all().map(g => {
      const e = pickColumns(g, gCols);
      e.group_ref = g.id;
      e.parent_ref = g.parent_id == null ? null : g.parent_id;
      delete e.id;
      delete e.parent_id;
      return e;
    });
    out.members = db.prepare('SELECT * FROM group_members ORDER BY group_id, user_id').all().map(m => ({
      group_ref: m.group_id, user_name: userName.get(m.user_id) || null, role: m.role, source: m.source,
      added_by_name: m.added_by != null ? (userName.get(m.added_by) || null) : null, added_at: m.added_at,
    })).filter(m => m.user_name);
    out.invites = db.prepare('SELECT * FROM group_invites ORDER BY created_at').all().map(i => ({
      token_hash: i.token_hash, group_ref: i.group_id, role: i.role,
      created_by_name: i.created_by != null ? (userName.get(i.created_by) || null) : null,
      created_at: i.created_at, expires_at: i.expires_at, max_uses: i.max_uses, uses: i.uses,
    }));
  } catch (err) { miss('groups', err); }
  return out;
}

/**
 * Restore person groups (inside the restore transaction): group ids as they
 * were, parents before children; members / invitation creators by username.
 * Returns the set of restored group ids.
 */
function restoreGroups(db, { groups, members, invites }, userIdByName, parts) {
  // Leaves first (parent_id is ON DELETE RESTRICT); members, invitations and
  // route_group_acl go with their group (FK cascade).
  parts.empty('groups', () => {
    const delLeaves = db.prepare('DELETE FROM groups WHERE id NOT IN (SELECT parent_id FROM groups WHERE parent_id IS NOT NULL)');
    for (let i = 0; i < 10 && delLeaves.run().changes > 0; i++) { /* next level */ }
  });
  const restored = new Set();
  const whole = (g) => g && Number.isSafeInteger(g.group_ref) && g.group_ref > 0 && g.name && g.kind;
  for (const g of groups || []) if (!whole(g)) parts.lost('groups', 'not valid', g && g.name);
  const pending = (groups || []).filter(whole);
  let progress = true;
  while (pending.length && progress) {
    progress = false;
    for (let i = 0; i < pending.length; i++) {
      const g = pending[i];
      const parent = g.parent_ref == null ? null : g.parent_ref;
      if (parent != null && !restored.has(parent) && pending.some(p => p.group_ref === parent)) continue;
      pending.splice(i--, 1);
      progress = true;
      try {
        const row = older(db, 'groups', { ...g, parent_id: parent != null && restored.has(parent) ? parent : null });
        const cols = columnsOf(db, 'groups').filter(c => c !== 'id');
        db.prepare(`INSERT INTO groups (id, ${cols.join(', ')}) VALUES (?, ${cols.map(() => '?').join(', ')})`)
          .run(g.group_ref, ...cols.map(c => (row[c] === undefined ? null : row[c])));
        restored.add(g.group_ref);
      } catch (e) { parts.must('groups', e, g.name); }
    }
  }
  // a parent of a parent of …: in a circle
  if (pending.length) parts.must('groups', new Error('its parent is not there'), pending[0].name);
  const insMember = db.prepare('INSERT OR IGNORE INTO group_members (group_id, user_id, role, source, added_by, added_at) VALUES (?, ?, ?, ?, ?, COALESCE(?, datetime(\'now\')))');
  for (const m of members || []) {
    const uid = m && userIdByName.get(m.user_name);
    if (!uid || !restored.has(m.group_ref)) { parts.lost('group_members', 'the person or the group is not there', m && m.user_name); continue; }
    try {
      insMember.run(m.group_ref, uid, m.role || 'member', m.source || 'local',
        m.added_by_name ? (userIdByName.get(m.added_by_name) || null) : null, m.added_at || null);
    } catch (e) { parts.must('group_members', e, m.user_name); }
  }
  const insInvite = db.prepare(`INSERT OR IGNORE INTO group_invites (token_hash, group_id, role, created_by, created_at, expires_at, max_uses, uses)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const i of invites || []) {
    if (!i || typeof i.token_hash !== 'string' || !/^[0-9a-f]{64}$/.test(i.token_hash) || !restored.has(i.group_ref)) { parts.lost('group_invites', 'not valid'); continue; }
    try {
      insInvite.run(i.token_hash, i.group_ref, i.role || 'member', i.created_by_name ? (userIdByName.get(i.created_by_name) || null) : null,
        i.created_at || new Date().toISOString(), i.expires_at || new Date().toISOString(), i.max_uses == null ? null : i.max_uses, i.uses || 0);
    } catch (e) { parts.lost('group_invites', e); }
  }
  return restored;
}

function exportDirectories(db, peerNameById, miss) {
  const out = { directories: [], links: [], conflicts: [] };
  try {
    if (!columnsOf(db, 'directories').length) return out;
    const userName = new Map(db.prepare('SELECT id, username FROM users').all().map(u => [u.id, u.username]));
    const dCols = columnsOf(db, 'directories');
    out.directories = db.prepare('SELECT * FROM directories ORDER BY id').all().map(d => {
      const e = pickColumns(d, dCols);
      e.directory_ref = d.id;
      delete e.id;
      return e;
    });
    const lCols = columnsOf(db, 'directory_links');
    out.links = db.prepare('SELECT * FROM directory_links ORDER BY user_id').all().map(l => {
      const e = pickColumns(l, lCols);
      e.user_ref = l.user_id;
      e.user_name = userName.get(l.user_id) || null;
      e.directory_ref = l.directory_id;
      // the peers the sync disabled, by name (peers get new ids on restore)
      let peerIds = [];
      try { peerIds = JSON.parse(l.disabled_peer_ids || '[]'); } catch { peerIds = []; }
      e.disabled_peer_names = Array.isArray(peerIds) ? peerIds.map(id => peerNameById.get(Number(id))).filter(Boolean) : [];
      delete e.user_id;
      delete e.directory_id;
      delete e.disabled_peer_ids;
      return e;
    }).filter(l => l.user_name);
    const cCols = columnsOf(db, 'directory_conflicts');
    out.conflicts = db.prepare('SELECT * FROM directory_conflicts ORDER BY id').all().map(c => {
      const e = pickColumns(c, cCols);
      e.directory_ref = c.directory_id;
      e.user_ref = c.user_id == null ? null : c.user_id;
      e.user_name = c.user_id == null ? null : (userName.get(c.user_id) || null);
      e.resolved_by_name = c.resolved_by == null ? null : (userName.get(c.resolved_by) || null);
      delete e.id;
      delete e.directory_id;
      delete e.user_id;
      delete e.resolved_by;
      return e;
    });
  } catch (err) { miss('directories', err); }
  return out;
}

function exportStorageTargets(db, peerNameById, miss) {
  try {
    if (!columnsOf(db, 'storage_targets').length) return [];
    const routeDomain = new Map(db.prepare('SELECT id, domain FROM routes').all().map(r => [r.id, r.domain]));
    return db.prepare('SELECT * FROM storage_targets ORDER BY id').all().map(t => {
      let config = {};
      try { config = JSON.parse(t.config_json || '{}'); } catch { config = {}; }
      if (!config || typeof config !== 'object') config = {};
      if (config.via && config.via.kind === 'peer') config.via = { kind: 'peer', peer_name: peerNameById.get(config.via.peerId) || null, port: config.via.port || null };
      else if (config.via && config.via.kind === 'route') config.via = { kind: 'route', route_domain: routeDomain.get(config.via.routeId) || null };
      return { target_ref: t.id, kind: t.kind, label: t.label, config, secret_enc: t.secret_enc || null, retired_at: t.retired_at || null, created_at: t.created_at, updated_at: t.updated_at };
    });
  } catch (err) {
    miss('storage_targets', err);
    return [];
  }
}

/**
 * Restore the storage targets (inside the restore transaction, after peers
 * and routes): ids as they were (plugin media areas name them), peer / route
 * of an SMB / WebDAV target found again by name / domain (missing → the target stays,
 * unreachable until edited). A secret from another GC_ENCRYPTION_KEY is kept
 * as it is: the target shows "Passwort neu eingeben". Returns the count.
 */
function restoreStorageTargets(db, rows, { peerIdMap, routeIdByDomain, parts }) {
  if (!columnsOf(db, 'storage_targets').length) return 0;
  parts.empty('storage_targets', () => db.prepare('DELETE FROM storage_targets').run());
  const ins = db.prepare(`INSERT INTO storage_targets (id, kind, label, config_json, secret_enc, created_at, updated_at, retired_at)
    VALUES (?, ?, ?, ?, ?, COALESCE(?, datetime('now')), COALESCE(?, datetime('now')), ?)`);
  let n = 0;
  for (const t of rows || []) {
    if (!t || !Number.isSafeInteger(t.target_ref) || t.target_ref < 1 || !['local', 'smb', 'webdav', 's3', 'gdrive', 'onedrive'].includes(t.kind) || typeof t.label !== 'string') { parts.lost('storage_targets', 'not valid', t && t.label); continue; }
    const config = t.config && typeof t.config === 'object' ? { ...t.config } : {};
    if (config.via && config.via.kind === 'peer') config.via = { kind: 'peer', peerId: (config.via.peer_name && peerIdMap.get(config.via.peer_name)) || 0, port: config.via.port || 445 };
    else if (config.via && config.via.kind === 'route') config.via = { kind: 'route', routeId: (config.via.route_domain && routeIdByDomain.get(config.via.route_domain)) || 0 };
    try {
      ins.run(t.target_ref, t.kind, t.label.slice(0, 60), JSON.stringify(config), typeof t.secret_enc === 'string' ? t.secret_enc : null,
        t.created_at || null, t.updated_at || null, typeof t.retired_at === 'string' ? t.retired_at : null);
      n++;
    } catch (err) { parts.must('storage_targets', err, t.label); }
  }
  return n;
}

/**
 * Restore the directory connections (inside the restore transaction, after
 * users and groups): ids as they were, the secret as stored. A secret this
 * server cannot decrypt (backup from a server with another GC_ENCRYPTION_KEY)
 * is dropped — the connection stays, is marked as needing the secret again
 * (`needsSecret`) and does not sync until an admin enters it. Links and
 * conflicts find their account by the restored id (user_ref), else by
 * username. Returns { count, secretReentry: [name] }.
 */
function restoreDirectories(db, { directories, links, conflicts }, { userIdMap, userIdByName, peerIdMap, oldPeers = false, parts }) {
  const result = { count: 0, secretReentry: [] };
  const dCols = columnsOf(db, 'directories');
  if (!dCols.length) return result;
  parts.empty('directories', () => {
    // The delta position of the sync is not saved: after a restore the first
    // run of every directory reads everything (sync.js "Delta").
    if (columnsOf(db, 'directory_sync_state').length) db.prepare('DELETE FROM directory_sync_state').run();
    db.prepare('DELETE FROM directory_runs').run();
    db.prepare('DELETE FROM directory_conflicts').run();
    db.prepare('DELETE FROM directory_links').run();
    db.prepare('DELETE FROM directories').run();
  });
  const userExists = db.prepare('SELECT 1 FROM users WHERE id = ?');
  const userOf = (ref, name) => {
    const byRef = Number.isSafeInteger(ref) && userIdMap.has(ref) ? userIdMap.get(ref) : null;
    const id = byRef || (name ? userIdByName.get(name) : null) || null;
    return id && userExists.get(id) ? id : null;
  };
  const groupExists = db.prepare('SELECT 1 FROM groups WHERE id = ?');
  const restored = new Set();
  const cols = dCols.filter(c => c !== 'id');
  const ins = db.prepare(`INSERT INTO directories (id, ${cols.join(', ')}) VALUES (?, ${cols.map(() => '?').join(', ')})`);
  for (const d of directories || []) {
    if (!d || !Number.isSafeInteger(d.directory_ref) || d.directory_ref < 1 || !d.kind || !d.name) { parts.lost('directories', 'not valid', d && d.name); continue; }
    const row = older(db, 'directories', d);
    if (row.secret_enc) {
      try { decrypt(String(row.secret_enc)); } catch {
        row.secret_enc = null;
        result.secretReentry.push(d.name);
      }
    }
    if (row.parent_group_id != null && !groupExists.get(row.parent_group_id)) row.parent_group_id = null;
    // a stopped run waits in directory_runs, which is not restored
    if (row.last_status === 'pending') row.last_status = null;
    try {
      ins.run(d.directory_ref, ...cols.map(c => (row[c] === undefined ? null : row[c])));
      restored.add(d.directory_ref);
      result.count++;
    } catch (e) { parts.must('directories', e, d.name); }
  }
  const lCols = columnsOf(db, 'directory_links').filter(c => !['user_id', 'directory_id', 'disabled_peer_ids'].includes(c));
  const insLink = db.prepare(`INSERT OR IGNORE INTO directory_links (user_id, directory_id, disabled_peer_ids, ${lCols.join(', ')})
    VALUES (?, ?, ?, ${lCols.map(() => '?').join(', ')})`);
  for (const l of olderRows(db, 'directory_links', links)) {
    if (!l || !restored.has(l.directory_ref) || !l.external_id) { parts.lost('directory_links', 'not valid', l && l.user_name); continue; }
    const uid = userOf(l.user_ref, l.user_name);
    if (!uid) { parts.lost('directory_links', 'the person is not there', l.user_name); continue; }
    const peers = Array.isArray(l.disabled_peer_names) ? l.disabled_peer_names.map(n => peerIdMap.get(n)).filter(Boolean) : [];
    // a file from before peers.off_reason: what the sync had switched off comes back with the account, as it did
    if (oldPeers) for (const id of peers) db.prepare("UPDATE peers SET off_reason = 'directory' WHERE id = ? AND enabled = 0 AND off_reason IS NULL").run(id);
    try {
      insLink.run(uid, l.directory_ref, peers.length ? JSON.stringify(peers.map(Number)) : null, ...lCols.map(c => (l[c] === undefined ? null : l[c])));
    } catch (e) { parts.must('directory_links', e, l.user_name); }
  }
  const cCols = columnsOf(db, 'directory_conflicts').filter(c => !['id', 'directory_id', 'user_id', 'resolved_by'].includes(c));
  const insConflict = db.prepare(`INSERT OR IGNORE INTO directory_conflicts (directory_id, user_id, resolved_by, ${cCols.join(', ')})
    VALUES (?, ?, ?, ${cCols.map(() => '?').join(', ')})`);
  for (const c of olderRows(db, 'directory_conflicts', conflicts)) {
    if (!c || !restored.has(c.directory_ref) || !c.external_id) { parts.lost('directory_conflicts', 'not valid'); continue; }
    const uid = c.user_ref == null && !c.user_name ? null : userOf(c.user_ref, c.user_name);
    // an open conflict about an account that is not there is moot
    if (!uid && c.status === 'open') continue;
    try {
      insConflict.run(c.directory_ref, uid, c.resolved_by_name ? (userIdByName.get(c.resolved_by_name) || null) : null,
        ...cCols.map(k => (c[k] === undefined ? null : c[k])));
    } catch (e) { parts.lost('directory_conflicts', e); }
  }
  return result;
}

// user_ids / group_ids JSON of a restored row, re-mapped. Ids the map does
// not know become 0 (NOBODY) so the entry stays closed and never names a
// different person (services/groupAccess.js).
function remapIdList(json, map) {
  if (!map || json == null || json === '') return json;
  let v;
  try { v = JSON.parse(json); } catch { return json; }
  if (!Array.isArray(v) || !v.length) return json;
  const out = [...new Set(v.map(x => (map.has(Number(x)) ? map.get(Number(x)) : 0)))];
  return JSON.stringify(out);
}

function exportBuiltin(db, miss) {
  try { return require('./builtinBackup').exportAll(db); } catch (err) {
    miss('builtin', err);
    return {};
  }
}

async function exportPluginsRaw(miss) {
  try { return await require('./plugins/backup').exportAllRaw(); } catch (err) {
    miss('plugins', err);
    return [];
  }
}

/** "10.8.0.5/32, fd00::5/128": addresses with or without a length, nothing else. */
function isAddressList(v) {
  const net = require('node:net');
  return typeof v === 'string' && v.split(',').every((x) => { const [ip, bits, more] = x.trim().split('/'); const kind = net.isIP(ip); return kind !== 0 && more === undefined && (bits === undefined || (/^\d{1,3}$/.test(bits) && Number(bits) <= (kind === 4 ? 32 : 128))); });
}
const isNumber = (v) => typeof v === 'number' || /^\d+$/.test(String(v).trim());

/**
 * Validate backup data structure
 */
function validateBackup(backup) {
  const errors = [];

  if (!backup || typeof backup !== 'object') {
    return ['Invalid backup: not a JSON object'];
  }
  if (!SUPPORTED_VERSIONS.includes(backup.version)) {
    errors.push(`Unsupported backup version: ${backup.version} (expected ${SUPPORTED_VERSIONS.join(', ')})`);
  }
  if (!backup.data || typeof backup.data !== 'object') {
    errors.push('Invalid backup: missing data section');
  }
  if (errors.length > 0) return errors;

  const { peers, routes, settings, webhooks } = backup.data;

  if (!Array.isArray(peers)) errors.push('Invalid backup: peers must be an array');
  if (!Array.isArray(routes)) errors.push('Invalid backup: routes must be an array');
  if (!Array.isArray(settings)) errors.push('Invalid backup: settings must be an array');
  if (!Array.isArray(webhooks)) errors.push('Invalid backup: webhooks must be an array');

  if (errors.length > 0) return errors;

  for (const [what, rows] of [['Peer', peers], ['Route', routes], ['Setting', settings], ['Webhook', webhooks],
    ...['peer_groups', 'users', 'groups', 'api_tokens', 'tags', 'gateway_meta', 'route_auth', 'rdp_routes', 'service_bundles'].map((k) => [k, Array.isArray(backup.data[k]) ? backup.data[k] : []])]) rows.forEach((r, i) => { if (!r || typeof r !== 'object') errors.push(`${what} #${i + 1}: cannot be read`); });
  if (errors.length > 0) return errors;
  const keys = new Set();

  for (let i = 0; i < peers.length; i++) {
    const p = peers[i];
    if (p.public_key && keys.has(p.public_key)) errors.push(`Peer #${i + 1}: public_key is there twice`);
    keys.add(p.public_key);
    if (!p.name) errors.push(`Peer #${i + 1}: missing name`);
    else {
      const nameErr = validatePeerName(p.name);
      if (nameErr) errors.push(`Peer #${i + 1}: ${nameErr}`);
    }
    if (!p.public_key) errors.push(`Peer #${i + 1}: missing public_key`);
    if (!p.allowed_ips) errors.push(`Peer #${i + 1}: missing allowed_ips`);
    else if (!isAddressList(p.allowed_ips)) errors.push(`Peer #${i + 1}: invalid allowed_ips`);
  }

  for (let i = 0; i < routes.length; i++) {
    const r = routes[i];
    if (!r.domain && r.route_type !== 'l4') {
      errors.push(`Route #${i + 1}: missing domain`);
    } else if (r.domain) {
      const domErr = validateDomain(r.domain);
      if (domErr) errors.push(`Route #${i + 1}: ${domErr}`);
    }
    if (r.target_port) {
      const portErr = isNumber(r.target_port) ? validatePort(r.target_port) : 'Port must be a number';
      if (portErr) errors.push(`Route #${i + 1}: ${portErr}`);
    }
    if (r.target_ip) {
      const ipErr = validateIp(r.target_ip);
      if (ipErr) errors.push(`Route #${i + 1}: ${ipErr}`);
    }
    if (r.l4_listen_port && !parsePortRange(String(r.l4_listen_port))) errors.push(`Route #${i + 1}: invalid listen port`);
  }

  errors.push(...require('./backupRules').validate(backup.data));
  errors.push(...require('./backupTargets').validate(backup.data));
  errors.push(...require('./backupZones').validate(backup.data));
  errors.push(...require('./plugins/backup').validate(backup.data.plugins));
  errors.push(...require('./builtinBackup').validate(backup.data.builtin_integrations));
  errors.push(...require('./bridges/backup').validate(backup.data.bridges));

  if (webhooks) {
    for (let i = 0; i < webhooks.length; i++) {
      const w = webhooks[i];
      if (w.url) {
        try { validateWebhookUrl(w.url); } catch (e) {
          errors.push(`Webhook #${i + 1}: ${e.message}`);
        }
      }
    }
  }

  return errors;
}

/**
 * Get summary of backup contents
 */
/** Entries without a target in this file, and those that stay with the gateway that stood in (backupTargets.js) */
function targetsLook(data) { return { ...require('./backupTargets').look(data, require('./backupKeep').known(data)), ways: require('./backupZones').look(data, require('./backupKeep').known(data)) }; }
function rulesLook(data) {
  const { lost, without } = require('./backupRules').look(data, require('./backupKeep').known(data));
  return { rules_lost: lost, rules_without: without };
}

function getBackupSummary(backup) {
  const d = backup.data || {};
  return {
    version: backup.version,
    created_at: backup.created_at,
    peer_groups: (d.peer_groups || []).length,
    peers: (d.peers || []).length,
    routes: (d.routes || []).length,
    rdp_routes: (d.rdp_routes || []).length,
    service_bundles: (d.service_bundles || []).length,
    users: (d.users || []).length,
    user_avatars: (d.user_avatars || []).length,
    user_phones: (d.user_phones || []).length,
    user_places: (d.user_places || []).length,
    groups: (d.groups || []).length,
    group_members: (d.group_members || []).length,
    directories: (d.directories || []).length,
    storage_targets: (d.storage_targets || []).length,
    api_tokens: (d.api_tokens || []).length,
    tags: (d.tags || []).length,
    gateway_locations: (d.gateway_locations || []).length,
    gateway_meta: (d.gateway_meta || []).length,
    settings: (d.settings || []).length,
    webhooks: (d.webhooks || []).length,
    route_auth: (d.route_auth || []).length,
    plugins: Array.isArray(d.plugins) ? d.plugins.length : 0,
    // plugins of which a part is missing in this backup (too large / read error)
    plugins_incomplete: [...ownPartsOf(backup.plugins_incomplete), ...incompleteOf(d.plugins)],
    // format 5 restores the complete plugin state (plugins not in it are removed)
    plugin_aware: backup.version >= 5 && Array.isArray(d.plugins),
    // the messenger bridges' state: { snapshot, at, bytes, rooms } or null
    bridges: require('./bridges/backup').summaryOf(d.bridges),
    // what stays as it is today, and what does not come back (backupKeep.js)
    ...require('./backupKeep').look(d),
    targets: targetsLook(d),
    // devices and entries whose time rules may find nobody in this file, and a file that has none (backupRules.js)
    ...rulesLook(d),
  };
}

// Verify every encrypted field in settings/route_auth/rdp_routes can be
// decrypted under the current GC_ENCRYPTION_KEY. Without this check, a
// restore from a mismatched backup would leave silent-null credentials
// that only surface when SMTP/TOTP/RDP actually gets exercised.
const ENCRYPTED_SETTINGS_KEYS = new Set([
  'smtp_password_encrypted',
  // Virenscan: the abuse.ch Auth-Key of the malware list (services/scan/hashlist.js)
  'scan.abusech_key_encrypted',
  'license_signing_key_encrypted',
  // OAuth apps of the cloud accounts (docs/cloud-accounts.md)
  'cloud.google.client_secret_encrypted',
  'cloud.microsoft.client_secret_encrypted',
  // DNS provider of the wildcard certificate of the VPN zone (services/vpnCert.js)
  'vpn_cert.credentials_encrypted',
]);

function validateEncryptedFields(data) {
  const errors = [];
  const settings = data.settings || [];
  for (const s of settings) {
    if (!ENCRYPTED_SETTINGS_KEYS.has(s.key) || !s.value) continue;
    try { decrypt(s.value); }
    catch { errors.push(`Setting "${s.key}": cannot decrypt — backup was created with a different GC_ENCRYPTION_KEY`); }
  }
  const ra = data.route_auth || [];
  for (let i = 0; i < ra.length; i++) {
    if (!ra[i].totp_secret_encrypted) continue;
    try { decrypt(ra[i].totp_secret_encrypted); }
    catch { errors.push(`route_auth #${i + 1}: cannot decrypt totp secret`); }
  }
  const pl = Array.isArray(data.plugins) ? data.plugins : [];
  for (const p of pl) {
    const enc = [];
    if (p && p.license && p.license.key_encrypted) enc.push(['licence key', p.license.key_encrypted]);
    if (p && p.secret_settings && typeof p.secret_settings === 'object') for (const [k, v] of Object.entries(p.secret_settings)) enc.push([`setting ${k}`, v]);
    if (p && Array.isArray(p.media)) p.media.forEach((f, i) => { if (f && f.key) enc.push([`media #${i + 1}`, f.key]); });
    if (p && p.media_areas && Array.isArray(p.media_areas.files)) p.media_areas.files.forEach((f, i) => { if (f && f.key) enc.push([`media area file #${i + 1}`, f.key]); });
    for (const [what, v] of enc) {
      try { decrypt(String(v)); } catch { errors.push(`plugin "${p.id}" ${what}: cannot decrypt`); }
    }
  }
  const builtin = data.builtin_integrations && typeof data.builtin_integrations === 'object' ? data.builtin_integrations : {};
  for (const [table, rows] of Object.entries(builtin)) {
    if (!Array.isArray(rows)) continue;
    rows.forEach((row, i) => {
      for (const [col, v] of Object.entries(row || {})) {
        if (!col.endsWith('_enc') || !v) continue;
        try { decrypt(String(v)); } catch { errors.push(`${table} #${i + 1} ${col}: cannot decrypt`); }
      }
    });
  }
  // the phone numbers of the user profile (docs/feature-user-profile.md)
  (Array.isArray(data.user_phones) ? data.user_phones : []).forEach((p, i) => {
    if (!p || !p.number_enc) return;
    try { decrypt(String(p.number_enc)); } catch { errors.push(`user_phones #${i + 1}: cannot decrypt`); }
  });
  for (const [what, v] of require('./bridges/backup').encryptedFields(data.bridges)) {
    try { decrypt(String(v)); } catch { errors.push(`${what}: cannot decrypt`); }
  }
  const rdp = data.rdp_routes || [];
  for (let i = 0; i < rdp.length; i++) {
    for (const key of ['username_encrypted', 'password_encrypted']) {
      if (!rdp[i][key]) continue;
      try { decrypt(rdp[i][key]); }
      catch { errors.push(`rdp_routes #${i + 1} ${key}: cannot decrypt`); }
    }
  }
  return errors;
}

// Helper: dynamically build INSERT for dynamic-column tables. Skips the
// `id` primary key so SQLite assigns fresh ids and returns the row's new
// rowid so we can rebuild FK maps.
function dynamicInsert(db, table, excludeCols, given) {
  const row = older(db, table, given);
  const cols = columnsOf(db, table).filter(c => c !== 'id' && !excludeCols.includes(c));
  const values = cols.map(c => (row[c] === undefined ? null : row[c]));
  const placeholders = cols.map(() => '?').join(', ');
  const sql = `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})`;
  return db.prepare(sql).run(...values);
}

/**
 * Restore from backup data — replaces all existing data
 */
// one after the other: the second would copy and delete what the first is still writing
let running = false;
/**
 * before: () => { filename, incomplete }, a whole backup made first (autobackup.js runBeforeRestore): with it one gets back on the page.
 *   It fails or is not complete: { code: 'backup_before', reason: 'space' | 'failed' | 'incomplete' }, nothing is put in
 * file: the name of the file that is put in; never cleaned away
 */
async function restoreBackup(backup, { before = null, file = null, homes = [] } = {}) {
  if (running) throw Object.assign(new Error('a backup is being restored already'), { code: 'running', applied: false });
  running = true;
  const state = { applied: false, copy: null, before, backup: null, homes };
  const auto = require('./autobackup');
  const copies = require('../db/preMigrationBackup');
  const dbPath = getDb().name;
  try { return await putIn(backup, state); } catch (err) {
    // whether anything has been changed: the transaction takes everything back until it is through
    err.applied = state.applied;
    // nothing has been changed: its copy is for nothing
    if (!state.applied && state.copy) { try { copies.removeSnapshot(dbPath, state.copy); } catch (e) { logger.warn({ err: e.message }, 'backup restore: the copy of a restore that failed stays'); } }
    if (!state.applied && state.backup) { try { auto.deleteBackupFile(state.backup); } catch (e) { logger.warn({ err: e.message }, 'backup restore: the backup of a restore that failed stays'); } }
    throw err;
  } finally {
    running = false;
    if (state.applied && state.backup) { try { auto.pruneBeforeRestore([file, state.backup].filter(Boolean)); } catch (e) { logger.warn({ err: e.message }, 'backup restore: older backups not removed'); } }
    if (state.applied) { try { copies.pruneRestores(dbPath, { logger, made: state.copy }); } catch (e) { logger.warn({ err: e.message }, 'backup restore: older copies not removed'); } }
  }
}
async function putIn(backup, state) {
  const parts = require('./backupParts').collector();
  const errors = validateBackup(backup);
  if (errors.length > 0) {
    throw Object.assign(new Error('Backup validation failed:\n  - ' + errors.join('\n  - ')), { code: errors.some((e) => e.includes('GC_ENCRYPTION_KEY')) ? 'other_key' : 'invalid', errors });
  }
  require('./netTrial').mayRestore();

  const db = getDb();
  const {
    peer_groups: peerGroups,
    peers,
    routes,
    rdp_routes: rdpRoutes = [],
    service_bundles: serviceBundles = [],
    users = [],
    user_avatars: userAvatars = [],
    user_phones: userPhones = [],
    user_emails: userEmails = [],
    user_places: userPlaces = [],
    user_place_usage: userPlaceUsage = [],
    groups: groupRows,
    group_members: groupMembers = [],
    group_invites: groupInvites = [],
    directories: directoryRows,
    directory_links: directoryLinks = [],
    directory_conflicts: directoryConflicts = [],
    storage_targets: storageTargetRows,
    ai: aiData,
    remote_vault: remoteVault,
    remote_host_keys: remoteHostKeys,
    core_key_lines: coreKeyLines,
    api_tokens: apiTokens = [],
    tags = [],
    gateway_locations: gatewayLocations = [],
    gateway_meta: gatewayMeta = [],
    settings,
    webhooks,
    route_auth: routeAuth,
    builtin_integrations: builtinIntegrations,
  } = backup.data;

  // Decrypt-check for all encrypted fields, not just peer keys
  for (let i = 0; i < peers.length; i++) {
    const p = peers[i];
    if (p.private_key_encrypted) {
      try { decrypt(p.private_key_encrypted); } catch {
        throw Object.assign(new Error(`Peer "${p.name}": cannot decrypt private key — the backup was created with a different GC_ENCRYPTION_KEY`), { code: 'other_key' });
      }
    }
    if (p.preshared_key_encrypted) {
      try { decrypt(p.preshared_key_encrypted); } catch {
        throw Object.assign(new Error(`Peer "${p.name}": cannot decrypt preshared key — the backup was created with a different GC_ENCRYPTION_KEY`), { code: 'other_key' });
      }
    }
  }
  const encErrors = validateEncryptedFields(backup.data);
  if (encErrors.length > 0) {
    throw Object.assign(new Error('Backup validation failed:\n  - ' + encErrors.join('\n  - ')), { code: 'other_key' });
  }

  let builtinRows = 0;
  let directoryResult = { count: 0, secretReentry: [] };
  let storageTargetCount = 0;
  // nobody could sign in to put it right
  const refuse = (x) => { if (x.no_admin) throw Object.assign(new Error('Backup restore refused: no active administrator would be left'), { code: 'no_admin' }); };
  refuse(require('./backupKeep').look(backup.data));
  // homes for which a person chose the settings of the backup (backupHome.js); not there any more: nothing is done
  const atHome = require('./backupHome');
  atHome.choose(backup.data, state.homes);
  // the way back: a whole backup, when it is wanted …
  if (state.before) {
    const no = (reason, err) => Object.assign(new Error(`backup before the restore: ${reason}${err ? `: ${err.message}` : ''}`), { code: 'backup_before', reason, cause: err });
    let made;
    try { made = await state.before(); } catch (err) { throw no(['NO_SPACE', 'ENOSPC'].includes(err.code) ? 'space' : 'failed', err); }
    state.backup = made.filename;
    if (made.incomplete.length) throw Object.assign(no('incomplete'), { incomplete: made.incomplete });
  }
  // … and a copy of the database as it is now. Without it nothing goes in.
  const safety = await require('../db/preMigrationBackup').snapshotBeforeRestore(db, { logger });
  state.copy = safety && safety.name;
  // the off-site targets stay; the peer / route of their "Verbindung" is found again by name / domain
  let offsiteVia = [];
  try { offsiteVia = require('./offsite').viaSnapshot(db); } catch (err) { parts.lost('offsite', err); }
  const looked = require('./backupKeep').look(backup.data);
  const rulesLooked = rulesLook(backup.data);
  const targetsLooked = targetsLook(backup.data);
  let zones = null;
  refuse(looked);
  const chosen = atHome.choose(backup.data, state.homes);
  const restore = db.transaction(() => {
    // the times in which devices and entries may be reached go along to their new numbers (backupRules.js)
    const timeRules = require('./backupRules').keep(db);
    const known = require('./backupKeep').known(backup.data);
    const numbers = require('./backupTargets').today(db, backup.data, known);
    zones = require('./backupZones').start(db, backup.data);
    // Plans of the assistant: no open one survives, the emergency stop does (docs/feature-ki-assistent-plaene.md)
    const settlePlans = require('./assistant/plans').beforeRestore();
    // addresses in the VPN of today: not for a new device until the web server has the restored lists
    const today = [...new Set([...require('./caddySync').released(), ...db.prepare('SELECT allowed_ips FROM peers').all().map((p) => String(p.allowed_ips || '').split(',')[0].split('/')[0])])];
    // Accesses for Claude Code: all off afterwards, nothing undecided survives (docs/feature-mcp.md)
    const settleMcp = require('./mcp').beforeRestore();
    // a network change on trial ends: what is in the backup counts (docs/feature-net-trial.md); not while one is being made
    require('./netTrial').mayRestore();
    require('./netTrial').dropAll();
    // results of quick actions still to come: for accounts and plugins of before (docs/plugins.md "Results that come later")
    require('./plugins/actionResults').dropAll();
    // what is surely the same today keeps its row, and with it what hangs on it (backupKeep.js)
    const kept = require('./backupKeep').keep(db, backup.data);
    // Clear existing data in dependency order
    db.prepare('DELETE FROM route_peer_acl').run();
    db.prepare('DELETE FROM route_auth_otp').run();
    db.prepare('DELETE FROM route_auth_sessions').run();
    db.prepare('DELETE FROM route_auth').run();
    parts.empty('rdp_sessions', () => db.prepare('DELETE FROM rdp_sessions').run());
    parts.empty('rdp_routes', () => db.prepare('DELETE FROM rdp_routes').run());
    parts.empty('service_bundles', () => db.prepare('DELETE FROM service_bundles').run());
    // … but those of devices that stay: they have what they have today
    kept.clearTokens();
    parts.empty('gateway_meta', () => db.prepare('DELETE FROM gateway_meta').run());
    parts.empty('gateway_locations', () => db.prepare('DELETE FROM gateway_locations').run());
    kept.clear('routes');
    kept.clear('peers');
    kept.clear('peer_groups');
    // what lies at the off-site targets is what it is today, whatever the file says; so is what is noted of the plugins' databases
    const ofHere = (key) => require('./offsite').NOTES.includes(key) || require('./plugins/counters').ofHere(key);
    const notes = db.prepare('SELECT key, value FROM settings').all().filter((s) => ofHere(s.key));
    // a backup from before it was there: this installation stays what it is (services/installation.js)
    const own = db.prepare('SELECT key, value FROM settings WHERE key = ?').get(require('./installation').KEY);
    const peopleToday = db.prepare('SELECT id, created_at FROM users').all();
    const further = require('./backupNumbers').beyond(db, backup.data.users, backup.data.groups);
    db.prepare('DELETE FROM settings').run();
    db.prepare('DELETE FROM webhooks').run();
    parts.empty('tags', () => db.prepare('DELETE FROM tags').run());
    // users: keep the admin if no users in backup so the operator
    // never locks themselves out. If the backup DOES include users,
    // replace the full set.
    if (Array.isArray(users) && users.length > 0) {
      // the assistant's history is in no backup, and the number of an account may mean somebody else now
      require('./assistant/store').wipe();
      kept.clear('users');
    }

    // Restore peer_groups
    const groupIdMap = new Map();
    if (Array.isArray(peerGroups) && peerGroups.length > 0) {
      const insertGroup = db.prepare(
        `INSERT INTO peer_groups (name, color, description, created_at) VALUES (?, ?, ?, COALESCE(?, datetime('now')))`
      );
      for (const g of peerGroups) {
        const result = insertGroup.run(g.name, g.color || '#6b7280', g.description || null, g.created_at || null);
        // what its devices are told by it; a file from before that says nothing (backupKeep.js)
        if (typeof g.client_policy === 'string') db.prepare('UPDATE peer_groups SET client_policy = ? WHERE id = ?').run(g.client_policy, result.lastInsertRowid);
        groupIdMap.set(g.name, kept.settle('peer_groups', g, result.lastInsertRowid));
      }
    }

    // Restore peers (dynamic columns)
    const peerIdMap = new Map();
    for (const p of peers) {
      const row = { ...p };
      // legacy plaintext-key backups
      if (!row.private_key_encrypted && p.private_key) row.private_key_encrypted = encrypt(p.private_key);
      if (!row.preshared_key_encrypted && p.preshared_key) row.preshared_key_encrypted = encrypt(p.preshared_key);
      row.group_id = p.group_name ? (groupIdMap.get(p.group_name) || null) : null;
      if (row.enabled === undefined) row.enabled = 1;
      row.new_keys = row.new_keys ? 1 : 0;
      row.announce_by = null; // a restored device is no new one (newDeviceNotice.js)
      const result = dynamicInsert(db, 'peers', ['group_name', 'private_key', 'preshared_key'], row);
      const id = kept.settle('peers', p, result.lastInsertRowid);
      peerIdMap.set(p.name, id);
      timeRules.row('peer', id, p.access_rules);
    }

    // Restore users — with their original id when the backup has it
    // (user_ref), so user ids stored in routes, RDP entries, groups and
    // plugin data still name the same person. userIdMap: old id → new id.
    const userIdMap = new Map();
    let userRefs = false;
    if (Array.isArray(users) && users.length > 0) {
      for (const given of users) {
        const [u] = olderRows(db, 'users', [given && typeof given === 'object' ? { ...given, role: given.role || 'user' } : given]); // never an administrator by default
        if (!u || !u.username || !u.password_hash) { parts.lost('users', 'no name or no password', u && u.username); continue; }
        const ref = Number.isSafeInteger(u.user_ref) && u.user_ref > 0 ? u.user_ref : null;
        let result;
        if (ref) {
          userRefs = true;
          const cols = columnsOf(db, 'users').filter(c => c !== 'id');
          try {
            result = db.prepare(`INSERT INTO users (id, ${cols.join(', ')}) VALUES (?, ${cols.map(() => '?').join(', ')})`)
              .run(ref, ...cols.map(c => (u[c] === undefined ? null : u[c])));
          } catch { result = null; }
        }
        if (!result) result = dynamicInsert(db, 'users', [], u);
        const id = kept.settle('users', given, result.lastInsertRowid);
        if (ref) userIdMap.set(ref, id);
      }
    }
    const userIdByName = new Map(
      (function () {
        try { return db.prepare('SELECT id, username FROM users').all().map(u => [u.username, u.id]); }
        catch { return []; }
      })()
    );

    // Whose device it is stands there by number. A file without the numbers of its people says it another
    // way (backupKeep.js namesOfNumbers); a number nobody can place is nobody's.
    const remapUsers = userRefs ? userIdMap : Array.isArray(users) && users.length ? kept.numbers(userIdByName) : null;
    if (remapUsers) {
      for (const p of peers) {
        const id = peerIdMap.get(p.name);
        if (!id || (p.user_id == null && !p.last_user_id)) continue;
        const now = (n) => (n == null ? null : remapUsers.get(Number(n)) || null);
        // one that stays is in `owners` already
        if (p.user_id != null && !now(p.user_id) && !kept.sameId(id)) parts.lost('peer_owner', 'the person is not there', p.name);
        require('./deviceGrants').fromFile(id, now(p.user_id), p.last_user_id === undefined ? null : now(p.last_user_id) || 0);
      }
    }

    // … and without any people in the file a number is nobody's; a device that stays has hers of today (backupKeep.js done)
    else for (const p of peers) { const id = peerIdMap.get(p.name); if (id && !kept.sameId(id) && (p.user_id != null || p.last_user_id)) require('./deviceGrants').fromFile(id, null, 0); }

    // from before peers.last_user_id: only the present person is known, as in migration 193
    if (peers.length && !peers.some((p) => 'last_user_id' in p)) db.prepare('UPDATE peers SET last_user_id = COALESCE((SELECT id FROM users WHERE id = peers.user_id AND system_account IS NULL), 0)').run();

    // Person groups (docs/groups.md) — replaced only when the backup has them
    // (older backups: the groups stay; memberships of replaced accounts went
    // with them).
    if (Array.isArray(groupRows)) {
      restoreGroups(db, { groups: groupRows, members: groupMembers, invites: groupInvites }, userIdByName, parts);
    }

    // Directory connections, links and conflicts — replaced only when the
    // backup has them (older backups: the connections stay).
    if (Array.isArray(directoryRows)) {
      directoryResult = restoreDirectories(db,
        { directories: directoryRows, links: directoryLinks, conflicts: directoryConflicts },
        { userIdMap, userIdByName, peerIdMap, oldPeers: !peers.some((p) => 'off_reason' in p), parts });
    }

    // Restore profile pictures — only together with the users they belong
    // to (the user rows were replaced, their old pictures went with them).
    // Each picture is checked again like an upload; a bad one is skipped.
    if (Array.isArray(users) && users.length > 0 && Array.isArray(userAvatars)) {
      const avatars = require('./avatars');
      const insertAvatar = db.prepare(`INSERT OR REPLACE INTO user_avatars (user_id, avatar_id, mime, data, updated_at)
        VALUES (?, ?, ?, ?, COALESCE(?, datetime('now')))`);
      for (const a of userAvatars) {
        try {
          const uid = a && userIdByName.get(a.user_name);
          if (!uid || typeof a.data !== 'string' || typeof a.avatar_id !== 'string' || !/^[A-Za-z0-9_-]{22,64}$/.test(a.avatar_id)) { parts.lost('user_avatars', 'not valid', a && a.user_name); continue; }
          const buf = Buffer.from(a.data, 'base64');
          const img = avatars.validateImage(buf);
          insertAvatar.run(uid, a.avatar_id, img.mime, buf, typeof a.updated_at === 'string' ? a.updated_at : null);
        } catch (e) { parts.lost('user_avatars', e, a && a.user_name); }
      }
    }

    // Restore the profile's phone numbers and further addresses (docs/feature-user-profile.md) — with their users only;
    // a row that does not fit the schema is skipped (the numbers stay encrypted as they were).
    if (Array.isArray(users) && users.length > 0) {
      const profile = require('./profile');
      const insPhone = db.prepare(`INSERT OR IGNORE INTO user_phones (user_id, kind, number_enc, number_hash, visibility, use_for_recognition, state, confirmed_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')), COALESCE(?, datetime('now')))`);
      for (const p of olderRows(db, 'user_phones', userPhones)) {
        try {
          const uid = p && userIdByName.get(p.user_name);
          if (!uid || typeof p.number_enc !== 'string' || typeof p.number_hash !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(p.number_hash)
            || !profile.KINDS.includes(p.kind) || !profile.PHONE_VISIBILITY.includes(p.visibility) || !profile.PHONE_STATES.includes(p.state)) { parts.lost('user_phones', 'not valid', p && p.user_name); continue; }
          insPhone.run(uid, p.kind, p.number_enc, p.number_hash, p.visibility, p.use_for_recognition === 0 ? 0 : 1, p.state,
            typeof p.confirmed_at === 'string' ? p.confirmed_at : null, typeof p.created_at === 'string' ? p.created_at : null, typeof p.updated_at === 'string' ? p.updated_at : null);
        } catch (e) { parts.lost('user_phones', e, p && p.user_name); }
      }
      const insEmail = db.prepare(`INSERT OR IGNORE INTO user_emails (user_id, address, address_lc, state, confirmed_at, created_at)
        VALUES (?, ?, ?, ?, ?, COALESCE(?, datetime('now')))`);
      for (const e of olderRows(db, 'user_emails', userEmails)) {
        try {
          const uid = e && userIdByName.get(e.user_name);
          if (!uid || typeof e.address !== 'string' || e.address.length > 255 || !['confirmed', 'unconfirmed'].includes(e.state)) { parts.lost('user_emails', 'not valid', e && e.user_name); continue; }
          insEmail.run(uid, e.address, e.address.toLowerCase(), e.state, typeof e.confirmed_at === 'string' ? e.confirmed_at : null, typeof e.created_at === 'string' ? e.created_at : null);
        } catch (err) { parts.lost('user_emails', err, e && e.user_name); }
      }
      // "Meine Orte" with their ids (the references 'profile:<id>' of the plugins stay valid); a row that does not fit
      // the rules of services/places.js is skipped
      const places = require('./places');
      const insPlace = db.prepare(`INSERT OR IGNORE INTO user_places (id, user_id, name, name_lc, icon, lat, lon, radius_m, address, visibility, source, source_ref, created_at, updated_at, last_used_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')), COALESCE(?, datetime('now')), ?)`);
      const restoredPlaces = new Set();
      const str = (v) => (typeof v === 'string' ? v : null);
      for (const p of olderRows(db, 'user_places', userPlaces)) {
        try {
          const uid = p && userIdByName.get(p.user_name);
          const ok = uid && Number.isSafeInteger(p.id) && p.id > 0 && typeof p.name === 'string' && p.name.trim() && Array.from(p.name).length <= places.NAME_MAX
            && Number.isFinite(p.lat) && Number.isFinite(p.lon) && Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180 && !(p.lat === 0 && p.lon === 0)
            && Number.isInteger(p.radius_m) && p.radius_m >= places.RADIUS_MIN && p.radius_m <= places.RADIUS_MAX
            && places.ICONS.includes(p.icon) && places.VISIBILITY.includes(p.visibility) && places.SOURCES.includes(p.source);
          if (!ok) { parts.lost('user_places', 'not valid', p && p.user_name); continue; }
          const r = insPlace.run(p.id, uid, p.name, p.name.toLowerCase(), p.icon, p.lat, p.lon, p.radius_m, str(p.address) ? p.address.slice(0, places.ADDRESS_MAX) : null,
            p.visibility, p.source, str(p.source_ref), str(p.created_at), str(p.updated_at), str(p.last_used_at));
          if (r.changes) restoredPlaces.add(p.id);
        } catch (e) { parts.lost('user_places', e, p && p.user_name); }
      }
      const insUsage = db.prepare(`INSERT OR REPLACE INTO user_place_usage (place_id, plugin, kind, count, updated_at) VALUES (?, ?, ?, ?, COALESCE(?, datetime('now')))`);
      for (const x of olderRows(db, 'user_place_usage', userPlaceUsage)) {
        try {
          if (!x || !restoredPlaces.has(x.place_id) || typeof x.plugin !== 'string' || x.plugin.length > 64 || typeof x.kind !== 'string' || !/^[a-z][a-z0-9_.-]{0,39}$/.test(x.kind)
            || !Number.isSafeInteger(x.count) || x.count <= 0) continue;
          insUsage.run(x.place_id, x.plugin, x.kind, x.count, str(x.updated_at));
        } catch (e) { parts.lost('user_places', e); }
      }
    }

    // Restore tags registry
    for (const t of tags) {
      if (!t || !t.name) { parts.lost('tags', 'no name'); continue; }
      try { dynamicInsert(db, 'tags', [], t); } catch (e) { parts.lost('tags', e, t.name); }
    }

    // groups of gateways, then the domains, for both are named by what follows
    const targets = require('./backupTargets').restore(db, backup.data, { peerIdMap, sameId: kept.sameId, before: numbers, insert: (table, row) => dynamicInsert(db, table, [], row) });
    zones.domains({ peerIdMap, poolId: targets.poolId, lost: parts.skip('domain_gateway') });
    // Restore service_bundles, mapping the exported bundle_ref → new id
    const bundleIdMap = new Map();
    for (const sb of serviceBundles) {
      try {
        const row = { ...sb, domain_id: zones.zoneOf(sb) };
        const result = dynamicInsert(db, 'service_bundles', ['bundle_ref'], row);
        if (sb.bundle_ref != null) bundleIdMap.set(sb.bundle_ref, result.lastInsertRowid);
      } catch (e) {
        parts.lost('service_bundles', e, sb.name);
      }
    }

    // Restore routes (dynamic columns), re-mapping peer_id/target_peer_id
    const routeIdByDomain = new Map();
    const emptyBefore = []; // their list held no device in the file; one that is only missing here is another matter
    const insertAcl = db.prepare('INSERT OR IGNORE INTO route_peer_acl (route_id, peer_id) VALUES (?, ?)');
    for (const r of routes) {
      const row = { ...r };
      row.peer_id = r.peer_name ? (peerIdMap.get(r.peer_name) || null) : null;
      row.target_peer_id = r.target_peer_name ? (peerIdMap.get(r.target_peer_name) || null) : null;
      // Gateway OR pool (migration 159): a backup from before that rule may
      // carry both — the pool was the target Caddy used, the gateway goes.
      if (row.target_pool_id != null) row.target_peer_id = null;
      if (row.bundle_id != null) row.bundle_id = bundleIdMap.get(row.bundle_id) || null;
      if (row.enabled === undefined) row.enabled = 1;
      targets.route(r, row);
      row.circuit_breaker_status = 'closed';
      // acl_people (docs/groups.md "Zugriff per Gruppe"): a backup from before
      // the switch gets the rule of migration 111 (ACL on + persons → 0, only
      // the listed devices pass), so restoring it never widens access.
      row.acl_people = r.acl_people === undefined || r.acl_people === null
        ? require('./groupAccess').legacyAclPeople(r)
        : (r.acl_people === 0 || r.acl_people === false || r.acl_people === '0' ? 0 : 1);
      row.user_ids = remapIdList(row.user_ids, remapUsers);
      const excluded = ['peer_name', 'target_peer_name', 'acl_peer_names', 'group_refs'];
      const result = { lastInsertRowid: kept.settle('routes', r, dynamicInsert(db, 'routes', excluded, row).lastInsertRowid) };
      timeRules.row('route', result.lastInsertRowid, r.access_rules);
      if (Array.isArray(r.group_refs) && r.group_refs.length) {
        const insGroupAcl = db.prepare('INSERT OR IGNORE INTO route_group_acl (route_id, group_id) VALUES (?, ?)');
        const groupExists = db.prepare('SELECT 1 FROM groups WHERE id = ?');
        let kept = 0;
        for (const gid of r.group_refs) {
          if (Number.isSafeInteger(gid) && groupExists.get(gid)) { insGroupAcl.run(result.lastInsertRowid, gid); kept++; } else parts.lost('route_group_acl', 'the group is not there', r.domain || r.description);
        }
        // Released for groups that are not there: closed, not open for all.
        if (!kept && !(row.user_ids && row.user_ids !== '[]' && row.user_ids !== 'null')) {
          db.prepare("UPDATE routes SET user_ids = '[0]' WHERE id = ?").run(result.lastInsertRowid);
        }
      }
      if (r.domain) routeIdByDomain.set(r.domain, result.lastInsertRowid);
      if (!Array.isArray(r.acl_peer_names) || !r.acl_peer_names.length) emptyBefore.push(Number(result.lastInsertRowid));
      if (Array.isArray(r.acl_peer_names)) {
        for (const peerName of r.acl_peer_names) {
          const aclPeerId = peerIdMap.get(peerName);
          if (aclPeerId) insertAcl.run(result.lastInsertRowid, aclPeerId);
          else parts.lost('route_peer_acl', `${peerName} is not there`, r.domain || r.description);
        }
      }
    }

    // Storage targets — replaced only when the backup has them (older
    // backups: the targets stay).
    if (Array.isArray(storageTargetRows)) storageTargetCount = restoreStorageTargets(db, storageTargetRows, { peerIdMap, routeIdByDomain, parts });
    if (offsiteVia.length) require('./offsite').remapVia(db, offsiteVia, { peerIdMap, routeIdByDomain });

    // AI providers and plugin policy — replaced only when the backup has
    // them. A key from another GC_ENCRYPTION_KEY stays as it is: the
    // provider shows "Schlüssel neu eingeben".
    if (aiData && typeof aiData === 'object') {
      try { require('./ai').restoreBackup(aiData, parts.skip('ai')); } catch (err) { parts.lost('ai', err); }
    }

    // Key vault of gc.remote — replaced only when the backup has it (the plugin's data holds the handles).
    if (Array.isArray(remoteVault)) {
      try { require('./remote/vault').restoreBackup(remoteVault, parts.skip('remote_vault')); } catch (err) { parts.lost('remote_vault', err); }
    }
    if (Array.isArray(remoteHostKeys)) {
      try { require('./remote/hostKeys').restoreBackup(remoteHostKeys, parts.skip('remote_host_keys')); } catch (err) { parts.lost('remote_host_keys', err); }
    }
    if (Array.isArray(coreKeyLines)) {
      try { require('./gatewaySsh/lines').restoreBackup(olderRows(db, 'core_key_lines', coreKeyLines), parts.skip('core_key_lines')); } catch (err) { parts.lost('core_key_lines', err); }
    }

    // Restore rdp_routes (re-map gateway_peer_id)
    for (const rr of rdpRoutes) {
      try {
        const row = { ...rr };
        row.gateway_peer_id = rr.gateway_peer_name ? (peerIdMap.get(rr.gateway_peer_name) || null) : null;
        if (row.gateway_pool_id != null) { row.gateway_peer_id = null; row.gateway_pool_id = targets.rdpPool(rr); } // pool wins (migration 159)
        row.user_ids = remapIdList(row.user_ids, remapUsers);
        dynamicInsert(db, 'rdp_routes', ['gateway_peer_name'], row);
      } catch (e) {
        parts.lost('rdp_routes', e, rr.name);
      }
    }

    // Restore api_tokens (re-map peer_id, user_id)
    for (const t of apiTokens) {
      if (kept.hasToken(t)) continue;
      if (t.peer_name && !peerIdMap.get(t.peer_name)) { parts.lost('api_tokens', 'its device is not there', t.name); continue; }
      // it was for one person, and would be for nobody in particular
      if (t.user_name && !userIdByName.get(t.user_name)) { parts.lost('api_tokens', 'its person is not there', t.name); continue; }
      try {
        const row = { ...t };
        row.peer_id = t.peer_name ? (peerIdMap.get(t.peer_name) || null) : null;
        row.user_id = t.user_name ? (userIdByName.get(t.user_name) || null) : null;
        dynamicInsert(db, 'api_tokens', ['peer_name', 'user_name'], row);
      } catch (e) {
        parts.must('api_tokens', e, t.name);
      }
    }

    // Restore gateway_locations (Gateway-Standorte), then gateway_meta (re-map peer_id, location_id)
    const locationIdByName = new Map();
    for (const l of (Array.isArray(gatewayLocations) ? gatewayLocations : [])) {
      try {
        if (!l || !l.name) { parts.lost('gateway_locations', 'no name'); continue; }
        if (locationIdByName.has(l.name)) continue;
        const now = Date.now();
        const r = db.prepare(`INSERT INTO gateway_locations (name, street, postal_code, city, country, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`).run(String(l.name), l.street || null, l.postal_code || null, l.city || null, l.country || null,
          Number(l.created_at) || now, Number(l.updated_at) || now);
        locationIdByName.set(l.name, Number(r.lastInsertRowid));
      } catch (e) {
        parts.lost('gateway_locations', e, l && l.name);
      }
    }
    for (const gm of gatewayMeta) {
      try {
        const pid = gm.peer_name ? peerIdMap.get(gm.peer_name) : null;
        if (!pid) { parts.lost('gateway_meta', 'the gateway is not there', gm.peer_name); continue; }
        const row = { ...gm, peer_id: pid, location_id: gm.location_name ? (locationIdByName.get(gm.location_name) || null) : null };
        // waiting keys of "Schlüssel erneuern" never come back with a restore (older backups may carry them)
        for (const k of Object.keys(row)) if (k.startsWith('rekey_')) delete row[k];
        dynamicInsert(db, 'gateway_meta', ['peer_name', 'location_name'], row);
      } catch (e) {
        // one that stays gets its row of today (backupKeep.js done)
        if (!kept.sameId(peerIdMap.get(gm.peer_name))) parts.must('gateway_meta', e, gm.peer_name);
      }
    }

    // Restore settings
    const SAFE_KEY_RE = /^[a-zA-Z0-9_.\-]+$/;
    const insertSetting = db.prepare(`
      INSERT INTO settings (key, value, updated_at)
      VALUES (?, ?, datetime('now'))
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
    `);
    for (const s of [...settings.filter((x) => !ofHere(x.key)), ...notes]) {
      if (RESTORE_SKIP_SETTINGS.has(s.key)) continue;
      if (!s.key || !SAFE_KEY_RE.test(s.key)) {
        parts.lost('settings', 'not a valid key', s.key);
        continue;
      }
      insertSetting.run(s.key, s.value);
    }
    // what is stored now counts, not what the file has somewhere: it may have it twice
    const held = own && db.prepare('SELECT value FROM settings WHERE key = ?').get(own.key);
    if (own && !(held && /^[0-9a-f]{64}$/.test(held.value))) insertSetting.run(own.key, own.value);
    // A backup from before the Pi-hole integration was removed: its settings
    // (with the instances' passwords) and token scopes are not taken over.
    try { require('./piholeRemoval').purge(db); }
    catch (err) { logger.warn({ err: err.message }, 'backup restore: Pi-hole leftovers not removed'); }

    // Restore webhooks
    const insertWebhook = db.prepare(`
      INSERT INTO webhooks (url, events, description, enabled)
      VALUES (?, ?, ?, ?)
    `);
    for (const w of webhooks) {
      insertWebhook.run(
        w.url,
        w.events || '*',
        w.description || null,
        w.enabled !== undefined ? (w.enabled ? 1 : 0) : 1,
      );
    }

    // Restore route_auth configs — resolve domain back to route_id
    if (Array.isArray(routeAuth) && routeAuth.length > 0) {
      const insertRouteAuth = db.prepare(`
        INSERT INTO route_auth (route_id, auth_type, email, password_hash, totp_secret_encrypted,
                                two_factor_enabled, two_factor_method, session_max_age, app_login)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const ra of routeAuth) {
        if (!ra.route_domain) { parts.lost('route_auth', 'its entry has no domain'); continue; }
        const routeId = routeIdByDomain.get(ra.route_domain);
        if (!routeId) { parts.lost('route_auth', 'its entry is not there', ra.route_domain); continue; }
        insertRouteAuth.run(
          routeId,
          ra.auth_type || 'password',
          ra.email || null,
          ra.password_hash || null,
          ra.totp_secret_encrypted || null,
          ra.two_factor_enabled ? 1 : 0,
          ra.two_factor_method || null,
          ra.session_max_age !== undefined ? ra.session_max_age : 86400000,
          ra.app_login ? 1 : 0,
        );
      }
    }

    kept.done({ userIdByName });
    // numbers the other server may have given out after the backup are not given again (backupNumbers.js)
    const ahead = require('./backupNumbers');
    const stored = db.prepare('SELECT value FROM settings WHERE key = ?').get(require('./installation').KEY);
    const inFile = stored && settings.some((s) => s.key === require('./installation').KEY && s.value === stored.value) ? stored.value : null;
    if (further || ahead.elsewhere({ own: own ? own.value : null, file: inFile, today: peopleToday, people: users })) ahead.goOn(db);
    timeRules.done();
    require('./restoreCounters').goOn(db);
    zones.ways({ peerIdMap, poolId: targets.poolId });

    // Tables of the former built-in integrations (kept until imported into
    // their plugins): replaced only when the backup carries them.
    builtinRows = require('./builtinBackup').restoreAll(db, builtinIntegrations, { userIdByName, skip: parts.skip('builtin') });
    if (backup.data.empty_lists !== 'nobody') require('./emptyLists').asBefore(db, emptyBefore);
    require('./deviceAccess').endedDone(peers.filter((p) => p.access_ended_done === true).map((p) => Number(peerIdMap.get(p.name))).filter(Boolean));
    // what is blocked by hand: in force once all of it is through (restoreSecurity)
    try { require('./ipBlock').restoreBackup((backup.data.security || {}).ip_blocks_manual, { publish: false, skip: parts.skip('ip_blocks') }); } catch (err) { parts.must('ip_blocks', err); }
    require('./caddySync').release(today);
    settlePlans();
    settleMcp();
    // … and nothing the assistant noticed or was told to watch goes on by itself (docs/feature-ki-assistent-beobachten.md)
    require('./assistant/watch').afterRestore();
  });

  restore();
  state.applied = true;
  restoreSecurity(backup.data.security, parts);
  // Rows of the former Remote Desktops are back (the old stock, plugins/legacy.js `remote`): the plugin
  // „Fernzugriff“ may not have them — the dashboard offers "jetzt übernehmen" until it has.
  if (rdpRoutes.length > 0) {
    try { require('./plugins/legacy').markRestored('remote'); } catch (err) { logger.debug({ err: err.message }, 'backup restore: remote restore marker failed'); }
  }

  logger.info({
    peer_groups: (peerGroups || []).length,
    peers: peers.length,
    routes: routes.length,
    rdp_routes: rdpRoutes.length,
    service_bundles: serviceBundles.length,
    users: users.length,
    groups: Array.isArray(groupRows) ? groupRows.length : 0,
    directories: directoryResult.count,
    directories_secret_reentry: directoryResult.secretReentry.length,
    api_tokens: apiTokens.length,
    tags: tags.length,
    gateway_meta: gatewayMeta.length,
    settings: settings.length,
    webhooks: webhooks.length,
    builtin_integrations: builtinRows,
  }, 'Backup restored');
  if (directoryResult.secretReentry.length) {
    logger.warn({ directories: directoryResult.secretReentry }, 'backup restore: directory secrets from another GC_ENCRYPTION_KEY — enter them again');
  }

  // Peers of the backup without a WireGuard PresharedKey get one when their app reloads the config
  // (services/presharedKeys.js) — before wg0.conf is written; config_changed for all follows below.
  try {
    require('./presharedKeys').backfill();
  } catch (err) {
    logger.warn({ error: err.message }, 'Could not add missing PresharedKeys after restore');
  }

  await peersService.rewriteWgConfig();

  try {
    peersService.markHostnamesStale();
  } catch (err) {
    logger.warn({ error: err.message }, 'Could not mark hostnames stale after restore');
  }

  // Out of an older backup every device comes with the default written down.
  require('./peerDns').settle();
  require('./unusedRedirects').report();
  require('./emptyLists').report();
  require('./deviceAccess').reportEnded();
  if (zones.changed()) { try { require('./domainZones').reconcile(); } catch (err) { logger.warn({ err: err.message }, 'backup restore: the domains are looked through at the next start'); } }
  // other numbers now
  require('./accessReconciler').renumbered();

  // The restored settings may name another zone for the device names.
  try {
    require('./vpnNames').apply();
  } catch (err) {
    logger.warn({ error: err.message }, 'Could not apply the zone of the device names after restore');
  }

  // The credential files of the wildcard certificate come from the restored
  // settings (or go, when the backup has none) before Caddy reads them.
  try {
    require('./vpnCert').applyAfterRestore();
  } catch (err) {
    logger.warn({ error: err.message }, 'Could not rewrite the files of the wildcard certificate after restore');
  }

  // The web server may be silent right now: then it is tried on until it has the restored routes.
  await require('./caddySync').syncUntilDone('restore');

  // Plugins (backup v5): after peers/routes so access targets re-map to the
  // restored ids. A v5 backup is the complete plugin state (plugins not in it
  // are removed); older backups have no plugin data — installed plugins stay.
  let pluginResult = { restored: 0, skipped: [], removed: [] };
  if (backup.version >= 5 && Array.isArray(backup.data.plugins)) {
    try { pluginResult = await require('./plugins/backup').restoreAll(backup.data.plugins, { removeOthers: true }); } catch (err) {
      parts.lost('plugins', err);
    }
  }

  // The messenger bridges (after the users: the rooms belong to people by name and id)
  let bridgesResult = null;
  if (backup.data.bridges) {
    try {
      const byName = new Map(getDb().prepare('SELECT id, username FROM users').all().map((u) => [u.username, u.id]));
      bridgesResult = await require('./bridges/backup').restorePart(backup.data.bridges, { userIdByName: (n) => byName.get(n) });
    } catch (err) { parts.lost('bridges', err); bridgesResult = { state: 'failed' }; }
  }

  // The home network, as a step of its own: it is like something a person changes there (backupHome.js)
  let home = null;
  try { home = atHome.apply(backup.data, chosen, backup.created_at); } catch (err) { parts.lost('home', err); }

  // Everything a device fetches may differ now — tell the open app streams.
  try {
    const control = require('./notify/control');
    control.configChanged({ all: true });
    control.policyChanged({ all: true });
  } catch (err) { logger.debug({ err: err.message }, 'push control events after restore not sent'); }

  return {
    peer_groups: (peerGroups || []).length,
    peers: peers.length,
    routes: routes.length,
    rdp_routes: rdpRoutes.length,
    service_bundles: serviceBundles.length,
    users: users.length,
    groups: Array.isArray(groupRows) ? groupRows.length : 0,
    group_members: Array.isArray(groupRows) ? groupMembers.length : 0,
    directories: directoryResult.count,
    directories_secret_reentry: directoryResult.secretReentry,
    storage_targets: storageTargetCount,
    api_tokens: apiTokens.length,
    tags: tags.length,
    gateway_meta: gatewayMeta.length,
    settings: settings.length,
    webhooks: webhooks.length,
    plugins: pluginResult.restored,
    plugins_skipped: pluginResult.skipped,
    plugins_removed: pluginResult.removed,
    bridges: bridgesResult,
    ...looked,
    ...rulesLooked,
    targets: targetsLooked,
    home_put: home,
    copy: safety && safety.name,
    backup: state.backup,
    missing: [...parts.list(), ...(pluginResult.skipped.length ? [{ what: 'plugins', names: pluginResult.skipped.map((p) => p.id), count: pluginResult.skipped.length }] : [])],
  };
}

module.exports = {
  createBackup,
  collectBackup,
  readBackupFile,
  readIncomplete,
  readIncompleteSync,
  checkFreeSpace,
  estimateSize,
  writeBackup,
  writeBackupFile,
  validateBackup,
  getBackupSummary,
  restoreBackup,
  BACKUP_VERSION,
};
