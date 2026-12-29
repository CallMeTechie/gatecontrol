// src/services/routeLicense.js
'use strict';
const { getDb } = require('../db/connection');
const { hasFeature, getFeatureLimit, isWithinLimit } = require('./license');

const httpRouteCount = () => getDb().prepare("SELECT COUNT(*) c FROM routes WHERE route_type = 'http' OR route_type IS NULL").get().c;
const l4RouteCount = () => getDb().prepare("SELECT COUNT(*) c FROM routes WHERE route_type = 'l4'").get().c;

// Pure verdict — no res writes. Both the bundle endpoint and the printer-preset
// endpoint build the descriptor from their own body and map the verdict.
function evaluateRouteLicense({ httpCount = 0, l4Count = 0, targetKind = 'peer', wol = false, scanEgress = false } = {}) {
  if (httpCount > 0) {
    const limit = getFeatureLimit('http_routes');
    if (limit === 0) return { ok: false, key: 'error.license.feature_not_available', extra: { feature: 'http_routes' } };
    if (limit !== -1 && httpRouteCount() + httpCount > limit) return { ok: false, key: 'error.license.limit_reached', extra: { feature: 'http_routes', current: httpRouteCount(), limit } };
  }
  if (l4Count > 0) {
    const limit = getFeatureLimit('l4_routes');
    if (limit === 0) return { ok: false, key: 'error.license.feature_not_available', extra: { feature: 'l4_routes' } };
    if (limit !== -1 && l4RouteCount() + l4Count > limit) return { ok: false, key: 'error.license.limit_reached', extra: { feature: 'l4_routes', current: l4RouteCount(), limit } };
    if (targetKind === 'gateway' && !hasFeature('gateway_tcp_routing')) return { ok: false, key: 'error.license.feature_not_available', extra: { feature: 'gateway_tcp_routing' } };
  }
  if (wol && !hasFeature('gateway_wol')) return { ok: false, key: 'error.license.feature_not_available', extra: { feature: 'gateway_wol' } };
  if (scanEgress && !hasFeature('gateway_scan_egress')) return { ok: false, key: 'error.license.feature_not_available', extra: { feature: 'gateway_scan_egress' } };
  return { ok: true };
}

// Switching a route on that is off: the enabled ones count (PUT /routes/:id/toggle, a plan of the assistant).
// → { ok: true } | { ok: false, feature, current, limit }
function mayEnable(route) {
  const l4 = (route.route_type || 'http') === 'l4';
  const feature = l4 ? 'l4_routes' : 'http_routes';
  const current = getDb().prepare(l4
    ? "SELECT COUNT(*) AS n FROM routes WHERE route_type = 'l4' AND enabled = 1"
    : "SELECT COUNT(*) AS n FROM routes WHERE (route_type = 'http' OR route_type IS NULL) AND enabled = 1").get().n;
  return isWithinLimit(feature, current) ? { ok: true } : { ok: false, feature, current, limit: getFeatureLimit(feature) };
}

/** gateway_http_targets: may `adding` more web entries point at this gateway? */
function mayTargetGateway(peerId, adding = 1) {
  if (!peerId || adding <= 0) return true;
  const limit = getFeatureLimit('gateway_http_targets');
  if (limit === -1) return true;
  return getDb().prepare("SELECT COUNT(*) AS n FROM routes WHERE target_peer_id = ? AND target_kind = 'gateway' AND route_type = 'http'").get(Number(peerId)).n + adding <= limit;
}

/** One new web host in a zone, all limits together. target: { kind, peer_id } (domainZones.zoneTarget). services/hosts.js checks none. */
function mayCreateHost(target) {
  if (target.kind === 'pool' && !hasFeature('gateway_pool_failover')) return false;
  if (!evaluateRouteLicense({ httpCount: 1, targetKind: target.kind === 'peer' ? 'peer' : 'gateway' }).ok) return false;
  return target.kind !== 'gateway' || mayTargetGateway(target.peer_id, 1);
}

module.exports = { mayTargetGateway, mayCreateHost, evaluateRouteLicense, mayEnable };
