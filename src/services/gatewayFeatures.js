'use strict';

// Feature switches of a home gateway (phase 3a: network watch, internet
// quality, presence over the home network, UPS status) — stored per gateway
// in gateway_features.settings (migration 128), sent to the gateway in the
// config pull as `features` (gateways.getGatewayConfig; part of the config
// hash, see computeConfigHash there) and shown in the card "Funktionen dieses
// Gateways" of the overview tab with hints about the hardware.
//
//   features (config pull, docs: phase 3a contract §1)
//     netwatch { enabled, portscan }
//     inetq    { enabled, speedtest: 'off'|'4x'|'hourly', targets? }
//     presence { enabled, macs }          macs: only of people who agreed themselves
//     ups      { enabled, host, port, name }
//     timezone 'Europe/Berlin'         phase 3b: the server's time zone (local
//                                       times of the gateway: port scan, speed
//                                       test, the DNS profiles' times)
//     dns      { enabled, … }          phase 3b: DNS filter (services/homeDns.js)
//     cache    { enabled, … }          phase 3b: home cache (services/homeCache.js)
//     print    { enabled, manual, convert, ocr, office }  phase 3c: Drucken & Scannen (services/homePrint.js);
//              convert: PDF für Drucker ohne PDF im Gateway umwandeln (Standard an)
//     radio    { zigbee, ble, stack, thread, sticks, alexa } phase 3c, step 2: Funk (services/homeRadio.js; zigbee null = automatic;
//              alexa: „Für Amazon Alexa freigeben“, deCONZ on port 80 — capability radio-alexa)
//     ai       { enabled, source, lanUrl, lanApi, lanPin, gpu }  phase 3c, step 3: Lokale KI (services/ai/local.js)
//     cameras  { enabled, nobodyHome, credRev, subnets, cameras }  phase 3c, step 4: Kameras (services/homeCameras.js)
//     transcode { enabled, roots, software, trashDays, quality, … }  „Videos umwandeln“ (services/homeTranscode.js)
//     wlanguard { enabled, watch: { devices, minDown, intervalSec, sensorGateway }, sensor }  „WLAN-Wächter“
//              (Hausalarm, services/wlanGuard.js, docs/feature-wlan-guard.md) — only while the watcher or the
//              radio sensor (stage 2) of this gateway is switched on
//     ssh      { enabled, keys, from }  „Fernwartung per SSH“ (services/gatewaySsh, docs/feature-gateway-ssh.md): GateControl's
//              public key line(s) and the hub address — only while allowed, a key exists and this gateway's switch is on
//     internal_dns { server, domains, primary, resolve } | null   "Namen im VPN" (services/vpnNames.js): the zones
//              of the device names and whether the gateway resolves them for its home network (the switch
//              "VPN-Namen im Heimnetz auflösen", off by default; one value for every gateway of a home network,
//              kept with the DNS filter settings: services/homeDns.js `vpnNames`). Whatever the switch says, the
//              gateway keeps questions about these zones away from the router and public resolvers. null: the
//              server has no name service.
//
// What a gateway can do is read from its telemetry: `capabilities` (array)
// or, for a gateway that does not report it, its version (≥ MIN_GATEWAY).

const { getDb } = require('../db/connection');
const { isPrivateIpv4, isUlaIpv6 } = require('../utils/validate');
const logger = require('../utils/logger');

const MIN_GATEWAY = '1.21.0';
// phase 3b (DNS filter, home cache): the gateway release after 1.21.0
const MIN_GATEWAY_3B = '1.22.0';
// phase 3c, step 1 (Drucken & Scannen): only by the capability `print` — the version is the hint
const MIN_GATEWAY_PRINT = '1.24.0';
// PDF an Drucker ohne PDF: das Gateway wandelt um (Capability `print-convert`, die Version ist der Hinweis)
const MIN_GATEWAY_PRINT_CONVERT = '1.30.0';
// phase 3c, step 2 (Funk): only by the capability `radio`
const MIN_GATEWAY_RADIO = '1.25.0';
// phase 3c, step 3 (Lokale KI): only by the capability `ai`
const MIN_GATEWAY_AI = '1.26.0';
// phase 3c, step 4 (Kameras): only by the capability `cameras`
const MIN_GATEWAY_CAMERAS = '1.28.0';
// „Videos umwandeln“ (gateway docs/transcode.md): only by the capability `transcode` — the version is the hint
const MIN_GATEWAY_TRANSCODE = require('./homeTranscode').MIN_GATEWAY;
// Statusseite per HTTPS aus dem VPN (gateway docs/setup-page.md „Aus dem VPN per HTTPS“): only by the
// capability `setup-page-vpn` — the version is the hint
const MIN_GATEWAY_SETUP_PAGE_VPN = '1.42.0';
// MQTT-TLS mit dem Gerätezertifikat (gateway docs/vpn-cert.md „MQTT mit dem Gerätezertifikat“): only by the
// capability `mqtt-vpn-cert` — the version is the hint
const MIN_GATEWAY_MQTT_VPN_CERT = '1.44.0';
// second TLS port 8884 with the self-made certificate next to the device certificate (gateway docs/vpn-cert.md
// „Zweiter Port für Geräte mit Fingerabdruck“): only by the capability `mqtt-fingerprint-port` — the version is the hint
const MIN_GATEWAY_MQTT_FP_PORT = '1.45.0';
const MQTT_FP_PORT = 8884;
// the broker's name in the device area: one label, "mqtt-<gateway's name>" — one level below the device
// area (the wildcard covers no deeper names), one per gateway ("mqtt" alone is kept free there)
const MQTT_HOST_PREFIX = 'mqtt-';
const FEATURE_KEYS = ['netwatch', 'inetq', 'presence', 'ups'];
const SPEEDTEST_PLANS = ['off', '4x', 'hourly'];
const UPS_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const TARGETS_MAX = 4;

const DEFAULTS = Object.freeze({
  netwatch: { enabled: true, portscan: true },
  inetq: { enabled: true, speedtest: '4x', targets: [] },
  presence: { enabled: true },
  ups: { enabled: false, host: '', port: 3493, name: null },
  notify: { outage: true, ups: true },
  print: { enabled: false, manual: [], convert: true, ocr: false, office: false },
  radio: { zigbee: null, ble: false, stack: 'deconz', thread: false, sticks: [], alexa: false },
  ai: { enabled: false, source: 'service', lanUrl: null, lanApi: 'ollama', lanPin: null, gpu: 'off' },
  cameras: { enabled: false, subnets: [], storagePath: null },
  // „Videos umwandeln“: the folders, the DSM user of the service, „ohne Grafik“; trashDays/quality from the plugin
  transcode: { enabled: false, roots: [], uid: null, gid: null, software: false, trashDays: 14, quality: 23 },
  // "Statusseite im Heimnetz": the status page of the gateway in its LAN (gateway docs/setup-page.md);
  // the setup itself and "Zugang ungültig" stay reachable there either way
  setupPage: { status: true },
  // "Statusseite im VPN (HTTPS)": the same status page, read-only, under <hostname>.<device area>:8643 from the
  // VPN — off by default; only with the device wildcard passed on to this gateway, login through this server
  // (services/gatewayStatusVpn.js)
  setupPageVpn: { enabled: false },
  // "Gerätezertifikat verwenden" (Edge › MQTT › TLS): port 8883 of the gateway's broker with the device
  // wildcard under mqtt-<hostname>.<device area> instead of its self-made certificate — off by default;
  // the name resolves in the VPN only while this is on (services/dns.js)
  // fingerprintPort: "Zweiter Port für Geräte mit Fingerabdruck (8884)" — only together with enabled (off by default)
  mqttVpnCert: { enabled: false, fingerprintPort: false },
  // „WLAN-Wächter“ (Hausalarm, services/wlanGuard.js): the outage watcher, one gateway per home network
  // sensor: the radio sensor (stage 2) on the gateway with the USB Wi-Fi stick
  wlanguard: { enabled: false, devices: [], minDown: 2, sensor: { enabled: false, bssids: [], nets: [], channel: 'follow', sensitivity: 'medium', scanAt: 0, restartAt: 0 } },
  // „Notleitung“ (services/uplinkFailover.js, docs/feature-uplink-failover.md): off by default; the address of
  // the backup router and the own second address are admin input (shown in the settings fields only)
  uplink: { enabled: false, router: '', prefix: 24, address: '', addressAuto: true, testIntervalMin: 30, limitMb: 500, testAt: 0 },
  // „Was dieses Gateway kann“ (services/gatewayPlatform.js, docs/feature-platform-check.md): only the time of
  // the last "Erneut prüfen" — the self-test itself runs on the gateway at every start
  platformCheck: { runAt: 0 },
  // „Adressvergabe (DHCP) durch GateControl“ (services/homeDhcp.js, docs/feature-home-dhcp.md): off by default;
  // one gateway per home network, switched on only through the assistant
  dhcp: { stage: 'off', rangeStart: '', rangeEnd: '', excludes: [], leaseKnownH: 72, leaseNewH: 12, dns: 'auto', dnsServers: [], reservations: [], reservationsChecked: false, net: null, gen: 0, stageAt: 0, ha: null },
  // „Haus-Failover“ (services/homeFailover.js, docs/feature-house-failover.md): off by default; stored on ONE gateway
  // of the home network, written only through its own API (writeHouse)
  house: { stage: 'off', vip: '', members: [], devices: [], allowGuests: false, limitMb: 2048, dayLimitMb: 300, rateKbit: 2048, vrid: 0, auth: '', gen: 0, stageAt: 0, offAt: 0 },
  // „Fernwartung per SSH“ (services/gatewaySsh): off by default; written only through its own admin API (writeSsh)
  ssh: { enabled: false, user: null },
});

// Memory of the parts (MB), contract §6 — guide values for the hint only (deCONZ ≈ 90 MB with a
// small network, ble: the passive scan in the gateway process)
const MEM_MB = { gateway: 80, netwatch: 15, inetq: 10, edge: 50, deconz: 90, zigbee2mqtt: 120, otbr: 60, mosquitto: 10, dns: 25, cache: 10, print: 20, ble: 5, printOcr: 80, printOffice: 450 };
// the DNS filter keeps its lists in memory as sorted 53-bit hashes: 8 bytes per entry
// (gateway side 1: 25 MB guide value with typical lists, measured +3 … 20 MB)
const DNS_BYTES_PER_ENTRY = 8;

class FeatureError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

function db() { return getDb(); }
function bool(v, d) { return typeof v === 'boolean' ? v : d; }

/** Settings for the activity log: the VRRP password of the house failover never goes there. */
function logged(s) {
  return s && s.house ? { ...s, house: { ...s.house, auth: s.house.auth ? '•' : '' } } : s;
}

/** The sub-switch (port 8884) only counts with the main switch: without it, it is stored as off. */
function mqttVpnCertSettings(raw) {
  const m = raw && typeof raw === 'object' ? raw : {};
  const enabled = bool(m.enabled, DEFAULTS.mqttVpnCert.enabled);
  return { enabled, fingerprintPort: enabled && bool(m.fingerprintPort, DEFAULTS.mqttVpnCert.fingerprintPort) };
}
function json(s) { try { return s ? JSON.parse(s) : null; } catch { return null; } }

function publicIpv4(ip) {
  const s = String(ip || '').trim();
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return false;
  const o = m.slice(1).map(Number);
  if (o.some((x) => x > 255)) return false;
  if (isPrivateIpv4(s) || o[0] === 0 || o[0] === 127 || o[0] >= 224 || (o[0] === 169 && o[1] === 254) || (o[0] === 100 && o[1] >= 64 && o[1] <= 127)) return false;
  return true;
}

/** Stored settings (any shape) → the complete, valid settings object. */
function normalize(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const nw = r.netwatch || {};
  const iq = r.inetq || {};
  const pr = r.presence || {};
  const up = r.ups || {};
  const no = r.notify || {};
  // the NUT server: a private IPv4 address or — a home network without IPv4 — a unique local IPv6 address (fc00::/7)
  const host = typeof up.host === 'string' && (isPrivateIpv4(up.host.trim()) || isUlaIpv6(up.host.trim())) ? up.host.trim() : '';
  const port = Number.isInteger(up.port) && up.port >= 1 && up.port <= 65535 ? up.port : 3493;
  const targets = Array.isArray(iq.targets) ? [...new Set(iq.targets.filter((x) => typeof x === 'string' && publicIpv4(x)).map((x) => x.trim()))].slice(0, TARGETS_MAX).sort() : [];
  return {
    netwatch: { enabled: bool(nw.enabled, DEFAULTS.netwatch.enabled), portscan: bool(nw.portscan, DEFAULTS.netwatch.portscan) },
    inetq: { enabled: bool(iq.enabled, DEFAULTS.inetq.enabled), speedtest: SPEEDTEST_PLANS.includes(iq.speedtest) ? iq.speedtest : DEFAULTS.inetq.speedtest, targets },
    presence: { enabled: bool(pr.enabled, DEFAULTS.presence.enabled) },
    ups: { enabled: bool(up.enabled, false) && !!host, host, port, name: typeof up.name === 'string' && UPS_NAME_RE.test(up.name) ? up.name : null },
    notify: { outage: bool(no.outage, DEFAULTS.notify.outage), ups: bool(no.ups, DEFAULTS.notify.ups) },
    print: require('./homePrint').normalizeSettings(r.print),
    radio: require('./homeRadio').normalizeSettings(r.radio),
    ai: require('./ai/local').normalizeSettings(r.ai),
    cameras: require('./homeCameras').normalizeSettings(r.cameras),
    transcode: require('./homeTranscode').normalizeSettings(r.transcode),
    setupPage: { status: bool((r.setupPage || {}).status, DEFAULTS.setupPage.status) },
    setupPageVpn: { enabled: bool((r.setupPageVpn || {}).enabled, DEFAULTS.setupPageVpn.enabled) },
    mqttVpnCert: mqttVpnCertSettings(r.mqttVpnCert),
    wlanguard: require('./wlanGuard').normalizeSettings(r.wlanguard),
    uplink: require('./uplinkFailover').normalizeSettings(r.uplink),
    platformCheck: require('./gatewayPlatform').normalizeSettings(r.platformCheck),
    dhcp: require('./homeDhcp').normalizeSettings(r.dhcp),
    house: require('./homeFailover').normalizeSettings(r.house),
    ssh: require('./gatewaySsh/gateway').normalizeSettings(r.ssh),
  };
}

function row(peerId) {
  return db().prepare('SELECT * FROM gateway_features WHERE peer_id = ?').get(peerId) || null;
}

/** The settings of a gateway (defaults when it never had any). */
function get(peerId) {
  const r = row(peerId);
  return normalize(r ? json(r.settings) : null);
}

function gatewayPeer(peerId) {
  const id = Number(peerId);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return db().prepare(`SELECT p.id, p.name, gm.last_health FROM peers p JOIN gateway_meta gm ON gm.peer_id = p.id
    WHERE p.id = ? AND p.peer_type = 'gateway' AND p.enabled = 1`).get(id) || null;
}

function needGateway(peerId) {
  const g = gatewayPeer(peerId);
  if (!g) throw new FeatureError('not_found', 'gateway not found');
  return g;
}

function telemetryOf(g) {
  const h = json(g && g.last_health) || {};
  return h.telemetry && typeof h.telemetry === 'object' ? h.telemetry : {};
}

/**
 * Validate a change from the admin API and merge it into the stored settings.
 * Unknown keys or wrong types → FeatureError('invalid').
 * @returns {{ before, after }}
 */
function applyPatch(current, patch, { ipv6 = false } = {}) {
  const p = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : null;
  if (!p) throw new FeatureError('invalid', 'invalid body');
  const out = JSON.parse(JSON.stringify(current));
  const allowed = { netwatch: ['enabled', 'portscan'], inetq: ['enabled', 'speedtest', 'targets'], presence: ['enabled'], ups: ['enabled', 'host', 'port', 'name'], notify: ['outage', 'ups'], print: ['enabled', 'manual', 'convert', 'ocr', 'office'], radio: ['zigbee', 'ble', 'stack', 'thread', 'sticks', 'alexa'], ai: ['enabled', 'source', 'lanUrl', 'lanApi', 'lanPin', 'gpu'], cameras: ['enabled', 'subnets', 'storagePath'], transcode: ['enabled', 'roots', 'uid', 'gid', 'software', 'trashDays', 'quality'], setupPage: ['status'], setupPageVpn: ['enabled'], mqttVpnCert: ['enabled', 'fingerprintPort'], wlanguard: ['enabled', 'devices', 'minDown', 'sensor'], uplink: ['enabled', 'router', 'prefix', 'address', 'testIntervalMin', 'limitMb', 'test'], platformCheck: ['run'], dhcp: ['stage', 'rangeStart', 'rangeEnd', 'excludes', 'leaseKnownH', 'leaseNewH', 'dns', 'dnsServers', 'reservations', 'reservationsChecked', 'ha'] };
  let any = false;
  for (const [k, v] of Object.entries(p)) {
    if (!allowed[k]) continue; // other keys (lanDiscovery, edge) are handled by the route
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new FeatureError('invalid', `${k}: invalid`);
    for (const [f, val] of Object.entries(v)) {
      if (!allowed[k].includes(f)) throw new FeatureError('invalid', `${k}.${f}: unknown`);
      any = true;
      if (k === 'setupPage') {
        if (typeof val !== 'boolean') throw new FeatureError('invalid', 'setupPage.status: must be true or false');
        out.setupPage.status = val;
      } else if (k === 'cameras') {
        // Kameras: the switch and extra private networks the gateway may reach (services/homeCameras.js)
        try { out.cameras[f] = require('./homeCameras').patchField(f, val); } catch (e) { throw new FeatureError(e.code === 'invalid_host' ? 'invalid_host' : 'invalid', e.message); }
      } else if (k === 'wlanguard') {
        // „WLAN-Wächter“: the switch, the watched devices, from how many devices gone an alarm, the radio sensor (services/wlanGuard.js)
        try { out.wlanguard[f] = require('./wlanGuard').patchField(f, val, current.wlanguard); } catch (e) { throw new FeatureError('invalid', e.message); }
      } else if (k === 'uplink') {
        // „Notleitung“: switch, backup router, prefix, own address (empty = automatic), test interval, data limit,
        // "Jetzt testen" (services/uplinkFailover.js; checked against the other gateways in set → finalize)
        try { out.uplink[f] = require('./uplinkFailover').patchField(f, val); } catch (e) { throw new FeatureError('invalid', e.message); }
      } else if (k === 'dhcp') {
        // „Adressvergabe (DHCP)“: range, exceptions, lease times, DNS, reservations, the stage of the assistant
        // (services/homeDhcp.js; checked against the gateway and its home network in set → finalize)
        try { out.dhcp[f] = require('./homeDhcp').patchField(f, val); } catch (e) { throw new FeatureError(e.code || 'invalid', e.message); }
      } else if (k === 'platformCheck') {
        // „Erneut prüfen“ (services/gatewayPlatform.js; the time is set in set → finalize)
        try { require('./gatewayPlatform').patchField(f, val); } catch (e) { throw new FeatureError('invalid', e.message); }
      } else if (k === 'transcode') {
        // „Videos umwandeln“: switch, media folders, the DSM user, „ohne Grafik“ (services/homeTranscode.js)
        try { out.transcode[f] = require('./homeTranscode').patchField(f, val); } catch (e) { throw new FeatureError('invalid', e.message); }
      } else if (k === 'ai') {
        // Lokale KI: the LAN server only as a private address or a name and a port, the GPU kind (services/ai/local.js)
        try { out.ai[f] = require('./ai/local').patchField(f, val); } catch (e) { throw new FeatureError(e.code === 'invalid_host' ? 'invalid_host' : 'invalid', e.message); }
      } else if (k === 'radio') {
        // zigbee: true | false | null (= automatic: on when the gateway finds a deCONZ radio); stack: deconz | zigbee2mqtt
        if (f === 'sticks') {
          // sticks set by hand: [{ id, use: auto | zigbee | thread | none }] (services/homeRadio.js)
          try { out.radio.sticks = require('./homeRadio').patchSticks(val); } catch (e) { throw new FeatureError('invalid', e.message); }
          continue;
        }
        if (f === 'stack') {
          if (val !== 'deconz' && val !== 'zigbee2mqtt') throw new FeatureError('invalid', 'radio.stack: deconz or zigbee2mqtt');
        } else if (f === 'zigbee' ? !(val === null || typeof val === 'boolean') : typeof val !== 'boolean') throw new FeatureError('invalid', `radio.${f}: must be true or false${f === 'zigbee' ? ' (or null)' : ''}`);
        out.radio[f] = val;
      } else if (k === 'print' && f === 'manual') {
        if (!Array.isArray(val) || val.length > 16 || !val.every((x) => typeof x === 'string' && isPrivateIpv4(x.trim()))) {
          throw new FeatureError('invalid_host', 'print.manual: up to 16 private IPv4 addresses (RFC 1918)');
        }
        out.print.manual = [...new Set(val.map((x) => x.trim()))];
      } else if (f === 'enabled' || f === 'portscan' || f === 'outage' || (k === 'notify' && f === 'ups') || (k === 'print' && ['convert', 'ocr', 'office'].includes(f))
        || (k === 'mqttVpnCert' && f === 'fingerprintPort')) {
        if (typeof val !== 'boolean') throw new FeatureError('invalid', `${k}.${f}: must be true or false`);
        out[k][f] = val;
      } else if (f === 'speedtest') {
        if (!SPEEDTEST_PLANS.includes(val)) throw new FeatureError('invalid', 'inetq.speedtest: off, 4x or hourly');
        out.inetq.speedtest = val;
      } else if (f === 'targets') {
        if (!Array.isArray(val) || val.length > TARGETS_MAX || !val.every((x) => typeof x === 'string' && publicIpv4(x))) {
          throw new FeatureError('invalid', `inetq.targets: up to ${TARGETS_MAX} public IPv4 addresses`);
        }
        out.inetq.targets = val.map((x) => x.trim());
      } else if (f === 'host') {
        const h = typeof val === 'string' ? val.trim() : null;
        if (h === null || (h !== '' && !isPrivateIpv4(h) && !isUlaIpv6(h))) throw new FeatureError('invalid_host', 'ups.host: a private IPv4 address (RFC 1918) or a unique local IPv6 address (fc00::/7)');
        // an IPv6 address only for a gateway that takes one (capability `ipv6-lan`): an older gateway would
        // drop the host and leave the UPS silently off
        if (h !== '' && !isPrivateIpv4(h) && !ipv6 && h !== current.ups.host) throw new FeatureError('ups_host_ipv6', 'ups.host: this gateway takes a private IPv4 address only — update the gateway for IPv6');
        out.ups.host = h;
      } else if (f === 'port') {
        if (!Number.isInteger(val) || val < 1 || val > 65535) throw new FeatureError('invalid', 'ups.port: 1…65535');
        out.ups.port = val;
      } else if (f === 'name') {
        if (val !== null && !(typeof val === 'string' && (val.trim() === '' || UPS_NAME_RE.test(val.trim())))) throw new FeatureError('invalid', 'ups.name: letters, digits, . _ -');
        out.ups.name = val && val.trim() ? val.trim() : null;
      }
    }
  }
  if (!any) throw new FeatureError('invalid', 'nothing to change');
  // port 8884 only next to the device certificate: switching it on alone is refused, switching the device
  // certificate off switches it off as well (normalize)
  if (p.mqttVpnCert && p.mqttVpnCert.fingerprintPort === true && !out.mqttVpnCert.enabled) {
    throw new FeatureError('invalid', 'mqttVpnCert.fingerprintPort: needs mqttVpnCert.enabled');
  }
  // Lokale KI: the pinned certificate belongs to the address it was confirmed for
  if (p.ai) out.ai = require('./ai/local').afterPatch(current.ai, out.ai, p.ai);
  if (out.ups.enabled && !out.ups.host) throw new FeatureError('ups_host_required', 'ups.host is needed to switch the UPS status on');
  return normalize(out);
}

/** Store new settings → the normalised settings; the gateway is told to pull its config. */
function set(peerId, patch, { ip, user } = {}) {
  const g = needGateway(peerId);
  const before = get(g.id);
  const caps = telemetryOf(g).capabilities;
  // Lokale KI: the stored API key belongs to the address it was entered for
  if (patch && patch.ai && patch.ai.lanUrl !== undefined) require('./ai/local').bindKey(g.id, before.ai);
  const after = applyPatch(before, patch, { ipv6: Array.isArray(caps) && caps.includes('ipv6-lan') });
  // „Notleitung“: capability, router before switching on, the own address (automatic or checked), "Jetzt testen"
  if (patch && patch.uplink) {
    const raw = { ...after.uplink, test: patch.uplink.test };
    try { after.uplink = require('./uplinkFailover').finalize(g.id, before.uplink, raw, patch.uplink, telemetryOf(g)); } catch (e) { throw new FeatureError(e.code || 'invalid', e.message); }
  }
  // „Was dieses Gateway kann“: "Erneut prüfen" only for a gateway that knows it, at most every 10 s
  if (patch && patch.platformCheck) {
    try { after.platformCheck = require('./gatewayPlatform').finalize(before.platformCheck, after.platformCheck, patch.platformCheck, telemetryOf(g)); } catch (e) { throw new FeatureError(e.code || 'invalid', e.message); }
  }
  // „Für Amazon Alexa freigeben“: switching it on needs the capability (Raspberry Pi image) and deCONZ;
  // switching it off always works
  if (patch && patch.radio && patch.radio.alexa === true && !before.radio.alexa) {
    if (!require('./homeRadio').alexaSupported(telemetryOf(g))) throw new FeatureError('gateway_unsupported', 'radio.alexa: this gateway cannot move deCONZ to port 80 (Raspberry Pi image, gateway with radio-alexa)');
    if (after.radio.stack === 'zigbee2mqtt') throw new FeatureError('invalid', 'radio.alexa: only with deCONZ (not zigbee2mqtt)');
  }
  // „Adressvergabe (DHCP)“: stage (ready gateway, one per home network), settings against its network, gen
  if (patch && patch.dhcp) {
    try { after.dhcp = require('./homeDhcp').finalize(g.id, before.dhcp, after.dhcp, patch.dhcp, telemetryOf(g)); } catch (e) { throw new FeatureError(e.code || 'invalid', e.message); }
  }
  db().prepare(`INSERT INTO gateway_features (peer_id, settings, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(peer_id) DO UPDATE SET settings = excluded.settings, updated_at = excluded.updated_at`)
    .run(g.id, JSON.stringify(after), Date.now());
  require('./netTrial').wrote('uplink', g.id, before.uplink, after.uplink);
  const changed = FEATURE_KEYS.concat(['notify', 'print', 'radio', 'ai', 'cameras', 'transcode', 'setupPage', 'setupPageVpn', 'mqttVpnCert', 'wlanguard', 'uplink', 'platformCheck', 'dhcp']).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
  // the name mqtt-<gateway>.<device area> exists in the VPN only while the switch is on
  if (changed.includes('mqttVpnCert')) {
    try { require('./dns').rebuildNow(); } catch (e) { logger.warn({ err: e.message }, 'hosts file not rebuilt after the MQTT device certificate switch'); }
  }
  if (changed.length) {
    try {
      require('./activity').log('gateway_features_changed', `Gateway features changed on "${g.name}" (${changed.join(', ')})`, {
        source: 'admin', ipAddress: ip, severity: 'info', details: { peer_id: g.id, ...(user ? { user } : {}), changed, features: logged(after) },
      });
    } catch (e) { logger.debug({ err: e.message }, 'gateway features activity not written'); }
    notifyGateway(g.id);
  }
  // „Adressvergabe (DHCP)“ with failover: the partners' config changes with the primary's settings
  if (changed.includes('dhcp')) {
    try { require('./homeDhcp').afterSet(g.id, before.dhcp, after.dhcp); } catch (e) { logger.warn({ err: e.message }, 'dhcp: partners not told'); }
  }
  // „WLAN-Wächter“: one watcher per home network — switched on here, off on the others
  if (changed.includes('wlanguard')) {
    try { require('./wlanGuard').afterSet(g.id, before.wlanguard, after.wlanguard); } catch (e) { logger.warn({ err: e.message }, 'wlan guard: home network not checked'); }
  }
  return after;
}

/**
 * Store the DHCP settings of a gateway directly — only for the failover's role swap ("backup einspringen
 * lassen", services/homeDhcp.js activateBackup), which moves the role from one gateway to another and so cannot
 * go through the stage rules of `set`. Logged like a change; the gateway is told.
 */
function writeDhcp(peerId, dhcp, { ip, user, why } = {}) {
  const g = needGateway(peerId);
  const before = get(g.id);
  const after = normalize({ ...before, dhcp });
  db().prepare(`INSERT INTO gateway_features (peer_id, settings, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(peer_id) DO UPDATE SET settings = excluded.settings, updated_at = excluded.updated_at`)
    .run(g.id, JSON.stringify(after), Date.now());
  try {
    require('./activity').log('gateway_features_changed', `Gateway features changed on "${g.name}" (dhcp${why ? `: ${why}` : ''})`, {
      source: 'admin', ipAddress: ip, severity: 'info', details: { peer_id: g.id, ...(user ? { user } : {}), changed: ['dhcp'], features: logged(after) },
    });
  } catch (e) { logger.debug({ err: e.message }, 'gateway features activity not written'); }
  notifyGateway(g.id);
  return after;
}

/**
 * Store the switch of „Fernwartung per SSH“ (services/gatewaySsh/gateway.js — the checks are done there). Logged like
 * a change; the gateway is told to pull its config (its line comes or goes).
 */
function writeSsh(peerId, ssh, { ip, user } = {}) {
  const g = needGateway(peerId);
  const before = get(g.id);
  const after = normalize({ ...before, ssh });
  db().prepare(`INSERT INTO gateway_features (peer_id, settings, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(peer_id) DO UPDATE SET settings = excluded.settings, updated_at = excluded.updated_at`)
    .run(g.id, JSON.stringify(after), Date.now());
  if (JSON.stringify(before.ssh) !== JSON.stringify(after.ssh)) {
    try {
      require('./activity').log('gateway_ssh_switched', `SSH remote maintenance ${after.ssh.enabled ? 'switched on' : 'switched off'} on gateway "${g.name}"`, {
        source: 'admin', ipAddress: ip, severity: 'info', details: { peer_id: g.id, peer_name: g.name, ...(user ? { user } : {}), enabled: after.ssh.enabled, account: after.ssh.user },
      });
    } catch (e) { logger.debug({ err: e.message }, 'gateway ssh activity not written'); }
    notifyGateway(g.id);
  }
  return after;
}

/**
 * Store the house failover settings (services/homeFailover.js) of the gateway that owns them for its home network —
 * the checks (router address, members, devices, readiness) are done there. Logged like a change (without the VRRP
 * password); the gateways concerned are told by homeFailover.
 */
function writeHouse(peerId, house, { ip, user, why } = {}) {
  const g = needGateway(peerId);
  const before = get(g.id);
  const after = normalize({ ...before, house });
  db().prepare(`INSERT INTO gateway_features (peer_id, settings, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(peer_id) DO UPDATE SET settings = excluded.settings, updated_at = excluded.updated_at`)
    .run(g.id, JSON.stringify(after), Date.now());
  try {
    const shown = logged(after);
    require('./activity').log('gateway_features_changed', `Gateway features changed on "${g.name}" (house${why ? `: ${why}` : ''})`, {
      source: 'admin', ipAddress: ip, severity: 'info', details: { peer_id: g.id, ...(user ? { user } : {}), changed: ['house'], features: shown },
    });
  } catch (e) { logger.debug({ err: e.message }, 'gateway features activity not written'); }
  return after;
}

/** Exactly these fields of one part as they were before a change on trial (netTrialGateway.js); everything else stays. */
function putBack(peerId, name, fields) {
  const s = get(peerId);
  db().prepare(`INSERT INTO gateway_features (peer_id, settings, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(peer_id) DO UPDATE SET settings = excluded.settings, updated_at = excluded.updated_at`).run(Number(peerId), JSON.stringify(normalize({ ...s, [name]: { ...s[name], ...fields } })), Date.now());
}

/** Tell the gateway its config changed (best-effort, the next poll covers it). */
function notifyGateway(peerId) {
  try {
    require('./gateways').notifyConfigChanged(peerId).catch(() => {});
  } catch (e) { logger.debug({ err: e.message, peerId }, 'config-changed push not sent'); }
}

/**
 * `features` of the config pull. Presence MACs only of devices that count
 * for presence and whose owner agreed (homePresence.macsFor).
 */
function configPayload(peerId) {
  const s = get(peerId);
  const share = vpnCertShare(peerId);
  let macs = [];
  if (s.netwatch.enabled && s.presence.enabled) {
    try { macs = require('./homePresence').macsFor(peerId); } catch (e) { logger.warn({ err: e.message, peerId }, 'presence macs unavailable'); macs = []; }
  }
  return {
    netwatch: { enabled: s.netwatch.enabled, portscan: s.netwatch.portscan },
    // speedVolume: the daily volume of the speed tests and, plan 'hourly', the cap per test and direction
    // (services/inetq.js speedVolume; a gateway without the capability `speed-volume` ignores it)
    inetq: { enabled: s.inetq.enabled, speedtest: s.inetq.speedtest, ...(s.inetq.targets.length ? { targets: s.inetq.targets.slice() } : {}),
      speedVolume: require('./inetq').speedVolume(s.inetq.speedtest) },
    presence: { enabled: s.netwatch.enabled && s.presence.enabled, macs },
    ups: { enabled: s.ups.enabled, host: s.ups.host, port: s.ups.port, name: s.ups.name },
    // phase 3b (contract server side 1–3)
    timezone: timezone(),
    dns: part(peerId, 'dns', () => require('./homeDns').configPayload(peerId)),
    cache: part(peerId, 'cache', () => require('./homeCache').configPayload(peerId)),
    // phase 3c: Drucken & Scannen
    print: part(peerId, 'print', () => require('./homePrint').configPayload(peerId)),
    // phase 3c, step 2: Funk (an older gateway ignores it)
    radio: part(peerId, 'radio', () => require('./homeRadio').configPayload(peerId)),
    // phase 3c, step 3: Lokale KI (an older gateway ignores it)
    ai: part(peerId, 'ai', () => require('./ai/local').configPayload(peerId)),
    // phase 3c, step 4: Kameras (an older gateway ignores it; never a password — the gateway fetches those)
    cameras: part(peerId, 'cameras', () => require('./homeCameras').configPayload(peerId)),
    // „Videos umwandeln“ (capability `transcode`; an older gateway ignores it)
    transcode: part(peerId, 'transcode', () => require('./homeTranscode').configPayload(peerId)),
    // status page of the gateway in its home network (capability `setup-page`; an older gateway ignores it);
    // switched on, also over HTTPS from the VPN (capability `setup-page-vpn`): vpn_https and vpn_name — absent
    // while off, so no other gateway's hash changes
    // smarthome: true → the status page shows „Im Smart Home einbinden“, a link to #gw/<id>/radio/smarthome
    // (capability `setup-page-smarthome`; only while offered, so no other gateway's hash changes)
    setup_page: { status: s.setupPage.status, ...setupPageVpnPayload(s, share.vpn_cert), ...setupPageSmarthomePayload(peerId, s) },
    // switched on only: port 8883 of the broker with the device wildcard (capability `mqtt-vpn-cert`; an older
    // gateway ignores it) — { vpn_cert: true, vpn_name: mqtt-<gateway> }; absent while off, no other hash changes
    ...mqttVpnCertPayload(peerId, s),
    // "Namen im VPN": the zones of the device names (capability `dns-vpn-names`; an older gateway ignores it)
    internal_dns: internalDns(peerId),
    // „WLAN-Wächter“ (capability `wlanguard`; an older gateway ignores it) — only while the watcher or the radio
    // sensor is switched on here, so no other gateway's hash changes
    ...wlanGuardPayload(peerId, s),
    // „Notleitung“ (capability `failover-uplink`; an older gateway ignores it) — only while switched on here,
    // so no other gateway's hash changes
    ...uplinkPayload(s),
    // „Erneut prüfen“ (capability `platform-check`; an older gateway ignores it) — only after the button was
    // used for this gateway, so no other gateway's hash changes
    ...platformCheckPayload(s),
    // „Adressvergabe (DHCP)“ (capability `dhcp`; an older gateway ignores it) — only for the gateway with the
    // role while prepared / on, so no other gateway's hash changes
    ...dhcpPayload(peerId, s),
    // „Haus-Failover“ (capability `house-failover`; an older gateway ignores it) — only for the gateways holding the
    // router address while on / in the fallback, so no other gateway's hash changes
    ...housePayload(peerId),
    // „Fernwartung per SSH“ (capability `ssh-remote`; an older gateway ignores it) — only while switched on for this
    // gateway, so no other gateway's hash changes
    ...sshPayload(peerId, s),
    // "Zertifikat für die Namen" passed on to this gateway (off by default; only when allowed):
    // { wildcard, fingerprint, not_after } — the gateway fetches certificate and key itself
    // (GET /api/v1/gateway/vpn-cert). Absent otherwise, so no other gateway's hash changes.
    ...share,
  };
}

/**
 * `vpn_https` and `vpn_name` of `features.setup_page`: the gateway serves its status page under
 * `<vpn_name>.<area of vpn_cert.wildcard>` (gateway src/setup/vpnHttps.js). vpn_name is the first
 * label of `vpn_cert.host` (the gateway's device name in the device area) — without a shared
 * certificate or a name there is none, and the gateway keeps the port closed (no_name / no_cert).
 */
function wlanGuardPayload(peerId, s) {
  if (!s.wlanguard.enabled && !(s.wlanguard.sensor && s.wlanguard.sensor.enabled)) return {};
  try {
    const w = require('./wlanGuard').configPayload(peerId, s);
    return w ? { wlanguard: w } : {};
  } catch (e) {
    logger.error({ err: e.message, peerId }, 'features.wlanguard not built — sent as switched off');
    return {};
  }
}

function uplinkPayload(s) {
  try {
    const u = require('./uplinkFailover').configPayload(s);
    return u ? { uplink: u } : {};
  } catch (e) {
    logger.error({ err: e.message }, 'features.uplink not built — sent as switched off');
    return {};
  }
}

function dhcpPayload(peerId, s) {
  try {
    const d = require('./homeDhcp').configPayload(peerId, s);
    return d ? { dhcp: d } : {};
  } catch (e) {
    logger.error({ err: e.message, peerId }, 'features.dhcp not built — sent as switched off');
    return {};
  }
}

function housePayload(peerId) {
  try {
    const h = require('./homeFailover').configPayload(peerId);
    return h ? { house: h } : {};
  } catch (e) {
    logger.error({ err: e.message, peerId }, 'features.house not built — sent as switched off');
    return {};
  }
}

function sshPayload(peerId, s) {
  try {
    const p = require('./gatewaySsh/gateway').configPayload(peerId, s.ssh);
    return p ? { ssh: p } : {};
  } catch (e) {
    logger.error({ err: e.message, peerId }, 'features.ssh not built — sent as switched off');
    return {};
  }
}

function platformCheckPayload(s) {
  try {
    const p = require('./gatewayPlatform').configPayload(s);
    return p ? { platform_check: p } : {};
  } catch (e) {
    logger.error({ err: e.message }, 'features.platform_check not built — left out');
    return {};
  }
}

/**
 * `smarthome` of `features.setup_page`: the status page of the gateway in its home network offers
 * „Im Smart Home einbinden“ (gateway src/setup/controller.js) — only for a gateway that names
 * `setup-page-smarthome`, with the status page on and while gatewayWizard.smarthomeOffer says so.
 */
function setupPageSmarthomePayload(peerId, s) {
  if (!s.setupPage.status) return {};
  try {
    const caps = telemetryOf(gatewayPeer(peerId)).capabilities;
    if (!Array.isArray(caps) || !caps.includes('setup-page-smarthome')) return {};
    return require('./gatewayWizard').smarthomeOffer(peerId, s.radio) ? { smarthome: true } : {};
  } catch (e) {
    logger.warn({ err: e.message, peerId }, 'features.setup_page.smarthome not built — left out');
    return {};
  }
}

function setupPageVpnPayload(s, cert) {
  if (!s.setupPageVpn.enabled) return {};
  const host = cert && typeof cert.host === 'string' && cert.device_zone && cert.host.endsWith('.' + cert.device_zone) ? cert.host : null;
  const name = host ? host.slice(0, -(cert.device_zone.length + 1)) : null;
  return { vpn_https: true, ...(name && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name) ? { vpn_name: name } : {}) };
}

/**
 * The broker's name in the device area of a gateway with the hostname `hostname`:
 * `mqtt-<hostname>.<device area>` → { label, host } | { problem }
 *   no_zone     no device area (no own zone for the names)
 *   no_name     the gateway has no name in the device area (no hostname, or one kept free there)
 *   too_long    mqtt-<hostname> is longer than one DNS label
 *   name_taken  a device already has the name mqtt-<hostname> (its own record wins)
 */
function mqttVpnName(hostname, { deviceZone } = {}) {
  let dz = deviceZone;
  let reserved = new Set();
  try {
    const vpnCert = require('./vpnCert');
    reserved = vpnCert.DEVICE_AREA_RESERVED;
    if (dz === undefined) {
      const names = require('./vpnNames').current();
      dz = names.custom ? vpnCert.deviceZone(names.primary) : null;
    }
  } catch { dz = dz || null; }
  if (!dz) return { problem: 'no_zone' };
  const h = typeof hostname === 'string' ? hostname.trim().toLowerCase() : '';
  if (!h || reserved.has(h) || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(h)) return { problem: 'no_name' };
  const label = MQTT_HOST_PREFIX + h;
  if (label.length > 63) return { problem: 'too_long' };
  try {
    if (db().prepare('SELECT 1 FROM peers WHERE hostname = ? COLLATE NOCASE LIMIT 1').get(label)) return { problem: 'name_taken' };
  } catch { /* no db */ }
  return { label, host: `${label}.${dz}` };
}

/**
 * Hosts file lines (services/dns.js): every gateway with "Gerätezertifikat verwenden" switched on →
 * [{ ip, host }] with host = mqtt-<hostname>.<device area>, ip = its tunnel address.
 */
function mqttVpnRecords(deviceZone) {
  if (!deviceZone) return [];
  let rows = [];
  try {
    rows = db().prepare(`SELECT p.id, p.hostname, p.allowed_ips, f.settings FROM peers p JOIN gateway_features f ON f.peer_id = p.id
      WHERE p.peer_type = 'gateway' AND p.hostname IS NOT NULL AND p.hostname != ''`).all();
  } catch { return []; }
  const out = [];
  for (const r of rows) {
    let st = null;
    try { st = normalize(JSON.parse(r.settings)); } catch { st = null; }
    if (!st || !st.mqttVpnCert.enabled) continue;
    const ip = String(r.allowed_ips || '').split(',')[0].trim().split('/')[0];
    if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) continue;
    const n = mqttVpnName(r.hostname, { deviceZone });
    if (n.host) out.push({ ip, host: n.host });
  }
  return out;
}

function hostnameOf(peerId) {
  try { const r = db().prepare('SELECT hostname FROM peers WHERE id = ?').get(Number(peerId)); return r && r.hostname ? String(r.hostname) : null; } catch { return null; }
}

/** `features.mqtt_tls` of the config pull: only while switched on (the gateway builds <vpn_name>.<area of the wildcard>). */
function mqttVpnCertPayload(peerId, s) {
  if (!s.mqttVpnCert.enabled) return {};
  const n = mqttVpnName(hostnameOf(peerId));
  // fingerprint_port: also port 8884 with the self-made certificate (capability `mqtt-fingerprint-port`;
  // an older gateway ignores it) — absent while off, no hash changes
  return { mqtt_tls: { vpn_cert: true, ...(n.label ? { vpn_name: n.label } : {}), ...(s.mqttVpnCert.fingerprintPort ? { fingerprint_port: true } : {}) } };
}

function vpnCertShare(peerId) {
  try {
    const s = require('./vpnCert').shareSummary(peerId);
    return s ? { vpn_cert: s } : {};
  } catch (e) { logger.warn({ err: e.message }, 'features.vpn_cert not built'); return {}; }
}

/**
 * `features.internal_dns`: the zones the server's DNS answers alone, its
 * address in the VPN and the switch of the home network of this gateway
 * (homeDns settings `vpnNames`) — the same meaning as
 * `internalDns` of the client config (routes/api/client/peers.js). null when
 * the name service is off (GC_DNS_ENABLED=false) or the zones cannot be read:
 * the gateway then behaves as it did before it knew any zone.
 */
function internalDns(peerId) {
  try {
    const config = require('../../config/default');
    if (!config.dns.enabled) return null;
    const names = require('./vpnNames').current();
    return { server: config.wireguard.gatewayIp, domains: names.zones.slice(), primary: names.primary, resolve: require('./homeDns').get(peerId).vpnNames === true };
  } catch (e) {
    logger.error({ err: e.message }, 'features.internal_dns not built — sent without zones');
    return null;
  }
}

/** Tell every gateway to pull its config: the zones of the device names changed (services/vpnNames.js save). */
function notifyAllGateways() {
  let rows = [];
  try { rows = db().prepare("SELECT id FROM peers WHERE peer_type = 'gateway' AND enabled = 1").all(); } catch (e) {
    logger.debug({ err: e.message }, 'gateways not listed — the next poll brings the zones');
  }
  for (const r of rows) notifyGateway(r.id);
  return rows.length;
}

function validZone(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

let tzWarned = false;

/**
 * The server's IANA time zone, 'UTC' when unknown. The TZ variable of the
 * server container comes first (that is what the admin sets, e.g.
 * TZ=Europe/Berlin; a leading ':' as in TZ=:Europe/Berlin is allowed), then
 * the zone the runtime reports. A failure is logged once instead of being
 * swallowed, so a wrong "UTC" can be traced.
 */
function timezone() {
  const env = typeof process.env.TZ === 'string' ? process.env.TZ.trim().replace(/^:/, '') : '';
  if (validZone(env)) return env;
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (validZone(tz)) return tz;
  } catch (e) {
    if (!tzWarned) { tzWarned = true; logger.warn({ err: e.message }, 'server time zone could not be read; the gateways get UTC'); }
  }
  if (env && !tzWarned) { tzWarned = true; logger.warn({ tz: env }, 'TZ of the server is not a valid IANA time zone; the gateways get UTC'); }
  return 'UTC';
}

function part(peerId, name, fn) {
  try { return fn(); } catch (e) {
    logger.error({ err: e.message, peerId }, `features.${name} not built — sent as switched off`);
    return { enabled: false };
  }
}

// ─── What the gateway supports ─────────────────────────────────────────

function versionAtLeast(v, min) {
  try {
    const semver = require('./plugins/semver');
    return typeof v === 'string' && semver.valid(v.replace(/^v/, '')) ? semver.compare(v.replace(/^v/, ''), min) >= 0 : false;
  } catch { return false; }
}

/** { netwatch, inetq, presence, ups, version, minGateway } from the telemetry. */
function support(tel) {
  const t = tel && typeof tel === 'object' ? tel : {};
  const caps = Array.isArray(t.capabilities) ? t.capabilities.filter((x) => typeof x === 'string') : null;
  const byVersion = versionAtLeast(t.gateway_version, MIN_GATEWAY);
  const has = (k) => (caps ? caps.includes(k) : byVersion);
  // phase 3b: DNS filter and home cache from MIN_GATEWAY_3B on (or named in the capabilities)
  const by3b = versionAtLeast(t.gateway_version, MIN_GATEWAY_3B);
  const has3b = (k) => (caps && caps.includes(k)) || by3b;
  return {
    netwatch: has('netwatch'), inetq: has('inetq'), presence: has('presence'), ups: has('ups'), dns: has3b('dns'), cache: has3b('cache'),
    // phase 3c: only a gateway that names `print` (every gateway since 1.21.0 reports its capabilities)
    print: !!(caps && caps.includes('print')),
    radio: !!(caps && caps.includes('radio')),
    ai: !!(caps && caps.includes('ai')),
    cameras: !!(caps && caps.includes('cameras')),
    // „Videos umwandeln“ (gateway docs/transcode.md)
    transcode: !!(caps && caps.includes('transcode')),
    // PDF für Drucker ohne PDF umwandeln (gateway docs/print.md „Umwandeln“, Gateway ab MIN_GATEWAY_PRINT_CONVERT)
    printConvert: !!(caps && caps.includes('print-convert')),
    // setup and status page in the home network (gateway docs/setup-page.md): the switch only works there
    setupPage: !!(caps && caps.includes('setup-page')),
    // "Namen im VPN" in the home network: the DNS filter of the gateway knows the zones (gateway docs/dns-cache.md)
    vpnNames: !!(caps && caps.includes('dns-vpn-names')),
    // the status page over HTTPS from the VPN (gateway docs/setup-page.md „Aus dem VPN per HTTPS“)
    setupPageVpn: !!(caps && caps.includes('setup-page-vpn')),
    minGatewaySetupPageVpn: MIN_GATEWAY_SETUP_PAGE_VPN,
    // port 8883 of the MQTT broker with the device certificate (gateway docs/vpn-cert.md)
    mqttVpnCert: !!(caps && caps.includes('mqtt-vpn-cert')),
    minGatewayMqttVpnCert: MIN_GATEWAY_MQTT_VPN_CERT,
    // port 8884 with the self-made certificate next to the device certificate
    mqttFingerprintPort: !!(caps && caps.includes('mqtt-fingerprint-port')),
    // „WLAN-Wächter“ (Hausalarm): stage 1, the outage watcher; stage 2, the radio sensor on a Pi with a stick
    wlanguard: !!(caps && caps.includes('wlanguard')),
    wlanguardSensor: !!(caps && caps.includes('wlanguard-sensor')),
    minGatewayMqttFingerprintPort: MIN_GATEWAY_MQTT_FP_PORT,
    version: typeof t.gateway_version === 'string' ? t.gateway_version : null, minGateway: MIN_GATEWAY, minGateway3b: MIN_GATEWAY_3B, minGatewayPrint: MIN_GATEWAY_PRINT, minGatewayPrintConvert: MIN_GATEWAY_PRINT_CONVERT, minGatewayRadio: MIN_GATEWAY_RADIO, minGatewayAi: MIN_GATEWAY_AI, minGatewayCameras: MIN_GATEWAY_CAMERAS, minGatewayTranscode: MIN_GATEWAY_TRANSCODE,
  };
}

// ─── Hardware hints (contract §6) ──────────────────────────────────────

function zigbeeOf(tel) {
  const hw = tel && tel.hardware;
  const r = hw && Array.isArray(hw.radios) ? hw.radios.find((x) => x && x.kind === 'zigbee' && (x.detected || x.enabled)) : null;
  return r ? { type: typeof r.type === 'string' ? r.type : null, device: typeof r.device === 'string' ? r.device : null, enabled: r.enabled === true, detected: r.detected === true } : null;
}

/** 'pi3bplus' | 'pi3' | 'pi_zero' | 'pi4' | 'pi5' | 'other' from the board name. */
function boardOf(model) {
  const m = String(model || '');
  if (/Raspberry Pi 3 Model B Plus|Raspberry Pi 3 B\+/i.test(m)) return 'pi3bplus';
  if (/Raspberry Pi Zero/i.test(m)) return 'pi_zero';
  if (/Raspberry Pi 3|Raspberry Pi 2|Raspberry Pi Model B/i.test(m)) return 'pi3';
  if (/Raspberry Pi 4|Raspberry Pi 400|Compute Module 4/i.test(m)) return 'pi4';
  if (/Raspberry Pi 5|Compute Module 5/i.test(m)) return 'pi5';
  return 'other';
}

/** The speed a board can measure at most (null: no limit worth a hint). */
function speedLimit(board) {
  if (board === 'pi3bplus') return { key: 'pi3bplus', mbps: 300 };
  if (board === 'pi3') return { key: 'pi3', mbps: 95 };
  if (board === 'pi_zero') return { key: 'pi_zero', mbps: null };
  return null;
}

function edgeMemory(peerId) {
  try {
    const store = require('./edge/store');
    const s = store.settings(peerId);
    if (!s.edgeEnabled) return { edge: false, mqtt: false, plugins: 0, pluginsMb: 0 };
    const reg = require('./plugins/registry');
    let mb = 0;
    let n = 0;
    for (const a of store.assignmentsOfGateway(peerId)) {
      if (!a.enabled) continue;
      const p = reg.get(a.pluginId);
      const m = p && p.manifest && p.manifest.edge ? Number(p.manifest.edge.memoryMb) || 0 : 0;
      mb += m; n++;
    }
    return { edge: true, mqtt: !!s.mqttEnabled, plugins: n, pluginsMb: mb };
  } catch { return { edge: false, mqtt: false, plugins: 0, pluginsMb: 0 }; }
}

/**
 * RAM estimate for the switched-on parts against the memory of the board.
 * @returns {{ usedMb, totalMb|null, level: 'ok'|'tight'|'too_much'|null, parts: [{ key, mb }] }}
 */
function memoryEstimate(peerId, s, tel) {
  const parts = [{ key: 'gateway', mb: MEM_MB.gateway }];
  if (s.netwatch.enabled) parts.push({ key: 'netwatch', mb: MEM_MB.netwatch });
  if (s.inetq.enabled) parts.push({ key: 'inetq', mb: MEM_MB.inetq });
  const e = edgeMemory(peerId);
  if (e.edge) parts.push({ key: 'edge', mb: MEM_MB.edge + e.pluginsMb, plugins: e.plugins });
  if (e.edge && e.mqtt) parts.push({ key: 'mosquitto', mb: MEM_MB.mosquitto });
  // deCONZ: what the gateway reports (phase 3c, step 2), else the radio of the Pi image
  const rt = require('./homeRadio').telemetryRadio(tel);
  const z = zigbeeOf(tel);
  if (rt ? ['running', 'starting', 'key_needed', 'updating', 'error'].includes(rt.zigbee.state) : (z && (z.enabled || z.detected))) parts.push({ key: 'deconz', mb: MEM_MB.deconz });
  // zigbee2mqtt and the Thread border router: what is switched on (the gateway starts them when a stick is there)
  if (s.radio && s.radio.stack === 'zigbee2mqtt' && s.radio.zigbee !== false) parts.push({ key: 'zigbee2mqtt', mb: MEM_MB.zigbee2mqtt });
  if (s.radio && s.radio.thread) parts.push({ key: 'otbr', mb: MEM_MB.otbr });
  if (s.radio && s.radio.ble) parts.push({ key: 'ble', mb: MEM_MB.ble });
  // phase 3b: the DNS filter with the entries of the lists its profiles use, the home cache
  try {
    const dns = require('./homeDns').get(peerId);
    if (dns.enabled) {
      const cat = require('./homeDnsCatalog');
      const used = new Set(dns.profiles.flatMap((p) => p.lists));
      const entries = cat.LISTS.filter((l) => used.has(l.id)).reduce((a, l) => a + l.entries, 0);
      parts.push({ key: 'dns', mb: MEM_MB.dns + Math.round((entries * DNS_BYTES_PER_ENTRY) / 1048576), entries });
    }
    if (require('./homeCache').get(peerId).enabled) parts.push({ key: 'cache', mb: MEM_MB.cache });
  } catch (e) { logger.debug({ err: e.message }, 'phase 3b memory parts unavailable'); }
  // phase 3c: Drucken & Scannen (discovery, IPP/eSCL, a page or a job in memory at a time)
  // (+ tesseract while it reads a page, + LibreOffice of the service office while it converts — gateway docs/print.md)
  if (s.print && s.print.enabled) parts.push({ key: 'print', mb: MEM_MB.print + (s.print.ocr ? MEM_MB.printOcr : 0) + (s.print.office ? MEM_MB.printOffice : 0) });
  // phase 3c, step 4: Kameras (ffmpeg + the picture ring per camera)
  try {
    const cam = require('./homeCameras').memoryPart(peerId, s);
    if (cam) parts.push(cam);
  } catch (e) { logger.debug({ err: e.message }, 'cameras memory part unavailable'); }
  // phase 3c, step 3: the local AI — the model in memory (or the one it will load), drawn blue in the bar
  try {
    const ai = require('./ai/local').memoryPart(peerId, s, tel);
    if (ai) parts.push(ai);
  } catch (e) { logger.debug({ err: e.message }, 'local AI memory part unavailable'); }
  const usedMb = parts.reduce((a, p) => a + p.mb, 0);
  const total = Number((tel.hardware && tel.hardware.mem_total) || tel.mem_total);
  const totalMb = Number.isFinite(total) && total > 0 ? Math.round(total / (1024 * 1024)) : null;
  let level = null;
  if (totalMb) {
    const r = usedMb / totalMb;
    level = r > 0.75 ? 'too_much' : r > 0.5 ? 'tight' : 'ok';
  }
  return { usedMb, totalMb, level, parts };
}

// The functions a fleet card names as chips (public/js/gateway-pool-kit.js
// featureChips), the ones somebody switched on deliberately first — the three
// that are on from the start come last.
const CHIP_KEYS = ['print', 'cameras', 'transcode', 'radio', 'ai', 'cache', 'dns', 'edge', 'mqtt', 'ups', 'netwatch', 'inetq', 'presence'];

/**
 * Which functions are switched on for a gateway — the keys of CHIP_KEYS, in
 * that order (names: i18n gwp.fname.<key>). The same answers as the card
 * "Funktionen" of its overview (gateway-pool-kit.js featureStates), without
 * the whole overview() behind it: GET /api/v1/gateways asks for every gateway
 * of the fleet. A part that cannot be read counts as off.
 * @param {number} peerId
 * @param {object} [tel] its telemetry (the radio: "automatic" is on when the gateway found a stick)
 */
function enabledKeys(peerId, tel) {
  const s = get(peerId);
  const on = new Set();
  const part = (key, fn) => { try { if (fn()) on.add(key); } catch (e) { logger.debug({ err: e.message, peerId }, `feature ${key} unreadable`); } };
  part('print', () => s.print.enabled);
  part('cameras', () => s.cameras.enabled);
  part('transcode', () => s.transcode.enabled);
  part('radio', () => { const hr = require('./homeRadio'); return hr.enabledOf(s.radio, hr.telemetryRadio(tel || {})); });
  part('ai', () => s.ai.enabled);
  part('cache', () => require('./homeCache').get(peerId).enabled);
  part('dns', () => require('./homeDns').get(peerId).enabled);
  part('edge', () => require('./edge/store').settings(peerId).edgeEnabled);
  part('mqtt', () => { const es = require('./edge/store').settings(peerId); return es.edgeEnabled && es.mqttEnabled; });
  part('ups', () => s.ups.enabled);
  part('netwatch', () => s.netwatch.enabled);
  part('inetq', () => s.inetq.enabled);
  part('presence', () => s.netwatch.enabled && s.presence.enabled);
  return CHIP_KEYS.filter((k) => on.has(k));
}

function radioPart(peerId) {
  try { return require('./homeRadio').overview(peerId); } catch (e) { logger.debug({ err: e.message }, 'radio overview unavailable'); return null; }
}

function aiPart(peerId) {
  try { return require('./ai/local').overview(peerId); } catch (e) { logger.debug({ err: e.message }, 'local AI overview unavailable'); return null; }
}

function camerasPart(peerId) {
  try { return require('./homeCameras').overview(peerId); } catch (e) { logger.debug({ err: e.message }, 'cameras overview unavailable'); return null; }
}

function transcodePart(peerId) {
  try { return require('./homeTranscode').overview(peerId); } catch (e) { logger.debug({ err: e.message }, 'transcode overview unavailable'); return null; }
}

function printPart(peerId) {
  try { return require('./homePrint').overview(peerId); } catch (e) { logger.debug({ err: e.message }, 'print overview unavailable'); return null; }
}

// Reasons the gateway names for a failed question to the server's DNS (gateway src/dnsfilter-core/upstream.js,
// routerQuery): no answer in time / the question did not get through the tunnel. Anything else is shown as it came.
const VPN_NAMES_TIMEOUT = ['timeout'];
const VPN_NAMES_NET = ['udp', 'tcp', 'closed'];

/**
 * What the gateway reports about "VPN-Namen im Heimnetz auflösen" (telemetry `dns.vpnNames`, gateway
 * src/dns/dns.js + src/dns/vpnNames.js) → null (nothing to say) or the reason names are not resolved:
 *   { kind: 'no_route' }                   the server's address is not behind the tunnel of this gateway
 *   { kind: 'no_answer', reason, code }    the server's DNS does not answer: reason 'timeout' | 'net' | 'other'
 *                                          ('other' carries the code of the gateway) or null (none named)
 * Only for a gateway that forwards (forward = true) at least one zone; a single lost question is no fault:
 * the gateway calls the way down after two in a row, or the last two questions failed with no answer since.
 * Everything here is input of the gateway and is checked; the code is shortened and holds no control characters.
 */
function vpnNamesProblem(tel) {
  const dnsTel = tel && typeof tel === 'object' && tel.dns && typeof tel.dns === 'object' && !Array.isArray(tel.dns) ? tel.dns : null;
  const v = dnsTel && dnsTel.vpnNames && typeof dnsTel.vpnNames === 'object' && !Array.isArray(dnsTel.vpnNames) ? dnsTel.vpnNames : null;
  if (!v || v.forward !== true || !Array.isArray(v.zones) || !v.zones.length) return null;
  if (v.routed === false) return { kind: 'no_route' };
  const le = v.lastError && typeof v.lastError === 'object' && !Array.isArray(v.lastError) ? v.lastError : null;
  const errAt = le && Number.isFinite(le.at) ? le.at : null;
  const okAt = Number.isFinite(v.lastOkAt) ? v.lastOkAt : null;
  const failing = errAt != null && Number.isFinite(v.failures) && v.failures >= 2 && (okAt == null || okAt < errAt);
  if (v.down !== true && !failing) return null;
  // eslint-disable-next-line no-control-regex
  const code = le && typeof le.code === 'string' ? le.code.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim().slice(0, 60) : '';
  if (!code) return { kind: 'no_answer', reason: null, code: null };
  if (VPN_NAMES_TIMEOUT.includes(code)) return { kind: 'no_answer', reason: 'timeout', code: null };
  if (VPN_NAMES_NET.includes(code)) return { kind: 'no_answer', reason: 'net', code: null };
  return { kind: 'no_answer', reason: 'other', code };
}

/**
 * The row "VPN-Namen im Heimnetz auflösen" (one switch for the home network of the gateway):
 *   { available, enabled, zones, primary, gateways: [{ id, name, self, supported, version, problem }] }
 * available: the server has a name service. gateways: this gateway first, then the others of its home network —
 * what each of them says stays visible per gateway. problem (vpnNamesProblem) only while the switch is on and
 * that gateway is reachable: an offline gateway has its own display, and its last report says nothing about now.
 */
function vpnNamesPart(g) {
  const d = internalDns(g.id);
  if (!d) return { available: false, enabled: false, zones: [], primary: null, gateways: [] };
  let ids = [g.id];
  try { ids = [g.id, ...require('./homeNetwork').homeOf(g.id).filter((x) => x !== g.id)]; } catch (e) {
    logger.debug({ err: e.message }, 'vpn names: home network of the gateway unavailable');
  }
  const gateways = [];
  for (const id of ids) {
    const x = id === g.id ? g : gatewayPeer(id);
    if (!x) continue; // a disabled gateway of the home network
    const tel = telemetryOf(x);
    const sup = support(tel);
    let problem = null;
    if (d.resolve && sup.vpnNames) {
      try {
        const live = require('./gatewayLiveState').forPeer(x.id);
        if (live && live.reachable) problem = vpnNamesProblem(tel);
      } catch (e) { logger.debug({ err: e.message }, 'vpn names: live state unavailable'); }
    }
    gateways.push({ id: x.id, name: x.name, self: x.id === g.id, supported: sup.vpnNames, version: sup.version, problem });
  }
  return { available: true, enabled: d.resolve, zones: d.domains, primary: d.primary, gateways };
}

/** Everything the card "Funktionen dieses Gateways" shows. */
function overview(peerId) {
  const g = needGateway(peerId);
  const tel = telemetryOf(g);
  const s = get(g.id);
  const hw = tel.hardware && typeof tel.hardware === 'object' ? tel.hardware : {};
  const board = boardOf(hw.model);
  let lan = null;
  try {
    const d = require('./gateways').getDiscoverySettings(g.id);
    const licensed = require('./license').hasFeature('gateway_lan_discovery');
    lan = { available: tel.lan_discovery === true, licensed, enabled: !!(d && d.enabled) };
  } catch { lan = null; }
  let edge = null;
  try {
    const es = require('./edge/store').settings(g.id);
    // native: a gateway without Docker (Proxmox LXC) has no edge container — a hint in the row, never a ban
    const meta = db().prepare('SELECT platform FROM gateway_meta WHERE peer_id = ?').get(g.id);
    const native = require('../../public/js/gateway-edge-kit').nativeGateway({ platform: meta ? meta.platform : null, telemetry: tel });
    edge = { enabled: es.edgeEnabled, mqtt: es.mqttEnabled, native };
  } catch { edge = null; }
  const z = zigbeeOf(tel);
  let dns = null;
  let cache = null;
  try {
    const hd = require('./homeDns');
    const d = hd.get(g.id);
    const t = hd.telemetryDns(tel);
    dns = { enabled: d.enabled, profiles: d.profiles.length, state: t ? t.state : null, outage: hd.outageOf(g.id) };
    const c = require('./homeCache').get(g.id);
    cache = { enabled: c.enabled, maxBytes: c.maxBytes, path: c.path };
  } catch (e) { logger.debug({ err: e.message }, 'phase 3b overview parts unavailable'); }
  const tz = timezone();
  // the other gateways of the same Heimnetz (pool or same LAN + router): the
  // DNS filter and the home cache hold for them as well (tab "Funktionen")
  let home = [];
  try {
    const ids = require('./homeNetwork').homeOf(g.id).filter((x) => x !== g.id);
    if (ids.length) {
      home = db().prepare(`SELECT id, name FROM peers WHERE id IN (${ids.map(() => '?').join(',')}) AND enabled = 1 ORDER BY name COLLATE NOCASE`).all(...ids);
    }
  } catch (e) { logger.debug({ err: e.message }, 'home network of the gateway unavailable'); }
  return {
    id: g.id,
    name: g.name,
    features: logged(s),
    support: support(tel),
    hardware: {
      model: typeof hw.model === 'string' ? hw.model : null,
      board,
      cores: Number.isInteger(hw.cpu_cores) ? hw.cpu_cores : (Number.isInteger(tel.cpu_cores) ? tel.cpu_cores : null),
      memTotal: Number(hw.mem_total || tel.mem_total) || null,
      storageFree: hw.storage && Number(hw.storage.free) ? Number(hw.storage.free) : null,
    },
    speedLimit: speedLimit(board),
    memory: memoryEstimate(g.id, s, tel),
    lanDiscovery: lan,
    edge,
    zigbee: z,
    dns,
    cache,
    print: printPart(g.id),
    radio: radioPart(g.id),
    ai: aiPart(g.id),
    cameras: camerasPart(g.id),
    transcode: transcodePart(g.id),
    timezone: { tz, utc: tz === 'UTC' || tz === 'Etc/UTC' },
    vpnNames: vpnNamesPart(g),
    setupPageVpn: setupPageVpnPart(g, tel, s),
    // „WLAN-Wächter“ (Hausalarm): the row of "Heimnetz im Blick" — on, where it runs, the radio sensor
    wlan: (() => { try { return require('./wlanGuard').featurePart(g.id, tel); } catch (e) { logger.debug({ err: e.message }, 'wlan guard part unavailable'); return null; } })(),
    home,
  };
}

/**
 * The row "Statusseite im VPN (HTTPS)": switch, the name it answers under, whether the device wildcard is
 * passed on to this gateway, and what the gateway reports (telemetry.setup_page.vpn_https.state:
 * off | no_name | no_cert | port_in_use | listening | error; null before the gateway reported).
 * `canOpen`: the button "Im VPN öffnen" — switched on, wildcard passed on, gateway with the capability.
 */
function setupPageVpnPart(g, tel, s) {
  let cert = null;
  try { cert = require('./vpnCert').shareSummary(g.id); } catch { cert = null; }
  const sp = tel.setup_page && typeof tel.setup_page === 'object' ? tel.setup_page : {};
  const v = sp.vpn_https && typeof sp.vpn_https === 'object' ? sp.vpn_https : null;
  const STATES = ['off', 'no_name', 'no_cert', 'starting', 'port_in_use', 'listening', 'error'];
  const state = v && STATES.includes(v.state) ? v.state : null;
  const supported = support(tel).setupPageVpn;
  const host = cert && typeof cert.host === 'string' ? cert.host : null;
  return {
    enabled: s.setupPageVpn.enabled,
    supported,
    shared: !!cert,
    host,
    port: v && Number.isInteger(v.port) && v.port > 0 && v.port < 65536 ? v.port : null,
    state,
    canOpen: s.setupPageVpn.enabled && supported && !!cert && !!host,
    minGateway: MIN_GATEWAY_SETUP_PAGE_VPN,
  };
}

/**
 * "Gerätezertifikat verwenden" in the TLS card of the MQTT broker (Edge › MQTT): switch, the name it answers
 * under and what the gateway reports (heartbeat telemetry.mqtt_tls.vpn_cert: { enabled, state, host, tunnel }).
 *   supported  the gateway reports the capability `mqtt-vpn-cert` (the UI shows the switch only then,
 *              or while it is on)
 *   shared     the device wildcard is passed on to this gateway (else the self-made certificate stays)
 *   host       mqtt-<hostname>.<device area> | null (problem says why)
 *   state      off | broker_off | no_name | no_cert | active | null (gateway not reported yet)
 *   tunnel     listening | no_address | port_in_use | null
 *   fingerprintPort  "Zweiter Port für Geräte mit Fingerabdruck (8884)" (telemetry.mqtt_tls.fingerprint_port):
 *              { enabled, supported (capability mqtt-fingerprint-port), port, state, tunnel, minGateway }
 *              state  off | broker_off | fallback | no_cert | active | null; the fingerprint and PEM come
 *              with the edge status (mqtt.status.tlsFp)
 */
function mqttVpnCertPart(peerId) {
  const g = needGateway(peerId);
  const s = get(g.id);
  const tel = telemetryOf(g);
  let cert = null;
  try { cert = require('./vpnCert').shareSummary(g.id); } catch { cert = null; }
  const v = tel.mqtt_tls && typeof tel.mqtt_tls === 'object' && tel.mqtt_tls.vpn_cert && typeof tel.mqtt_tls.vpn_cert === 'object' ? tel.mqtt_tls.vpn_cert : null;
  const STATES = ['off', 'broker_off', 'no_name', 'no_cert', 'active'];
  const TUNNEL = ['listening', 'no_address', 'port_in_use'];
  const n = mqttVpnName(hostnameOf(g.id));
  const f = tel.mqtt_tls && typeof tel.mqtt_tls === 'object' && tel.mqtt_tls.fingerprint_port && typeof tel.mqtt_tls.fingerprint_port === 'object'
    ? tel.mqtt_tls.fingerprint_port : null;
  const FP_STATES = ['off', 'broker_off', 'fallback', 'no_cert', 'active'];
  const sup = support(tel);
  return {
    enabled: s.mqttVpnCert.enabled,
    supported: sup.mqttVpnCert,
    shared: !!cert,
    wildcard: cert && typeof cert.wildcard === 'string' ? cert.wildcard : null,
    notAfter: cert && typeof cert.not_after === 'string' ? cert.not_after : null,
    host: n.host || null,
    problem: n.problem || null,
    state: v && STATES.includes(v.state) ? v.state : null,
    tunnel: v && TUNNEL.includes(v.tunnel) ? v.tunnel : null,
    minGateway: MIN_GATEWAY_MQTT_VPN_CERT,
    fingerprintPort: {
      enabled: s.mqttVpnCert.fingerprintPort,
      supported: sup.mqttFingerprintPort,
      port: MQTT_FP_PORT,
      state: f && FP_STATES.includes(f.state) ? f.state : null,
      tunnel: f && TUNNEL.includes(f.tunnel) ? f.tunnel : null,
      minGateway: MIN_GATEWAY_MQTT_FP_PORT,
    },
  };
}

module.exports = {
  mqttVpnName, mqttVpnRecords, mqttVpnCertPart, MIN_GATEWAY_MQTT_VPN_CERT, MIN_GATEWAY_MQTT_FP_PORT, MQTT_FP_PORT,
  DEFAULTS, MIN_GATEWAY, MIN_GATEWAY_3B, MIN_GATEWAY_PRINT, MIN_GATEWAY_PRINT_CONVERT, MIN_GATEWAY_RADIO, MIN_GATEWAY_AI, MIN_GATEWAY_CAMERAS, MIN_GATEWAY_TRANSCODE, MIN_GATEWAY_SETUP_PAGE_VPN, SPEEDTEST_PLANS, MEM_MB, FeatureError, timezone,
  normalize, get, set, putBack, applyPatch, configPayload, support, overview, enabledKeys, CHIP_KEYS, memoryEstimate, boardOf, speedLimit, zigbeeOf,
  needGateway, telemetryOf, gatewayPeer, notifyGateway, notifyAllGateways, internalDns, vpnNamesProblem, publicIpv4, writeDhcp, writeHouse, writeSsh, logged,
};
