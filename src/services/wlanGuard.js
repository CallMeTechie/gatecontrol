'use strict';

// WLAN-Wächter (Hausalarm), server side — contract and rules in
// docs/feature-wlan-guard.md.
//
// Stage 1 (gateway capability `wlanguard`): the outage watcher of one gateway
// per home network checks the watched devices every 15 s and reports what
// changed (POST /api/v1/gateway/wlanguard). Stage 2 (radio sensor
// "wlanwache" on a Pi with a USB Wi-Fi stick, capability `wlanguard-sensor`)
// reports `deauth`, `channel`, `sensor_down`/`sensor_up` through the same
// endpoint; its settings live on the gateway with the stick (they work
// whether the watcher runs there or on another gateway, e.g. the NAS).
//
//   settings   gateway_features.settings.wlanguard { enabled, devices, minDown, sensor }
//              (gatewayFeatures.js stores them; normalizeSettings / patchField here)
//   config     features.wlanguard of the config pull — only while switched on
//   ingest     the gateway's events → log rows (wlan_events), incidents
//              (wlan_incidents), notifications of the topic "alarm"
//   view       the tab "WLAN-Wächter" of the gateway page
//   plugins    every transition (raised / cleared) → hook homeAlarm of the plugins with
//              permissions.homeAlarm and gc.homeAlarm.events (services/homeAlarm.js)
//
// Levels: "hoch" (high) = radio flood and ≥ 1 watched device gone within
// ± 2 min → wlan_attack (critical); "mittel" (medium) = one stage alone →
// wlan_outage (high). One incident per collapse key wlan:<watcher gateway>;
// the radio sensor's own alarm is wlan:<gateway>:sensor. All clear when the
// watcher reports `clear` (every device back ≥ 60 s) and the radio has been
// quiet for 2 min. Figures of a running alarm are pushed at most every 60 s.
// Log: 90 days, at most 1000 rows per gateway; counters only, never frames.

const { getDb } = require('../db/connection');
const logger = require('../utils/logger');

const MIN_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MIN_MS;
const MAX_DEVICES = 16;
const LEARN_MS = 7 * DAY_MS;
const INTERVAL_S = 15;
const CORRELATE_MS = 2 * MIN_MS;
const QUIET_MS = 2 * MIN_MS;
const UPDATE_MS = MIN_MS;
const RETENTION_DAYS = 90;
const MAX_EVENTS = 1000;
const MAX_REPORT = 100;
const MAX_LIST = 64;
const TOLERANCES = ['auto', 'normal', 'long'];
const KINDS = new Set(['device_down', 'device_up', 'outage', 'clear', 'sensor_down', 'sensor_up', 'deauth', 'channel']);
const CAUSES = ['router_or_power', 'wifi_or_ap', 'deauth'];
const LOG_FILTERS = { all: null, alarms: ['alarm', 'clear'], radio: ['deauth', 'channel', 'sensor'], outage: ['device', 'outage', 'alarm', 'clear'] };
const UID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const SENSITIVITIES = ['low', 'medium', 'high'];
const MAX_BSSIDS = 16;
// thresholds of the radio sensor (10-s window per BSSID) — the gateway decides, the page explains
const THRESHOLDS = Object.freeze({ low: { frames: 50, broadcast: 20 }, medium: { frames: 20, broadcast: 5 }, high: { frames: 8, broadcast: 2 } });
const MAC_RE = /^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/;
// gateway release with the outage watcher — the hint "needs a newer gateway" (the capability decides)
const MIN_GATEWAY = '1.52.0';

class WlanGuardError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

function db() { return getDb(); }
function json(s, d = null) { try { return s ? JSON.parse(s) : d; } catch { return d; } }
function iso(ms) { return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null; }

/** 'AA-BB-…' / 'aa:bb:…' → 'aa:bb:cc:dd:ee:ff' | null */
function normMac(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase().replace(/-/g, ':');
  return MAC_RE.test(s) ? s : null;
}

/** Epoch ms (seconds below 1e12) or ISO text → epoch ms; the future clamped to now. */
function normTime(v, now = Date.now()) {
  let ms = null;
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) ms = v < 1e12 ? v * 1000 : v;
  else if (typeof v === 'string' && v.length <= 40) { const t = Date.parse(v); if (Number.isFinite(t) && t > 0) ms = t; }
  if (ms == null) return null;
  ms = Math.round(ms);
  return ms > now + 5 * MIN_MS ? now : ms;
}

function int(v, min, max) { return Number.isInteger(v) && v >= min && v <= max ? v : null; }
function num(v, min, max) { return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : null; }

// ─── Settings (gateway_features.settings.wlanguard) ────────────────────

const SENSOR_DEFAULTS = Object.freeze({ enabled: false, bssids: [], nets: [], channel: 'follow', sensitivity: 'medium', scanAt: 0, restartAt: 0 });
const DEFAULTS = Object.freeze({ enabled: false, devices: [], minDown: 2, sensor: SENSOR_DEFAULTS });

/** A fixed channel (2.4 GHz 1–14, 5 GHz 32–144 / 149–177) or 'follow'. */
function normChannel(v) {
  if (v === 'follow') return 'follow';
  if (!Number.isInteger(v)) return null;
  if ((v >= 1 && v <= 14) || (v >= 32 && v <= 144 && v % 4 === 0) || (v >= 149 && v <= 177 && (v - 149) % 4 === 0)) return v;
  return null;
}

function normBand(v) { return v === '2.4' || v === '5' ? v : null; }

/** A chosen network by name and band ({ ssid, band }; ssid null = hidden network, then by channel). */
function normNet(n) {
  if (!n || typeof n !== 'object') return null;
  const ssid = typeof n.ssid === 'string' && n.ssid.length <= 32 ? n.ssid : null;
  const band = normBand(n.band);
  const channel = int(n.channel, 1, 196);
  if (!band || (ssid == null && channel == null)) return null;
  return ssid != null ? { ssid, band } : { ssid: null, band, channel };
}

/** Stored settings of the radio sensor (stage 2) → { enabled, bssids, nets, channel, sensitivity, scanAt, restartAt } */
function normalizeSensor(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const bssids = [];
  for (const b of Array.isArray(r.bssids) ? r.bssids : []) {
    const m = normMac(b);
    if (m && !bssids.includes(m)) bssids.push(m);
    if (bssids.length >= MAX_BSSIDS) break;
  }
  const nets = [];
  for (const n of Array.isArray(r.nets) ? r.nets : []) {
    const x = normNet(n);
    if (x && !nets.some((y) => netKey(y) === netKey(x))) nets.push(x);
    if (nets.length >= MAX_BSSIDS) break;
  }
  return {
    enabled: r.enabled === true, bssids, nets,
    channel: normChannel(r.channel) || 'follow',
    sensitivity: SENSITIVITIES.includes(r.sensitivity) ? r.sensitivity : 'medium',
    scanAt: int(r.scanAt, 1, Number.MAX_SAFE_INTEGER) || 0,
    restartAt: int(r.restartAt, 1, Number.MAX_SAFE_INTEGER) || 0,
  };
}

/** The key of a network on the page: name and band, never an address (hidden: band and channel). */
function netKey(n) {
  return n.ssid != null ? `${n.band}|${n.ssid}` : `${n.band}|#${n.channel}`;
}

function normMinDown(v) {
  if (v === 'all') return 'all';
  return int(v, 1, MAX_DEVICES) || DEFAULTS.minDown;
}

/** Stored settings (any shape) → { enabled, devices: [{ mac, tolerance, addedAt }], minDown: 1…16 | 'all' } */
function normalizeSettings(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const seen = new Set();
  const devices = [];
  for (const d of Array.isArray(r.devices) ? r.devices : []) {
    const mac = normMac(d && d.mac);
    if (!mac || seen.has(mac)) continue;
    seen.add(mac);
    devices.push({ mac, tolerance: TOLERANCES.includes(d.tolerance) ? d.tolerance : 'auto', addedAt: int(d.addedAt, 1, Number.MAX_SAFE_INTEGER) || 0 });
    if (devices.length >= MAX_DEVICES) break;
  }
  return { enabled: typeof r.enabled === 'boolean' ? r.enabled : DEFAULTS.enabled, devices, minDown: normMinDown(r.minDown), sensor: normalizeSensor(r.sensor) };
}

/** One field of PUT …/features { wlanguard: { … } } → the new value (cur: the stored settings). */
function patchField(field, val, cur, now = Date.now()) {
  if (field === 'enabled') {
    if (typeof val !== 'boolean') throw new WlanGuardError('invalid', 'wlanguard.enabled: must be true or false');
    return val;
  }
  if (field === 'minDown') {
    if (val !== 'all' && !int(val, 1, MAX_DEVICES)) throw new WlanGuardError('invalid', `wlanguard.minDown: 1…${MAX_DEVICES} or 'all'`);
    return val;
  }
  if (field === 'devices') {
    if (!Array.isArray(val) || val.length > MAX_DEVICES) throw new WlanGuardError('invalid', `wlanguard.devices: up to ${MAX_DEVICES} devices`);
    const before = new Map(((cur && cur.devices) || []).map((d) => [d.mac, d]));
    const out = [];
    for (const d of val) {
      const mac = normMac(typeof d === 'string' ? d : d && d.mac);
      if (!mac) throw new WlanGuardError('invalid', 'wlanguard.devices: { mac, tolerance? } with a MAC address');
      if (out.some((x) => x.mac === mac)) continue;
      const tol = typeof d === 'object' && d.tolerance !== undefined ? d.tolerance : (before.get(mac) || {}).tolerance || 'auto';
      if (!TOLERANCES.includes(tol)) throw new WlanGuardError('invalid', 'wlanguard.devices: tolerance auto, normal or long');
      // the learning phase starts when a device is first watched
      out.push({ mac, tolerance: tol, addedAt: before.has(mac) && before.get(mac).addedAt ? before.get(mac).addedAt : now });
    }
    return out;
  }
  if (field === 'sensor') return patchSensor(val, cur && cur.sensor, now);
  throw new WlanGuardError('invalid', `wlanguard.${field}: unknown`);
}

/**
 * wlanguard.sensor of PUT …/features or …/wlan: { enabled?, bssids?, nets?, channel?, sensitivity?, scan?: true,
 * restart?: true } merged into the stored settings. `scan` asks the sensor for a new search of the own
 * networks, `restart` for a new start of the stick (both: a new id in the config pull).
 */
function patchSensor(val, cur, now = Date.now()) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) throw new WlanGuardError('invalid', 'wlanguard.sensor: an object');
  const out = { ...normalizeSensor(cur) };
  for (const [k, v] of Object.entries(val)) {
    if (k === 'enabled') {
      if (typeof v !== 'boolean') throw new WlanGuardError('invalid', 'wlanguard.sensor.enabled: true or false');
      out.enabled = v;
    } else if (k === 'bssids') {
      if (!Array.isArray(v) || v.length > MAX_BSSIDS || v.some((b) => !normMac(b))) throw new WlanGuardError('invalid', `wlanguard.sensor.bssids: up to ${MAX_BSSIDS} addresses`);
      out.bssids = [...new Set(v.map(normMac))];
    } else if (k === 'nets') {
      if (!Array.isArray(v) || v.length > MAX_BSSIDS || v.some((n) => !normNet(n))) throw new WlanGuardError('invalid', 'wlanguard.sensor.nets: [{ ssid, band }]');
      out.nets = v.map(normNet);
    } else if (k === 'channel') {
      if (normChannel(v) == null) throw new WlanGuardError('invalid', "wlanguard.sensor.channel: 'follow' or a channel");
      out.channel = normChannel(v);
    } else if (k === 'sensitivity') {
      if (!SENSITIVITIES.includes(v)) throw new WlanGuardError('invalid', 'wlanguard.sensor.sensitivity: low, medium or high');
      out.sensitivity = v;
    } else if (k === 'scan' || k === 'restart') {
      if (v !== true) throw new WlanGuardError('invalid', `wlanguard.sensor.${k}: true`);
      out[k === 'scan' ? 'scanAt' : 'restartAt'] = Math.max(now, (out[k === 'scan' ? 'scanAt' : 'restartAt'] || 0) + 1);
    } else throw new WlanGuardError('invalid', `wlanguard.sensor.${k}: unknown`);
  }
  return out;
}

/** The radio sensor's networks as the gateway reported them (telemetry, with BSSIDs — server side only). */
function reportedNetworks(tel) {
  const w = tel && tel.features && tel.features.wlanguard && typeof tel.features.wlanguard === 'object' ? tel.features.wlanguard : {};
  const x = w.sensor && typeof w.sensor === 'object' ? w.sensor : {};
  const out = [];
  for (const n of Array.isArray(x.networks) ? x.networks.slice(0, MAX_BSSIDS) : []) {
    const bssid = normMac(n && n.bssid);
    const band = normBand(n && n.band);
    if (!bssid || !band) continue;
    const ssid = typeof n.ssid === 'string' && n.ssid.trim() ? n.ssid.trim().slice(0, 32) : null;
    out.push({ bssid, ssid, band, channel: int(n.channel, 1, 196), rssi: int(n.rssi, -120, 0), devices: int(n.devices, 0, 64) || 0 });
  }
  return out;
}

/**
 * The networks of the radio sensor for the page, grouped by name and band (a mesh has several BSSIDs per
 * name) — no addresses: [{ key, ssid, band, channels, rssi, devices, selected }]
 */
function networksView(tel, sensor) {
  const by = new Map();
  for (const n of reportedNetworks(tel)) {
    const key = netKey(n);
    const g = by.get(key) || { key, ssid: n.ssid, band: n.band, channels: [], rssi: null, devices: 0, selected: false };
    if (n.channel && !g.channels.includes(n.channel)) g.channels.push(n.channel);
    if (n.rssi != null && (g.rssi == null || n.rssi > g.rssi)) g.rssi = n.rssi;
    g.devices += n.devices;
    if (sensor.bssids.includes(n.bssid) || sensor.nets.some((x) => netKey(x) === key)) g.selected = true;
    by.set(key, g);
  }
  return [...by.values()].map((g) => ({ ...g, channels: g.channels.sort((a, b) => a - b) }))
    .sort((a, b) => b.devices - a.devices || (b.rssi == null ? -200 : b.rssi) - (a.rssi == null ? -200 : a.rssi));
}

/**
 * PUT …/wlan { sensor: { enabled?, networks?: [key] | 'auto', channel?, sensitivity?, scan?, restart? } } of the
 * gateway with the stick → the patch for wlanguard.sensor. The page names networks by their key (name and
 * band); the BSSIDs come from the networks the gateway reported. 'auto' / []: the networks of the watched devices.
 */
function sensorRequest(peerId, body, tel) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new WlanGuardError('invalid', 'sensor: an object');
  const out = {};
  for (const k of ['enabled', 'channel', 'sensitivity', 'scan', 'restart']) if (body[k] !== undefined) out[k] = body[k];
  if (body.networks !== undefined) {
    if (body.networks === 'auto') { out.bssids = []; out.nets = []; } else {
      if (!Array.isArray(body.networks) || body.networks.length > MAX_BSSIDS || body.networks.some((k) => typeof k !== 'string')) throw new WlanGuardError('invalid', 'sensor.networks: a list of networks or auto');
      const nets = reportedNetworks(tel);
      const keys = [...new Set(body.networks)];
      const unknown = keys.filter((k) => !nets.some((n) => netKey(n) === k));
      if (unknown.length) throw new WlanGuardError('invalid', 'sensor.networks: unknown network — search again');
      out.bssids = nets.filter((n) => keys.includes(netKey(n))).map((n) => n.bssid).slice(0, MAX_BSSIDS);
      out.nets = keys.map((k) => { const n = nets.find((x) => netKey(x) === k); return n.ssid != null ? { ssid: n.ssid, band: n.band } : { ssid: null, band: n.band, channel: n.channel }; });
    }
  }
  if (!Object.keys(out).length) throw new WlanGuardError('invalid', 'sensor: nothing to change');
  return out;
}

function settingsOf(peerId) {
  try { return require('./gatewayFeatures').get(peerId).wlanguard; } catch { return normalizeSettings(null); }
}

/** minDown as a number of devices: 'all' = every watched device; never more than are watched. */
function effectiveMinDown(s) {
  const n = Math.max(1, s.devices.length);
  return s.minDown === 'all' ? n : Math.min(s.minDown, n);
}

// ─── Home network, watcher, sensor ─────────────────────────────────────

function homeIds(peerId) {
  try {
    const ids = require('./homeNetwork').homeMap().get(Number(peerId));
    return ids && ids.length ? ids.slice() : [Number(peerId)];
  } catch { return [Number(peerId)]; }
}

function gatewayRows(ids) {
  if (!ids.length) return [];
  return db().prepare(`SELECT p.id, p.name, gm.platform, gm.last_health FROM peers p JOIN gateway_meta gm ON gm.peer_id = p.id
    WHERE p.peer_type = 'gateway' AND p.id IN (${ids.map(() => '?').join(',')}) ORDER BY p.id`).all(...ids);
}

function telemetry(row) {
  const h = json(row && row.last_health, {}) || {};
  return h.telemetry && typeof h.telemetry === 'object' ? h.telemetry : {};
}

/** The last telemetry of one gateway ({} if unknown). */
function gatewayTelemetry(peerId) {
  const r = gatewayRows([Number(peerId)])[0];
  return r ? telemetry(r) : {};
}

function caps(tel) { return Array.isArray(tel.capabilities) ? tel.capabilities.filter((x) => typeof x === 'string') : []; }

/** The gateway of the home network that runs the outage watcher (the reporting one when none does). */
function watcherOf(peerId) {
  for (const id of homeIds(peerId)) if (settingsOf(id).enabled) return id;
  return Number(peerId);
}

/**
 * The Pi with the radio sensor that the watcher checks as a fixed device (watcher on the NAS, sensor on the
 * Pi): another gateway of the home network with the capability `wlanguard-sensor`, found by its LAN address
 * among the devices the watcher's network watch knows. → { mac, gatewayId, name } | null
 */
function sensorGateway(peerId) {
  const others = gatewayRows(homeIds(peerId).filter((id) => id !== Number(peerId)));
  for (const g of others) {
    const tel = telemetry(g);
    if (!caps(tel).includes('wlanguard-sensor') || typeof tel.lan_ip !== 'string') continue;
    const d = db().prepare('SELECT mac FROM netwatch_devices WHERE peer_id = ? AND ip = ? ORDER BY last_seen DESC LIMIT 1').get(Number(peerId), tel.lan_ip);
    if (d && normMac(d.mac)) return { mac: normMac(d.mac), gatewayId: g.id, name: g.name };
  }
  return null;
}

/** Only one watcher per home network: switching it on here switches it off on the others. */
function afterSet(peerId, before, after) {
  if (!after.enabled || before.enabled) return [];
  const off = [];
  for (const id of homeIds(peerId)) {
    if (id === Number(peerId) || !settingsOf(id).enabled) continue;
    try {
      require('./gatewayFeatures').set(id, { wlanguard: { enabled: false } }, { user: 'system' });
      off.push(id);
    } catch (e) { logger.warn({ err: e.message, peerId: id }, 'wlan guard: second watcher not switched off'); }
  }
  return off;
}

/**
 * `features.wlanguard` of the config pull — absent while switched off (no other gateway's hash changes).
 * devices[].learnUntil: end of the 7-day learning phase (epoch ms); tolerance auto | normal | long.
 */
function configPayload(peerId, s) {
  const w = s && s.wlanguard ? s.wlanguard : settingsOf(peerId);
  const sensorOn = !!(w.sensor && w.sensor.enabled);
  if (!w.enabled && !sensorOn) return null;
  let sensor = null;
  if (w.enabled) {
    try { const sg = sensorGateway(peerId); sensor = sg ? { mac: sg.mac } : null; } catch (e) { logger.debug({ err: e.message }, 'wlan guard: sensor gateway unknown'); }
  }
  return {
    enabled: !!w.enabled,
    watch: w.enabled ? {
      devices: w.devices.map((d) => ({ mac: d.mac, tolerance: d.tolerance, learnUntil: (d.addedAt || 0) + LEARN_MS })),
      minDown: effectiveMinDown(w),
      intervalSec: INTERVAL_S,
      sensorGateway: sensor,
    } : { devices: [], minDown: 1, intervalSec: INTERVAL_S, sensorGateway: null },
    // stage 2 (wlanwache): on the gateway with the stick, whether the watcher runs here or elsewhere
    sensor: sensorOn ? sensorPayload(peerId, w.sensor) : { enabled: false },
  };
}

/**
 * features.wlanguard.sensor: the chosen BSSIDs (plus those the last search found under a chosen name and
 * band — a new mesh node joins), empty = the networks of the watched devices; the watched devices of the
 * home network's watcher (only for the search); scan / restart ids.
 */
function sensorPayload(peerId, x) {
  const bssids = x.bssids.slice();
  if (x.nets.length) {
    let tel = {};
    try { tel = gatewayTelemetry(peerId); } catch { tel = {}; }
    const keys = new Set(x.nets.map(netKey));
    for (const n of reportedNetworks(tel)) if (keys.has(netKey(n)) && !bssids.includes(n.bssid)) bssids.push(n.bssid);
  }
  let stations = [];
  try {
    const ws = settingsOf(watcherOf(peerId));
    if (ws.enabled) stations = ws.devices.map((d) => d.mac);
  } catch { stations = []; }
  return {
    enabled: true, iface: 'auto', bssids: bssids.slice(0, MAX_BSSIDS), channel: x.channel, sensitivity: x.sensitivity,
    stations: stations.slice(0, MAX_DEVICES), scan: x.scanAt || 0, restart: x.restartAt || 0,
  };
}

// ─── Names ─────────────────────────────────────────────────────────────

function deviceNames(peerId) {
  const out = new Map();
  for (const id of homeIds(peerId)) {
    for (const r of db().prepare('SELECT mac, name, hostname, vendor, ip FROM netwatch_devices WHERE peer_id = ?').all(id)) {
      const mac = normMac(r.mac);
      if (!mac) continue;
      const cur = out.get(mac);
      const name = r.name || r.hostname || null;
      if (!cur || (!cur.name && name)) out.set(mac, { name, vendor: r.vendor || null, ip: r.ip || null });
    }
  }
  return out;
}

function gatewayName(peerId) {
  const r = db().prepare('SELECT name FROM peers WHERE id = ?').get(Number(peerId));
  return r ? r.name : null;
}

// ─── Store ─────────────────────────────────────────────────────────────

function addRow(peerId, { uid, kind, level, at, endAt = null, incidentId = null, data = null }) {
  const r = db().prepare(`INSERT OR IGNORE INTO wlan_events (peer_id, uid, kind, level, at, end_at, incident_id, data, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(peerId, uid, kind, level, at, endAt, incidentId, data ? JSON.stringify(data) : null, Date.now());
  return r.changes ? Number(r.lastInsertRowid) : null;
}

function updateRow(id, fields) {
  const sets = [];
  const args = [];
  for (const [k, v] of Object.entries(fields)) {
    sets.push(`${k} = ?`);
    args.push(k === 'data' ? JSON.stringify(v) : v);
  }
  if (sets.length) db().prepare(`UPDATE wlan_events SET ${sets.join(', ')} WHERE id = ?`).run(...args, id);
}

function openIncident(peerId, kind) {
  const r = db().prepare('SELECT * FROM wlan_incidents WHERE peer_id = ? AND kind = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1').get(peerId, kind);
  return r ? { ...r, data: json(r.data, {}) || {} } : null;
}

function saveIncident(inc, fields) {
  const next = { ...fields, updated_at: Date.now() };
  const sets = [];
  const args = [];
  for (const [k, v] of Object.entries(next)) {
    sets.push(`${k} = ?`);
    args.push(k === 'data' ? JSON.stringify(v) : v);
  }
  db().prepare(`UPDATE wlan_incidents SET ${sets.join(', ')} WHERE id = ?`).run(...args, inc.id);
  Object.assign(inc, next);
  return inc;
}

function createIncident(peerId, kind, level, cause, startedAt, data) {
  const now = Date.now();
  const r = db().prepare(`INSERT INTO wlan_incidents (peer_id, kind, level, cause, started_at, data, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(peerId, kind, level, cause, startedAt, JSON.stringify(data), now);
  return { id: Number(r.lastInsertRowid), peer_id: peerId, kind, level, cause, started_at: startedAt, ended_at: null, clear_pending_at: null, last_push_at: null, acked_at: null, acked_by: null, data, updated_at: now };
}

/** Deauth rows of the home network within ± CORRELATE_MS of `at` (stage 2). */
function deauthNear(peerId, at) {
  const ids = homeIds(peerId);
  return db().prepare(`SELECT * FROM wlan_events WHERE kind = 'deauth' AND peer_id IN (${ids.map(() => '?').join(',')}) AND at BETWEEN ? AND ? ORDER BY at DESC`)
    .all(...ids, at - CORRELATE_MS, at + CORRELATE_MS).map((r) => ({ ...r, data: json(r.data, {}) || {} }));
}

/** Watched devices of the watcher gone around `at`: still away, or back less than CORRELATE_MS before it. */
function devicesDownNear(watcherId, at) {
  return db().prepare(`SELECT * FROM wlan_events WHERE peer_id = ? AND kind = 'device' AND at <= ? AND (end_at IS NULL OR end_at >= ?)`)
    .all(watcherId, at + CORRELATE_MS, at - CORRELATE_MS).map((r) => ({ ...r, data: json(r.data, {}) || {} }));
}

// ─── Texts of the pushes (server language) ─────────────────────────────

function txt() { return require('./notify/text'); }

function fmtTime(ms, lang) {
  try {
    return new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : 'de-DE', { dateStyle: 'short', timeStyle: 'medium', timeZone: require('./notify/router').serverTz() }).format(new Date(ms));
  } catch { return new Date(ms).toISOString().slice(0, 19).replace('T', ' '); }
}

function fmtDuration(ms, lang) {
  const s = Math.max(0, Math.round(ms / 1000));
  const T = txt();
  if (s < 60) return T.t(lang, 'push.wlan.dur_s', { s: String(s) });
  const m = Math.floor(s / 60);
  if (m < 60) return T.t(lang, 'push.wlan.dur_ms', { m: String(m), s: String(s % 60) });
  return T.t(lang, 'push.wlan.dur_hm', { h: String(Math.floor(m / 60)), m: String(m % 60) });
}

function nameOf(names, mac, lang) {
  const n = names.get(mac);
  return (n && (n.name || n.vendor)) || txt().t(lang, 'push.wlan.unnamed');
}

function listNames(list, lang) {
  if (!list.length) return '';
  if (list.length === 1) return list[0];
  const more = list.length > 4 ? list.slice(0, 3) : list.slice(0, -1);
  const last = list.length > 4 ? txt().t(lang, 'push.wlan.more', { n: String(list.length - 3) }) : list[list.length - 1];
  return txt().t(lang, 'push.wlan.and', { a: more.join(', '), b: last });
}

/**
 * Title, text, facts (≤ 6) and data.wlan of an incident — the apps show the facts under the text and
 * draw the detail view from data.wlan (docs/feature-wlan-guard.md "Server → App"). Never a MAC address
 * or BSSID: household members may get the alarm too.
 */
function pushFor(inc, { clear = false, now = Date.now() } = {}) {
  const T = txt();
  const lang = T.serverLang();
  const gw = gatewayName(inc.peer_id) || '—';
  const names = deviceNames(inc.peer_id);
  const d = inc.data || {};
  const watched = Array.isArray(d.watched) ? d.watched : [];
  const down = Array.isArray(d.down) ? d.down : [];
  const ever = Array.isArray(d.ever) ? d.ever : down;
  const deauth = d.deauth && typeof d.deauth === 'object' ? d.deauth : null;
  const level = clear ? 'clear' : inc.level;
  let kind = 'outage';
  if (inc.kind === 'sensor') kind = 'sensor';
  else if (deauth && (down.length || ever.length)) kind = 'attack';
  else if (deauth) kind = 'deauth';
  const downNames = down.map((m) => nameOf(names, m, lang));
  const everNames = ever.map((m) => nameOf(names, m, lang));
  const f = (key, value) => (value == null || value === '' ? null : { label: T.t(lang, 'push.wlan.fact.' + key), value: String(value) });
  let title;
  let body;
  const facts = [];
  if (inc.kind === 'sensor') {
    const watchdog = d.source === 'watchdog';
    title = T.t(lang, clear ? 'push.wlan.title.sensor_up' : (watchdog ? 'push.wlan.title.sensor_failed' : 'push.wlan.title.sensor_down'));
    body = T.t(lang, clear ? 'push.wlan.body.sensor_up' : (watchdog ? 'push.wlan.body.sensor_failed' : 'push.wlan.body.sensor_down'), { gateway: gw, sensor: d.sensorName || gw });
    facts.push(f('stage', T.t(lang, 'push.wlan.stage.sensor')));
    if (clear) facts.push(f('duration', fmtDuration((inc.ended_at || now) - inc.started_at, lang)));
    facts.push(f('since', fmtTime(inc.started_at, lang)));
  } else if (clear) {
    title = T.t(lang, 'push.wlan.title.clear');
    body = T.t(lang, everNames.length ? 'push.wlan.body.clear' : 'push.wlan.body.clear_radio', {
      gateway: gw, n: String(watched.length), duration: fmtDuration((inc.ended_at || now) - inc.started_at, lang),
      cause: inc.cause ? T.t(lang, 'push.wlan.cause.' + inc.cause) : '—',
    });
    facts.push(f('duration', fmtDuration((inc.ended_at || now) - inc.started_at, lang)));
    if (ever.length) facts.push(f('down_max', T.t(lang, 'push.wlan.of', { n: String(d.maxDown || ever.length), total: String(watched.length || ever.length) })));
    if (inc.cause) facts.push(f('cause', T.t(lang, 'push.wlan.cause.' + inc.cause)));
    facts.push(f('since', fmtTime(inc.started_at, lang)));
  } else if (d.line && kind === 'outage' && level === 'high') {
    // Notleitung: landline gone and devices gone within ± 2 min — raised to "hoch"; the notice itself
    // comes through the backup line
    const total = watched.length || down.length || ever.length;
    const n = down.length || ever.length;
    const after = inc.started_at >= d.line.lostAt;
    title = T.t(lang, 'push.wlan.title.line');
    body = T.t(lang, after ? 'push.wlan.body.line_after' : 'push.wlan.body.line_before', { time: fmtTime(d.line.lostAt, lang), n: String(n), total: String(total) });
    facts.push(f('stage', T.t(lang, 'push.wlan.stage.raised')));
    facts.push(f('down', T.t(lang, 'push.wlan.of', { n: String(n), total: String(total) })));
    facts.push(f('line', T.t(lang, 'push.wlan.line_down')));
    facts.push(f('since', fmtTime(inc.started_at, lang)));
  } else {
    if (kind === 'attack') title = T.t(lang, 'push.wlan.title.attack');
    else if (kind === 'deauth') title = T.t(lang, 'push.wlan.title.deauth');
    else if (inc.cause === 'router_or_power') title = T.t(lang, 'push.wlan.title.power');
    else title = T.t(lang, 'push.wlan.title.outage');
    const who = listNames(downNames.length ? downNames : everNames, lang);
    if (kind === 'attack') body = T.t(lang, 'push.wlan.body.attack', { gateway: gw, channel: deauth.channel != null ? String(deauth.channel) : '—', devices: who });
    else if (kind === 'deauth') body = T.t(lang, 'push.wlan.body.deauth', { gateway: gw, channel: deauth.channel != null ? String(deauth.channel) : '—' });
    else body = T.t(lang, 'push.wlan.body.outage', { gateway: gw, devices: who, cause: T.t(lang, 'push.wlan.cause.' + (inc.cause || 'wifi_or_ap')) });
    facts.push(f('stage', T.t(lang, 'push.wlan.stage.' + (kind === 'attack' ? 'both' : kind === 'deauth' ? 'radio' : 'watch'))));
    if (deauth) {
      facts.push(f('channel', deauth.channel));
      facts.push(f('frames', T.t(lang, 'push.wlan.frames', { n: String(deauth.frames || 0), s: String(deauth.windowSec || 10) })));
      if (deauth.rssi != null) facts.push(f('rssi', T.t(lang, deauth.spoofed ? 'push.wlan.rssi_spoofed' : 'push.wlan.rssi', { n: String(deauth.rssi) })));
    }
    if (down.length || watched.length) facts.push(f('down', T.t(lang, 'push.wlan.of', { n: String(down.length), total: String(watched.length || down.length) })));
    if (!deauth && d.routerDown != null) facts.push(f('router', T.t(lang, d.routerDown ? 'push.wlan.router_down' : 'push.wlan.router_up')));
    if (!deauth && inc.cause) facts.push(f('cause', T.t(lang, 'push.wlan.cause.' + inc.cause)));
    facts.push(f('since', fmtTime(inc.started_at, lang)));
  }
  const devSet = watched.length ? watched : ever;
  const wlan = {
    v: 1,
    incident_id: inc.id,
    level,
    kind,
    state: clear || inc.ended_at ? 'ended' : 'active',
    gateway_id: inc.peer_id,
    gateway: gw,
    started_at: iso(inc.started_at),
    ended_at: iso(inc.ended_at),
    cause: inc.cause || null,
    watched: watched.length,
    down: down.length,
    devices: devSet.slice(0, MAX_DEVICES).map((m) => ({
      name: nameOf(names, m, lang).slice(0, 40),
      state: down.includes(m) ? 'down' : (ever.includes(m) ? 'back' : 'up'),
    })),
    ...(deauth ? { radio: { channel: deauth.channel ?? null, frames: deauth.frames ?? null, broadcast: deauth.broadcast ?? null, rssi: deauth.rssi ?? null, beacon_rssi: deauth.beaconRssi ?? null, spoofed: deauth.spoofed === true, window_s: deauth.windowSec || 10 } } : {}),
    // Notleitung: the landline was gone too (cause "router") — the reason for "hoch" without a radio finding
    ...(d.line ? { line: { lost_at: iso(d.line.lostAt), cause: d.line.cause || 'router' } } : {}),
  };
  return { title, body, facts: facts.filter(Boolean).slice(0, 6), wlan };
}

// ─── Notifications ─────────────────────────────────────────────────────

const PUSH_TYPE = { high: 'wlan_attack' };

function emit(type, inc, message, severity, extra = {}) {
  try {
    require('./activity').log(type, message, {
      source: 'gateway', severity,
      details: { peer_id: inc.peer_id, incident_id: inc.id, level: extra.clear ? 'clear' : inc.level, cause: inc.cause || null, push: pushFor(inc, extra) },
    });
  } catch (e) { logger.warn({ err: e.message, type }, 'wlan guard: notice not written'); }
}

/** Open or raise the push of an attack/outage incident (rings once per level). */
function announce(inc, reason) {
  const gw = gatewayName(inc.peer_id) || `#${inc.peer_id}`;
  const d = inc.data || {};
  let type = PUSH_TYPE[inc.level] || 'wlan_outage';
  if (inc.level !== 'high' && d.deauth && !(d.down || []).length) type = 'wlan_deauth';
  const lineOnly = d.line && !d.deauth;
  const text = type === 'wlan_attack' && lineOnly ? `Landline down and watched devices unreachable on gateway "${gw}"`
    : type === 'wlan_attack' ? `WLAN attack detected on gateway "${gw}"`
    : type === 'wlan_deauth' ? `Deauthentication flood on gateway "${gw}", devices still connected`
      : `Several watched devices unreachable on gateway "${gw}"`;
  saveIncident(inc, { last_push_at: Date.now(), data: { ...d, dirty: false } });
  emit(type, inc, text + (reason ? ` (${reason})` : ''), inc.level === 'high' ? 'error' : 'warning');
  // hook homeAlarm of the plugins with permissions.homeAlarm (a new incident or a higher level; refresh() is none)
  alarmHook('raised', inc, type === 'wlan_attack' ? (lineOnly ? 'line' : 'attack') : type === 'wlan_deauth' ? 'deauth' : 'outage');
}

/** Hausalarm for plugins (services/homeAlarm.js) — best-effort, never in the way of the guard. */
function alarmHook(type, inc, kind) {
  try {
    const ha = require('./homeAlarm');
    if (type === 'cleared') ha.cleared(inc); else ha.raised(inc, kind);
  } catch (e) { logger.debug({ err: e.message }, 'wlan guard: home alarm hook failed'); }
}

/** New figures of a running alarm: pushed now when the last push is ≥ 60 s old, else by tick(). */
function refresh(inc, now = Date.now()) {
  if (inc.last_push_at && now - inc.last_push_at < UPDATE_MS) {
    if (!inc.data.dirty) saveIncident(inc, { data: { ...inc.data, dirty: true } });
    return false;
  }
  saveIncident(inc, { last_push_at: now, data: { ...inc.data, dirty: false } });
  try { require('./notify/hub').wlanUpdate(`wlan:${inc.peer_id}`, pushFor(inc)); } catch (e) { logger.debug({ err: e.message }, 'wlan guard: update not pushed'); }
  return true;
}

// ─── Incidents ─────────────────────────────────────────────────────────

function causeOf(d) {
  if (d.deauth) return 'deauth';
  return d.routerDown ? 'router_or_power' : 'wifi_or_ap';
}

function alarmRowOf(inc) {
  return db().prepare("SELECT * FROM wlan_events WHERE incident_id = ? AND kind = 'alarm' ORDER BY id LIMIT 1").get(inc.id) || null;
}

function syncAlarmRow(inc) {
  const row = alarmRowOf(inc);
  if (!row) return;
  const d = inc.data || {};
  updateRow(row.id, {
    level: inc.level,
    end_at: inc.ended_at || null,
    data: { down: d.down || [], ever: d.ever || [], watched: (d.watched || []).length, maxDown: d.maxDown || 0, routerDown: d.routerDown ?? null, cause: inc.cause, deauth: d.deauth || null, line: d.line || null },
  });
}

function raiseTo(inc, level, reason) {
  const higher = level === 'high' && inc.level !== 'high';
  inc.cause = causeOf(inc.data);
  saveIncident(inc, { level: higher ? 'high' : inc.level, cause: inc.cause, data: inc.data, clear_pending_at: null });
  syncAlarmRow(inc);
  if (higher) announce(inc, reason);
  else refresh(inc);
}

function finish(inc, at, uid) {
  saveIncident(inc, { ended_at: at, clear_pending_at: null });
  syncAlarmRow(inc);
  if (inc.kind === 'sensor') {
    const row = db().prepare("SELECT id FROM wlan_events WHERE incident_id = ? AND kind = 'sensor' ORDER BY id LIMIT 1").get(inc.id);
    if (row) updateRow(row.id, { end_at: at });
    emit('wlan_sensor_up', inc, `Radio sensor of gateway "${gatewayName(inc.peer_id) || inc.peer_id}" back`, 'success', { clear: true });
    alarmHook('cleared', inc);
    return;
  }
  const d = inc.data || {};
  addRow(inc.peer_id, { uid: uid || `clear:${inc.id}`, kind: 'clear', level: 'ok', at, incidentId: inc.id,
    data: { duration_ms: at - inc.started_at, maxDown: d.maxDown || 0, watched: (d.watched || []).length, cause: inc.cause } });
  emit('wlan_clear', inc, `All clear on gateway "${gatewayName(inc.peer_id) || inc.peer_id}": watched devices back`, 'success', { clear: true });
  alarmHook('cleared', inc);
}

function watchedList(watcherId, ev) {
  const s = settingsOf(watcherId);
  const list = s.devices.map((d) => d.mac);
  for (const m of ev.down || []) if (!list.includes(m)) list.push(m);
  return list.slice(0, MAX_DEVICES + 1);
}

function onOutage(peerId, ev) {
  const watcher = peerId;
  let inc = openIncident(watcher, 'attack');
  if (!inc && !ev.down.length) return null;
  const near = deauthNear(peerId, ev.at)[0] || null;
  if (!inc) {
    const data = { down: ev.down, ever: ev.down.slice(), watched: watchedList(watcher, ev), routerDown: ev.routerDown, maxDown: ev.down.length,
      outage: true, deauth: near ? near.data : null };
    // Notleitung: the landline gone with the home router within ± 2 min → "hoch" (docs/feature-uplink-failover.md)
    const line = near ? null : lineLoss(peerId, ev.startedAt || ev.at);
    if (line) data.line = line;
    const level = near || line ? 'high' : 'medium';
    inc = createIncident(watcher, 'attack', level, causeOf(data), ev.startedAt || ev.at, data);
    addRow(watcher, { uid: ev.id, kind: 'alarm', level, at: inc.started_at, incidentId: inc.id, data: {} });
    syncAlarmRow(inc);
    announce(inc, null);
    return inc;
  }
  const d = inc.data;
  const ever = new Set([...(d.ever || []), ...ev.down]);
  inc.data = { ...d, down: ev.down, ever: [...ever], watched: watchedList(watcher, { down: [...ever] }), routerDown: ev.routerDown,
    maxDown: Math.max(d.maxDown || 0, ev.down.length), outage: true, deauth: d.deauth || (near ? near.data : null) };
  // a radio flood within ± 2 min and devices gone: "hoch"
  raiseTo(inc, inc.data.deauth && ev.down.length ? 'high' : inc.level, inc.data.deauth ? 'deauth and outage' : null);
  return inc;
}

/** The landline loss (cause "router") of the home network around `at` (services/uplinkFailover.js) → { lostAt, cause } | null */
function lineLoss(peerId, at) {
  try {
    const l = require('./uplinkFailover').lineLossNear(peerId, at);
    return l ? { lostAt: l.lostAt, cause: l.cause } : null;
  } catch { return null; }
}

/**
 * Notleitung: a gateway of the home network lost the landline with the home router (`lostAt`). A running alarm
 * "mittel" of the WLAN guard that began within ± 2 min becomes "hoch" (design, question "Hochstufen im Hausalarm": the provider
 * alone never raises it). → the raised incidents
 */
function onLineLoss(peerId, lostAt, cause = 'router') {
  if (cause !== 'router' || !Number.isFinite(lostAt)) return [];
  const raised = [];
  const watchers = new Set(homeIds(peerId).map((id) => watcherOf(id)));
  for (const w of watchers) {
    const inc = openIncident(w, 'attack');
    if (!inc || inc.level === 'high' || Math.abs(inc.started_at - lostAt) > CORRELATE_MS) continue;
    if (!(inc.data.down || []).length && !(inc.data.ever || []).length) continue;
    inc.data = { ...inc.data, line: { lostAt, cause } };
    raiseTo(inc, 'high', 'landline down and devices gone');
    raised.push(inc);
  }
  return raised;
}

function onDeauth(peerId, ev) {
  const watcher = watcherOf(peerId);
  const radio = { bssid: ev.bssid, channel: ev.channel, frames: ev.frames, broadcast: ev.broadcast, rssi: ev.rssi, beaconRssi: ev.beaconRssi, reason: ev.reason, spoofed: ev.spoofed, windowSec: ev.windowSec };
  addRow(peerId, { uid: ev.id, kind: 'deauth', level: 'medium', at: ev.at, data: radio });
  const downRows = devicesDownNear(watcher, ev.at);
  const downMacs = [...new Set(downRows.map((r) => r.data.mac).filter(Boolean))];
  let inc = openIncident(watcher, 'attack');
  if (!inc) {
    const data = { down: downMacs, ever: downMacs.slice(), watched: watchedList(watcher, { down: downMacs }), routerDown: null, maxDown: downMacs.length, outage: false, deauth: radio };
    const level = downMacs.length ? 'high' : 'medium';
    inc = createIncident(watcher, 'attack', level, 'deauth', ev.at, data);
    addRow(watcher, { uid: `alarm:${ev.id}`, kind: 'alarm', level, at: ev.at, incidentId: inc.id, data: {} });
    syncAlarmRow(inc);
    announce(inc, null);
    return inc;
  }
  const d = inc.data;
  const down = d.down && d.down.length ? d.down : downMacs;
  const ever = [...new Set([...(d.ever || []), ...down])];
  // the strongest flood of the incident stays
  const deauth = !d.deauth || (radio.frames || 0) >= (d.deauth.frames || 0) ? radio : d.deauth;
  inc.data = { ...d, down, ever, maxDown: Math.max(d.maxDown || 0, down.length), deauth, lastDeauthAt: ev.at };
  raiseTo(inc, down.length ? 'high' : inc.level, 'deauth and outage');
  return inc;
}

function onClear(peerId, ev, now) {
  const inc = openIncident(peerId, 'attack');
  if (!inc) return null;
  // the radio has to be quiet for 2 min as well
  const lastDeauth = deauthNear(peerId, ev.at).reduce((a, r) => Math.max(a, r.at), 0);
  if (lastDeauth && ev.at - lastDeauth < QUIET_MS) {
    saveIncident(inc, { clear_pending_at: ev.at, data: { ...inc.data, down: [] } });
    syncAlarmRow(inc);
    return inc;
  }
  inc.data = { ...inc.data, down: [] };
  finish(inc, ev.at || now, ev.id);
  return inc;
}

function onDeviceDown(peerId, ev, names) {
  const open = db().prepare("SELECT id FROM wlan_events WHERE peer_id = ? AND kind = 'device' AND end_at IS NULL AND json_extract(data, '$.mac') = ?").get(peerId, ev.mac);
  if (open) return;
  const inc = openIncident(peerId, 'attack');
  const n = names.get(ev.mac);
  addRow(peerId, { uid: ev.id, kind: 'device', level: 'info', at: ev.at, incidentId: inc ? inc.id : null,
    data: { mac: ev.mac, name: n ? (n.name || n.vendor || null) : null, tolerance: ev.tolerance || null } });
  // a radio flood within ± 2 min: devices gone on top of it make it "hoch"
  if (inc && inc.data.deauth && inc.level !== 'high') {
    const down = [...new Set([...(inc.data.down || []), ev.mac])];
    inc.data = { ...inc.data, down, ever: [...new Set([...(inc.data.ever || []), ev.mac])], maxDown: Math.max(inc.data.maxDown || 0, down.length) };
    raiseTo(inc, 'high', 'deauth and outage');
  }
}

function onDeviceUp(peerId, ev) {
  const row = db().prepare("SELECT id, at FROM wlan_events WHERE peer_id = ? AND kind = 'device' AND end_at IS NULL AND json_extract(data, '$.mac') = ? ORDER BY id DESC LIMIT 1").get(peerId, ev.mac);
  if (row) updateRow(row.id, { end_at: Math.max(row.at, ev.at) });
}

function onSensorDown(peerId, ev, names) {
  if (openIncident(peerId, 'sensor')) return;
  const sg = ev.source === 'watch' ? sensorGateway(peerId) : null;
  const data = { source: ev.source, reason: ev.reason || null, mac: ev.mac || null,
    sensorName: sg ? sg.name : (ev.mac && names.get(ev.mac) ? names.get(ev.mac).name : null) };
  const inc = createIncident(peerId, 'sensor', 'medium', null, ev.at, data);
  addRow(peerId, { uid: ev.id, kind: 'sensor', level: 'medium', at: ev.at, incidentId: inc.id, data });
  saveIncident(inc, { last_push_at: Date.now() });
  emit('wlan_sensor_down', inc, `Radio sensor of gateway "${gatewayName(peerId) || peerId}" ${ev.source === 'watchdog' ? 'failed' : 'unreachable'}`, 'warning');
  alarmHook('raised', inc, 'sensor');
}

// ─── Reports of the gateway ────────────────────────────────────────────

/** One event of the report → the clean event or null (malformed: dropped, the rest goes on). */
function parseEvent(e, now) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return null;
  if (typeof e.id !== 'string' || !UID_RE.test(e.id) || !KINDS.has(e.kind)) return null;
  const at = normTime(e.at, now);
  if (!at) return null;
  const out = { id: e.id, kind: e.kind, at };
  const macList = (v) => (Array.isArray(v) ? [...new Set(v.slice(0, MAX_LIST).map(normMac).filter(Boolean))] : null);
  switch (e.kind) {
    case 'device_down':
    case 'device_up': {
      out.mac = normMac(e.mac);
      if (!out.mac) return null;
      if (e.tolerance === 'normal' || e.tolerance === 'long') out.tolerance = e.tolerance;
      return out;
    }
    case 'outage': {
      // the devices away now — empty while a running outage waits for its all-clear
      out.down = macList(e.down);
      if (!out.down) return null;
      out.routerDown = e.routerDown === true;
      out.startedAt = normTime(e.startedAt, now) || at;
      return out;
    }
    case 'clear':
      out.startedAt = normTime(e.startedAt, now);
      return out;
    case 'sensor_down':
    case 'sensor_up':
      out.source = e.source === 'watchdog' ? 'watchdog' : 'watch';
      out.mac = normMac(e.mac);
      out.reason = typeof e.reason === 'string' && /^[a-z_]{1,32}$/.test(e.reason) ? e.reason : null;
      return out;
    case 'deauth':
      out.bssid = normMac(e.bssid);
      out.channel = int(e.channel, 1, 196);
      out.frames = int(e.frames, 0, 1e7);
      out.broadcast = int(e.broadcast, 0, 1e7);
      out.rssi = int(e.rssi, -120, 0);
      out.beaconRssi = int(e.beaconRssi, -120, 0);
      out.reason = int(e.reason, 0, 65535);
      out.spoofed = e.spoofed === true;
      out.windowSec = int(e.windowSec, 1, 600) || 10;
      return out.frames == null ? null : out;
    case 'channel':
      out.from = int(e.from, 1, 196);
      out.to = int(e.to, 1, 196);
      return out;
    default: return null;
  }
}

/**
 * POST /api/v1/gateway/wlanguard — { events: [{ id, kind, at, … }] } (≤ 100). Idempotent: a retried report
 * creates no second row and no second push. → { accepted, ignored }
 */
function ingest(peerId, body, now = Date.now()) {
  const events = body && Array.isArray(body.events) ? body.events : null;
  if (!events) throw new WlanGuardError('invalid', 'events must be an array');
  if (events.length > MAX_REPORT) throw new WlanGuardError('invalid', `at most ${MAX_REPORT} events`);
  const parsed = [];
  let ignored = 0;
  for (const e of events) {
    const p = parseEvent(e, now);
    if (p) parsed.push(p); else ignored++;
  }
  parsed.sort((a, b) => a.at - b.at);
  const id = Number(peerId);
  const names = deviceNames(id);
  let accepted = 0;
  for (const ev of parsed) {
    const seen = db().prepare('SELECT 1 FROM wlan_events WHERE peer_id = ? AND uid = ?').get(id, ev.id);
    if (seen) { ignored++; continue; }
    try {
      switch (ev.kind) {
        case 'device_down': onDeviceDown(id, ev, names); break;
        case 'device_up': onDeviceUp(id, ev); break;
        case 'outage': onOutage(id, ev); break;
        case 'clear': onClear(id, ev, now); break;
        case 'sensor_down': onSensorDown(id, ev, names); break;
        case 'sensor_up': { const inc = openIncident(id, 'sensor'); if (inc) finish(inc, ev.at); break; }
        case 'deauth': onDeauth(id, ev); break;
        case 'channel': addRow(id, { uid: ev.id, kind: 'channel', level: 'info', at: ev.at, data: { from: ev.from, to: ev.to } }); break;
        default: break;
      }
      accepted++;
    } catch (e) {
      logger.error({ err: e.message, peerId: id, kind: ev.kind }, 'wlan guard: event not processed');
      ignored++;
    }
  }
  if (accepted) {
    prune(id, now);
    try { require('./eventBus').publish('wlan_guard', { peer_id: id }); } catch { /* best-effort */ }
  }
  return { accepted, ignored };
}

/**
 * Every minute (server.js): an all-clear that waited for the radio to stay quiet, figures of running alarms
 * that changed within the last 60 s.
 */
function tick(now = Date.now()) {
  const rows = db().prepare('SELECT * FROM wlan_incidents WHERE ended_at IS NULL').all().map((r) => ({ ...r, data: json(r.data, {}) || {} }));
  let n = 0;
  for (const inc of rows) {
    try {
      if (inc.clear_pending_at) {
        const last = deauthNear(inc.peer_id, now).reduce((a, r) => Math.max(a, r.at), 0);
        if (!last || now - last >= QUIET_MS) { finish(inc, Math.max(inc.clear_pending_at, last + QUIET_MS)); n++; continue; }
      }
      if (inc.data.dirty && inc.kind === 'attack' && (!inc.last_push_at || now - inc.last_push_at >= UPDATE_MS)) { refresh(inc, now); n++; }
    } catch (e) { logger.warn({ err: e.message, incident: inc.id }, 'wlan guard: tick failed'); }
  }
  return n;
}

/** "Gesehen" from the app (action `ack` on a push of wlan:<gateway>) → the incident is acknowledged. */
function onAck(changed, userId) {
  try {
    const ids = [...new Set((changed || []).map((c) => c.notification_id))];
    if (!ids.length) return 0;
    let who = null;
    try { const u = require('./users').getById(userId); who = u ? u.username : null; } catch { who = null; }
    let n = 0;
    for (const nid of ids) {
      const row = db().prepare('SELECT collapse_key FROM notifications WHERE id = ?').get(nid);
      const m = row && /^wlan:(\d+)(:sensor)?$/.exec(String(row.collapse_key || ''));
      if (!m) continue;
      n += ack(Number(m[1]), who, m[2] ? 'sensor' : 'attack') ? 1 : 0;
    }
    return n;
  } catch (e) { logger.debug({ err: e.message }, 'wlan guard: ack not recorded'); return 0; }
}

function ack(peerId, who, kind = 'attack') {
  const inc = openIncident(Number(peerId), kind);
  if (!inc || inc.acked_at) return null;
  saveIncident(inc, { acked_at: Date.now(), acked_by: who ? String(who).slice(0, 64) : null });
  return inc;
}

// ─── Retention ─────────────────────────────────────────────────────────

/** 90 days, at most 1000 rows per gateway; ended incidents of the same age. peerId null = every gateway. */
function prune(peerId = null, now = Date.now()) {
  const cutoff = now - RETENTION_DAYS * DAY_MS;
  let removed = 0;
  removed += db().prepare(`DELETE FROM wlan_events WHERE at < ?${peerId ? ' AND peer_id = ?' : ''}`).run(...(peerId ? [cutoff, peerId] : [cutoff])).changes;
  const ids = peerId ? [peerId] : db().prepare('SELECT DISTINCT peer_id FROM wlan_events').all().map((r) => r.peer_id);
  for (const id of ids) {
    removed += db().prepare(`DELETE FROM wlan_events WHERE peer_id = ? AND id NOT IN (
      SELECT id FROM wlan_events WHERE peer_id = ? ORDER BY at DESC, id DESC LIMIT ?)`).run(id, id, MAX_EVENTS).changes;
  }
  db().prepare(`DELETE FROM wlan_incidents WHERE ended_at IS NOT NULL AND ended_at < ?${peerId ? ' AND peer_id = ?' : ''}`).run(...(peerId ? [cutoff, peerId] : [cutoff]));
  return removed;
}

// ─── The tab "WLAN-Wächter" ────────────────────────────────────────────

function rowOut(r) {
  return { id: r.id, kind: r.kind, level: r.level, at: iso(r.at), end_at: iso(r.end_at), incident_id: r.incident_id, data: json(r.data, {}) || {} };
}

/** GET …/wlan/events?filter=all|alarms|radio|outage&before=<id>&limit=50 */
function events(peerId, { filter = 'all', before = null, limit = 50 } = {}) {
  const kinds = Object.prototype.hasOwnProperty.call(LOG_FILTERS, filter) ? LOG_FILTERS[filter] : null;
  const ids = homeIds(peerId);
  const n = int(limit, 1, 200) || 50;
  const args = [...ids];
  let where = `peer_id IN (${ids.map(() => '?').join(',')})`;
  if (kinds) { where += ` AND kind IN (${kinds.map(() => '?').join(',')})`; args.push(...kinds); }
  if (int(before, 1, Number.MAX_SAFE_INTEGER)) { where += ' AND id < ?'; args.push(before); }
  const rows = db().prepare(`SELECT * FROM wlan_events WHERE ${where} ORDER BY at DESC, id DESC LIMIT ?`).all(...args, n + 1);
  const names = deviceNames(peerId);
  const out = rows.slice(0, n).map((r) => {
    const o = rowOut(r);
    // device names for the log (the admin sees the addresses as well)
    const named = (list) => (Array.isArray(list) ? list.map((m) => ({ mac: m, name: names.get(m) ? (names.get(m).name || names.get(m).vendor) : null })) : undefined);
    if (o.data.down) o.data.down = named(o.data.down);
    if (o.data.ever) o.data.ever = named(o.data.ever);
    if (o.data.mac && !o.data.name && names.get(o.data.mac)) o.data.name = names.get(o.data.mac).name || names.get(o.data.mac).vendor;
    return o;
  });
  return { events: out, more: rows.length > n, retentionDays: RETENTION_DAYS, maxEvents: MAX_EVENTS };
}

function incidentOut(inc) {
  if (!inc) return null;
  const p = pushFor(inc);
  return { id: inc.id, kind: inc.kind, level: inc.level, cause: inc.cause, startedAt: iso(inc.started_at), clearPending: !!inc.clear_pending_at,
    ackedAt: iso(inc.acked_at), ackedBy: inc.acked_by, title: p.title, body: p.body, facts: p.facts, down: (inc.data.down || []).length, watched: (inc.data.watched || []).length };
}

function recipientsOf() {
  try {
    const rules = require('./notify/rules');
    const router = require('./notify/router');
    const people = new Set();
    let anyRule = null;
    for (const id of ['wlan_attack', 'wlan_outage']) {
      const r = rules.get(id);
      if (!r) continue;
      anyRule = anyRule || r;
      const rc = r.recipients;
      if (rc.admins) for (const u of router.adminIds()) people.add(u);
      if (rc.subscribers) for (const u of router.subscriberIds('alarm')) people.add(u);
      for (const u of rc.users || []) people.add(u);
      if ((rc.person_groups || []).length) { try { for (const u of require('./groups').effectiveUserIds(rc.person_groups)) people.add(u); } catch { /* no groups */ } }
    }
    return { people: people.size, enabled: !!(anyRule && anyRule.enabled && anyRule.ch_app) };
  } catch { return { people: 0, enabled: false }; }
}

/**
 * The radio sensor (stage 2) as a gateway reports it in telemetry.features.wlanguard.sensor →
 * { state: 'none' | 'unsuitable' | 'ready' | 'down', chip, bands, monitor, driver, since, lastSeen, restarts }.
 *   none        no capability `wlanguard-sensor` and no stick reported ("kein Stick")
 *   unsuitable  a Wi-Fi stick without monitor mode ("Stick ungeeignet")
 *   ready       the sensor runs
 *   down        the watchdog gave up / the stick does not answer ("ausgefallen")
 */
function sensorOf(tel) {
  const t = tel && typeof tel === 'object' ? tel : {};
  const w = t.features && t.features.wlanguard && typeof t.features.wlanguard === 'object' ? t.features.wlanguard : {};
  const x = w.sensor && typeof w.sensor === 'object' ? w.sensor : null;
  const str = (v, n) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);
  const th = x && x.threshold && typeof x.threshold === 'object' ? x.threshold : null;
  const base = x ? {
    chip: str(x.chip, 40), bands: ['2.4+5', '2.4', '5'].includes(x.bands) ? x.bands : null,
    monitor: x.monitor === true ? true : (x.monitor === false ? false : null), driver: x.driver === 'external' ? 'external' : (x.driver === 'kernel' ? 'kernel' : null),
    driverName: str(x.driverName, 32), iface: typeof x.iface === 'string' && /^[A-Za-z0-9_.-]{1,15}$/.test(x.iface) ? x.iface : null,
    since: iso(normTime(x.since)), lastSeen: iso(normTime(x.lastSeen)), restarts: int(x.restarts, 0, 1000),
    reason: typeof x.reason === 'string' && /^[a-z_]{1,32}$/.test(x.reason) ? x.reason : null,
    channel: int(x.channel, 1, 196), follow: x.follow !== false, bssids: int(x.bssids, 0, 64) || 0, auto: x.auto !== false,
    scanning: x.scanning === true, scannedAt: iso(normTime(x.scannedAt)), scan: int(x.scan, 0, Number.MAX_SAFE_INTEGER),
    flooding: x.flooding === true, deauthHour: int(x.deauthHour, 0, 1e9),
    sensitivity: SENSITIVITIES.includes(x.sensitivity) ? x.sensitivity : null,
    threshold: th ? { frames: int(th.frames, 1, 1000), broadcast: int(th.broadcast, 1, 1000), windowSec: int(th.windowSec, 1, 600) || 10 } : null,
  } : {};
  const hasCap = caps(t).includes('wlanguard-sensor');
  if (!x || (!hasCap && !base.chip)) return { state: 'none', ...base };
  if (x.monitor === false || x.state === 'unsuitable') return { state: 'unsuitable', ...base };
  if (x.state === 'off') return { state: 'off', ...base };
  if (['down', 'failed', 'error'].includes(x.state)) return { state: 'down', ...base };
  if (x.state === 'running' && hasCap) return { state: 'ready', ...base };
  return { state: base.chip ? 'down' : 'none', ...base };
}

/** The gateway of the home network with a radio sensor (its row) or null; this one first. */
function sensorHost(id, rows) {
  const self = rows.find((r) => r.id === id);
  if (self && sensorOf(telemetry(self)).state !== 'none') return self;
  return rows.find((r) => r.id !== id && sensorOf(telemetry(r)).state !== 'none') || null;
}

/**
 * GET …/wlan — everything the tab shows. The outage watcher runs on this gateway by default; it can run on
 * another gateway of the home network instead (e.g. the NAS) — then the tab shows and edits the settings of
 * that gateway (`settingsGatewayId`). No IP addresses go to the page. The MAC address of a device is
 * printed in its row (to match it with the manufacturer's app, e.g. "Gerätezustand" in the Ring app) —
 * on this admin page only, never in a push or a plugin hook.
 */
function view(peerId, now = Date.now()) {
  const g = require('./gatewayFeatures').needGateway(peerId);
  const id = g.id;
  const rows = gatewayRows(homeIds(id));
  const watcher = watcherOf(id);
  const sid = settingsOf(watcher).enabled ? watcher : id;
  const s = settingsOf(sid);
  const self = rows.find((r) => r.id === id) || { id, name: g.name, platform: null, last_health: g.last_health };
  const srow = rows.find((r) => r.id === sid) || self;
  const tel = telemetry(self);
  const stel = telemetry(srow);
  const wt = stel.features && stel.features.wlanguard && typeof stel.features.wlanguard === 'object' ? stel.features.wlanguard : null;
  const live = new Map();
  for (const d of wt && Array.isArray(wt.devices) ? wt.devices : []) { const mac = normMac(d && d.mac); if (mac) live.set(mac, d); }
  const names = deviceNames(id);
  const watched = new Map(s.devices.map((d) => [d.mac, d]));
  const cands = [];
  const seenMac = new Set();
  for (const gid of [sid, id]) {
    for (const r of db().prepare('SELECT id, mac, name, hostname, vendor, online, random_mac, guest FROM netwatch_devices WHERE peer_id = ? ORDER BY lower(COALESCE(name, hostname, vendor, mac))').all(gid)) {
      const mac = normMac(r.mac);
      if (mac && !seenMac.has(mac)) { seenMac.add(mac); cands.push({ ...r, mac }); }
    }
  }
  const devOut = (mac, nw) => {
    const w = watched.get(mac) || null;
    const l = live.get(mac) || null;
    const learnUntil = w && w.addedAt ? w.addedAt + LEARN_MS : null;
    return {
      mac, deviceId: nw ? nw.id : null,
      name: nw ? (nw.name || nw.hostname || null) : (names.get(mac) ? names.get(mac).name : null),
      // "Umbenennen": the own name of the network watch over the host name; empty = back to the host name
      hostname: nw ? nw.hostname || null : null, named: !!(nw && nw.name), renamable: !!nw,
      vendor: nw ? nw.vendor : (names.get(mac) ? names.get(mac).vendor : null),
      online: nw ? nw.online === 1 : null, randomMac: nw ? nw.random_mac === 1 : false,
      // "Gast (Besuch)" in the network watch: shown marked, never proposed (last, unticked) — ticking it stays possible
      guest: !!(nw && nw.guest === 1),
      watched: !!w, tolerance: w ? w.tolerance : null, learning: !!(learnUntil && learnUntil > now), learnUntil: iso(learnUntil),
      learnDay: w && w.addedAt && learnUntil > now ? Math.min(LEARN_MS / DAY_MS, Math.floor((now - w.addedAt) / DAY_MS) + 1) : null,
      state: l && ['up', 'down', 'unknown'].includes(l.state) ? l.state : null, since: l ? iso(normTime(l.since, now)) : null,
      dropouts: l && int(l.dropouts, 0, 1e6) != null ? l.dropouts : null, longTolerance: l ? l.tolerance === 'long' : null,
    };
  };
  const devices = [];
  for (const d of s.devices) devices.push(devOut(d.mac, cands.find((x) => x.mac === d.mac) || null));
  // the household's devices first; guests (netwatch "Gast") after them — they are not proposed
  for (const nw of cands) if (!watched.has(nw.mac) && nw.guest !== 1) devices.push(devOut(nw.mac, nw));
  for (const nw of cands) if (!watched.has(nw.mac) && nw.guest === 1) devices.push(devOut(nw.mac, nw));
  const attack = openIncident(sid, 'attack');
  const host = sensorHost(id, rows);
  const sensorInc = openIncident(host ? host.id : id, 'sensor') || openIncident(id, 'sensor');
  const sensor = host ? { ...sensorOf(telemetry(host)), gatewayId: host.id, gatewayName: host.name, onThis: host.id === id } : { state: 'none', gatewayId: null, gatewayName: null, onThis: false };
  if (sensorInc) sensor.state = 'down';
  if (host) {
    // the settings of the gateway with the stick; networks by name and band, never an address
    const hs = settingsOf(host.id).sensor;
    sensor.settings = { enabled: hs.enabled, channel: hs.channel, sensitivity: hs.sensitivity, auto: !hs.bssids.length && !hs.nets.length, scanAt: iso(hs.scanAt) };
    sensor.networks = networksView(telemetry(host), hs);
    sensor.thresholds = THRESHOLDS;
  }
  const sg = s.enabled ? sensorGateway(sid) : null;
  const level = attack ? attack.level : (sensorInc ? 'medium' : 'quiet');
  return {
    gateway: { id, name: g.name, platform: self.platform || null, version: typeof tel.gateway_version === 'string' ? tel.gateway_version : null },
    supported: caps(tel).includes('wlanguard'),
    minGateway: MIN_GATEWAY,
    settingsGatewayId: sid,
    settings: { enabled: s.enabled, minDown: s.minDown, effectiveMinDown: effectiveMinDown(s), devices: s.devices.map((d) => ({ mac: d.mac, tolerance: d.tolerance })) },
    limits: { maxDevices: MAX_DEVICES, intervalSec: INTERVAL_S, learnDays: LEARN_MS / DAY_MS, retentionDays: RETENTION_DAYS, maxEvents: MAX_EVENTS },
    // "Ausfall-Wächter läuft auf": this gateway by default, or another gateway of the home network
    home: rows.map((r) => {
      const t = telemetry(r);
      return { id: r.id, name: r.name, platform: r.platform || null, self: r.id === id, supported: caps(t).includes('wlanguard'), sensor: sensorOf(t).state !== 'none', watcher: settingsOf(r.id).enabled };
    }),
    watcherId: settingsOf(watcher).enabled ? watcher : null,
    state: {
      level,
      running: !!(wt && wt.enabled),
      lastCheckAt: wt ? iso(normTime(wt.lastOkAt, now)) : null,
      lastError: wt && wt.lastError && typeof wt.lastError.message === 'string' ? wt.lastError.message.slice(0, 200) : null,
      watched: s.devices.length,
      down: wt && int(wt.down, 0, 1000) != null ? wt.down : null,
      router: wt && wt.router && typeof wt.router === 'object' ? { up: wt.router.up === true ? true : wt.router.up === false ? false : null } : null,
      incident: incidentOut(attack),
      sensorIncident: incidentOut(sensorInc),
    },
    devices,
    sensorGateway: sg ? { gatewayId: sg.gatewayId, name: sg.name, state: wt && wt.sensorGateway && ['up', 'down', 'unknown'].includes(wt.sensorGateway.state) ? wt.sensorGateway.state : null } : null,
    // stage 2 (wlanwache): the variants "kein Stick", "Stick ungeeignet", "ausgefallen", "bereit"
    sensor,
    recipients: recipientsOf(),
  };
}

/**
 * "Umbenennen" in the tab: the name of the device in the network watch (netwatch.update, on every gateway
 * of the home network) — the list "Heimnetz", the tab and every other place that shows netwatch names
 * follow. `name` empty or null = back to the host name. The device is looked up by its MAC among the
 * devices the tab lists (this gateway and the gateway the outage watcher runs on).
 */
function rename(peerId, mac, name, meta = {}) {
  const g = require('./gatewayFeatures').needGateway(peerId);
  const m = normMac(mac);
  if (!m) throw new WlanGuardError('invalid', 'mac: a MAC address');
  if (name !== null && typeof name !== 'string') throw new WlanGuardError('invalid', 'name: text or null');
  const watcher = watcherOf(g.id);
  const gids = [...new Set([settingsOf(watcher).enabled ? watcher : g.id, g.id, ...homeIds(g.id)])];
  let row = null;
  for (const gid of gids) {
    row = db().prepare('SELECT id, peer_id, mac FROM netwatch_devices WHERE peer_id = ?').all(gid).find((r) => normMac(r.mac) === m) || null;
    if (row) break;
  }
  if (!row) throw new WlanGuardError('not_found', 'device not found');
  const nw = require('./netwatch');
  nw.update(row.peer_id, row.id, { name: typeof name === 'string' && name.trim() ? name : null }, { ip: meta.ip, user: meta.user });
  return view(g.id);
}

/**
 * The badge "WLAN-Wache" (fleet card, head of the detail page) and the check in "Zustand": only for a
 * gateway with the capability `wlanguard`, else null.
 * → { state: 'alarm' | 'sensor' | 'watch', armed, watched, sensor: none | unsuitable | ready | down, runsOn }
 *   alarm   an alarm runs (outage watcher or radio sensor), or the radio sensor is down     (red)
 *   sensor  the radio sensor (stage 2, `wlanguard-sensor`) reports and runs                 (green)
 *   watch   the outage watcher only, no sensor                                              (grey)
 */
function badge(peerId, tel) {
  const t = tel && typeof tel === 'object' ? tel : {};
  if (!caps(t).includes('wlanguard')) return null;
  const id = Number(peerId);
  const w = t.features && t.features.wlanguard && typeof t.features.wlanguard === 'object' ? t.features.wlanguard : {};
  const sensor = sensorOf(t).state;
  let watcher = id;
  let alarm = false;
  let watched = 0;
  let armed = false;
  try {
    watcher = watcherOf(id);
    const ws = settingsOf(watcher);
    armed = ws.enabled;
    watched = armed ? ws.devices.length : 0;
    alarm = !!openIncident(id, 'sensor') || (armed && !!openIncident(watcher, 'attack'));
  } catch { alarm = false; }
  const out = { armed, watched, sensor, runsOn: armed && watcher !== id ? watcher : null };
  if (alarm || sensor === 'down' || (w.sensorGateway && w.sensorGateway.state === 'down')) return { state: 'alarm', ...out };
  if (sensor === 'ready') return { state: 'sensor', ...out };
  return { state: 'watch', ...out };
}

/** The row "WLAN-Wächter" of the card "Heimnetz im Blick" (features overview `wlan`). */
function featurePart(peerId, tel) {
  const id = Number(peerId);
  const t = tel && typeof tel === 'object' ? tel : {};
  const watcher = watcherOf(id);
  const ws = settingsOf(watcher);
  const own = settingsOf(id);
  const sensor = sensorOf(t);
  return {
    supported: caps(t).includes('wlanguard'), minGateway: MIN_GATEWAY,
    // on: the guard of this home network is armed (here or on another gateway)
    enabled: ws.enabled, here: own.enabled, runsOn: ws.enabled && watcher !== id ? { id: watcher, name: gatewayName(watcher) } : null,
    watched: ws.enabled ? ws.devices.length : own.devices.length, sensor: { state: sensor.state, chip: sensor.chip || null },
  };
}

/** Hint for the push "Gateway offline" of a gateway with the guard (docs: question 11). */
function guards(peerId) {
  try { return settingsOf(peerId).enabled; } catch { return false; }
}

module.exports = {
  onLineLoss,
  WlanGuardError, MIN_GATEWAY, MAX_DEVICES, LEARN_MS, INTERVAL_S, CORRELATE_MS, QUIET_MS, UPDATE_MS, RETENTION_DAYS, MAX_EVENTS, MAX_REPORT,
  TOLERANCES, CAUSES, LOG_FILTERS, DEFAULTS,
  normalizeSettings, normalizeSensor, patchField, sensorRequest, gatewayTelemetry, networksView, netKey, THRESHOLDS, effectiveMinDown, configPayload, afterSet, watcherOf, sensorGateway, homeIds,
  ingest, parseEvent, tick, onAck, ack, prune, events, view, rename, pushFor, guards, badge, sensorOf, featurePart,
};
