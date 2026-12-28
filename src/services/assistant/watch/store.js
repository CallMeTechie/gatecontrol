'use strict';

// The tables of the watching (migration 182): observations, counted events,
// mutes, rejected suggestions. Never part of a backup.

const crypto = require('node:crypto');
const { getDb } = require('../../../db/connection');

// Statements are kept per open database: one for every entry of a long backlog would cost more than the entry, and
// clearing them away again holds the thread at a time nobody chooses.
const kept = new WeakMap();
const KEPT_MAX = 300;
function sql(text) {
  const d = getDb();
  if (!kept.has(d)) kept.set(d, new Map());
  const all = kept.get(d);
  let s = all.get(text);
  if (!s) { if (all.size >= KEPT_MAX) all.clear(); s = d.prepare(text); all.set(text, s); }
  return s;
}
const db = () => ({ prepare: sql });
const DAY = 86400000;
const ID_RE = /^obs_[0-9a-f]{24}$/;
const isId = (v) => typeof v === 'string' && ID_RE.test(v);
const newId = (prefix) => `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
const KEEP = Object.freeze({ closed: 90 * DAY, events: 35 * DAY, reports: 26 * 7 * DAY });

const parse = (v) => { try { return v == null ? null : JSON.parse(v); } catch { return null; } };
const JSON_COLUMNS = new Set(['params', 'evidence', 'facts', 'names', 'episodes', 'plan_note', 'ai_sent', 'action']);
function rowOf(r) {
  if (!r) return null;
  const out = { ...r };
  for (const k of JSON_COLUMNS) out[k] = parse(r[k]);
  out.episodes = Array.isArray(out.episodes) ? out.episodes : [];
  return out;
}

const COLUMNS = new Set(['state', 'level', 'variant', 'params', 'evidence', 'facts', 'names', 'action', 'count', 'episodes', 'attached', 'present', 'last_at', 'wait_since', 'absent_since', 'opened_at', 'ended_at', 'end_code', 'end_by', 'held_level',
  'plan_id', 'plan_seen', 'plan_note', 'plan_tried_at', 'check_at', 'check_action', 'check_trigger', 'ai_state', 'ai_reason', 'ai_tries', 'ai_next_at', 'ai_at', 'ai_text', 'ai_sent', 'notice', 'notified_at', 'key', 'gateway']);
const value = (k, v) => (JSON_COLUMNS.has(k) && v != null ? JSON.stringify(v) : (v === undefined ? null : v));

function insert(o) {
  const id = newId('obs');
  const f = { id, rule: o.rule, area: o.area, key: o.key, state: o.state, variant: o.variant, first_at: o.first_at, last_at: o.last_at };
  for (const k of COLUMNS) if (o[k] !== undefined) f[k] = value(k, o[k]);
  const keys = Object.keys(f);
  db().prepare(`INSERT INTO assistant_observations (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...keys.map((k) => f[k]));
  return get(id);
}

function set(id, fields) {
  const keys = Object.keys(fields);
  for (const k of keys) if (!COLUMNS.has(k)) throw new Error(`observation column ${k}`);
  if (keys.length) db().prepare(`UPDATE assistant_observations SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => value(k, fields[k])), id);
  return get(id);
}

function get(id) { return isId(id) ? rowOf(db().prepare('SELECT * FROM assistant_observations WHERE id = ?').get(id)) : null; }
/** The newest observation of a place. */
const latest = (rule, key) => rowOf(db().prepare('SELECT * FROM assistant_observations WHERE rule = ? AND key = ? ORDER BY first_at DESC, rowid DESC LIMIT 1').get(rule, key));
const where = (sql, ...args) => db().prepare(`SELECT * FROM assistant_observations WHERE ${sql}`).all(...args).map(rowOf);
/** The ids of the rows whose condition held at the last look, and of the muted ones. */
const heldIds = () => db().prepare("SELECT id FROM assistant_observations WHERE present = 1 OR state = 'mute'").all().map((r) => r.id);

const ids = (sql0, ...args) => db().prepare(`SELECT id FROM assistant_observations WHERE ${sql0}`).all(...args).map((r) => r.id);

const STATES = Object.freeze(['open', 'done', 'self', 'mute']);
const list = (state, limit) => where('state = ? ORDER BY COALESCE(ended_at, last_at) DESC, rowid DESC LIMIT ?', state, limit);
function counts() {
  const out = Object.fromEntries(STATES.map((s) => [s, 0]));
  for (const r of db().prepare("SELECT state, COUNT(*) AS n FROM assistant_observations WHERE state <> 'pending' GROUP BY state").all()) if (Object.hasOwn(out, r.state)) out[r.state] = r.n;
  return out;
}
const countOpen = () => db().prepare("SELECT COUNT(*) AS n FROM assistant_observations WHERE state = 'open'").get().n;
/** Is there anything to read: observations, orders or reports? */
const any = () => db().prepare(`SELECT EXISTS (SELECT 1 FROM assistant_observations WHERE state <> 'pending') OR EXISTS (SELECT 1 FROM assistant_reports)
  OR EXISTS (SELECT 1 FROM assistant_orders WHERE state <> 'draft') AS n`).get().n === 1;

// ─── Counted events ─────────────────────────────

function addEvent(type, key, at, v = null) { db().prepare('INSERT INTO assistant_watch_events (type, key, at, value) VALUES (?, ?, ?, ?)').run(type, String(key), at, v); }
const events = (type, key, since) => db().prepare('SELECT at, value FROM assistant_watch_events WHERE type = ? AND key = ? AND at >= ? ORDER BY at, id').all(type, String(key), since);
const lastEvent = (types, key) => db().prepare(`SELECT type, at, value FROM assistant_watch_events WHERE key = ? AND type IN (${types.map(() => '?').join(', ')}) ORDER BY at DESC, id DESC LIMIT 1`).get(String(key), ...types) || null;
/** All events of a kind at one place in one row: { first, last, sum }. */
const eventSum = (type, key, since) => db().prepare('SELECT MIN(at) AS first, MAX(at) AS last, SUM(COALESCE(value, 1)) AS sum FROM assistant_watch_events WHERE type = ? AND key = ? AND at >= ?').get(type, String(key), since);
const eventKeys = (type, since) => db().prepare('SELECT DISTINCT key FROM assistant_watch_events WHERE type = ? AND at >= ?').all(type, since).map((r) => r.key);

// ─── Mutes and rejected suggestions ─────────────

const ALL = '*';
function mute(rule, key, { level, until, by, now }) {
  db().prepare('INSERT OR REPLACE INTO assistant_watch_mutes (rule, key, level, until, by_name, at) VALUES (?, ?, ?, ?, ?, ?)').run(rule, key, level, until == null ? null : until, by || null, now);
}
function unmute(rule, key) { return db().prepare('DELETE FROM assistant_watch_mutes WHERE rule = ? AND key = ?').run(rule, key).changes; }
/** The mute that holds for a place; of two the one that hides more. */
function muteOf(rule, key, now) {
  const rows = db().prepare('SELECT * FROM assistant_watch_mutes WHERE rule = ? AND key IN (?, ?) AND (until IS NULL OR until > ?)').all(rule, key, ALL, now);
  return rows.sort((a, b) => b.level - a.level)[0] || null;
}
const mutedRules = () => db().prepare('SELECT rule FROM assistant_watch_mutes WHERE key = ? ORDER BY rule').all(ALL).map((r) => r.rule);

const memory = (action, key) => db().prepare('SELECT * FROM assistant_watch_memory WHERE action = ? AND key = ?').get(action, key) || null;
/** A suggestion was rejected: once → away until something new happens (stamp); twice → until. */
function reject(action, key, { stamp, until }) {
  const m = memory(action, key);
  const n = (m ? m.rejected : 0) + 1;
  db().prepare('INSERT OR REPLACE INTO assistant_watch_memory (action, key, rejected, stamp, until) VALUES (?, ?, ?, ?, ?)').run(action, key, n >= 2 ? 0 : n, stamp, n >= 2 ? until : null);
  return n;
}
const forget = (action, key) => db().prepare('DELETE FROM assistant_watch_memory WHERE action = ? AND key = ?').run(action, key);

// ─── Housekeeping ───────────────────────────────

const PRUNE = 2000; // rows of a table at once; the rest an hour later
function prune(now = Date.now()) {
  const drop = (table, where, ...a) => db().prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${where} LIMIT ${PRUNE})`).run(...a);
  drop('assistant_observations', "state IN ('done', 'self') AND present = 0 AND COALESCE(ended_at, last_at) < ?", now - KEEP.closed);
  drop('assistant_watch_events', 'at < ?', now - KEEP.events);
  drop('assistant_watch_mutes', 'until IS NOT NULL AND until <= ?', now);
  drop('assistant_watch_memory', 'until IS NOT NULL AND until <= ?', now);
  drop('assistant_reports', 'created_at < ?', now - KEEP.reports);
}

module.exports = { sql, isId, newId, parse, insert, set, get, latest, where, ids, heldIds, STATES, list, counts, countOpen, any, addEvent, events, lastEvent, eventSum, eventKeys, ALL, mute, unmute, muteOf, mutedRules, memory, reject, forget, prune, KEEP };
