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
const KINDS = new Set(['started', 'stopped', 'reconfigured', 'failed', 'invalid', 'foreign', 'foreign_clear', 'no_static', 'refused']);
const STATES = ['idle', 'invalid', 'no_lan', 'guard_unavailable', 'prepared', 'waiting_foreign', 'blocked_foreign', 'starting', 'running', 'failed', 'stopping'];
const SERVICE = ['ready', 'stale', 'missing', 'no_volume'];
const ADDRESS_MODES = ['static', 'dhcp', 'dhcp_client', 'unknown'];

const DEFAULTS = Object.freeze({
  stage: 'off', rangeStart: '', rangeEnd: '', excludes: [], leaseKnownH: 72, leaseNewH: 12, dns: 'auto', dnsServers: [],
  reservations: [], reservationsChecked: false, net: null, gen: 0, stageAt: 0,
});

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
    const inRange = (ip) => v4Int(ip) >= v4Int(s.rangeStart) && v4Int(ip) <= v4Int(s.rangeEnd);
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

/**
 * After a patch: stage changes (prepare needs a ready gateway and valid settings; on only after prepare),
 * the network taken from the gateway when preparing, a new `gen` whenever what the gateway gets changes.
 */
function finalize(peerId, before, after, patch, tel, now = Date.now()) {
  const out = normalizeSettings({ ...after, net: after.net || before.net });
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
  const relevant = (s) => JSON.stringify([s.stage, s.rangeStart, s.rangeEnd, s.excludes, s.leaseKnownH, s.leaseNewH, s.dns, s.dnsServers, s.reservations, s.net]);
  if (out.stage !== 'off' && relevant(out) !== relevant(before)) out.gen = (before.gen || 0) + 1;
  return out;
}

/** features.dhcp of the config pull — only for the gateway with the role, while prepared / on. */
function configPayload(peerId, s) {
  const d = s && s.dhcp ? s.dhcp : null;
  if (!d || d.stage === 'off' || !d.net) return null;
  let dns;
  if (d.dns === 'router') dns = { mode: 'router', servers: [] };
  else if (d.dns === 'custom' && d.dnsServers.length) dns = { mode: 'list', servers: d.dnsServers.slice() };
  else {
    // auto: the DNS filter of this gateway when it runs, else the home router — never both
    let filter = false;
    try { filter = require('./homeDns').get(peerId).enabled === true; } catch { filter = false; }
    dns = { mode: filter ? 'self' : 'router', servers: [] };
  }
  return {
    mode: d.stage, gen: d.gen, subnet: d.net.subnet, router: d.net.router, self: d.net.self,
    range: { start: d.rangeStart, end: d.rangeEnd }, excludes: d.excludes.map((x) => ({ start: x.start, end: x.end })),
    leaseKnownS: d.leaseKnownH * 3600, leaseNewS: d.leaseNewH * 3600, dns,
    reservations: d.reservations.map((r) => ({ mac: r.mac, ip: r.ip, name: r.name || null })),
  };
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
  if (kind === 'down') {
    return { title: T.t(lang, 'push.dhcp.title.down'), body: T.t(lang, ev.reason === 'unreachable' ? 'push.dhcp.body.unreachable' : 'push.dhcp.body.failed', p), facts: [] };
  }
  if (kind === 'no_static') return { title: T.t(lang, 'push.dhcp.title.no_static'), body: T.t(lang, 'push.dhcp.body.no_static', p), facts: [] };
  if (kind === 'invalid') return { title: T.t(lang, 'push.dhcp.title.invalid'), body: T.t(lang, 'push.dhcp.body.invalid', p), facts: [] };
  if (kind === 'ok') return { title: T.t(lang, 'push.dhcp.title.ok'), body: T.t(lang, 'push.dhcp.body.ok', p), facts: [] };
  if (kind === 'started') return { title: T.t(lang, 'push.dhcp.title.started'), body: T.t(lang, 'push.dhcp.body.started', p), facts: [] };
  if (kind === 'stopped') return { title: T.t(lang, 'push.dhcp.title.stopped'), body: T.t(lang, 'push.dhcp.body.stopped', p), facts: [] };
  return null;
}

const ACTIVITY = {
  foreign: { type: 'dhcp_foreign', severity: 'warning', key: 'foreign', msg: (gw) => `Foreign DHCP server in the home network of gateway "${gw}"` },
  foreign_clear: { type: 'dhcp_ok', severity: 'success', key: 'foreign', msg: (gw) => `No foreign DHCP server any more at gateway "${gw}"` },
  down: { type: 'dhcp_down', severity: 'warning', key: 'down', msg: (gw) => `DHCP of gateway "${gw}" not running` },
  up: { type: 'dhcp_ok', severity: 'success', key: 'down', msg: (gw) => `DHCP of gateway "${gw}" runs again` },
  no_static: { type: 'dhcp_no_static', severity: 'warning', key: 'warn', msg: (gw) => `Gateway "${gw}" hands out addresses but has no fixed address` },
  invalid: { type: 'dhcp_invalid', severity: 'warning', key: 'warn', msg: (gw) => `DHCP settings of gateway "${gw}" refused by Kea` },
  started: { type: 'dhcp_started', severity: 'info', key: 'state', msg: (gw) => `Gateway "${gw}" hands out the addresses of the home network` },
  stopped: { type: 'dhcp_stopped', severity: 'info', key: 'state', msg: (gw) => `Gateway "${gw}" stopped handing out addresses` },
};

function emit(kind, peerId, ev) {
  const a = ACTIVITY[kind];
  if (!a) return;
  const pushKind = kind === 'foreign_clear' || kind === 'up' ? 'ok' : (kind === 'foreign' ? 'foreign' : kind);
  try {
    require('./activity').log(a.type, a.msg(gatewayName(peerId) || peerId), {
      source: 'gateway', severity: a.severity,
      details: { peer_id: peerId, home: homeKey(peerId), dhcpKey: a.key, kind, push: pushFor(pushKind, peerId, ev) },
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
      } else if (ev.kind === 'stopped' && ev.data.why === 'off') emit('stopped', id, ev);
      else if (ev.kind === 'no_static') emit('no_static', id, ev);
      else if (ev.kind === 'invalid') emit('invalid', id, ev);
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
  return { accepted, ignored, leases: leases ? leases.list.length : null };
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
    const gone = r.alive !== 1 && seen && now - seen > UNREACHABLE_MS;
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
  return out;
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
    dnsShown: s.dns === 'custom' ? s.dnsServers : (s.dns === 'router' || !filter ? [net ? net.router : null].filter(Boolean) : [net ? net.self : null].filter(Boolean)),
    leases: leasesOf(id, s),
    home: { gateways: homeRows, size: homeRows.length },
    limits: { leaseH: LEASE_H, excludes: MAX_EXCLUDES, reservations: MAX_RESERVATIONS },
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
  suggestRange, suggestReservations, suggest, ingest, parseEvent, parseLeases, tick, prune, events, view, badge, leasesOf,
  pushFor, splitPools, settingsOf, roleHolder, _down: down,
  DhcpError, DEFAULTS, MIN_GATEWAY, CAPABILITY, RETENTION_DAYS, MAX_EVENTS, UNREACHABLE_MS, STATES,
};
