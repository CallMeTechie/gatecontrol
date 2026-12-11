'use strict';

// Haus-Failover — step 5 of the design „Notleitung, DHCP und Haus-Failover“. Contract:
// docs/feature-house-failover.md; gateway side gatecontrol-gateway src/house/ (docs/house-failover.md).
//
// Selected devices of the home network get a floating router address (VRRP) of the gateways instead of the home
// router (DHCP option 3, through their reservation). The gateway that holds the address passes their traffic to the
// home router — and over the backup router (LTE) while its backup line is active. Off by default; ONE floating
// address per home network for now (load balancing with two addresses is step 6).
//
//   settings   gateway_features.settings.house of ONE gateway of the home network (the owner): { stage: off|on|drain,
//              vip, members: [gateway id] (order = priority, the first is the main gateway), devices: [{ mac, ip, name }],
//              allowGuests, limitMb, dayLimitMb, rateKbit, vrid, auth, gen, stageAt, offAt }
//   config     features.house for every member (only while on / draining), features.dhcp.house for the DHCP
//              gateways (only while on), features.dns.ipv4Only for the members (only while on)
//   events     house_role / house_path / house_volume — they come with the backup line's report
//              (services/uplinkFailover.js ingest → onEvent) → notices of the topic "network" (rows house_state,
//              house_router, house_volume)
//   view       the card „Haus-Failover“ of the tab „Notleitung & DHCP“
//   tick       every minute: the fallback ("Haus-Failover ausschalten") ends once every device renewed its lease
//
// Requires: DHCP by GateControl (step 3/4), the backup line on every member (step 1), the self-test `routing` and
// `vip` passed (step 2), a fixed address, the capability `house-failover`, a DNS filter on at least one member.
// The VRRP password and the addresses appear in the admin view and the config pull only — never in notifications.

const crypto = require('node:crypto');
const { getDb } = require('../db/connection');
const logger = require('../utils/logger');

const CAPABILITY = 'house-failover';
// the gateway release with src/house (the capability decides; the version is only the hint "update needed")
const MIN_GATEWAY = '1.58.0';
const STAGES = ['off', 'on', 'drain'];
const PRIOS = [150, 100, 50, 25];
const MAX_MEMBERS = PRIOS.length;
const MAX_DEVICES = 64;
const MB = 1024 * 1024;
const MIN = 60 * 1000;
const SEEN_DAYS = 30;
const LIMIT = { limitMb: [0, 1_000_000, 2048], dayLimitMb: [0, 1_000_000, 300], rateKbit: [0, 1_000_000, 2048] };
const MAC_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;
const AUTH_RE = /^[A-Za-z0-9]{8}$/;
// a hint per device — guessed from name, host name and vendor (never decisive)
const STREAM_RE = /\b(tv|fernseh\w*|chromecast|roku|fire\s?tv|apple\s?tv|shield|playstation|ps[45]|xbox|nintendo|sonos|beamer|receiver|media)\b/i;
const SUGGEST_RE = /(kamera|camera|cam\b|ipcam|gong|klingel|doorbell|door|t[üu]r|smart|zentrale|hub\b|bridge|homematic|ccu|hue|knx|zigbee|shelly|alarm|sensor|rauch|smoke|heizung|thermostat|wallbox)/i;

const DEFAULTS = Object.freeze({ stage: 'off', vip: '', members: [], devices: [], allowGuests: false, limitMb: 2048, dayLimitMb: 300, rateKbit: 2048, vrid: 0, auth: '', gen: 0, stageAt: 0, offAt: 0 });

class HouseError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

function db() { return getDb(); }
function json(s, d = null) { try { return s ? JSON.parse(s) : d; } catch { return d; } }
function iso(ms) { return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null; }
function caps(tel) { return tel && Array.isArray(tel.capabilities) ? tel.capabilities.filter((x) => typeof x === 'string') : []; }
function int(v, min, max, d) { return Number.isInteger(v) && v >= min && v <= max ? v : d; }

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
function parseSubnet(s) {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(typeof s === 'string' ? s.trim() : '');
  if (!m || !parseV4(m[1])) return null;
  const prefix = Number(m[2]);
  if (prefix < 16 || prefix > 29) return null;
  return { network: intV4((v4Int(m[1]) & maskOf(prefix)) >>> 0), prefix };
}
function inNet(ip, net) {
  if (!net || !usableHost(ip)) return false;
  return ((v4Int(ip) & maskOf(net.prefix)) >>> 0) === v4Int(net.network);
}
function edgeOf(ip, net) {
  const host = (v4Int(ip) & ~maskOf(net.prefix)) >>> 0;
  return host === 0 || host === ((~maskOf(net.prefix)) >>> 0);
}
function normMac(v) {
  const s = typeof v === 'string' ? v.trim().toLowerCase().replace(/-/g, ':') : '';
  if (!MAC_RE.test(s) || s === '00:00:00:00:00:00' || s === 'ff:ff:ff:ff:ff:ff') return null;
  return parseInt(s.slice(0, 2), 16) & 1 ? null : s;
}
function text(v, max) {
  if (typeof v !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, '').trim().slice(0, max);
  return s || null;
}

// ─── Settings ──────────────────────────────────────────────────────────

function normDevice(x) {
  if (!x || typeof x !== 'object') return null;
  const mac = normMac(x.mac);
  const ip = usableHost(x.ip) ? x.ip.trim() : '';
  if (!mac || !ip) return null;
  return { mac, ip, name: text(x.name, 60) };
}

function normalizeSettings(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const members = [...new Set((Array.isArray(r.members) ? r.members : []).filter((x) => Number.isSafeInteger(x) && x > 0))].slice(0, MAX_MEMBERS);
  const devices = [];
  const macs = new Set();
  for (const x of Array.isArray(r.devices) ? r.devices : []) {
    const d = normDevice(x);
    if (!d || macs.has(d.mac) || devices.length >= MAX_DEVICES) continue;
    macs.add(d.mac);
    devices.push(d);
  }
  const vip = usableHost(r.vip) ? r.vip.trim() : '';
  const ts = (v) => (Number.isSafeInteger(v) && v > 0 ? v : 0);
  const stage = STAGES.includes(r.stage) && vip && members.length ? r.stage : 'off';
  return {
    stage,
    vip,
    members,
    devices,
    allowGuests: r.allowGuests === true,
    limitMb: int(r.limitMb, LIMIT.limitMb[0], LIMIT.limitMb[1], LIMIT.limitMb[2]),
    dayLimitMb: int(r.dayLimitMb, LIMIT.dayLimitMb[0], LIMIT.dayLimitMb[1], LIMIT.dayLimitMb[2]),
    rateKbit: int(r.rateKbit, LIMIT.rateKbit[0], LIMIT.rateKbit[1], LIMIT.rateKbit[2]),
    vrid: int(r.vrid, 1, 255, 0),
    auth: typeof r.auth === 'string' && AUTH_RE.test(r.auth) ? r.auth : '',
    gen: ts(r.gen),
    stageAt: ts(r.stageAt),
    offAt: ts(r.offAt),
  };
}

// ─── Home network, gateways ────────────────────────────────────────────

function homeIds(peerId) {
  try { return require('./homeNetwork').homeOf(peerId); } catch { return [Number(peerId)]; }
}
function homeKey(peerId) { return homeIds(peerId).slice().sort((a, b) => a - b)[0]; }
function featuresOf(peerId) {
  try { return require('./gatewayFeatures').get(peerId); } catch { return null; }
}
function settingsOf(peerId) { const f = featuresOf(peerId); return f && f.house ? f.house : normalizeSettings(null); }
function telemetryOf(peerId) {
  try {
    const r = db().prepare('SELECT last_health FROM gateway_meta WHERE peer_id = ?').get(Number(peerId));
    const h = json(r && r.last_health, {}) || {};
    return h.telemetry && typeof h.telemetry === 'object' ? h.telemetry : {};
  } catch { return {}; }
}
function gatewayName(peerId) {
  try { const r = db().prepare('SELECT name FROM peers WHERE id = ?').get(Number(peerId)); return r ? r.name : null; } catch { return null; }
}
function placeName(peerId) {
  try {
    const loc = require('./gatewayLocations').get(Number(peerId));
    if (loc && loc.name) return String(loc.name).slice(0, 60);
  } catch { /* no locations */ }
  return gatewayName(peerId) || `#${peerId}`;
}
function dhcp() { return require('./homeDhcp'); }

/**
 * Online = `alive` OR a fresh heartbeat within the outage threshold (gateway_down_threshold_s) — after an outage the
 * pool failback keeps `alive` at 0 for its cooldown although the gateway reports again (lesson of step 4).
 */
function online(peerId) {
  try { return dhcp().online(peerId); } catch { return { online: false, lastSeen: 0 }; }
}

/** The house failover of the home network of `peerId` → { owner, settings } | null (configured = a vip or members) */
function houseOf(peerId) {
  let fallback = null;
  for (const id of homeIds(peerId)) {
    const s = settingsOf(id);
    if (s.stage !== 'off') return { owner: id, settings: s };
    if (!fallback && (s.vip || s.members.length || s.devices.length)) fallback = { owner: id, settings: s };
  }
  return fallback;
}

/** The DHCP of the home network (step 3/4) → { primary, settings, members } | null */
function dhcpGroup(peerId) {
  try { return dhcp().groupOf(peerId); } catch { return null; }
}

function filterOn(peerId) {
  try { return require('./homeDns').get(peerId).enabled === true; } catch { return false; }
}
function uplinkOn(peerId) {
  try { return require('./uplinkFailover').settingsOf(peerId).enabled === true; } catch { return false; }
}

// ─── Candidates ────────────────────────────────────────────────────────

/** Can gateway `id` hold the router address? → { id, name, ok, reasons: [code], online, self, filter } */
function candidate(id, net) {
  const tel = telemetryOf(id);
  const reasons = [];
  if (!caps(tel).includes(CAPABILITY)) reasons.push('not_capable');
  const pc = tel.platformCheck && typeof tel.platformCheck === 'object' ? tel.platformCheck : {};
  if (!pc.routing || pc.routing.ok !== true) reasons.push('no_routing');
  if (!pc.vip || pc.vip.ok !== true) reasons.push('no_vip');
  let addr = null;
  try { addr = dhcp().addressState(tel); } catch { addr = null; }
  if (!addr || addr.ok !== true) reasons.push('no_static');
  if (!uplinkOn(id)) reasons.push('no_uplink');
  let n = null;
  try { n = dhcp().netOf(tel); } catch { n = null; }
  if (!n) reasons.push('no_net');
  else if (net && (n.subnet !== net.subnet || n.router !== net.router)) reasons.push('other_net');
  return { id: Number(id), name: gatewayName(id), ok: !reasons.length, reasons, online: online(id).online, self: n ? n.self : null, filter: filterOn(id),
    platform: { routing: pc.routing ? (pc.routing.ok === true ? 'ok' : (pc.routing.ok === false ? 'no' : 'untestable')) : 'unknown', vip: pc.vip ? (pc.vip.ok === true ? 'ok' : (pc.vip.ok === false ? 'no' : 'untestable')) : 'unknown',
      routingReason: pc.routing && typeof pc.routing.reason === 'string' ? pc.routing.reason.slice(0, 32) : null, vipReason: pc.vip && typeof pc.vip.reason === 'string' ? pc.vip.reason.slice(0, 32) : null } };
}

/** The DHCP network of the home: { subnet, router, net: { network, prefix }, range, reservations, dhcpOn, primary } */
function homeNet(peerId) {
  const g = dhcpGroup(peerId);
  if (!g || !g.settings || !g.settings.net) return null;
  const s = g.settings;
  const net = parseSubnet(s.net.subnet);
  if (!net) return null;
  return { subnet: s.net.subnet, router: s.net.router, net, range: { start: s.rangeStart, end: s.rangeEnd }, reservations: s.reservations || [], dhcpOn: s.stage === 'on',
    primary: g.primary, members: g.members, ha: !!s.ha, leaseKnownH: s.leaseKnownH, dnsServers: s.dns === 'custom' ? s.dnsServers : [] };
}

/** Network watch devices of the home network, newest first per MAC → Map(mac → row) */
function watchDevices(peerId) {
  const ids = homeIds(peerId);
  let rows = [];
  try { rows = db().prepare(`SELECT * FROM netwatch_devices WHERE peer_id IN (${ids.map(() => '?').join(',')}) ORDER BY last_seen DESC`).all(...ids); } catch { rows = []; }
  const out = new Map();
  for (const r of rows) {
    const mac = normMac(r.mac);
    if (!mac) continue;
    const cur = out.get(mac);
    if (!cur) out.set(mac, { ...r, mac, guest: r.guest === 1, name: r.name || null });
    else {
      if (!cur.name && r.name) cur.name = r.name;
      if (r.guest === 1) cur.guest = true;
    }
  }
  return out;
}

/** Leases of the DHCP gateways (step 3/4) → Map(mac → { ip, cltt }) */
function leaseMap(n) {
  const out = new Map();
  if (!n) return out;
  const ids = (n.members || []).map((m) => m.id);
  if (!ids.length) return out;
  let rows = [];
  try { rows = db().prepare(`SELECT data FROM dhcp_leases WHERE peer_id IN (${ids.map(() => '?').join(',')})`).all(...ids); } catch { rows = []; }
  for (const r of rows) {
    for (const l of json(r.data, []) || []) {
      const mac = normMac(l && l.mac);
      if (!mac || !usableHost(l.ip)) continue;
      const cur = out.get(mac);
      if (!cur || (Number(l.cltt) || 0) > cur.cltt) out.set(mac, { ip: l.ip, cltt: Number(l.cltt) || 0 });
    }
  }
  return out;
}

/** Every address of the home network that is in use → Map(ip → why) */
function takenAddresses(peerId, n, now = Date.now()) {
  const out = new Map();
  if (!n) return out;
  const put = (ip, why) => { if (usableHost(ip) && !out.has(ip)) out.set(ip, why); };
  put(n.router, 'router');
  for (const id of homeIds(peerId)) {
    const tel = telemetryOf(id);
    if (typeof tel.lan_ip === 'string') put(tel.lan_ip.trim(), 'gateway');
  }
  for (const r of n.reservations) put(r.ip, 'reservation');
  for (const ip of n.dnsServers) put(ip, 'dns');
  for (const [, l] of leaseMap(n)) put(l.ip, 'lease');
  const cutoff = now - SEEN_DAYS * 24 * 3600 * 1000;
  for (const [, d] of watchDevices(peerId)) if (d.ip && Number(d.last_seen) >= cutoff) put(String(d.ip).trim(), 'device');
  return out;
}

/**
 * The router address against the home network → [code] (empty = fine). `own`: the address the house failover already
 * uses — the network watch sees it on the gateway holding it, that does not make it taken.
 */
function vipProblems(vip, peerId, n, now = Date.now(), own = null) {
  if (!vip) return ['vip_required'];
  if (!n) return ['dhcp_needed'];
  if (!usableHost(vip) || !inNet(vip, n.net)) return ['vip_outside'];
  if (edgeOf(vip, n.net)) return ['vip_outside'];
  const out = [];
  if (n.range.start && n.range.end && v4Int(vip) >= v4Int(n.range.start) && v4Int(vip) <= v4Int(n.range.end)) out.push('vip_in_range');
  const why = takenAddresses(peerId, n, now).get(vip);
  if (why && !(own && vip === own && why === 'device')) out.push('vip_taken');
  return out;
}

/** A free router address: from the top of the network down, outside the DHCP range, not in use. */
function suggestVip(peerId, n, now = Date.now()) {
  if (!n) return null;
  const taken = takenAddresses(peerId, n, now);
  const base = v4Int(n.net.network);
  const last = (base | (~maskOf(n.net.prefix) >>> 0)) >>> 0;
  const inRange = (x) => n.range.start && n.range.end && x >= v4Int(n.range.start) && x <= v4Int(n.range.end);
  for (let x = last - 1; x > base && x >= last - 254; x--) {
    const ip = intV4(x >>> 0);
    if (!taken.has(ip) && !inRange(x)) return ip;
  }
  return null;
}

// ─── Patch, finalize ───────────────────────────────────────────────────

const FIELDS = ['vip', 'members', 'devices', 'allowGuests', 'limitMb', 'dayLimitMb', 'rateKbit'];

/** PUT …/house → a checked patch; throws HouseError('invalid') */
function parsePatch(body) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  if (!b) throw new HouseError('invalid', 'invalid body');
  const out = {};
  for (const k of Object.keys(b)) if (!FIELDS.includes(k)) throw new HouseError('invalid', `house.${k}: unknown`);
  if (b.vip !== undefined) {
    const s = typeof b.vip === 'string' ? b.vip.trim() : null;
    if (s === null || (s !== '' && !usableHost(s))) throw new HouseError('invalid', 'house.vip: an IPv4 address');
    out.vip = s;
  }
  if (b.members !== undefined) {
    if (!Array.isArray(b.members) || b.members.length > MAX_MEMBERS || !b.members.every((x) => Number.isSafeInteger(Number(x)) && Number(x) > 0)) throw new HouseError('invalid', `house.members: up to ${MAX_MEMBERS} gateway ids`);
    const m = b.members.map(Number);
    if (new Set(m).size !== m.length) throw new HouseError('invalid', 'house.members: a gateway twice');
    out.members = m;
  }
  if (b.devices !== undefined) {
    if (!Array.isArray(b.devices) || b.devices.length > MAX_DEVICES) throw new HouseError('invalid', `house.devices: up to ${MAX_DEVICES} devices (MAC)`);
    const macs = b.devices.map((x) => normMac(typeof x === 'string' ? x : (x && x.mac)));
    if (macs.some((x) => !x)) throw new HouseError('invalid', 'house.devices: MAC addresses');
    if (new Set(macs).size !== macs.length) throw new HouseError('invalid', 'house.devices: a device twice');
    out.devices = macs;
  }
  if (b.allowGuests !== undefined) {
    if (typeof b.allowGuests !== 'boolean') throw new HouseError('invalid', 'house.allowGuests: true or false');
    out.allowGuests = b.allowGuests;
  }
  for (const k of ['limitMb', 'dayLimitMb', 'rateKbit']) {
    if (b[k] === undefined) continue;
    const [min, max] = LIMIT[k];
    if (!Number.isInteger(b[k]) || b[k] < min || b[k] > max) throw new HouseError('invalid', `house.${k}: ${min} … ${max}`);
    out[k] = b[k];
  }
  if (!Object.keys(out).length) throw new HouseError('invalid', 'nothing to change');
  return out;
}

/** The selected devices (MACs) → [{ mac, ip, name }] from reservations, leases and the network watch; HouseError on a bad one */
function resolveDevices(peerId, macs, n, allowGuests, vip) {
  const watch = watchDevices(peerId);
  const res = new Map((n ? n.reservations : []).map((r) => [r.mac, r]));
  const leases = leaseMap(n);
  const gwIps = new Set(homeIds(peerId).map((id) => telemetryOf(id).lan_ip).filter(Boolean));
  const used = new Set();
  return macs.map((mac) => {
    const w = watch.get(mac);
    const r = res.get(mac);
    if (!w && !r) throw new HouseError('device_unknown', `house.devices: ${mac} is not a device of this home network`);
    if (((w && w.guest) || (r && r.guest)) && !allowGuests) throw new HouseError('guest_device', `house.devices: ${mac} is a guest device`);
    const ip = (r && r.ip) || (leases.get(mac) || {}).ip || (w && w.ip ? String(w.ip).trim() : '');
    if (!n || !inNet(ip, n.net) || edgeOf(ip, n.net) || ip === n.router || ip === vip || gwIps.has(ip)) throw new HouseError('device_address', `house.devices: ${mac} has no usable address in the home network`);
    if (used.has(ip)) throw new HouseError('device_address', `house.devices: two devices share ${ip}`);
    used.add(ip);
    return { mac, ip, name: text((r && r.name) || (w && (w.name || w.hostname)) || null, 60) };
  });
}

function newAuth() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  // crypto.randomInt: gleichverteilt (kein Modulo-Versatz auf Zufallsbytes)
  let out = '';
  for (let i = 0; i < 8; i++) out += abc[crypto.randomInt(0, abc.length)];
  return out;
}

/** VRID of the home: 10 … 49 — outside the range Scan-Egress uses (51 … 250). */
function vridFor(peerId) { return 10 + (homeKey(peerId) % 40); }

/** Readiness for "Einschalten" → { ok, items: { dhcp, vip, members, devices, dnsFilter }, problems: [code] } */
function readiness(peerId, s, n, now = Date.now()) {
  const problems = [];
  if (!n || !n.dhcpOn) problems.push('dhcp_needed');
  const vp = vipProblems(s.vip, peerId, n, now, s.vip).filter((c) => c !== 'dhcp_needed');
  problems.push(...vp);
  if (!s.members.length) problems.push('members_required');
  const cands = s.members.map((id) => candidate(id, n));
  for (const c of cands) if (!c.ok) { problems.push('member_not_ready'); break; }
  if (!s.devices.length) problems.push('devices_required');
  if (!cands.some((c) => c.filter)) problems.push('dns_filter_needed');
  return { ok: !problems.length, problems: [...new Set(problems)], members: cands };
}

function owners(peerId) {
  const h = houseOf(peerId);
  return h ? h.owner : Number(peerId);
}

function write(owner, house, meta, why) {
  require('./gatewayFeatures').writeHouse(owner, house, { ...meta, why });
}

/** Tell every gateway whose config changes: members (old and new), the DHCP gateways, the DNS filters. */
function notifyAll(peerId, before, after) {
  const ids = new Set();
  for (const s of [before, after]) for (const id of (s && s.members) || []) ids.add(id);
  const g = dhcpGroup(peerId);
  if (g) for (const m of g.members) ids.add(m.id);
  for (const id of ids) {
    try { require('./gatewayFeatures').notifyGateway(id); } catch { /* next poll */ }
  }
  return [...ids];
}

/**
 * PUT …/house: store the settings (on the owner of the home network). While on, the change applies at once: the
 * address and the members must stay valid, the gateways and the DHCP get it with the next pull.
 */
function save(peerId, body, meta = {}, now = Date.now()) {
  const patch = parsePatch(body);
  const owner = owners(peerId);
  const before = settingsOf(owner);
  const n = homeNet(peerId);
  const next = { ...before, ...patch };
  const home = homeIds(peerId);
  if (patch.members) {
    for (const id of patch.members) if (!home.includes(id)) throw new HouseError('not_in_home', `gateway ${id} is not in this home network`);
  }
  if (patch.devices) next.devices = resolveDevices(peerId, patch.devices, n, next.allowGuests, next.vip);
  else if (patch.allowGuests === false || patch.vip !== undefined) next.devices = resolveDevices(peerId, before.devices.map((d) => d.mac), n, next.allowGuests, next.vip);
  if (patch.vip) {
    const vp = vipProblems(patch.vip, peerId, n, now, before.vip);
    if (vp.length) throw new HouseError(vp[0], `house.vip: ${vp[0]}`);
  }
  if (before.stage !== 'off') {
    if (!next.vip) throw new HouseError('vip_required', 'the router address is needed while the house failover is on');
    if (!next.members.length) throw new HouseError('members_required', 'at least one gateway must hold the router address');
    for (const id of next.members) {
      const c = candidate(id, n);
      // a member that already holds the address keeps its place while offline
      if (!c.ok && !(before.members.includes(id) && c.reasons.every((r) => ['no_static', 'no_net'].includes(r)))) throw new HouseError('member_not_ready', `gateway "${c.name || id}" cannot hold the router address: ${c.reasons[0]}`);
    }
    if (!next.devices.length) throw new HouseError('devices_required', 'at least one device');
  }
  const out = normalizeSettings({ ...next, gen: (before.gen || 0) + 1 });
  write(owner, out, meta, 'house');
  notifyAll(peerId, before, out);
  return out;
}

/** „Einschalten“ */
function enable(peerId, meta = {}, now = Date.now()) {
  const owner = owners(peerId);
  const s = settingsOf(owner);
  if (s.stage === 'on') return s;
  const n = homeNet(peerId);
  const r = readiness(peerId, s, n, now);
  if (!r.ok) throw new HouseError(r.problems[0], `the house failover cannot be switched on: ${r.problems[0]}`);
  // devices again against the network as it is now (addresses from reservations/leases)
  const devices = resolveDevices(peerId, s.devices.map((d) => d.mac), n, s.allowGuests, s.vip);
  const out = normalizeSettings({ ...s, devices, stage: 'on', stageAt: now, offAt: 0, gen: (s.gen || 0) + 1, vrid: s.vrid || vridFor(peerId), auth: s.auth || newAuth() });
  write(owner, out, meta, 'house on');
  notifyAll(peerId, s, out);
  homeState.delete(homeKey(peerId));
  return out;
}

/**
 * „Haus-Failover ausschalten“ (the fallback): every device gets the home router again over DHCP — at its next lease
 * renewal. Until then the router address stays (stage drain); tick() ends it once every device renewed (or after the
 * lease time of known devices). `now: true` ends it at once.
 */
function disable(peerId, { force = false } = {}, meta = {}, now = Date.now()) {
  const owner = owners(peerId);
  const s = settingsOf(owner);
  if (s.stage === 'off') return s;
  const stage = force ? 'off' : 'drain';
  const out = normalizeSettings({ ...s, stage, stageAt: now, offAt: s.stage === 'drain' ? s.offAt : now, gen: (s.gen || 0) + 1 });
  write(owner, out, meta, stage === 'off' ? 'house off' : 'house fallback');
  notifyAll(peerId, s, out);
  return out;
}

/** The fallback: which devices already got the home router (renewed their lease after offAt)? */
function drainState(peerId, s, n, now = Date.now()) {
  if (s.stage !== 'drain') return null;
  const leases = leaseMap(n);
  const done = s.devices.filter((d) => { const l = leases.get(d.mac); return l && l.cltt >= s.offAt; }).map((d) => d.mac);
  const maxMs = ((n && n.leaseKnownH) || 72) * 3600 * 1000;
  return { renewed: done.length, total: s.devices.length, done, since: iso(s.offAt), until: iso(s.offAt + maxMs), finished: done.length >= s.devices.length || now - s.offAt >= maxMs };
}

/** Every minute: a finished fallback switches the house failover off for good. */
function tick(now = Date.now()) {
  const out = [];
  let rows = [];
  try { rows = db().prepare('SELECT peer_id, settings FROM gateway_features').all(); } catch { return out; }
  for (const r of rows) {
    const s = normalizeSettings((json(r.settings, {}) || {}).house);
    if (s.stage !== 'drain') continue;
    const st = drainState(r.peer_id, s, homeNet(r.peer_id), now);
    if (st && st.finished) {
      const next = normalizeSettings({ ...s, stage: 'off', stageAt: now, gen: (s.gen || 0) + 1 });
      try {
        write(r.peer_id, next, {}, 'house fallback finished');
        notifyAll(r.peer_id, s, next);
        out.push(r.peer_id);
      } catch (e) { logger.warn({ err: e.message }, 'house: fallback not finished'); }
    }
  }
  return out;
}

// ─── Config pull ───────────────────────────────────────────────────────

/** features.house of gateway `peerId` — only for a member while on / draining. */
function configPayload(peerId) {
  const id = Number(peerId);
  const h = houseOf(id);
  if (!h || h.settings.stage === 'off') return null;
  const s = h.settings;
  const idx = s.members.indexOf(id);
  if (idx < 0 || !s.vrid || !s.auth) return null;
  const n = homeNet(id);
  if (!n) return null;
  const peers = s.members.filter((m) => m !== id).map((m) => { try { const x = dhcp().netOf(telemetryOf(m)); return x ? x.self : null; } catch { return null; } }).filter(usableHost);
  return {
    enabled: true, mode: s.stage === 'drain' ? 'drain' : 'on', gen: s.gen, vip: s.vip, prefix: n.net.prefix, vrid: s.vrid, priority: PRIOS[idx] || 25,
    peers, auth: s.auth, router: n.router, devices: s.devices.map((d) => d.ip), limitMb: s.limitMb, dayLimitMb: s.dayLimitMb, rateKbit: s.rateKbit,
  };
}

/** features.dhcp.house for the DHCP gateways (homeDhcp.payloadFor) — only while on: { router, dns, devices } */
function dhcpPart(peerId) {
  const h = houseOf(peerId);
  if (!h || h.settings.stage !== 'on') return null;
  const s = h.settings;
  // DNS: only the DNS filters of the gateways with the router address (never the home router) — they answer "IPv4 only"
  const dns = s.members.filter(filterOn).map((m) => { try { const x = dhcp().netOf(telemetryOf(m)); return x ? x.self : null; } catch { return null; } }).filter(usableHost).slice(0, 2);
  return { router: s.vip, dns, devices: s.devices.map((d) => ({ mac: d.mac, ip: d.ip })) };
}

/** features.dns.ipv4Only for a member while on: the devices' MACs (no AAAA answers for them) */
function ipv4OnlyFor(peerId) {
  const h = houseOf(peerId);
  if (!h || h.settings.stage !== 'on' || !h.settings.members.includes(Number(peerId))) return [];
  return h.settings.devices.map((d) => d.mac).sort();
}

// ─── Status from the heartbeats ────────────────────────────────────────

function houseTel(tel) {
  const x = tel && tel.house && typeof tel.house === 'object' ? tel.house : null;
  if (!x) return null;
  const n = (v) => (Number.isFinite(v) ? v : null);
  const code = (v) => (typeof v === 'string' && /^[a-z_]{1,32}$/.test(v) ? v : null);
  return {
    enabled: x.enabled === true, mode: ['off', 'on', 'drain'].includes(x.mode) ? x.mode : 'off', gen: n(x.gen) || 0,
    state: ['off', 'unsupported', 'error', 'active'].includes(x.state) ? x.state : 'off',
    role: ['starting', 'master', 'backup', 'fault'].includes(x.role) ? x.role : null, holds: x.holds === true,
    roleSince: n(x.roleSince), path: x.path === 'lte' || x.path === 'lan' ? x.path : null, pathSince: n(x.pathSince), exhausted: x.exhausted === true,
    devBytes: (Array.isArray(x.devBytes) ? x.devBytes : []).slice(0, MAX_DEVICES).map((v) => (Number.isFinite(v) && v >= 0 ? v : 0)),
    bytes: { today: n(x.bytes && x.bytes.today) || 0, month: n(x.bytes && x.bytes.month) || 0 },
    limitBytes: n(x.limitBytes) || 0, dayLimitBytes: n(x.dayLimitBytes) || 0,
    keepalived: { running: !!(x.keepalived && x.keepalived.running), restarts: n(x.keepalived && x.keepalived.restarts) || 0 },
    hints: (Array.isArray(x.hints) ? x.hints : []).map(code).filter(Boolean).slice(0, 8),
    problem: typeof x.problem === 'string' ? (/^[a-z_]{1,32}$/.test(x.problem) ? x.problem : 'error') : null,
  };
}

/** Who holds the address, which way the devices go — from online members only. */
function status(s) {
  const members = s.members.map((id, i) => {
    const tel = telemetryOf(id);
    const h = houseTel(tel);
    const on = online(id);
    return { id, name: gatewayName(id), priority: PRIOS[i] || 25, main: i === 0, online: on.online, lastSeen: iso(on.lastSeen),
      state: h ? h.state : null, role: h && on.online ? h.role : null, holds: !!(h && on.online && h.holds), path: h ? h.path : null, pathSince: iso(h && h.pathSince),
      exhausted: !!(h && h.exhausted), keepalived: h ? h.keepalived.running : false, hints: h ? h.hints : [], problem: h ? h.problem : null, gen: h ? h.gen : 0,
      bytes: h ? h.bytes : { today: 0, month: 0 }, devBytes: h ? h.devBytes : [], limitBytes: h ? h.limitBytes : 0, dayLimitBytes: h ? h.dayLimitBytes : 0,
      capable: caps(tel).includes(CAPABILITY) };
  });
  const holders = members.filter((m) => m.holds);
  const holder = holders[0] || null;
  // bytes over LTE: summed over the members (each counts what it forwarded)
  const today = members.reduce((a, m) => a + m.bytes.today, 0);
  const month = members.reduce((a, m) => a + m.bytes.month, 0);
  const perDevice = s.devices.map((_, i) => members.reduce((a, m) => a + (m.devBytes[i] || 0), 0));
  return {
    members, holder: holder ? { id: holder.id, name: holder.name } : null, split: holders.length > 1,
    path: holder ? holder.path : null, pathSince: holder ? holder.pathSince : null,
    bytes: { today, month }, perDevice, limitBytes: s.limitMb * MB, dayLimitBytes: s.dayLimitMb * MB, exhausted: members.some((m) => m.exhausted),
    allOffline: s.members.length > 0 && members.every((m) => !m.online),
  };
}

// ─── Events (with the backup line's report) and notices ────────────────

const ROLES = ['master', 'backup', 'fault', 'off'];
function parseEvent(e, out) {
  if (e.kind === 'house_role') {
    if (!ROLES.includes(e.role)) return null;
    out.role = e.role;
    out.was = ROLES.includes(e.was) ? e.was : null;
    out.path = e.path === 'lte' || e.path === 'lan' ? e.path : null;
    return out;
  }
  if (e.kind === 'house_path') {
    if (e.path !== 'lte' && e.path !== 'lan') return null;
    out.path = e.path;
    out.master = e.master === true;
    return out;
  }
  if (e.kind === 'house_volume') {
    if (e.level !== 'warn' && e.level !== 'exhausted') return null;
    out.level = e.level;
    out.period = e.period === 'day' ? 'day' : 'month';
    const n = (v) => (Number.isSafeInteger(v) && v >= 0 && v <= 1e15 ? v : 0);
    out.bytes = n(e.bytes);
    out.limitBytes = n(e.limitBytes);
    return out;
  }
  return null;
}

/** Per home network: the path the notices told, the holder — rebuilt from the stored rows after a restart. */
const homeState = new Map();
function stateOf(s, home) {
  let st = homeState.get(home);
  if (st) return st;
  st = { path: 'lan', holder: null, since: null };
  try {
    const ids = s.members.length ? s.members : [home];
    const rows = db().prepare(`SELECT peer_id, kind, at, data FROM uplink_events WHERE peer_id IN (${ids.map(() => '?').join(',')}) AND kind IN ('house_role', 'house_path') ORDER BY at, id`).all(...ids);
    for (const r of rows) {
      const d = json(r.data, {}) || {};
      if (r.kind === 'house_role') {
        if (d.role === 'master') { st.holder = r.peer_id; if (d.path) st.path = d.path; } else if (st.holder === r.peer_id) st.holder = null;
      } else if (r.kind === 'house_path' && (d.master || st.holder === r.peer_id)) { st.path = d.path; st.since = r.at; }
    }
  } catch { /* fresh */ }
  homeState.set(home, st);
  return st;
}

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

/** Title, text and facts (≤ 6) — never an address. */
function pushFor(kind, peerId, ev, s) {
  const T = txt();
  const lang = T.serverLang();
  const place = placeName(peerId);
  const gw = gatewayName(peerId) || `#${peerId}`;
  const f = (key, value) => (value == null || value === '' ? null : { label: T.t(lang, 'push.house.fact.' + key), value: String(value) });
  const n = s ? s.devices.length : 0;
  if (kind === 'lte') {
    const st = s ? status(s) : null;
    return {
      title: T.t(lang, 'push.house.title.lte'),
      body: T.t(lang, 'push.house.body.lte', { place, gateway: gw, n: String(n) }),
      facts: [f('devices', String(n)), f('gateway', gw), f('since', fmtClock(ev.at, lang)),
        st && s.limitMb ? f('volume', T.t(lang, 'push.house.volume_of', { used: fmtMb(st.bytes.month, lang), limit: fmtMb(s.limitMb * MB, lang) })) : null].filter(Boolean),
    };
  }
  if (kind === 'normal') {
    const minutes = String(Math.max(1, Math.round((ev.at - (ev.since || ev.at)) / MIN)));
    return {
      title: T.t(lang, 'push.house.title.normal'),
      body: T.t(lang, 'push.house.body.normal', { place, minutes }),
      facts: [f('duration', T.t(lang, 'push.house.minutes', { n: minutes }))].filter(Boolean),
    };
  }
  if (kind === 'router') {
    const prev = ev.prev ? (gatewayName(ev.prev) || `#${ev.prev}`) : '—';
    return {
      title: T.t(lang, 'push.house.title.router', { gateway: gw }),
      body: T.t(lang, 'push.house.body.router', { place, gateway: gw, prev }),
      facts: [f('gateway', gw), f('prev', prev), f('since', fmtClock(ev.at, lang))].filter(Boolean),
    };
  }
  if (kind === 'volume') {
    const level = ev.level === 'exhausted' ? 'exhausted' : 'warn';
    return {
      title: T.t(lang, 'push.house.title.volume_' + level),
      body: T.t(lang, `push.house.body.volume_${level}_${ev.period === 'day' ? 'day' : 'month'}`, { place, used: fmtMb(ev.bytes, lang), limit: fmtMb(ev.limitBytes, lang) }),
      facts: [f('volume', T.t(lang, 'push.house.volume_of', { used: fmtMb(ev.bytes, lang), limit: fmtMb(ev.limitBytes, lang) }))].filter(Boolean),
    };
  }
  return null;
}

const ACTIVITY = {
  lte: { type: 'house_lte', severity: 'warning', msg: (gw) => `House failover active over LTE (router address at gateway "${gw}")` },
  normal: { type: 'house_normal', severity: 'success', msg: (gw) => `House failover back to normal (gateway "${gw}")` },
  router: { type: 'house_router', severity: 'warning', msg: (gw) => `Router address of the house failover moved to gateway "${gw}"` },
  volume: { type: 'house_volume', severity: 'warning', msg: (gw) => `Data volume of the devices over LTE (gateway "${gw}")` },
};

function emit(kind, peerId, ev, s) {
  const a = ACTIVITY[kind];
  if (!a) return;
  try {
    require('./activity').log(a.type, a.msg(gatewayName(peerId) || peerId), {
      source: 'gateway', severity: a.severity,
      details: { peer_id: peerId, home: homeKey(peerId), kind, push: pushFor(kind, peerId, ev, s) },
    });
  } catch (e) { logger.warn({ err: e.message, kind }, 'house: notice not written'); }
}

function pathChange(st, peerId, path, at, s) {
  if (path === 'lte' && st.path !== 'lte') {
    st.path = 'lte';
    st.since = at;
    emit('lte', peerId, { at }, s);
  } else if (path === 'lan' && st.path === 'lte') {
    const since = st.since;
    st.path = 'lan';
    st.since = at;
    emit('normal', peerId, { at, since }, s);
  }
}

/**
 * An event of a gateway (stored as a row by uplinkFailover.ingest). Notices: „Haus-Failover aktiv über LTE“ when the
 * holder of the address switches to LTE, „wieder normal“ when it is back, „Router-Adresse gewechselt zu …“ when
 * another member holds the address. Only for members of an active house failover of the home network.
 */
function onEvent(peerId, ev) {
  const id = Number(peerId);
  const h = houseOf(id);
  if (!h || h.settings.stage === 'off' || !h.settings.members.includes(id)) return;
  const s = h.settings;
  const st = stateOf(s, homeKey(id));
  if (ev.kind === 'house_role') {
    if (ev.role === 'master') {
      const prev = st.holder;
      st.holder = id;
      if (prev && prev !== id) emit('router', id, { at: ev.at, prev }, s);
      if (ev.path) pathChange(st, id, ev.path, ev.at, s);
    } else if (st.holder === id) st.holder = null;
  } else if (ev.kind === 'house_path') {
    if (ev.master || st.holder === id || (!st.holder && (houseTel(telemetryOf(id)) || {}).holds)) {
      if (!st.holder) st.holder = id;
      pathChange(st, id, ev.path, ev.at, s);
    }
  } else if (ev.kind === 'house_volume') {
    emit('volume', id, ev, s);
  }
  try { require('./eventBus').publish('house', { peer_id: id }); } catch { /* best-effort */ }
}

// ─── The card ──────────────────────────────────────────────────────────

function versionAtLeast(v, min) {
  const a = String(v || '').split('.').map((x) => parseInt(x, 10) || 0);
  const b = min.split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((a[i] || 0) !== b[i]) return (a[i] || 0) > b[i]; }
  return true;
}

function deviceHint(w) {
  const t = `${(w && w.name) || ''} ${(w && w.hostname) || ''} ${(w && w.vendor) || ''}`;
  if (STREAM_RE.test(t)) return 'stream';
  return null;
}

/** Everything the card shows. Addresses only here (admin page); never the VRRP password. */
function view(peerId, now = Date.now()) {
  const id = Number(peerId);
  const tel = telemetryOf(id);
  const h = houseOf(id);
  const owner = h ? h.owner : id;
  const s = h ? h.settings : normalizeSettings(null);
  const n = homeNet(id);
  const capable = caps(tel).includes(CAPABILITY);
  const version = typeof tel.gateway_version === 'string' ? tel.gateway_version : null;
  const home = homeIds(id);
  const watch = watchDevices(id);
  const res = new Map((n ? n.reservations : []).map((r) => [r.mac, r]));
  const leases = leaseMap(n);
  const sel = new Map(s.devices.map((d, i) => [d.mac, i]));
  const st = s.members.length ? status(s) : null;
  const macs = new Set([...watch.keys(), ...s.devices.map((d) => d.mac)]);
  // the router address and the gateways themselves are no devices to choose
  const gwIps = new Set(home.map((x) => telemetryOf(x).lan_ip).filter(Boolean));
  const cutoff = now - SEEN_DAYS * 24 * 3600 * 1000;
  const devices = [...macs].map((mac) => {
    const w = watch.get(mac) || null;
    const r = res.get(mac) || null;
    const chosen = s.devices[sel.get(mac)] || null;
    const guest = !!((w && w.guest) || (r && r.guest));
    const name = (chosen && chosen.name) || (r && r.name) || (w && (w.name || w.hostname)) || null;
    const ip = (chosen && chosen.ip) || (r && r.ip) || (leases.get(mac) || {}).ip || (w && w.ip) || null;
    const hint = deviceHint({ ...(w || {}), name });
    return {
      mac, ip, name, guest, selected: sel.has(mac), reserved: !!r, randomMac: !!(w && w.random_mac === 1), online: !!(w && w.online === 1),
      lastSeen: w ? iso(Number(w.last_seen)) : null, hint, suggested: !guest && !hint && SUGGEST_RE.test(`${name || ''} ${(w && w.hostname) || ''} ${(w && w.vendor) || ''}`),
      bytesToday: st && sel.has(mac) ? st.perDevice[sel.get(mac)] || 0 : null,
      recent: !w || Number(w.last_seen) >= cutoff,
    };
  }).filter((d) => d.selected || (d.recent && (!n || inNet(d.ip, n.net)) && d.ip !== s.vip && !gwIps.has(d.ip))).sort((a, b) => Number(b.selected) - Number(a.selected) || (a.ip && b.ip ? v4Int(a.ip) - v4Int(b.ip) : 0));
  const cands = home.map((x) => candidate(x, n));
  return {
    capability: CAPABILITY, capable, supported: capable || versionAtLeast(version, MIN_GATEWAY), minGateway: MIN_GATEWAY, gateway: { version },
    owner: h ? { id: owner, name: gatewayName(owner) } : null, me: id, member: s.members.includes(id), homeSize: home.length,
    settings: { stage: s.stage, vip: s.vip, members: s.members.slice(), devices: s.devices.map((d) => ({ mac: d.mac, ip: d.ip, name: d.name })), allowGuests: s.allowGuests,
      limitMb: s.limitMb, dayLimitMb: s.dayLimitMb, rateKbit: s.rateKbit, vrid: s.vrid || null, gen: s.gen, stageAt: iso(s.stageAt), offAt: iso(s.offAt) },
    net: n ? { subnet: n.subnet, router: n.router, range: n.range, dhcpOn: n.dhcpOn, primary: { id: n.primary, name: gatewayName(n.primary) }, ha: n.ha, leaseKnownH: n.leaseKnownH } : null,
    vip: { problems: s.vip ? vipProblems(s.vip, id, n, now, s.vip) : [], suggestion: suggestVip(id, n, now) },
    candidates: cands,
    devices,
    status: st,
    drain: drainState(id, s, n, now),
    ready: readiness(id, s, n, now),
    limits: { members: MAX_MEMBERS, devices: MAX_DEVICES, priorities: PRIOS, limitMb: LIMIT.limitMb, dayLimitMb: LIMIT.dayLimitMb, rateKbit: LIMIT.rateKbit },
  };
}

/** Badge of the gateway list for a member: null while off */
function badge(peerId) {
  const h = houseOf(peerId);
  if (!h || h.settings.stage === 'off' || !h.settings.members.includes(Number(peerId))) return null;
  const t = houseTel(telemetryOf(peerId));
  if (h.settings.stage === 'drain') return { state: 'drain' };
  if (!t || t.state !== 'active') return { state: 'problem' };
  return { state: t.holds ? (t.path === 'lte' ? 'lte' : 'holds') : 'reserve' };
}

module.exports = {
  normalizeSettings, parsePatch, save, enable, disable, tick, configPayload, dhcpPart, ipv4OnlyFor, parseEvent, onEvent, view, badge, status,
  houseOf, candidate, vipProblems, suggestVip, readiness, drainState, pushFor, houseTel, vridFor,
  newAuth, HouseError, DEFAULTS, CAPABILITY, MIN_GATEWAY, PRIOS, MAX_DEVICES, MAX_MEMBERS, _homeState: homeState,
};
