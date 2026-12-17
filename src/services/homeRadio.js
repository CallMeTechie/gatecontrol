'use strict';

// Funk (phase 3c, step 2 — contract "Funk", the gateway's docs/radio.md):
// Zigbee (deCONZ), Bluetooth sensors (passive) and Thread (detection only) of
// a gateway. The gateway finds the sticks, runs deCONZ through a small watcher
// in the deconz service of its compose file and listens to Bluetooth sensors;
// the server keeps the switch, the sensors it reported and which of them the
// administrator took over ("Übernehmen") — only those reach plugins (gc.radio,
// permissions.radio: the Smart Home plugin shows them like its other sensors).
//
//   switch per gateway: gateway_features.settings.radio { zigbee: true|false|null, ble, stack, thread }
//     (services/gatewayFeatures.js), in the config pull as features.radio
//     (zigbee null = automatic: on when a deCONZ radio is found; stack 'deconz' | 'zigbee2mqtt';
//     stack, thread and bleKeys — the stand of the sensor keys — only when not the default,
//     so the config hash of a gateway without them stays as it was)
//   POST /api/v1/gateway/radio/ble       ingestBle()     the Bluetooth sensors a gateway hears
//   POST /api/v1/gateway/radio/zigbee    ingestZigbee()  the devices of its zigbee2mqtt (complete list)
//   GET  /api/v1/gateway/radio/ble/keys  keysFor()       keys of encrypted sensors (never in the config pull)
//   management calls to the gateway (gateways.mgmtCall): /api/radio/status,
//   /api/radio/zigbee/pair, /api/radio/zigbee/unlock, /api/radio/zigbee/retry,
//   /api/radio/zigbee/remove, /api/radio/zigbee/set, /api/radio/thread/form,
//   /api/radio/thread/join, /api/radio/thread/dataset
//
// A stick serves one radio: the gateway gives one to Zigbee (the chosen stack)
// first, then another to Thread (telemetry sticks[].use). The administrator can
// set a stick by hand ("Automatisch (Standard)" / Zigbee / Thread / "nicht
// verwenden", settings.radio.sticks, PUT /:id/radio/sticks): the choice wins,
// keyed by the stick's stable id (its /dev/serial/by-id name or USB socket,
// never the ttyACM number), in the config pull as features.radio.sticks
// [{ id, use }]; a gateway with the capability radio-stick-assign honours it
// and reports per stick what is chosen (choice), what it serves (use) and a
// hint (note). Conflicts are hints, never bans (stickPlan()). The Smart Home plugin
// gets the devices of zigbee2mqtt through gc.radio.zigbee() / gc.radio.command().
//
// „Für Amazon Alexa freigeben“ (settings.radio.alexa, capability radio-alexa — only the Raspberry Pi image,
// the gateway's docs/radio.md): deCONZ/Phoscon runs on port 80 (Alexa finds the devices through the Hue bridge
// emulation), the gateway's own page stays on port 8642. The gateway reports the port deCONZ really uses
// (telemetry zigbee.webPort, 8090 | 80); everything here follows it: the Phoscon links, the route of „Im Smart
// Home einbinden“ (gatewayWizard.js) and the routes of this gateway to its own deCONZ, which the heartbeat moves
// from 8090 to 80 and back (syncDeconzRoutes; back only the routes moved here).

const { getDb } = require('../db/connection');
const logger = require('../utils/logger');

const MIN_GATEWAY = '1.25.0';
const MAX_SENSORS = 64;
const KEEP_UNACCEPTED_MS = 24 * 3600 * 1000;
const ONLINE_MS = 30 * 60 * 1000;
const MAC_RE = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/;
const ZB_MAC_RE = /^([0-9a-f]{2}:){7}[0-9a-f]{2}$/;
const FORMATS = ['bthome', 'atc1441', 'pvvx', 'mibeacon'];
const STICK_KINDS = ['zigbee', 'thread', 'multi', 'bluetooth'];
const STACKS = ['deconz', 'zigbee2mqtt'];
const STICK_USES = ['deconz', 'zigbee2mqtt', 'thread'];
// the choice per stick (settings.radio.sticks[].use; 'auto' is the default and never stored)
const STICK_CHOICES = ['auto', 'zigbee', 'thread', 'none'];
const STICK_NOTES = ['second', 'radio_off', 'fit', 'no_adapter'];
const STICK_ID_RE = /^[A-Za-z0-9#+.:=@_-]{1,128}$/;
const MAX_STICK_CHOICES = 16;
const Z2M_ADAPTERS = ['ember', 'zstack', 'deconz'];
const Z2M_STATES = ['off', 'no_stick', 'stick_missing', 'unsupported', 'mqtt_missing', 'mqtt_off', 'service_missing', 'starting', 'running', 'error'];
const TH_STATES = ['off', 'no_stick', 'stick_missing', 'stick_busy', 'no_lan', 'service_missing', 'starting', 'no_network', 'detached', 'running', 'error'];
const TH_ROLES = ['disabled', 'detached', 'child', 'router', 'leader'];
const KEY_STATES = ['ok', 'no_key', 'wrong_key', 'unsupported'];
const KEY_RE = /^[0-9a-f]{32}$/;
const TLV_RE = /^[0-9a-f]{20,508}$/;
const MAX_ZIGBEE = 128;
const KEEP_ZIGBEE_MS = 30 * 24 * 3600 * 1000;
const Z_KINDS = ['light', 'plug', 'cover', 'sensor', 'remote', 'climate', 'other'];
// several switched channels (state_l1 …), thermostats and firmware over the air (gateway docs/radio.md "zigbee2mqtt")
const Z_CHANNEL_RE = /^[a-z0-9_]{1,8}$/;
const Z_MAX_CHANNELS = 8;
const Z_MODES = ['off', 'heat', 'auto', 'cool', 'fan_only', 'dry'];
const Z_OTA_STATES = ['idle', 'available', 'updating', 'scheduled'];
const Z_OTA_ERRORS = ['check_failed', 'update_failed'];
const Z_OTA_ACTIONS = ['check', 'update'];
const Z_VERSION_RE = /^[\w.+-]{1,32}$/;
// thermostats of a gateway with z2m-thermostat-ext (gateway 1.47.0, its docs/radio.md): preset, boost, window
const Z_PRESET_RE = /^[a-z0-9_]{1,24}$/;
const Z_MAX_PRESETS = 16;
const Z_UNIT_RE = /^[A-Za-z]{1,8}$/;
const Z_BOOST_MAX = 86400;
// boolean values and commands of such a thermostat → the name in caps that allows setting them
const Z_THERMO_BOOL = { boost: 'boost', window_detection: 'windowDetection', window_open: 'windowOpen' };
// the capabilities of a gateway that gc.radio.zigbee().gateways[] names (radio and zigbee2mqtt ones only)
const Z_GW_CAP_RE = /^(radio|z2m)(-[a-z0-9]{1,24}){0,4}$/;
// values of a zigbee2mqtt device besides those of the Bluetooth sensors
const Z_VALUES = { on: 'bool', bri: [0, 100], ct: [100, 1000], pos: [0, 100], linkquality: [0, 255] };
// updating: the firmware of the radio module is being written (gateway with radio-firmware)
const ZB_STATES = ['off', 'no_stick', 'stick_missing', 'unsupported', 'service_missing', 'starting', 'running', 'key_needed', 'updating', 'error'];
// Firmware of the radio module and Touchlink (gateway docs/radio.md "Firmware des Funkmoduls", "Touchlink";
// capabilities radio-firmware and radio-touchlink)
const FW_VERSION_RE = /^0x[0-9a-f]{8}$/;
const FW_REASONS = ['not_running', 'key_needed', 'service_outdated', 'no_flasher', 'unknown_module', 'not_deconz'];
const FW_STEPS = ['backup', 'download', 'stop', 'flash', 'start', 'check'];
const FW_JOB_STATES = ['running', 'done', 'failed'];
const FW_HINTS = ['retry_later', 'old_firmware_running', 'restore_backup', 'power_cycle_then_retry'];
const FW_JOB_ID_RE = /^[0-9a-f]{12}$/;
const BACKUP_ID_RE = /^\d{8}-\d{6}-[0-9a-f]{6}$/;
const BACKUP_MAX_BYTES = 32 * 1024 * 1024;
const TL_STATES = ['idle', 'scanning', 'identifying', 'resetting'];
const TL_SIGNALS = ['strong', 'medium', 'weak'];
const TL_MAX = 16;
const IEEE_IN_RE = /^(0x[0-9a-f]{16}|([0-9a-f]{2}:){7}[0-9a-f]{2})$/;
const CODE_RE = /^[a-z0-9_]{1,40}$/;
const ZB_SERVICES = ['managed', 'absent', 'image', 'missing'];
// deCONZ/Phoscon on the gateway: port 8090, with „Für Amazon Alexa freigeben“ 80 (gateway capability radio-alexa)
const DECONZ_PORT = 8090;
const ALEXA_PORT = 80;
const ALEXA_STATES = ['off', 'switching', 'active', 'unavailable'];
const ALEXA_REASONS = ['stack', 'zigbee_off', 'service_outdated', 'not_running'];
const BLE_STATES = ['off', 'no_adapter', 'starting', 'running', 'error'];
// values of a sensor: [min, max] for numbers, 'bool' for flags (everything else is dropped)
const VALUES = {
  temperature: [-60, 120], humidity: [0, 100], battery: [0, 100], pressure: [300, 1200], illuminance: [0, 200000],
  dewpoint: [-60, 100], voltage: [0, 60], pm25: [0, 2000], pm10: [0, 2000], co2: [0, 20000], tvoc: [0, 60000],
  moisture: [0, 100], button: [0, 255], uv: [0, 20], power: [-100000, 100000], energy: [0, 1e7],
  opening: 'bool', door: 'bool', window: 'bool', motion: 'bool', occupancy: 'bool', presence: 'bool',
  moisture_wet: 'bool', smoke: 'bool', battery_low: 'bool', vibration: 'bool', tamper: 'bool', light: 'bool',
};

class RadioError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

function db() { return getDb(); }
function json(s) { try { return s ? JSON.parse(s) : null; } catch { return null; } }
function iso(ms) { return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null; }
function oneOf(v, list, dflt = null) { return list.includes(v) ? v : dflt; }

/** Text without control characters, trimmed, at most n characters ('' for a non-string). */
function clean(v, n) {
  if (typeof v !== 'string') return '';
  let out = '';
  for (const ch of v) { const c = ch.codePointAt(0); out += c < 32 || c === 127 ? ' ' : ch; }
  return out.trim().replace(/\s+/g, ' ').slice(0, n);
}

function isoOrNull(v) {
  if (typeof v !== 'string' || v.length > 40) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

// ─── Settings (part of the gateway's features) ─────────────────────────

/** The sticks set by hand (any shape) → [{ id, use, model }] — valid ones, the first per id, no 'auto'. */
function normalizeSticks(raw) {
  const out = [];
  const seen = new Set();
  for (const e of Array.isArray(raw) ? raw.slice(0, 64) : []) {
    if (!e || typeof e !== 'object' || typeof e.id !== 'string' || !STICK_ID_RE.test(e.id) || seen.has(e.id)) continue;
    if (!STICK_CHOICES.includes(e.use) || e.use === 'auto') continue;
    seen.add(e.id);
    out.push({ id: e.id, use: e.use, model: clean(e.model, 48) || null });
    if (out.length >= MAX_STICK_CHOICES) break;
  }
  return out;
}

/** radio.sticks of an admin change → the list, or RadioError('invalid'). */
function patchSticks(val) {
  if (!Array.isArray(val) || val.length > MAX_STICK_CHOICES) throw new RadioError('invalid', `radio.sticks: a list of up to ${MAX_STICK_CHOICES} sticks`);
  for (const e of val) {
    if (!e || typeof e !== 'object' || typeof e.id !== 'string' || !STICK_ID_RE.test(e.id) || !STICK_CHOICES.includes(e.use)) {
      throw new RadioError('invalid', 'radio.sticks: { id, use: auto | zigbee | thread | none }');
    }
  }
  return normalizeSticks(val);
}

/** features.radio of the stored settings (any shape) → { zigbee: true|false|null, ble, stack, thread, sticks, alexa } */
function normalizeSettings(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return { zigbee: typeof r.zigbee === 'boolean' ? r.zigbee : null, ble: r.ble === true, stack: oneOf(r.stack, STACKS, 'deconz'), thread: r.thread === true, sticks: normalizeSticks(r.sticks), alexa: r.alexa === true };
}

function settingsOf(peerId) { return require('./gatewayFeatures').get(peerId).radio; }

/** features.radio of the config pull — stack, thread, sticks and bleKeys only when set (older hashes stay). */
function configPayload(peerId) {
  const s = settingsOf(peerId);
  const out = { zigbee: s.zigbee, ble: s.ble };
  if (s.stack !== 'deconz') out.stack = s.stack;
  if (s.thread) out.thread = true;
  if (s.sticks.length) out.sticks = s.sticks.map((e) => ({ id: e.id, use: e.use }));
  // „Für Amazon Alexa freigeben“: only with deCONZ and only when on (older hashes stay)
  if (s.alexa && s.stack !== 'zigbee2mqtt') out.alexa = true;
  const rev = s.ble ? keysRev(peerId) : null;
  if (rev) out.bleKeys = rev;
  return out;
}

/** Does zigbee2mqtt run for this gateway (chosen and not switched off)? */
function z2mWanted(s) { return s.stack === 'zigbee2mqtt' && s.zigbee !== false; }

/**
 * Is any part of "Funk" on: Bluetooth, Thread, or Zigbee by its stack
 * (zigbee2mqtt: unless switched off; deCONZ: what the gateway wants — automatic
 * means "on when it finds a radio" — or, without its report, the switch).
 * s: the radio settings, t: telemetryRadio(tel) or null.
 */
function enabledOf(s, t) {
  return !!(s.ble || s.thread || (s.stack === 'zigbee2mqtt' ? z2mWanted(s) : (t ? t.zigbee.want : s.zigbee === true)));
}

// ─── Telemetry (features.radio of the heartbeat, input of the gateway) ─

function cleanError(e) {
  if (!e || typeof e !== 'object') return null;
  const code = typeof e.code === 'string' && /^[a-z0-9_]{1,40}$/.test(e.code) ? e.code : 'error';
  return { code, at: Number.isSafeInteger(e.at) ? e.at : null };
}

/** telemetry.features.radio, checked and cut → the view or null (gateway without the function). */
function telemetryRadio(tel) {
  const r = tel && tel.features && tel.features.radio;
  if (!r || typeof r !== 'object') return null;
  const z = r.zigbee && typeof r.zigbee === 'object' ? r.zigbee : {};
  const b = r.ble && typeof r.ble === 'object' ? r.ble : {};
  const th = r.thread && typeof r.thread === 'object' ? r.thread : {};
  const zt = r.zigbee2mqtt && typeof r.zigbee2mqtt === 'object' ? r.zigbee2mqtt : null;
  const sticks = (Array.isArray(r.sticks) ? r.sticks : []).slice(0, 8).filter((s) => s && typeof s === 'object' && STICK_KINDS.includes(s.kind)).map((s) => ({
    kind: s.kind, model: clean(s.model, 48) || null, bus: s.bus === 'usb' ? 'usb' : (s.bus === 'uart' ? 'uart' : 'builtin'),
    tty: typeof s.tty === 'string' && /^(tty[A-Z]{3}[0-9]{1,3}|hci[0-9]{1,2})$/.test(s.tty) ? s.tty : null, deconz: s.deconz === true,
    z2m: oneOf(s.z2m, Z2M_ADAPTERS), thread: s.thread === true, use: oneOf(s.use, STICK_USES),
    // a gateway with radio-stick-assign: the stable id, the choice it honours and its hint
    id: s.kind !== 'bluetooth' && typeof s.id === 'string' && STICK_ID_RE.test(s.id) ? s.id : null,
    idKind: oneOf(s.idKind, ['serial', 'port', 'uart']),
    choice: oneOf(s.choice, STICK_CHOICES),
    note: oneOf(s.note, STICK_NOTES),
  }));
  const missing = (Array.isArray(r.missing) ? r.missing : []).slice(0, 8)
    .filter((m) => m && typeof m === 'object' && typeof m.id === 'string' && STICK_ID_RE.test(m.id) && (m.use === 'zigbee' || m.use === 'thread'))
    .map((m) => ({ id: m.id, use: m.use }));
  const recentOf = (list) => (Array.isArray(list) ? list : []).slice(0, 5).filter((d) => d && typeof d === 'object' && typeof d.mac === 'string' && ZB_MAC_RE.test(d.mac)).map((d) => ({
    mac: d.mac, type: d.type === 'light' ? 'light' : 'sensor', name: clean(d.name, 48) || null, model: clean(d.model, 48) || null,
    manufacturer: clean(d.manufacturer, 48) || null, at: isoOrNull(d.at),
  }));
  const net = th.network && typeof th.network === 'object' ? th.network : null;
  const recent = recentOf(z.recent);
  return {
    stack: oneOf(r.stack, STACKS, 'deconz'),
    sticks,
    missing,
    zigbee: {
      stack: oneOf(z.stack || r.stack, STACKS, 'deconz'),
      mode: oneOf(z.mode, ['auto', 'on', 'off'], 'auto'),
      want: z.want === true,
      service: oneOf(z.service, ZB_SERVICES, 'missing'),
      state: oneOf(z.state, ZB_STATES, 'off'),
      model: clean(z.model, 48) || null,
      device: typeof z.device === 'string' && /^tty[A-Z]{3}[0-9]{1,3}$/.test(z.device) ? z.device : null,
      firmware: typeof z.firmware === 'string' && /^0x[0-9a-f]{1,8}$/i.test(z.firmware) ? z.firmware.toLowerCase() : null,
      channel: Number.isInteger(z.channel) && z.channel >= 11 && z.channel <= 26 ? z.channel : null,
      devices: Number.isInteger(z.devices) && z.devices >= 0 && z.devices < 100000 ? z.devices : null,
      permitUntil: isoOrNull(z.permitUntil),
      recent,
      error: cleanError(z.error),
      firmwareUpdate: cleanFirmware(z.firmwareUpdate),
      // the port deCONZ/Phoscon runs on (80 with „Für Amazon Alexa freigeben“); an older gateway: 8090
      webPort: z.webPort === ALEXA_PORT ? ALEXA_PORT : DECONZ_PORT,
      alexa: cleanAlexa(z.alexa),
    },
    touchlink: cleanTouchlinkState(r.touchlink),
    zigbee2mqtt: zt ? {
      want: zt.want === true,
      service: oneOf(zt.service, ZB_SERVICES, 'missing'),
      state: oneOf(zt.state, Z2M_STATES, 'off'),
      broker: oneOf(zt.broker, ['ok', 'mqtt_off', 'mqtt_missing'], 'mqtt_missing'),
      model: clean(zt.model, 48) || null,
      device: typeof zt.device === 'string' && /^tty[A-Z]{3}[0-9]{1,3}$/.test(zt.device) ? zt.device : null,
      adapter: oneOf(zt.adapter, Z2M_ADAPTERS),
      version: typeof zt.version === 'string' && /^[0-9][0-9a-z.+-]{0,23}$/i.test(zt.version) ? zt.version : null,
      firmware: clean(zt.firmware, 32) || null,
      channel: Number.isInteger(zt.channel) && zt.channel >= 11 && zt.channel <= 26 ? zt.channel : null,
      devices: Number.isInteger(zt.devices) && zt.devices >= 0 && zt.devices < 100000 ? zt.devices : null,
      permitUntil: isoOrNull(zt.permitUntil),
      recent: recentOf(zt.recent),
      error: cleanError(zt.error),
    } : null,
    ble: {
      enabled: b.enabled === true,
      state: oneOf(b.state, BLE_STATES, 'off'),
      mode: oneOf(b.mode, ['legacy', 'extended', 'shared']),
      adapter: b.adapter && typeof b.adapter === 'object' && typeof b.adapter.name === 'string' && /^hci[0-9]{1,2}$/.test(b.adapter.name)
        ? { name: b.adapter.name, bus: b.adapter.bus === 'usb' ? 'usb' : 'builtin', model: clean(b.adapter.model, 48) || null } : null,
      sensors: Number.isInteger(b.sensors) && b.sensors >= 0 ? Math.min(b.sensors, 999) : 0,
      keys: Number.isInteger(b.keys) && b.keys >= 0 ? Math.min(b.keys, 64) : null,
      lastAt: isoOrNull(b.lastAt),
      error: cleanError(b.error),
    },
    thread: {
      sticks: Number.isInteger(th.sticks) && th.sticks >= 0 ? Math.min(th.sticks, 8) : 0,
      models: (Array.isArray(th.models) ? th.models : []).slice(0, 4).map((m) => clean(m, 48)).filter(Boolean),
      otbr: th.otbr === true,
      // a gateway with the border router (capability radio-stacks) names its state; older ones only detect
      supported: typeof th.state === 'string',
      want: th.want === true,
      service: oneOf(th.service, ZB_SERVICES, 'missing'),
      state: oneOf(th.state, TH_STATES, 'off'),
      role: oneOf(th.role, TH_ROLES),
      model: clean(th.model, 48) || null,
      device: typeof th.device === 'string' && /^tty[A-Z]{3}[0-9]{1,3}$/.test(th.device) ? th.device : null,
      network: net ? {
        name: clean(net.name, 16) || null,
        channel: Number.isInteger(net.channel) && net.channel >= 11 && net.channel <= 26 ? net.channel : null,
        panId: Number.isInteger(net.panId) && net.panId >= 0 && net.panId <= 0xffff ? net.panId : null,
        extPanId: typeof net.extPanId === 'string' && /^[0-9a-f]{16}$/.test(net.extPanId) ? net.extPanId : null,
      } : null,
      routers: Number.isInteger(th.routers) && th.routers >= 0 && th.routers < 100 ? th.routers : null,
      forwarding: typeof th.forwarding === 'boolean' ? th.forwarding : null,
      error: cleanError(th.error),
    },
  };
}

/** telemetry.features.radio.zigbee.alexa → { enabled, available, reason, state } or null (gateway without it). */
function cleanAlexa(a) {
  if (!a || typeof a !== 'object') return null;
  return { enabled: a.enabled === true, available: a.available === true, reason: oneOf(a.reason, ALEXA_REASONS), state: oneOf(a.state, ALEXA_STATES, 'off') };
}

// ─── Firmware of the radio module and Touchlink (telemetry, input of the gateway) ─

function intIn(v, lo, hi) { return Number.isInteger(v) && v >= lo && v <= hi ? v : null; }
function fwVersion(v) { return typeof v === 'string' && FW_VERSION_RE.test(v.toLowerCase()) ? v.toLowerCase() : null; }
function boolOrNull(v) { return typeof v === 'boolean' ? v : null; }
function codeOf(v) { return typeof v === 'string' && CODE_RE.test(v) ? v : null; }

/**
 * telemetry.features.radio.zigbee.firmwareUpdate (and …/firmware/status) → the view or null.
 * deCONZ sticks name `0x…` versions; zigbee2mqtt only the stick and its own firmware text (reason not_deconz).
 */
function cleanFirmware(f) {
  if (!f || typeof f !== 'object') return null;
  const j = f.job && typeof f.job === 'object' ? f.job : null;
  const res = j && j.result && typeof j.result === 'object' ? j.result : null;
  const err = j && j.error && typeof j.error === 'object' ? j.error : null;
  const latest = fwVersion(f.latest);
  const job = j && typeof j.id === 'string' && FW_JOB_ID_RE.test(j.id) ? {
    id: j.id,
    state: oneOf(j.state, FW_JOB_STATES, 'failed'),
    step: oneOf(j.step, FW_STEPS),
    progress: intIn(j.progress, 0, 100),
    attempt: intIn(j.attempt, 1, 9),
    module: clean(j.module, 48) || null,
    from: fwVersion(j.from),
    to: fwVersion(j.to),
    startedAt: isoOrNull(j.startedAt),
    finishedAt: isoOrNull(j.finishedAt),
    backup: typeof j.backup === 'string' && BACKUP_ID_RE.test(j.backup) ? j.backup : null,
    error: err && codeOf(err.code) ? { code: err.code, hint: oneOf(err.hint, FW_HINTS) } : null,
    result: res ? {
      version: fwVersion(res.version),
      channel: intIn(res.channel, 11, 26),
      sameChannel: boolOrNull(res.sameChannel),
      sameNetwork: boolOrNull(res.sameNetwork),
      devicesBack: intIn(res.devicesBack, 0, 99999),
      devicesTotal: intIn(res.devicesTotal, 0, 99999),
      durationS: intIn(res.durationS, 0, 86400),
    } : null,
  } : null;
  return {
    module: clean(f.module, 48) || null,
    installed: fwVersion(f.installed) || clean(f.installed, 32) || null,
    latest,
    available: f.available === true && !!latest,
    checkedAt: isoOrNull(f.checkedAt),
    canUpdate: f.canUpdate === true && !!latest,
    reason: oneOf(f.reason, FW_REASONS),
    job,
    backups: intIn(f.backups, 0, 99) || 0,
    lastBackupAt: isoOrNull(f.lastBackupAt),
  };
}

/** The backups of the Zigbee network on the gateway ([{ id, at, size }], newest first, at most 10). */
function cleanBackupList(list) {
  return (Array.isArray(list) ? list : []).slice(0, 10)
    .filter((b) => b && typeof b === 'object' && typeof b.id === 'string' && BACKUP_ID_RE.test(b.id))
    .map((b) => ({ id: b.id, at: isoOrNull(b.at), size: intIn(b.size, 0, BACKUP_MAX_BYTES) }));
}

function cleanTouchlinkLast(l) {
  if (!l || typeof l !== 'object' || (l.action !== 'identify' && l.action !== 'reset')) return null;
  return { action: l.action, ieee: typeof l.ieee === 'string' && ZB_MAC_RE.test(l.ieee) ? l.ieee : null, ok: l.ok === true, at: isoOrNull(l.at), error: codeOf(l.error) };
}
function cleanTouchlinkError(e) {
  return e && typeof e === 'object' && codeOf(e.code) ? { code: e.code, at: isoOrNull(e.at) } : null;
}

/** telemetry.features.radio.touchlink (state and counts only) → the view or null. */
function cleanTouchlinkState(t) {
  if (!t || typeof t !== 'object') return null;
  return {
    state: oneOf(t.state, TL_STATES, 'idle'),
    found: intIn(t.found, 0, TL_MAX) || 0,
    foreign: intIn(t.foreign, 0, TL_MAX) || 0,
    scannedAt: isoOrNull(t.scannedAt),
    last: cleanTouchlinkLast(t.last),
    error: cleanTouchlinkError(t.error),
  };
}

/** One hit of a Touchlink scan → the view or null. */
function cleanTouchlinkHit(r) {
  if (!r || typeof r !== 'object' || typeof r.ieee !== 'string' || !ZB_MAC_RE.test(r.ieee.toLowerCase())) return null;
  return {
    ieee: r.ieee.toLowerCase(),
    channel: intIn(r.channel, 11, 26),
    rssi: intIn(r.rssi, -127, 20),
    signal: oneOf(r.signal, TL_SIGNALS),
    panId: intIn(r.panId, 0, 0xffff),
    factoryNew: boolOrNull(r.factoryNew),
    own: r.own === true,
    manufacturer: clean(r.manufacturer, 48) || null,
    model: clean(r.model, 48) || null,
    name: clean(r.name, 48) || null,
  };
}

/**
 * The answer of …/touchlink/result → { state, scannedAt, results, own, last, error }: lamps that belong to
 * this gateway already (`own`) are left out — only their number stays (the dialog never offers to reset them).
 */
function cleanTouchlinkResult(t) {
  const s = t && typeof t === 'object' ? t : {};
  const hits = (Array.isArray(s.results) ? s.results : []).slice(0, TL_MAX).map(cleanTouchlinkHit).filter(Boolean);
  return {
    state: oneOf(s.state, TL_STATES, 'idle'),
    scannedAt: isoOrNull(s.scannedAt),
    results: hits.filter((x) => !x.own),
    own: hits.filter((x) => x.own).length,
    last: cleanTouchlinkLast(s.last),
    error: cleanTouchlinkError(s.error),
  };
}

// ─── Bluetooth sensors (gateway → server) ──────────────────────────────

function cleanValues(v) {
  const out = {};
  if (!v || typeof v !== 'object') return out;
  for (const [k, rule] of Object.entries(VALUES)) {
    if (!(k in v)) continue;
    const x = v[k];
    if (rule === 'bool') { if (typeof x === 'boolean') out[k] = x; continue; }
    if (typeof x === 'number' && Number.isFinite(x) && x >= rule[0] && x <= rule[1]) out[k] = Math.round(x * 1000) / 1000;
  }
  return out;
}

/** One sensor of a report → the stored view or null. */
function cleanSensor(s) {
  if (!s || typeof s !== 'object' || typeof s.mac !== 'string' || !MAC_RE.test(s.mac) || !FORMATS.includes(s.format)) return null;
  const seen = Date.parse(s.seenAt);
  const first = Date.parse(s.firstSeen);
  return {
    mac: s.mac,
    format: s.format,
    encrypted: s.encrypted === true,
    keyState: oneOf(s.keyState, KEY_STATES),
    name: clean(s.name, 32) || null,
    values: cleanValues(s.values),
    rssi: Number.isInteger(s.rssi) && s.rssi >= -127 && s.rssi <= 20 ? s.rssi : null,
    seenAt: Number.isFinite(seen) ? seen : null,
    firstSeen: Number.isFinite(first) ? first : null,
  };
}

/** POST /api/v1/gateway/radio/ble { scannedAt, adapter, sensors } — what the gateway hears now (rows it no longer names stay). */
function ingestBle(peerId, body, now = Date.now()) {
  const b = body && typeof body === 'object' ? body : {};
  if (!Array.isArray(b.sensors)) throw new RadioError('invalid', 'sensors must be a list');
  const list = b.sensors.slice(0, MAX_SENSORS).map(cleanSensor).filter(Boolean);
  const d = db();
  let n = 0;
  d.transaction(() => {
    const up = d.prepare(`INSERT INTO gateway_ble_sensors (peer_id, mac, format, encrypted, key_state, adv_name, data, rssi, first_seen, seen_at, reported_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(peer_id, mac) DO UPDATE SET format = excluded.format, encrypted = excluded.encrypted, key_state = excluded.key_state,
        adv_name = COALESCE(excluded.adv_name, gateway_ble_sensors.adv_name), data = excluded.data, rssi = excluded.rssi,
        seen_at = MAX(COALESCE(gateway_ble_sensors.seen_at, 0), COALESCE(excluded.seen_at, 0)), reported_at = excluded.reported_at`);
    const seenMac = new Set();
    for (const s of list) {
      if (seenMac.has(s.mac)) continue;
      seenMac.add(s.mac);
      up.run(peerId, s.mac, s.format, s.encrypted ? 1 : 0, s.keyState, s.name, JSON.stringify(s.values), s.rssi, s.firstSeen || now, Math.min(s.seenAt || now, now), now);
      n++;
    }
    // at most 256 rows per gateway: the oldest of the not taken over go first
    d.prepare(`DELETE FROM gateway_ble_sensors WHERE peer_id = ? AND accepted = 0 AND mac NOT IN (
      SELECT mac FROM gateway_ble_sensors WHERE peer_id = ? ORDER BY accepted DESC, seen_at DESC LIMIT 256)`).run(peerId, peerId);
  })();
  return { sensors: n };
}

/** A guess of the model from the format and the address (only for the label). */
function modelOf(r) {
  if (r.format === 'atc1441' || r.format === 'pvvx' || (r.format === 'mibeacon' && r.mac.startsWith('A4:C1:38'))) return 'Xiaomi LYWSD03MMC';
  const n = String(r.adv_name || '');
  if (/^SBHT/i.test(n)) return 'Shelly BLU H&T';
  if (/^SBDW/i.test(n)) return 'Shelly BLU Door/Window';
  if (/^SBMO/i.test(n)) return 'Shelly BLU Motion';
  if (/^SBBT/i.test(n)) return 'Shelly BLU Button';
  if (r.format === 'bthome') return 'BTHome';
  return null;
}

function sensorView(r, now = Date.now()) {
  return {
    mac: r.mac,
    format: r.format,
    encrypted: r.encrypted === 1,
    hasKey: !!r.key_enc,
    keyState: r.key_state || null,
    accepted: r.accepted === 1,
    name: r.label || null,
    advName: r.adv_name || null,
    model: modelOf(r),
    values: json(r.data) || {},
    rssi: r.rssi,
    online: Number.isFinite(r.seen_at) && now - r.seen_at < ONLINE_MS,
    firstSeen: iso(r.first_seen),
    seenAt: iso(r.seen_at),
  };
}

/** The sensors of one gateway: taken over first, then by the last packet. */
function sensorsOf(peerId, now = Date.now()) {
  return db().prepare('SELECT * FROM gateway_ble_sensors WHERE peer_id = ? ORDER BY accepted DESC, seen_at DESC LIMIT 128').all(peerId).map((r) => sensorView(r, now));
}

function needMac(mac) {
  const m = typeof mac === 'string' ? mac.toUpperCase() : '';
  if (!MAC_RE.test(m)) throw new RadioError('invalid', 'invalid sensor address');
  return m;
}

/** "Übernehmen" / rename / give back: { accepted?, name? } → the view. */
function setSensor(peerId, mac, patch) {
  const m = needMac(mac);
  const p = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : null;
  if (!p) throw new RadioError('invalid', 'invalid body');
  const row = db().prepare('SELECT * FROM gateway_ble_sensors WHERE peer_id = ? AND mac = ?').get(peerId, m);
  if (!row) throw new RadioError('not_found', 'no such sensor');
  const sets = [];
  const vals = [];
  if ('accepted' in p) {
    if (typeof p.accepted !== 'boolean') throw new RadioError('invalid', 'accepted must be true or false');
    sets.push('accepted = ?'); vals.push(p.accepted ? 1 : 0);
  }
  if ('name' in p) {
    if (p.name !== null && typeof p.name !== 'string') throw new RadioError('invalid', 'name must be text');
    const n = clean(p.name || '', 60);
    sets.push('label = ?'); vals.push(n || null);
  }
  if ('key' in p) {
    // the key of an encrypted sensor (BTHome v2 / Xiaomi bindkey): 32 hex digits, stored encrypted, never shown again
    if (p.key !== null && typeof p.key !== 'string') throw new RadioError('invalid', 'key must be 32 hex digits');
    const k = typeof p.key === 'string' ? p.key.trim().toLowerCase().replace(/[\s:-]/g, '') : '';
    if (k && !KEY_RE.test(k)) throw new RadioError('invalid_key', 'key must be 32 hex digits');
    sets.push('key_enc = ?'); vals.push(k ? require('../utils/crypto').encrypt(k) : null);
    if (!k) { sets.push('key_state = ?'); vals.push(null); }
  }
  if (!sets.length) throw new RadioError('invalid', 'nothing to change');
  db().prepare(`UPDATE gateway_ble_sensors SET ${sets.join(', ')} WHERE peer_id = ? AND mac = ?`).run(...vals, peerId, m);
  // a new key: the config pull names a new stand (features.radio.bleKeys), the gateway fetches the keys
  if ('key' in p) require('./gatewayFeatures').notifyGateway(peerId);
  return sensorView(db().prepare('SELECT * FROM gateway_ble_sensors WHERE peer_id = ? AND mac = ?').get(peerId, m));
}

function removeSensor(peerId, mac) {
  const m = needMac(mac);
  const had = db().prepare('SELECT key_enc FROM gateway_ble_sensors WHERE peer_id = ? AND mac = ?').get(peerId, m);
  const r = db().prepare('DELETE FROM gateway_ble_sensors WHERE peer_id = ? AND mac = ?').run(peerId, m);
  if (!r.changes) throw new RadioError('not_found', 'no such sensor');
  if (had && had.key_enc) require('./gatewayFeatures').notifyGateway(peerId);
  return { removed: true };
}

/** gc.radio.sensors(): the taken-over sensors of every gateway with Bluetooth on. */
function pluginSensors(now = Date.now()) {
  const rows = db().prepare(`SELECT s.*, p.name AS gw_name FROM gateway_ble_sensors s
    JOIN peers p ON p.id = s.peer_id AND p.enabled = 1 AND p.peer_type = 'gateway'
    WHERE s.accepted = 1 ORDER BY p.name, s.label, s.mac`).all();
  return rows.filter((r) => settingsOf(r.peer_id).ble).map((r) => {
    const v = sensorView(r, now);
    return {
      id: 'ble:' + r.mac.replace(/:/g, '').toLowerCase(), gatewayId: r.peer_id, gateway: r.gw_name, mac: r.mac,
      name: v.name || v.advName || v.model || r.mac, model: v.model, format: v.format, values: v.values,
      battery: Number.isFinite(v.values.battery) ? v.values.battery : null, online: v.online, seenAt: v.seenAt,
    };
  });
}

// ─── Keys of encrypted Bluetooth sensors (gateway pulls them) ──────────

/** The stand of the keys of a gateway (hex) or null without keys — the config pull names only this. */
function keysRev(peerId) {
  const rows = db().prepare('SELECT mac, key_enc FROM gateway_ble_sensors WHERE peer_id = ? AND key_enc IS NOT NULL ORDER BY mac').all(peerId);
  if (!rows.length) return null;
  const h = require('node:crypto').createHash('sha256');
  for (const r of rows) h.update(r.mac + '\n' + r.key_enc + '\n');
  return h.digest('hex').slice(0, 32);
}

/** GET /api/v1/gateway/radio/ble/keys — { rev, keys: { MAC: hex } } of this gateway only (never logged, never cached). */
function keysFor(peerId) {
  const keys = {};
  if (!settingsOf(peerId).ble) return { rev: null, keys };
  for (const r of db().prepare('SELECT mac, key_enc FROM gateway_ble_sensors WHERE peer_id = ? AND key_enc IS NOT NULL ORDER BY mac LIMIT 64').all(peerId)) {
    try {
      const k = require('../utils/crypto').decrypt(r.key_enc);
      if (KEY_RE.test(k)) keys[r.mac] = k;
    } catch { logger.warn({ peerId }, 'radio: a sensor key is not readable'); }
  }
  return { rev: keysRev(peerId), keys };
}

// ─── zigbee2mqtt devices (gateway → server, plugins) ───────────────────

const IEEE_MAC_RE = ZB_MAC_RE;

function cleanZigbeeValues(v, caps = {}, kind = null) {
  const out = cleanValues(v);
  if (!v || typeof v !== 'object') return out;
  for (const [k, rule] of Object.entries(Z_VALUES)) {
    if (!(k in v)) continue;
    const x = v[k];
    if (rule === 'bool') { if (typeof x === 'boolean') out[k] = x; continue; }
    if (typeof x === 'number' && Number.isFinite(x) && x >= rule[0] && x <= rule[1]) out[k] = Math.round(x);
  }
  if (typeof v.action === 'string' && /^[a-z0-9_-]{1,32}$/i.test(v.action)) out.action = v.action;
  // channels of a device with several outputs: { l1: true, l2: false }
  if (v.ch && typeof v.ch === 'object' && !Array.isArray(v.ch)) {
    const ch = {};
    for (const [k, x] of Object.entries(v.ch).slice(0, Z_MAX_CHANNELS)) if (Z_CHANNEL_RE.test(k) && typeof x === 'boolean') ch[k] = x;
    if (Object.keys(ch).length) out.ch = ch;
  }
  // a thermostat: target temperature (half degrees stay), mode, heating right now, valve
  if (typeof v.setpoint === 'number' && Number.isFinite(v.setpoint) && v.setpoint >= 0 && v.setpoint <= 50) out.setpoint = Math.round(v.setpoint * 10) / 10;
  if (Z_MODES.includes(v.mode)) out.mode = v.mode;
  if (typeof v.heating === 'boolean') out.heating = v.heating;
  if (typeof v.valve === 'number' && Number.isFinite(v.valve) && v.valve >= 0 && v.valve <= 100) out.valve = Math.round(v.valve);
  // z2m-thermostat-ext: preset (one the device names), boost, window, boost length — only of a thermostat
  if (kind === 'climate') {
    const c = caps && typeof caps === 'object' ? caps : {};
    if (typeof v.preset === 'string' && Z_PRESET_RE.test(v.preset) && (!Array.isArray(c.presets) || c.presets.includes(v.preset))) out.preset = v.preset;
    for (const k of Object.keys(Z_THERMO_BOOL)) if (typeof v[k] === 'boolean') out[k] = v[k];
    if (typeof v.boost_time === 'number' && Number.isFinite(v.boost_time) && v.boost_time >= 0 && v.boost_time <= Z_BOOST_MAX) out.boost_time = Math.round(v.boost_time * 100) / 100;
  }
  // firmware over the air
  if (v.ota && typeof v.ota === 'object' && !Array.isArray(v.ota)) {
    const o = { state: oneOf(v.ota.state, Z_OTA_STATES, 'idle') };
    if (o.state === 'updating' && typeof v.ota.progress === 'number' && Number.isFinite(v.ota.progress)) o.progress = Math.max(0, Math.min(100, Math.round(v.ota.progress)));
    for (const k of ['installed', 'latest']) if (typeof v.ota[k] === 'string' && Z_VERSION_RE.test(v.ota[k])) o[k] = v.ota[k];
    const checked = typeof v.ota.checked === 'string' ? Date.parse(v.ota.checked) : NaN;
    if (Number.isFinite(checked)) o.checked = new Date(checked).toISOString();
    if (Z_OTA_ERRORS.includes(v.ota.error)) o.error = v.ota.error;
    out.ota = o;
  }
  return out;
}

function cleanZigbeeCaps(c) {
  const o = c && typeof c === 'object' ? c : {};
  const out = {};
  for (const k of ['bri', 'ct', 'position', 'power', 'battery', 'ota']) if (o[k] === true) out[k] = true;
  if (o.color === 'xy' || o.color === 'hs') out.color = o.color;
  if (Array.isArray(o.channels)) {
    const ch = [...new Set(o.channels.filter((x) => typeof x === 'string' && Z_CHANNEL_RE.test(x)))].slice(0, Z_MAX_CHANNELS);
    if (ch.length >= 2) out.channels = ch;
  }
  const sp = o.setpoint && typeof o.setpoint === 'object' ? o.setpoint : null;
  const n = (x, lo, hi) => typeof x === 'number' && Number.isFinite(x) && x >= lo && x <= hi;
  if (sp && n(sp.min, 0, 40) && n(sp.max, 1, 50) && sp.max > sp.min && n(sp.step, 0.1, 5)) out.setpoint = { min: sp.min, max: sp.max, step: sp.step };
  if (Array.isArray(o.modes)) {
    const modes = Z_MODES.filter((m) => o.modes.includes(m));
    if (modes.length) out.modes = modes;
  }
  // z2m-thermostat-ext: what the thermostat can set (gateway 1.47.0)
  if (Array.isArray(o.presets) && o.presets.length <= 64) {
    const presets = [...new Set(o.presets.filter((x) => typeof x === 'string' && Z_PRESET_RE.test(x)))].slice(0, Z_MAX_PRESETS);
    if (presets.length) out.presets = presets;
  }
  for (const k of Object.values(Z_THERMO_BOOL)) if (o[k] === true) out[k] = true;
  const bt = o.boostTime && typeof o.boostTime === 'object' && !Array.isArray(o.boostTime) ? o.boostTime : null;
  if (bt && n(bt.min, 0, Z_BOOST_MAX) && n(bt.max, 0, Z_BOOST_MAX) && bt.max > bt.min && n(bt.step, Number.MIN_VALUE, bt.max - bt.min)) {
    out.boostTime = { min: bt.min, max: bt.max, step: bt.step };
    if (typeof bt.unit === 'string' && Z_UNIT_RE.test(bt.unit)) out.boostTime.unit = bt.unit;
  }
  return out;
}

/** One device of a report → the stored view or null. */
function cleanZigbeeDevice(d) {
  if (!d || typeof d !== 'object' || typeof d.ieee !== 'string') return null;
  const ieee = d.ieee.toLowerCase();
  if (!IEEE_MAC_RE.test(ieee)) return null;
  const seen = Date.parse(d.seenAt);
  const kind = oneOf(d.kind, Z_KINDS, 'other');
  const caps = cleanZigbeeCaps(d.caps);
  return {
    ieee,
    name: clean(d.name, 64) || null,
    model: clean(d.model, 48) || null,
    vendor: clean(d.vendor, 48) || null,
    description: clean(d.description, 80) || null,
    kind,
    caps,
    values: cleanZigbeeValues(d.values, caps, kind),
    type: d.type === 'router' ? 'router' : 'end_device',
    power: clean(d.power, 24) || null,
    supported: d.supported !== false,
    interview: oneOf(d.interview, ['done', 'running', 'failed'], 'done'),
    available: typeof d.available === 'boolean' ? d.available : null,
    seenAt: Number.isFinite(seen) ? seen : null,
  };
}

/** POST /api/v1/gateway/radio/zigbee { stack, devices } — the complete device list of its zigbee2mqtt. */
function ingestZigbee(peerId, body, now = Date.now()) {
  const b = body && typeof body === 'object' ? body : {};
  if (b.stack !== 'zigbee2mqtt' || !Array.isArray(b.devices)) throw new RadioError('invalid', 'stack zigbee2mqtt with a device list expected');
  const list = b.devices.slice(0, MAX_ZIGBEE).map(cleanZigbeeDevice).filter(Boolean);
  const d = db();
  const seen = new Set();
  d.transaction(() => {
    const up = d.prepare(`INSERT INTO gateway_zigbee_devices (peer_id, ieee, name, model, vendor, description, kind, caps, data, dev_type, power, supported, interview, available, seen_at, reported_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(peer_id, ieee) DO UPDATE SET name = excluded.name, model = excluded.model, vendor = excluded.vendor, description = excluded.description,
        kind = excluded.kind, caps = excluded.caps, data = excluded.data, dev_type = excluded.dev_type, power = excluded.power, supported = excluded.supported,
        interview = excluded.interview, available = excluded.available,
        seen_at = MAX(COALESCE(gateway_zigbee_devices.seen_at, 0), COALESCE(excluded.seen_at, 0)), reported_at = excluded.reported_at`);
    for (const z of list) {
      if (seen.has(z.ieee)) continue;
      seen.add(z.ieee);
      up.run(peerId, z.ieee, z.name, z.model, z.vendor, z.description, z.kind, JSON.stringify(z.caps), JSON.stringify(z.values), z.type, z.power,
        z.supported ? 1 : 0, z.interview, z.available === null ? null : (z.available ? 1 : 0), z.seenAt ? Math.min(z.seenAt, now) : null, now);
    }
    // the list is complete: what zigbee2mqtt no longer knows is gone (removed from the network)
    const keep = [...seen];
    d.prepare(`DELETE FROM gateway_zigbee_devices WHERE peer_id = ?${keep.length ? ` AND ieee NOT IN (${keep.map(() => '?').join(',')})` : ''}`).run(peerId, ...keep);
  })();
  return { devices: seen.size };
}

function zigbeeView(r, now = Date.now()) {
  return {
    ieee: r.ieee, name: r.name, model: r.model, vendor: r.vendor, description: r.description, kind: r.kind,
    caps: json(r.caps) || {}, values: json(r.data) || {}, type: r.dev_type, power: r.power, supported: r.supported === 1, interview: r.interview,
    available: r.available === null || r.available === undefined ? null : r.available === 1,
    online: r.available === 0 ? false : (Number.isFinite(r.seen_at) ? now - r.seen_at < (r.power === 'Battery' ? 26 * 3600 * 1000 : ONLINE_MS) : r.available === 1),
    seenAt: iso(r.seen_at),
  };
}

/** The zigbee2mqtt devices of one gateway (stored). */
function zigbeeDevicesOf(peerId, now = Date.now()) {
  return db().prepare('SELECT * FROM gateway_zigbee_devices WHERE peer_id = ? ORDER BY name, ieee LIMIT ?').all(peerId, MAX_ZIGBEE).map((r) => zigbeeView(r, now));
}

/**
 * gc.radio.zigbee(): the zigbee2mqtt devices of every gateway that runs zigbee2mqtt —
 * { gateways: [{ id, name, reportedAt, capabilities }], devices: [{ id: 'z2m:<ieee hex>', gatewayId, gateway, ieee, name, model, vendor, kind, caps, values, online, seenAt }] }.
 * A gateway listed under `gateways` reports its complete list (a device missing there is gone); its `capabilities`
 * are the radio ones of its heartbeat (radio*, z2m-*, e.g. z2m-thermostat-ext), [] for one that names none.
 */
function pluginZigbee(now = Date.now()) {
  const gws = db().prepare(`SELECT p.id, p.name, m.last_health FROM peers p JOIN gateway_meta m ON m.peer_id = p.id WHERE p.enabled = 1 AND p.peer_type = 'gateway' ORDER BY p.name`).all()
    .filter((g) => { try { return z2mWanted(settingsOf(g.id)); } catch { return false; } });
  const out = { gateways: [], devices: [] };
  for (const g of gws) {
    const last = db().prepare('SELECT MAX(reported_at) AS at FROM gateway_zigbee_devices WHERE peer_id = ?').get(g.id);
    out.gateways.push({ id: g.id, name: g.name, reportedAt: iso(last && last.at), capabilities: gatewayRadioCaps(g) });
    for (const v of zigbeeDevicesOf(g.id, now)) {
      if (!v.supported || v.interview !== 'done' || v.kind === 'other') continue;
      out.devices.push({ id: 'z2m:' + v.ieee.replace(/:/g, ''), gatewayId: g.id, gateway: g.name, ieee: v.ieee, name: v.name || v.model || v.ieee, model: v.model, vendor: v.vendor,
        kind: v.kind, caps: v.caps, values: v.values, battery: Number.isFinite(v.values.battery) ? v.values.battery : null, online: v.online, seenAt: v.seenAt });
    }
  }
  return out;
}

/** The radio capabilities a gateway names in its heartbeat (telemetry.capabilities) → a clean list, [] without. */
function gatewayRadioCaps(g) {
  let caps;
  try { caps = require('./gatewayFeatures').telemetryOf(g).capabilities; } catch { return []; }
  if (!Array.isArray(caps)) return [];
  return [...new Set(caps.slice(0, 128).filter((c) => typeof c === 'string' && c.length <= 48 && Z_GW_CAP_RE.test(c)))].slice(0, 32);
}

/**
 * The command of a plugin { on, bri, ct, xy, hue, sat, cover, pos } → only these keys, checked. Also: one channel of a
 * device with several ({ on, channel }), a thermostat ({ setpoint, mode }) and firmware ({ ota: 'check' | 'update' },
 * alone). A thermostat of a gateway with z2m-thermostat-ext also takes { preset, boost, boost_time, window_detection,
 * window_open } (with setpoint/mode too) — only what `caps` (the stored caps of the device) allow.
 */
function cleanCommand(set, caps = {}) {
  if (!set || typeof set !== 'object' || Array.isArray(set)) throw new RadioError('invalid', 'set must be an object');
  const out = {};
  const num = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
  if ('on' in set) { if (typeof set.on !== 'boolean') throw new RadioError('invalid', 'on must be true or false'); out.on = set.on; }
  if ('bri' in set) { if (!num(set.bri, 0, 100)) throw new RadioError('invalid', 'bri: 0…100'); out.bri = set.bri; }
  if ('ct' in set) { if (!num(set.ct, 100, 1000)) throw new RadioError('invalid', 'ct: mired'); out.ct = set.ct; }
  if ('hue' in set) { if (!num(set.hue, 0, 65535)) throw new RadioError('invalid', 'hue: 0…65535'); out.hue = set.hue; }
  if ('sat' in set) { if (!num(set.sat, 0, 254)) throw new RadioError('invalid', 'sat: 0…254'); out.sat = set.sat; }
  if ('xy' in set) { if (!(Array.isArray(set.xy) && set.xy.length === 2 && set.xy.every((x) => num(x, 0, 1)))) throw new RadioError('invalid', 'xy: [x, y]'); out.xy = set.xy; }
  if ('cover' in set) { if (!['open', 'close', 'stop'].includes(set.cover)) throw new RadioError('invalid', 'cover: open | close | stop'); out.cover = set.cover; }
  if ('pos' in set) { if (!num(set.pos, 0, 100)) throw new RadioError('invalid', 'pos: 0…100'); out.pos = set.pos; }
  if ('channel' in set) {
    if (typeof set.channel !== 'string' || !Z_CHANNEL_RE.test(set.channel) || typeof set.on !== 'boolean') throw new RadioError('invalid', 'channel: a channel name with on true or false');
    out.channel = set.channel;
  }
  if ('setpoint' in set) { if (!num(set.setpoint, 0, 50)) throw new RadioError('invalid', 'setpoint: 0…50 °C'); out.setpoint = set.setpoint; }
  if ('mode' in set) { if (!Z_MODES.includes(set.mode)) throw new RadioError('invalid', 'mode: ' + Z_MODES.join(' | ')); out.mode = set.mode; }
  const c = caps && typeof caps === 'object' ? caps : {};
  if ('preset' in set) {
    if (!Array.isArray(c.presets)) throw new RadioError('invalid', 'the device has no presets');
    if (typeof set.preset !== 'string' || !c.presets.includes(set.preset)) throw new RadioError('invalid', 'preset: ' + c.presets.join(' | '));
    out.preset = set.preset;
  }
  for (const [k, capName] of Object.entries(Z_THERMO_BOOL)) {
    if (!(k in set)) continue;
    if (c[capName] !== true) throw new RadioError('invalid', 'the device cannot set ' + k);
    if (typeof set[k] !== 'boolean') throw new RadioError('invalid', k + ' must be true or false');
    out[k] = set[k];
  }
  if ('boost_time' in set) {
    const bt = c.boostTime;
    if (!bt || typeof bt !== 'object') throw new RadioError('invalid', 'the device cannot set boost_time');
    if (!num(set.boost_time, bt.min, bt.max)) throw new RadioError('invalid', 'boost_time: ' + bt.min + '…' + bt.max + (bt.unit ? ' ' + bt.unit : ''));
    out.boost_time = set.boost_time;
  }
  if ('ota' in set) {
    if (!Z_OTA_ACTIONS.includes(set.ota) || Object.keys(out).length) throw new RadioError('invalid', 'ota: check | update, nothing else with it');
    out.ota = set.ota;
  }
  if (!Object.keys(out).length) throw new RadioError('invalid', 'nothing to do');
  return out;
}

/** gc.radio.command(id, set) — switch a zigbee2mqtt device through its gateway. */
async function zigbeeCommand(id, set) {
  const m = /^z2m:([0-9a-f]{16})$/.exec(String(id || ''));
  if (!m) throw new RadioError('invalid', 'id: z2m:<16 hex digits>');
  const ieee = m[1].match(/../g).join(':');
  const row = db().prepare(`SELECT z.peer_id, z.caps FROM gateway_zigbee_devices z JOIN peers p ON p.id = z.peer_id AND p.enabled = 1 WHERE z.ieee = ? ORDER BY z.reported_at DESC LIMIT 1`).get(ieee);
  if (!row || !z2mWanted(settingsOf(row.peer_id))) throw new RadioError('not_found', 'no such device');
  const body = { ieee, set: cleanCommand(set, json(row.caps) || {}) };
  const r = await mgmt(row.peer_id, '/api/radio/zigbee/set', body, 8000);
  if (!r) throw new RadioError('gateway_unreachable', 'the gateway does not answer');
  if (r.status === 202) return { accepted: true };
  if (r.status === 404) throw new RadioError('not_found', 'the gateway does not know this device');
  if (r.status === 400) throw new RadioError('invalid', 'the device cannot do that');
  const err = r.body && typeof r.body.error === 'string' ? r.body.error : null;
  throw new RadioError(ANSWERS[err] || 'gateway_error', err || ('gateway answered ' + r.status));
}

/** "Entfernen" in the tab: the device leaves the Zigbee network (zigbee2mqtt). */
async function removeZigbee(peerId, ieee) {
  const m = typeof ieee === 'string' ? ieee.toLowerCase() : '';
  if (!IEEE_MAC_RE.test(m)) throw new RadioError('invalid', 'invalid device address');
  const g = gatewayOf(peerId);
  needSupport(g);
  const r = await mgmt(g.id, '/api/radio/zigbee/remove', { ieee: m }, 8000);
  if (!r) throw new RadioError('gateway_unreachable', 'the gateway does not answer');
  if (r.status === 202) return { accepted: true };
  if (r.status === 404) throw new RadioError('not_found', 'the gateway does not know this device');
  const err = r.body && typeof r.body.error === 'string' ? r.body.error : null;
  throw new RadioError(ANSWERS[err] || 'gateway_error', err || ('gateway answered ' + r.status));
}

/** every hour: sensors nobody took over and nobody heard for a day go; zigbee2mqtt devices not reported for 30 days too */
function housekeeping(now = Date.now()) {
  const a = db().prepare('DELETE FROM gateway_ble_sensors WHERE accepted = 0 AND COALESCE(seen_at, 0) < ?').run(now - KEEP_UNACCEPTED_MS).changes;
  const b = db().prepare('DELETE FROM gateway_zigbee_devices WHERE reported_at < ?').run(now - KEEP_ZIGBEE_MS).changes;
  return a + b;
}

// ─── Management calls (server → gateway) ───────────────────────────────

function mgmt(peerId, p, body, timeoutMs, opts) {
  return opts ? require('./gateways').mgmtCall(peerId, p, body || {}, timeoutMs, opts) : require('./gateways').mgmtCall(peerId, p, body || {}, timeoutMs);
}

function gatewayOf(peerId) { return require('./gatewayFeatures').needGateway(peerId); }

function needSupport(g) {
  const tel = require('./gatewayFeatures').telemetryOf(g);
  if (!supported(tel)) throw new RadioError('gateway_unsupported', 'the gateway is too old for radio (from ' + MIN_GATEWAY + ')');
  return tel;
}

function supported(tel) {
  return !!(tel && Array.isArray(tel.capabilities) && tel.capabilities.includes('radio'));
}

/** Does the gateway know zigbee2mqtt, Thread and sensor keys? Its capability `radio-stacks` says so. */
function stacksSupported(tel) {
  return !!(supported(tel) && tel.capabilities.includes('radio-stacks'));
}

/** Can the gateway take sticks set by hand? Its capability `radio-stick-assign` says so. */
function assignSupported(tel) {
  return !!(supported(tel) && tel.capabilities.includes('radio-stick-assign'));
}

function needStacks(g) {
  const tel = needSupport(g);
  if (!stacksSupported(tel)) throw new RadioError('gateway_unsupported', 'the gateway is too old for zigbee2mqtt and Thread (newer than ' + LAST_WITHOUT_STACKS + ')');
  return tel;
}

// only for the hint texts (the switch goes by the capability): the last gateway release without them
const LAST_WITHOUT_STACKS = '1.31.0';
const LAST_WITHOUT_ASSIGN = '1.33.1';
// the first gateway release with Touchlink and the firmware update (capabilities radio-touchlink, radio-firmware;
// gatecontrol-gateway #100) — only for the hint "ab Gateway …", the buttons go by the capability
const MIN_FIRMWARE_GATEWAY = '1.62.0';
const ANSWERS = { not_running: 'not_running', key_needed: 'key_needed', feature_disabled: 'unavailable', deconz_failed: 'deconz_failed', invalid_request: 'invalid',
  has_network: 'has_network', no_network: 'no_network', otbr_failed: 'otbr_failed', not_found: 'not_found',
  busy: 'busy', firmware_update: 'firmware_update', no_update: 'no_update', service_outdated: 'service_outdated', no_flasher: 'no_flasher',
  unknown_module: 'unknown_module', not_deconz: 'not_deconz' };

async function zigbeeCall(peerId, p, body) {
  const g = gatewayOf(peerId);
  needSupport(g);
  const r = await mgmt(g.id, p, body, 8000);
  if (!r) throw new RadioError('gateway_unreachable', 'the gateway does not answer');
  if (r.status === 202) return { accepted: true };
  const err = r.body && typeof r.body.error === 'string' ? r.body.error : null;
  throw new RadioError(ANSWERS[err] || 'gateway_error', err || ('gateway answered ' + r.status));
}

/** "Anlernen starten": deCONZ / zigbee2mqtt accepts new devices for `seconds` (180). */
function pair(peerId, seconds = 180) {
  const s = Number.isInteger(seconds) && seconds >= 60 && seconds <= 254 ? seconds : 180;
  return zigbeeCall(peerId, '/api/radio/zigbee/pair', { seconds: s });
}
/** deCONZ takes new API keys for 60 s (the Smart Home plugin gets its own). */
function unlock(peerId) { return zigbeeCall(peerId, '/api/radio/zigbee/unlock', {}); }
/** "Erneut versuchen" after key_needed. */
function retry(peerId) { return zigbeeCall(peerId, '/api/radio/zigbee/retry', {}); }

/**
 * The pairing of the gateway's Zigbee network right now (gc.radio.pairState, "Gateway ersetzen" in the Smart Home
 * plugin): live from the gateway when it answers, else its last heartbeat → { stack, live, permitUntil (ISO | null:
 * closed), recent: [{ ieee, type, name, model, manufacturer, at }] } — the devices that joined last (deCONZ or
 * zigbee2mqtt, whichever runs).
 */
async function pairState(peerId) {
  const g = gatewayOf(peerId);
  const tel = needSupport(g);
  let radio = telemetryRadio(tel);
  let live = false;
  const alive = db().prepare('SELECT alive FROM gateway_meta WHERE peer_id = ?').get(g.id);
  const l = alive && alive.alive === 1 ? await liveStatus(g.id).catch(() => null) : null;
  if (l) { radio = l; live = true; }
  const z2m = settingsOf(g.id).stack === 'zigbee2mqtt';
  const part = radio ? (z2m ? radio.zigbee2mqtt : radio.zigbee) : null;
  const until = part && part.permitUntil && Date.parse(part.permitUntil) > Date.now() ? part.permitUntil : null;
  return {
    stack: z2m ? 'zigbee2mqtt' : 'deconz',
    live,
    permitUntil: until,
    recent: (part && Array.isArray(part.recent) ? part.recent : []).map((d) => ({ ieee: d.mac, type: d.type, name: d.name, model: d.model, manufacturer: d.manufacturer, at: d.at })),
  };
}

// ─── Thread (OpenThread Border Router on the gateway) ──────────────────

const NETWORK_NAME_RE = /^[A-Za-z0-9 ._-]{1,16}$/;

/** "Netz anlegen": a new Thread network (name optional, the rest random). */
function threadForm(peerId, name) {
  const n = name == null || name === '' ? null : String(name).trim();
  if (n !== null && !NETWORK_NAME_RE.test(n)) throw new RadioError('invalid', 'name: up to 16 letters, digits, space . _ -');
  const g = gatewayOf(peerId);
  needStacks(g);
  return zigbeeCall(g.id, '/api/radio/thread/form', n ? { name: n } : {});
}

/** "Vorhandenem Netz beitreten": the active dataset of another border router (TLV hex) — passed through, never stored or logged. */
function threadJoin(peerId, dataset) {
  const d = typeof dataset === 'string' ? dataset.trim().toLowerCase().replace(/\s+/g, '') : '';
  if (!TLV_RE.test(d)) throw new RadioError('invalid_dataset', 'dataset: the TLV hex string of another border router');
  const g = gatewayOf(peerId);
  needStacks(g);
  return zigbeeCall(g.id, '/api/radio/thread/join', { dataset: d });
}

/** The active dataset (TLV hex) for a Matter controller — on request only, never stored. */
async function threadDataset(peerId) {
  const g = gatewayOf(peerId);
  needStacks(g);
  const r = await mgmt(g.id, '/api/radio/thread/dataset', {}, 8000);
  if (!r) throw new RadioError('gateway_unreachable', 'the gateway does not answer');
  if (r.status === 200 && r.body && typeof r.body.dataset === 'string' && TLV_RE.test(r.body.dataset)) return { dataset: r.body.dataset };
  const err = r.body && typeof r.body.error === 'string' ? r.body.error : null;
  throw new RadioError(ANSWERS[err] || 'gateway_error', err || ('gateway answered ' + r.status));
}

/** The live state of the gateway (the tab "Funk"), null when it does not answer. */
async function liveStatus(peerId) {
  // 24 sensors, 64 zigbee2mqtt devices, the Touchlink hits and the backups: more than the 16 KB of a plain call
  const r = await mgmt(peerId, '/api/radio/status', {}, 4000, { maxBytes: 256 * 1024 });
  if (!r || r.status !== 200 || !r.body || !r.body.radio) return null;
  const t = telemetryRadio({ features: { radio: r.body.radio } });
  const list = Array.isArray(r.body.radio.zigbeeDevices) ? r.body.radio.zigbeeDevices : null;
  if (t && list) t.zigbeeDevices = list.slice(0, MAX_ZIGBEE).map(cleanZigbeeDevice).filter(Boolean).map((z) => ({ ...z, seenAt: iso(z.seenAt) }));
  if (t && t.zigbee.firmwareUpdate && Array.isArray(r.body.radio.zigbeeBackups)) t.zigbee.firmwareUpdate.backupList = cleanBackupList(r.body.radio.zigbeeBackups);
  return t;
}

// ─── Touchlink and the firmware of the radio module (capabilities radio-touchlink, radio-firmware) ─

/** Can the gateway reset lamps over Touchlink? Its capability `radio-touchlink` says so. */
function touchlinkSupported(tel) {
  return !!(supported(tel) && tel.capabilities.includes('radio-touchlink'));
}
/** Can the gateway write the firmware of a deCONZ radio module? Its capability `radio-firmware` says so. */
function firmwareSupported(tel) {
  return !!(supported(tel) && tel.capabilities.includes('radio-firmware'));
}
function needCap(g, cap) {
  const tel = needSupport(g);
  if (!tel.capabilities.includes(cap)) throw new RadioError('gateway_unsupported', 'the gateway is too old for this (from ' + MIN_FIRMWARE_GATEWAY + ')');
  return tel;
}
function answerError(r) {
  if (!r) return new RadioError('gateway_unreachable', 'the gateway does not answer');
  if (r.status === 404) return new RadioError('not_found', 'not in the last search');
  const err = r.body && typeof r.body.error === 'string' ? r.body.error : null;
  return new RadioError(ANSWERS[err] || 'gateway_error', err || ('gateway answered ' + r.status));
}
function needIeee(v) {
  const m = typeof v === 'string' ? v.trim().toLowerCase() : '';
  if (!IEEE_IN_RE.test(m)) throw new RadioError('invalid', 'invalid lamp address');
  return m;
}

/**
 * The home alarm of this gateway's home network (WLAN-Wächter, services/wlanGuard.js): armed here or on
 * another gateway of the same home network. While it is armed, the firmware update is locked (Zigbee
 * sensors would be silent for about 2 minutes). → { armed, gatewayId, gateway }
 */
function alarmState(peerId) {
  const id = Number(peerId);
  try {
    const g = gatewayOf(id);
    const p = require('./wlanGuard').featurePart(g.id, require('./gatewayFeatures').telemetryOf(g));
    return { armed: p.enabled === true, gatewayId: p.runsOn ? p.runsOn.id : g.id, gateway: p.runsOn ? p.runsOn.name : null };
  } catch (e) {
    logger.debug({ err: e.message, peerId: id }, 'home alarm state unavailable');
    return { armed: false, gatewayId: id, gateway: null };
  }
}

/** "Suchen": a Touchlink scan (≈ 15 s, zigbee2mqtt up to 2 min); the hits come with touchlinkResult(). */
async function touchlinkScan(peerId) {
  const g = gatewayOf(peerId);
  needCap(g, 'radio-touchlink');
  const r = await mgmt(g.id, '/api/radio/zigbee/touchlink/scan', {}, 8000);
  if (r && r.status === 202) return { accepted: true };
  throw answerError(r);
}

/** The state of Touchlink and the hits of the last scan (lamps of this gateway left out). */
async function touchlinkResult(peerId) {
  const g = gatewayOf(peerId);
  needCap(g, 'radio-touchlink');
  const r = await mgmt(g.id, '/api/radio/zigbee/touchlink/result', {}, 6000);
  if (r && r.status === 200 && r.body && r.body.touchlink) return { touchlink: cleanTouchlinkResult(r.body.touchlink) };
  throw answerError(r);
}

/** "Blinken lassen" / "Zurücksetzen" of a lamp from the last scan (reset: the gateway opens the network 60 s itself). */
async function touchlinkAction(peerId, action, ieee) {
  if (action !== 'identify' && action !== 'reset') throw new RadioError('invalid', 'action: identify or reset');
  const m = needIeee(ieee);
  const g = gatewayOf(peerId);
  needCap(g, 'radio-touchlink');
  const r = await mgmt(g.id, '/api/radio/zigbee/touchlink/' + action, { ieee: m }, 8000);
  if (r && r.status === 202) return { accepted: true };
  throw answerError(r);
}

/** The firmware of the radio module: installed, offered, the job, the backups (check: compare now). */
async function firmwareStatus(peerId, check = false) {
  const g = gatewayOf(peerId);
  needCap(g, 'radio-firmware');
  const r = await mgmt(g.id, '/api/radio/zigbee/firmware/status', check ? { check: true } : {}, 15000, { maxBytes: 64 * 1024 });
  if (r && r.status === 200 && r.body && r.body.firmware) {
    const f = cleanFirmware(r.body.firmware);
    f.backupList = cleanBackupList(r.body.firmware.backupList);
    logFirmwareResult(g, f);
    return { firmware: f, alarm: alarmState(g.id) };
  }
  throw answerError(r);
}

/**
 * "Jetzt aktualisieren": exactly the offered version (0x + 8 hex). Locked while the home alarm is armed
 * (RadioError alarm_armed) — the gateway itself does not know the alarm.
 */
async function firmwareUpdate(peerId, version) {
  const v = typeof version === 'string' ? version.trim().toLowerCase() : '';
  if (!FW_VERSION_RE.test(v)) throw new RadioError('invalid', 'version: 0x and 8 hex digits');
  const g = gatewayOf(peerId);
  needCap(g, 'radio-firmware');
  const a = alarmState(g.id);
  if (a.armed) throw Object.assign(new RadioError('alarm_armed', 'the home alarm is armed — switch it off for the update'), { alarm: a });
  const r = await mgmt(g.id, '/api/radio/zigbee/firmware/update', { version: v }, 10000);
  if (r && r.status === 202) return { accepted: true, version: v };
  throw answerError(r);
}

/** A backup of the Zigbee network (deCONZ export with the network key) → { body: Buffer, filename }. */
async function backupDownload(peerId, id) {
  if (typeof id !== 'string' || !BACKUP_ID_RE.test(id)) throw new RadioError('invalid', 'invalid backup');
  const g = gatewayOf(peerId);
  needCap(g, 'radio-firmware');
  let r;
  try {
    r = await require('./gateways').mgmtBinary(g.id, '/api/radio/zigbee/backup/download', { method: 'POST', body: { id }, maxBytes: BACKUP_MAX_BYTES + 1024, totalMs: 60000, headerMs: 15000 });
  } catch (e) {
    throw new RadioError(e && e.code === 'too_large' ? 'gateway_error' : 'gateway_unreachable', 'the gateway does not answer');
  }
  if (r.status === 200 && /gzip/.test(r.type) && r.body.length > 0) return { body: r.body, filename: 'zigbee-backup-' + id + '.tar.gz' };
  if (r.status === 404) throw new RadioError('not_found', 'the gateway does not have this backup any more');
  throw new RadioError(r.status === 400 ? 'invalid' : 'gateway_error', 'gateway answered ' + r.status);
}

// the result of a firmware job in the activity log — once per job (heartbeat, tab, status)
const loggedJobs = new Set();
function logFirmwareResult(g, f) {
  const j = f && f.job;
  if (!j || (j.state !== 'done' && j.state !== 'failed') || loggedJobs.has(j.id)) return false;
  const at = Date.parse(j.finishedAt || '');
  if (Number.isFinite(at) && Date.now() - at > 7 * 24 * 3600 * 1000) { loggedJobs.add(j.id); return false; }
  const ev = j.state === 'done' ? 'gateway_zigbee_firmware_done' : 'gateway_zigbee_firmware_failed';
  try {
    const seen = db().prepare("SELECT 1 FROM activity_log WHERE event_type IN ('gateway_zigbee_firmware_done', 'gateway_zigbee_firmware_failed') AND json_extract(details, '$.job') = ? LIMIT 1").get(j.id);
    loggedJobs.add(j.id);
    if (seen) return false;
    const res = j.result || {};
    const text = j.state === 'done'
      ? `Zigbee firmware of the ${j.module || 'radio module'} updated to ${(res.version || j.to || '?')} on gateway "${g.name}"`
      : `Zigbee firmware update of the ${j.module || 'radio module'} failed on gateway "${g.name}" (${(j.error && j.error.code) || 'error'})`;
    require('./activity').log(ev, text, {
      source: 'gateway', severity: j.state === 'done' ? 'success' : 'warning',
      details: { peer_id: g.id, job: j.id, module: j.module, from: j.from, to: j.to, ...(j.error ? { code: j.error.code, hint: j.error.hint } : {}),
        ...(j.result ? { channel_same: res.sameChannel, network_same: res.sameNetwork, devices_back: res.devicesBack, devices_total: res.devicesTotal } : {}) },
    });
    return true;
  } catch (e) {
    logger.debug({ err: e.message }, 'zigbee firmware result not logged');
    return false;
  }
}

/** Heartbeat of a gateway: a finished firmware job goes into the activity log (once). */
// ─── „Für Amazon Alexa freigeben“ (capability radio-alexa) ─────────────

/** Can the gateway move deCONZ/Phoscon to port 80 for Alexa? Its capability `radio-alexa` says so (Raspberry Pi image). */
function alexaSupported(tel) {
  return !!(supported(tel) && tel.capabilities.includes('radio-alexa'));
}

/** The port deCONZ/Phoscon runs on at this gateway now: what it reports (80 with Alexa), else 8090. */
function deconzPort(peerId) {
  try {
    const t = telemetryRadio(require('./gatewayFeatures').telemetryOf(gatewayOf(peerId)));
    return t && t.zigbee.webPort === ALEXA_PORT ? ALEXA_PORT : DECONZ_PORT;
  } catch { return DECONZ_PORT; }
}

const movedKey = (peerId) => 'radio_alexa_routes_' + peerId;
function movedRoutes(peerId) {
  try {
    const v = JSON.parse(require('./settings').get(movedKey(peerId), '[]'));
    return Array.isArray(v) ? v.filter((x) => Number.isSafeInteger(x) && x > 0) : [];
  } catch { return []; }
}

/** HTTP routes of this gateway to its own deCONZ on `port` (loopback or its LAN address). */
function ownDeconzRoutes(peerId, port) {
  const hosts = ['127.0.0.1', 'localhost'];
  const row = db().prepare('SELECT lan_ip FROM gateway_meta WHERE peer_id = ?').get(peerId);
  const lan = row && row.lan_ip ? String(row.lan_ip) : null;
  if (lan) hosts.push(lan);
  if (lan && lan.includes(':')) hosts.push(`[${lan}]`);
  return db().prepare(`SELECT id FROM routes WHERE target_kind = 'gateway' AND target_peer_id = ? AND (route_type = 'http' OR route_type IS NULL)
    AND target_lan_port = ? AND target_lan_host IN (${hosts.map(() => '?').join(',')}) ORDER BY id`).all(peerId, port, ...hosts);
}

const syncing = new Set();
/**
 * The routes of this gateway to its own deCONZ follow the port it reports: to 80 every such route on 8090
 * (remembered), back to 8090 only the routes moved here (a route someone pointed at port 80 stays).
 * Through routes.update (config of the gateway, Caddy, events). → the ids moved.
 */
async function syncDeconzRoutes(peerId, port) {
  if ((port !== ALEXA_PORT && port !== DECONZ_PORT) || syncing.has(peerId)) return [];
  const settings = require('./settings');
  const moved = movedRoutes(peerId);
  let ids;
  if (port === ALEXA_PORT) ids = ownDeconzRoutes(peerId, DECONZ_PORT).map((r) => r.id);
  else {
    ids = moved.filter((id) => db().prepare("SELECT 1 FROM routes WHERE id = ? AND target_kind = 'gateway' AND target_peer_id = ? AND target_lan_port = ?").get(id, peerId, ALEXA_PORT));
    if (!ids.length && moved.length) settings.set(movedKey(peerId), '[]');
  }
  if (!ids.length) return [];
  syncing.add(peerId);
  try {
    const done = [];
    for (const id of ids) {
      try { await require('./routes').update(id, { target_lan_port: port }); done.push(id); } catch (e) { logger.warn({ err: e.message, routeId: id, port }, 'deCONZ route not moved (Alexa)'); }
    }
    const next = port === ALEXA_PORT ? [...new Set(moved.concat(done))] : moved.filter((id) => !done.includes(id) && ids.includes(id));
    settings.set(movedKey(peerId), JSON.stringify(next));
    if (done.length) {
      let name = String(peerId);
      try { name = gatewayOf(peerId).name; } catch { /* gone */ }
      try {
        require('./activity').log('gateway_deconz_routes_moved', `Routes to deCONZ/Phoscon on gateway "${name}" moved to port ${port}${port === ALEXA_PORT ? ' (Amazon Alexa)' : ''}`, {
          source: 'system', severity: 'info', details: { peer_id: peerId, port, routes: done },
        });
      } catch { /* best-effort */ }
    }
    return done;
  } finally { syncing.delete(peerId); }
}

function onHeartbeat(peerId, body) {
  const r = body && body.telemetry && body.telemetry.features && body.telemetry.features.radio;
  // „Für Amazon Alexa freigeben“: routes to deCONZ follow the port the gateway reports (only a gateway that names it)
  const wp = r && r.zigbee && (r.zigbee.webPort === ALEXA_PORT || r.zigbee.webPort === DECONZ_PORT) ? r.zigbee.webPort : null;
  if (wp !== null && (wp === ALEXA_PORT || movedRoutes(peerId).length)) {
    syncDeconzRoutes(peerId, wp).catch((e) => logger.warn({ err: e.message }, 'deCONZ routes not synced (Alexa)'));
  }
  const fu = r && r.zigbee && r.zigbee.firmwareUpdate;
  if (!fu || !fu.job) return false;
  const g = gatewayOf(peerId);
  return logFirmwareResult(g, cleanFirmware(fu));
}

/**
 * What the Zigbee firmware update still needs on this gateway (the same rule as the SSH remote maintenance,
 * gatewaySsh/gateway.js upgradeReason): { reason: 'gateway' | 'host' | 'image', minVersion, imageVersion, hostParts }
 * or null. The deCONZ watcher and the RaspBee reset are host parts of the Raspberry Pi: 'host' — the Pi has the host
 * updater, they come with the next gateway update; 'image' — no host updater and an image older than
 * MIN_FIRMWARE_GATEWAY: retrofit once or flash a new image (handbook 6.5). Asked when the capability is missing, or
 * the gateway answers reason service_outdated.
 */
function firmwareUpgrade(tel, platform) {
  const t = tel && typeof tel === 'object' ? tel : {};
  if (!supported(t)) return null;
  const f = firmwareSupported(t) ? (telemetryRadio(t) || { zigbee: {} }).zigbee.firmwareUpdate : null;
  if (firmwareSupported(t) && !(f && f.reason === 'service_outdated')) return null;
  const ssh = require('./gatewaySsh/gateway');
  let reason = ssh.upgradeReason(platform, t, MIN_FIRMWARE_GATEWAY);
  const hostParts = require('./gatewayHostParts');
  // the capability is there, the watcher is old: on a Pi those are its host parts
  if (firmwareSupported(t) && platform === 'rpi') reason = hostParts.hasUpdater(t) ? 'host' : 'image';
  return { reason, minVersion: MIN_FIRMWARE_GATEWAY, imageVersion: platform === 'rpi' ? ssh.imageVersionOf(t) : null,
    ...(platform === 'rpi' ? { hostParts: hostParts.info(t) } : {}) };
}

/** The badge "Zigbee-Update" of the gateway list: { module, installed, latest } or null. */
function firmwareBadge(tel) {
  if (!firmwareSupported(tel)) return null;
  const t = telemetryRadio(tel);
  const f = t && t.zigbee.firmwareUpdate;
  if (!f || !f.available || (f.job && f.job.state === 'running')) return null;
  return { module: f.module, installed: f.installed, latest: f.latest };
}

// ─── Sticks set by hand ────────────────────────────────────────────────

/** What a stick can do for a radio, from the detection: 'ok' | 'fit' (probably not) | 'no_adapter' (zigbee2mqtt cannot drive it). */
function stickFit(s, use, stack) {
  if (!s || use === 'none' || use === 'auto') return 'ok';
  if (use === 'zigbee') {
    if (stack === 'zigbee2mqtt') return s.z2m ? (s.kind === 'thread' ? 'fit' : 'ok') : 'no_adapter';
    return s.deconz ? 'ok' : 'fit';
  }
  return s.thread || s.kind === 'thread' ? 'ok' : 'fit';
}

/**
 * The rows of the list "Funksticks": every stick the gateway sees (without Bluetooth) and every
 * stick set by hand that is not plugged in, each with its choice and the hints for it — hints,
 * never bans (pure: settings + the radio view of the telemetry).
 *   hints: missing (chosen, not plugged in: the radio waits for it), second (another stick has this
 *   radio already), radio_off (the chosen radio is off), fit (the detection says it does not fit,
 *   used anyway), no_adapter (zigbee2mqtt cannot drive it), firmware (a multi stick: its firmware
 *   decides Zigbee or Thread), port (no serial number: the choice holds for the USB socket),
 *   by_hand_only (the gateway does not report stable ids yet — older gateway)
 */
function stickPlan(settings, radio) {
  const s = settings || normalizeSettings(null);
  const r = radio || { sticks: [], missing: [] };
  const chosen = new Map(s.sticks.map((e) => [e.id, e]));
  const stack = s.stack || 'deconz';
  const zigbeeOn = s.zigbee !== false;
  const radioOn = (use) => (use === 'zigbee' ? zigbeeOn : use === 'thread' ? s.thread === true : true);
  const rows = [];
  const firstFor = {};
  const present = (r.sticks || []).filter((x) => x.kind !== 'bluetooth');
  // the stick chosen first for a radio (order of the setting) that is plugged in
  for (const e of s.sticks) {
    if ((e.use === 'zigbee' || e.use === 'thread') && !firstFor[e.use] && present.some((x) => x.id === e.id)) firstFor[e.use] = e.id;
  }
  for (const x of present) {
    const e = x.id ? chosen.get(x.id) : null;
    const choice = e ? e.use : 'auto';
    const hints = [];
    if (choice === 'zigbee' || choice === 'thread') {
      if (firstFor[choice] !== x.id) hints.push('second');
      else if (!radioOn(choice)) hints.push('radio_off');
      else {
        const fit = stickFit(x, choice, stack);
        if (fit !== 'ok') hints.push(fit);
      }
      if (x.kind === 'multi') hints.push('firmware');
    }
    if (x.note && STICK_NOTES.includes(x.note) && !hints.includes(x.note)) hints.unshift(x.note);
    if (x.idKind === 'port') hints.push('port');
    rows.push({ id: x.id, idKind: x.idKind, model: x.model, kind: x.kind, bus: x.bus, tty: x.tty, deconz: x.deconz, z2m: x.z2m, thread: x.thread,
      use: x.use, choice, present: true, hints });
  }
  for (const e of s.sticks) {
    if (present.some((x) => x.id === e.id)) continue;
    rows.push({ id: e.id, idKind: /^port:/.test(e.id) ? 'port' : (/^uart:/.test(e.id) ? 'uart' : 'serial'), model: e.model, kind: null, bus: /^uart:/.test(e.id) ? 'uart' : 'usb',
      tty: null, deconz: false, z2m: null, thread: false, use: null, choice: e.use, present: false, hints: e.use === 'none' ? [] : ['missing'] });
  }
  return rows;
}

/** "Funksticks": set one stick by hand ({ id, use: auto | zigbee | thread | none }); auto forgets it. */
function setStick(peerId, body, { ip, user } = {}) {
  const b = body && typeof body === 'object' ? body : {};
  if (typeof b.id !== 'string' || !STICK_ID_RE.test(b.id)) throw new RadioError('invalid', 'id: the stable id of a stick');
  if (!STICK_CHOICES.includes(b.use)) throw new RadioError('invalid', 'use: auto, zigbee, thread or none');
  const g = gatewayOf(peerId);
  const tel = needSupport(g);
  if (!assignSupported(tel)) throw new RadioError('gateway_unsupported', 'the gateway is too old to set sticks by hand (newer than ' + LAST_WITHOUT_ASSIGN + ')');
  const cur = settingsOf(g.id).sticks;
  const t = telemetryRadio(tel);
  const seen = t ? t.sticks.find((x) => x.id === b.id) : null;
  const known = cur.find((e) => e.id === b.id);
  if (!seen && !known) throw new RadioError('not_found', 'the gateway does not report this stick');
  const model = (seen && seen.model) || (known && known.model) || null;
  // a new choice goes to the end (the first chosen for a radio wins), a changed one keeps its place
  let next;
  if (b.use === 'auto') next = cur.filter((e) => e.id !== b.id);
  else if (known) next = cur.map((e) => (e.id === b.id ? { id: e.id, use: b.use, model } : e));
  else next = cur.concat([{ id: b.id, use: b.use, model }]);
  if (next.length > MAX_STICK_CHOICES) throw new RadioError('invalid', `up to ${MAX_STICK_CHOICES} sticks set by hand`);
  require('./gatewayFeatures').set(g.id, { radio: { sticks: next } }, { ip, user });
  return { sticks: stickPlan(settingsOf(g.id), t) };
}

// ─── Overview (card "Funktionen", tab "Funk") ──────────────────────────

/** Does the compose file of this gateway need the deconz service? (a deCONZ stick is there, or Zigbee was switched on) */
function composeWantsZigbee(peerId) {
  try {
    const g = gatewayOf(peerId);
    const s = settingsOf(g.id);
    if (s.stack === 'zigbee2mqtt') return false;
    const t = telemetryRadio(require('./gatewayFeatures').telemetryOf(g));
    if (t && t.sticks.some((x) => x.deconz)) return true;
    return s.zigbee === true;
  } catch { return false; }
}
/** … the zigbee2mqtt service? (zigbee2mqtt chosen) */
function composeWantsZ2m(peerId) {
  try { return z2mWanted(settingsOf(gatewayOf(peerId).id)); } catch { return false; }
}
/** … the otbr service? (Thread switched on) */
function composeWantsThread(peerId) {
  try { return settingsOf(gatewayOf(peerId).id).thread === true; } catch { return false; }
}

/** What needs one step outside: the compose file (Synology/Linux) when a wanted radio service is missing. */
function composeHint(t, platform) {
  if (!t) return null;
  const missing = (svc) => svc !== 'managed' && svc !== 'image';
  const z = t.zigbee;
  const stick = t.sticks.some((s) => s.deconz);
  const wantDeconz = (t.stack || 'deconz') === 'deconz' && (stick || z.want);
  const zt = t.zigbee2mqtt;
  const th = t.thread || {};
  const needs = [];
  if (wantDeconz && missing(z.service)) needs.push(z.service);
  if (zt && zt.want && zt.state !== 'off' && zt.state !== 'mqtt_off' && zt.state !== 'mqtt_missing' && zt.state !== 'no_stick' && missing(zt.service)) needs.push(zt.service);
  if (th.supported && th.want && th.state !== 'off' && th.state !== 'no_stick' && th.state !== 'stick_busy' && missing(th.service)) needs.push(th.service);
  if (!needs.length) return null;
  if (platform === 'rpi') return needs.every((svc) => svc === 'absent') ? null : 'image';
  return 'compose';
}

/** The part of features.overview for the row "Funk" (and the tab badge). */
function overview(peerId) {
  const g = gatewayOf(peerId);
  const gf = require('./gatewayFeatures');
  const tel = gf.telemetryOf(g);
  const s = settingsOf(g.id);
  const t = telemetryRadio(tel);
  const counts = db().prepare('SELECT SUM(accepted = 1) AS accepted, SUM(accepted = 0) AS fresh FROM gateway_ble_sensors WHERE peer_id = ?').get(g.id) || {};
  const platform = platformOf(g.id, tel);
  const zt = t && t.zigbee2mqtt;
  const z2m = s.stack === 'zigbee2mqtt';
  return {
    zigbee: s.zigbee,
    ble: s.ble,
    stack: s.stack,
    thread: s.thread,
    enabled: enabledOf(s, t),
    supported: supported(tel),
    stacksSupported: stacksSupported(tel),
    minGateway: MIN_GATEWAY,
    platform,
    sticks: t ? t.sticks : [],
    state: t ? {
      zigbee: z2m ? (zt ? zt.state : 'off') : t.zigbee.state,
      service: z2m ? (zt ? zt.service : 'missing') : t.zigbee.service,
      devices: z2m ? (zt ? zt.devices : null) : t.zigbee.devices,
      model: z2m ? (zt ? zt.model : null) : t.zigbee.model,
      ble: t.ble.state, bleSensors: t.ble.sensors, thread: t.thread.sticks,
      ...(t.thread.supported ? { threadState: t.thread.state } : {}),
    } : null,
    sensors: { accepted: Number(counts.accepted) || 0, fresh: Number(counts.fresh) || 0 },
    compose: composeHint(t, platform),
  };
}

/** 'rpi' | 'synology' | 'linux' | null — the platform of the gateway (assistant, else the Pi image's profile). */
function platformOf(peerId, tel) {
  const hw = tel && tel.hardware && typeof tel.hardware === 'object' ? tel.hardware : {};
  if (hw.platform === 'rpi-image') return 'rpi';
  try {
    const row = db().prepare('SELECT platform FROM gateway_meta WHERE peer_id = ?').get(peerId);
    const p = row && row.platform;
    if (p === 'rpi' || p === 'synology' || p === 'linux') return p;
    if (p === 'proxmox') return 'linux';
  } catch { /* column missing on an old schema */ }
  return null;
}

/** Everything the tab "Funk" shows. */
async function view(peerId, { live = true } = {}) {
  const g = gatewayOf(peerId);
  const gf = require('./gatewayFeatures');
  const tel = gf.telemetryOf(g);
  let radio = telemetryRadio(tel);
  let fresh = false;
  const alive = db().prepare('SELECT alive FROM gateway_meta WHERE peer_id = ?').get(g.id);
  if (live && supported(tel) && alive && alive.alive === 1) {
    const l = await liveStatus(g.id).catch(() => null);
    if (l) { radio = l; fresh = true; }
  }
  const hw = tel.hardware && typeof tel.hardware === 'object' ? tel.hardware : {};
  let smarthome = null;
  try {
    const st = require('./gatewayWizard').setupStatus(g.id);
    smarthome = st ? { installed: st.smarthome.installed, assigned: st.smarthome.assigned, url: st.smarthome.plugin_url, route: !!(st.deconz && st.deconz.route_id) } : null;
  } catch (e) { logger.debug({ err: e.message }, 'smart home state unavailable'); }
  let edge = null;
  try {
    const es = require('./edge/store').settings(g.id);
    edge = { edgeEnabled: es.edgeEnabled, mqttEnabled: es.mqttEnabled };
  } catch (e) { logger.debug({ err: e.message }, 'edge settings unavailable'); }
  const platform = platformOf(g.id, tel);
  const settings = settingsOf(g.id);
  let zigbeeDevices = [];
  if (settings.stack === 'zigbee2mqtt') zigbeeDevices = radio && Array.isArray(radio.zigbeeDevices) ? radio.zigbeeDevices : zigbeeDevicesOf(g.id);
  if (radio) delete radio.zigbeeDevices;
  if (radio && radio.zigbee && radio.zigbee.firmwareUpdate) logFirmwareResult(g, radio.zigbee.firmwareUpdate);
  const memTotal = Number(hw.mem_total || tel.mem_total) || null;
  return {
    gateway: { id: g.id, name: g.name, version: typeof tel.gateway_version === 'string' ? tel.gateway_version : null, model: typeof hw.model === 'string' ? hw.model : null, platform,
      imageVersion: typeof hw.image_version === 'string' ? hw.image_version : null, memTotal },
    settings,
    supported: supported(tel),
    stacksSupported: stacksSupported(tel),
    assignSupported: assignSupported(tel),
    minGateway: MIN_GATEWAY,
    lastWithoutStacks: LAST_WITHOUT_STACKS,
    lastWithoutAssign: LAST_WITHOUT_ASSIGN,
    touchlinkSupported: touchlinkSupported(tel),
    firmwareSupported: firmwareSupported(tel),
    // „Für Amazon Alexa freigeben“ (capability radio-alexa) and the port Phoscon runs on now
    alexaSupported: alexaSupported(tel),
    deconzPort: radio && radio.zigbee && radio.zigbee.webPort === ALEXA_PORT ? ALEXA_PORT : DECONZ_PORT,
    minFirmwareGateway: MIN_FIRMWARE_GATEWAY,
    firmwareUpgrade: firmwareUpgrade(tel, platform),
    alarm: firmwareSupported(tel) || require('./zigbeeDiag').channelSupported(tel) ? alarmState(g.id) : null,
    // Zigbee-Diagnose (services/zigbeeDiag.js): what the gateway can (radio-diag, radio-channel, radio-netmap), its summary
    diag: require('./zigbeeDiag').viewPart(tel),
    live: fresh,
    radio,
    sticks: stickPlan(settings, radio),
    sensors: sensorsOf(g.id),
    zigbeeDevices,
    smarthome,
    edge,
    compose: composeHint(radio, platform),
  };
}

const HOST_CODES = { invalid: 'ERR_INVALID', not_found: 'ERR_NOT_FOUND', not_running: 'ERR_RADIO_NOT_RUNNING', gateway_unreachable: 'ERR_GATEWAY_UNREACHABLE', gateway_unsupported: 'ERR_RADIO_NOT_RUNNING', unavailable: 'ERR_RADIO_NOT_RUNNING', gateway_error: 'ERR_GATEWAY_UNREACHABLE' };

module.exports = {
  MIN_GATEWAY, MAX_SENSORS, LAST_WITHOUT_STACKS, LAST_WITHOUT_ASSIGN, RadioError, HOST_CODES,
  normalizeSettings, enabledOf, normalizeSticks, patchSticks, stickPlan, setStick, assignSupported, configPayload, telemetryRadio, cleanSensor, ingestBle, sensorsOf, setSensor, removeSensor, pluginSensors,
  keysRev, keysFor, ingestZigbee, zigbeeDevicesOf, pluginZigbee, zigbeeCommand, removeZigbee, cleanCommand,
  threadForm, threadJoin, threadDataset,
  MIN_FIRMWARE_GATEWAY, cleanFirmware, cleanBackupList, cleanTouchlinkState, cleanTouchlinkResult, touchlinkSupported, firmwareSupported, firmwareUpgrade, alarmState,
  touchlinkScan, touchlinkResult, touchlinkAction, firmwareStatus, firmwareUpdate, backupDownload, logFirmwareResult, onHeartbeat, firmwareBadge, _loggedJobs: loggedJobs,
  DECONZ_PORT, ALEXA_PORT, alexaSupported, deconzPort, syncDeconzRoutes, ownDeconzRoutes,
  housekeeping, pair, pairState, unlock, retry, liveStatus, overview, view, composeWantsZigbee, composeWantsZ2m, composeWantsThread, composeHint, supported, stacksSupported, platformOf,
};
