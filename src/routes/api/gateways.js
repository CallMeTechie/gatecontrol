'use strict';

const crypto = require('node:crypto');
const { Router } = require('express');
const { getDb } = require('../../db/connection');
const logger = require('../../utils/logger');
const gatewaySetup = require('../../services/gatewaySetup');
const liveState = require('../../services/gatewayLiveState');
const { isToken } = require('../../utils/principal');

const router = Router();

/**
 * GET /api/v1/gateways — consolidated list of every enabled gateway peer
 * with its last-health snapshot (telemetry), state-machine status, api
 * port, and the routes that target it. One call renders the whole
 * "Home Gateways" section on the /peers page so the client doesn't have
 * to fan out N+1 /gateway-info fetches.
 *
 * Shape per gateway:
 *   {
 *     peer_id, name, hostname, ip, api_port,
 *     status,                       // "online" | "offline" | "unknown" (from the live state, see below)
 *     state,                        // live state (services/gatewayLiveState.js):
 *                                   //   "online" | "updating" | "restarting" | "offline" | "unknown"
 *     reachable,                    // heartbeat within gateway_down_threshold_s (not the routing flag)
 *     alive,                        // routing flag of gatewayHealth (false during the failback cooldown)
 *     offline_since,                // epoch ms, last sign of life when not reachable
 *     failback_at,                  // epoch ms, reachable again but routes wait for the failback cooldown
 *     failback_takes_routes,        // it serves routes again after that (else: reserve again)
 *     expected_back_by,             // epoch ms, end of the expected restart (updating / restarting)
 *     health_status,                // the sliding window of gateways.js (diagnostics; the old `status`)
 *     last_seen_at,                 // epoch ms
 *     health: { … full last_health body, includes telemetry },
 *     routes: [{ id, domain, route_type, target_lan_host, target_lan_port,
 *                l4_listen_port, l4_protocol, wol_enabled, wol_mac }],
 *     l4_listeners: { issues: [{ route_id, listen_port, reason, code, domain, protocol, reserve_of }],
 *                     direct: [{ route_id, listen_port, reachable, domain, protocol, reserve_of }] },
 *                                   // listeners of TCP/UDP routes it could not open and why; routes its
 *                                   // own target service answers directly (gateways.l4ListenerNotes)
 *     reserve_routes: [{ id, domain, …, peer_id, peer_name }],   // pinned to a pool partner: it only
 *                                   // checks their targets (gateways.reserveRoutesFor)
 *     location: { id, name, city, country } | null,   // Gateway-Standort (services/gatewayLocations.js)
 *     wlan_guard: { state: 'alarm'|'sensor'|'watch' } | null,  // badge "WLAN-Wache" (services/wlanGuard.js badge)
 *     uplink: { state: 'backup'|'ready'|'down'|'unknown'|'unsupported', home, lostAt?, since? } | null,
 *                                   // badge "Notleitung bereit" / "über LTE" (services/uplinkFailover.js badge)
 *     features_on: ['print', 'cameras', …],  // switched-on functions for the chips of the fleet card
 *                                   // (services/gatewayFeatures.js enabledKeys, names: gwp.fname.<key>)
 *     vpn_cert: { state, fingerprint, not_after, current_fingerprint, stale_since, min_version } | null,
 *                                   // "Zertifikat für die Namen" fetched? only while passing on is on and
 *                                   // the gateway is in "Darf abholen" (vpnCert.gatewayCertStates)
 *   }
 *
 * `?peek=1` is a side-effect-free read (the dashboard polls it): the
 * terminal update states (done/failed) are reported but NOT cleared — that
 * stays with the gateways page, which shows them once and then lets go.
 */
router.get('/', (req, res) => {
  try {
    const peek = req.query.peek === '1' || req.query.peek === 'true';
    const db = getDb();
    const rows = db.prepare(`
      SELECT p.id, p.name, p.hostname, p.hostname_source, p.allowed_ips, p.latest_handshake,
             (p.preshared_key_encrypted IS NOT NULL AND p.preshared_key_encrypted != '') AS has_psk,
             COALESCE(p.keys_rotated_at, p.created_at) AS keys_created_at, p.keys_rotated_at,
             gm.api_port, gm.last_seen_at, gm.last_health,
             gm.update_request_id, gm.update_requested_at, gm.update_target_version, gm.update_failure,
             gm.platform, gm.created_at, gm.first_seen_at,
             gm.kind, gm.managed_by, gm.external_ref, gm.transport, gm.endpoint_host, gm.endpoint_port, gm.local_address
      FROM peers p
      JOIN gateway_meta gm ON gm.peer_id = p.id
      WHERE p.peer_type = 'gateway' AND p.enabled = 1
      ORDER BY p.name COLLATE NOCASE
    `).all();

    const gatewaysSvc = require('../../services/gateways');
    const routeStmt = db.prepare(`
      SELECT id, domain, route_type, target_lan_host, target_lan_port,
             l4_listen_port, l4_protocol, wol_enabled, wol_mac
      FROM routes
      WHERE target_peer_id = ? AND target_kind = 'gateway' AND enabled = 1
      ORDER BY domain
    `);

    // Routes "nur bei Bedarf" (routes.on_demand): their target is off on purpose.
    // The gateway still probes them; the page lists them but leaves them out of
    // "x von n erreichbar" (gateway-pool-kit.js checkedReach), like the dashboard.
    const onDemandIds = new Set(db.prepare(
      "SELECT id FROM routes WHERE target_kind = 'gateway' AND enabled = 1 AND on_demand = 1"
    ).all().map((r) => r.id));

    const liveStates = liveState.all();
    const gateways = rows.map((row) => {
      let health = {};
      if (row.last_health) {
        try { health = JSON.parse(row.last_health); } catch (_) { /* ignore */ }
      }
      const healthStatus = gatewaysSvc.getHealthStatus(row.id);
      const live = liveStates.get(row.id) || liveState.derive({}, {});
      const status = liveState.legacyStatus(live, healthStatus, gatewaysSvc._isHeartbeatHealthy(health));

      // When the gateway is offline, the last cached `route_reachability`
      // is stale by definition — anything behind a down gateway can't be
      // reachable. Force-mark it so UI dots don't lie. Also expose the
      // `stale` flag so clients can distinguish "freshly observed offline"
      // from "we have no idea anymore".
      if (status === 'offline' && Array.isArray(health.route_reachability) && health.route_reachability.length > 0) {
        health = {
          ...health,
          stale: true,
          route_reachability: health.route_reachability.map((r) => ({ ...r, reachable: false })),
        };
      }

      const _ust = gatewaysSvc._deriveUpdateState(row, health.telemetry || {});

      return {
        peer_id: row.id,
        name: row.name,
        hostname: row.hostname,
        hostname_source: row.hostname_source || null,
        ip: row.allowed_ips ? row.allowed_ips.split('/')[0] : null,
        api_port: row.api_port,
        // CON10ER container gateway (docs/feature-con10er-integration.md): kind, owner, transport.
        // The page shows its own badge and hides the home network tabs and the update button.
        kind: row.kind === 'container' ? 'container' : 'home',
        managed_by: row.managed_by || null,
        external_ref: row.external_ref || null,
        transport: row.transport || 'tunnel',
        endpoint: row.transport === 'direct' && row.endpoint_host ? { host: row.endpoint_host, port: row.endpoint_port } : null,
        local_address: row.local_address || null,
        status,
        state: live.state,
        reachable: live.reachable,
        alive: live.alive,
        offline_since: live.offline_since,
        failback_at: live.failback_at,
        failback_takes_routes: live.failback_takes_routes,
        expected_back_by: live.expected_back_by,
        restart_reason: live.restart_reason,
        health_status: healthStatus,
        last_seen_at: row.last_seen_at,
        latest_handshake: row.latest_handshake || null,
        // WireGuard keys ("Schlüssel erneuern"): PresharedKey present, when created / last renewed
        has_preshared_key: !!row.has_psk,
        keys_created_at: row.keys_created_at || null,
        keys_rotated_at: row.keys_rotated_at || null,
        health,
        routes: routeStmt.all(row.id),
        on_demand_route_ids: onDemandIds.size && Array.isArray(health.route_reachability)
          ? health.route_reachability.filter((r) => r && onDemandIds.has(r.route_id)).map((r) => r.route_id)
          : [],
        reserve_routes: gatewaysSvc.reserveRoutesFor(row.id),
        l4_listeners: gatewaysSvc.l4ListenerNotes(row.id, health),
        update_state: _ust.state,
        // does another one take over while this one updates itself?
        update_reserve: require('../../services/gatewayUpdateOrder').hasReserve(row.id),
        update_target_version: row.update_target_version || null,
        update_requested_at: row.update_requested_at || null,
        // why the last update failed (reason, versions; the log on its own) — until it is retried or dismissed
        update_failure: require('../../services/gatewayUpdateReport').summary(row.update_failure, _ust.state),
        // Gateway assistant: platform + "wartet auf ersten Start" until the
        // first heartbeat / WireGuard handshake.
        platform: row.platform || null,
        created_at: row.created_at || null,
        first_seen_at: row.first_seen_at || row.last_seen_at || null,
        never_connected: !(row.first_seen_at || row.last_seen_at || Number(row.latest_handshake) > 0),
      };
    });

    const latestVersion = require('../../services/gatewayRelease').getLatestVersion();
    const { compareVersions } = require('../../utils/version');
    // Gateway-Standorte: { id, name, city, country } | null
    const locations = require('../../services/gatewayLocations').byGateway();
    const gatewayFeatures = require('../../services/gatewayFeatures');
    // "Zertifikat für die Namen": fetched by the gateways in "Darf abholen"? (null = not shown)
    let vpnCerts = new Map();
    try { vpnCerts = require('../../services/vpnCert').gatewayCertStates(); } catch (err) {
      logger.debug({ err: err.message }, 'vpn cert state of the gateways unavailable');
    }
    for (const g of gateways) {
      g.location = locations.get(g.peer_id) || null;
      g.vpn_cert = vpnCerts.get(g.peer_id) || null;
      g.discovery = require('../../services/gateways').getDiscoverySettings(g.peer_id) || { enabled: 0, active_scan: 0 };
      // badge "WLAN-Wache" (Hausalarm): null without the capability wlanguard
      try { g.wlan_guard = require('../../services/wlanGuard').badge(g.peer_id, g.health && g.health.telemetry); } catch (err) {
        logger.debug({ err: err.message, peerId: g.peer_id }, 'wlan guard badge unavailable');
        g.wlan_guard = null;
      }
      // badge "Notleitung bereit" / "über LTE" (services/uplinkFailover.js): null while switched off; never an address
      try { g.uplink = require('../../services/uplinkFailover').badge(g.peer_id, g.health && g.health.telemetry); } catch (err) {
        logger.debug({ err: err.message, peerId: g.peer_id }, 'uplink badge unavailable');
        g.uplink = null;
      }
      // badge "Zigbee-Update": a newer firmware for the deCONZ radio module (capability radio-firmware), else null
      try { g.zigbee_update = require('../../services/homeRadio').firmwareBadge(g.health && g.health.telemetry); } catch (err) {
        logger.debug({ err: err.message, peerId: g.peer_id }, 'zigbee firmware badge unavailable');
        g.zigbee_update = null;
      }
      try { g.features_on = gatewayFeatures.enabledKeys(g.peer_id, g.health && g.health.telemetry); } catch (err) {
        logger.debug({ err: err.message, peerId: g.peer_id }, 'switched-on functions unavailable');
        g.features_on = [];
      }
      const cur = g.health && g.health.telemetry ? g.health.telemetry.gateway_version : null;
      g.update_available = !!(latestVersion && cur && compareVersions(latestVersion, cur) > 0);
      // Terminal lifecycle states are surfaced once, then cleared so the
      // tracking columns don't pin a stale done/failed forever.
      if (!peek && (g.update_state === 'done' || g.update_state === 'failed')) {
        gatewaysSvc._clearUpdateTracking(g.peer_id);
      }
    }
    // when the newest gateway version was last checked, and whether the newest attempt failed
    const check = require('../../services/gatewayRelease').getStatus();
    res.json({
      ok: true, gateways, latest_version: latestVersion,
      latest_checked_at: check.checked_at ? new Date(check.checked_at).toISOString() : null,
      latest_check_failed: check.failed,
    });
  } catch (err) {
    logger.error({ error: err.message }, 'Failed to list gateways');
    res.status(500).json({ ok: false, error: req.t ? req.t('common.error') : 'Error' });
  }
});

// ─── Versionen und Handbuch of the Gateways page (public/js/gateway-docs.js) ──

/**
 * GET /api/v1/gateways/releases[?refresh=1][&offset=N&limit=N[&through=X.Y.Z]] — what
 * changed in each gateway release (services/gatewayReleaseNotes.js: the GitHub
 * releases of the gateway repository, cached, offline-safe — the list stays with GitHub
 * for now, ACTIV.8 names only the newest notes). The page marks the
 * version a gateway runs. A page of the list (newest first): `limit` versions from
 * `offset` on (a single one left over is taken along, gateway-docs-kit.js pageEnd),
 * the first page reaching down to the version `through` (the installed one) —
 * paging reads only the cache, never GitHub. Without `limit`: the whole list.
 * → { available, stale, fetched_at, latest_version, releases_url, total, offset, has_more,
 *     oldest_version, through{ version, newer, listed }|null, versions[{ version, published_at, notes, url, lines[{ kind: 'p'|'li', level, text }] }] }
 */
router.get('/releases', async (req, res) => {
  try {
    const notes = require('../../services/gatewayReleaseNotes');
    const latest = require('../../services/gatewayRelease').getLatestVersion() || null;
    // the notes as plain lines, the way the plugin area shows release notes (public/js/plugins-ui.js)
    const { noteLines } = require('../../../public/js/plugins-ui');
    const kit = require('../../../public/js/gateway-docs-kit');
    const r = await notes.list({ refresh: req.query.refresh === '1' });
    const all = r.versions;
    const int = (v, max) => (typeof v === 'string' && /^\d{1,4}$/.test(v) ? Math.min(Number(v), max) : null);
    const offset = int(req.query.offset, all.length) || 0;
    const limit = int(req.query.limit, 100);
    const through = offset === 0 ? kit.cleanVersion(req.query.through) : null;
    let end = all.length;
    if (limit) {
      const at = through ? all.findIndex((v) => v.version === through) : -1;
      end = kit.pageEnd(all.length, offset, Math.max(limit, at + 1 - offset));
    }
    const page = all.slice(offset, end);
    const sum = through ? kit.summary(all, through) : null;
    res.set('Cache-Control', 'no-store');
    res.json({
      ok: true,
      available: r.available,
      stale: r.stale,
      fetched_at: r.fetched_at,
      latest_version: latest || (all[0] ? all[0].version : null),
      releases_url: notes.RELEASES_URL,
      total: all.length,
      offset,
      has_more: end < all.length,
      oldest_version: all.length ? all[all.length - 1].version : null,
      // the head of the list counts over all versions, not only this page
      through: sum ? { version: through, newer: sum.newer, listed: sum.listed } : null,
      versions: page.map((v) => ({ ...v, lines: noteLines(v.notes) })),
    });
  } catch (err) {
    logger.error({ error: err.message }, 'Failed to list gateway releases');
    res.status(500).json({ ok: false, error: req.t ? req.t('common.error') : 'Error' });
  }
});

/**
 * GET /api/v1/gateways/handbook?lang=de|en — the gateway chapters of the user
 * guide as one document (services/gatewayHandbook.js, the safe renderer of the
 * plugin handbooks) → { lang, version, html, toc[], anchors{}, chapters[], source_url }
 */
router.get('/handbook', (req, res) => {
  const want = req.query.lang === 'en' || req.query.lang === 'de' ? req.query.lang : (req.language || 'de');
  try {
    const out = require('../../services/gatewayHandbook').get(want);
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, version: require('../../../package.json').version, ...out });
  } catch (err) {
    if (err && err.code === 'handbook_missing') {
      return res.status(404).json({ ok: false, code: err.code, error: req.t ? req.t('gwd.hb.missing') : 'No handbook' });
    }
    logger.error({ error: err.message }, 'Failed to render the gateway handbook');
    res.status(500).json({ ok: false, error: req.t ? req.t('common.error') : 'Error' });
  }
});

// On-demand fresh-health re-check (session-authed; /api/v1 CSRF middleware guards
// this POST for session callers; token-auth exempt). Update action = 2b, not here.
// The same click ("Neu prüfen") asks for a newer gateway release: started before the
// probe so both run side by side, at most once a minute for the whole server
// (gatewayRelease.checkNow), never waited for. `update_check.pending`: GitHub has not
// answered yet when the probe ends — the page reads the list again a little later.
router.post('/:id/probe', async (req, res) => {
  const peerId = parseInt(req.params.id, 10);
  const rel = require('../../services/gatewayRelease');
  try { rel.checkNow(); } catch (err) { logger.debug({ err: err.message }, 'gateway release check not started'); }
  let result;
  try { result = await require('../../services/gateways').refreshHealth(peerId); }
  catch (err) {
    logger.warn({ err: err.message, peerId }, 'gateway re-check failed');
    return res.status(500).json({ ok: false, error: req.t ? req.t('common.error') : 'Error' });
  }
  if (result === null) return res.status(404).json({ ok: false, error: 'not a gateway' });
  let pending = false;
  try { pending = !!rel.isChecking(); } catch { pending = false; }
  res.json({ ok: true, reachable: result.reachable, update_check: { pending } });
});

// Trigger a gateway self-update (#2b). Session-authed; CSRF-guarded by the
// /api/v1 middleware. Pushes a request_id-tagged self-update notification to
// the gateway's local API; only marks the request as pending in gateway_meta
// once the gateway accepts it (so a cooldown/unreachable push leaves the
// tracking columns NULL and the action remains retryable).
router.post('/:id/update', async (req, res) => {
  const id = Number(req.params.id);
  const db = getDb();
  const row = db.prepare(`SELECT p.id, p.peer_type, p.enabled, gm.last_health
    FROM peers p JOIN gateway_meta gm ON gm.peer_id = p.id WHERE p.id = ?`).get(id);
  if (!row || row.peer_type !== 'gateway' || !row.enabled) {
    return res.status(404).json({ ok: false, error: 'not_found' });
  }
  // a container gateway is updated by CON10ER (image pinned by digest)
  const kindRow = db.prepare('SELECT kind FROM gateway_meta WHERE peer_id = ?').get(id);
  if (kindRow && kindRow.kind === 'container') return res.status(409).json({ ok: false, error: 'managed', code: 'managed' });
  const license = require('../../services/license');
  if (!license.hasFeature('gateway_fleet')) {
    return res.status(403).json({ ok: false, error: 'gateway_fleet not licensed' });
  }
  let health = {}; try { health = row.last_health ? JSON.parse(row.last_health) : {}; } catch { /* ignore */ }
  const tel = health.telemetry || {};
  if (!tel.state_dir_writable) {
    return res.status(409).json({ ok: false, error: 'not_migrated' });
  }
  // never together with one that takes over for it (services/gatewayUpdateOrder.js)
  const order = require('../../services/gatewayUpdateOrder');
  if (order.updating(id)) return res.status(409).json({ ok: false, error: req.t('gateways.update_already'), code: 'updating' });
  const other = order.busyPartner(id);
  if (other) return res.status(409).json({ ok: false, error: req.t('gateways.update_partner', { name: other.name }), code: 'partner_updating' });
  const gateways = require('../../services/gateways');
  const requestId = crypto.randomUUID();
  const target = gateways._normalizeTargetVersion(require('../../services/gatewayRelease').getLatestVersion());
  const undo = gateways.beginUpdate(id, requestId, target);
  let r;
  try { r = await gateways.notifySelfUpdate(id, { request_id: requestId, target_version: target }); } catch (err) { undo(); throw err; }
  // it did not begin: refused by the gateway, or nothing reached it
  if (r && r.skipped === 'cooldown') { undo(); return res.json({ ok: true, queued: false, reason: 'cooldown' }); }
  const unsure = !!(r && r.ok === false && r.unsure);
  if (!r || (r.ok === false && !unsure)) { undo(); return res.json({ ok: true, queued: false, reason: 'unreachable' }); }
  try { liveState.publishChanges([id]); } catch (err) { logger.debug({ err: err.message, peerId: id }, 'live state publish failed'); }
  require('../../services/activity').log('gateway_update_requested',
    `Gateway ${id} update requested (target ${target || 'latest'})`,
    { source: 'admin', severity: 'info', details: { peer_id: id, target, request_id: requestId, ...(unsure ? { answered: false } : {}) } });
  // no answer in time: it may be at it, so it stays written down
  res.json(unsure ? { ok: true, queued: false, reason: 'no_answer' } : { ok: true, queued: true });
});

// The log of a failed update, and "Verwerfen" (services/gatewayUpdateReport.js). The log is redacted.
router.get('/:id/update-failure', (req, res) => {
  const log = require('../../services/gatewayUpdateReport').logOf(Number(req.params.id));
  if (log === null) return res.status(404).json({ ok: false, error: 'not_found' });
  res.json({ ok: true, log });
});
router.delete('/:id/update-failure', (req, res) => {
  const id = Number(req.params.id);
  require('../../services/gatewayUpdateReport').clear(id);
  require('../../services/gateways')._clearUpdateTracking(id);
  res.json({ ok: true });
});

// Read a gateway's reported LAN subnets + capability flag from last_health.
function _gatewayTelemetry(id) {
  const db = getDb();
  const row = db.prepare(`SELECT p.peer_type, p.enabled, gm.last_health FROM peers p JOIN gateway_meta gm ON gm.peer_id=p.id WHERE p.id=?`).get(id);
  if (!row || row.peer_type !== 'gateway' || !row.enabled) return null;
  let tel = {};
  try { tel = (JSON.parse(row.last_health || '{}').telemetry) || {}; } catch { tel = {}; }
  return tel;
}

router.put('/:id/discovery-settings', require('../../middleware/license').requireFeature('gateway_lan_discovery'), (req, res) => {
  const id = Number(req.params.id);
  const tel = _gatewayTelemetry(id);
  if (!tel) return res.status(404).json({ ok: false, error: 'not_found' });
  const reported = Array.isArray(tel.lan_subnets) ? tel.lan_subnets : [];
  const reportedCidrs = new Set(reported.map(s => s.cidr));
  const primaryCidr = (reported.find(s => s.primary) || reported[0] || {}).cidr;
  const reportedCats = new Set((tel.lan_discovery_categories || []).map(c => c.key));

  const { enabled, active_scan, subnets, category_mode, categories } = req.body || {};
  const subs = Array.isArray(subnets) ? subnets : [];
  for (const c of subs) if (!reportedCidrs.has(c)) return res.status(400).json({ ok: false, error: 'subnet_not_reported', cidr: c });
  const license = require('../../services/license');
  const isMulti = subs.length > 1 || (subs.length === 1 && subs[0] !== primaryCidr);
  if (isMulti && !license.hasFeature('gateway_lan_discovery_multi_subnet')) {
    return res.status(403).json({ ok: false, error: 'gateway_lan_discovery_multi_subnet not licensed' });
  }
  if (category_mode !== undefined && !['include', 'exclude'].includes(category_mode)) return res.status(400).json({ ok: false, error: 'bad_category_mode' });
  const cats = Array.isArray(categories) ? categories.filter(k => reportedCats.has(k)) : [];

  require('../../services/gateways').setDiscoverySettings(id, {
    enabled: enabled === true || enabled === 1, active_scan: active_scan === true || active_scan === 1,
    subnets: subs, category_mode, categories: cats,
  });
  res.json({ ok: true });
});

router.post('/:id/discover', require('../../middleware/license').requireFeature('gateway_lan_discovery'), async (req, res) => {
  const id = Number(req.params.id);
  const tel = _gatewayTelemetry(id);
  if (!tel) return res.status(404).json({ ok: false, error: 'not_found' });
  if (tel.lan_discovery !== true) return res.status(409).json({ ok: false, error: 'capability_unavailable' }); // gateway too old / Phase 1-only

  const gateways = require('../../services/gateways');
  const settings = gateways.getDiscoverySettings(id);
  if (!settings || !settings.enabled) return res.status(409).json({ ok: false, error: 'discovery_disabled' });

  const discoveryCache = require('../../services/discoveryCache');
  const force = req.body && req.body.force === true;
  if (discoveryCache.inFlight(id) && !force) return res.status(409).json({ ok: false, error: 'scan_in_progress' });
  if (force) discoveryCache.cancel(id);

  // Resolve subnets: clamp to the primary unless multi-subnet is licensed.
  const license = require('../../services/license');
  const reported = Array.isArray(tel.lan_subnets) ? tel.lan_subnets : [];
  const primaryCidr = (reported.find(s => s.primary) || reported[0] || {}).cidr;
  let subnets = (settings.subnets && settings.subnets.length) ? settings.subnets : (primaryCidr ? [primaryCidr] : []);
  if (!license.hasFeature('gateway_lan_discovery_multi_subnet')) subnets = primaryCidr ? [primaryCidr] : [];
  if (subnets.length === 0) return res.status(409).json({ ok: false, error: 'no_subnet' });

  const SCAN_TIMEOUT_MS = 45000;            // sent to the gateway (matches its default GC_DISCOVERY_TIMEOUT_MS)
  const graceMs = SCAN_TIMEOUT_MS + 15000;  // §5.4: declare orphaned after timeout + 15s
  const requestId = require('node:crypto').randomUUID();
  discoveryCache.begin(id, requestId, graceMs);
  // Per-request active_scan override (printer wizard): does NOT change the stored
  // gateway setting; audit-logged below. Only a real boolean overrides.
  const activeScan = (req.body && typeof req.body.active_scan === 'boolean')
    ? req.body.active_scan : !!settings.active_scan;
  const r = await gateways.notifyLanScan(id, {
    request_id: requestId, subnets, category_mode: settings.category_mode, categories: settings.categories,
    active_scan: activeScan, timeout_ms: SCAN_TIMEOUT_MS,
  });
  if (!r || r.accepted !== true) { discoveryCache.cancel(id); return res.status(502).json({ ok: false, error: 'gateway_unreachable' }); }

  // §10 audit log.
  require('../../services/activity').log('gateway_scan_triggered',
    `Gateway ${id} LAN scan requested (${subnets.join(', ')})`,
    { source: 'admin', severity: 'info', details: { peer_id: id, request_id: requestId, subnets, active_scan: activeScan } });

  // §5.4 terminal SSE event if the gateway never reports `done` within the grace —
  // so the admin UI spinner never hangs. get() lazily marks done+timed_out once past grace.
  setTimeout(() => {
    const snap = discoveryCache.get(id);
    if (snap && snap.request_id === requestId && snap.timed_out) {
      require('../../services/eventBus').publish('gateway_discovery',
        { peer_id: id, request_id: requestId, devices: snap.devices, done: true, timed_out: true });
    }
  }, graceMs + 250).unref();

  res.status(202).json({ ok: true, request_id: requestId, subnets_scanned: subnets });
});

// Read-only list of what the last scan found. Without the licence feature the answer is not an
// error but an empty list with `licensed: false` — the pages that ask on opening (gateway page,
// route dialog, migration dialog) show a note instead of a failed request. Scanning and the
// settings themselves stay behind the licence (403 above).
router.get('/:id/discovered', (req, res) => {
  const id = Number(req.params.id);
  if (!_gatewayTelemetry(id)) return res.status(404).json({ ok: false, error: 'not_found' });
  if (!require('../../services/license').hasFeature('gateway_lan_discovery')) {
    return res.json({ ok: true, licensed: false, feature: 'gateway_lan_discovery', devices: [], in_flight: false, done: false, timed_out: false, updated_at: null });
  }
  const snap = require('../../services/discoveryCache').get(id);
  res.json({ ok: true, licensed: true, devices: snap ? snap.devices : [], in_flight: snap ? snap.in_flight : false, done: snap ? snap.done : false, timed_out: snap ? snap.timed_out : false, updated_at: snap ? snap.updated_at : null });
});

// ─── Gateway assistant "Gateway hinzufügen" (docs/feature-gateway-wizard.md) ──
// Creation itself is POST /api/v1/peers { is_gateway, platform } (same rights,
// CSRF and licence checks as before); these endpoints serve the steps after it.

/**
 * Static facts for the assistant: Pi image of the latest release, Imager list, Smart Home plugin.
 * The links (Imager list, Proxmox installer) are the fixed ones of the update source
 * (services/delivery.js) — the page only ever copies them, it never shows them.
 */
router.get('/setup-info', (req, res) => {
  const delivery = require('../../services/delivery');
  const rel = require('../../services/gatewayRelease');
  const wizard = require('../../services/gatewayWizard');
  let plugin = null;
  try { plugin = require('../../services/plugins/registry').get(wizard.SMARTHOME_PLUGIN); } catch { plugin = null; }
  const config = require('../../../config/default');
  res.set('Cache-Control', 'no-store');
  res.json({
    ok: true,
    latest_version: rel.getLatestVersion() || null,
    rpi_image: rel.getRpiImage(),
    imager_repo_url: delivery.latestFileUrl(delivery.PRODUCTS.gateway, 'gatecontrol-rpi-imager.json'),
    install_script_url: delivery.latestFileUrl(delivery.PRODUCTS.gateway, 'install-pve.sh'),
    dns_domain: (config.dns && config.dns.domain) || null,
    smarthome: { installed: !!plugin, plugin_url: plugin ? `/plugins/${wizard.SMARTHOME_PLUGIN}` : null },
  });
});

function _gatewayIdOr404(req, res) {
  const id = Number(req.params.id);
  const row = Number.isInteger(id) ? require('../../services/gatewayWizard').gatewayRow(id) : null;
  if (!row || row.enabled !== 1) { res.status(404).json({ ok: false, error: 'not_found' }); return null; }
  return row;
}

/** Live status of step 4 (polled with back-off and on gc:gateway events). */
router.get('/:id/setup-status', (req, res) => {
  const row = _gatewayIdOr404(req, res);
  if (!row) return;
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, gateway: require('../../services/gatewayWizard').setupStatus(row.id) });
});

/** Platform of a gateway created before the assistant ("Einrichtung fortsetzen"). */
router.put('/:id/platform', (req, res) => {
  const row = _gatewayIdOr404(req, res);
  if (!row) return;
  const gateways = require('../../services/gateways');
  const platform = req.body && req.body.platform;
  if (!gateways.normalizePlatform(platform)) {
    return res.status(400).json({ ok: false, error: req.t('error.peers.gateway_platform_invalid') });
  }
  gateways.setPlatform(row.id, platform);
  res.json({ ok: true, platform });
});

/**
 * PUT /api/v1/gateways/:id/setup-extras { hostname?, timezone?, ssh_key?, zigbee? } — what step 2 of
 * the assistant chose for a Raspberry Pi that pairs by setup code (no setup file). Goes into the
 * gateway.env of the pairing (services/gateways.js setupExtrasLines). {} clears it.
 */
router.put('/:id/setup-extras', (req, res) => {
  const row = _gatewayIdOr404(req, res);
  if (!row) return;
  try {
    const extras = require('../../services/gateways').setSetupExtras(row.id, req.body || {});
    res.json({ ok: true, extras: { hostname: extras.hostname || null, timezone: extras.timezone || null, ssh_key: !!extras.ssh_key, zigbee: extras.zigbee || 'auto' } });
  } catch (err) {
    if (err.code === 'invalid') return res.status(400).json({ ok: false, error: 'invalid', field: err.field });
    logger.error({ error: err.message, peerId: row.id }, 'Failed to store the setup settings of a gateway');
    res.status(500).json({ ok: false, error: req.t('common.error') });
  }
});

/**
 * Synology set-up package gatecontrol-gateway-nas.zip (compose, config/gateway.env,
 * update.sh). The env needs plaintext tokens, which the server only has at
 * creation — so this rotates them, like "gateway.env herunterladen"
 * (POST: no prefetch can invalidate tokens; the client asks first when the
 * gateway has ever connected). Session only: a script has no use for it.
 */
router.post('/:id/setup-bundle', (req, res) => {
  if (isToken(req)) return res.status(403).json({ ok: false, error: 'session_required' });
  const row = _gatewayIdOr404(req, res);
  if (!row) return;
  const gatewaySvc = require('../../services/gateways');
  // keys waiting for a new pairing ("Schlüssel erneuern", file way) go into this gateway.env
  gatewaySvc.activatePairingKeys(row.id);
  const { envContent } = gatewaySvc.rotateGatewayTokens(row.id);
  const zip = gatewaySetup.buildNasBundle(envContent);
  res.set('Content-Type', 'application/zip');
  res.set('Content-Disposition', `attachment; filename="${gatewaySetup.NAS_BUNDLE_NAME}"`);
  res.set('Cache-Control', 'no-store');
  res.send(zip);
});

/**
 * Synology package without access data (compose, update.sh, the empty folders): the gateway fetches
 * its gateway.env itself through its setup page. No token rotation, nothing of the gateway in it.
 */
router.post('/:id/setup-package', (req, res) => {
  if (isToken(req)) return res.status(403).json({ ok: false, error: 'session_required' });
  const row = _gatewayIdOr404(req, res);
  if (!row) return;
  res.set('Content-Type', 'application/zip');
  res.set('Content-Disposition', `attachment; filename="${gatewaySetup.NAS_BUNDLE_NAME}"`);
  res.set('Cache-Control', 'no-store');
  res.send(gatewaySetup.buildNasPackage());
});

/**
 * "Zugang erneuern" (gateway management): the access of the running gateway ends at once and a
 * setup code is shown with the server address — the gateway asks for it on its setup page
 * (http://<address>:8642, state "Zugang ungültig"). The client asks first; session only.
 */
router.post('/:id/renew-access', (req, res) => {
  if (isToken(req)) return res.status(403).json({ ok: false, error: 'session_required' });
  const row = _gatewayIdOr404(req, res);
  if (!row) return;
  try {
    const { code, server, expiresAt } = require('../../services/gateways').renewAccess(row.id);
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, code, server, expiresAt });
  } catch (err) {
    logger.error({ error: err.message, peerId: row.id }, 'Failed to renew gateway access');
    res.status(500).json({ ok: false, error: req.t('common.error') });
  }
});

/**
 * "Schlüssel erneuern" of a gateway (docs/feature-key-rotation.md).
 * GET  /:id/rekey         state for the dialog: can_auto (the gateway fetches keys itself),
 *                         state none|pending|pairing|done|expired, times, heartbeat after it
 * POST /:id/rotate-keys   { mode: 'auto' | 'pairing', setup_code } — 'auto': new keys wait for
 *                         the gateway (15 min, then the old key stays); 'pairing': like "Zugang
 *                         erneuern" with a setup code, the new keys become active with the code
 *                         (→ code, server, expiresAt); setup_code false: no code, the keys wait
 *                         for the next gateway.env of the file way. Admin in a browser session only.
 */
router.get('/:id/rekey', (req, res) => {
  const row = _gatewayIdOr404(req, res);
  if (!row) return;
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, rekey: require('../../services/gateways').rekeyState(row.id) });
});

router.post('/:id/rotate-keys', async (req, res) => {
  if (isToken(req)) return res.status(403).json({ ok: false, error: 'session_required' });
  const row = _gatewayIdOr404(req, res);
  if (!row) return;
  const mode = req.body && req.body.mode === 'pairing' ? 'pairing' : 'auto';
  // setup_code false: a gateway without a setup page — the keys wait for the file way (new gateway.env)
  const setupCode = !(req.body && req.body.setup_code === false);
  try {
    const r = await require('../../services/gateways').startRekey(row.id, { mode, setupCode });
    res.set('Cache-Control', 'no-store');
    if (mode === 'pairing' && r.code) return res.json({ ok: true, rekey: r.state, code: r.code, server: r.server, expiresAt: r.expiresAt });
    res.json({ ok: true, rekey: r.state });
  } catch (err) {
    if (err.code === 'rekey_unsupported') return res.status(409).json({ ok: false, code: err.code, error: req.t('error.gateways.rekey_unsupported') });
    if (err.code === 'keygen_failed') return res.status(500).json({ ok: false, code: err.code, error: req.t('error.peers.rekey_keygen_failed') });
    logger.error({ error: err.message, peerId: row.id }, 'Failed to start gateway rekey');
    res.status(500).json({ ok: false, error: req.t('common.error') });
  }
});

/**
 * "Nur docker-compose.yml herunterladen": the current compose of the assistant for this gateway
 * (gateway-kit.js buildCompose, the same text as the NAS package) — renews an old compose without
 * edge/mqtt/cache (edge reason edge_missing). No gateway.env and no token rotation, so the running
 * gateway keeps its connection; nothing is stored. Body { platform: synology|linux (default: the
 * platform the assistant stored; rpi/unknown must choose), network: host|bridge (default host) }.
 * Admin (router), POST + CSRF and session only like the NAS package.
 */
router.post('/:id/compose', (req, res) => {
  if (isToken(req)) return res.status(403).json({ ok: false, error: 'session_required' });
  const row = _gatewayIdOr404(req, res);
  if (!row) return;
  const b = req.body || {};
  const pick = (v) => (v === undefined || v === null || v === '' ? null : v); // non-strings fail the check below
  const platform = pick(b.platform) || gatewaySetup.composePlatformOf(row.platform);
  const network = pick(b.network) || 'host';
  if (!platform) return res.status(400).json({ ok: false, error: 'platform_required' });
  // the deconz service (phase 3c, step 2) when the gateway reports a deCONZ stick or Zigbee is switched on;
  // { zigbee: true|false } decides by hand
  const hr = require('../../services/homeRadio');
  const zigbee = typeof b.zigbee === 'boolean' ? b.zigbee : hr.composeWantsZigbee(row.id);
  // zigbee2mqtt / the Thread border router (Funk, follow-ups) when chosen for this gateway; { zigbee2mqtt, thread } decide by hand
  const zigbee2mqtt = typeof b.zigbee2mqtt === 'boolean' ? b.zigbee2mqtt : hr.composeWantsZ2m(row.id);
  const thread = typeof b.thread === 'boolean' ? b.thread : hr.composeWantsThread(row.id);
  // the service ki (phase 3c, step 3) when the local AI runs on this gateway; { ai: true|false } decides by hand,
  // with the graphics card chosen there ("Grafikkarte nutzen": nvidia | amd | intel)
  const ai = typeof b.ai === 'boolean' ? b.ai : require('../../services/ai/local').composeWantsAi(row.id);
  const aiGpu = ai ? require('../../services/ai/local').composeGpu(row.id) : null;
  // the service kameras (phase 3c, step 4) when cameras are switched on for this gateway; { cameras: true|false } decides by hand
  const cameras = typeof b.cameras === 'boolean' ? b.cameras : require('../../services/homeCameras').composeWantsCameras(row.id);
  // the folder for the clips chosen on the gateway page (Funktionen › Kameras), else the Docker volume
  const cameraDir = require('../../services/homeCameras').composeStoragePath(row.id);
  // the service office (Drucken & Scannen) when „Office-Dateien drucken“ is on for this gateway; { office: true|false } by hand
  const office = typeof b.office === 'boolean' ? b.office : require('../../services/homePrint').composeWantsOffice(row.id);
  // the service umwandeln („Videos umwandeln“) when switched on for this gateway — with its folders, the DSM user
  // and the group of the graphics device the gateway reported; { transcode: true|false } by hand
  const ht = require('../../services/homeTranscode');
  const transcodeOn = typeof b.transcode === 'boolean' ? b.transcode : ht.composeWantsTranscode(row.id);
  const transcode = transcodeOn ? ht.composeOptions(row.id) : null;
  const text = gatewaySetup.buildCompose(platform, network, { zigbee, zigbee2mqtt, thread, ai, aiGpu, cameras, cameraDir, office, transcode });
  if (!text) return res.status(400).json({ ok: false, error: 'invalid_option' });
  logger.info({ peerId: row.id, platform, network, zigbee, zigbee2mqtt, thread, ai, aiGpu, cameras, office, transcode: transcodeOn }, 'Gateway docker-compose.yml downloaded');
  res.set('Content-Type', 'application/yaml; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="docker-compose.yml"');
  res.set('Cache-Control', 'no-store');
  res.send(text);
});

/**
 * "Im Smart Home einbinden" in one click: internal route 127.0.0.1:8090 + Smart Home access target
 * (idempotent), deCONZ unlocked for 60 s, then (since 1.351.0) the plugin connects its gateway itself
 * (gatewayWizard.linkSmarthome) → { ok, route, target, unlocked, smarthome: { state: 'connected', gateway,
 * counts } | { state: 'manual' } }. Errors carry `code` (gwiz.err.<code>) and the translated `error`.
 */
router.post('/:id/smarthome', async (req, res) => {
  if (isToken(req)) return res.status(403).json({ ok: false, error: 'session_required' });
  const row = _gatewayIdOr404(req, res);
  if (!row) return;
  const wizard = require('../../services/gatewayWizard');
  try {
    const domain = req.body && typeof req.body.domain === 'string' ? req.body.domain : undefined;
    const out = await wizard.connectSmarthome(row.id, { domain, ip: req.ip });
    // phase 3c, step 2: deCONZ takes new API keys for 60 s, so the Smart Home plugin gets its own
    // without the link button in Phoscon (a gateway without the function: nothing happens)
    let unlocked = false;
    try { unlocked = !!(await require('../../services/homeRadio').unlock(row.id)).accepted; } catch { unlocked = false; }
    const smarthome = await wizard.linkSmarthome(row.id, { index: out.target.index, unlocked });
    res.json({ ok: true, ...out, unlocked, smarthome });
  } catch (err) {
    if (err instanceof wizard.WizardError) {
      const key = 'gwiz.err.' + err.code;
      const msg = req.t(key);
      return res.status(err.status).json({ ok: false, code: err.code, error: msg && msg !== key ? msg : req.t('gwiz.err.generic'), ...(err.feature ? { feature: err.feature } : {}) });
    }
    logger.error({ error: err.message, peerId: row.id }, 'Smart Home link of gateway failed');
    res.status(500).json({ ok: false, code: 'internal', error: req.t('gwiz.err.generic') });
  }
});

function _setupGatewayOr4xx(req, res) {
  const id = Number(req.params.id);
  const row = getDb().prepare(`SELECT p.id, p.peer_type, p.enabled
    FROM peers p JOIN gateway_meta gm ON gm.peer_id = p.id WHERE p.id = ?`).get(id);
  if (!row || row.peer_type !== 'gateway' || !row.enabled) { res.status(404).json({ ok: false, error: 'not_found' }); return null; }
  if (!require('../../services/license').hasFeature('gateway_fleet')) { res.status(403).json({ ok: false, error: 'gateway_fleet not licensed' }); return null; }
  return { id: row.id };
}

// Serve the generic gateway update.sh for the "set up auto-update" guide (the host drops it next
// to its compose and runs it via a 1-minute trigger). No tailoring — the script is generic.
router.get('/:id/update-sh', (req, res) => {
  if (!_setupGatewayOr4xx(req, res)) return;
  res.set('Content-Type', 'text/plain; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="update.sh"');
  res.set('Cache-Control', 'no-store');
  res.send(gatewaySetup.readUpdateSh());
});

module.exports = router;
