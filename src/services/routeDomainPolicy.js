'use strict';
const { isPublicDomain } = require('./caddyTlsAutomation');
const { baseDomain } = require('./domainSeed');
const domains = require('./domains');
const config = require('../../config/default');

function norm(h) { return String(h || '').trim().toLowerCase().replace(/\.$/, ''); }
function managementHost() {
  // Management host = the host GateControl is reached on. Derived from config.app.baseUrl.
  // NOT caddyAdminClient._managementHost() — that needs a live Caddy config object
  // unavailable at policy time (zero-arg → null → guard silently disabled).
  try { return norm(new URL(config.app.baseUrl).hostname); } catch { return null; }
}
function portalHost() {
  // effectivePortalHost() returns { host } as a bare hostname (no port) — use it directly.
  try { return norm(require('./portalConfig').effectivePortalHost().host); } catch { return null; }
}

/**
 * Domain policy for route create/update. Only checks when `domain` is set and
 * actually changed. Public TLDs require a verified registry base; non-public
 * TLDs are carved out (free-text, internal CA). Collision guard applies to all.
 */
// `routeType` is reserved for future L4-vs-HTTP policy differentiation; currently unused by design.
function checkDomainPolicy(domain, { currentDomain = null, routeType = 'http', skipBaseVerification = false } = {}) {
  const host = norm(domain);
  if (!host) return { error: null };                          // L4-none etc.
  if (currentDomain && host === norm(currentDomain)) return { error: null }; // grandfathering

  // Collision guard (all domains), normalized both sides.
  const mh = managementHost();
  const ph = portalHost();
  if ((mh && host === mh) || (ph && host === ph)) return { error: 'domain_collision' };
  // the other names of the portal and of the management (home.<legacy>,
  // server./gc-server.<zone> while the wildcard of the VPN zone is served)
  try {
    if (require('./portalConfig').isPortalHost(host)) return { error: 'domain_collision' };
    if (new Set(require('./vpnCert').managementHosts()).has(host)) return { error: 'domain_collision' };
  } catch { /* services unavailable */ }

  // the name of its own for Claude in the cloud, while that is on (services/mcp/cloudDoor.js)
  if (host === require('./mcp/cloudDoor').name()) return { error: 'domain_collision' };

  // The zone of the device names ("Namen im VPN", services/vpnNames.js)
  // belongs to the devices: the server answers it by itself. A route in it
  // only while its wildcard certificate is in use (services/vpnCert.js) —
  // then a name one level below the zone that is no device name, no fixed
  // name of the server and no portal name, always internal only
  // (routes.create/update force external_enabled = 0). A name a device
  // already has in a zone is never free for a route.
  const vpnNames = require('./vpnNames');
  if (vpnNames.insideDeviceZone(host)) {
    const z = zoneRouteCheck(host);
    if (z.error) return { error: z.error, zone: vpnNames.current().primary };
  }
  const device = vpnNames.deviceAt(host);
  if (device) return { error: 'device_name', device };
  if (vpnNames.insideDeviceZone(host)) return { error: null, internalOnly: true, zone: vpnNames.current().primary };

  // Verified-only for public TLDs; carve-out for non-public. Routes of CON10ER
  // (skipBaseVerification) prove the name itself instead: checkManagedDomain.
  if (!skipBaseVerification && isPublicDomain(host)) {
    const base = baseDomain(host);
    if (!base || !domains.isVerified(base)) return { error: 'public_domain_use_verified' };
  }
  return { error: null };
}

/**
 * May a route take this name inside the zone of the device names?
 * → { error: null } | { error: 'device_zone' (no wildcard in use) |
 *   'device_zone_level' (not one level below the zone) | 'domain_collision' (reserved name, device area) }
 */
function zoneRouteCheck(host) {
  const vpnNames = require('./vpnNames');
  const zone = vpnNames.current().primary;
  let served = null;
  try { served = require('./vpnCert').servedZone(); } catch { served = null; }
  if (!served || served !== zone) return { error: 'device_zone' };
  const label = host.endsWith('.' + zone) ? host.slice(0, -(zone.length + 1)) : '';
  if (!label || label.includes('.')) return { error: 'device_zone_level' };
  // gateway, server, gc-server, home (portal) … belong to the server
  if (require('./dns').RESERVED_HOSTNAMES.has(label)) return { error: 'domain_collision' };
  // the device area of the certificate passed on (services/vpnCert.js): no route there
  let deviceLabel = null;
  try { deviceLabel = require('./vpnCert').deviceLabel(); } catch { deviceLabel = null; }
  if (deviceLabel && label === deviceLabel) return { error: 'domain_collision' };
  return { error: null };
}

/** Routes below the zone of the device names are internal only, always. */
function internalOnlyDomain(domain) {
  const host = norm(domain);
  if (!host) return false;
  try { return require('./vpnNames').insideDeviceZone(host); } catch { return false; }
}

// ─── Domains of routes a CON10ER installation owns ────────────────────────
// (docs/feature-con10er-integration.md §4.4) — instead of the verified base
// domain: the hostname ITSELF points at this server (A/AAAA = public IPv4/IPv6,
// no foreign address), or the TXT record _gatecontrol-challenge.<hostname>
// holds gc-verify=<installation_id>. The collision guard above applies as well.

let _resolveTxt = (name) => require('node:dns').promises.resolveTxt(name);
function _setTxtResolverForTest(fn) { if (process.env.NODE_ENV === 'test') _resolveTxt = fn || ((name) => require('node:dns').promises.resolveTxt(name)); }

const TXT_PREFIX = '_gatecontrol-challenge.';

/** TXT values of a name, each record's chunks joined; [] on NXDOMAIN/no data/error. */
async function txtValues(name) {
  try {
    const recs = await Promise.race([
      _resolveTxt(name),
      new Promise((_, reject) => { const t = setTimeout(() => reject(new Error('timeout')), 5000); if (t.unref) t.unref(); }),
    ]);
    return (Array.isArray(recs) ? recs : []).map((r) => (Array.isArray(r) ? r.join('') : String(r)).trim());
  } catch { return []; }
}

/**
 * → { ok: true, via: 'address' | 'txt' } | { ok: false, code, detail? }
 * codes: domain_collision, device_name, device_zone*, not_public, server_ip_unknown, domain_not_pointing
 */
async function checkManagedDomain(domain, installationId) {
  const host = norm(domain);
  const pol = checkDomainPolicy(host, { skipBaseVerification: true });
  if (pol.error) return { ok: false, code: pol.error };
  if (pol.internalOnly) return { ok: false, code: 'device_zone' };
  if (!isPublicDomain(host)) return { ok: false, code: 'not_public' };

  const want = 'gc-verify=' + String(installationId || '');
  if (installationId && (await txtValues(TXT_PREFIX + host)).includes(want)) return { ok: true, via: 'txt' };

  const server = await domains.getServerPublicIps();
  if (!server.v4 && !server.v6) return { ok: false, code: 'server_ip_unknown' };
  let r;
  try { r = await domains.resolveHost(host); } catch { return { ok: false, code: 'domain_not_pointing', detail: 'resolver' }; }
  const canon = domains.canonIp;
  const mine = new Set([server.v4, server.v6].filter(Boolean).map(canon));
  const all = [...(r.v4 || []), ...(r.v6 || [])].map(canon);
  if (all.length && all.every((a) => mine.has(a))) return { ok: true, via: 'address' };
  return { ok: false, code: 'domain_not_pointing', detail: all.length ? 'foreign address ' + all.find((a) => !mine.has(a)) : 'no address' };
}

module.exports = { checkDomainPolicy, internalOnlyDomain, checkManagedDomain, _setTxtResolverForTest };
