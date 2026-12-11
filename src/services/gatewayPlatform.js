'use strict';

// „Was dieses Gateway kann“ — the self-test of the gateways for the later home-network steps (step 2 of the
// design „Notleitung, DHCP und Haus-Failover“). Contract: docs/feature-platform-check.md; gateway side
// gatecontrol-gateway src/platform/ (docs/platform-check.md).
//
// Every gateway checks on its own platform which building blocks of the later steps work there and reports
// them in its heartbeat (telemetry.platformCheck, telemetry.platformCheckRun, capability `platform-check`).
// This step only SHOWS the result — no settings for DHCP, the floating address or routing yet.
//
//   checks      failoverUplink (step 1), routing, vip, dhcp → { status: 'ok'|'no'|'untestable'|'unknown', reason, hints }
//   dhcpServers the careful hint "who hands out addresses today" → { status, reason, hints, servers: [{ router, vendor }] }
//               (never an address)
//   run         "Erneut prüfen": gateway_features.settings.platformCheck.runAt → features.platform_check.run
//   overview    all gateways, grouped by home network (the basis of the later role assignment)

const { getDb } = require('../db/connection');

const CAPABILITY = 'platform-check';
// the gateway release with src/platform (the capability decides; the version is only the hint "update needed")
const MIN_GATEWAY = '1.55.0';
// address: fixed address in the home network (step 3 — the condition of the DHCP role)
// dhcpHa: the gateway can be a partner of the DHCP failover (step 4: hook, port, partner, clock)
const CHECKS = ['failoverUplink', 'routing', 'vip', 'dhcp', 'address', 'dhcpHa'];
// the gateway release with the failover (capability `dhcp-ha`)
const MIN_GATEWAY_HA = '1.57.0';
const STATUSES = ['ok', 'no', 'untestable', 'unknown'];
// reasons the server passes on (anything else becomes 'other'); hints likewise
const REASONS = new Set([
  // step 1 (failoverUplink)
  'no_ip_tool', 'no_permission', 'no_policy_routing', 'no_lan', 'no_tunnel',
  // routing
  'no_iptables', 'no_nat', 'no_masquerade', 'nat_not_loaded', 'forward_off',
  // vip
  'no_keepalived', 'no_net_raw', 'no_address',
  // dhcp
  'port_busy', 'no_bind_permission', 'no_broadcast', 'port_error',
  // dhcpServers
  'client_port_busy', 'send_failed',
  // address (step 3): the gateway gets its own address by DHCP / a DHCP client holds port 68
  'dhcp', 'dhcp_client',
  // dhcpHa (step 4)
  'no_hook', 'no_kea', 'service_update', 'hook_broken', 'clock_skew', 'partner_unreachable', 'partner_tls',
  // (the card says 'ha_port_busy' for dhcpHa's port_busy: the sync port 8647/TCP)
  'ha_port_busy',
  // every probe
  'skipped', 'timeout', 'aborted', 'error', 'not_tested',
]);
const HINTS = new Set([
  'forward_policy_drop', 'forward_off_settable', 'forward_unknown', 'nat_not_loaded',
  'unicast_only', 'filter_lxc', 'filter_vm', 'kea_later', 'no_answer', 'several', 'not_router',
  // step 3: Kea of the DHCP role holds port 67; the flags of the address were not readable
  'own_kea', 'flags_unknown',
  // step 4 (dhcpHa)
  'port_untested', 'clock_unknown', 'ha_pending', 'ha_starting', 'service_missing',
]);
const MIN_RUN_GAP_MS = 10 * 1000;

class PlatformError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

function db() { return getDb(); }
function json(s, d = null) { try { return s ? JSON.parse(s) : d; } catch { return d; } }
function num(v) { return Number.isFinite(v) && v >= 0 ? v : null; }
function caps(tel) { return tel && Array.isArray(tel.capabilities) ? tel.capabilities.filter((x) => typeof x === 'string') : []; }

function versionAtLeast(v, min) {
  const a = String(v || '').split('.').map((x) => parseInt(x, 10) || 0);
  const b = min.split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((a[i] || 0) !== b[i]) return (a[i] || 0) > b[i]; }
  return true;
}

function telemetryOf(peerId) {
  try {
    const r = db().prepare('SELECT last_health FROM gateway_meta WHERE peer_id = ?').get(Number(peerId));
    const h = json(r && r.last_health, {}) || {};
    return h.telemetry && typeof h.telemetry === 'object' ? h.telemetry : {};
  } catch { return {}; }
}

function reasonOf(r) {
  if (r === null || r === undefined) return null;
  return typeof r === 'string' && REASONS.has(r) ? r : 'other';
}
function hintsOf(h) {
  return Array.isArray(h) ? [...new Set(h.filter((x) => typeof x === 'string' && HINTS.has(x)))].slice(0, 8) : [];
}

/** One entry of telemetry.platformCheck → { status, reason, hints, … } (only known values). */
function entryOf(name, raw) {
  if (!raw || typeof raw !== 'object') return { status: 'unknown', reason: null, hints: [] };
  const reason = reasonOf(raw.reason);
  let status;
  if (raw.ok === true) status = 'ok';
  else if (raw.ok === false) status = 'no';
  else status = reason === 'not_tested' ? 'unknown' : 'untestable';
  // step 1 reports ok:false with 'not_tested' before its first run
  if (raw.ok === false && reason === 'not_tested') status = 'unknown';
  const out = { status, reason: status === 'ok' ? null : reason, hints: hintsOf(raw.hints) };
  if (name === 'failoverUplink') out.counter = raw.counter === 'iptables' || raw.counter === 'wireguard' ? raw.counter : null;
  if (name === 'routing') {
    out.backend = raw.backend === 'legacy' || raw.backend === 'nft' ? raw.backend : null;
    out.forward = ['on', 'off_settable', 'off_host'].includes(raw.forward) ? raw.forward : null;
  }
  if (name === 'vip') out.multicast = typeof raw.multicast === 'boolean' ? raw.multicast : null;
  if (name === 'dhcp') {
    out.kea = raw.kea === true;
    out.port67 = ['free', 'busy', 'own'].includes(raw.port67) ? raw.port67 : null;
  }
  if (name === 'dhcpHa') {
    out.hook = raw.hook === true;
    out.port = ['free', 'busy', 'own'].includes(raw.port) ? raw.port : null;
    out.partner = ['none', 'ok', 'unreachable', 'tls', 'unknown'].includes(raw.partner) ? raw.partner : 'none';
    out.clock = ['ok', 'skew', 'unknown'].includes(raw.clock) ? raw.clock : 'unknown';
    out.clockSkewS = Number.isFinite(raw.clockSkewS) ? Math.round(raw.clockSkewS * 10) / 10 : null;
    out.clockSource = ['partner', 'internet', 'cert_error'].includes(raw.clockSource) ? raw.clockSource : null;
  }
  if (name === 'address') {
    out.mode = ['static', 'dhcp', 'dhcp_client', 'unknown'].includes(raw.mode) ? raw.mode : 'unknown';
    out.evidence = (Array.isArray(raw.evidence) ? raw.evidence : []).filter((x) => typeof x === 'string' && /^[a-z_]{1,24}$/.test(x)).slice(0, 6);
  }
  return out;
}

/** The maker's name from the OUI list of the gateway — plain text, short. */
function cleanVendor(v) {
  if (typeof v !== 'string') return null;
  const t = [...v].filter((c) => c.charCodeAt(0) >= 32 && c !== '<' && c !== '>').join('').trim().slice(0, 60);
  return t || null;
}

/** telemetry.platformCheck.dhcpServers → the hint "who hands out addresses today" (never an address). */
function serversOf(raw) {
  const e = entryOf('dhcpServers', raw);
  const list = raw && Array.isArray(raw.servers) ? raw.servers : [];
  const servers = list.slice(0, 4).filter((s) => s && typeof s === 'object').map((s) => ({
    router: s.router === true,
    vendor: cleanVendor(s.vendor),
  }));
  const count = raw && Number.isInteger(raw.count) && raw.count >= servers.length ? Math.min(raw.count, 32) : servers.length;
  return { ...e, servers, count };
}

function runOf(tel, settings) {
  const r = tel && tel.platformCheckRun && typeof tel.platformCheckRun === 'object' ? tel.platformCheckRun : {};
  const requestedAt = settings && Number.isSafeInteger(settings.runAt) && settings.runAt > 0 ? settings.runAt : 0;
  const handled = Number.isSafeInteger(r.handled) ? r.handled : 0;
  return {
    at: num(r.at),
    durationMs: num(r.durationMs),
    trigger: r.trigger === 'start' || r.trigger === 'manual' ? r.trigger : null,
    running: r.running === true,
    requestedAt: requestedAt || null,
    // asked for, but the gateway has not picked it up yet (or is still on it)
    pending: !!requestedAt && (handled !== requestedAt || r.running === true),
    skipped: Array.isArray(r.skipped) ? r.skipped.filter((x) => typeof x === 'string' && /^[A-Za-z]{1,16}$/.test(x)).slice(0, 4) : [],
  };
}

/** 'rpi' | 'synology' | 'proxmox' | 'linux' | null — for the platform-specific remedies. */
function platformKind(peerId, tel) {
  const hw = tel && tel.hardware && typeof tel.hardware === 'object' ? tel.hardware : {};
  if (hw.platform === 'rpi-image') return 'rpi';
  let p = null;
  try {
    const row = db().prepare('SELECT platform FROM gateway_meta WHERE peer_id = ?').get(Number(peerId));
    p = row && row.platform;
  } catch { p = null; }
  if (['rpi', 'synology', 'proxmox', 'linux'].includes(p)) return p;
  if (tel && tel.runtime === 'native') return 'proxmox';
  return null;
}

function settingsOf(peerId) {
  try { return require('./gatewayFeatures').get(peerId).platformCheck; } catch { return normalizeSettings(null); }
}

function normalizeSettings(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return { runAt: Number.isSafeInteger(r.runAt) && r.runAt > 0 ? r.runAt : 0 };
}

/** One field of PUT …/features { platformCheck: { run: true } } → the stored value. */
function patchField(field, val) {
  if (field === 'run') {
    if (val !== true) throw new PlatformError('invalid', 'platformCheck.run: true');
    return true;
  }
  throw new PlatformError('invalid', `platformCheck.${field}: unknown`);
}

/** After a patch: "Erneut prüfen" needs a gateway that knows it; at most once every 10 s. */
function finalize(before, after, patch, tel, now = Date.now()) {
  const out = { runAt: before.runAt || 0 };
  if (patch && patch.run === true) {
    if (!caps(tel).includes(CAPABILITY)) throw new PlatformError('not_capable', 'this gateway cannot run the self-test on request — update it');
    if (out.runAt && now - out.runAt < MIN_RUN_GAP_MS) throw new PlatformError('too_soon', 'the self-test was asked for a moment ago');
    out.runAt = now;
  }
  return normalizeSettings(out);
}

/** features.platform_check of the config pull — only after "Erneut prüfen" (no other gateway's hash changes). */
function configPayload(s) {
  const p = s && s.platformCheck ? s.platformCheck : null;
  return p && p.runAt ? { run: p.runAt } : null;
}

function checksOf(tel) {
  const pc = tel && tel.platformCheck && typeof tel.platformCheck === 'object' ? tel.platformCheck : {};
  const checks = {};
  for (const n of CHECKS) checks[n] = entryOf(n, pc[n]);
  return { checks, dhcpServers: serversOf(pc.dhcpServers) };
}

function homeIds(peerId) {
  try {
    const ids = require('./homeNetwork').homeMap().get(Number(peerId));
    return ids && ids.length ? ids.slice().sort((a, b) => a - b) : [Number(peerId)];
  } catch { return [Number(peerId)]; }
}

/** Everything the card "Was dieses Gateway kann" shows. */
function view(peerId) {
  const id = Number(peerId);
  const tel = telemetryOf(id);
  const capable = caps(tel).includes(CAPABILITY);
  const version = typeof tel.gateway_version === 'string' ? tel.gateway_version : null;
  const { checks, dhcpServers } = checksOf(tel);
  return {
    capability: CAPABILITY,
    capable,
    // the failover block needs the gateway release that knows it (capability `dhcp-ha`)
    haCapable: caps(tel).includes('dhcp-ha'),
    minGatewayHa: MIN_GATEWAY_HA,
    supported: capable || versionAtLeast(version, MIN_GATEWAY),
    minGateway: MIN_GATEWAY,
    gateway: { version, platform: platformKind(id, tel), runtime: tel.runtime === 'native' || tel.runtime === 'container' ? tel.runtime : null },
    checks,
    dhcpServers,
    run: runOf(tel, settingsOf(id)),
    home: { size: homeIds(id).length },
  };
}

function gatewayRows() {
  try {
    return db().prepare(`SELECT p.id, p.name, p.enabled, gm.alive, gm.last_health FROM peers p
      LEFT JOIN gateway_meta gm ON gm.peer_id = p.id WHERE p.peer_type = 'gateway' ORDER BY p.id`).all();
  } catch { return []; }
}

/** All gateways, grouped by home network — the basis of the later role assignment. Never an address. */
function overview() {
  const rows = new Map(gatewayRows().map((r) => [r.id, r]));
  let homes;
  try { homes = require('./homeNetwork').gatewayHomes(); } catch { homes = [...rows.keys()].map((id) => [id]); }
  const out = [];
  for (const ids of homes) {
    const gws = ids.filter((id) => rows.has(id)).map((id) => {
      const r = rows.get(id);
      const h = json(r.last_health, {}) || {};
      const tel = h.telemetry && typeof h.telemetry === 'object' ? h.telemetry : {};
      const capable = caps(tel).includes(CAPABILITY);
      const version = typeof tel.gateway_version === 'string' ? tel.gateway_version : null;
      const { checks, dhcpServers } = checksOf(tel);
      const slim = {};
      for (const n of CHECKS) slim[n] = { status: checks[n].status, reason: checks[n].reason };
      return {
        id, name: r.name, enabled: r.enabled === 1, online: r.alive === 1 && !!r.last_health,
        capable, supported: capable || versionAtLeast(version, MIN_GATEWAY), version,
        platform: platformKind(id, tel), checks: slim,
        dhcpServers: { status: dhcpServers.status, count: dhcpServers.count, foreign: dhcpServers.servers.some((s) => !s.router) },
        checkedAt: runOf(tel, null).at,
      };
    });
    if (gws.length) out.push({ home: gws[0].id, gateways: gws });
  }
  return { homes: out, checks: CHECKS, minGateway: MIN_GATEWAY };
}

module.exports = {
  view, overview, entryOf, serversOf, runOf, checksOf, platformKind, normalizeSettings, patchField, finalize, configPayload,
  PlatformError, CAPABILITY, MIN_GATEWAY, MIN_GATEWAY_HA, CHECKS, STATUSES, REASONS, HINTS, MIN_RUN_GAP_MS,
};
