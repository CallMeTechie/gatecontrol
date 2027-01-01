'use strict';

// Gateway assistant "Gateway hinzufügen" (docs/feature-gateway-wizard.md):
//
//   setupStatus(id)        the live status of step 4 from data the server
//                          already has — created (gateway_meta.created_at) →
//                          first contact (first_seen_at / WireGuard handshake)
//                          → hardware (telemetry.hardware, gateway ≥ 1.17.0)
//                          → Zigbee radio (hardware.radios) → deCONZ (the
//                          route_reachability the gateway reports for its
//                          127.0.0.1:8090 route, when there is one; port 80
//                          with „Für Amazon Alexa freigeben“, homeRadio.deconzPort)
//   connectSmarthome(id)   "Im Smart Home einbinden": an internal HTTP route to
//                          the gateway itself (127.0.0.1:8090, deCONZ/Phoscon)
//                          assigned to the Smart Home plugin's access target
//                          "gateway" — both idempotent; a route created here
//                          goes again when the assignment fails. Empty places
//                          and deleted routes in the plugin's list are left as
//                          they are (other plugin gateways keep their index).
//   linkSmarthome(id, …)   then (since 1.351.0) the plugin's hook
//                          connectFromGateway: it fetches the deCONZ API key
//                          (the route unlocked deCONZ for 60 s before) and
//                          creates — or updates — its gateway with the name of
//                          this GateControl gateway. A plugin without the hook
//                          (older version): the administrator connects in the
//                          plugin ("Phoscon verbinden"), as before.
//
// Nothing here returns tokens or the gateway.env.

const { getDb } = require('../db/connection');
const logger = require('../utils/logger');
const kit = require('../../public/js/gateway-kit');

const SMARTHOME_PLUGIN = 'gatecontrol-smarthome';
const SMARTHOME_TARGET = 'gateway';
const HARDWARE_MIN_VERSION = '1.17.0';
const TUNNEL_FRESH_S = 180;

class WizardError extends Error {
  constructor(code, status = 400, extra = {}) { super(code); this.code = code; this.status = status; Object.assign(this, extra); }
}

function gatewayRow(peerId) {
  return getDb().prepare(`
    SELECT p.id, p.name, p.hostname, p.allowed_ips, p.latest_handshake, p.enabled, p.peer_type,
           gm.platform, gm.created_at, gm.first_seen_at, gm.last_seen_at, gm.last_health, gm.lan_ip, gm.location_id
    FROM peers p JOIN gateway_meta gm ON gm.peer_id = p.id
    WHERE p.id = ? AND p.peer_type = 'gateway'
  `).get(peerId) || null;
}

function parseHealth(raw) {
  if (!raw) return {};
  try { const h = JSON.parse(raw); return h && typeof h === 'object' ? h : {}; } catch { return {}; }
}

const str = (v, max = 120) => (typeof v === 'string' && v ? v.slice(0, max) : null);
const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);

/** The port of deCONZ/Phoscon on this gateway: 8090, with „Für Amazon Alexa freigeben“ 80 (what the gateway reports). */
function deconzPort(peerId) {
  try { return require('./homeRadio').deconzPort(peerId); } catch { return kit.DECONZ_PORT; }
}

/**
 * The deCONZ/Phoscon route of a gateway: HTTP via this gateway to itself on :8090 — with Alexa on :80 (a route still
 * on :8090 counts as well until the heartbeat has moved it).
 */
function findDeconzRoute(peerId, lanIp, port = deconzPort(peerId)) {
  const ports = port === kit.DECONZ_PORT ? [port] : [port, kit.DECONZ_PORT];
  const hosts = ['127.0.0.1', 'localhost'];
  if (lanIp) hosts.push(String(lanIp));
  if (lanIp && String(lanIp).includes(':')) hosts.push(`[${lanIp}]`);
  const ph = hosts.map(() => '?').join(',');
  return getDb().prepare(`
    SELECT id, domain, https_enabled, enabled, external_enabled FROM routes
    WHERE target_kind = 'gateway' AND target_peer_id = ? AND (route_type = 'http' OR route_type IS NULL)
      AND target_lan_port IN (${ports.map(() => '?').join(',')}) AND target_lan_host IN (${ph})
    ORDER BY target_lan_port = ? DESC, enabled DESC, id LIMIT 1
  `).get(peerId, ...ports, ...hosts, port) || null;
}

function smarthomePlugin() {
  let plugin = null;
  try { plugin = require('./plugins/registry').get(SMARTHOME_PLUGIN); } catch { plugin = null; }
  if (!plugin) return { plugin: null, decl: null };
  const targets = require('./plugins/targets');
  const decl = targets.declared(plugin).find((t) => t.id === SMARTHOME_TARGET) || null;
  return { plugin, decl };
}

function smarthomeAssignment(pluginId, routeId) {
  if (!routeId) return -1;
  const list = require('./plugins/targets').assignments(pluginId)[SMARTHOME_TARGET] || [];
  return list.findIndex((a) => a && a.kind === 'route' && a.routeId === routeId);
}

/**
 * „Im Smart Home einbinden“ auf der Statusseite des Gateways im Heimnetz anbieten (features.setup_page.smarthome)?
 * Nur mit installiertem, eingeschaltetem Smart-Home-Plugin, das das Zugriffsziel erklärt, Zigbee mit deCONZ (nicht
 * aus) und solange die deCONZ-Route dieses Gateways dort noch nicht zugewiesen ist. Der Knopf dort führt nur hierher
 * (#gw/<id>/radio/smarthome); eingebunden wird nach der Anmeldung mit Bestätigung (public/js/gateway-radio.js).
 */
function smarthomeOffer(peerId, radio) {
  if (!radio || radio.stack === 'zigbee2mqtt' || radio.zigbee === false) return false;
  const { plugin, decl } = smarthomePlugin();
  if (!plugin || !decl || plugin.enabled === false) return false;
  const row = gatewayRow(peerId);
  if (!row || row.enabled !== 1) return false;
  const route = findDeconzRoute(row.id, row.lan_ip);
  return !route || smarthomeAssignment(plugin.id, route.id) < 0;
}

function radioLabel(r) {
  const t = r.type || '';
  if (t === 'raspbee2-conbee2') return r.device && /ttyAMA|serial0|ttyS/.test(r.device) ? 'RaspBee II' : 'ConBee II';
  if (t === 'conbee3') return 'ConBee III';
  if (t === 'raspbee-conbee-1') return r.device && /ttyAMA|serial0|ttyS/.test(r.device) ? 'RaspBee' : 'ConBee';
  if (t === 'conbee-usb') return 'ConBee (USB)';
  return null;
}

/**
 * Step 4 of the assistant (and the "waiting for first start" card).
 * @returns {object|null} null when the id is no gateway
 */
function setupStatus(peerId) {
  const row = gatewayRow(peerId);
  if (!row) return null;
  const health = parseHealth(row.last_health);
  const tel = health.telemetry && typeof health.telemetry === 'object' ? health.telemetry : {};
  const hsS = Number(row.latest_handshake) || 0;
  const firstSeen = row.first_seen_at || row.last_seen_at || null;
  const version = str(tel.gateway_version, 32);

  let hardware = null;
  const hw = tel.hardware && typeof tel.hardware === 'object' ? tel.hardware : null;
  if (hw) {
    hardware = {
      model: str(hw.model),
      arch: str(hw.arch, 32),
      cpu_cores: num(hw.cpu_cores),
      mem_total: num(hw.mem_total),
      storage_free: hw.storage && typeof hw.storage === 'object' ? num(hw.storage.free) : null,
      platform: str(hw.platform, 32),
      image_version: str(hw.image_version, 32),
    };
  }
  const radios = (hw && Array.isArray(hw.radios) ? hw.radios : []).slice(0, 8)
    .filter((r) => r && typeof r === 'object')
    .map((r) => ({ kind: str(r.kind, 32), type: str(r.type, 32), device: str(r.device, 128), detected: r.detected === true, enabled: r.enabled === true }))
    .map((r) => ({ ...r, label: radioLabel(r) }));
  const zigbee = radios.find((r) => r.kind === 'zigbee' && (r.detected || r.enabled)) || null;

  const route = findDeconzRoute(row.id, row.lan_ip);
  let deconz = null;
  if (route) {
    const rr = Array.isArray(health.route_reachability) ? health.route_reachability.find((x) => x && x.route_id === route.id) : null;
    deconz = {
      route_id: route.id,
      domain: route.domain || null,
      enabled: route.enabled === 1,
      url: route.enabled === 1 && route.domain ? `${route.https_enabled ? 'https' : 'http'}://${route.domain}/` : null,
      reachable: rr ? rr.reachable === true : null,
    };
  }

  const { plugin, decl } = smarthomePlugin();
  const idx = plugin && decl && route ? smarthomeAssignment(plugin.id, route.id) : -1;

  // the live state (services/gatewayLiveState.js): online with the first
  // heartbeat, not only after the sliding window has seen four of them
  let status = 'unknown';
  let liveStateName = 'unknown';
  try {
    const gws = require('./gateways');
    const liveState = require('./gatewayLiveState');
    const live = liveState.forPeer(row.id) || liveState.derive({}, {});
    liveStateName = live.state;
    status = liveState.legacyStatus(live, gws.getHealthStatus(row.id), gws._isHeartbeatHealthy(health));
  } catch { /* unknown */ }

  return {
    peer_id: row.id,
    name: row.name,
    platform: row.platform || null,
    // Gateway-Standort (services/gatewayLocations.js): shown in step 1 when the set-up is continued
    location_id: row.location_id || null,
    enabled: row.enabled === 1,
    created_at: row.created_at || null,
    first_seen_at: firstSeen,
    last_seen_at: row.last_seen_at || null,
    connected: !!(firstSeen || hsS),
    // the current pairing code (setup page of the gateway): step 3 goes on by itself once it is redeemed
    pairing: (() => { try { return require('./gateways').pairingState(row.id); } catch { return null; } })(),
    tunnel_up: hsS > 0 && (Date.now() / 1000 - hsS) < TUNNEL_FRESH_S,
    status,
    state: liveStateName,
    gateway_version: version,
    hostname: str(health.hostname, 253),
    lan_ip: str(row.lan_ip, 64),
    hardware,
    // null = not known yet (no heartbeat); false = gateway too old to report it
    hardware_supported: version ? kit.versionAtLeast(version, HARDWARE_MIN_VERSION) : null,
    radios,
    zigbee,
    deconz,
    // the port of Phoscon in the home network (80 with „Für Amazon Alexa freigeben“)
    deconz_port: deconzPort(row.id),
    smarthome: {
      installed: !!plugin,
      target_declared: !!decl,
      assigned: idx >= 0,
      index: idx >= 0 ? idx : null,
      plugin_url: plugin ? `/plugins/${SMARTHOME_PLUGIN}` : null,
    },
  };
}

function suggestDeconzDomain(row) {
  const config = require('../../config/default');
  const zone = String((config.dns && config.dns.domain) || 'gc.internal').toLowerCase();
  const base = kit.suggestHostname(row.name).replace(/^gc-/, '');
  return `phoscon-${base}`.slice(0, 63).replace(/-+$/, '') + '.' + zone;
}

/**
 * "Im Smart Home einbinden" — idempotent: an existing route of this gateway to
 * 127.0.0.1:8090 (80 with Alexa) is reused, an existing assignment kept.
 * @param {number} peerId
 * @param {{domain?: string, ip?: string}} opts
 */
async function connectSmarthome(peerId, opts = {}) {
  const row = gatewayRow(peerId);
  if (!row || row.enabled !== 1) throw new WizardError('not_found', 404);
  const { plugin, decl } = smarthomePlugin();
  if (!plugin) throw new WizardError('plugin_missing', 409);
  if (!decl) throw new WizardError('plugin_no_target', 409);

  if (plugin.enabled === false) throw new WizardError('plugin_disabled', 409);

  const license = require('./license');
  const db = getDb();
  const targets = require('./plugins/targets');
  const max = decl.multiple ? 32 : 1;
  let route = findDeconzRoute(row.id, row.lan_ip);
  // a free place is checked before a route is created (a full list left a route behind before 1.351.0)
  const assignedAt = (rid) => (targets.assignments(plugin.id)[SMARTHOME_TARGET] || []).findIndex((a) => a && a.kind === 'route' && a.routeId === rid);
  if ((!route || assignedAt(route.id) < 0) && (targets.assignments(plugin.id)[SMARTHOME_TARGET] || []).length >= max) {
    throw new WizardError('plugin_targets_full', 409, route ? { route_id: route.id } : {});
  }
  let created = false;
  if (!route) {
    const httpCount = db.prepare("SELECT COUNT(*) AS n FROM routes WHERE route_type = 'http' OR route_type IS NULL").get().n;
    if (!license.isWithinLimit('http_routes', httpCount)) throw new WizardError('limit_http_routes', 403, { feature: 'http_routes' });
    const gwLimit = license.getFeatureLimit('gateway_http_targets');
    if (gwLimit !== -1) {
      const n = db.prepare("SELECT COUNT(*) AS n FROM routes WHERE target_peer_id = ? AND target_kind = 'gateway' AND route_type = 'http'").get(row.id).n;
      if (n >= gwLimit) throw new WizardError('limit_gateway_http_targets', 403, { feature: 'gateway_http_targets' });
    }
    const domain = String(opts.domain || suggestDeconzDomain(row)).trim().toLowerCase();
    const { validateDomain } = require('../utils/validate');
    if (validateDomain(domain)) throw new WizardError('domain_invalid', 400);
    const pol = require('./routeDomainPolicy').checkDomainPolicy(domain, { routeType: 'http' });
    if (pol.error) throw new WizardError('domain_' + pol.error, 400);
    if (db.prepare('SELECT 1 FROM routes WHERE domain = ? AND (route_type = \'http\' OR route_type IS NULL)').get(domain)) {
      throw new WizardError('domain_taken', 409);
    }
    const r = await require('./routes').create({
      domain,
      route_type: 'http',
      target_kind: 'gateway',
      target_peer_id: row.id,
      target_lan_host: '127.0.0.1',
      target_lan_port: deconzPort(row.id),
      target_port: deconzPort(row.id),
      external_enabled: false,
      description: `Phoscon/deCONZ – ${row.name}`.slice(0, 200),
    });
    route = findDeconzRoute(row.id, row.lan_ip) || { id: r.id, domain: r.domain };
    created = true;
  }

  const list = (targets.assignments(plugin.id)[SMARTHOME_TARGET] || []).slice();
  let index = list.findIndex((a) => a && a.kind === 'route' && a.routeId === route.id);
  let assignedNow = false;
  if (index < 0) {
    // appended: an empty place (a deleted route) is never reused — a plugin gateway may still point at it
    list.push({ kind: 'route', routeId: route.id });
    let out;
    try {
      out = targets.assign(plugin, SMARTHOME_TARGET, list);
    } catch (err) {
      // the route and the assignment belong together: a route created for it goes again
      if (created) {
        try { await require('./routes').remove(route.id); } catch (e) { logger.warn({ err: e.message, routeId: route.id }, 'removing the route of a failed Smart Home link failed'); }
      }
      if (err instanceof targets.TargetError) { logger.info({ code: err.code, peerId }, 'Smart Home access target not set'); throw new WizardError('target_failed', 409); }
      throw err;
    }
    index = out.length - 1;
    assignedNow = true;
    try {
      require('./plugins/registry').addLog(plugin.id, 'info', `access target "${SMARTHOME_TARGET}" set by an administrator (gateway assistant): ${out.map((a) => targets.display(a)).join(', ')}`);
    } catch (err) { logger.debug({ err: err.message }, 'plugin log write failed'); }
    require('./activity').log('plugin_target_changed', `Plugin "${plugin.name}": access target "${SMARTHOME_TARGET}" assigned`, {
      source: 'admin', ipAddress: opts.ip || null, severity: 'info',
      details: { plugin: plugin.id, target: SMARTHOME_TARGET, assigned: out, gateway: row.id, via: 'gateway_wizard' },
    });
  }
  return {
    route: { id: route.id, domain: route.domain || null, created },
    target: { id: SMARTHOME_TARGET, index, assigned_now: assignedNow },
    plugin_url: `/plugins/${SMARTHOME_PLUGIN}`,
  };
}

// what the plugin's hook answers (code) → the error of "Im Smart Home einbinden" (gwiz.err.<code>)
const LINK_ERRORS = {
  DECONZ_LINK_BUTTON_NOT_PRESSED: 'smarthome_key',
  DECONZ_NO_KEY: 'smarthome_key',
  DECONZ_UNREACHABLE: 'smarthome_unreachable',
  DECONZ_BAD_RESPONSE: 'smarthome_unreachable',
  SMARTHOME_NO_TARGET: 'smarthome_unreachable',
  SMARTHOME_TARGET_DENIED: 'smarthome_unreachable',
};
const LINK_TIMEOUT_MS = 60000;

/**
 * Second half of "Im Smart Home einbinden" (since 1.351.0): the Smart Home plugin connects its gateway
 * for the access target `index` itself (hook connectFromGateway — API key from deCONZ, its gateway
 * created or updated with `name`, a first sync).
 * @returns {Promise<{state:'connected', gateway:{id,name,created}, counts:object}|{state:'manual'}>}
 *          manual: the plugin has no hook (an older version) — "Phoscon verbinden" in the plugin
 * @throws {WizardError} plugin_not_running, smarthome_key, smarthome_unreachable, smarthome_failed
 */
async function linkSmarthome(peerId, { index, unlocked } = {}) {
  const row = gatewayRow(peerId);
  if (!row) throw new WizardError('not_found', 404);
  const { plugin } = smarthomePlugin();
  if (!plugin) throw new WizardError('plugin_missing', 409);
  const runtime = require('./plugins/runtime');
  let out;
  try {
    out = await runtime.call(plugin.id, 'connectFromGateway', { target: SMARTHOME_TARGET, index, name: row.name, unlocked: !!unlocked }, LINK_TIMEOUT_MS);
  } catch (err) {
    if (err && err.code === 'ERR_NOT_RUNNING') throw new WizardError('plugin_not_running', 409);
    logger.warn({ err: err && err.message, peerId }, 'Smart Home plugin could not connect the gateway');
    throw new WizardError('smarthome_failed', 502);
  }
  if (!out || out.supported === false) return { state: 'manual' };
  if (out.ok !== true) {
    const code = out && typeof out.code === 'string' ? out.code : '';
    const mapped = LINK_ERRORS[code] || (/^DECONZ_HTTP_/.test(code) ? 'smarthome_unreachable' : 'smarthome_failed');
    logger.info({ peerId, code: code.slice(0, 60) }, 'Smart Home plugin did not connect the gateway');
    throw new WizardError(mapped, 502);
  }
  const g = out.gateway && typeof out.gateway === 'object' ? out.gateway : {};
  const counts = {};
  for (const [k, v] of Object.entries(out.counts && typeof out.counts === 'object' ? out.counts : {})) {
    if (/^[a-z_]{1,20}$/.test(k) && Number.isInteger(v) && v >= 0) counts[k] = v;
  }
  try {
    require('./activity').log('smarthome_gateway_linked', `Gateway "${row.name}" connected in the Smart Home plugin`, {
      source: 'admin', severity: 'info', details: { gateway: row.id, plugin: plugin.id, index, created: g.created === true },
    });
  } catch { /* best effort */ }
  return {
    state: 'connected',
    gateway: { id: Number.isInteger(g.id) ? g.id : null, name: typeof g.name === 'string' ? g.name.slice(0, 100) : row.name, created: g.created === true },
    counts,
  };
}

/** Whether the gateway ever reported (for the client: a re-download then breaks a running gateway). */
function everConnected(peerId) {
  const row = gatewayRow(peerId);
  return !!(row && (row.first_seen_at || row.last_seen_at || Number(row.latest_handshake) > 0));
}

module.exports = {
  SMARTHOME_PLUGIN, SMARTHOME_TARGET, HARDWARE_MIN_VERSION, WizardError,
  setupStatus, connectSmarthome, linkSmarthome, findDeconzRoute, suggestDeconzDomain, everConnected, gatewayRow, smarthomeOffer, smarthomePlugin,
};
