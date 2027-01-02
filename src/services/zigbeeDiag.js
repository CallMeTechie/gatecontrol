'use strict';

// Zigbee-Diagnose (the approved draft "Zigbee-Diagnose", the gateway's docs/radio.md "Diagnose"): how well the
// Zigbee network of a gateway runs, which devices have trouble and why — for administrators in the tab "Funk".
// The gateway works it out (deCONZ: last seen, reachable, drop-outs, battery, its WebSocket events, the Pi's own
// checks; zigbee2mqtt also the link quality and the network map); the server only asks, checks and cuts what it
// gets, adds names and rooms of the Smart Home plugin (hook zigbeeDiag, best-effort), runs the guided change of the
// channel with its locks and sends the notices of the topic „Zigbee-Funk“.
//
//   capabilities of the gateway: radio-diag (diagnosis, events, Wi-Fi), radio-channel (channel change),
//   radio-netmap (zigbee2mqtt network map)
//   management calls (gateways.mgmtCall): /api/radio/zigbee/diag, /diag/wifi, /events, /netmap, /netmap/result,
//   /channel/plan, /channel/change, /channel/status
//
// The change of the channel is guided, never automatic: "Jetzt" goes to the gateway at once, "Heute Nacht um
// 03:00" (server time zone) waits here (settings zigbee_channel_plan_<id>) and runs from the minute timer — the locks
// (home alarm armed, firmware update, deCONZ not running, gateway offline) are checked again at that moment; a
// planned change that cannot run is dropped with a notice. The gateway makes a backup first and checks for 24 hours
// which devices followed (job.followed / job.missing).
//
// Notices (topic radio „Zigbee-Funk“, admins, on by default): every 15 minutes the server asks the diagnosis of
// gateways with radio-diag (online, Zigbee running) and reports from its findings: device_gone (router after 1 h,
// battery devices after twice their usual interval, at least 25 h — the gateway works that out), router_nightly
// ("Wandschalter?") and the milder router_flaky_daily / router_weak_daily (once per device, again after 7 days without
// the finding), restarts / rf_disconnected (when restarts.last is new), undervoltage (when its count grows) and,
// after a change of the channel, the devices that did not follow (after 30 minutes and after 24 hours).
// The texts of the notices are i18n keys push.body.<type> with the values of the activity details (notify/hub.js).
//
// Rooms are known only here (Smart Home plugin), so the server checks router_nightly against the other routers of
// the same room: were they reachable in the hours the router was gone, a wall switch is unlikely (it would cut the
// room) — the finding becomes router_weak_daily (warn, "schwache Funkverbindung") and the score moves up by the
// difference of the weights (bad 15 − warn 4).
// „Batterie schwach“ comes from the Smart Home plugin already and is not sent again.

const { getDb } = require('../db/connection');
const logger = require('../utils/logger');

const MIN_DIAG_GATEWAY = '1.67.0';
const STACKS = ['deconz', 'zigbee2mqtt'];
const DECONZ_CHANNELS = [11, 15, 20, 25];
const SEVERITIES = ['bad', 'warn', 'info'];
const SEV_RANK = { bad: 0, warn: 1, info: 2 };
const KINDS = ['router', 'end', 'coordinator'];
const POWERS = ['mains', 'battery'];
const STATES = ['ok', 'warn', 'bad'];
const EVENT_KINDS = ['trigger', 'rule', 'state', 'reach', 'cmd'];
const JOB_STATES = ['scheduled', 'running', 'checking', 'done', 'failed'];
const JOB_STEPS = ['backup', 'announce', 'switch', 'verify'];
const NETMAP_STATES = ['idle', 'running', 'done', 'failed'];
const RELATIONS = ['parent', 'child', 'sibling', 'none', 'previous_child'];
const RESTART_REASONS = ['exit', 'rf_lost', 'auto_reconnect'];
const BT_MODES = ['off', 'passive', 'active'];
const MAC_RE = /^([0-9a-f]{2}:){7}[0-9a-f]{2}$/;
const ID_RE = /^[A-Za-z0-9_:.-]{1,64}$/;
const CODE_RE = /^[a-z0-9_]{1,40}$/;
const PARAM_KEY_RE = /^[a-z][A-Za-z0-9_]{0,23}$/;
const FORBIDDEN_KEYS = new Set(['constructor', 'prototype', 'hasOwnProperty', 'toString', 'valueOf']);
function paramKey(k) { return PARAM_KEY_RE.test(k) && !FORBIDDEN_KEYS.has(k); }
const JOB_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const BACKUP_ID_RE = /^\d{8}-\d{6}-[0-9a-f]{6}$/;
const HISTORY_RE = /^[01-]{1,168}$/;
const IFACE_RE = /^[A-Za-z0-9._-]{1,15}$/;
const MAX_DEVICES = 256;
const MAX_FINDINGS = 64;
// the gateway keeps up to 5000, it hands out at most 2000 per call (gateway docs/radio.md „Zigbee-Diagnose“)
const MAX_EVENTS = 2000;
const MAX_EVENT_DEVICES = 32;
const WIFI_ERRORS = ['no_interface', 'interface_down', 'scan_failed', 'too_soon', 'not_measured'];
const NETMAP_ERRORS = ['timeout', 'failed'];
const DEFAULT_EVENTS = 500;
const POLL_MS = 15 * 60 * 1000;
const HOOK_MS = 3000;
const NIGHT_MIN = 3 * 60;
const CHECK_30_MS = 30 * 60 * 1000;
const CHECK_24_MS = 24 * 3600 * 1000;
const RECENT_RESTART_MS = 6 * 3600 * 1000;
// a router gone daily: notified once per device, again after 7 days without the finding
const DAILY_RELEASE_MS = 7 * 24 * 3600 * 1000;
const DAILY_KINDS = { router_nightly: 'nightly', router_flaky_daily: 'flaky', router_weak_daily: 'flaky' };
// the room check: another router of the room reachable in ≥ 80 % (and at least 4) of the hours the router was gone
const WEAK_UP_SHARE = 0.8;
const WEAK_MIN_HOURS = 4;
const WEIGHT_GAIN = 15 - 4;
const SMARTHOME_PLUGIN = 'gatecontrol-smarthome';
const ANSWERS = {
  not_running: 'not_running', key_needed: 'not_running', feature_disabled: 'unavailable', busy: 'busy', firmware_update: 'firmware_update',
  same: 'same', invalid_request: 'invalid', no_wifi: 'no_wifi', too_soon: 'too_soon', not_z2m: 'not_z2m', not_deconz: 'not_deconz', not_found: 'not_found',
  service_outdated: 'service_outdated', deconz_failed: 'deconz_failed', not_scheduled: 'not_found',
};

function db() { return getDb(); }
function hr() { return require('./homeRadio'); }
function gf() { return require('./gatewayFeatures'); }
function RadioError(code, message) { return new (hr().RadioError)(code, message); }

// ─── small checks ─────────────────────────────────────────────────────

function oneOf(v, list, dflt = null) { return list.includes(v) ? v : dflt; }
function intIn(v, lo, hi) { return Number.isInteger(v) && v >= lo && v <= hi ? v : null; }
function boolOrNull(v) { return typeof v === 'boolean' ? v : null; }
function isoOrNull(v) {
  if (typeof v !== 'string' || v.length > 40) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}
function clean(v, n) {
  if (typeof v !== 'string') return '';
  let out = '';
  for (const ch of v) { const c = ch.codePointAt(0); out += c < 32 || c === 127 ? ' ' : ch; }
  return out.trim().replace(/\s+/g, ' ').slice(0, n);
}
/** An IEEE address of the gateway (deCONZ: maybe with an endpoint "-0b") → aa:bb:…:hh or null. */
function macOf(v) {
  if (typeof v !== 'string') return null;
  let m = v.trim().toLowerCase().replace(/-[0-9a-f]{2,4}$/, '');
  if (/^0x[0-9a-f]{16}$/.test(m)) m = m.slice(2).match(/../g).join(':');
  return MAC_RE.test(m) ? m : null;
}
function macs(list, max) {
  const out = [];
  for (const x of Array.isArray(list) ? list.slice(0, max * 2) : []) {
    const m = macOf(x);
    if (m && !out.includes(m)) out.push(m);
    if (out.length >= max) break;
  }
  return out;
}
function arr(v, max) { return Array.isArray(v) ? v.slice(0, max) : []; }
/** A small value: a number, a flag, a short text or an object of up to 8 such values (events, finding params). */
function smallValue(v, depth = 0) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') return clean(v, 80);
  if (v && typeof v === 'object' && !Array.isArray(v) && depth === 0) {
    const out = {};
    let n = 0;
    for (const [k, x] of Object.entries(v)) {
      if (n >= 8) break;
      if (!paramKey(k)) continue;
      const c = smallValue(x, 1);
      if (c === null || (typeof c === 'object')) continue;
      out[k] = c;
      n += 1;
    }
    return out;
  }
  return null;
}

// ─── the gateway's answers, checked and cut ───────────────────────────

function cleanFinding(f) {
  if (!f || typeof f !== 'object' || typeof f.code !== 'string' || !CODE_RE.test(f.code)) return null;
  const params = {};
  if (f.params && typeof f.params === 'object' && !Array.isArray(f.params)) {
    let n = 0;
    for (const [k, v] of Object.entries(f.params)) {
      if (n >= 8) break;
      if (!paramKey(k)) continue;
      const c = typeof v === 'string' ? clean(v, 40) : smallValue(v, 1);
      if (c === null || typeof c === 'object' || c === '') continue;
      params[k] = c;
      n += 1;
    }
  }
  return {
    id: typeof f.id === 'string' && ID_RE.test(f.id) ? f.id : f.code,
    code: f.code,
    severity: oneOf(f.severity, SEVERITIES, 'info'),
    devices: macs(f.devices, 16),
    params,
    since: isoOrNull(f.since),
  };
}

function cleanDevice(d) {
  if (!d || typeof d !== 'object') return null;
  const mac = macOf(d.mac || d.ieee);
  if (!mac) return null;
  return {
    mac,
    name: clean(d.name, 48) || null,
    model: clean(d.model, 48) || null,
    kind: oneOf(d.kind, KINDS, 'end'),
    power: oneOf(d.power, POWERS),
    lastSeen: isoOrNull(d.lastSeen),
    reachable: boolOrNull(d.reachable),
    flaps24h: intIn(d.flaps24h, 0, 99999),
    // short drop-outs (< 10 min) in 24 h — only gateways from the fix of the daily pattern send it
    short24h: intIn(d.short24h, 0, 99999),
    battery: intIn(d.battery, 0, 100),
    lqi: intIn(d.lqi, 0, 255),
    parent: macOf(d.parent),
    state: oneOf(d.state, STATES, 'ok'),
    reasons: arr(d.reasons, 6).filter((r) => typeof r === 'string' && CODE_RE.test(r)),
    interval: intIn(d.interval, 0, 7 * 86400),
    history: typeof d.history === 'string' && HISTORY_RE.test(d.history) ? d.history : null,
  };
}

function cleanHost(h) {
  if (!h || typeof h !== 'object') return null;
  const uv = h.undervoltage && typeof h.undervoltage === 'object' ? h.undervoltage : null;
  const br = h.backupRestored && typeof h.backupRestored === 'object' ? h.backupRestored : null;
  return {
    usb3: Array.isArray(h.usb3) ? arr(h.usb3, 8).filter((x) => x && typeof x === 'object').map((x) => ({ name: clean(x.name, 48) || null })) : null,
    undervoltage: uv ? { now: uv.now === true, count: intIn(uv.count, 0, 1e6) || 0 } : null,
    wifiUsed: boolOrNull(h.wifiUsed),
    bluetooth: oneOf(h.bluetooth, BT_MODES),
    rfConnected: boolOrNull(h.rfConnected),
    rfSince: isoOrNull(h.rfSince),
    firmware: typeof h.firmware === 'string' && /^0x[0-9a-f]{1,8}$/i.test(h.firmware) ? h.firmware.toLowerCase() : null,
    firmwareCurrent: boolOrNull(h.firmwareCurrent),
    backupRestored: br && isoOrNull(br.at) ? { from: isoOrNull(br.from), at: isoOrNull(br.at) } : null,
  };
}

function cleanChannel(c, stack) {
  const x = c && typeof c === 'object' ? c : {};
  const allowed = [...new Set(arr(x.allowed, 16).filter((n) => intIn(n, 11, 26) !== null))].sort((a, b) => a - b);
  return {
    current: intIn(x.current, 11, 26),
    best: intIn(x.best, 11, 26),
    allowed: allowed.length ? allowed : (stack === 'zigbee2mqtt' ? [11, 15, 20, 25] : DECONZ_CHANNELS.slice()),
  };
}

function cleanWifi(w) {
  if (!w || typeof w !== 'object') return null;
  const own = w.own && typeof w.own === 'object' ? w.own : null;
  const per = [];
  for (const p of arr(w.perChannel, 32)) {
    if (!p || typeof p !== 'object') continue;
    const ch = intIn(p.ch, 1, 14);
    if (ch === null || per.some((q) => q.ch === ch)) continue;
    per.push({ ch, count: intIn(p.count, 0, 999) || 0, strongest: intIn(p.strongest, -120, 0), width: oneOf(p.width, [20, 40, 80, 160], 20) });
  }
  // the single networks (channel, width, signal — never names): the width per channel; without perChannel also count and signal
  const fromNetworks = per.length === 0;
  for (const n of arr(w.networks, 60)) {
    if (!n || typeof n !== 'object') continue;
    const ch = intIn(n.ch, 1, 14);
    if (ch === null) continue;
    const width = oneOf(n.width, [20, 40, 80, 160], 20);
    const signal = intIn(n.signal, -120, 0);
    let q = per.find((x) => x.ch === ch);
    if (!q) {
      if (!fromNetworks) continue;
      q = { ch, count: 0, strongest: null, width: 20 };
      per.push(q);
    }
    if (width > q.width) q.width = width;
    if (fromNetworks) {
      q.count += 1;
      if (signal !== null && (q.strongest === null || signal > q.strongest)) q.strongest = signal;
    }
  }
  per.sort((a, b) => a.ch - b.ch);
  return {
    at: isoOrNull(w.at),
    iface: typeof w.iface === 'string' && IFACE_RE.test(w.iface) ? w.iface : null,
    source: oneOf(w.source, ['builtin', 'usb'], null),
    own: own ? { band: oneOf(String(own.band), ['2.4', '5', '6']), channel: intIn(own.channel, 1, 233) } : null,
    perChannel: per,
  };
}

function cleanRestarts(r) {
  if (!r || typeof r !== 'object') return null;
  return { count7d: intIn(r.count7d, 0, 9999) || 0, last: isoOrNull(r.last), lastReason: oneOf(r.lastReason, RESTART_REASONS), upSince: isoOrNull(r.upSince) };
}

/** The answer of …/diag → the diagnosis (or null). */
function cleanDiag(d) {
  if (!d || typeof d !== 'object') return null;
  const stack = oneOf(d.stack, STACKS, 'deconz');
  return {
    at: isoOrNull(d.at),
    stack,
    score: intIn(d.score, 0, 100),
    findings: arr(d.findings, MAX_FINDINGS).map(cleanFinding).filter(Boolean),
    devices: arr(d.devices, MAX_DEVICES).map(cleanDevice).filter(Boolean).filter((x, i, a) => a.findIndex((y) => y.mac === x.mac) === i),
    host: cleanHost(d.host),
    channel: cleanChannel(d.channel, stack),
    wifi: cleanWifi(d.wifi),
    restarts: cleanRestarts(d.restarts),
    // the gateway's own state: Zigbee not running → no score, no findings; why the Wi-Fi around is missing;
    // the job of a change of the channel (as …/channel/status)
    running: d.running === false ? false : true,
    wifiError: oneOf(d.wifiError, WIFI_ERRORS),
    channelJob: cleanJob(d.channelJob),
  };
}

/** telemetry.features.radio.zigbee.diag → { score, findings, worst, at } or null. */
function cleanSummary(s) {
  if (!s || typeof s !== 'object') return null;
  return { score: intIn(s.score, 0, 100), findings: intIn(s.findings, 0, 999) || 0, worst: oneOf(s.worst, SEVERITIES), at: isoOrNull(s.at) };
}

function cleanPlan(p) {
  const x = p && typeof p === 'object' ? p : {};
  const scores = [];
  for (const s of arr(x.scores, 16)) {
    if (!s || typeof s !== 'object') continue;
    const ch = intIn(s.ch, 11, 26);
    if (ch === null || scores.some((q) => q.ch === ch)) continue;
    const why = (Array.isArray(s.why) ? s.why : [s.why]).filter((w) => typeof w === 'string' && CODE_RE.test(w)).slice(0, 4);
    scores.push({ ch, score: intIn(s.score, 0, 100), why });
  }
  scores.sort((a, b) => a.ch - b.ch);
  return { current: intIn(x.current, 11, 26), best: intIn(x.best, 11, 26), scores };
}

function cleanJob(j) {
  if (!j || typeof j !== 'object') return null;
  const err = j.error && typeof j.error === 'object' && typeof j.error.code === 'string' && CODE_RE.test(j.error.code) ? { code: j.error.code } : null;
  return {
    id: typeof j.id === 'string' && JOB_ID_RE.test(j.id) ? j.id : null,
    state: oneOf(j.state, JOB_STATES, 'failed'),
    step: oneOf(j.step, JOB_STEPS),
    at: isoOrNull(j.at),
    from: intIn(j.from, 11, 26),
    to: intIn(j.to, 11, 26),
    backup: typeof j.backup === 'string' && BACKUP_ID_RE.test(j.backup) ? j.backup : null,
    startedAt: isoOrNull(j.startedAt),
    finishedAt: isoOrNull(j.finishedAt),
    followed: macs(j.followed, MAX_DEVICES),
    missing: macs(j.missing, MAX_DEVICES),
    error: err,
    switchedAt: isoOrNull(j.switchedAt),
    // the state after 30 minutes (the gateway's, for the notice)
    report30: j.report30 && typeof j.report30 === 'object' ? { at: isoOrNull(j.report30.at), missing: macs(j.report30.missing, MAX_DEVICES) } : null,
  };
}

function cleanNetmap(n) {
  const x = n && typeof n === 'object' ? n : {};
  const nodes = [];
  for (const v of arr(x.nodes, MAX_DEVICES)) {
    const ieee = v && macOf(v.ieee);
    if (!ieee || nodes.some((q) => q.ieee === ieee)) continue;
    nodes.push({ ieee, name: clean(v.name, 48) || null, kind: oneOf(v.kind, KINDS, 'end') });
  }
  const known = new Set(nodes.map((v) => v.ieee));
  const links = [];
  for (const l of arr(x.links, 1024)) {
    if (!l || typeof l !== 'object') continue;
    const source = macOf(l.source);
    const target = macOf(l.target);
    if (!source || !target || source === target || !known.has(source) || !known.has(target)) continue;
    links.push({ source, target, lqi: intIn(l.lqi, 0, 255), relationship: oneOf(l.relationship, RELATIONS), depth: intIn(l.depth, 0, 15) });
  }
  const error = x.error && typeof x.error === 'object' ? oneOf(x.error.code, NETMAP_ERRORS) : null;
  return { state: oneOf(x.state, NETMAP_STATES, 'idle'), at: isoOrNull(x.at), nodes, links, error: error ? { code: error } : null };
}

function cleanEvent(e) {
  if (!e || typeof e !== 'object') return null;
  const t = isoOrNull(e.t);
  const kind = oneOf(e.kind, EVENT_KINDS);
  if (!t || !kind) return null;
  const out = { t, kind };
  const ieee = macOf(e.ieee);
  if (ieee) out.ieee = ieee;
  if (typeof e.rule === 'string' && clean(e.rule, 40)) out.rule = clean(e.rule, 40);
  const v = smallValue(e.value);
  out.value = v === undefined ? null : v;
  return out;
}

// ─── capabilities ─────────────────────────────────────────────────────

function caps(tel) { return tel && Array.isArray(tel.capabilities) ? tel.capabilities : []; }
function diagSupported(tel) { return hr().supported(tel) && caps(tel).includes('radio-diag'); }
function channelSupported(tel) { return hr().supported(tel) && caps(tel).includes('radio-channel'); }
function netmapSupported(tel) { return hr().supported(tel) && caps(tel).includes('radio-netmap'); }

function gatewayOf(peerId) { return gf().needGateway(peerId); }
function needCap(g, cap) {
  const tel = gf().telemetryOf(g);
  if (!hr().supported(tel) || !caps(tel).includes(cap)) throw RadioError('gateway_unsupported', 'the gateway is too old for the Zigbee diagnosis (from ' + MIN_DIAG_GATEWAY + ')');
  return tel;
}
function stackOf(peerId) { return hr().normalizeSettings(gf().get(peerId).radio).stack; }

function mgmt(peerId, p, body, timeoutMs, maxBytes) {
  return require('./gateways').mgmtCall(peerId, p, body || {}, timeoutMs, { maxBytes: maxBytes || 16384 });
}
function answerError(r) {
  if (!r) return RadioError('gateway_unreachable', 'the gateway does not answer');
  if (r.status === 404) return RadioError('gateway_unsupported', 'the gateway does not know this yet');
  const err = r.body && typeof r.body.error === 'string' ? r.body.error : null;
  const e = RadioError(ANSWERS[err] || 'gateway_error', err || ('gateway answered ' + r.status));
  if (err === 'too_soon' && r.body && Number.isInteger(r.body.retryAfter)) e.retryAfter = Math.max(0, Math.min(r.body.retryAfter, 3600));
  // why the Wi-Fi cannot be measured (409 no_wifi with reason)
  if (r.body && typeof r.body.reason === 'string' && WIFI_ERRORS.includes(r.body.reason)) e.reason = r.body.reason;
  return e;
}

/** The part of the tab "Funk" (GET /radio): what the gateway can, its short summary. */
function viewPart(tel) {
  const r = tel && tel.features && tel.features.radio && tel.features.radio.zigbee;
  return {
    supported: diagSupported(tel),
    channelSupported: channelSupported(tel),
    netmapSupported: netmapSupported(tel),
    minGateway: MIN_DIAG_GATEWAY,
    summary: diagSupported(tel) && r ? cleanSummary(r.diag) : null,
  };
}

// ─── names and rooms of the Smart Home plugin (hook zigbeeDiag) ───────

// Where „Kette öffnen" of a hint leads — always inside the Smart Home plugin (/plugins/gatecontrol-smarthome + path):
// a page of it with an optional focus (`/rules?focus=chain:12`, the focus as routes/plugins.js takes it), a bare focus
// (`?focus=chain:12`) or a hash (`#…`). Never a scheme, a host, `//`, `..` or anything else.
const HINT_PATH_RE = /^(?=.)(?:#[A-Za-z0-9/_:.-]{0,120}|(?:\/[a-z0-9][a-z0-9_-]{0,39})?(?:\?focus=[a-z]{2,12}:[A-Za-z0-9:._-]{1,64})?)$/;
// Smart Home 1.29.0 sends `#chain:<id>`, which never reaches the page's frame: → its page "Logikketten" with that focus
const LEGACY_CHAIN_RE = /^#chain:([0-9]{1,10})$/;
/** A hint's path → a safe relative path inside the plugin, or null. */
function hintPath(v) {
  if (typeof v !== 'string' || !v || v.length > 140) return null;
  const m = LEGACY_CHAIN_RE.exec(v);
  if (m) return `/rules?focus=chain:${m[1]}`;
  return HINT_PATH_RE.test(v) ? v : null;
}

/**
 * Ask the Smart Home plugin for names, rooms and hints of a gateway's devices (best-effort, ≤ 3 s).
 * → { devices: Map(mac → { name, room }), hints: [{ code, chain: { id, name }, path }], rooms: bool } — empty without it.
 */
async function pluginInfo(peerId, devices) {
  const out = { devices: new Map(), hints: [], rooms: false };
  let plugin = null;
  try { plugin = require('./plugins/registry').get(SMARTHOME_PLUGIN); } catch { plugin = null; }
  if (!plugin) return out;
  let res;
  try {
    const runtime = require('./plugins/runtime');
    if (runtime.info(plugin.id).state !== 'running') return out;
    res = await runtime.call(plugin.id, 'zigbeeDiag', { gatewayId: Number(peerId), devices: devices.map((d) => ({ mac: d.mac, name: d.name })) }, module.exports._hookMs || HOOK_MS);
  } catch { return out; }
  if (!res || typeof res !== 'object') return out;
  for (const d of arr(res.devices, MAX_DEVICES)) {
    const mac = d && macOf(d.mac);
    if (!mac) continue;
    const room = clean(d.room, 40) || null;
    if (room) out.rooms = true;
    out.devices.set(mac, { name: clean(d.name, 48) || null, room });
  }
  for (const x of arr(res.hints, 16)) {
    if (!x || x.code !== 'server_chain' || !x.chain || typeof x.chain !== 'object') continue;
    const name = clean(x.chain.name, 60);
    const id = typeof x.chain.id === 'string' || Number.isSafeInteger(x.chain.id) ? clean(String(x.chain.id), 40) : '';
    if (!name || !id) continue;
    // a path inside the plugin only (a page with a focus, or a hash), never a link elsewhere
    const p = hintPath(x.path);
    out.hints.push({ code: 'server_chain', chain: { id, name }, path: p });
  }
  return out;
}

/**
 * Findings the server adds: rooms with battery devices but no router with mains (no_router_room) — only with
 * rooms from the plugin — and chains of the plugin that run on the server with a deCONZ trigger (server_chain).
 */
function serverFindings(diag, info) {
  const out = [];
  const nightly = new Set();
  for (const f of diag.findings) if (f.code === 'router_nightly' || f.code === 'router_weak_daily') f.devices.forEach((m) => nightly.add(m));
  if (info.rooms) {
    const rooms = new Map();
    for (const d of diag.devices) {
      if (!d.room || d.kind === 'coordinator') continue;
      if (!rooms.has(d.room)) rooms.set(d.room, []);
      rooms.get(d.room).push(d);
    }
    for (const [room, list] of rooms) {
      const battery = list.filter((d) => d.kind === 'end' || d.power === 'battery');
      if (!battery.length) continue;
      const steady = list.some((d) => d.kind === 'router' && d.power !== 'battery' && d.reachable !== false && !nightly.has(d.mac));
      if (steady) continue;
      const trouble = battery.some((d) => d.state !== 'ok');
      out.push({ id: 'no_router_room:' + room.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40), code: 'no_router_room', severity: trouble ? 'bad' : 'warn',
        devices: battery.map((d) => d.mac).slice(0, 16), params: { room }, since: null, server: true });
    }
  }
  for (const x of info.hints) {
    out.push({ id: 'server_chain:' + x.chain.id, code: 'server_chain', severity: 'warn', devices: [], params: { chain: x.chain.name }, since: null, server: true, path: x.path });
  }
  return out;
}

/** Was another router of the room reachable (`b`) in the hours `a` was gone? Histories end with the newest hour. */
function upWhileDown(a, b) {
  let up = 0;
  let known = 0;
  for (let i = 1; i <= Math.min(a.length, b.length); i += 1) {
    if (a[a.length - i] !== '0') continue;
    const y = b[b.length - i];
    if (y === '-') continue;
    known += 1;
    if (y === '1') up += 1;
  }
  return up >= WEAK_MIN_HOURS && up / known >= WEAK_UP_SHARE;
}

/**
 * The room check of router_nightly (in place, needs the rooms of the plugin): every router of the finding has another
 * router with mains in its room that was reachable while it was gone → router_weak_daily (warn) with the room; the score
 * and the state of those routers follow. → the number of findings changed
 */
function roomCheck(diag) {
  const byMac = new Map(diag.devices.map((x) => [x.mac, x]));
  const daily = new Set();
  for (const f of diag.findings) if (DAILY_KINDS[f.code]) f.devices.forEach((m) => daily.add(m));
  const touched = new Set();
  let changed = 0;
  for (const f of diag.findings) {
    if (f.code !== 'router_nightly' || !f.devices.length) continue;
    let room = null;
    const weak = f.devices.every((m) => {
      const dev = byMac.get(m);
      if (!dev || !dev.room || !dev.history) return false;
      const hit = diag.devices.some((o) => o.mac !== m && o.room === dev.room && o.kind === 'router' && o.power !== 'battery' && !daily.has(o.mac)
        && o.history && upWhileDown(dev.history, o.history));
      if (hit && !room) room = dev.room;
      return hit;
    });
    if (!weak) continue;
    f.code = 'router_weak_daily';
    f.id = ('router_weak_daily:' + f.devices[0]).slice(0, 64);
    f.severity = 'warn';
    f.params = { ...f.params, room };
    f.devices.forEach((m) => touched.add(m));
    changed += 1;
  }
  if (!changed) return 0;
  if (Number.isInteger(diag.score)) diag.score = Math.min(100, diag.score + changed * WEIGHT_GAIN);
  for (const m of touched) {
    const dev = byMac.get(m);
    if (!dev) continue;
    dev.reasons = dev.reasons.map((r) => (r === 'router_nightly' ? 'router_weak_daily' : r));
    const sev = diag.findings.filter((f) => f.devices.includes(m) && f.severity !== 'info').map((f) => f.severity);
    dev.state = sev.includes('bad') ? 'bad' : (sev.length || dev.reachable === false ? 'warn' : 'ok');
  }
  return changed;
}

/** Names and rooms of the plugin onto the diagnosis, then the room check. → the plugin's info */
async function enrich(peerId, d) {
  const info = await pluginInfo(peerId, d.devices);
  for (const dev of d.devices) {
    const p = info.devices.get(dev.mac);
    dev.room = p ? p.room : null;
    if (p && p.name) { dev.sourceName = dev.name; dev.name = p.name; }
  }
  if (info.rooms) roomCheck(d);
  return info;
}

function sortFindings(list) {
  return list.map((f, i) => [f, i]).sort((a, b) => (SEV_RANK[a[0].severity] - SEV_RANK[b[0].severity]) || (a[1] - b[1])).map((x) => x[0]);
}

/** 0…100 → 'good' (≥ 75) | 'fair' (≥ 50) | 'poor' — the word next to the number. */
function grade(score) {
  if (!Number.isInteger(score)) return null;
  return score >= 75 ? 'good' : (score >= 50 ? 'fair' : 'poor');
}

// ─── the diagnosis ────────────────────────────────────────────────────

/** POST …/diag of the gateway → the clean diagnosis (without names of the plugin). */
async function fetchDiag(peerId, refresh) {
  const r = await mgmt(peerId, '/api/radio/zigbee/diag', refresh ? { refresh: true } : {}, refresh ? 20000 : 10000, 512 * 1024);
  if (r && r.status === 200 && r.body && r.body.diag) {
    const d = cleanDiag(r.body.diag);
    if (d) return d;
  }
  throw answerError(r && r.status === 200 ? { status: 502, body: null } : r);
}

// The newest diagnosis per gateway, as the tab shows it: from the 15-minute poll or from somebody opening the tab. Kept in
// memory only (a restart starts empty) for the assistant, which must not send a request to a gateway.
const latest = new Map();

function remember(peerId, d) {
  latest.set(Number(peerId), { at: Date.now(), diag: JSON.parse(JSON.stringify(d)) });
}

/** The newest diagnosis the server already has → { at (ms), diag } or null; asks nobody. Throws like diagnosis() when the gateway cannot. */
function lastDiagnosis(peerId) {
  const g = gatewayOf(peerId);
  needCap(g, 'radio-diag');
  const l = latest.get(g.id);
  return l ? { at: l.at, diag: JSON.parse(JSON.stringify(l.diag)) } : null;
}

/**
 * The diagnosis for the tab: from the gateway, with names and rooms of the Smart Home plugin and the findings of
 * the server, sorted (bad first), with the word of the score and the state of the home alarm (channel lock).
 */
async function diagnosis(peerId, { refresh = false } = {}) {
  const g = gatewayOf(peerId);
  const tel = needCap(g, 'radio-diag');
  const d = await fetchDiag(g.id, refresh);
  const info = await enrich(g.id, d);
  d.findings = sortFindings(d.findings.concat(serverFindings(d, info)));
  d.grade = grade(d.score);
  d.rooms = info.rooms;
  d.channelSupported = channelSupported(tel);
  d.netmapSupported = netmapSupported(tel) && d.stack === 'zigbee2mqtt';
  d.job = channelSupported(tel) ? (planned(g.id) || d.channelJob) : null;
  try { noticeFromDiag(g, d); } catch (e) { logger.debug({ err: e.message }, 'zigbee notices not checked'); }
  remember(g.id, d);
  return d;
}

/** „WLAN neu messen“: the Wi-Fi networks around (channel, width, signal only — never names or addresses). */
async function wifi(peerId, rescan) {
  const g = gatewayOf(peerId);
  needCap(g, 'radio-diag');
  const r = await mgmt(g.id, '/api/radio/zigbee/diag/wifi', rescan ? { rescan: true } : {}, rescan ? 30000 : 8000, 64 * 1024);
  if (r && r.status === 200 && r.body && r.body.wifi) return { wifi: cleanWifi(r.body.wifi) };
  throw answerError(r);
}

/** The events of the last 48 hours (ring buffer on the gateway) — only fetched when someone looks. */
async function events(peerId, { since, ieee, limit } = {}) {
  const g = gatewayOf(peerId);
  needCap(g, 'radio-diag');
  const body = {};
  if (since != null) {
    const s = isoOrNull(since);
    if (!s) throw RadioError('invalid', 'since: an ISO time');
    body.since = s;
  }
  if (ieee != null) {
    // one device or a list of up to 32 (the devices of a chain)
    const list = Array.isArray(ieee) ? ieee : [ieee];
    const m = list.map(macOf);
    if (!m.length || m.length > MAX_EVENT_DEVICES || m.some((x) => !x)) throw RadioError('invalid', 'ieee: a Zigbee address or a list of up to ' + MAX_EVENT_DEVICES);
    body.ieee = Array.isArray(ieee) ? [...new Set(m)] : m[0];
  }
  if (limit != null && !(Number.isInteger(limit) && limit >= 1 && limit <= MAX_EVENTS)) throw RadioError('invalid', 'limit: 1…' + MAX_EVENTS);
  body.limit = limit == null ? DEFAULT_EVENTS : limit;
  const r = await mgmt(g.id, '/api/radio/zigbee/events', body, 10000, 1024 * 1024);
  if (r && r.status === 200 && r.body && Array.isArray(r.body.events)) {
    return { events: arr(r.body.events, body.limit).map(cleanEvent).filter(Boolean) };
  }
  throw answerError(r);
}

/** zigbee2mqtt: „Karte neu aufnehmen“ (the gateway: at most every 10 minutes, 409 too_soon). */
async function netmapStart(peerId) {
  const g = gatewayOf(peerId);
  needCap(g, 'radio-netmap');
  if (stackOf(g.id) !== 'zigbee2mqtt') throw RadioError('not_z2m', 'only with zigbee2mqtt');
  const r = await mgmt(g.id, '/api/radio/zigbee/netmap', {}, 8000);
  if (r && r.status === 202) return { accepted: true };
  throw answerError(r);
}
async function netmapResult(peerId) {
  const g = gatewayOf(peerId);
  needCap(g, 'radio-netmap');
  const r = await mgmt(g.id, '/api/radio/zigbee/netmap/result', {}, 8000, 512 * 1024);
  if (r && r.status === 200 && r.body && r.body.netmap) return { netmap: cleanNetmap(r.body.netmap) };
  throw answerError(r);
}

// ─── the guided change of the channel (capability radio-channel) ──────

const planKey = (id) => 'zigbee_channel_plan_' + id;
const jobKey = (id) => 'zigbee_channel_job_' + id;
const noticeKey = (id) => 'zigbee_diag_notice_' + id;
function readJson(key) {
  try { const v = JSON.parse(require('./settings').get(key, 'null')); return v && typeof v === 'object' ? v : null; } catch { return null; }
}
function writeJson(key, v) { require('./settings').set(key, v == null ? 'null' : JSON.stringify(v)); }

/** The change planned for the night (server side) as a job { state: 'scheduled', at, from, to } or null. */
function planned(peerId) {
  const p = readJson(planKey(peerId));
  // on its way to the gateway it is not planned any more
  if (!p || !intIn(p.to, 11, 26) || !Number.isFinite(p.at) || p.sending) return null;
  return { id: null, state: 'scheduled', step: null, at: new Date(p.at).toISOString(), from: intIn(p.from, 11, 26), to: p.to, backup: null,
    startedAt: null, finishedAt: null, followed: [], missing: [], error: null, by: typeof p.by === 'string' ? p.by : null };
}

/** How far the clocks of a time zone are ahead at a moment (ms). */
function zoneOffset(ms, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23' })
    .formatToParts(new Date(ms)).map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}
/** Nobody is surprised by a change minutes after it was set: this close to 03:00 it is the next night. */
const NIGHT_LEAD_MS = 15 * 60000;
/** It did not run at 03:00 (GateControl was off): not in the middle of the day either. */
const NIGHT_LATE_MS = 30 * 60000;

/** The next 03:00 by the clocks of the server's time zone (ms), also in the nights they are changed. */
function nextNight(now = Date.now()) {
  const tz = require('./notify/router').serverTz();
  const today = new Date(now + zoneOffset(now, tz));
  for (let day = 0; ; day += 1) {
    const clock = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + day, 0, NIGHT_MIN);
    const at = clock - zoneOffset(clock - zoneOffset(clock, tz), tz);
    if (at - now > NIGHT_LEAD_MS) return at;
  }
}

/** What locks a change of the channel now → { code, alarm? } or null. */
function lockOf(g, tel) {
  const a = hr().alarmState(g.id);
  if (a.armed) return { code: 'alarm_armed', alarm: a };
  const t = hr().telemetryRadio(tel);
  const z = t ? t.zigbee : null;
  const fu = z && z.firmwareUpdate;
  if ((z && z.state === 'updating') || (fu && fu.job && fu.job.state === 'running')) return { code: 'firmware_update' };
  if (!z || z.state !== 'running') return { code: 'not_running' };
  return null;
}

/** "Kanal wechseln …": the gateway's proposal (best channel, a score per channel with reasons). */
async function channelPlan(peerId) {
  const g = gatewayOf(peerId);
  const tel = needCap(g, 'radio-channel');
  const r = await mgmt(g.id, '/api/radio/zigbee/channel/plan', {}, 10000, 64 * 1024);
  if (r && r.status === 200 && r.body) {
    const lock = lockOf(g, tel);
    return { plan: cleanPlan(r.body), stack: stackOf(g.id), lock: lock ? lock.code : null, alarm: hr().alarmState(g.id), job: planned(g.id) };
  }
  throw answerError(r);
}

function checkChannel(channel, stack) {
  const ch = Number(channel);
  if (stack === 'zigbee2mqtt') throw RadioError('not_deconz', 'with zigbee2mqtt only the recommendation and the guide');
  if (!DECONZ_CHANNELS.includes(ch)) throw RadioError('invalid', 'channel: 11, 15, 20 or 25 (deCONZ takes no other)');
  return ch;
}

function lockError(lock) {
  const text = { alarm_armed: 'the home alarm is armed — switch it off to change the channel', firmware_update: 'the firmware of the radio module is being updated', not_running: 'deCONZ is not running' };
  const e = RadioError(lock.code, text[lock.code] || lock.code);
  if (lock.alarm) e.alarm = lock.alarm;
  return e;
}

/** Send the change to the gateway now (locks checked by the caller). → the job */
async function sendChange(g, ch) {
  const r = await mgmt(g.id, '/api/radio/zigbee/channel/change', { channel: ch }, 10000);
  if (r && r.status === 202) {
    const job = cleanJob(r.body && r.body.job) || { id: null, state: 'running', step: 'backup', from: null, to: ch, followed: [], missing: [] };
    const from = job.from || (hr().telemetryRadio(gf().telemetryOf(g)) || { zigbee: {} }).zigbee.channel || null;
    writeJson(jobKey(g.id), { id: job.id, from, to: ch, startedAt: Date.now(), n30: false, n24: false, logged: false });
    return Object.assign(job, { from: job.from || from });
  }
  throw answerError(r);
}

/** May the channel be changed to this one now? Throws what channelChange() throws; changes nothing. → { ch, cur } */
function checkChange(peerId, channel) {
  const g = gatewayOf(peerId);
  const tel = needCap(g, 'radio-channel');
  const ch = checkChannel(channel, stackOf(g.id));
  const lock = lockOf(g, tel);
  if (lock) throw lockError(lock);
  const t = hr().telemetryRadio(tel);
  const cur = t && t.zigbee.channel;
  if (cur === ch) throw RadioError('same', 'the network runs on this channel already');
  return { ch, cur };
}

/** Audit entries of a change somebody asked for (the tab, a plan of the assistant): { user, ip }. */
function auditChange(event, g, text, details, { user = null, ip = null } = {}) {
  try {
    require('./activity').log(event, text, { source: 'admin', ipAddress: ip, severity: 'info', details: { peer_id: g.id, ...(user ? { user } : {}), ...details } });
  } catch { /* best-effort */ }
}

/** channelChange() with its entry in the activity log, a refused one included. */
async function channelChangeLogged(peerId, body, who = {}) {
  const g = gatewayOf(peerId);
  const to = Number(body && body.channel);
  let r;
  try { r = await channelChange(g.id, body, { user: who.user || null, plan: who.plan || null }); } catch (e) {
    if (e && (e.code === 'alarm_armed' || e.code === 'firmware_update' || e.code === 'not_running')) {
      auditChange('gateway_zigbee_channel_locked', g, `Change of the Zigbee channel refused on gateway "${g.name}" (${e.code})`, { to: Number.isInteger(to) ? to : null, reason: e.code }, who);
    }
    throw e;
  }
  const night = r.job && r.job.state === 'scheduled';
  auditChange('gateway_zigbee_channel_change', g, night
    ? `Change of the Zigbee channel to ${to} planned for ${r.job.at} on gateway "${g.name}"`
    : `Change of the Zigbee channel to ${to} started on gateway "${g.name}"`, { to, from: r.job ? r.job.from : null, planned: night, ...(night ? { at: r.job.at } : {}) }, who);
  return r;
}

/** The change set for the night as it is stored → { to, at, plan } (plan: the plan of the assistant that made it) or null. Needs no word of the gateway. */
function plannedChange(peerId) {
  const p = readJson(planKey(Number(peerId)));
  return p && Number.isFinite(p.at) && !p.sending ? { to: p.to, at: p.at, plan: typeof p.plan === 'string' ? p.plan : null } : null;
}

/** Changes plans of the assistant have set for the night: [{ gateway, name, to, at, plan }]. */
function assistantPlanned() {
  const name = db().prepare('SELECT name FROM peers WHERE id = ?');
  return db().prepare("SELECT key FROM settings WHERE key LIKE 'zigbee\\_channel\\_plan\\_%' ESCAPE '\\' AND value != 'null'").all()
    .map((k) => Number(k.key.slice('zigbee_channel_plan_'.length))).map((id) => ({ gateway: id, p: plannedChange(id) })).filter((x) => x.p && x.p.plan)
    .map(({ gateway, p }) => ({ gateway, name: (name.get(gateway) || {}).name || null, ...p }));
}

// a change of the assistant on its way to the gateway: gateway → { to, plan }
const underWay = new Map();
/** Changes plans of the assistant have set that are being sent right now: [{ gateway, name, to, plan }]. */
function assistantSending() {
  const name = db().prepare('SELECT name FROM peers WHERE id = ?');
  return [...underWay].map(([gateway, x]) => ({ gateway, name: (name.get(gateway) || {}).name || null, ...x }));
}

/** Drop the change this plan has set, whatever the gateway is called, reports or can do now. → was there one? */
function callOffAssistant(peerId, plan, who = {}) {
  const p = plannedChange(peerId);
  if (!p || !plan || p.plan !== plan) return false;
  writeJson(planKey(Number(peerId)), null);
  let g = null;
  try { g = gatewayOf(peerId); } catch { g = null; }
  if (g) auditChange('gateway_zigbee_channel_cancel', g, `Planned change of the Zigbee channel to ${p.to} cancelled on gateway "${g.name}"`, { to: p.to }, who);
  return true;
}

/** channelCancel() with its entry in the activity log. */
function channelCancelLogged(peerId, who = {}) {
  const g = gatewayOf(peerId);
  const r = channelCancel(g.id);
  auditChange('gateway_zigbee_channel_cancel', g, `Planned change of the Zigbee channel to ${r.job.to} cancelled on gateway "${g.name}"`, { to: r.job.to }, who);
  return r;
}

/**
 * „Wechsel planen“: { channel, at: 'now' | 'night', confirm: true } — now to the gateway, night here until 03:00.
 * nightOf (with night): the time somebody was shown. Only that one, and never over a change that is planned already.
 * Locked while the home alarm is armed, the firmware is updated or deCONZ is not running.
 */
async function channelChange(peerId, body, { user = null, plan = null } = {}) {
  const b = body && typeof body === 'object' ? body : {};
  const g = gatewayOf(peerId);
  needCap(g, 'radio-channel');
  const ch = checkChannel(b.channel, stackOf(g.id));
  const at = b.at === 'night' ? 'night' : (b.at == null || b.at === 'now' ? 'now' : null);
  if (!at) throw RadioError('invalid', "at: 'now' or 'night'");
  if (b.confirm !== true) throw RadioError('invalid', 'confirm: true (some devices may need to be paired again)');
  const { cur } = checkChange(g.id, ch);
  const there = readJson(planKey(g.id));
  if (there && there.sending) throw RadioError('busy', 'a change of the channel is on its way to the gateway');
  if (at === 'night') {
    const when = nextNight();
    if (b.nightOf !== undefined) {
      if (there) throw RadioError('planned', 'a change is planned already');
      if (Date.parse(b.nightOf) !== when) throw RadioError('night_over', 'nightOf: the next night is another one');
    }
    const by = require('../utils/actor').current();
    writeJson(planKey(g.id), { to: ch, from: cur || null, at: when, by: typeof user === 'string' ? user.slice(0, 64) : null, createdAt: Date.now(), ...(plan ? { plan } : {}), ...(by && by.kind === 'claude' ? { claude: true, access: by.accessId } : {}) });
    return { accepted: true, job: planned(g.id) };
  }
  writeJson(planKey(g.id), null);
  return { accepted: true, job: await sendChange(g, ch) };
}

/** „Geplanten Wechsel abbrechen“ (only a change planned for the night). */
function channelCancel(peerId) {
  const g = gatewayOf(peerId);
  needCap(g, 'radio-channel');
  const p = planned(g.id);
  if (!p) throw RadioError('not_found', 'no change planned');
  writeJson(planKey(g.id), null);
  return { cancelled: true, job: p };
}

/** The job of the change: planned here, or the gateway's (running, checking 24 h, done, failed). */
async function channelStatus(peerId) {
  const g = gatewayOf(peerId);
  needCap(g, 'radio-channel');
  const p = planned(g.id);
  if (p) return { job: p };
  const r = await mgmt(g.id, '/api/radio/zigbee/channel/status', {}, 8000, 64 * 1024);
  if (r && r.status === 200 && r.body) {
    const job = cleanJob(r.body.job);
    if (job) logJob(g, job);
    return { job };
  }
  throw answerError(r);
}

// the result of a change in the activity log — once per job
function logJob(g, job) {
  const s = readJson(jobKey(g.id));
  if (!s || s.logged || (job.id && s.id && job.id !== s.id)) return false;
  if (job.state !== 'checking' && job.state !== 'done' && job.state !== 'failed') return false;
  s.logged = true;
  writeJson(jobKey(g.id), s);
  const ok = job.state !== 'failed';
  try {
    require('./activity').log(ok ? 'gateway_zigbee_channel_changed' : 'gateway_zigbee_channel_failed',
      ok ? `Zigbee network of gateway "${g.name}" moved from channel ${job.from || s.from || '?'} to ${job.to || s.to}`
        : `Change of the Zigbee channel on gateway "${g.name}" failed (${(job.error && job.error.code) || 'error'})`,
      { source: 'gateway', severity: ok ? 'success' : 'warning', details: { peer_id: g.id, job: job.id, from: job.from || s.from, to: job.to || s.to, backup: job.backup, ...(job.error ? { code: job.error.code } : {}) } });
  } catch { /* best-effort */ }
  return true;
}

// ─── notices (topic „Zigbee-Funk“) ────────────────────────────────────

function nameOf(diag, mac) {
  const d = diag.devices.find((x) => x.mac === mac);
  return (d && d.name) || mac;
}
function notice(type, text, g, details, severity = 'warning') {
  try {
    require('./activity').log(type, text, { source: 'gateway', severity, details: { peer_id: g.id, peer_name: g.name, ...details } });
    return true;
  } catch (e) { logger.debug({ err: e.message }, 'zigbee notice not logged'); return false; }
}

/** The lock of the daily notices: { mac: { t: 'nightly' | 'flaky', s: last time with the finding (ms) } } (old: a list). */
function dailyLock(st, now) {
  const out = {};
  if (Array.isArray(st.nightly)) for (const m of st.nightly) if (typeof m === 'string' && MAC_RE.test(m)) out[m] = { t: 'nightly', s: now };
  if (st.daily && typeof st.daily === 'object' && !Array.isArray(st.daily)) {
    for (const [m, e] of Object.entries(st.daily)) {
      if (MAC_RE.test(m) && e && typeof e === 'object' && Number.isFinite(e.s)) out[m] = { t: e.t === 'nightly' ? 'nightly' : 'flaky', s: e.s };
    }
  }
  return out;
}

const plural = (list, word) => word + (list.length > 1 ? 's' : '');

/**
 * Findings → notices, each once (state per gateway in settings zigbee_diag_notice_<id>): device_gone per device until
 * it is back; a router gone daily (router_nightly → zigbee_router_nightly, router_flaky_daily / router_weak_daily →
 * zigbee_router_flaky) once per device, again after 7 days without the finding (a milder one does not hide a later
 * router_nightly); deCONZ restarted / radio disconnected when restarts.last is new (and recent), undervoltage when the
 * count grows. → the types sent
 */
function noticeFromDiag(g, diag) {
  const st = readJson(noticeKey(g.id)) || {};
  const now = Date.now();
  const sent = [];
  const gone = st.gone && typeof st.gone === 'object' ? st.gone : {};
  const daily = dailyLock(st, now);
  const dailyNow = new Set();
  const goneNow = new Set();
  const fresh = [];
  for (const f of diag.findings) {
    if (f.code === 'device_gone') {
      for (const m of f.devices) { goneNow.add(m); if (!gone[m]) { gone[m] = Date.now(); fresh.push({ mac: m, power: f.params.power === 'battery' ? 'battery' : 'mains', hours: f.params.hours }); } }
    }
    const kind = DAILY_KINDS[f.code];
    if (!kind) continue;
    const list = [];
    for (const m of f.devices) {
      dailyNow.add(m);
      const e = daily[m];
      if (!e || (kind === 'nightly' && e.t !== 'nightly')) list.push(m);
      daily[m] = { t: kind === 'nightly' || (e && e.t === 'nightly') ? 'nightly' : 'flaky', s: now };
    }
    if (!list.length) continue;
    const names = list.map((m) => nameOf(diag, m));
    const p = f.params || {};
    const when = p.from ? ` (from ${p.from}${p.to ? ' to ' + p.to : ''})` : '';
    const details = { devices: list, names, from: p.from || null, to: p.to || null, minutes: Number.isInteger(p.minutes) ? p.minutes : null, room: p.room || null, finding: f.code };
    let type; let text;
    if (kind === 'nightly') {
      type = 'zigbee_router_nightly';
      text = `Zigbee ${plural(list, 'router')} ${names.join(', ')} on gateway "${g.name}" gone every day at the same time${when} — a wall switch?`;
    } else if (f.code === 'router_weak_daily') {
      type = 'zigbee_router_flaky';
      text = `Zigbee ${plural(list, 'router')} ${names.join(', ')} on gateway "${g.name}" not reachable every day at the same time${when}, other routers in the room "${p.room}" were — a weak radio link?`;
    } else {
      type = 'zigbee_router_flaky';
      text = `Zigbee ${plural(list, 'router')} ${names.join(', ')} on gateway "${g.name}" drop out briefly every day at the same time${when} — a weak radio link?`;
    }
    if (notice(type, text, g, details, kind === 'nightly' ? 'warning' : 'info') && !sent.includes(type)) sent.push(type);
  }
  for (const m of Object.keys(gone)) if (!goneNow.has(m)) delete gone[m];
  // the lock ends after 7 days without the finding
  for (const m of Object.keys(daily)) if (!dailyNow.has(m) && now - daily[m].s >= DAILY_RELEASE_MS) delete daily[m];
  if (fresh.length) {
    const names = fresh.map((x) => nameOf(diag, x.mac));
    if (notice('zigbee_device_gone', `Zigbee ${plural(fresh, 'device')} ${names.join(', ')} on gateway "${g.name}" not seen any more`, g,
      { devices: fresh.map((x) => x.mac), names, power: fresh.map((x) => x.power) })) sent.push('zigbee_device_gone');
  }
  const rs = diag.restarts;
  const last = rs && rs.last ? Date.parse(rs.last) : null;
  if (last && (!st.restartLast || last > st.restartLast)) {
    if (st.restartLast !== undefined && Date.now() - last < RECENT_RESTART_MS) {
      const rf = rs.lastReason === 'rf_lost' || rs.lastReason === 'auto_reconnect';
      if (notice('zigbee_deconz_restarted', rf ? `deCONZ on gateway "${g.name}" lost the radio module and was started again` : `deCONZ on gateway "${g.name}" started again`,
        g, { reason: rs.lastReason, at: rs.last, count7d: rs.count7d })) sent.push('zigbee_deconz_restarted');
    }
    st.restartLast = last;
  } else if (st.restartLast === undefined) st.restartLast = last || 0;
  const uv = diag.host && diag.host.undervoltage;
  if (uv) {
    const before = Number.isInteger(st.under) ? st.under : null;
    if ((before === null && uv.now) || (before !== null && uv.count > before)) {
      if (notice('zigbee_undervoltage', `Undervoltage on gateway "${g.name}" — the radio module may drop out (power supply 5.1 V, at least 3 A)`, g, { count: uv.count, now: uv.now })) sent.push('zigbee_undervoltage');
    }
    st.under = uv.count;
  }
  const keep = Object.entries(daily).sort((a, b) => b[1].s - a[1].s).slice(0, 256);
  const { nightly: _old, ...rest } = st; // eslint-disable-line no-unused-vars
  writeJson(noticeKey(g.id), { ...rest, gone, daily: Object.fromEntries(keep) });
  return sent;
}

/** After a change of the channel: the devices that did not follow, after 30 minutes and after 24 hours. */
function noticeFromJob(g, job, diag) {
  const s = readJson(jobKey(g.id));
  if (!s || !job || (job.id && s.id && job.id !== s.id)) return null;
  logJob(g, job);
  const age = Date.now() - (Number(s.startedAt) || 0);
  let which = null;
  if (!s.n24 && (age >= CHECK_24_MS || job.state === 'done')) which = 'n24';
  else if (!s.n30 && age >= CHECK_30_MS && (job.state === 'checking' || job.state === 'done')) which = 'n30';
  if (!which) return null;
  s[which] = true;
  if (which === 'n24') s.n30 = true;
  writeJson(jobKey(g.id), s);
  // after 30 minutes the gateway's own state of then, if it names one
  const missing = which === 'n30' && job.report30 ? job.report30.missing : job.missing;
  if (!missing.length) return null;
  const names = missing.map((m) => (diag ? nameOf(diag, m) : m));
  notice('zigbee_channel_missing', `${missing.length} Zigbee device${missing.length > 1 ? 's' : ''} on gateway "${g.name}" did not follow to channel ${job.to || s.to}: ${names.slice(0, 10).join(', ')}`,
    g, { devices: missing.slice(0, 32), names: names.slice(0, 32), channel: job.to || s.to, after: which === 'n24' ? '24h' : '30min' });
  return 'zigbee_channel_missing';
}

// ─── the minute timer (services/gatewayOps.js) ────────────────────────

const lastPoll = new Map();
let ticking = false;

function aliveGateways() {
  return db().prepare("SELECT p.id FROM peers p JOIN gateway_meta m ON m.peer_id = p.id WHERE p.enabled = 1 AND p.peer_type = 'gateway' AND m.alive = 1").all().map((r) => r.id);
}

const skipped = (g, p, reason) => notice('zigbee_channel_skipped', `Planned change of the Zigbee channel to ${p.to} on gateway "${g.name}" not run (${reason}) — plan it again`, g, { channel: p.to, reason });
function logSent(g, p) {
  try { require('./activity').log('gateway_zigbee_channel_change', `Planned change of the Zigbee channel to ${p.to} started on gateway "${g.name}"`, { source: 'system', severity: 'info', details: { peer_id: g.id, to: p.to, from: p.from, planned: true, ...(p.by ? { user: p.by } : {}) } }); } catch { /* best-effort */ }
}
/** What speaks against it now → a word, null nothing. */
function notNow(g, p, now) {
  // the emergency stop holds for what an assistant has set
  if (p.plan && require('./assistant/plans/settings').stopped()) return 'assistant_stopped';
  if (p.claude) {
    if (require('./mcp/accesses').stopped()) return 'claude_stopped';
    // whoever switched the access off or took it away does not expect anything of it any more; nor when it rests for another reason
    const a = require('./mcp/store').access(p.access);
    if (!a || a.enabled !== 1 || a.revoked_at || require('./mcp/accesses').problemOf(a)) return 'claude_off';
  }
  if (now - p.at > NIGHT_LATE_MS) return 'late';
  const tel = gf().telemetryOf(g);
  if (!channelSupported(tel) || stackOf(g.id) === 'zigbee2mqtt') return 'gateway_unsupported';
  const lock = lockOf(g, tel);
  if (lock) return lock.code;
  const alive = db().prepare('SELECT alive FROM gateway_meta WHERE peer_id = ?').get(g.id);
  if (!(alive && alive.alive === 1)) return 'gateway_unreachable';
  const t = hr().telemetryRadio(tel);
  const cur = t && t.zigbee.channel;
  if (cur && cur === p.to) return 'same';
  return cur && p.from && cur !== p.from ? 'channel_changed' : null;
}

/** It was being sent when GateControl ended, or the gateway did not answer: never sent again. The gateway says whether it has it. */
async function settle(g, p, now) {
  let r = null;
  try { r = await mgmt(g.id, '/api/radio/zigbee/channel/status', {}, 8000, 64 * 1024); } catch { r = null; }
  if (!r || r.status !== 200 || !r.body) {
    if (now - p.sending <= NIGHT_LATE_MS) return 'unsure';
    writeJson(planKey(g.id), null);
    skipped(g, p, 'unsure');
    return 'failed';
  }
  const job = cleanJob(r.body.job);
  writeJson(planKey(g.id), null);
  // the clocks of the two may differ a little
  if (!job || job.to !== p.to || (job.startedAt && Date.parse(job.startedAt) < p.sending - 10 * 60000)) { skipped(g, p, 'gateway_unreachable'); return 'failed'; }
  writeJson(jobKey(g.id), { id: job.id, from: job.from || p.from, to: p.to, startedAt: p.sending, n30: false, n24: false, logged: false });
  logSent(g, p);
  return 'sent';
}

// gateways a change is being sent to by this very process
const atWork = new Set();
/** A planned change that is due: checked again, then sent once — or dropped with a notice. */
async function runPlanned(g, now) {
  const p = readJson(planKey(g.id));
  if (!p || !Number.isFinite(p.at) || atWork.has(g.id)) return null;
  if (!p.sending && p.at > now) return null;
  atWork.add(g.id);
  try {
    if (p.sending) return await settle(g, p, now);
    const why = notNow(g, p, now);
    if (why) {
      writeJson(planKey(g.id), null);
      skipped(g, p, why);
      return 'skipped';
    }
    // written down before it goes: after a restart it is asked for, not sent again
    writeJson(planKey(g.id), { ...p, sending: now });
    if (p.plan) underWay.set(g.id, { to: p.to, plan: p.plan });
    try { await sendChange(g, p.to); } catch (e) {
      const code = (e && e.code) || 'error';
      if (code === 'gateway_unreachable') return 'unsure'; // it may have it: asked for a minute later
      writeJson(planKey(g.id), null);
      skipped(g, p, code);
      return 'failed';
    }
    writeJson(planKey(g.id), null);
    logSent(g, p);
    return 'sent';
  } finally { underWay.delete(g.id); atWork.delete(g.id); }
}

/** One gateway every 15 minutes: the diagnosis (notices) and, after a change of the channel, its job. */
async function pollOne(g, now) {
  const tel = gf().telemetryOf(g);
  if (!diagSupported(tel)) return false;
  const t = hr().telemetryRadio(tel);
  if (!t || t.zigbee.state !== 'running') {
    if (!(t && t.zigbee2mqtt && t.zigbee2mqtt.state === 'running')) return false;
  }
  if (now - (lastPoll.get(g.id) || 0) < POLL_MS) return false;
  lastPoll.set(g.id, now);
  let diag = null;
  try {
    diag = await fetchDiag(g.id, false);
    // names and rooms of the plugin: the notices name the devices like the tab, and the room check applies
    let info = { hints: [], rooms: false };
    try { info = await enrich(g.id, diag); } catch (e) { logger.debug({ err: e.message }, 'zigbee plugin info not added'); }
    remember(g.id, { ...diag, findings: sortFindings(diag.findings.concat(serverFindings(diag, info))), grade: grade(diag.score), rooms: info.rooms });
    noticeFromDiag(g, diag);
  } catch (e) { logger.debug({ err: e.message, peerId: g.id }, 'zigbee diagnosis not fetched'); }
  const s = readJson(jobKey(g.id));
  if (s && !s.n24 && channelSupported(tel) && diag && diag.channelJob) noticeFromJob(g, diag.channelJob, diag);
  else if (s && !s.n24 && channelSupported(tel)) {
    try {
      const r = await mgmt(g.id, '/api/radio/zigbee/channel/status', {}, 8000, 64 * 1024);
      const job = r && r.status === 200 && r.body ? cleanJob(r.body.job) : null;
      if (job) noticeFromJob(g, job, diag);
    } catch (e) { logger.debug({ err: e.message }, 'zigbee channel job not fetched'); }
  }
  return true;
}

/** Every minute: planned changes that are due, then the diagnosis of each gateway when its 15 minutes are over. */
async function tick(now = Date.now()) {
  if (ticking) return;
  ticking = true;
  try {
    const keys = db().prepare("SELECT key FROM settings WHERE key LIKE 'zigbee\\_channel\\_plan\\_%' ESCAPE '\\' AND value != 'null'").all();
    for (const k of keys) {
      const id = Number(k.key.slice('zigbee_channel_plan_'.length));
      let g;
      try { g = gatewayOf(id); } catch { writeJson(planKey(id), null); continue; }
      await runPlanned(g, now).catch((e) => logger.warn({ err: e.message }, 'planned zigbee channel change failed'));
    }
    for (const id of aliveGateways()) {
      let g;
      try { g = gatewayOf(id); } catch { continue; }
      await pollOne(g, now).catch(() => {});
    }
  } finally { ticking = false; }
}

module.exports = {
  hintPath,
  MIN_DIAG_GATEWAY, DECONZ_CHANNELS, POLL_MS,
  cleanDiag, cleanFinding, cleanDevice, cleanWifi, cleanPlan, cleanJob, cleanNetmap, cleanEvent, cleanSummary, macOf, grade,
  diagSupported, channelSupported, netmapSupported, viewPart, serverFindings, pluginInfo, roomCheck, upWhileDown,
  diagnosis, lastDiagnosis, wifi, events, netmapStart, netmapResult,
  channelPlan, channelChange, channelCancel, channelStatus, checkChange, channelChangeLogged, channelCancelLogged, plannedChange, assistantPlanned, assistantSending, callOffAssistant, planned, nextNight, lockOf,
  noticeFromDiag, noticeFromJob, runPlanned, pollOne, tick,
  _lastPoll: lastPoll, _hookMs: null,
};
