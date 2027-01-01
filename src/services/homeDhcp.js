'use strict';

// Adressvergabe (DHCP) durch GateControl — step 3 "DHCP einfach" of the design „Notleitung, DHCP und
// Haus-Failover“. Contract: docs/feature-home-dhcp.md; gateway side gatecontrol-gateway src/dhcp/
// (docs/dhcp.md).
//
// ONE gateway per home network may hand out the addresses (ISC Kea DHCPv4, no high availability yet).
// Off by default; switched on only through the assistant of the tab „Notleitung & DHCP“.
//
//   settings   gateway_features.settings.dhcp { stage: off|prepare|on, rangeStart, rangeEnd, excludes,
//              leaseKnownH, leaseNewH, dns: auto|router|custom, dnsServers, reservations, reservationsChecked,
//              net: { subnet, router, self } (taken from the gateway when preparing), gen, stageAt }
//   config     features.dhcp of the config pull — only for the gateway with the role, only while prepared / on
//   ingest     POST /api/v1/gateway/dhcp: events (log dhcp_events, notifications) and the lease list (dhcp_leases)
//   view       the card „DHCP“ (status, readiness, settings, leases, the home network's role)
//   tick       every minute: the DHCP gateway unreachable for > 5 min → "DHCP-Gateway nicht erreichbar"
//
// Addresses (range, router, reservations, leases) appear in the admin view only — never in notifications.
//
// Step 4 „Ausfallschutz“ (DHCP-HA, optional, off by default): the gateway that hands out the addresses (primary)
// gets a standby and optionally a backup — settings.dhcp.ha of the primary { standby: { id, self }, backup, port,
// at, swappedAt }. Every member gets features.dhcp with `ha` (role, partners, their PUBLIC certificates from
// dhcp_ha_certs). The standby only gets a finished `ha` once the primary runs with the HA hook. Only gateways
// with the capability `dhcp-ha`, a passed self-test `dhcpHa`, a fixed address and the service `dhcp` can be
// partners. The backup never jumps in on its own: activateBackup() swaps the roles when primary and standby are
// both gone for 2 minutes (button in the portal).

const { getDb } = require('../db/connection');
const logger = require('../utils/logger');

const CAPABILITY = 'dhcp';
// the gateway release with src/dhcp (the capability decides; the version is only the hint "update needed")
const MIN_GATEWAY = '1.56.0';
const STAGES = ['off', 'prepare', 'on'];
const DNS_MODES = ['auto', 'router', 'custom'];
const MAX_EXCLUDES = 16;
const MAX_RESERVATIONS = 512;
const MAX_LEASES = 1024;
const MAX_REPORT = 50;
const RETENTION_DAYS = 90;
const MAX_EVENTS = 1000;
const UNREACHABLE_MS = 5 * 60 * 1000;
const LEASE_H = { min: 1, max: 720 };
const UID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const MAC_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;
const KINDS = new Set(['started', 'stopped', 'reconfigured', 'failed', 'invalid', 'foreign', 'foreign_clear', 'no_static', 'refused', 'ha_state', 'ha_trouble', 'ha_ok', 'ha_split', 'ha_split_clear']);
const STATES = ['idle', 'invalid', 'no_lan', 'guard_unavailable', 'prepared', 'waiting_foreign', 'blocked_foreign', 'starting', 'running', 'failed', 'stopping'];
const SERVICE = ['ready', 'stale', 'missing', 'no_volume'];
const ADDRESS_MODES = ['static', 'dhcp', 'dhcp_client', 'unknown'];
// step 4: failover
const HA_CAPABILITY = 'dhcp-ha';
const MIN_GATEWAY_HA = '1.57.0';
const HA_PORT = 8647;
const HA_KINDS = new Set(['ha_state', 'ha_trouble', 'ha_ok', 'ha_split', 'ha_split_clear']);
const HA_PAIRED = ['hot-standby', 'ready', 'syncing'];
const BACKUP_AFTER_MS = 2 * 60 * 1000;
const CHANNEL_TROUBLE_MS = 2 * 60 * 1000;
const MAX_CERT = 4096;

const DEFAULTS = Object.freeze({
  stage: 'off', rangeStart: '', rangeEnd: '', excludes: [], leaseKnownH: 72, leaseNewH: 12, dns: 'auto', dnsServers: [],
  reservations: [], reservationsChecked: false, net: null, gen: 0, stageAt: 0, ha: null, hold: null, leaving: false,
});

/** What the API answers with, by the word of the error (also of PUT …/features). Anything else is a fault: 500. */
const HTTP_STATUS = {
  not_found: 404, invalid: 400, duplicate_mac: 400, duplicate_ip: 400, range_required: 400, range_outside: 400, range_order: 400,
  self_in_range: 400, router_in_range: 400, exclude_outside: 400, reservation_outside: 400, reservation_taken: 400, dns_required: 400,
  range_empty: 400, gateway_in_range: 409, house_in_range: 409, reservation_gateway: 409, reservation_house: 409, ha_first_offline: 409, no_net: 409, not_capable: 409, role_taken: 409, no_static: 409, platform_no_dhcp: 409, no_service: 409, prepare_first: 409,
  // step 4: failover
  ha_backup_needs_standby: 400, ha_same: 400, ha_needs_on: 409, ha_not_capable: 409, ha_platform: 409, ha_not_in_home: 409, ha_other_net: 409,
  ha_self_in_range: 409, ha_self_reserved: 409, ha_off: 409, ha_no_backup: 409, ha_partners_online: 409, ha_too_soon: 409, ha_backup_offline: 409, ha_first_online: 409, ha_partner_offline: 409, ha_partner_waits: 409, ha_still_there: 409,
};

class DhcpError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

function db() { return getDb(); }
function json(s, d = null) { try { return s ? JSON.parse(s) : d; } catch { return d; } }
function iso(ms) { return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null; }
function caps(tel) { return tel && Array.isArray(tel.capabilities) ? tel.capabilities.filter((x) => typeof x === 'string') : []; }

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
function usableHost(ip) {
  const o = parseV4(ip);
  if (!o) return false;
  if (o[0] === 0 || o[0] === 127 || o[0] >= 224) return false;
  return !(o[0] === 169 && o[1] === 254);
}
/** '198.51.100.0/24' → { network, prefix } (/16 … /29) | null */
function parseSubnet(s) {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(typeof s === 'string' ? s.trim() : '');
  if (!m || !parseV4(m[1])) return null;
  const prefix = Number(m[2]);
  if (prefix < 16 || prefix > 29) return null;
  return { network: intV4((v4Int(m[1]) & maskOf(prefix)) >>> 0), prefix };
}
/** host address inside `net`, not its network or broadcast address */
function hostIn(ip, net) {
  if (!net || !usableHost(ip)) return false;
  const n = v4Int(ip);
  const mask = maskOf(net.prefix);
  if (((n & mask) >>> 0) !== v4Int(net.network)) return false;
  const host = (n & ~mask) >>> 0;
  return host !== 0 && host !== ((~mask) >>> 0);
}
function normMac(v) {
  const s = typeof v === 'string' ? v.trim().toLowerCase().replace(/-/g, ':') : '';
  if (!MAC_RE.test(s) || s === '00:00:00:00:00:00' || s === 'ff:ff:ff:ff:ff:ff') return null;
  return parseInt(s.slice(0, 2), 16) & 1 ? null : s;
}
/** Printable text without control characters, trimmed and cut — or null. */
function text(v, max) {
  if (typeof v !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, '').trim().slice(0, max);
  return s || null;
}

/** Range minus holes → [[start, end], …] as numbers (the same rule as the gateway's config.js). */
function splitPools(start, end, holes) {
  const cuts = holes.map((x) => (Array.isArray(x) ? x : [x, x])).filter(([s, e]) => e >= start && s <= end).sort((a, b) => a[0] - b[0]);
  const pools = [];
  let cur = start;
  for (const [s, e] of cuts) {
    if (s > cur) pools.push([cur, s - 1]);
    if (e + 1 > cur) cur = e + 1;
    if (cur > end) break;
  }
  if (cur <= end) pools.push([cur, end]);
  return pools.slice(0, 32);
}

// ─── The gateway's view of its network (telemetry) ─────────────────────

function telemetryOf(peerId) {
  try {
    const r = db().prepare('SELECT last_health FROM gateway_meta WHERE peer_id = ?').get(Number(peerId));
    const h = json(r && r.last_health, {}) || {};
    return h.telemetry && typeof h.telemetry === 'object' ? h.telemetry : {};
  } catch { return {}; }
}

/** { subnet, router, self } of the gateway's home network, from its heartbeat — or null. */
function netOf(tel) {
  const t = tel || {};
  const subs = Array.isArray(t.lan_subnets) ? t.lan_subnets : [];
  const prim = subs.find((s) => s && s.primary) || subs[0];
  const net = prim ? parseSubnet(prim.cidr) : null;
  const self = typeof t.lan_ip === 'string' ? t.lan_ip.trim() : '';
  const router = typeof t.default_gateway_ip === 'string' ? t.default_gateway_ip.trim() : '';
  if (!net || !hostIn(self, net) || !hostIn(router, net) || self === router) return null;
  return { subnet: `${net.network}/${net.prefix}`, router, self };
}

// ─── Settings ──────────────────────────────────────────────────────────

function int(v, min, max, d) { return Number.isInteger(v) && v >= min && v <= max ? v : d; }

function normRange(x) {
  if (!x || typeof x !== 'object') return null;
  const s = usableHost(x.start) ? x.start.trim() : '';
  const e = usableHost(x.end) ? x.end.trim() : s;
  if (!s || v4Int(s) > v4Int(e)) return null;
  return { start: s, end: e };
}

function normReservation(x) {
  if (!x || typeof x !== 'object') return null;
  const mac = normMac(x.mac);
  const ip = usableHost(x.ip) ? x.ip.trim() : '';
  if (!mac || !ip) return null;
  return { mac, ip, name: text(x.name, 60), guest: x.guest === true };
}

function normNet(n) {
  if (!n || typeof n !== 'object') return null;
  const net = parseSubnet(n.subnet);
  if (!net || !hostIn(n.router, net) || !hostIn(n.self, net)) return null;
  return { subnet: `${net.network}/${net.prefix}`, router: n.router.trim(), self: n.self.trim() };
}

/** settings.dhcp.ha of the primary → { standby: { id, self }, backup, port, at, swappedAt } | null */
function normHa(h) {
  if (!h || typeof h !== 'object') return null;
  const m = (x) => (x && typeof x === 'object' && Number.isSafeInteger(x.id) && x.id > 0 && usableHost(x.self) ? { id: x.id, self: x.self.trim() } : null);
  const standby = m(h.standby);
  if (!standby) return null;
  let backup = m(h.backup);
  if (backup && (backup.id === standby.id || backup.self === standby.self)) backup = null;
  const ts = (v) => (Number.isSafeInteger(v) && v > 0 ? v : 0);
  return { standby, backup, port: HA_PORT, at: ts(h.at), swappedAt: ts(h.swappedAt) };
}

function normalizeSettings(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const res = [];
  const macs = new Set();
  const ips = new Set();
  for (const x of Array.isArray(r.reservations) ? r.reservations : []) {
    const n = normReservation(x);
    if (!n || macs.has(n.mac) || ips.has(n.ip) || res.length >= MAX_RESERVATIONS) continue;
    macs.add(n.mac); ips.add(n.ip); res.push(n);
  }
  const net = normNet(r.net);
  return {
    stage: STAGES.includes(r.stage) && (r.stage === 'off' || net) ? r.stage : 'off',
    rangeStart: usableHost(r.rangeStart) ? r.rangeStart.trim() : '',
    rangeEnd: usableHost(r.rangeEnd) ? r.rangeEnd.trim() : '',
    excludes: (Array.isArray(r.excludes) ? r.excludes : []).map(normRange).filter(Boolean).slice(0, MAX_EXCLUDES),
    leaseKnownH: int(r.leaseKnownH, LEASE_H.min, LEASE_H.max, DEFAULTS.leaseKnownH),
    leaseNewH: int(r.leaseNewH, LEASE_H.min, LEASE_H.max, DEFAULTS.leaseNewH),
    dns: DNS_MODES.includes(r.dns) ? r.dns : 'auto',
    dnsServers: (Array.isArray(r.dnsServers) ? r.dnsServers : []).filter(usableHost).map((x) => x.trim()).slice(0, 2),
    reservations: res,
    reservationsChecked: r.reservationsChecked === true,
    net,
    gen: Number.isSafeInteger(r.gen) && r.gen > 0 ? r.gen : 0,
    stageAt: Number.isSafeInteger(r.stageAt) && r.stageAt > 0 ? r.stageAt : 0,
    ha: normHa(r.ha),
    // the first gateway before this one, until it has said that it stopped (takeOver())
    hold: r.hold && Number.isSafeInteger(r.hold.id) && r.hold.id > 0 && usableHost(r.hold.self) ? { id: r.hold.id, self: r.hold.self.trim() } : null,
    // switched off while it handed out addresses, and not known yet whether it stopped
    leaving: r.leaving === true && r.stage === 'off',
  };
}

/** One field of PUT …/dhcp (or PUT …/features { dhcp }) → the stored value; throws DhcpError('invalid'). */
function patchField(field, val) {
  switch (field) {
    case 'stage':
      if (!STAGES.includes(val)) throw new DhcpError('invalid', 'dhcp.stage: off, prepare or on');
      return val;
    case 'rangeStart': case 'rangeEnd': {
      const s = typeof val === 'string' ? val.trim() : null;
      if (s === null || (s !== '' && !usableHost(s))) throw new DhcpError('invalid', `dhcp.${field}: an IPv4 address`);
      return s;
    }
    case 'excludes': {
      if (!Array.isArray(val) || val.length > MAX_EXCLUDES) throw new DhcpError('invalid', `dhcp.excludes: up to ${MAX_EXCLUDES} ranges { start, end }`);
      const out = val.map(normRange);
      if (out.some((x) => !x)) throw new DhcpError('invalid', 'dhcp.excludes: { start, end } with start ≤ end');
      return out;
    }
    case 'leaseKnownH': case 'leaseNewH':
      if (!Number.isInteger(val) || val < LEASE_H.min || val > LEASE_H.max) throw new DhcpError('invalid', `dhcp.${field}: ${LEASE_H.min} … ${LEASE_H.max} hours`);
      return val;
    case 'dns':
      if (!DNS_MODES.includes(val)) throw new DhcpError('invalid', 'dhcp.dns: auto, router or custom');
      return val;
    case 'dnsServers':
      if (!Array.isArray(val) || val.length > 2 || !val.every((x) => typeof x === 'string' && usableHost(x))) throw new DhcpError('invalid', 'dhcp.dnsServers: up to 2 IPv4 addresses');
      return [...new Set(val.map((x) => x.trim()))];
    case 'reservations': {
      if (!Array.isArray(val) || val.length > MAX_RESERVATIONS) throw new DhcpError('invalid', `dhcp.reservations: up to ${MAX_RESERVATIONS}`);
      const out = val.map(normReservation);
      if (out.some((x) => !x)) throw new DhcpError('invalid', 'dhcp.reservations: { mac, ip, name? } each');
      const macs = new Set(out.map((x) => x.mac));
      const ips = new Set(out.map((x) => x.ip));
      if (macs.size !== out.length) throw new DhcpError('duplicate_mac', 'dhcp.reservations: a device (MAC) twice');
      if (ips.size !== out.length) throw new DhcpError('duplicate_ip', 'dhcp.reservations: an address twice');
      return out;
    }
    case 'reservationsChecked':
      if (typeof val !== 'boolean') throw new DhcpError('invalid', 'dhcp.reservationsChecked: true or false');
      return val;
    case 'ha': {
      // { standby: <gateway id> | null, backup: <gateway id> | null } — checked against the gateways in finalize
      if (val === null) return { standby: null, backup: null, request: true };
      const id = (v) => (v === null || v === undefined ? null : (Number.isSafeInteger(v) && v > 0 ? v : NaN));
      if (!val || typeof val !== 'object' || Number.isNaN(id(val.standby)) || Number.isNaN(id(val.backup))) throw new DhcpError('invalid', 'dhcp.ha: { standby: id | null, backup: id | null }');
      return { standby: id(val.standby), backup: id(val.backup), request: true };
    }
    default:
      throw new DhcpError('invalid', `dhcp.${field}: unknown`);
  }
}

/**
 * The settings against the network: [{ code, … }] problems (empty = fine). `net` = { subnet, router, self }.
 */
function problemsOf(s, net) {
  const out = [];
  const n = net ? parseSubnet(net.subnet) : null;
  if (!n) return [{ code: 'no_net' }];
  if (!s.rangeStart || !s.rangeEnd) return [{ code: 'range_required' }];
  if (!hostIn(s.rangeStart, n) || !hostIn(s.rangeEnd, n)) out.push({ code: 'range_outside' });
  else if (v4Int(s.rangeStart) > v4Int(s.rangeEnd)) out.push({ code: 'range_order' });
  else {
    // left out is not handed out: a partner whose place was left out may be the one that hands out now
    const inRange = (ip) => v4Int(ip) >= v4Int(s.rangeStart) && v4Int(ip) <= v4Int(s.rangeEnd) && !s.excludes.some((x) => v4Int(ip) >= v4Int(x.start) && v4Int(ip) <= v4Int(x.end));
    if (inRange(net.self)) out.push({ code: 'self_in_range' });
    if (inRange(net.router)) out.push({ code: 'router_in_range' });
  }
  for (const x of s.excludes) if (!hostIn(x.start, n) || !hostIn(x.end, n)) { out.push({ code: 'exclude_outside' }); break; }
  for (const r of s.reservations) {
    if (!hostIn(r.ip, n)) { out.push({ code: 'reservation_outside', mac: r.mac }); continue; }
    if (r.ip === net.self || r.ip === net.router) out.push({ code: 'reservation_taken', mac: r.mac });
  }
  if (s.dns === 'custom' && !s.dnsServers.length) out.push({ code: 'dns_required' });
  if (!out.length) {
    const p = pools(s, net);
    if (!p.size) out.push({ code: 'range_empty' });
  }
  return out;
}

/** The pools as the gateway will build them: { list: [[start, end]], size } */
function pools(s, net) {
  const n = net ? parseSubnet(net.subnet) : null;
  if (!n || !hostIn(s.rangeStart, n) || !hostIn(s.rangeEnd, n) || v4Int(s.rangeStart) > v4Int(s.rangeEnd)) return { list: [], size: 0 };
  const holes = [v4Int(net.self), v4Int(net.router), ...s.excludes.filter((x) => hostIn(x.start, n)).map((x) => [v4Int(x.start), v4Int(x.end)])];
  for (const d of s.dns === 'custom' ? s.dnsServers : []) if (hostIn(d, n)) holes.push(v4Int(d));
  const list = splitPools(v4Int(s.rangeStart), v4Int(s.rangeEnd), holes);
  return { list: list.map(([a, b]) => [intV4(a), intV4(b)]), size: list.reduce((a, [x, y]) => a + (y - x + 1), 0) };
}

// ─── Home network, role, readiness ─────────────────────────────────────

function homeIds(peerId) {
  try { return require('./homeNetwork').homeOf(peerId); } catch { return [Number(peerId)]; }
}
function homeKey(peerId) { return homeIds(peerId).slice().sort((a, b) => a - b)[0]; }
function settingsOf(peerId) {
  try { return require('./gatewayFeatures').get(peerId).dhcp; } catch { return normalizeSettings(null); }
}
function gatewayName(peerId) {
  try { const r = db().prepare('SELECT name FROM peers WHERE id = ?').get(Number(peerId)); return r ? r.name : null; } catch { return null; }
}
/** The other gateway of the home network that already has the role (step 3: exactly one) → { id, name } | null */
function roleHolder(peerId) {
  for (const id of homeIds(peerId)) {
    if (id === Number(peerId)) continue;
    if (settingsOf(id).stage !== 'off') return { id, name: gatewayName(id) };
  }
  return null;
}

/**
 * Has it reported since then that Kea is stopped? mode and the role in the lease sync are only what the gateway was told. What Kea does
 * says its service alone, and only while it reports (`ready`) and has the settings of now. No word counts as no.
 */
function stoppedSince(peerId, since) {
  const st = statusOf(telemetryOf(peerId));
  if (!st || st.service !== 'ready' || !st.kea || st.kea.running || alive(peerId).lastSeen <= since) return false;
  if (st.mode === 'off') return st.state === 'idle' && !st.serviceGen;
  const h = haStatusOf(telemetryOf(peerId));
  return !!h && !!h.role && h.role !== 'primary' && ['prepared', 'guard_unavailable', 'no_lan', 'invalid'].includes(st.state) && st.serviceGen === st.gen;
}

/**
 * The other gateways of the home that hand out addresses as well, when this one does → [{ id, name, online, enabled, trouble }].
 * They began before they were in one home. trouble: it says that it cannot do it right now. Partners of the failover are not meant: their own stage is off. Nothing is switched off by itself.
 */
function twice(peerId) {
  if (settingsOf(peerId).stage !== 'on') return [];
  return homeIds(peerId).filter((id) => Number(id) !== Number(peerId) && settingsOf(id).stage === 'on').map((id) => {
    const st = statusOf(telemetryOf(id));
    return { id: Number(id), name: gatewayName(id), online: alive(id).online, enabled: !!db().prepare('SELECT 1 FROM peers WHERE id = ? AND enabled = 1').get(id), trouble: !!st && ['failed', 'invalid', 'no_lan', 'guard_unavailable'].includes(st.state) };
  });
}

function versionAtLeast(v, min) {
  const a = String(v || '').split('.').map((x) => parseInt(x, 10) || 0);
  const b = min.split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((a[i] || 0) !== b[i]) return (a[i] || 0) > b[i]; }
  return true;
}

/** The gateway's DHCP state from its heartbeat (telemetry.dhcp) — known values only. */
function statusOf(tel) {
  const d = tel && tel.dhcp && typeof tel.dhcp === 'object' ? tel.dhcp : null;
  if (!d) return null;
  const n = (v) => (Number.isFinite(v) ? v : null);
  const f = d.foreign && typeof d.foreign === 'object' ? d.foreign : null;
  const a = d.address && typeof d.address === 'object' ? d.address : null;
  const l = d.leases && typeof d.leases === 'object' ? d.leases : null;
  const code = (v) => (typeof v === 'string' && /^[a-z_]{1,32}$/.test(v) ? v : null);
  return {
    service: SERVICE.includes(d.service) ? d.service : 'missing',
    mode: STAGES.includes(d.mode) ? d.mode : 'off',
    gen: n(d.gen) || 0,
    applied: n(d.applied) || 0,
    serviceGen: n(d.serviceGen),
    problem: code(d.problem),
    state: STATES.includes(d.state) ? d.state : null,
    reason: code(d.reason),
    detail: typeof d.detail === 'string' ? (d.detail.match(/\b[A-Z][A-Z0-9_]{3,60}\b/g) || []).slice(0, 6).join(' ') || null : null,
    since: n(d.since), startedAt: n(d.startedAt), startedOnce: d.startedOnce === true,
    foreign: f ? {
      seen: f.seen === true, alarm: f.alarm === true, count: Number.isInteger(f.count) ? Math.min(f.count, 32) : 0, at: n(f.at), checkedAt: n(f.checkedAt),
      servers: (Array.isArray(f.servers) ? f.servers : []).slice(0, 4).filter((x) => x && typeof x === 'object').map((x) => ({ ip: usableHost(x.ip) ? x.ip : null, router: x.router === true })),
    } : null,
    kea: d.kea && typeof d.kea === 'object' ? { version: typeof d.kea.version === 'string' && /^[0-9][0-9A-Za-z.+-]{0,30}$/.test(d.kea.version) ? d.kea.version : null, running: d.kea.running === true } : null,
    leases: l ? { active: Number.isInteger(l.active) ? l.active : 0, sinceStart: Number.isInteger(l.sinceStart) ? l.sinceStart : 0, at: n(l.at) } : null,
    address: addressOf(a),
  };
}

function addressOf(a) {
  if (!a || typeof a !== 'object') return null;
  return {
    ok: a.ok === true ? true : (a.ok === false ? false : null),
    mode: ADDRESS_MODES.includes(a.mode) ? a.mode : 'unknown',
    evidence: (Array.isArray(a.evidence) ? a.evidence : []).filter((x) => typeof x === 'string' && /^[a-z_]{1,24}$/.test(x)).slice(0, 6),
    at: Number.isFinite(a.at) ? a.at : null,
  };
}

/** Fixed address: the newest of the self-test (platformCheck.address) and the role's own check (dhcp.address). */
function addressState(tel) {
  const pc = tel && tel.platformCheck && tel.platformCheck.address;
  const fromPc = pc && typeof pc === 'object' ? addressOf({ ...pc, at: null }) : null;
  const st = statusOf(tel);
  const fromRole = st && st.address;
  if (fromRole && fromRole.at) return fromRole;
  return fromPc || fromRole || null;
}

/** What still keeps this gateway from taking the role → { ready, items: { capable, platform, address, service, net, role } } */
function readiness(peerId, tel) {
  const t = tel || telemetryOf(peerId);
  const pc = t.platformCheck && t.platformCheck.dhcp;
  const st = statusOf(t);
  const addr = addressState(t);
  const items = {
    capable: caps(t).includes(CAPABILITY),
    platform: pc && typeof pc === 'object' ? (pc.ok === true ? 'ok' : (pc.ok === false ? 'no' : 'untestable')) : 'unknown',
    platformReason: pc && typeof pc.reason === 'string' && /^[a-z_]{1,32}$/.test(pc.reason) ? pc.reason : null,
    address: addr ? (addr.ok === true ? 'static' : (addr.ok === false ? addr.mode : 'unknown')) : 'unknown',
    service: st ? st.service : 'missing',
    net: !!netOf(t),
    role: roleHolder(peerId),
  };
  items.ready = items.capable && items.platform === 'ok' && items.address === 'static' && items.service === 'ready' && items.net && !items.role;
  return items;
}

function needReady(r) {
  if (!r.capable) throw new DhcpError('not_capable', 'this gateway cannot hand out addresses yet — update it');
  if (r.role) throw new DhcpError('role_taken', `gateway "${r.role.name}" already hands out the addresses of this home network`);
  if (r.address !== 'static') throw new DhcpError('no_static', 'this gateway has no fixed address — give it one first');
  if (r.platform !== 'ok') throw new DhcpError('platform_no_dhcp', 'the self-test says a DHCP server cannot run on this gateway');
  if (r.service !== 'ready') throw new DhcpError('no_service', 'the service "dhcp" is not running next to the gateway');
  if (!r.net) throw new DhcpError('no_net', 'the gateway did not report its home network yet');
}

/** Addresses of the home network that belong to something which keeps them: → [{ ip, what: 'gateway' | 'house', fixed }] */
function keptAddresses(peerId) {
  const out = [];
  for (const id of homeIds(peerId)) {
    const t = id === Number(peerId) ? {} : telemetryOf(id);
    // one that gets its address by DHCP may have it from this very range
    if (usableHost(t.lan_ip)) out.push({ ip: t.lan_ip.trim(), what: 'gateway', fixed: (addressState(t) || {}).ok === true });
  }
  let house = null;
  try { house = require('./homeFailover').houseOf(peerId); } catch { house = null; }
  if (house && house.settings.stage !== 'off') for (const ip of [house.settings.vip, house.settings.vipB]) if (ip) out.push({ ip, what: 'house', fixed: true });
  return out;
}
const SEEN_MS = 30 * 24 * 3600 * 1000;
/**
 * Is this the MAC of whoever has the address there now? A gateway may have a reservation of its own. By a lease that runs, else
 * by the device the network watch saw there last, not too long ago.
 */
function isAt(peerId, mac, ip, now = Date.now()) {
  const ids = homeIds(peerId);
  const marks = ids.map(() => '?').join(',');
  const leases = db().prepare(`SELECT data FROM dhcp_leases WHERE peer_id IN (${marks})`).all(...ids).flatMap((r) => json(r.data, []) || []);
  if (leases.some((l) => l && l.ip === ip && normMac(l.mac) === mac && (!l.expires || l.expires > now))) return true;
  const last = db().prepare(`SELECT mac FROM netwatch_devices WHERE ip = ? AND last_seen >= ? AND peer_id IN (${marks}) ORDER BY last_seen DESC, id DESC LIMIT 1`).get(ip, now - SEEN_MS, ...ids);
  return !!last && normMac(last.mac) === mac;
}
const within = (list, ip) => list.some(([a, b]) => v4Int(ip) >= v4Int(a) && v4Int(ip) <= v4Int(b));
/** What must not be handed out a second time, for what this change turns. Throws DhcpError. */
function needFree(peerId, before, out, reservations) {
  const given = out.stage !== 'off' && out.net ? pools(out, out.net).list : [];
  // whatever brings it in: the range, an exception, or a DNS server of its own that kept its place free until now. What was
  // handed out already holds nobody up; beginning to hand out counts as new
  const was = before.net && (before.stage === 'on' || before.stage === out.stage) && before.stage !== 'off' ? pools(before, before.net).list : [];
  const turned = JSON.stringify(given) !== JSON.stringify(was);
  const kept = turned || reservations ? keptAddresses(peerId) : [];
  if (turned) {
    const hit = kept.find((k) => k.fixed && within(given, k.ip) && !within(was, k.ip));
    if (hit) throw new DhcpError(`${hit.what}_in_range`, `dhcp: the address of ${hit.what === 'house' ? 'the house failover' : 'another gateway'} is in the range`);
  }
  if (reservations) {
    const had = new Set(before.reservations.map((r) => `${r.mac} ${r.ip}`));
    for (const r of out.reservations) {
      const hit = had.has(`${r.mac} ${r.ip}`) ? null : kept.find((k) => k.ip === r.ip);
      if (hit && !(hit.what === 'gateway' && isAt(peerId, r.mac, r.ip))) throw new DhcpError(`reservation_${hit.what}`, `dhcp: a reservation uses the address of ${hit.what === 'house' ? 'the house failover' : 'another gateway'}`);
    }
  }
}

/**
 * After a patch: stage changes (prepare needs a ready gateway and valid settings; on only after prepare),
 * the network taken from the gateway when preparing, a new `gen` whenever what the gateway gets changes.
 */
function finalize(peerId, before, after, patch, tel, now = Date.now()) {
  // the raw request (normalize() in gatewayFeatures drops a bare { standby: id }): checked again here
  const haReq = patch && patch.ha !== undefined ? patchField('ha', patch.ha) : null;
  const out = normalizeSettings({ ...after, net: after.net || before.net, ha: haReq ? before.ha : after.ha });
  const wants = patch && patch.stage;
  if (wants === 'prepare' && before.stage === 'off') {
    const r = readiness(peerId, tel);
    needReady(r);
    out.net = netOf(tel);
    out.stage = 'prepare';
    out.stageAt = now;
  } else if (wants === 'prepare' && before.stage === 'on') {
    throw new DhcpError('invalid', 'the gateway already hands out the addresses — "Zurück an den Heimrouter" first');
  } else if (wants === 'on') {
    if (before.stage === 'off') throw new DhcpError('prepare_first', 'prepare the gateway first (assistant step 4)');
    // asked for the last time when it was prepared: two gateways may have come together since
    const r = before.stage === 'on' ? null : roleHolder(peerId);
    if (r) throw new DhcpError('role_taken', `gateway "${r.name}" already has the address assignment of this home network`);
    out.stage = 'on';
    if (before.stage !== 'on') out.stageAt = now;
  } else if (wants === 'off') {
    out.stage = 'off';
    if (before.stage !== 'off') out.stageAt = now;
  }
  // a gateway whose network changed takes the new one while it is not handing out addresses
  if (out.stage === 'prepare' && wants !== 'prepare' && !out.net) out.net = netOf(tel);
  if (out.stage !== 'off' || (patch && (patch.rangeStart !== undefined || patch.rangeEnd !== undefined))) {
    const net = out.stage !== 'off' ? out.net : (netOf(tel) || out.net);
    const probs = out.stage === 'off' && !net ? [] : problemsOf(out, net).filter((p) => p.code !== 'range_required' || out.stage !== 'off');
    if (probs.length) throw new DhcpError(probs[0].code, `dhcp: ${probs[0].code}`);
  }
  needFree(peerId, before, out, !!patch && patch.reservations !== undefined);
  // while the primary is away a partner hands out the addresses, by what this gateway's settings tell it: it would stop at once
  if (haReq && before.ha && !alive(peerId, now).online && (haReq.standby !== before.ha.standby.id || haReq.backup !== (before.ha.backup ? before.ha.backup.id : null))) {
    throw new DhcpError('ha_first_offline', 'the gateway that hands out the addresses is not reachable: its partner would stop at once');
  }
  // step 4: partners of the failover (only while the primary hands out the addresses)
  if (haReq) out.ha = buildHa(peerId, out, before.ha, haReq, tel, now);
  if (out.stage === 'off') { out.ha = null; out.hold = null; }
  out.leaving = out.stage === 'off' && (before.stage === 'on' || before.leaving === true);
  if (out.ha) {
    // the partners' addresses are not handed out and not reserved for a device
    for (const m of [out.ha.standby, out.ha.backup].filter(Boolean)) {
      if (out.reservations.some((r) => r.ip === m.self)) throw new DhcpError('ha_self_reserved', `dhcp: a reservation uses the address of gateway "${gatewayName(m.id) || m.id}"`);
    }
  }
  const relevant = (s) => JSON.stringify([s.stage, s.rangeStart, s.rangeEnd, s.excludes, s.leaseKnownH, s.leaseNewH, s.dns, s.dnsServers, s.reservations, s.net, s.ha && [s.ha.standby, s.ha.backup]]);
  if (out.stage !== 'off' && relevant(out) !== relevant(before)) out.gen = (before.gen || 0) + 1;
  return out;
}

/** DNS filter of a gateway switched on? */
function filterOn(peerId) {
  try { return require('./homeDns').get(peerId).enabled === true; } catch { return false; }
}

/**
 * features.dhcp of the config pull — for the gateway with the role (primary) while prepared / on, and since
 * step 4 for the partners of its failover (standby, backup) with the same settings and their own address.
 */
function configPayload(peerId, s) {
  const id = Number(peerId);
  const d = s && s.dhcp ? s.dhcp : null;
  const held = heldPayload(id);
  if (held !== undefined) return held;
  if (d && d.stage !== 'off' && d.net) return payloadFor(id, id, d, 'primary');
  const g = groupOf(id);
  if (!g || g.primary === id) return null;
  const m = g.members.find((x) => x.id === id);
  return m ? payloadFor(g.primary, id, g.settings, m.role) : null;
}

/**
 * While the first gateway before has not said that it stopped (takeOver()), its partner goes on as its partner: it does it only as
 * long as the other one is silent, and the lease sync keeps both apart. The old one is told to stop, or to wait. undefined: not held
 */
function heldPayload(id) {
  const own = settingsOf(id);
  // its own first: another gateway of the home may hand out addresses as well
  const g = own.stage === 'on' && own.hold ? groupWith(id, own) : own.stage === 'off' ? holderFor(id) : null;
  if (!g) return undefined;
  const h = g.settings.hold;
  if (id === h.id) {
    const m = g.members.find((x) => x.id === id);
    const p = m ? payloadFor(g.primary, id, g.settings, m.role) : null;
    return p && p.ha ? { ...p, ha: { ...p.ha, pending: true } } : p;
  }
  const d = g.settings;
  const backup = d.ha ? [d.ha.standby, d.ha.backup].find((m) => m && m.id !== h.id) || null : null;
  const was = { ...d, net: { ...d.net, self: h.self }, ha: { standby: { id: g.primary, self: d.net.self }, backup, port: HA_PORT } };
  const p = id === g.primary ? payloadFor(h.id, id, was, 'standby') : backup && backup.id === id ? payloadFor(h.id, id, was, 'backup') : null;
  return p && p.ha ? { ...p, ha: { ...p.ha, pending: p.ha.peers.some((x) => !x.cert) } } : p;
}
/** The group that waits for this gateway to stop, or that it stands by in while another one is waited for. */
function holderFor(id) {
  const all = db().prepare('SELECT peer_id FROM gateway_features').all().map((r) => [r.peer_id, settingsOf(r.peer_id)]).filter(([, d]) => d.stage === 'on' && d.hold && d.net).map(([x, d]) => groupWith(x, d));
  return all.find((g) => g.settings.hold.id === id) || all.find((g) => g.members.some((m) => m.id === id)) || null;
}
/** The old first gateway stopped (or is deleted): its partner becomes what it is called here. → was somebody waiting for it? */
function release(oldId) {
  const x = holderFor(Number(oldId));
  if (!x || x.settings.hold.id !== Number(oldId)) return false;
  const g = { id: x.primary, d: x.settings };
  require('./gatewayFeatures').writeDhcp(g.id, { ...g.d, hold: null, gen: (g.d.gen || 0) + 1 }, { why: 'the first gateway before stopped' });
  for (const m of g.d.ha ? [g.d.ha.standby, g.d.ha.backup] : []) if (m) { try { require('./gatewayFeatures').notifyGateway(m.id); } catch { /* next poll */ } }
  return true;
}
function payloadFor(primaryId, peerId, d, role) {
  if (!d || d.stage === 'off' || !d.net) return null;
  const self = role === 'primary' ? d.net.self : (memberOf(d, peerId) || {}).self;
  if (!self) return null;
  const active = d.ha ? [{ id: primaryId, self: d.net.self }, d.ha.standby] : [{ id: primaryId, self: d.net.self }];
  let dns;
  if (d.dns === 'router') dns = { mode: 'router', servers: [] };
  else if (d.dns === 'custom' && d.dnsServers.length) dns = { mode: 'list', servers: d.dnsServers.slice() };
  else if (d.ha) {
    // auto with failover: the DNS filters of both active partners (those running one), never the home router as second
    const servers = active.filter((m) => filterOn(m.id)).map((m) => m.self).slice(0, 2);
    dns = servers.length ? { mode: 'list', servers } : { mode: 'router', servers: [] };
  } else {
    // auto: the DNS filter of this gateway when it runs, else the home router — never both
    dns = { mode: filterOn(peerId) ? 'self' : 'router', servers: [] };
  }
  const out = {
    mode: d.stage, gen: d.gen, subnet: d.net.subnet, router: d.net.router, self,
    range: { start: d.rangeStart, end: d.rangeEnd }, excludes: d.excludes.map((x) => ({ start: x.start, end: x.end })),
    leaseKnownS: d.leaseKnownH * 3600, leaseNewS: d.leaseNewH * 3600, dns,
    reservations: d.reservations.map((r) => ({ mac: r.mac, ip: r.ip, name: r.name || null })),
  };
  if (d.ha) out.ha = haBlock(primaryId, d, role);
  // step 5 „Haus-Failover“: the selected devices get the floating router address (option 3) and the DNS filters of the
  // gateways holding it (option 6) — the same on every DHCP gateway (primary, standby, backup)
  try {
    const house = require('./homeFailover').dhcpPart(primaryId);
    if (house) out.house = house;
  } catch (e) { logger.warn({ err: e.message }, 'dhcp: house part not built'); }
  return out;
}

// ─── Step 4: failover (DHCP-HA) ────────────────────────────────────────

function haName(id) { return `gc-${Number(id)}`; }
function memberOf(d, peerId) {
  if (!d || !d.ha) return null;
  return [d.ha.standby, d.ha.backup].find((m) => m && m.id === Number(peerId)) || null;
}

/** The failover of the home network of `peerId` → { primary, settings, members: [{ id, role, self }] } | null */
function groupOf(peerId) {
  // two gateways may hand out addresses there, each with partners of its own: the one it belongs to goes first
  let first = null;
  for (const id of homeIds(peerId)) {
    const s = settingsOf(id);
    if (s.stage === 'off' || !s.net) continue;
    const g = groupWith(id, s);
    if (g.members.some((m) => m.id === Number(peerId))) return g;
    first = first || g;
  }
  return first;
}
function groupWith(id, s) {
  const members = [{ id, role: 'primary', self: s.net.self }];
  if (s.ha) {
    members.push({ id: s.ha.standby.id, role: 'standby', self: s.ha.standby.self });
    if (s.ha.backup) members.push({ id: s.ha.backup.id, role: 'backup', self: s.ha.backup.self });
  }
  return { primary: id, settings: s, members };
}

/** 'primary' | 'standby' | 'backup' | null — the role of a gateway in its home network's failover */
function roleOf(peerId) {
  const g = groupOf(peerId);
  if (!g || !g.settings.ha) return null;
  const m = g.members.find((x) => x.id === Number(peerId));
  return m ? m.role : null;
}

function certOf(peerId) {
  try {
    const r = db().prepare('SELECT cert, sha256, updated_at FROM dhcp_ha_certs WHERE peer_id = ?').get(Number(peerId));
    return r ? { pem: r.cert, sha256: r.sha256, at: r.updated_at } : null;
  } catch { return null; }
}

/** A gateway's public certificate: exactly one PEM certificate, ≤ 4 KB → { pem, sha256 } | null */
function parseCert(pem) {
  if (typeof pem !== 'string' || pem.length > MAX_CERT) return null;
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\sA-Za-z0-9+/=]+-----END CERTIFICATE-----/g) || [];
  if (blocks.length !== 1) return null;
  try {
    const crypto = require('node:crypto');
    const x = new crypto.X509Certificate(blocks[0]);
    return { pem: blocks[0].trim() + '\n', sha256: crypto.createHash('sha256').update(x.raw).digest('hex') };
  } catch { return null; }
}

/** The raw failover state of a gateway's heartbeat (telemetry.dhcp.ha) — known values only, never an address. */
function haStatusOf(tel) {
  const d = tel && tel.dhcp && typeof tel.dhcp === 'object' ? tel.dhcp : null;
  const h = d && d.ha && typeof d.ha === 'object' ? d.ha : null;
  if (!h) return null;
  const code = (v) => (typeof v === 'string' && /^[a-z_-]{1,32}$/.test(v) ? v : null);
  const n = (v) => (Number.isFinite(v) ? v : null);
  const p = h.partner && typeof h.partner === 'object' ? h.partner : null;
  const b = h.beat && typeof h.beat === 'object' ? h.beat : null;
  return {
    role: ['primary', 'standby', 'backup'].includes(h.role) ? h.role : null,
    pending: h.pending === true, why: code(h.why), hook: h.hook === true,
    certSha256: typeof h.certSha256 === 'string' && /^[0-9a-f]{64}$/.test(h.certSha256) ? h.certSha256 : null,
    active: h.active === true, state: code(h.state), since: n(h.since), serving: typeof h.serving === 'boolean' ? h.serving : null,
    partner: p ? { state: code(p.state), inTouch: p.inTouch === true, interrupted: p.interrupted === true, age: n(p.age) } : null,
    beat: b ? { reachable: b.reachable === true, ok: b.ok === true, error: code(b.error), skewS: n(b.skewS), at: n(b.at) } : null,
    syncAt: n(h.syncAt), split: h.split === true, trouble: code(h.trouble),
  };
}

/** The primary runs with the HA hook (so the standby may start its sync) — heartbeat or its last ha_state event */
const lastHaState = new Map();
function haLive(tel, primaryId = null) {
  const h = haStatusOf(tel);
  if (h && h.active && h.state && h.state !== 'terminated') return true;
  const e = primaryId != null ? lastHaState.get(Number(primaryId)) : null;
  return !!(e && e.state && e.state !== 'terminated' && Date.now() - e.at < 10 * 60 * 1000);
}

/** features.dhcp.ha for a member: role, port, partners with their public certificates, pending */
function haBlock(primaryId, d, role) {
  const members = [{ id: primaryId, role: 'primary', self: d.net.self }, { ...d.ha.standby, role: 'standby' }, ...(d.ha.backup ? [{ ...d.ha.backup, role: 'backup' }] : [])];
  const peers = members.map((m) => { const c = certOf(m.id); return { name: haName(m.id), ip: m.self, role: m.role, cert: c ? c.pem : null }; });
  const allCerts = peers.every((p) => p.cert);
  // the standby/backup only start once the primary runs with the hook — otherwise the standby would find no
  // partner and hand out addresses on its own (partner-down)
  const pending = !allCerts || (role !== 'primary' && !haLive(telemetryOf(primaryId), primaryId));
  return { role, port: d.ha.port || HA_PORT, pending, peers };
}

/** Heartbeat threshold of the gateway watchdog (setting gateway_down_threshold_s, default 90 s). */
function downThresholdMs() {
  try {
    const r = db().prepare("SELECT value FROM settings WHERE key = 'gateway_down_threshold_s'").get();
    const n = parseInt(r && r.value, 10);
    return (Number.isFinite(n) && n > 0 ? n : 90) * 1000;
  } catch { return 90 * 1000; }
}

/**
 * Is a partner of the failover online? `alive` — or a fresh heartbeat: after an outage the pool failback keeps
 * `alive` at 0 for its cooldown (services/gatewayHealth.js) although the gateway reports again; its Kea state is
 * current then, and it must count as online (no "Nur noch ein Gateway", no backup button).
 */
function alive(peerId, now = Date.now()) {
  try {
    const r = db().prepare('SELECT alive, last_seen_at FROM gateway_meta WHERE peer_id = ?').get(Number(peerId));
    const lastSeen = r ? Number(r.last_seen_at) || 0 : 0;
    const fresh = !!lastSeen && now - lastSeen <= downThresholdMs();
    return { online: !!r && (r.alive === 1 || fresh), lastSeen };
  } catch { return { online: false, lastSeen: 0 }; }
}

function haPlatformOk(tel) {
  const pc = tel && tel.platformCheck && tel.platformCheck.dhcpHa;
  if (!pc || typeof pc !== 'object') return { ok: false, reason: 'not_tested' };
  // a partner that is unreachable right now does not make the platform unfit
  if (pc.ok === true || ['partner_unreachable', 'partner_tls'].includes(pc.reason)) return { ok: true, reason: null };
  return { ok: false, reason: typeof pc.reason === 'string' && /^[a-z_]{1,32}$/.test(pc.reason) ? pc.reason : 'other' };
}

/**
 * Can gateway `id` be a partner of the failover of `primaryId`? → { id, name, online, ok, reasons: [code], platformReason }
 * Only gateways that report `dhcp-ha`, passed the self-test, have a fixed address, the service dhcp and the same
 * home network (subnet, router) — and whose address is not handed out.
 */
function haCandidate(primaryId, id, d) {
  const tel = telemetryOf(id);
  const reasons = [];
  const pf = haPlatformOk(tel);
  if (!homeIds(primaryId).includes(Number(id))) reasons.push('ha_not_in_home');
  if (Number(id) === Number(primaryId)) reasons.push('ha_same');
  if (!caps(tel).includes(HA_CAPABILITY)) reasons.push('ha_not_capable');
  else if (!pf.ok) reasons.push('ha_platform');
  const addr = addressState(tel);
  if (!addr || addr.ok !== true) reasons.push('no_static');
  const st = statusOf(tel);
  if (!st || st.service !== 'ready') reasons.push('no_service');
  const net = netOf(tel);
  if (!net) reasons.push('no_net');
  else if (d && d.net && (net.subnet !== d.net.subnet || net.router !== d.net.router)) reasons.push('ha_other_net');
  else if (d && d.net && within(pools(d, d.net).list, net.self)) reasons.push('ha_self_in_range');
  if (net && d && d.reservations.some((r) => r.ip === net.self)) reasons.push('ha_self_reserved');
  if (Number(id) !== Number(primaryId) && settingsOf(id).stage !== 'off') reasons.push('role_taken');
  return { id: Number(id), name: gatewayName(id), online: alive(id).online, ok: !reasons.length, reasons, self: net ? net.self : null, platformReason: pf.reason };
}

/** finalize: the requested partners → settings.dhcp.ha (or null) — or a DhcpError with the first reason */
function buildHa(primaryId, d, before, req, tel, now) {
  if (!req || req.standby == null) {
    if (req && req.backup != null) throw new DhcpError('ha_backup_needs_standby', 'dhcp.ha: a backup needs a standby');
    return null;
  }
  if (d.stage !== 'on') throw new DhcpError('ha_needs_on', 'the failover comes after the switch-over: this gateway must hand out the addresses first');
  if (!caps(tel).includes(HA_CAPABILITY)) throw new DhcpError('ha_not_capable', 'this gateway cannot share the address assignment yet — update it');
  if (!haPlatformOk(tel).ok) throw new DhcpError('ha_platform', 'the self-test says the failover cannot run on this gateway');
  if (req.backup != null && req.backup === req.standby) throw new DhcpError('ha_same', 'standby and backup must be different gateways');
  const keep = (role, id) => (before && before[role] && before[role].id === id ? before[role] : null);
  const member = (role, id) => {
    const c = haCandidate(primaryId, id, d);
    // a member that is already in the failover keeps its place even while offline
    const kept = keep(role, id) || keep(role === 'standby' ? 'backup' : 'standby', id);
    if (kept && c.reasons.every((r) => ['no_service', 'ha_platform'].includes(r))) return { id, self: kept.self };
    if (!c.ok) throw new DhcpError(c.reasons[0], `gateway "${c.name || id}" cannot be a partner: ${c.reasons[0]}`);
    return { id, self: c.self };
  };
  const standby = member('standby', req.standby);
  const backup = req.backup != null ? member('backup', req.backup) : null;
  const same = before && before.standby && before.standby.id === standby.id && ((before.backup && before.backup.id) || null) === (backup ? backup.id : null);
  return { standby, backup, port: HA_PORT, at: same ? before.at : now, swappedAt: before ? before.swappedAt || 0 : 0 };
}

/** After a change of a primary's settings: its partners (old and new) pull their config again. */
function afterSet(peerId, before, after) {
  const ids = new Set();
  for (const h of [before && before.ha, after && after.ha]) {
    if (!h) continue;
    for (const m of [h.standby, h.backup]) if (m && m.id !== Number(peerId)) ids.add(m.id);
  }
  for (const id of ids) {
    try { require('./gatewayFeatures').notifyGateway(id); } catch { /* next poll */ }
  }
  return [...ids];
}

/** Tell the other members of the failover of `peerId` that their config changed (new certificate, primary live). */
function notifyGroup(peerId) {
  const g = groupOf(peerId);
  if (!g || !g.settings.ha) return [];
  const out = [];
  for (const m of g.members) {
    if (m.id === Number(peerId)) continue;
    try { require('./gatewayFeatures').notifyGateway(m.id); out.push(m.id); } catch { /* next poll */ }
  }
  return out;
}

/**
 * „backup einspringen lassen“: only when primary AND standby are both gone for 2 minutes and the backup is
 * online. The backup becomes the primary (it holds a copy of every lease), the old primary its standby, the old
 * standby the backup — so a returning gateway syncs first and never hands out addresses on its own.
 * → { canActivate, why, since } for the view
 */
function backupState(primaryId, d, now = Date.now()) {
  if (!d || !d.ha || !d.ha.backup) return { canActivate: false, why: 'no_backup', since: null };
  const p = alive(primaryId);
  const s = alive(d.ha.standby.id);
  const b = alive(d.ha.backup.id);
  if (p.online || s.online) return { canActivate: false, why: 'partners_online', since: null };
  const since = Math.max(p.lastSeen, s.lastSeen) || null;
  if (since && now - since < BACKUP_AFTER_MS) return { canActivate: false, why: 'too_soon', since, waitS: Math.ceil((BACKUP_AFTER_MS - (now - since)) / 1000) };
  if (!b.online) return { canActivate: false, why: 'backup_offline', since };
  return { canActivate: true, why: null, since };
}

function activateBackup(primaryId, meta = {}, now = Date.now()) {
  const id = Number(primaryId);
  const d = settingsOf(id);
  if (d.stage === 'off' || !d.ha) throw new DhcpError('ha_off', 'this gateway has no failover');
  const st = backupState(id, d, now);
  if (!st.canActivate) throw new DhcpError(st.why === 'no_backup' ? 'ha_no_backup' : 'ha_' + st.why, `the backup cannot take over: ${st.why}`);
  const B = d.ha.backup;
  const S = d.ha.standby;
  const F = require('./gatewayFeatures');
  const next = {
    ...d, stage: 'on', stageAt: now, gen: (d.gen || 0) + 1, net: { ...d.net, self: B.self },
    ha: { standby: { id, self: d.net.self }, backup: { id: S.id, self: S.self }, port: d.ha.port || HA_PORT, at: now, swappedAt: now }, hold: null,
  };
  F.writeDhcp(B.id, next, { ...meta, why: 'backup takes over' });
  F.writeDhcp(id, { ...d, stage: 'off', stageAt: now, gen: (d.gen || 0) + 1, ha: null, leaving: true }, { ...meta, why: 'backup took over' });
  try { F.notifyGateway(S.id); } catch { /* next poll */ }
  emit('ha_backup', B.id, { at: now, data: {} });
  return { primary: B.id, standby: id, backup: S.id };
}

/**
 * Can the partner (standby) become the first gateway? Offline is not enough: the server may only not reach the first one, which goes
 * on at home. So its partner has to say that it does it now. leave: the first one goes away for good; while it is online its partner
 * has to be in step, and the first one is told to stop. → { can, why, id, name, reservations } | null without a partner
 */
function takeOverState(primaryId, d, { leave = false } = {}) {
  if (!d || d.stage !== 'on' || !d.ha) return null;
  const S = d.ha.standby;
  const h = haStatusOf(telemetryOf(S.id));
  let why = null;
  if (!alive(S.id).online) why = 'partner_offline';
  else if (alive(primaryId).online) {
    if (!leave) why = 'first_online';
    else if (!h || !h.active || h.pending || h.state !== 'hot-standby') why = 'partner_waits';
  } else if (!h || !h.active || h.state !== 'partner-down' || h.serving !== true) why = 'partner_waits';
  // it sees the first one hand out addresses: only the server does not reach it
  else if (h.split) why = 'still_there';
  return { can: !why, why, id: S.id, name: gatewayName(S.id), reservations: d.reservations.length };
}

/**
 * The partner becomes the first gateway, with range and fixed addresses. The old one stands by, or leaves (before it is deleted).
 * It may come back at any moment with what it knew before, or still run: until it said that it stopped, both keep the roles they have
 * in the lease sync (heldPayload()), so never two hand out addresses on their own.
 */
function takeOver(primaryId, { leave = false } = {}, meta = {}, now = Date.now()) {
  const id = Number(primaryId);
  const d = settingsOf(id);
  const st = takeOverState(id, d, { leave });
  if (!st) throw new DhcpError('ha_off', 'this gateway has no failover');
  if (!st.can) throw new DhcpError('ha_' + st.why, `the partner cannot become the first gateway: ${st.why}`);
  const { standby: S, backup: B } = d.ha;
  const mates = leave ? { standby: B, backup: null } : { standby: { id, self: d.net.self }, backup: B };
  const F = require('./gatewayFeatures');
  db().transaction(() => {
    F.writeDhcp(S.id, { ...d, stageAt: now, gen: (d.gen || 0) + 1, net: { ...d.net, self: S.self }, ha: mates.standby ? { ...mates, port: d.ha.port || HA_PORT, at: now, swappedAt: now } : null, hold: { id, self: d.net.self } }, { ...meta, why: 'partner becomes the first gateway' });
    F.writeDhcp(id, { ...d, stage: 'off', stageAt: now, gen: (d.gen || 0) + 1, ha: null, hold: null, leaving: true }, { ...meta, why: 'partner became the first gateway' });
  })();
  if (B) { try { F.notifyGateway(B.id); } catch { /* next poll */ } }
  return { primary: S.id, standby: mates.standby ? mates.standby.id : null, backup: mates.backup ? mates.backup.id : null };
}

/** Switched off here, but not known to have stopped: deleted now, it would perhaps go on. No word counts as yes. */
function stillRuns(peerId) {
  if (settingsOf(peerId).stage !== 'off' || roleOf(peerId)) return false;
  const d = settingsOf(peerId);
  const st = statusOf(telemetryOf(peerId));
  return (d.leaving && !stoppedSince(peerId, d.stageAt)) || (!!st && !!st.kea && st.kea.running);
}

// ─── A gateway that hands out the addresses is deleted ─────────────────

const NOBODY_KEY = 'dhcp_nobody';
const NOBODY_MS = 7 * 24 * 3600 * 1000;
/** When did it run its self-test, and did it find the home router handing out addresses? */
function serversSeen(peerId) {
  const t = telemetryOf(peerId);
  const c = t.platformCheck && t.platformCheck.dhcpServers;
  const list = c && Array.isArray(c.servers) ? c.servers : [];
  return { at: (t.platformCheckRun && Number(t.platformCheckRun.at)) || 0, router: list.some((x) => x && x.router === true) };
}
/** Does the home router hand out addresses again, by what this gateway last found beside itself? */
function routerDoes(peerId, d) {
  const st = statusOf(telemetryOf(peerId));
  if (st && st.foreign && st.foreign.seen && (st.foreign.servers || []).some((x) => x.router)) return true;
  const seen = serversSeen(peerId);
  return seen.router && seen.at >= d.stageAt && seen.at > ((st && st.foreign && st.foreign.checkedAt) || 0); // it has not looked again since
}
/**
 * What ends with these gateways (looked up, nothing changed) → [{ id, name, reservations, partners: [name], house, rest: [id], net, router }]:
 * the ones that hand out addresses, also one that is switched off: it gets no new settings then and goes on with the old ones.
 * Its partners stop, for they work by its settings. router: the home router does it again already.
 */
function endsWith(ids) {
  const gone = ids.map(Number);
  return gone.map((id) => {
    const d = settingsOf(id);
    if (d.stage !== 'on' || !gatewayName(id)) return null;
    const house = (() => { try { const h = require('./homeFailover').houseOf(id); return !!h && h.settings.stage !== 'off'; } catch { return false; } })();
    return { id, name: gatewayName(id), reservations: d.reservations.length, partners: d.ha ? [d.ha.standby, d.ha.backup].filter((m) => m && !gone.includes(m.id)).map((m) => gatewayName(m.id)).filter(Boolean) : [], house,
      rest: homeIds(id).filter((x) => !gone.includes(x)), net: { subnet: d.net.subnet, router: d.net.router }, router: routerDoes(id, d) };
  }).filter(Boolean);
}
const noted = () => { const v = json(require('./settings').get(NOBODY_KEY, ''), []); return Array.isArray(v) ? v.filter((x) => x && typeof x.id === 'string' && typeof x.name === 'string' && Number.isFinite(x.at) && Array.isArray(x.rest) && x.net) : []; };
const note = (list) => require('./settings').set(NOBODY_KEY, JSON.stringify(list.slice(-10)));
/** They were deleted (endsWith() from before). Written down only where another gateway can still tell how it goes on. Best effort. */
function noteEnded(list, now = Date.now()) {
  try { releaseGone(); } catch (e) { logger.warn({ err: e.message }, 'dhcp: a partner still waits for a deleted gateway'); }
  if (!list.length) return;
  try {
    const open = list.filter((x) => x.rest.length && !x.router);
    if (open.length) note([...noted().filter((x) => !list.some((y) => x.rest.includes(y.id))), ...open.map(({ id, name, rest, net }) => ({ id: `${now}-${id}`, name, rest, net, at: now }))]);
    for (const id of new Set(list.flatMap((x) => x.rest))) { try { require('./gatewayFeatures').notifyGateway(id); } catch { /* next poll */ } }
  } catch (e) { logger.warn({ err: e.message }, 'dhcp: not noted that nobody may hand out the addresses'); }
}
/** Does a gateway hand out addresses there again? One of the home as it is today, or one that began in the same network since. */
function doneThere(x) {
  const rows = db().prepare("SELECT id FROM peers WHERE peer_type = 'gateway'").all().map((r) => r.id);
  const home = new Set(x.rest.filter((id) => rows.includes(id)).flatMap((id) => homeIds(id).map(Number)));
  return rows.some((id) => { const d = settingsOf(id); return d.stage === 'on' && (home.has(id) || (!!d.net && d.stageAt > x.at && d.net.subnet === x.net.subnet && d.net.router === x.net.router)); });
}
/**
 * Homes where perhaps nobody hands out addresses since their gateway was deleted → [{ id, name, since, gateway: id }]. Over when a
 * gateway does it, when the self-test of one found the home router since (another server may be the deleted one itself), when somebody says so, or after a week.
 */
function nobody(now = Date.now()) {
  return noted().filter((x) => now - x.at < NOBODY_MS && x.rest.some((id) => gatewayName(id)) && !doneThere(x) && !x.rest.some((id) => { const c = serversSeen(id); return c.at > x.at && c.router; }))
    .map((x) => ({ id: x.id, name: x.name, since: iso(x.at), gateway: x.rest.find((id) => gatewayName(id)) }));
}
/** „Erledigt“ → was there one? */
function nobodyDone(id, { userId = null, ip = null } = {}) {
  const all = noted();
  const x = all.find((y) => y.id === id);
  if (!x) return false;
  note(all.filter((y) => y !== x));
  require('./activity').log('dhcp_nobody_done', `Who hands out the addresses after gateway "${x.name}" was deleted: done`, { source: 'admin', ipAddress: ip, severity: 'info', details: { name: x.name, userId } });
  return true;
}

// ─── Suggestions (assistant step 2 and 3) ──────────────────────────────

/** A range for new devices: the upper half of a /24 (…100 – …199), in bigger nets the middle quarter. */
function suggestRange(net) {
  const n = net ? parseSubnet(net.subnet) : null;
  if (!n) return null;
  const base = v4Int(n.network);
  const size = 2 ** (32 - n.prefix);
  let s; let e;
  if (n.prefix === 24) { s = base + 100; e = base + 199; } else { s = base + Math.floor(size / 2); e = base + Math.floor(size * 3 / 4) - 1; }
  if (n.prefix >= 26) { s = base + Math.floor(size / 2); e = base + size - 2; }
  const avoid = [v4Int(net.self), v4Int(net.router)];
  while (avoid.includes(s) && s < e) s += 1;
  while (avoid.includes(e) && e > s) e -= 1;
  return { start: intV4(s), end: intV4(e) };
}

/**
 * Reservations from the network watch of the home network: every decided device (known, watched or guest)
 * with an address in this network keeps it — so port forwardings in the home router stay valid. Random MACs
 * (phones with "private address") are listed but not ticked: the MAC changes.
 */
function suggestReservations(peerId, net) {
  const n = net ? parseSubnet(net.subnet) : null;
  if (!n) return [];
  const ids = homeIds(peerId);
  let rows = [];
  try { rows = db().prepare(`SELECT * FROM netwatch_devices WHERE peer_id IN (${ids.map(() => '?').join(',')}) ORDER BY last_seen DESC`).all(...ids); } catch { rows = []; }
  const byMac = new Map();
  for (const r of rows) {
    const mac = normMac(r.mac);
    if (!mac || byMac.has(mac)) continue;
    byMac.set(mac, r);
  }
  const named = new Map();
  for (const r of rows) {
    const mac = normMac(r.mac);
    if (mac && r.name && !named.has(mac)) named.set(mac, r.name);
    if (mac && r.guest === 1) named.set(`${mac}#guest`, true);
    if (mac && r.status && r.status !== 'new') named.set(`${mac}#known`, true);
  }
  const out = [];
  const ips = new Set([net.self, net.router]);
  for (const [mac, r] of byMac) {
    const ip = typeof r.ip === 'string' ? r.ip.trim() : '';
    if (!hostIn(ip, n) || ips.has(ip)) continue;
    ips.add(ip);
    const guest = named.has(`${mac}#guest`);
    const known = guest || named.has(`${mac}#known`);
    out.push({
      mac, ip, name: text(named.get(mac) || r.hostname || null, 60), guest, known, randomMac: r.random_mac === 1, online: r.online === 1,
      lastSeen: iso(r.last_seen), suggested: known && r.random_mac !== 1,
    });
  }
  const num = (ip) => v4Int(ip);
  return out.sort((a, b) => num(a.ip) - num(b.ip)).slice(0, MAX_RESERVATIONS);
}

// ─── Reports of the gateway ────────────────────────────────────────────

function normTime(v, now) {
  if (!Number.isSafeInteger(v) || v <= 0) return null;
  return v > now + 5 * 60 * 1000 ? now : v;
}

function parseEvent(e, now) {
  if (!e || typeof e !== 'object' || typeof e.id !== 'string' || !UID_RE.test(e.id) || !KINDS.has(e.kind)) return null;
  const at = normTime(e.at, now) || now;
  const code = (v) => (typeof v === 'string' && /^[a-z_]{1,32}$/.test(v) ? v : null);
  const data = {};
  if (Number.isSafeInteger(e.gen)) data.gen = e.gen;
  if (e.kind === 'foreign') {
    data.phase = ['start', 'running', 'prepare'].includes(e.phase) ? e.phase : 'running';
    data.count = Number.isInteger(e.count) ? Math.min(e.count, 32) : 1;
    data.servers = (Array.isArray(e.servers) ? e.servers : []).slice(0, 4).filter((x) => x && typeof x === 'object').map((x) => ({ ip: usableHost(x.ip) ? x.ip : null, router: x.router === true }));
  }
  if (e.kind === 'failed' || e.kind === 'invalid') {
    data.code = typeof e.code === 'string' && /^[A-Za-z0-9_-]{1,20}$/.test(e.code) ? e.code : null;
    data.detail = typeof e.detail === 'string' ? (e.detail.match(/\b[A-Z][A-Z0-9_]{3,60}\b/g) || []).slice(0, 6).join(' ') || null : null;
  }
  if (e.kind === 'stopped') data.why = code(e.why);
  if (e.kind === 'no_static' || e.kind === 'refused') { data.mode = ADDRESS_MODES.includes(e.mode) ? e.mode : null; data.problem = code(e.problem); }
  if (HA_KINDS.has(e.kind)) {
    const st = (v) => (typeof v === 'string' && /^[a-z-]{1,32}$/.test(v) ? v : null);
    data.role = ['primary', 'standby', 'backup'].includes(e.role) ? e.role : null;
    if (e.kind === 'ha_state') { data.state = st(e.state); data.prev = st(e.prev); data.partner = st(e.partner); }
    if (e.kind === 'ha_trouble') data.reason = ['tls', 'clock', 'terminated'].includes(e.reason) ? e.reason : 'other';
    if (e.kind === 'ha_ok') data.was = st(e.was);
  }
  if (e.kind === 'reconfigured' && e.restart === true) data.restart = true;
  return { id: e.id, kind: e.kind, at, data };
}

function parseLeases(l, now) {
  if (!l || typeof l !== 'object' || !Array.isArray(l.list)) return null;
  const list = [];
  for (const x of l.list.slice(0, MAX_LEASES)) {
    if (!x || typeof x !== 'object') continue;
    const mac = normMac(x.mac);
    if (!mac || !usableHost(x.ip)) continue;
    list.push({ ip: x.ip.trim(), mac, hostname: text(x.hostname, 63), expires: normTime(x.expires, now + 400 * 24 * 3600 * 1000), cltt: normTime(x.cltt, now) });
  }
  return { at: normTime(l.at, now) || now, startedAt: normTime(l.startedAt, now), list };
}

function addRow(peerId, { uid, kind, at, data }) {
  db().prepare('INSERT OR IGNORE INTO dhcp_events (peer_id, uid, kind, at, data, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(peerId, uid, kind, at, JSON.stringify(data || {}), Date.now());
}

// ─── Notifications (topic "network", never an address) ────────────────

function txt() { return require('./notify/text'); }
function placeName(peerId) {
  try {
    const p = require('./gatewayLocations').placeOf ? require('./gatewayLocations').placeOf(peerId) : null;
    if (p && p.name) return p.name;
  } catch { /* no place */ }
  return gatewayName(peerId) || `#${peerId}`;
}

function pushFor(kind, peerId, ev) {
  const T = txt();
  const lang = T.serverLang();
  const gw = gatewayName(peerId) || `#${peerId}`;
  const p = { gateway: gw, place: placeName(peerId) };
  const f = (key, value) => (value == null || value === '' ? null : { label: T.t(lang, 'push.dhcp.fact.' + key), value: String(value) });
  if (kind === 'foreign') {
    const router = (ev.data && ev.data.servers || []).some((x) => x.router);
    return {
      title: T.t(lang, 'push.dhcp.title.foreign'),
      body: T.t(lang, ev.data && ev.data.phase === 'start' ? 'push.dhcp.body.foreign_start' : 'push.dhcp.body.foreign', p),
      facts: [f('who', T.t(lang, router ? 'push.dhcp.who.router' : 'push.dhcp.who.other')), f('count', ev.data && ev.data.count)].filter(Boolean),
    };
  }
  if (kind === 'twice') {
    const more = ev.names.length > 1 ? '_more' : '';
    return { title: T.t(lang, 'push.dhcp.title.twice' + more, { n: ev.names.length + 1 }), body: T.t(lang, 'push.dhcp.body.twice' + more, { ...p, others: ev.names.join(', ') }), facts: [] };
  }
  if (kind === 'twice_gone') return { title: T.t(lang, 'push.dhcp.title.twice_gone'), body: T.t(lang, 'push.dhcp.body.twice_gone'), facts: [] };
  if (kind === 'twice_ok') return { title: T.t(lang, 'push.dhcp.title.ok'), body: T.t(lang, 'push.dhcp.body.twice_ok', p), facts: [] };
  if (kind === 'down') {
    return { title: T.t(lang, 'push.dhcp.title.down'), body: T.t(lang, ev.reason === 'unreachable' ? 'push.dhcp.body.unreachable' : 'push.dhcp.body.failed', p), facts: [] };
  }
  if (kind === 'no_static') return { title: T.t(lang, 'push.dhcp.title.no_static'), body: T.t(lang, 'push.dhcp.body.no_static', p), facts: [] };
  if (kind === 'invalid') return { title: T.t(lang, 'push.dhcp.title.invalid'), body: T.t(lang, 'push.dhcp.body.invalid', p), facts: [] };
  if (kind === 'ok') return { title: T.t(lang, 'push.dhcp.title.ok'), body: T.t(lang, 'push.dhcp.body.ok', p), facts: [] };
  if (kind === 'started') return { title: T.t(lang, 'push.dhcp.title.started'), body: T.t(lang, 'push.dhcp.body.started', p), facts: [] };
  if (kind === 'stopped') return { title: T.t(lang, 'push.dhcp.title.stopped'), body: T.t(lang, 'push.dhcp.body.stopped', p), facts: [] };
  // step 4: failover — the partner's name, never an address
  if (kind.startsWith('ha_')) {
    const g = groupOf(peerId);
    const other = g ? g.members.find((m) => m.id !== Number(peerId) && m.role !== 'backup') : null;
    const q = { ...p, partner: other ? (gatewayName(other.id) || `#${other.id}`) : '—' };
    if (kind === 'ha_takeover') return { title: T.t(lang, 'push.dhcp.title.ha_takeover'), body: T.t(lang, 'push.dhcp.body.ha_takeover', q), facts: [] };
    if (kind === 'ha_back') return { title: T.t(lang, 'push.dhcp.title.ha_back'), body: T.t(lang, 'push.dhcp.body.ha_back', q), facts: [] };
    if (kind === 'ha_ok') return { title: T.t(lang, 'push.dhcp.title.ha_ok'), body: T.t(lang, 'push.dhcp.body.ha_ok', q), facts: [] };
    if (kind === 'ha_backup') return { title: T.t(lang, 'push.dhcp.title.ha_backup'), body: T.t(lang, 'push.dhcp.body.ha_backup', q), facts: [] };
    if (kind === 'ha_trouble') {
      const r = ev && ev.data && ['tls', 'clock', 'terminated', 'split', 'channel'].includes(ev.data.reason) ? ev.data.reason : 'other';
      return { title: T.t(lang, 'push.dhcp.title.ha_trouble'), body: T.t(lang, 'push.dhcp.body.ha_trouble_' + r, q), facts: [] };
    }
  }
  return null;
}

const ACTIVITY = {
  foreign: { type: 'dhcp_foreign', severity: 'warning', key: 'foreign', msg: (gw) => `Foreign DHCP server in the home network of gateway "${gw}"` },
  foreign_clear: { type: 'dhcp_ok', severity: 'success', key: 'foreign', msg: (gw) => `No foreign DHCP server any more at gateway "${gw}"` },
  down: { type: 'dhcp_down', severity: 'warning', key: 'down', msg: (gw) => `DHCP of gateway "${gw}" not running` },
  twice: { type: 'dhcp_twice', severity: 'warning', key: 'twice', msg: (gw) => `Gateway "${gw}" and another one of the same home network both hand out addresses` },
  twice_ok: { type: 'dhcp_ok', severity: 'success', key: 'twice', msg: (gw) => `Only one gateway hands out addresses again in the home network of gateway "${gw}"` },
  twice_gone: { type: 'dhcp_ok', severity: 'info', key: 'twice', msg: () => 'The gateways that both handed out addresses in one home network are deleted' },
  up: { type: 'dhcp_ok', severity: 'success', key: 'down', msg: (gw) => `DHCP of gateway "${gw}" runs again` },
  no_static: { type: 'dhcp_no_static', severity: 'warning', key: 'warn', msg: (gw) => `Gateway "${gw}" hands out addresses but has no fixed address` },
  invalid: { type: 'dhcp_invalid', severity: 'warning', key: 'warn', msg: (gw) => `DHCP settings of gateway "${gw}" refused by Kea` },
  started: { type: 'dhcp_started', severity: 'info', key: 'state', msg: (gw) => `Gateway "${gw}" hands out the addresses of the home network` },
  stopped: { type: 'dhcp_stopped', severity: 'info', key: 'state', msg: (gw) => `Gateway "${gw}" stopped handing out addresses` },
  // step 4: failover
  ha_takeover: { type: 'dhcp_ha_takeover', severity: 'warning', key: 'hatake', msg: (gw) => `Gateway "${gw}" took over the address assignment (partner down)` },
  ha_back: { type: 'dhcp_ha_back', severity: 'success', key: 'hatake', msg: (gw) => `The DHCP partner of gateway "${gw}" is back, leases synced` },
  ha_trouble: { type: 'dhcp_ha_trouble', severity: 'warning', key: 'hatrouble', msg: (gw) => `Lease sync of gateway "${gw}" disturbed` },
  ha_ok: { type: 'dhcp_ha_ok', severity: 'success', key: 'hatrouble', msg: (gw) => `Lease sync of gateway "${gw}" fine again` },
  ha_backup: { type: 'dhcp_ha_backup', severity: 'warning', key: 'habackup', msg: (gw) => `Backup gateway "${gw}" hands out the addresses now` },
};

function emit(kind, peerId, ev) {
  const a = ACTIVITY[kind];
  if (!a) return;
  const pushKind = kind === 'foreign_clear' || kind === 'up' ? 'ok' : kind;
  try {
    require('./activity').log(a.type, a.msg(gatewayName(peerId) || peerId), {
      source: 'gateway', severity: a.severity,
      details: { peer_id: peerId, home: homeKey(peerId), dhcpKey: a.key, ...(ev && ev.key ? { twice: ev.key } : {}), kind, push: pushFor(pushKind, peerId, ev) },
    });
  } catch (e) { logger.warn({ err: e.message, kind }, 'dhcp: notice not written'); }
}

/** Open "down" notice per gateway (unreachable / Kea gone) — so "läuft wieder" ends it once. */
const down = new Map();

/**
 * POST /api/v1/gateway/dhcp — { events: [{ id, kind, at, … }] (≤ 50), leases?: { at, startedAt, list } }.
 * Idempotent: a retried report creates no second row and no second notice. → { accepted, ignored }
 */
function ingest(peerId, body, now = Date.now()) {
  const events = body && Array.isArray(body.events) ? body.events : null;
  if (!events) throw new DhcpError('invalid', 'events must be an array');
  // step 4: the gateway's PUBLIC certificate for the lease sync (never a key)
  let haCert = null;
  if (body.ha && typeof body.ha === 'object' && body.ha.cert !== undefined) {
    if (typeof body.ha.cert === 'string' && /PRIVATE KEY/.test(body.ha.cert)) throw new DhcpError('invalid', 'ha.cert: a certificate, never a key');
    const c = parseCert(body.ha.cert);
    if (!c) throw new DhcpError('invalid', 'ha.cert: one PEM certificate');
    const old = certOf(peerId);
    if (!old || old.sha256 !== c.sha256) {
      db().prepare(`INSERT INTO dhcp_ha_certs (peer_id, cert, sha256, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(peer_id) DO UPDATE SET cert = excluded.cert, sha256 = excluded.sha256, updated_at = excluded.updated_at`).run(Number(peerId), c.pem, c.sha256, now);
      notifyGroup(peerId);
    }
    haCert = c.sha256;
  }
  if (events.length > MAX_REPORT) throw new DhcpError('invalid', `at most ${MAX_REPORT} events`);
  const id = Number(peerId);
  const parsed = [];
  let ignored = 0;
  for (const e of events) { const p = parseEvent(e, now); if (p) parsed.push(p); else ignored++; }
  parsed.sort((a, b) => a.at - b.at);
  let accepted = 0;
  for (const ev of parsed) {
    if (db().prepare('SELECT 1 FROM dhcp_events WHERE peer_id = ? AND uid = ?').get(id, ev.id)) { ignored++; continue; }
    try {
      addRow(id, { uid: ev.id, kind: ev.kind, at: ev.at, data: ev.data });
      if (ev.kind === 'foreign') emit('foreign', id, ev);
      else if (ev.kind === 'foreign_clear') emit('foreign_clear', id, ev);
      else if (ev.kind === 'failed') { emit('down', id, { ...ev, reason: 'failed' }); down.set(id, 'failed'); }
      else if (ev.kind === 'started') {
        if (down.has(id)) { emit('up', id, ev); down.delete(id); }
        emit('started', id, ev);
      // told to stop because its partner took over: nobody has to look at the home router
      } else if (ev.kind === 'stopped' && ['off', 'prepare'].includes(ev.data.why) && waitedFor(id)) {
        if (ev.at >= since(id)) release(id); // its clock may be slow: then its next report says it
      } else if (ev.kind === 'stopped' && ev.data.why === 'off') emit('stopped', id, ev);
      else if (ev.kind === 'no_static') emit('no_static', id, ev);
      else if (ev.kind === 'invalid') emit('invalid', id, ev);
      else if (HA_KINDS.has(ev.kind)) haEvent(id, ev);
      accepted++;
    } catch (e) {
      logger.error({ err: e.message, peerId: id, kind: ev.kind }, 'dhcp: event not processed');
      ignored++;
    }
  }
  const leases = parseLeases(body.leases, now);
  if (leases) {
    db().prepare(`INSERT INTO dhcp_leases (peer_id, at, started_at, data, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(peer_id) DO UPDATE SET at = excluded.at, started_at = excluded.started_at, data = excluded.data, updated_at = excluded.updated_at`)
      .run(id, leases.at, leases.startedAt, JSON.stringify(leases.list), now);
  }
  if (accepted) prune(id, now);
  if (accepted || leases) {
    try { require('./eventBus').publish('dhcp', { peer_id: id }); } catch { /* best-effort */ }
  }
  return { accepted, ignored, leases: leases ? leases.list.length : null, ...(haCert ? { ha: { certSha256: haCert } } : {}) };
}

/** Does its partner wait for it to stop? */
const waitedFor = (id) => { const g = holderFor(Number(id)); return !!g && g.settings.hold.id === Number(id); };
/** Gateways of this home that really hand out addresses right now, by their own word → [id] */
function serving(peerId) {
  return homeIds(peerId).map(Number).filter((id) => {
    const t = telemetryOf(id);
    const [st, h] = [statusOf(t), haStatusOf(t)];
    return alive(id).online && !!st && st.service === 'ready' && st.state === 'running' && !!st.kea && st.kea.running && (!h || !h.active || h.serving === true);
  });
}
/** When was this gateway told to stop last? A report from before that says nothing about it. */
const since = (id) => settingsOf(id).stageAt || 0;

/** Notices of the failover: taken over, partner back, sync disturbed / fine again. */
function haEvent(id, ev) {
  const d = ev.data || {};
  if (ev.kind === 'ha_state') {
    // the primary runs with the hook now → its standby/backup may start (their config changes)
    if (d.role === 'primary') {
      lastHaState.set(id, { state: d.state, at: Date.now() });
      notifyGroup(id);
    }
    if (d.state === 'partner-down' && HA_PAIRED.includes(d.prev)) emit('ha_takeover', id, ev);
    else if (d.state === 'hot-standby' && d.prev === 'partner-down') emit('ha_back', id, ev);
  } else if (ev.kind === 'ha_trouble') emit('ha_trouble', id, ev);
  else if (ev.kind === 'ha_split') emit('ha_trouble', id, { ...ev, data: { ...d, reason: 'split' } });
  else if (ev.kind === 'ha_ok' || ev.kind === 'ha_split_clear') emit('ha_ok', id, ev);
}

/** Every minute: the DHCP gateway unreachable > 5 min → one notice; back → "läuft wieder". */
function tick(now = Date.now()) {
  let rows = [];
  try {
    rows = db().prepare(`SELECT gf.peer_id, gf.settings, gm.alive, gm.last_seen_at FROM gateway_features gf
      LEFT JOIN gateway_meta gm ON gm.peer_id = gf.peer_id`).all();
  } catch { return []; }
  const out = [];
  for (const r of rows) {
    const s = normalizeSettings((json(r.settings, {}) || {}).dhcp);
    const id = r.peer_id;
    if (s.stage !== 'on') { if (down.get(id) === 'unreachable') down.delete(id); continue; }
    const seen = Number(r.last_seen_at) || 0;
    let gone = r.alive !== 1 && seen && now - seen > UNREACHABLE_MS;
    // step 4: with a standby, the home network is without DHCP only when both active partners are gone
    if (s.ha) {
      const sb = alive(s.ha.standby.id);
      const sbGone = !sb.online && (!sb.lastSeen || now - sb.lastSeen > UNREACHABLE_MS);
      gone = gone && sbGone;
      if (!s.hold) channelCheck(id, s, r.alive === 1, sb.online, now, out);
    }
    if (gone && !down.has(id)) {
      down.set(id, 'unreachable');
      emit('down', id, { reason: 'unreachable', at: now });
      out.push({ peerId: id, type: 'dhcp_down' });
    } else if (!gone && down.get(id) === 'unreachable' && r.alive === 1) {
      down.delete(id);
      emit('up', id, { at: now });
      out.push({ peerId: id, type: 'dhcp_ok' });
    }
  }
  twiceCheck(now, out);
  releaseGone();
  return out;
}

/** It stopped: nobody waits for its word any more. Nothing for the gateway changes by that. */
function left(id) { db().prepare("UPDATE gateway_features SET settings = json_set(settings, '$.dhcp.leaving', json('false')) WHERE peer_id = ?").run(id); }
/** Partners that wait for a first gateway which stopped meanwhile, or is deleted. */
function releaseGone() {
  for (const r of db().prepare('SELECT peer_id FROM gateway_features').all()) {
    const d = settingsOf(r.peer_id);
    if (d.hold && (!gatewayName(d.hold.id) || stoppedSince(d.hold.id, d.stageAt))) release(d.hold.id);
    if (d.leaving && stoppedSince(r.peer_id, d.stageAt)) left(r.peer_id);
  }
}

const TWICE_KEY = 'dhcp_twice';
/** It hands out addresses and has looked since: nobody else does. */
function saysAlone(id, since) {
  const st = statusOf(telemetryOf(id));
  return !!st && st.state === 'running' && !!st.foreign && st.foreign.checkedAt > since && !st.foreign.seen;
}
/**
 * Two gateways of one home hand out addresses: one notice, and the all-clear. Kept over a restart. A home that falls apart for a
 * moment (a gateway is offline) neither ends it nor says it again. Switched off here is not the end: a gateway that is not reached, or
 * is deleted, goes on. So it ends when all but one have said that they stopped, or the one that is left sees nobody else.
 * Stored: [{ key: number the notice goes by, on: [ids], off: [{ id, at }] }]
 */
function twiceCheck(now, out) {
  const settings = require('./settings');
  const stored = json(settings.get(TWICE_KEY, ''), []);
  const was = Array.isArray(stored) ? stored.filter((x) => x && Number.isSafeInteger(x.key) && Array.isArray(x.on) && Array.isArray(x.off)) : [];
  const isOn = (id) => !!gatewayName(id) && settingsOf(id).stage === 'on';
  const next = was.map((x) => {
    const off = x.off.filter((o) => !isOn(o.id));
    return { key: x.key, had: x.on.slice(), on: x.on.filter(isOn), off: [...off, ...x.on.filter((id) => !isOn(id)).map((id) => ({ id, at: (gatewayName(id) && settingsOf(id).stageAt) || now }))] };
  });
  const seen = new Set();
  for (const { peer_id: id } of db().prepare('SELECT peer_id FROM gateway_features ORDER BY peer_id').all()) {
    const others = seen.has(id) ? [] : twice(id).map((x) => x.id);
    if (!others.length) continue;
    const all = [id, ...others];
    all.forEach((x) => seen.add(x));
    // whatever was said about one of them goes on as one
    const known = next.filter((x) => x.on.some((y) => all.includes(y)));
    const one = known[0] || { key: id, had: [], on: [], off: [] };
    const had = new Set(known.flatMap((x) => x.had));
    for (const x of known.slice(1)) { one.off.push(...x.off); one.on.push(...x.on); next.splice(next.indexOf(x), 1); }
    one.on = [...new Set([...one.on, ...all])].sort((a, b) => a - b);
    one.off = one.off.filter((o) => !one.on.includes(o.id));
    one.had = one.on.slice();
    if (!known.length) next.push(one);
    if (known.length === 1 && all.every((x) => had.has(x))) continue;
    const peer = one.on[0];
    emit('twice', peer, { at: now, key: one.key, names: one.on.slice(1).map((x) => gatewayName(x) || `#${x}`) });
    out.push({ peerId: peer, type: 'dhcp_twice' });
  }
  const open = next.filter((x) => {
    const gone = !x.on.length && !x.off.some((o) => gatewayName(o.id));
    const going = gone ? [] : x.off.filter((o) => !gatewayName(o.id) || !stoppedSince(o.id, o.at));
    const since = Math.max(0, ...x.off.map((o) => o.at));
    if (x.on.length + going.length > 1 && !(x.on.length === 1 && saysAlone(x.on[0], since))) return true;
    const peer = [...x.on, ...x.off.map((o) => o.id)].find((id) => gatewayName(id));
    if (!peer) {
      // all of them are deleted: nobody is left who could tell
      emit('twice_gone', x.key, { at: now, key: x.key });
      out.push({ peerId: x.key, type: 'dhcp_ok' });
      return false;
    }
    emit('twice_ok', peer, { at: now, key: x.key });
    out.push({ peerId: peer, type: 'dhcp_ok' });
    return false;
  }).map(({ key, on, off }) => ({ key, on, off }));
  if (JSON.stringify(open) !== JSON.stringify(was)) settings.set(TWICE_KEY, JSON.stringify(open));
}

/**
 * Both active partners online, but one of them reports its partner unreachable (or took over) for 2 minutes:
 * the sync channel is blocked (firewall, port 8647) → "Abgleich gestört"; fine again → the all-clear.
 */
const channel = new Map();
function channelCheck(primaryId, s, primaryOn, standbyOn, now, out) {
  const members = [primaryId, s.ha.standby.id];
  let bad = false;
  if (primaryOn && standbyOn) {
    for (const id of members) {
      const h = haStatusOf(telemetryOf(id));
      if (h && h.active && (h.state === 'partner-down' || (h.beat && h.beat.reachable === false))) bad = true;
    }
  }
  const c = channel.get(primaryId) || { since: 0, open: false };
  if (bad) {
    if (!c.since) c.since = now;
    if (!c.open && now - c.since >= CHANNEL_TROUBLE_MS) {
      c.open = true;
      emit('ha_trouble', primaryId, { at: now, data: { reason: 'channel' } });
      out.push({ peerId: primaryId, type: 'dhcp_ha_trouble' });
    }
  } else {
    if (c.open) { emit('ha_ok', primaryId, { at: now, data: {} }); out.push({ peerId: primaryId, type: 'dhcp_ha_ok' }); }
    c.since = 0;
    c.open = false;
  }
  channel.set(primaryId, c);
}

function prune(peerId = null, now = Date.now()) {
  const cut = now - RETENTION_DAYS * 24 * 3600 * 1000;
  db().prepare('DELETE FROM dhcp_events WHERE at < ?').run(cut);
  const ids = peerId != null ? [Number(peerId)] : db().prepare('SELECT DISTINCT peer_id FROM dhcp_events').all().map((r) => r.peer_id);
  for (const id of ids) {
    db().prepare('DELETE FROM dhcp_events WHERE peer_id = ? AND id NOT IN (SELECT id FROM dhcp_events WHERE peer_id = ? ORDER BY at DESC, id DESC LIMIT ?)').run(id, id, MAX_EVENTS);
  }
}

function events(peerId, { before = null, limit = 50 } = {}) {
  const lim = Math.min(100, Math.max(1, Number(limit) || 50));
  const rows = db().prepare(`SELECT * FROM dhcp_events WHERE peer_id = ?${before ? ' AND id < ?' : ''} ORDER BY at DESC, id DESC LIMIT ?`)
    .all(...(before ? [Number(peerId), before, lim + 1] : [Number(peerId), lim + 1]));
  return { events: rows.slice(0, lim).map((r) => ({ id: r.id, kind: r.kind, at: iso(r.at), data: json(r.data, {}) || {} })), more: rows.length > lim };
}

/** The lease list of the gateway with names from the settings (reservations) and the network watch. */
function leasesOf(peerId, s, now = Date.now()) {
  const row = db().prepare('SELECT * FROM dhcp_leases WHERE peer_id = ?').get(Number(peerId));
  if (!row) return { at: null, startedAt: null, list: [] };
  const res = new Map(s.reservations.map((r) => [r.mac, r]));
  const sugg = new Map();
  try {
    const ids = homeIds(peerId);
    for (const r of db().prepare(`SELECT mac, name, hostname, guest FROM netwatch_devices WHERE peer_id IN (${ids.map(() => '?').join(',')})`).all(...ids)) {
      if (!sugg.has(r.mac) || r.name) sugg.set(r.mac, r);
    }
  } catch { /* no network watch */ }
  const list = (json(row.data, []) || []).filter((l) => !l.expires || l.expires > now).map((l) => {
    const r = res.get(l.mac);
    const w = sugg.get(l.mac);
    return {
      ip: l.ip, mac: l.mac, hostname: l.hostname || null, expires: iso(l.expires), since: iso(l.cltt),
      reserved: !!r && r.ip === l.ip, name: (r && r.name) || (w && w.name) || null, guest: !!((r && r.guest) || (w && w.guest === 1)),
      new: !!(row.started_at && l.cltt && l.cltt >= row.started_at),
    };
  });
  return { at: iso(row.at), startedAt: iso(row.started_at), list };
}

function platformKind(peerId, tel) {
  try { return require('./gatewayPlatform').platformKind(peerId, tel); } catch { return null; }
}

function leaseCount(peerId, now = Date.now()) {
  try {
    const row = db().prepare('SELECT at, data FROM dhcp_leases WHERE peer_id = ?').get(Number(peerId));
    if (!row) return null;
    return { n: (json(row.data, []) || []).filter((l) => !l.expires || l.expires > now).length, at: iso(row.at) };
  } catch { return null; }
}

/**
 * The section „Ausfallschutz“ of the card: role of this gateway, the members with state, the sync, the
 * candidates (with the reasons why not), the backup button. Never a certificate.
 */
function haView(peerId, tel, now = Date.now()) {
  const id = Number(peerId);
  const g = groupOf(id);
  const home = homeIds(id);
  const capable = caps(tel).includes(HA_CAPABILITY);
  const base = { capable, minGateway: MIN_GATEWAY_HA, port: HA_PORT, homeSize: home.length, role: null, primaryId: null, primaryName: null, configured: false, members: [], candidates: [], backup: null, protected: false, serving: null, sync: null };
  if (!g) return base;
  const d = g.settings;
  const role = d.ha ? (g.members.find((m) => m.id === id) || {}).role || null : (g.primary === id ? 'primary' : null);
  const members = g.members.map((m) => {
    const t = m.id === id ? tel : telemetryOf(m.id);
    const h = haStatusOf(t);
    const c = certOf(m.id);
    const a = alive(m.id);
    return {
      id: m.id, name: gatewayName(m.id), role: m.role, self: m.self, online: a.online, lastSeen: iso(a.lastSeen),
      state: h ? h.state : null, active: !!(h && h.active), serving: h ? h.serving : null, pending: h ? h.pending : null, why: h ? h.why : null,
      partner: h ? h.partner : null, beat: h && h.beat ? { reachable: h.beat.reachable, ok: h.beat.ok, error: h.beat.error, skewS: h.beat.skewS, at: iso(h.beat.at) } : null,
      syncAt: h ? iso(h.syncAt) : null, trouble: h ? h.trouble : null, split: !!(h && h.split),
      certKnown: !!c, certCurrent: !!(c && h && h.certSha256 && h.certSha256 === c.sha256), leases: leaseCount(m.id, now), capable: caps(t).includes(HA_CAPABILITY),
    };
  });
  const candidates = g.primary === id || !d.ha ? home.filter((x) => x !== g.primary).map((x) => {
    const c = haCandidate(g.primary, x, d);
    return { id: c.id, name: c.name, online: c.online, ok: c.ok, reasons: c.reasons, platformReason: c.platformReason, role: (members.find((m) => m.id === x) || {}).role || null };
  }) : [];
  const act = members.filter((m) => m.role !== 'backup');
  // who answers right now: an online member that serves (the one in partner-down first) — never stale telemetry
  const servingM = act.filter((m) => m.online && m.serving === true).sort((x, y) => Number(y.state === 'partner-down') - Number(x.state === 'partner-down'))[0] || null;
  const bothUp = d.ha && act.length === 2 && act.every((m) => m.online && m.active && m.state === 'hot-standby');
  const sb = members.find((m) => m.role === 'standby');
  let sync = null;
  if (d.ha) {
    let state = 'ok';
    if (act.some((m) => m.pending)) state = 'pending';
    else if (act.some((m) => m.trouble || m.split)) state = 'broken';
    else if (act.some((m) => m.state === 'partner-down')) state = 'partner_down';
    else if (act.some((m) => m.state === 'syncing' || m.state === 'waiting' || m.state === 'ready')) state = 'syncing';
    else if (!bothUp) state = 'unknown';
    const pb = members.find((m) => m.role === 'primary');
    sync = { state, at: (sb && sb.syncAt) || null, contactAgeS: sb && sb.partner && Number.isFinite(sb.partner.age) ? sb.partner.age : (pb && pb.partner && Number.isFinite(pb.partner.age) ? pb.partner.age : null),
      skewS: (sb && sb.beat && sb.beat.skewS != null) ? sb.beat.skewS : (pb && pb.beat ? pb.beat.skewS : null) };
  }
  const primaryCaps = haPlatformOk(telemetryOf(g.primary));
  return {
    ...base, role, primaryId: g.primary, primaryName: gatewayName(g.primary), configured: !!d.ha, members, candidates,
    primaryReady: { capable: caps(telemetryOf(g.primary)).includes(HA_CAPABILITY), platform: primaryCaps.ok, platformReason: primaryCaps.reason, on: d.stage === 'on' },
    backup: d.ha ? backupState(g.primary, d, now) : null,
    takeOver: g.primary === id ? takeOverState(id, d) : null,
    protected: !!bothUp,
    serving: servingM ? { id: servingM.id, name: servingM.name, role: servingM.role } : null,
    sync, setupAt: d.ha ? iso(d.ha.at) : null, swappedAt: d.ha && d.ha.swappedAt ? iso(d.ha.swappedAt) : null,
  };
}

/** Everything the card „DHCP“ shows. Addresses only here (admin page). */
function view(peerId) {
  const id = Number(peerId);
  const tel = telemetryOf(id);
  const s = settingsOf(id);
  const st = statusOf(tel);
  const capable = caps(tel).includes(CAPABILITY);
  const version = typeof tel.gateway_version === 'string' ? tel.gateway_version : null;
  const net = s.stage !== 'off' && s.net ? s.net : netOf(tel);
  const homeRows = homeIds(id).map((gid) => {
    const t = gid === id ? tel : telemetryOf(gid);
    return { id: gid, name: gatewayName(gid), stage: settingsOf(gid).stage, capable: caps(t).includes(CAPABILITY), me: gid === id };
  });
  let filter = false;
  try { filter = require('./homeDns').get(id).enabled === true; } catch { filter = false; }
  const p = pools(s, net);
  return {
    capability: CAPABILITY,
    capable,
    supported: capable || versionAtLeast(version, MIN_GATEWAY),
    minGateway: MIN_GATEWAY,
    gateway: { version, platform: platformKind(id, tel), runtime: tel.runtime === 'native' || tel.runtime === 'container' ? tel.runtime : null },
    settings: s,
    net,
    netNow: netOf(tel),
    status: st,
    address: addressState(tel),
    readiness: readiness(id, tel),
    problems: s.rangeStart || s.stage !== 'off' ? problemsOf(s, net) : [],
    pools: p,
    dnsFilter: filter,
    dnsShown: s.ha && s.stage !== 'off' && s.net ? (() => { const x = payloadFor(id, id, s, 'primary').dns; return x.mode === 'router' ? [s.net.router] : (x.mode === 'self' ? [s.net.self] : x.servers); })()
      : (s.dns === 'custom' ? s.dnsServers : (s.dns === 'router' || !filter ? [net ? net.router : null].filter(Boolean) : [net ? net.self : null].filter(Boolean))),
    leases: leasesOf(id, s),
    home: { gateways: homeRows, size: homeRows.length },
    twice: twice(id),
    online: alive(id).online,
    limits: { leaseH: LEASE_H, excludes: MAX_EXCLUDES, reservations: MAX_RESERVATIONS },
    ha: haView(id, tel),
    defaults: { leaseKnownH: DEFAULTS.leaseKnownH, leaseNewH: DEFAULTS.leaseNewH },
  };
}

/** Assistant: range and reservations to start from. */
function suggest(peerId) {
  const id = Number(peerId);
  const tel = telemetryOf(id);
  const s = settingsOf(id);
  const net = s.stage !== 'off' && s.net ? s.net : netOf(tel);
  return { net, range: suggestRange(net), reservations: suggestReservations(id, net) };
}

/** Badge of the gateway list: null while off. */
function badge(peerId, tel) {
  const s = settingsOf(peerId);
  if (s.stage === 'off') return null;
  const st = statusOf(tel || telemetryOf(peerId));
  if (s.stage === 'prepare') return { state: 'prepare' };
  if (!st || !st.state) return { state: 'unknown' };
  if (st.state === 'running') return { state: st.foreign && st.foreign.alarm ? 'foreign' : 'running' };
  if (st.state === 'waiting_foreign') return { state: 'waiting' };
  if (st.state === 'blocked_foreign') return { state: 'foreign' };
  return { state: 'problem' };
}

module.exports = {
  normalizeSettings, patchField, finalize, configPayload, problemsOf, pools, readiness, statusOf, addressState, netOf,
  suggestRange, suggestReservations, suggest, twice, ingest, parseEvent, parseLeases, tick, prune, events, view, badge, leasesOf,
  pushFor, splitPools, settingsOf, roleHolder, _down: down, online: alive,
  // step 4: failover
  endsWith, noteEnded, nobody, nobodyDone,
  groupOf, roleOf, haCandidate, haView, haBlock, haStatusOf, haLive, certOf, parseCert, afterSet, notifyGroup, backupState, activateBackup, takeOverState, takeOver, stillRuns, serving, releaseGone, normHa,
  _channel: channel, _lastHaState: lastHaState,
  DhcpError, HTTP_STATUS, DEFAULTS, MIN_GATEWAY, MIN_GATEWAY_HA, CAPABILITY, HA_CAPABILITY, HA_PORT, BACKUP_AFTER_MS, CHANNEL_TROUBLE_MS, RETENTION_DAYS, MAX_EVENTS, UNREACHABLE_MS, STATES,
};
