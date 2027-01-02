'use strict';

// Tables of the access for Claude Code (docs/feature-mcp.md „Tabellen“). Every change of a state compares the old one in
// the same statement (move). In no backup and in no copy of the database before a migration.

const crypto = require('node:crypto');
const { getDb } = require('../../db/connection');
const { encrypt, decrypt } = require('../../utils/crypto');
const config = require('../../../config/default');

const db = () => getDb();
const REQUEST_RE = /^req_[0-9a-f]{24}$/;
const LIVE = Object.freeze(['open', 'approved', 'running']);
const KEEP_MS = 90 * 86400000;

/**
 * JSON with sorted keys: the same content is the same text, and different content never is. So only what JSON knows:
 * two dates or two maps would look alike, and a change between them would go unseen.
 */
function canonical(v) {
  if (v === undefined || v === null) return 'null';
  if (typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) return JSON.stringify(v);
  const proto = typeof v === 'object' ? Object.getPrototypeOf(v) : undefined;
  if (!Array.isArray(v) && proto !== Object.prototype && proto !== null) throw new TypeError(`cannot be compared: ${typeof v}`);
  if (Array.isArray(v)) return `[${v.map((x) => { if (x === undefined) throw new TypeError('cannot be compared: a gap in a list'); return canonical(x); }).join(',')}]`;
  return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
}
const same = (a, b) => canonical(a) === canonical(b);
const parse = (s) => { try { return s == null ? null : JSON.parse(s); } catch { return null; } };
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

// ─── Accesses ───

const access = (id) => (Number.isSafeInteger(id) ? db().prepare('SELECT * FROM mcp_accesses WHERE id = ?').get(id) || null : null);
const accesses = () => db().prepare('SELECT * FROM mcp_accesses WHERE revoked_at IS NULL ORDER BY id').all();
const accessFor = (peerId, account) => db().prepare('SELECT * FROM mcp_accesses WHERE peer_id = ? AND account = ? AND revoked_at IS NULL').get(peerId, account) || null;

/** What „alone“ stands for today in the areas that have it: the functions the person agrees to. */
const aloneFor = (areas) => JSON.stringify(Object.fromEntries(Object.entries(areas).filter(([a, m]) => m === 'alone' && a !== 'read').map(([a]) => [a, require('./functions').loosened(a)])));

function addAccess(a, now) {
  return Number(db().prepare('INSERT INTO mcp_accesses (owner_user_id, peer_id, person_basis, computer_basis, account, enabled, areas, created_at, web_domain, alone, on_server) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)')
    .run(a.ownerId, a.peerId, a.personBasis, a.computerBasis, a.account, JSON.stringify(a.areas), now, a.webDomain || null, aloneFor(a.areas), a.onServer ? 1 : 0).lastInsertRowid);
}
/** a: { ownerId, personBasis, passkeyId, expiresAt, areas, sees }: an access without a computer. It takes the place of the one before. */
function addCloud(a, now) {
  return db().transaction(() => {
    db().prepare("UPDATE mcp_accesses SET enabled = 0, revoked_at = ? WHERE kind = 'cloud' AND owner_user_id = ? AND revoked_at IS NULL").run(now, a.ownerId);
    return Number(db().prepare("INSERT INTO mcp_accesses (kind, owner_user_id, peer_id, person_basis, computer_basis, account, enabled, areas, created_at, passkey_id, expires_at, sees, alone) VALUES ('cloud', ?, NULL, ?, '', '', 1, ?, ?, ?, ?, ?, '{}')")
      .run(a.ownerId, a.personBasis, JSON.stringify(a.areas), now, a.passkeyId, a.expiresAt, JSON.stringify(a.sees)).lastInsertRowid);
  })();
}
/** webDomain undefined: stays. areas: as they count now, so an „alone“ in it was confirmed for every function there is. */
function setAccess(id, { enabled, areas, webDomain }) {
  return db().prepare(`UPDATE mcp_accesses SET enabled = ?, areas = ?, alone = ?${webDomain === undefined ? '' : ', web_domain = ?'} WHERE id = ? AND revoked_at IS NULL`).run(enabled ? 1 : 0, JSON.stringify(areas), aloneFor(areas), ...(webDomain === undefined ? [] : [webDomain]), id).changes === 1;
}
const setSees = (id, sees) => db().prepare("UPDATE mcp_accesses SET sees = ? WHERE id = ? AND kind = 'cloud' AND revoked_at IS NULL").run(JSON.stringify(sees), id);
/** Confirmed anew: what the access stands on from now on. */
const setBasis = (id, person, computer) => db().prepare('UPDATE mcp_accesses SET person_basis = ?, computer_basis = ? WHERE id = ?').run(person, computer, id);
const revoke = (id, now) => db().prepare('UPDATE mcp_accesses SET enabled = 0, revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now, id).changes === 1;

/** For „Zuletzt benutzt“; a minute is exact enough. */
const used = (id, now = Date.now()) => db().prepare('UPDATE mcp_accesses SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)').run(now, id, now - 60000);

// ─── Requests ───

/**
 * What a confirmation is for: everything the page shows and everything that will run. The parameters go in as they
 * are stored, a secret therefore encrypted: the sum says nothing about it.
 */
function digestOf(r, steps) {
  return sha(canonical({
    v: 1, id: r.id, stage: r.stage, access: r.access_id, owner: r.owner_user_id, catalog: r.catalog_version, expires: r.expires_at, reason: r.reason, ...(r.undo_of ? { undoes: r.undo_of } : {}), ...(r.by_person ? { person: 1 } : {}),
    steps: steps.map((s) => ({ n: s.n, function: s.function, effect: s.effect, params: s.params, before: s.before, texts: s.texts })),
  }));
}

/** Two requests for the same: keyed, a parameter may be a secret with few possible values. */
const contentOf = (steps) => crypto.createHmac('sha256', `mcp-content\u0000${config.encryption.key}`).update(canonical(steps.map((s) => [s.function, s.params]))).digest('hex');

const rowOf = (s) => ({ ...s, params: JSON.stringify(s.params), before: canonical(s.before), texts: JSON.stringify(s.texts) });

/** r: { access, stage, state, reason, requestKey, catalogVersion, expiresAt }; steps: [{ function, effect, params, before, texts, secret }] */
function addRequest(r, steps, now) {
  const id = `req_${crypto.randomBytes(12).toString('hex')}`;
  const content = contentOf(steps);
  const rows = steps.map((s, i) => { const row = rowOf(s); return { ...row, n: i + 1, params: s.secret ? encrypt(row.params) : row.params, secret: s.secret ? 1 : 0 }; });
  const head = { id, access_id: r.access.id, owner_user_id: r.access.owner_user_id, catalog_version: r.catalogVersion, expires_at: r.expiresAt, reason: r.reason, stage: r.stage, undo_of: r.undoOf || null, by_person: r.byPerson ? 1 : 0 };
  db().transaction(() => {
    db().prepare(`INSERT INTO mcp_requests (id, access_id, owner_user_id, state, stage, digest, content, catalog_version, reason, request_key, created_at, expires_at, undo_of, by_person)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, head.access_id, head.owner_user_id, r.state, r.stage, digestOf(head, rows), content, head.catalog_version, head.reason, r.requestKey, now, head.expires_at, head.undo_of, head.by_person);
    const ins = db().prepare('INSERT INTO mcp_request_steps (request_id, n, function, target, effect, params, secret, before, texts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const s of rows) ins.run(id, s.n, s.function, s.target, s.effect, s.params, s.secret, s.before, s.texts);
  })();
  return request(id);
}

const isRequestId = (v) => typeof v === 'string' && REQUEST_RE.test(v);
const request = (id) => (isRequestId(id) ? db().prepare('SELECT * FROM mcp_requests WHERE id = ?').get(id) || null : null);
const steps = (id) => db().prepare('SELECT * FROM mcp_request_steps WHERE request_id = ? ORDER BY n').all(id);
/** Is what is stored still what was laid out? */
const intact = (r, list) => digestOf(r, list) === r.digest;
function paramsOf(s) {
  if (s.params == null) throw new Error('parameters of a finished step');
  return JSON.parse(s.secret ? decrypt(s.params) : s.params);
}

const COLUMNS = new Set(['decided_at', 'decided_by', 'decided_name', 'method', 'via', 'code', 'started_at', 'ended_at', 'minutes', 'grant_id']);
function move(id, from, to, fields = {}) {
  const keys = Object.keys(fields);
  for (const k of keys) if (!COLUMNS.has(k)) throw new Error(`request column ${k}`);
  const done = db().prepare(`UPDATE mcp_requests SET state = ?${keys.map((k) => `, ${k} = ?`).join('')} WHERE id = ? AND state = ?`).run(to, ...keys.map((k) => fields[k]), id, from).changes === 1;
  if (done && !LIVE.includes(to)) db().prepare('UPDATE mcp_request_steps SET params = NULL WHERE request_id = ? AND secret = 1').run(id);
  return done;
}
const moveStep = (id, n, from, to, code = null) => db().prepare('UPDATE mcp_request_steps SET state = ?, code = ? WHERE request_id = ? AND n = ? AND state = ?').run(to, code, id, n, from).changes === 1;
const skipRest = (id) => db().prepare("UPDATE mcp_request_steps SET state = 'skipped' WHERE request_id = ? AND state = 'waiting'").run(id);
const setResult = (id, n, result) => db().prepare('UPDATE mcp_request_steps SET result = ? WHERE request_id = ? AND n = ?').run(result == null ? null : JSON.stringify(result), id, n);

/** How the place is after a step and the step that leads back; without both nothing can be taken back. */
const setUndo = (id, n, after, undo) => db().prepare('UPDATE mcp_request_steps SET after = ?, undo = ? WHERE request_id = ? AND n = ?').run(after, JSON.stringify(undo), id, n);
/** The request a network change on trial belongs to (netTrial.js), null for none. functions: the ones that run on trial; one of them at work is it, should its number not be noted yet. */
function requestOfTrial(trial, functions = []) {
  const x = db().prepare('SELECT request_id AS id FROM mcp_request_steps WHERE result = ? ORDER BY rowid DESC LIMIT 1').get(JSON.stringify({ trial }))
    || (functions.length ? db().prepare(`SELECT request_id AS id FROM mcp_request_steps WHERE state = 'running' AND result IS NULL AND function IN (${functions.map(() => '?').join(',')}) ORDER BY rowid DESC LIMIT 1`).get(...functions) : null);
  return x ? x.id : null;
}
const setReplaced = (id, by) => db().prepare('UPDATE mcp_requests SET replaced_by = ? WHERE id = ?').run(by, id);
/** The request that takes this one back: at work, waiting or done. */
const undoOf = (id) => db().prepare("SELECT * FROM mcp_requests WHERE undo_of = ? AND state IN ('open', 'approved', 'running', 'done', 'needs_attention') ORDER BY rowid DESC LIMIT 1").get(id) || null;

const inState = (...states) => db().prepare(`SELECT * FROM mcp_requests WHERE state IN (${states.map(() => '?').join(', ')}) ORDER BY created_at, rowid`).all(...states);
const liveOf = (accessId) => inState(...LIVE).filter((r) => r.access_id === accessId);
const byKey = (accessId, key) => db().prepare('SELECT * FROM mcp_requests WHERE access_id = ? AND request_key = ?').get(accessId, key) || null;
/** Said no since `since`: to everything, or to one function at one target, whatever else was different. */
const rejections = (accessId, since) => db().prepare("SELECT COUNT(*) AS n FROM mcp_requests WHERE access_id = ? AND by_person = 0 AND state = 'rejected' AND decided_at >= ?").get(accessId, since).n;
const rejectedAt = (accessId, fn, target, since) => db().prepare(`SELECT COUNT(DISTINCT r.id) AS n FROM mcp_requests r JOIN mcp_request_steps s ON s.request_id = r.id
  WHERE r.access_id = ? AND r.by_person = 0 AND r.state = 'rejected' AND r.decided_at >= ? AND s.function = ? AND s.target = ?`).get(accessId, since, fn, target).n;
function list({ accessId = null, open = null, limit = 50 } = {}) {
  const where = [];
  const args = [];
  if (accessId != null) { where.push('access_id = ?'); args.push(accessId); }
  if (open !== null) where.push(`state ${open ? 'IN' : 'NOT IN'} ('open', 'approved', 'running')`);
  return db().prepare(`SELECT * FROM mcp_requests ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(...args, limit);
}
function prune(now) {
  db().prepare('UPDATE mcp_marks SET old_email = NULL, email_changed_at = NULL WHERE email_changed_at < ?').run(now - 14 * 86400000);
  return db().prepare("DELETE FROM mcp_requests WHERE state NOT IN ('open', 'approved', 'running') AND created_at < ?").run(now - KEEP_MS).changes;
}

module.exports = { LIVE, canonical, same, sha, parse, access, accesses, accessFor, addAccess, addCloud, setAccess, setSees, setBasis, revoke, used, contentOf, addRequest, isRequestId, request, steps, intact, paramsOf, move, moveStep, skipRest, setResult, setUndo, setReplaced, requestOfTrial, undoOf, inState, liveOf, byKey, rejections, rejectedAt, list, prune };
