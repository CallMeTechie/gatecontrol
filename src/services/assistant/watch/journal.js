'use strict';

// The activity log, read on from a remembered place (docs/feature-ki-assistent-beobachten.md
// "Ablauf"): what is written there with a number survives a restart, so no second
// queue is needed. Only events of GateControl itself count; what the assistant
// did or set off is skipped, or it would wake itself.
//
// Read in slices of a few milliseconds with a pause in between (pace.js): a long
// backlog never holds the server. The place and what a slice brought are stored in one transaction.

const { getDb } = require('../../../db/connection');
const settings = require('./settings');
const store = require('./store');
const { Pace, turn } = require('./pace');
const { homeOf } = require('./sources');

const SLICE = 2000;  // ids asked for at once …
const ROWS = 200;  // … the entries of them taken out at once …
const MIN = 60000;
const START_MS = 15 * MIN; // right after a start every gateway looks gone
const RECENT_MS = 10 * MIN; // older ones say nothing about a flood now
const SAME_MS = 5 * MIN;   // two ways of the server tell the same outage

// event → the area it belongs to, null: only counted for a flood
const TYPES = Object.freeze({
  system_start: 'always', gateway_down: 'gateways', gateway_offline: 'gateways', gateway_alive: 'gateways', gateway_recovered: 'gateways', gateway_flap_warning: 'gateways',
  autobackup_failed: 'backups', inet_outage: 'internet', netwatch_new_device: 'devices',
  route_down: null, dns_filter_down: null, zigbee_device_gone: null, storage_target_unreachable: null, uplink_failover: null, dhcp_down: null, offsite_backup_failed: null, gateway_disk_alert: null, tls_renewal_failed: null,
});
const MARKS = Object.keys(TYPES).map(() => '?').join(', ');
const QUIET = new Set(['system_start', 'gateway_alive', 'gateway_recovered']); // good news is no flood

const num = (v) => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : null; };
const end = () => getDb().prepare('SELECT COALESCE(MAX(id), 0) AS n FROM activity_log').get().n;
const timeOf = (v, now) => { const t = Date.parse(`${String(v).replace(' ', 'T')}Z`); return Number.isFinite(t) ? Math.min(t, now) : now; };

function own(row, d) { return row.source === 'assistant' || d.actor === 'assistant'; }

/**
 * What one reading remembers of the places it met, so that an entry costs no question to the database. It lives as long as
 * the reading: an error or a stop drops it, and the next one asks the database, which has whole slices only.
 */
class Memory {
  constructor() { this.last = new Map(); this.homes = new Map(); this.outages = new Map(); }

  /** The newest event of a group of types at a place. */
  lastOf(group, types, id) {
    const k = `${group}:${id}`;
    if (!this.last.has(k)) this.last.set(k, store.lastEvent(types, id));
    return this.last.get(k);
  }

  add(group, type, id, at, value) {
    store.addEvent(type, id, at, value);
    const was = this.last.get(`${group}:${id}`);
    if (!was || at >= was.at) this.last.set(`${group}:${id}`, { type, at, value });
  }

  /** The home networks are the same for the whole reading. */
  home(id) { if (!this.homes.has(id)) this.homes.set(id, Math.min(...homeOf(id))); return this.homes.get(id); }

  /** Short outages of the internet: counted here, written once for a slice. */
  outage(o) { const x = this.outages.get(o.gateway); this.outages.set(o.gateway, x ? { ...o, at: Math.max(x.at, o.at), minutes: o.at >= x.at ? o.minutes : x.minutes, count: x.count + 1 } : { ...o, count: 1 }); }
}

/** One entry → what the rules count. on: areas that are watched; s: { lastStart } of the reading, changed here. */
function take(row, d, { on, s, now, memory }) {
  const at = timeOf(row.created_at, now);
  const type = row.event_type;
  if (type === 'system_start') { s.lastStart = Math.max(s.lastStart || 0, at); return; }
  const area = TYPES[type];
  if (!area || on[area] === 'off') return;
  if (type === 'autobackup_failed') { store.addEvent('backup_failed', 'local', at); return; }
  const id = num(d.peer_id != null ? d.peer_id : d.peerId);
  if (!id) return;
  if (type === 'gateway_down' || type === 'gateway_offline') {
    // told right after a start, or a second time
    if (s.lastStart && at - s.lastStart < START_MS && at >= s.lastStart) return;
    const last = memory.lastOf('gw', ['gw_down', 'gw_up'], id);
    if (last && last.type === 'gw_down' && at - last.at < 7 * 86400000) return;
    if (last && at - last.at < SAME_MS && last.type === 'gw_up') return;
    memory.add('gw', 'gw_down', id, at);
  } else if (type === 'gateway_alive' || type === 'gateway_recovered') {
    const last = memory.lastOf('gw', ['gw_down', 'gw_up'], id);
    if (last && last.type === 'gw_down') memory.add('gw', 'gw_up', id, at);
  } else if (type === 'gateway_flap_warning') {
    // once per episode; an episode that begins anew within the hour is the same one
    const last = memory.lastOf('flap', ['gw_flap'], id);
    if (!last || at - last.at >= 3600000) memory.add('flap', 'gw_flap', id, at, num(d.flap_count) || 0);
  } else if (type === 'netwatch_new_device') store.addEvent('new_device', id, at, num(d.count) || 1);
  else if (type === 'inet_outage') memory.outage({ gateway: memory.home(id), reported: id, minutes: num(d.minutes) || 1, at });
}

/**
 * Everything since the remembered place.
 * @param {{ now, on: object (areas), alive: () => boolean, outage: (o) => void }} o  outage: several of one home at once, with their count
 * → Map(what → when) the different bad news of the last minutes, for telling a flood
 */
async function read({ now, on, alive, outage }) {
  const news = new Map();
  const db = getDb();
  let { cursor } = settings.state();
  const last = end();
  // nothing remembered yet, or the log was replaced: from here on
  if (!Number.isSafeInteger(cursor) || cursor > last) { const s = settings.state(); settings.setState({ cursor: last, since: s.since || now }); return news; }
  const memory = new Memory();
  const pace = new Pace();
  const next = db.prepare('SELECT MIN(id) AS n FROM activity_log WHERE id > ?');
  const slice = db.prepare(`SELECT id, event_type, details, source, created_at FROM activity_log WHERE id > ? AND id <= ? AND event_type IN (${MARKS}) ORDER BY id LIMIT ${ROWS}`);
  const types = Object.keys(TYPES);
  // the place and what came before it belong together: whole or not at all
  const go = db.transaction((first) => {
    let to = Math.min(last, first - 1 + SLICE);
    const s = { lastStart: settings.state().lastStart };
    const rows = slice.all(first - 1, to, ...types);
    if (rows.length === ROWS) to = rows[ROWS - 1].id;
    for (const row of rows) {
      // enough for one go: this one is the first of the next
      if (row.id > first && pace.over) { to = row.id - 1; break; }
      const d = store.parse(row.details) || {};
      if (own(row, d)) continue;
      take(row, d, { on, s, now, memory });
      const at = timeOf(row.created_at, now);
      if (!QUIET.has(row.event_type) && now - at < RECENT_MS) news.set(`${row.event_type}:${num(d.peer_id ?? d.peerId ?? d.routeId ?? d.targetId ?? d.target_id) || row.event_type}`, at);
    }
    for (const o of memory.outages.values()) outage(o);
    memory.outages.clear();
    settings.setState({ cursor: to, lastStart: s.lastStart });
    return to;
  });
  while (cursor < last) {
    const first = next.get(cursor).n;
    if (first == null) break;
    cursor = go(first);
    if (cursor < last) { await turn(); if (!alive()) return new Map(); pace.begin(); }
  }
  return news;
}

module.exports = { TYPES, SLICE, START_MS, end, read };
