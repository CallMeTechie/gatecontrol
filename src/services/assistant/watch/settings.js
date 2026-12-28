'use strict';

// Settings of the watching (docs/feature-ki-assistent-beobachten.md
// "Einstellungen"), rows assistant.watch*. Everything is off after the update.
// Only a person changes them, through the API.

const settings = require('../../settings');
const activity = require('../../activity');
const { WatchError } = require('./errors');
const { HHMM_RE } = require('./time');

const AREAS = Object.freeze(['certs', 'backups', 'gateways', 'zigbee', 'internet', 'devices']);
const MODES = Object.freeze(['off', 'watch', 'suggest']);
// the area → the actions it can propose (none: it can only watch)
const ACTIONS = Object.freeze({ certs: ['cert_retry'], backups: ['backup_create'], gateways: ['selftest_run'], zigbee: ['zigbee_check', 'zigbee_channel'], internet: [], devices: [] });
const AI = Object.freeze(['gateways', 'zigbee', 'report']);
const LIMITS = Object.freeze({ maxOpen: Object.freeze({ min: 1, max: 10, def: 3 }), maxNotices: Object.freeze({ min: 1, max: 10, def: 3 }) });
const BUDGET_DEF = 500; // 5 €, part of the assistant's own limit
const QUIET = Object.freeze({ from: '22:00', to: '07:00' });
const K = Object.freeze({ areas: 'assistant.watch', ai: 'assistant.watch_ai', orders: 'assistant.watch_orders', report: 'assistant.watch_report', quiet: 'assistant.watch_quiet', budgetCents: 'assistant.watch_budget_cents',
  maxOpen: 'assistant.watch_max_open', maxNotices: 'assistant.watch_max_notices', state: 'assistant.watch_state' });

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
function json(key) { try { const v = JSON.parse(settings.get(key, 'null') || 'null'); return isObj(v) ? v : {}; } catch { return {}; } }
const modesOf = (a) => (ACTIONS[a].length ? [...MODES] : ['off', 'watch']);
/** The monthly limit of the assistant: the pot is a part of it, never more. */
const limitCents = () => require('../settings').get().limitCents;

function get() {
  const stored = json(K.areas);
  const ai = json(K.ai);
  const quiet = json(K.quiet);
  const num = (key, l) => { const v = settings.get(key, ''); const n = Number(v); return v !== '' && Number.isSafeInteger(n) && n >= l.min && n <= l.max ? n : l.def; };
  return {
    areas: Object.fromEntries(AREAS.map((a) => [a, Object.hasOwn(stored, a) && modesOf(a).includes(stored[a]) ? stored[a] : 'off'])),
    ai: Object.fromEntries(AI.map((a) => [a, ai[a] === true])),
    orders: settings.get(K.orders, '0') === '1', report: settings.get(K.report, '0') === '1',
    quiet: HHMM_RE.test(quiet.from) && HHMM_RE.test(quiet.to) ? { from: quiet.from, to: quiet.to } : { ...QUIET },
    budgetCents: Math.min(limitCents(), num(K.budgetCents, { min: 0, max: Number.MAX_SAFE_INTEGER, def: BUDGET_DEF })), maxOpen: num(K.maxOpen, LIMITS.maxOpen), maxNotices: num(K.maxNotices, LIMITS.maxNotices),
  };
}

const anything = (s) => s.orders || s.report || Object.values(s.areas).some((m) => m !== 'off');

/** Does the server look at anything right now? The assistant on, no emergency stop, something switched on. */
function active(s = null) {
  const policy = require('../plans/policy');
  return policy.assistantOn() && !require('../plans/settings').stopped() && anything(s || get());
}

/** After a restored backup: nothing an older backup says switches anything on. */
function allOff() { for (const k of [K.areas, K.ai]) settings.set(k, '{}'); settings.set(K.orders, '0'); settings.set(K.report, '0'); }

/** PUT: only the given fields. → { before, after } */
function save(b, { ip, user } = {}) {
  const bad = (field) => new WatchError('invalid', { field });
  if (!isObj(b) || Object.keys(b).some((k) => !['areas', 'ai', 'orders', 'report', 'quiet', 'budgetCents', 'maxOpen', 'maxNotices', '_csrf'].includes(k))) throw bad('body');
  const before = get();
  const writes = [];
  /** An object with known names and checked values, laid over what holds. */
  const map = (field, names, ok, now) => {
    const v = b[field];
    if (!isObj(v) || Object.keys(v).some((k) => !names.includes(k))) throw bad(field);
    const out = {};
    for (const n of names) { out[n] = Object.hasOwn(v, n) ? v[n] : now[n]; if (!ok(out[n], n)) throw bad(field); }
    return JSON.stringify(out);
  };
  if (b.areas !== undefined) writes.push([K.areas, map('areas', AREAS, (v, a) => modesOf(a).includes(v), before.areas)]);
  if (b.ai !== undefined) writes.push([K.ai, map('ai', AI, (v) => typeof v === 'boolean', before.ai)]);
  if (b.quiet !== undefined) writes.push([K.quiet, map('quiet', ['from', 'to'], (v) => typeof v === 'string' && HHMM_RE.test(v), before.quiet)]);
  for (const f of ['orders', 'report']) {
    if (b[f] === undefined) continue;
    if (typeof b[f] !== 'boolean') throw bad(f);
    writes.push([K[f], b[f] ? '1' : '0']);
  }
  for (const [f, l] of Object.entries({ ...LIMITS, budgetCents: { min: 0, max: limitCents() } })) {
    if (b[f] === undefined) continue;
    if (!Number.isSafeInteger(b[f]) || b[f] < l.min || b[f] > l.max) throw bad(f);
    writes.push([K[f], String(b[f])]);
  }
  for (const [k, v] of writes) settings.set(k, v);
  const after = get();
  const changed = Object.keys(after).filter((k) => JSON.stringify(after[k]) !== JSON.stringify(before[k]));
  if (changed.length) activity.log('assistant_watch_settings_changed', `AI assistant: settings of the watching changed: ${changed.join(', ')}`, { source: 'admin', ipAddress: ip, severity: 'info', details: { ...(user ? { user } : {}), changed, ...after } });
  return { before, after };
}

// ─── What the watching remembers ────────────────

/** { cursor, since, lastStart, day, notices, … }; {} while nothing is watched. */
const state = () => json(K.state);
function setState(patch) { settings.set(K.state, JSON.stringify({ ...state(), ...patch })); }
function clearState() { if (settings.get(K.state, '{}') !== '{}') settings.set(K.state, '{}'); }

module.exports = { AREAS, MODES, ACTIONS, AI, LIMITS, K, modesOf, limitCents, get, active, anything, allOff, save, state, setState, clearState };
