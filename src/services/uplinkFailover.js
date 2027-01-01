'use strict';

// Notleitung (Ersatz-Internet über einen beliebigen LTE-/5G-Router), server side — contract, events and
// rules in docs/feature-uplink-failover.md; the gateway side is gatecontrol-gateway src/uplink/.
//
// Step 1 of the design: every gateway with the capability `failover-uplink` can keep its own way to the
// server (tunnel, heartbeat, alarms) over a backup router in the home network when the landline fails.
// Off by default, per gateway.
//
//   settings   gateway_features.settings.uplink { enabled, router, prefix, address, addressAuto,
//              testIntervalMin, limitMb, testAt } (gatewayFeatures.js stores them; normalizeSettings /
//              patchField / finalize here). The router address and the gateway's own second address are
//              admin input: they appear in the settings fields of the tab only — never in the status,
//              lists, notifications or the log.
//   config     features.uplink of the config pull — only while switched on (no other gateway's hash changes)
//   ingest     POST /api/v1/gateway/uplink: the gateway's events → log rows (uplink_events, migration 169),
//              notifications of the topic "network" (rows uplink_state, uplink_backup)
//   view       the tab "Notleitung" of the gateway page, the badge of the gateway list
//   home alarm a landline loss with the cause "router" and an alarm of the WLAN guard within ± 2 min of
//              each other raise the alarm to "hoch" (wlanGuard.onLineLoss / lineLossNear)

const { getDb } = require('../db/connection');
const logger = require('../utils/logger');

const MIN_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MIN_MS;
const MB = 1024 * 1024;
const CORRELATE_MS = 2 * MIN_MS;
const RETENTION_DAYS = 90;
const MAX_EVENTS = 1000;
const MAX_REPORT = 50;
const UID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const KINDS = new Set(['failover', 'restored', 'both_down', 'backup_down', 'backup_up', 'unstable', 'volume', 'test']);
// „Haus-Failover“ (services/homeFailover.js): the gateways send its events with this report
const HOUSE_KINDS = new Set(['house_role', 'house_path', 'house_volume']);
const CAUSES = ['router', 'isp', 'unknown'];
const BACKUP_REASONS = ['router', 'server', 'lost', 'error'];
// the gateway release with src/uplink (the capability decides; the version is only the hint "update needed")
const MIN_GATEWAY = '1.54.0';
const CAPABILITY = 'failover-uplink';

const DEFAULTS = Object.freeze({ enabled: false, router: '', prefix: 24, address: '', addressAuto: true, testIntervalMin: 30, limitMb: 500, testAt: 0 });

class UplinkError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

function db() { return getDb(); }
function json(s, d = null) { try { return s ? JSON.parse(s) : d; } catch { return d; } }
function iso(ms) { return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null; }

// ─── IPv4 ──────────────────────────────────────────────────────────────

function parseV4(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(typeof ip === 'string' ? ip.trim() : '');
  if (!m) return null;
  const o = m.slice(1).map(Number);
  return o.every((x) => x <= 255) ? o : null;
}
function v4Int(ip) { return parseV4(ip).reduce((a, o) => ((a << 8) + o) >>> 0, 0); }
function intV4(n) { return [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.'); }
function maskOf(prefix) { return (~(0xffffffff >>> prefix)) >>> 0; }
/** A host address a LAN router or the gateway may have: no 0/8, 127/8, link-local, multicast/reserved. */
function usableHost(ip) {
  const o = parseV4(ip);
  if (!o) return false;
  if (o[0] === 0 || o[0] === 127 || o[0] >= 224) return false;
  return !(o[0] === 169 && o[1] === 254);
}
function inNet(ip, net, prefix) { return ((v4Int(ip) & maskOf(prefix)) >>> 0) === ((v4Int(net) & maskOf(prefix)) >>> 0); }
function edgeOfNet(ip, prefix) {
  const host = (v4Int(ip) & ~maskOf(prefix)) >>> 0;
  return host === 0 || host === ((~maskOf(prefix)) >>> 0);
}

// ─── Settings ──────────────────────────────────────────────────────────

function int(v, min, max, d) { return Number.isInteger(v) && v >= min && v <= max ? v : d; }

function normalizeSettings(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const prefix = int(r.prefix, 16, 30, DEFAULTS.prefix);
  const router = usableHost(r.router) ? r.router.trim() : '';
  let address = usableHost(r.address) ? r.address.trim() : '';
  if (address && (!router || address === router || !inNet(address, router, prefix) || edgeOfNet(address, prefix))) address = '';
  return {
    enabled: r.enabled === true && !!router,
    router,
    prefix,
    address,
    addressAuto: r.addressAuto !== false,
    testIntervalMin: int(r.testIntervalMin, 5, 1440, DEFAULTS.testIntervalMin),
    limitMb: int(r.limitMb, 0, 1_000_000, DEFAULTS.limitMb),
    testAt: Number.isSafeInteger(r.testAt) && r.testAt > 0 ? r.testAt : 0,
  };
}

/** One field of PUT …/uplink (or PUT …/features { uplink }) → the stored value; throws UplinkError('invalid'). */
function patchField(field, val) {
  switch (field) {
    case 'enabled':
      if (typeof val !== 'boolean') throw new UplinkError('invalid', 'uplink.enabled: true or false');
      return val;
    case 'router': {
      const s = typeof val === 'string' ? val.trim() : null;
      if (s === null || (s !== '' && !usableHost(s))) throw new UplinkError('invalid', 'uplink.router: an IPv4 address of the backup router');
      return s;
    }
    case 'prefix':
      if (!Number.isInteger(val) || val < 16 || val > 30) throw new UplinkError('invalid', 'uplink.prefix: 16 … 30');
      return val;
    case 'address': {
      // '' or null = assigned automatically
      const s = val === null ? '' : (typeof val === 'string' ? val.trim() : null);
      if (s === null || (s !== '' && !usableHost(s))) throw new UplinkError('invalid', 'uplink.address: an IPv4 address or empty (automatic)');
      return s;
    }
    case 'testIntervalMin':
      if (!Number.isInteger(val) || val < 5 || val > 1440) throw new UplinkError('invalid', 'uplink.testIntervalMin: 5 … 1440 minutes');
      return val;
    case 'limitMb':
      if (!Number.isInteger(val) || val < 0 || val > 1_000_000) throw new UplinkError('invalid', 'uplink.limitMb: 0 (no limit) … 1000000');
      return val;
    case 'test':
      if (val !== true) throw new UplinkError('invalid', 'uplink.test: true');
      return true;
    default:
      throw new UplinkError('invalid', `uplink.${field}: unknown`);
  }
}

function caps(tel) { return tel && Array.isArray(tel.capabilities) ? tel.capabilities.filter((x) => typeof x === 'string') : []; }

function telemetryOf(peerId) {
  try {
    const r = db().prepare('SELECT last_health FROM gateway_meta WHERE peer_id = ?').get(Number(peerId));
    const h = json(r && r.last_health, {}) || {};
    return h.telemetry && typeof h.telemetry === 'object' ? h.telemetry : {};
  } catch { return {}; }
}

/** Own addresses already given to the other gateways in the same backup network. */
function takenAddresses(peerId, router, prefix) {
  const out = new Set([router]);
  let rows = [];
  try { rows = db().prepare('SELECT peer_id, settings FROM gateway_features WHERE peer_id != ?').all(Number(peerId)); } catch { rows = []; }
  for (const r of rows) {
    const u = normalizeSettings((json(r.settings, {}) || {}).uplink);
    if (u.address && u.router && inNet(u.router, router, prefix)) out.add(u.address);
  }
  return out;
}

/** The highest free host address of the backup network (the backup router's DHCP is off; its own address is low). */
function autoAddress(peerId, router, prefix) {
  const taken = takenAddresses(peerId, router, prefix);
  const net = (v4Int(router) & maskOf(prefix)) >>> 0;
  const last = (net | (~maskOf(prefix) >>> 0)) >>> 0;
  for (let n = last - 1; n > net && n >= last - 64; n--) {
    const ip = intV4(n >>> 0);
    if (!taken.has(ip)) return ip;
  }
  return '';
}

/**
 * After a patch: the capability (switching on needs `failover-uplink` — otherwise the reason of the gateway's
 * self-test), the router before switching on, the own address (automatic or checked), "Jetzt testen".
 */
function finalize(peerId, before, after, patch, tel, now = Date.now()) {
  const p = patch || {};
  const out = { ...after };
  if (p.test === true) {
    if (!out.enabled) throw new UplinkError('not_enabled', 'switch the backup line on first');
    out.testAt = now;
  } else out.testAt = before.testAt || 0;
  delete out.test;
  if (p.enabled === true && !out.router) throw new UplinkError('router_required', 'uplink.router is needed to switch the backup line on');
  // a manual address as typed (normalize would quietly drop one outside the backup network)
  if (typeof p.address === 'string' && p.address.trim()) out.address = p.address.trim();
  const turningOn = p.enabled === true && !before.enabled;
  if (turningOn && !caps(tel).includes(CAPABILITY)) {
    const pc = tel && tel.platformCheck && tel.platformCheck.failoverUplink;
    throw new UplinkError('not_capable', pc && pc.reason ? `this gateway cannot use a backup line: ${pc.reason}` : 'this gateway cannot use a backup line (update it or see its self-test)');
  }
  if (out.enabled && !out.router) throw new UplinkError('router_required', 'uplink.router is needed to switch the backup line on');
  if (Object.prototype.hasOwnProperty.call(p, 'address')) out.addressAuto = out.address === '';
  if (out.router) {
    if (out.address && !out.addressAuto) {
      if (out.address === out.router || !inNet(out.address, out.router, out.prefix) || edgeOfNet(out.address, out.prefix)) {
        throw new UplinkError('invalid', 'uplink.address: must be a free address in the network of the backup router');
      }
      if (takenAddresses(peerId, out.router, out.prefix).has(out.address)) throw new UplinkError('address_taken', 'uplink.address: another gateway already uses this address');
    } else {
      // keep an automatic address while it still fits; otherwise pick a new one
      const keep = out.address && out.address !== out.router && inNet(out.address, out.router, out.prefix) && !edgeOfNet(out.address, out.prefix)
        && !takenAddresses(peerId, out.router, out.prefix).has(out.address);
      out.address = keep ? out.address : autoAddress(peerId, out.router, out.prefix);
      out.addressAuto = true;
      if (out.enabled && !out.address) throw new UplinkError('invalid', 'no free address left in the network of the backup router');
    }
  }
  return normalizeSettings(out);
}

/** features.uplink of the config pull — absent while switched off. */
function configPayload(s) {
  const u = s && s.uplink ? s.uplink : null;
  if (!u || !u.enabled || !u.router || !u.address) return null;
  return { enabled: true, router: u.router, address: u.address, prefix: u.prefix, testIntervalMin: u.testIntervalMin, limitMb: u.limitMb, test: u.testAt || 0 };
}

function settingsOf(peerId) {
  try { return require('./gatewayFeatures').get(peerId).uplink; } catch { return normalizeSettings(null); }
}

// ─── Home network ──────────────────────────────────────────────────────

function homeIds(peerId) {
  try {
    const ids = require('./homeNetwork').homeMap().get(Number(peerId));
    return ids && ids.length ? ids.slice().sort((a, b) => a - b) : [Number(peerId)];
  } catch { return [Number(peerId)]; }
}
/** One key per home network: the lowest gateway id in it. */
function homeKey(peerId) { return homeIds(peerId)[0]; }

function gatewayName(peerId) {
  const r = db().prepare('SELECT name FROM peers WHERE id = ?').get(Number(peerId));
  return r ? r.name : null;
}
/** "Zuhause" (the location of the gateway) or the gateway's name. */
function placeName(peerId) {
  try {
    const loc = require('./gatewayLocations').get(Number(peerId));
    if (loc && loc.name) return String(loc.name).slice(0, 60);
  } catch { /* no locations */ }
  return gatewayName(peerId) || `#${peerId}`;
}

// ─── Store ─────────────────────────────────────────────────────────────

function addRow(peerId, { uid, kind, at, data }) {
  const r = db().prepare('INSERT OR IGNORE INTO uplink_events (peer_id, uid, kind, at, data, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(peerId, uid, kind, at, data ? JSON.stringify(data) : null, Date.now());
  return r.changes ? Number(r.lastInsertRowid) : null;
}

/** The way of one gateway from its last switch: { active: 'backup'|'lan', since, lostAt, cause } */
function lineOf(peerId) {
  const r = db().prepare("SELECT kind, at, data FROM uplink_events WHERE peer_id = ? AND kind IN ('failover', 'restored') ORDER BY at DESC, id DESC LIMIT 1").get(Number(peerId));
  if (r && r.kind === 'failover') {
    const d = json(r.data, {}) || {};
    return { active: 'backup', since: r.at, lostAt: d.lostAt || r.at, cause: d.cause || 'unknown' };
  }
  return { active: 'lan', since: r ? r.at : null, lostAt: null, cause: null };
}

/** Gateways of the home network on the backup line right now. */
function onBackup(peerId) {
  return homeIds(peerId).filter((id) => lineOf(id).active === 'backup');
}

function volumeOf(peerId) {
  const tel = telemetryOf(peerId);
  const u = tel.uplink && typeof tel.uplink === 'object' ? tel.uplink : {};
  const b = u.bytes && typeof u.bytes === 'object' ? u.bytes : {};
  return { month: Number.isFinite(b.gwMonth) ? b.gwMonth : null, limit: Number.isFinite(u.limitBytes) ? u.limitBytes : null };
}

// ─── Texts (server language) ───────────────────────────────────────────

function txt() { return require('./notify/text'); }
function fmtClock(ms, lang) {
  try {
    return new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : 'de-DE', { hour: '2-digit', minute: '2-digit', timeZone: require('./notify/router').serverTz() }).format(new Date(ms));
  } catch { return new Date(ms).toISOString().slice(11, 16); }
}
function fmtMb(bytes, lang) {
  const n = Math.max(0, Number(bytes) || 0) / MB;
  const v = n < 10 ? Math.round(n * 10) / 10 : Math.round(n);
  return `${lang === 'en' ? String(v) : String(v).replace('.', ',')} MB`;
}
function fmtMinutes(ms) { return String(Math.max(1, Math.round(ms / MIN_MS))); }

/** Title, text and facts (≤ 6) of a notification — never an address. */
function pushFor(kind, { peerId, ev, now = Date.now() }) {
  const T = txt();
  const lang = T.serverLang();
  const place = placeName(peerId);
  const gw = gatewayName(peerId) || `#${peerId}`;
  const f = (key, value) => (value == null || value === '' ? null : { label: T.t(lang, 'push.uplink.fact.' + key), value: String(value) });
  const total = homeIds(peerId).filter((id) => settingsOf(id).enabled).length || 1;
  if (kind === 'failover') {
    const n = onBackup(peerId).length;
    const lostAt = Math.min(...onBackup(peerId).map((id) => lineOf(id).lostAt).filter(Number.isFinite), ev.lostAt || ev.at);
    const v = volumeOf(peerId);
    return {
      title: T.t(lang, 'push.uplink.title.failover'),
      body: T.t(lang, n === 1 ? 'push.uplink.body.failover_one' : 'push.uplink.body.failover', { place, since: fmtClock(lostAt, lang), n: String(n) }),
      facts: [
        f('cause', T.t(lang, 'push.uplink.cause.' + (CAUSES.includes(ev.cause) ? ev.cause : 'unknown'))),
        f('gateways', T.t(lang, 'push.uplink.of', { n: String(n), total: String(Math.max(n, total)) })),
        v.limit ? f('volume', T.t(lang, 'push.uplink.volume_of', { used: fmtMb(v.month || 0, lang), limit: fmtMb(v.limit, lang) })) : null,
        f('since', fmtClock(lostAt, lang)),
      ].filter(Boolean),
    };
  }
  if (kind === 'restored') {
    const started = ev.startedAt || ev.since || ev.at;
    return {
      title: T.t(lang, 'push.uplink.title.restored'),
      body: T.t(lang, 'push.uplink.body.restored', { place, since: fmtClock(ev.stableSince || ev.at, lang), minutes: fmtMinutes(ev.at - started), volume: fmtMb(ev.bytesTotal || 0, lang) }),
      facts: [f('duration', T.t(lang, 'push.uplink.minutes', { n: fmtMinutes(ev.at - started) })), f('used', fmtMb(ev.bytesTotal || 0, lang))].filter(Boolean),
    };
  }
  if (kind === 'backup_down') {
    const reason = BACKUP_REASONS.includes(ev.reason) ? ev.reason : 'error';
    return {
      title: T.t(lang, 'push.uplink.title.backup_down'),
      body: T.t(lang, 'push.uplink.body.backup_down', { gateway: gw, reason: T.t(lang, 'push.uplink.reason.' + reason) }),
      facts: [f('reason', T.t(lang, 'push.uplink.reason.' + reason)), f('since', fmtClock(ev.at, lang))].filter(Boolean),
    };
  }
  if (kind === 'backup_up') return { title: T.t(lang, 'push.uplink.title.backup_up'), body: T.t(lang, 'push.uplink.body.backup_up', { gateway: gw }), facts: [] };
  if (kind === 'unstable') {
    return { title: T.t(lang, 'push.uplink.title.unstable'), body: T.t(lang, 'push.uplink.body.unstable', { gateway: gw, n: String(ev.switches || 4) }), facts: [] };
  }
  if (kind === 'volume') {
    const level = ev.level === 'exhausted' ? 'exhausted' : 'warn';
    return {
      title: T.t(lang, 'push.uplink.title.volume_' + level),
      body: T.t(lang, 'push.uplink.body.volume_' + level, { gateway: gw, used: fmtMb(ev.bytes, lang), limit: fmtMb(ev.limitBytes, lang) }),
      facts: [f('used', T.t(lang, 'push.uplink.volume_of', { used: fmtMb(ev.bytes, lang), limit: fmtMb(ev.limitBytes, lang) }))].filter(Boolean),
    };
  }
  return null;
}

const ACTIVITY = {
  failover: { type: 'uplink_failover', severity: 'warning', msg: (gw) => `Landline down at gateway "${gw}" — backup line active` },
  restored: { type: 'uplink_restored', severity: 'success', msg: (gw) => `Landline back at gateway "${gw}" — backup line off` },
  backup_down: { type: 'uplink_backup_down', severity: 'warning', msg: (gw) => `Backup line of gateway "${gw}" failed` },
  backup_up: { type: 'uplink_backup_up', severity: 'success', msg: (gw) => `Backup line of gateway "${gw}" works again` },
  unstable: { type: 'uplink_unstable', severity: 'warning', msg: (gw) => `Landline of gateway "${gw}" unstable — staying on the backup line` },
  volume: { type: 'uplink_volume', severity: 'warning', msg: (gw) => `Data volume of the backup line of gateway "${gw}"` },
};

function emit(kind, peerId, ev, extra = {}) {
  const a = ACTIVITY[kind];
  if (!a) return;
  try {
    require('./activity').log(a.type, a.msg(gatewayName(peerId) || peerId), {
      source: 'gateway', severity: a.severity,
      details: { peer_id: peerId, home: homeKey(peerId), kind, level: ev.level || null, cause: ev.cause || null, push: pushFor(kind, { peerId, ev: { ...ev, ...extra } }) },
    });
  } catch (e) { logger.warn({ err: e.message, kind }, 'uplink: notice not written'); }
}

/** A second gateway of the home network switched: the shown notice gets the new figures (no new ring). */
function refreshOpen(peerId, ev) {
  try {
    const p = pushFor('failover', { peerId, ev });
    require('./notify/hub').updateOpen(['uplink_state'], `uplink:${homeKey(peerId)}`, p, { route: 'gateways', portal: `/gateways#gw/${peerId}/lte` });
  } catch (e) { logger.debug({ err: e.message }, 'uplink: notice not updated'); }
}

// ─── Reports of the gateway ────────────────────────────────────────────

function normTime(v, now) {
  if (!Number.isSafeInteger(v) || v <= 0) return null;
  return v > now + 5 * MIN_MS ? now : v;
}

function parseEvent(e, now) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return null;
  if (typeof e.id !== 'string' || !UID_RE.test(e.id) || !(KINDS.has(e.kind) || HOUSE_KINDS.has(e.kind))) return null;
  const at = normTime(e.at, now);
  if (!at) return null;
  const out = { id: e.id, kind: e.kind, at };
  if (HOUSE_KINDS.has(e.kind)) return require('./homeFailover').parseEvent(e, out);
  const t = (v) => normTime(v, now);
  const n = (v, max) => (Number.isSafeInteger(v) && v >= 0 && v <= max ? v : null);
  switch (e.kind) {
    case 'failover':
      out.cause = CAUSES.includes(e.cause) ? e.cause : 'unknown';
      out.lostAt = t(e.lostAt) || at;
      return out;
    case 'restored':
      out.since = t(e.since);
      out.lostAt = t(e.lostAt);
      out.stableSince = t(e.stableSince);
      out.durationMs = n(e.durationMs, 400 * DAY_MS);
      out.bytes = n(e.bytes, 1e15) || 0;
      out.unstable = e.unstable === true;
      return out;
    case 'both_down':
      out.lostAt = t(e.lostAt) || at;
      return out;
    case 'backup_down':
      out.reason = BACKUP_REASONS.includes(e.reason) ? e.reason : 'error';
      return out;
    case 'backup_up':
      return out;
    case 'unstable':
      out.switches = n(e.switches, 1000) || 0;
      return out;
    case 'volume':
      if (e.level !== 'warn' && e.level !== 'exhausted') return null;
      out.level = e.level;
      out.bytes = n(e.bytes, 1e15) || 0;
      out.limitBytes = n(e.limitBytes, 1e15) || 0;
      return out;
    case 'test':
      out.ok = e.ok === true;
      out.reason = BACKUP_REASONS.includes(e.reason) ? e.reason : null;
      out.ms = n(e.ms, 600000);
      out.active = e.active === true;
      return out;
    default: return null;
  }
}

function onFailover(peerId, ev) {
  const before = onBackup(peerId).filter((id) => id !== peerId);
  addRow(peerId, { uid: ev.id, kind: 'failover', at: ev.at, data: { cause: ev.cause, lostAt: ev.lostAt } });
  if (before.length) refreshOpen(peerId, ev);
  else emit('failover', peerId, ev);
  // Hausalarm: the landline gone with the home router (not the provider alone) and a WLAN alarm within ± 2 min → "hoch"
  if (ev.cause === 'router') {
    try { require('./wlanGuard').onLineLoss(peerId, ev.lostAt, ev.cause); } catch (e) { logger.debug({ err: e.message }, 'uplink: home alarm not checked'); }
  }
}

function onRestored(peerId, ev) {
  const others = onBackup(peerId).filter((id) => id !== peerId);
  addRow(peerId, { uid: ev.id, kind: 'restored', at: ev.at, data: { since: ev.since, lostAt: ev.lostAt, stableSince: ev.stableSince, durationMs: ev.durationMs, bytes: ev.bytes, unstable: ev.unstable } });
  if (others.length) return;
  // the whole home network is back: duration from the first switch of this incident, volume of every
  // gateway of it — the incident began when the first gateway of the home network switched
  const ids = homeIds(peerId);
  const rows = db().prepare(`SELECT peer_id, kind, at, data FROM uplink_events WHERE peer_id IN (${ids.map(() => '?').join(',')})
    AND kind IN ('failover', 'restored') AND at >= ? ORDER BY at, id`).all(...ids, ev.at - 7 * DAY_MS);
  const on = new Set();
  let start = ev.since || ev.at;
  let bytes = 0;
  for (const r of rows) {
    if (r.kind === 'failover') {
      if (!on.size) { start = r.at; bytes = 0; }
      on.add(r.peer_id);
    } else {
      on.delete(r.peer_id);
      bytes += Number((json(r.data, {}) || {}).bytes) || 0;
    }
  }
  emit('restored', peerId, ev, { startedAt: start, bytesTotal: bytes });
}

/**
 * POST /api/v1/gateway/uplink — { events: [{ id, kind, at, … }] } (≤ 50). Idempotent: a retried report
 * creates no second row and no second notice. → { accepted, ignored }
 */
function ingest(peerId, body, now = Date.now()) {
  const events = body && Array.isArray(body.events) ? body.events : null;
  if (!events) throw new UplinkError('invalid', 'events must be an array');
  if (events.length > MAX_REPORT) throw new UplinkError('invalid', `at most ${MAX_REPORT} events`);
  const parsed = [];
  let ignored = 0;
  for (const e of events) {
    const p = parseEvent(e, now);
    if (p) parsed.push(p); else ignored++;
  }
  parsed.sort((a, b) => a.at - b.at);
  const id = Number(peerId);
  let accepted = 0;
  for (const ev of parsed) {
    if (db().prepare('SELECT 1 FROM uplink_events WHERE peer_id = ? AND uid = ?').get(id, ev.id)) { ignored++; continue; }
    try {
      switch (ev.kind) {
        case 'failover': onFailover(id, ev); break;
        case 'restored': onRestored(id, ev); break;
        case 'backup_down':
          addRow(id, { uid: ev.id, kind: ev.kind, at: ev.at, data: { reason: ev.reason } });
          emit('backup_down', id, ev);
          break;
        case 'backup_up':
          addRow(id, { uid: ev.id, kind: ev.kind, at: ev.at, data: {} });
          emit('backup_up', id, ev);
          break;
        case 'unstable':
          addRow(id, { uid: ev.id, kind: ev.kind, at: ev.at, data: { switches: ev.switches } });
          emit('unstable', id, ev);
          break;
        case 'volume':
          addRow(id, { uid: ev.id, kind: ev.kind, at: ev.at, data: { level: ev.level, bytes: ev.bytes, limitBytes: ev.limitBytes } });
          emit('volume', id, ev);
          break;
        case 'both_down':
          addRow(id, { uid: ev.id, kind: ev.kind, at: ev.at, data: { lostAt: ev.lostAt } });
          break;
        case 'test':
          addRow(id, { uid: ev.id, kind: ev.kind, at: ev.at, data: { ok: ev.ok, reason: ev.reason, ms: ev.ms, active: ev.active } });
          break;
        case 'house_role': case 'house_path': case 'house_volume': {
          // „Haus-Failover“: the row for the log, then the notices (services/homeFailover.js)
          const { id: _u, kind: _k, at: _a, ...data } = ev;
          addRow(id, { uid: ev.id, kind: ev.kind, at: ev.at, data });
          require('./homeFailover').onEvent(id, ev);
          break;
        }
        default: break;
      }
      accepted++;
    } catch (e) {
      logger.error({ err: e.message, peerId: id, kind: ev.kind }, 'uplink: event not processed');
      ignored++;
    }
  }
  if (accepted) {
    prune(id, now);
    try { require('./eventBus').publish('uplink', { peer_id: id }); } catch { /* best-effort */ }
    try { require('./gatewayLiveState').publishChanges([id]); } catch { /* best-effort */ }
  }
  return { accepted, ignored };
}

/** The landline loss (cause "router") of the home network within ± 2 min of `at` → { lostAt, cause, peerId } | null. */
function lineLossNear(peerId, at) {
  const ids = homeIds(peerId);
  const rows = db().prepare(`SELECT peer_id, at, data FROM uplink_events WHERE kind = 'failover' AND peer_id IN (${ids.map(() => '?').join(',')}) AND at >= ? ORDER BY at`)
    .all(...ids, at - CORRELATE_MS - 10 * MIN_MS);
  for (const r of rows) {
    const d = json(r.data, {}) || {};
    const lostAt = Number(d.lostAt) || r.at;
    if (d.cause === 'router' && Math.abs(lostAt - at) <= CORRELATE_MS) return { lostAt, cause: d.cause, peerId: r.peer_id };
  }
  return null;
}

// ─── Retention ─────────────────────────────────────────────────────────

function prune(peerId = null, now = Date.now()) {
  const cutoff = now - RETENTION_DAYS * DAY_MS;
  let removed = db().prepare(`DELETE FROM uplink_events WHERE at < ?${peerId ? ' AND peer_id = ?' : ''}`).run(...(peerId ? [cutoff, peerId] : [cutoff])).changes;
  const ids = peerId ? [peerId] : db().prepare('SELECT DISTINCT peer_id FROM uplink_events').all().map((r) => r.peer_id);
  for (const id of ids) {
    removed += db().prepare(`DELETE FROM uplink_events WHERE peer_id = ? AND id NOT IN (
      SELECT id FROM uplink_events WHERE peer_id = ? ORDER BY at DESC, id DESC LIMIT ?)`).run(id, id, MAX_EVENTS).changes;
  }
  return removed;
}

// ─── The tab "Notleitung" and the badge ────────────────────────────────

function versionAtLeast(v, min) {
  const a = String(v || '').split('.').map((x) => parseInt(x, 10) || 0);
  const b = min.split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((a[i] || 0) !== b[i]) return (a[i] || 0) > b[i]; }
  return true;
}

/** Status of the gateway from its telemetry — without any address. */
function statusOf(tel) {
  const u = tel && tel.uplink && typeof tel.uplink === 'object' ? tel.uplink : null;
  if (!u) return null;
  const n = (v) => (Number.isFinite(v) ? v : null);
  const b = u.backup && typeof u.backup === 'object' ? u.backup : {};
  return {
    enabled: u.enabled === true,
    state: ['off', 'unsupported', 'error', 'standby', 'failover'].includes(u.state) ? u.state : 'off',
    active: u.active === 'backup' ? 'backup' : 'lan',
    since: n(u.since), lostAt: n(u.lostAt), cause: CAUSES.includes(u.cause) ? u.cause : null, unstable: u.unstable === true,
    backup: {
      state: ['ok', 'down', 'failing', 'unknown'].includes(b.state) ? b.state : 'unknown',
      reason: BACKUP_REASONS.includes(b.reason) ? b.reason : null,
      lastTestAt: n(b.lastTestAt), lastTestOk: typeof b.lastTestOk === 'boolean' ? b.lastTestOk : null, lastTestMs: n(b.lastTestMs), nextTestAt: n(b.nextTestAt),
    },
    bytes: { today: n(u.bytes && u.bytes.gwToday) || 0, month: n(u.bytes && u.bytes.gwMonth) || 0 },
    limitBytes: n(u.limitBytes) || 0,
    exhausted: u.exhausted === true,
    counter: u.counter === 'iptables' || u.counter === 'wireguard' ? u.counter : null,
    pending: n(u.pending) || 0,
    problem: typeof u.problem === 'string' ? (/^[a-z_]{1,32}$/.test(u.problem) ? u.problem : 'error') : null,
  };
}

function platformOf(tel) {
  const pc = tel && tel.platformCheck && tel.platformCheck.failoverUplink;
  if (!pc || typeof pc !== 'object') return null;
  return { ok: pc.ok === true, reason: typeof pc.reason === 'string' && /^[a-z_]{1,32}$/.test(pc.reason) ? pc.reason : null, counter: pc.counter === 'iptables' || pc.counter === 'wireguard' ? pc.counter : null };
}

/**
 * The badge of the gateway list and the head of the detail page: null while the backup line is off.
 * state: 'backup' (über LTE, amber) | 'ready' (Notleitung bereit, green) | 'down' (Notleitung gestört, red)
 *        | 'unknown' (not tested yet, grey) | 'unsupported' (switched on, but this gateway cannot)
 */
function badge(peerId, tel) {
  const s = settingsOf(peerId);
  if (!s.enabled) return null;
  const st = statusOf(tel || telemetryOf(peerId));
  const line = lineOf(peerId);
  const home = homeKey(peerId);
  if (line.active === 'backup' || (st && st.active === 'backup')) {
    return { state: 'backup', home, lostAt: line.lostAt || (st && st.lostAt) || null, since: line.since || (st && st.since) || null, unstable: !!(st && st.unstable), exhausted: !!(st && st.exhausted) };
  }
  if (!st || st.state === 'off') return { state: 'unknown', home };
  if (st.state === 'unsupported' || st.state === 'error') return { state: 'unsupported', home };
  if (st.backup.state === 'down') return { state: 'down', home };
  return { state: st.backup.state === 'ok' ? 'ready' : 'unknown', home };
}

function rowOut(r) {
  const d = json(r.data, {}) || {};
  return { id: r.id, kind: r.kind, at: iso(r.at), data: d };
}

function events(peerId, { before = null, limit = 50 } = {}) {
  const lim = Math.min(100, Math.max(1, Number(limit) || 50));
  const rows = db().prepare(`SELECT * FROM uplink_events WHERE peer_id = ?${before ? ' AND id < ?' : ''} ORDER BY at DESC, id DESC LIMIT ?`)
    .all(...(before ? [Number(peerId), before, lim + 1] : [Number(peerId), lim + 1]));
  return { events: rows.slice(0, lim).map(rowOut), more: rows.length > lim };
}

function view(peerId) {
  const id = Number(peerId);
  const tel = telemetryOf(id);
  const s = settingsOf(id);
  const st = statusOf(tel);
  const capable = caps(tel).includes(CAPABILITY);
  const version = typeof tel.gateway_version === 'string' ? tel.gateway_version : null;
  const homeRows = homeIds(id).map((gid) => ({ id: gid, name: gatewayName(gid), enabled: settingsOf(gid).enabled, active: lineOf(gid).active }));
  return {
    capability: CAPABILITY,
    capable,
    supported: capable || versionAtLeast(version, MIN_GATEWAY),
    minGateway: MIN_GATEWAY,
    gateway: { version },
    platform: platformOf(tel),
    // the only place with addresses: the settings fields of the admin page
    settings: { enabled: s.enabled, router: s.router, prefix: s.prefix, address: s.address, addressAuto: s.addressAuto, testIntervalMin: s.testIntervalMin, limitMb: s.limitMb },
    status: st,
    line: lineOf(id),
    badge: badge(id, tel),
    home: { gateways: homeRows, onBackup: homeRows.filter((g) => g.active === 'backup').length },
    limits: { retentionDays: RETENTION_DAYS, testIntervalMin: { min: 5, max: 1440 }, limitMb: { min: 0, max: 1_000_000 }, prefix: { min: 16, max: 30 } },
  };
}

module.exports = {
  normalizeSettings, patchField, finalize, configPayload, ingest, parseEvent, prune, view, events, badge, statusOf,
  lineOf, volumeOf, onBackup, lineLossNear, homeKey, pushFor, settingsOf, autoAddress,
  UplinkError, DEFAULTS, MIN_GATEWAY, CAPABILITY, CORRELATE_MS, RETENTION_DAYS, MAX_EVENTS,
};
