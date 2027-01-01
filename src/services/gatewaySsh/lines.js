'use strict';

// „Wo steht die Zeile?“ — the lines of the GateControl SSH key outside the gateways that pull it themselves
// (docs/feature-gateway-ssh.md, table core_key_lines): devices of the plugin „Fernzugriff“ (kind target), Linux agents
// (kind agent: a new agent writes the line itself and reports it, an older one is rewritten by a login of the core),
// Docker/Synology gateways (kind manual_gw). The source of truth for the terminal (only a registered target gets the
// key), for a renewal (every line gets the new key, the old one goes) and for „Zeile noch vorhanden“ after a revocation.
//
// target_json and from_json hold addresses: they never leave the core. view() is what an answer may carry.

const OWNER = 'core:gateway-ssh';
const KINDS = new Set(['target', 'agent', 'manual_gw']);
const STATES = new Set(['ok', 'pending', 'offline', 'missing', 'error', 'line_present']);
const FP_RE = /^SHA256:[A-Za-z0-9+/]{43}$/;
const ERR_RE = /^[a-z_]{1,40}$/;

function db() { return require('../../db/connection').getDb(); }

function json(v, fallback) { try { const x = v ? JSON.parse(v) : fallback; return x == null ? fallback : x; } catch { return fallback; } }

function fps(list) { return Array.isArray(list) ? [...new Set(list.filter((x) => typeof x === 'string' && FP_RE.test(x)))].slice(0, 4) : []; }

function parse(r) {
  if (!r) return null;
  return {
    id: r.id, pluginId: r.plugin_id, targetId: r.target_id, name: r.target_name || null, kind: r.kind, account: r.account || null, comment: r.comment,
    target: json(r.target_json, null), from: json(r.from_json, []), applied: fps(json(r.applied_json, [])), offered: fps(json(r.offered_json, [])),
    helper: r.helper === 1, state: r.state, error: r.error || null, lastTryAt: r.last_try_at || null, lastOkAt: r.last_ok_at || null,
    createdAt: r.created_at || null, updatedAt: r.updated_at || null,
  };
}

function get(pluginId, targetId) {
  try { return parse(db().prepare('SELECT * FROM core_key_lines WHERE plugin_id = ? AND target_id = ?').get(String(pluginId), String(targetId))); } catch { return null; }
}

function byId(id) {
  const n = Number(id);
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  try { return parse(db().prepare('SELECT * FROM core_key_lines WHERE id = ?').get(n)); } catch { return null; }
}

function all({ kind = null, pluginId = null } = {}) {
  const where = [];
  const params = [];
  if (kind) { where.push('kind = ?'); params.push(kind); }
  if (pluginId) { where.push('plugin_id = ?'); params.push(pluginId); }
  try {
    return db().prepare(`SELECT * FROM core_key_lines ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY kind, target_name COLLATE NOCASE, id`).all(...params).map(parse);
  } catch { return []; }
}

/**
 * Insert or update the line of (pluginId, targetId). `f`: { name, kind, account, comment, target, from, applied, offered,
 * helper, state, error, ok (a login worked now), tried }. → the row
 */
function upsert(pluginId, targetId, f) {
  const cur = get(pluginId, targetId);
  const kind = f.kind || (cur && cur.kind) || 'target';
  if (!KINDS.has(kind)) throw new Error('kind');
  const state = f.state || (cur && cur.state) || 'pending';
  if (!STATES.has(state)) throw new Error('state');
  const pick = (k, d) => (f[k] !== undefined ? f[k] : (cur ? cur[k] : d));
  const row = {
    name: pick('name', null), account: pick('account', null), comment: pick('comment', null), target: pick('target', null), from: pick('from', []),
    applied: fps(pick('applied', [])), offered: fps(pick('offered', [])), helper: !!pick('helper', false),
    error: f.error !== undefined ? f.error : (state === 'ok' ? null : (cur ? cur.error : null)),
  };
  if (!row.comment) throw new Error('comment');
  const now = "datetime('now')";
  db().prepare(`INSERT INTO core_key_lines (plugin_id, target_id, target_name, kind, account, comment, target_json, from_json, applied_json, offered_json, helper, state, error,
      last_try_at, last_ok_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${f.tried || f.ok ? now : 'NULL'}, ${f.ok ? now : 'NULL'}, ${now}, ${now})
    ON CONFLICT(plugin_id, target_id) DO UPDATE SET target_name = excluded.target_name, kind = excluded.kind, account = excluded.account, comment = excluded.comment,
      target_json = excluded.target_json, from_json = excluded.from_json, applied_json = excluded.applied_json, offered_json = excluded.offered_json,
      helper = excluded.helper, state = excluded.state, error = excluded.error,
      last_try_at = ${f.tried || f.ok ? now : 'core_key_lines.last_try_at'}, last_ok_at = ${f.ok ? now : 'core_key_lines.last_ok_at'}, updated_at = ${now}`)
    .run(String(pluginId), String(targetId), row.name ? String(row.name).slice(0, 120) : null, kind, row.account ? String(row.account).slice(0, 64) : null, String(row.comment),
      row.target ? JSON.stringify(row.target) : null, JSON.stringify(Array.isArray(row.from) ? row.from.slice(0, 16) : []), JSON.stringify(row.applied), JSON.stringify(row.offered),
      row.helper ? 1 : 0, state, row.error && ERR_RE.test(row.error) ? row.error : null);
  return get(pluginId, targetId);
}

function setState(id, state, { error = null, applied, ok = false } = {}) {
  if (!STATES.has(state)) return;
  const sets = ['state = ?', 'error = ?', "updated_at = datetime('now')", "last_try_at = datetime('now')"];
  const params = [state, error && ERR_RE.test(error) ? error : null];
  if (applied !== undefined) { sets.push('applied_json = ?'); params.push(JSON.stringify(fps(applied))); }
  if (ok) sets.push("last_ok_at = datetime('now')");
  try { db().prepare(`UPDATE core_key_lines SET ${sets.join(', ')} WHERE id = ?`).run(...params, Number(id)); } catch { /* gone */ }
}

function remove(pluginId, targetId) {
  try { return db().prepare('DELETE FROM core_key_lines WHERE plugin_id = ? AND target_id = ?').run(String(pluginId), String(targetId)).changes > 0; } catch { return false; }
}

function removeId(id) {
  try { return db().prepare('DELETE FROM core_key_lines WHERE id = ?').run(Number(id)).changes > 0; } catch { return false; }
}

/** After a revocation: every line is worthless now — it stays in the list until it is gone or forgotten. */
function markAll(state) {
  if (!STATES.has(state)) return 0;
  try { return db().prepare("UPDATE core_key_lines SET state = ?, updated_at = datetime('now')").run(state).changes; } catch { return 0; }
}

/** The plugin was removed with „Alles löschen“: its lines stay on the devices — listed as „Zeile noch vorhanden“. */
function orphanPlugin(pluginId) {
  try { db().prepare("UPDATE core_key_lines SET state = 'line_present', updated_at = datetime('now') WHERE plugin_id = ?").run(String(pluginId)); } catch { /* table missing */ }
}

// ─── What an answer may carry (no address) ───

function which(fp) {
  const s = require('./keys').state();
  if (s.next && fp === 'SHA256:' + s.next.fingerprint) return 'next';
  if (s.current && fp === 'SHA256:' + s.current.fingerprint) return 'current';
  return 'old';
}

/**
 * The state of one line as the lists show it: confirmed | pending | waiting | old | offline | missing | error |
 * line_present. `want`: the fingerprints in force (current, next).
 */
function displayState(row, want) {
  if (!want.length || row.state === 'line_present') return 'line_present';
  if (row.state === 'pending') return 'pending';
  if (want.every((f) => row.applied.includes(f))) return 'confirmed';
  // an agent with the root helper that still reports another key (its own one, the old one) without an error of its own: the
  // new line is on its way with the next heartbeats, nothing was refused
  if (row.kind === 'agent' && row.helper && row.state === 'missing' && row.error === 'old_key') return 'waiting';
  if (['offline', 'missing', 'error'].includes(row.state)) return row.state;
  if (row.kind === 'agent' && row.helper) return 'waiting';
  if (row.applied.some((f) => want.includes(f))) return 'old';
  return 'missing';
}

function view(row, want = require('./keys').fingerprints()) {
  return {
    id: row.id, pluginId: row.pluginId, targetId: row.targetId, name: row.name || row.targetId, kind: row.kind, account: row.account,
    state: displayState(row, want), stored: row.state, error: row.error, helper: row.helper, keys: row.applied.map(which),
    lastTryAt: row.lastTryAt ? new Date(row.lastTryAt.replace(' ', 'T') + 'Z').toISOString() : null,
    lastOkAt: row.lastOkAt ? new Date(row.lastOkAt.replace(' ', 'T') + 'Z').toISOString() : null,
  };
}

/** Does this line still lack something the keys in force need? (the job's question) */
function needsWork(row, want = require('./keys').fingerprints()) {
  if (!want.length || row.state === 'line_present' || row.state === 'pending') return false;
  if (row.kind === 'agent' && row.helper) return false;
  const a = new Set(row.applied);
  return want.length !== a.size || want.some((f) => !a.has(f));
}

/**
 * „Wird verwendet von“: the gateways (pull and Docker/Synology), the agents and the devices — name, kind and state,
 * never an address. → { gateways: [...], agents: [...], devices: [...], counts }
 */
function usageAll() {
  const gw = require('./gateway');
  const want = require('./keys').fingerprints();
  const rows = all();
  const manual = new Map(rows.filter((r) => r.kind === 'manual_gw').map((r) => [r.targetId, r]));
  const gateways = gw.usage().map((g) => {
    const out = { id: 'gw-' + g.peerId, peerId: g.peerId, name: g.name, kind: 'gateway', mode: g.mode, state: g.state, online: g.online };
    const r = manual.get('gw-' + g.peerId);
    if (g.mode === 'manual' && r) Object.assign(out, { state: g.state === 'line_present' ? 'line_present' : displayState(r, want), lineId: r.id, account: r.account, error: r.error });
    return out;
  });
  // a Docker/Synology gateway that is gone or switched off but whose line was registered: still listed
  for (const r of manual.values()) {
    if (!gateways.some((g) => g.id === r.targetId)) gateways.push({ id: r.targetId, peerId: Number(r.targetId.slice(3)) || null, name: r.name || r.targetId, kind: 'gateway', mode: 'manual', state: 'line_present', online: false, lineId: r.id, account: r.account });
  }
  const devices = rows.filter((r) => r.kind === 'target').map((r) => ({ ...view(r, want), id: 'line-' + r.id, lineId: r.id }));
  const agents = rows.filter((r) => r.kind === 'agent').map((r) => ({ ...view(r, want), id: 'line-' + r.id, lineId: r.id }));
  const live = (l) => l.filter((x) => x.state !== 'line_present').length;
  return { gateways, agents, devices, counts: { gateways: live(gateways), agents: live(agents), devices: live(devices) } };
}

// ─── Backup (services/backup.js): the list survives a restore (with the same server key it stays valid) ───

function exportBackup() {
  try { return db().prepare('SELECT plugin_id, target_id, target_name, kind, account, comment, target_json, from_json, applied_json, offered_json, helper, state, error, last_try_at, last_ok_at, created_at FROM core_key_lines ORDER BY id').all(); } catch { return null; }
}

/** skip(reason, name): a row that is not taken over */
function restoreBackup(list, skip = () => {}) {
  if (!Array.isArray(list)) return 0;
  const q = db();
  q.prepare('DELETE FROM core_key_lines').run();
  const ins = q.prepare(`INSERT OR IGNORE INTO core_key_lines (plugin_id, target_id, target_name, kind, account, comment, target_json, from_json, applied_json, offered_json, helper, state, error, last_try_at, last_ok_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  let n = 0;
  const str = (v, max) => (typeof v === 'string' && v.length <= max ? v : null);
  for (const r of list) {
    if (!r || !str(r.plugin_id, 64) || !str(r.target_id, 64) || !KINDS.has(r.kind) || !str(r.comment, 120)) { skip('not valid', r && (r.target_name || r.comment)); continue; }
    ins.run(r.plugin_id, r.target_id, str(r.target_name, 120), r.kind, str(r.account, 64), r.comment, str(r.target_json, 4096), str(r.from_json, 4096), str(r.applied_json, 1024),
      str(r.offered_json, 1024), r.helper === 1 ? 1 : 0, STATES.has(r.state) ? r.state : 'pending', str(r.error, 40), str(r.last_try_at, 40), str(r.last_ok_at, 40),
      str(r.created_at, 40) || new Date().toISOString().slice(0, 19).replace('T', ' '));
    n++;
  }
  return n;
}

module.exports = { OWNER, KINDS, STATES, get, byId, all, upsert, setState, remove, removeId, markAll, orphanPlugin, view, displayState, needsWork, usageAll, exportBackup, restoreBackup };
