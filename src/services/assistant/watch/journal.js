'use strict';

// The activity log, read on from a remembered place (docs/feature-ki-assistent-beobachten.md
// "Ablauf"): what is written there with a number survives a restart, so no second
// queue is needed. Only events of GateControl itself count; what the assistant
// did or set off is skipped, or it would wake itself.
//
// Read in slices of ids with a pause in between: a long backlog never holds the
// server. The place and what a slice brought are stored in one transaction.

const { performance } = require('node:perf_hooks');
const { getDb } = require('../../../db/connection');
const settings = require('./settings');
const store = require('./store');
const { homeOf } = require('./sources');

const SLICE = 2000;  // ids asked for at once …
const ROWS = 500;  // … the entries of them taken out at once …
const SLICE_MS = 10;  // … and how long they are worked on without a pause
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
const yieldLoop = () => new Promise((resolve) => { setImmediate(resolve); });
const end = () => getDb().prepare('SELECT COALESCE(MAX(id), 0) AS n FROM activity_log').get().n;
const timeOf = (v, now) => { const t = Date.parse(`${String(v).replace(' ', 'T')}Z`); return Number.isFinite(t) ? Math.min(t, now) : now; };

function own(row, d) { return row.source === 'assistant' || d.actor === 'assistant'; }

/** One entry → what the rules count. on: areas that are watched; s: { lastStart } of the reading, changed here. → an outage of the internet to note, or null */
function take(row, d, { on, s, now, home }) {
  const at = timeOf(row.created_at, now);
  const type = row.event_type;
  if (type === 'system_start') { s.lastStart = Math.max(s.lastStart || 0, at); return null; }
  const area = TYPES[type];
  if (!area || on[area] === 'off') return null;
  if (type === 'autobackup_failed') { store.addEvent('backup_failed', 'local', at); return null; }
  const id = num(d.peer_id != null ? d.peer_id : d.peerId);
  if (!id) return null;
  if (type === 'gateway_down' || type === 'gateway_offline') {
    // told right after a start, or a second time
    if (s.lastStart && at - s.lastStart < START_MS && at >= s.lastStart) return null;
    const last = store.lastEvent(['gw_down', 'gw_up'], id);
    if (last && last.type === 'gw_down' && at - last.at < 7 * 86400000) return null;
    if (last && at - last.at < SAME_MS && last.type === 'gw_up') return null;
    store.addEvent('gw_down', id, at);
  } else if (type === 'gateway_alive' || type === 'gateway_recovered') {
    const last = store.lastEvent(['gw_down', 'gw_up'], id);
    if (last && last.type === 'gw_down') store.addEvent('gw_up', id, at);
  } else if (type === 'gateway_flap_warning') {
    // once per episode; an episode that begins anew within the hour is the same one
    const last = store.lastEvent(['gw_flap'], id);
    if (!last || at - last.at >= 3600000) store.addEvent('gw_flap', id, at, num(d.flap_count) || 0);
  } else if (type === 'netwatch_new_device') store.addEvent('new_device', id, at, num(d.count) || 1);
  else if (type === 'inet_outage') return { gateway: home(id), reported: id, minutes: num(d.minutes) || 1, at };
  return null;
}

/**
 * Everything since the remembered place.
 * @param {{ now, on: object (areas), alive: () => boolean, outage: (o) => void }} o
 * → [{ at, what }] the different bad news, for telling a flood
 */
async function read({ now, on, alive, outage }) {
  const news = [];
  const db = getDb();
  let { cursor } = settings.state();
  const last = end();
  // nothing remembered yet, or the log was replaced: from here on
  if (!Number.isSafeInteger(cursor) || cursor > last) { const s = settings.state(); settings.setState({ cursor: last, since: s.since || now }); return news; }
  // the home networks are the same for the whole reading: working them out costs more than an entry
  const homes = new Map();
  const home = (id) => { if (!homes.has(id)) homes.set(id, Math.min(...homeOf(id))); return homes.get(id); };
  const next = db.prepare(`SELECT MIN(id) AS n FROM activity_log WHERE id > ?`);
  const slice = db.prepare(`SELECT id, event_type, details, source, created_at FROM activity_log WHERE id > ? AND id <= ? AND event_type IN (${MARKS}) ORDER BY id LIMIT ${ROWS}`);
  while (cursor < last) {
    const first = next.get(cursor).n;
    if (first == null) break;
    let to = Math.min(last, first - 1 + SLICE);
    const s = { lastStart: settings.state().lastStart };
    db.transaction(() => {
      const until = performance.now() + SLICE_MS;
      const rows = slice.all(first - 1, to, ...Object.keys(TYPES));
      if (rows.length === ROWS) to = rows[ROWS - 1].id;
      for (const row of rows) {
        // enough for one go: this one is the first of the next
        if (performance.now() > until && row.id > first) { to = row.id - 1; break; }
        const d = store.parse(row.details) || {};
        if (own(row, d)) continue;
        const o = take(row, d, { on, s, now, home });
        if (o) outage(o);
        const at = timeOf(row.created_at, now);
        if (!QUIET.has(row.event_type) && now - at < RECENT_MS) news.push({ at, what: `${row.event_type}:${num(d.peer_id ?? d.peerId ?? d.routeId ?? d.targetId ?? d.target_id) || row.event_type}` });
      }
      settings.setState({ cursor: to, lastStart: s.lastStart });
    })();
    cursor = to;
    if (cursor < last) { await yieldLoop(); if (!alive()) return []; }
  }
  return news;
}

module.exports = { TYPES, SLICE, START_MS, end, read };
