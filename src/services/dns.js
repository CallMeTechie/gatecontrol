'use strict';

const { execFile } = require('node:child_process');
const { getDb } = require('../db/connection');
const { atomicWrite } = require('../utils/fs');
const config = require('../../config/default');
const logger = require('../utils/logger');

// ────────────────────────────────────────────────────────────
// Reserved / forbidden hostname labels
// ────────────────────────────────────────────────────────────
// These would either collide with static dnsmasq host-records generated
// in entrypoint.sh, impersonate infrastructure, or name well-known
// shadowing targets. Kept lowercase; all comparisons are case-insensitive.
const RESERVED_HOSTNAMES = new Set([
  'localhost', 'local', 'host', 'broadcasthost',
  // Browsers and Windows look for these by themselves and take their proxy or tunnel from whoever has the name
  'wpad', 'isatap',
  'gateway', 'server', 'gc-server',
  'admin', 'root', 'router',
  // The portal: home.<GC_DNS_DOMAIN> (services/portalConfig.js)
  'home',
  // Reserved for future expansion
  'dns', 'vpn', 'api', 'auth', 'mail', 'ns', 'ns1', 'ns2',
]);

// RFC 1123 DNS label: 1-63 chars, starts with alphanumeric, contains
// alphanumeric or hyphen, doesn't end with hyphen. Deliberately narrower
// than the RFC allows: no uppercase (we normalize), no IDN/punycode yet
// (IDN normalization would add a second layer of complexity around
// homograph attacks — defer until there's real demand).
const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

// ────────────────────────────────────────────────────────────
// Validation
// ────────────────────────────────────────────────────────────

/**
 * Normalize a caller-supplied hostname into DNS-canonical form.
 * Throws if the input is unusable (empty after normalization, too long,
 * contains structural violations). Does NOT enforce reserved-name rules
 * or uniqueness — those are policy checks, handled separately.
 *
 * @param {string} input
 * @returns {string}
 */
function normalizeHostname(input) {
  if (typeof input !== 'string') {
    throw new Error('hostname must be a string');
  }
  const trimmed = input.trim().toLowerCase();
  if (!trimmed) {
    throw new Error('hostname must not be empty');
  }
  if (trimmed.length > 63) {
    throw new Error('hostname exceeds 63 characters');
  }
  return trimmed;
}

/**
 * Strict assertion that a hostname is safe to write into the hosts file.
 * Called BOTH at the API boundary AND at the renderer as a second line
 * of defence — if a bug in the API validator ever slips a malformed
 * value into the DB, we refuse to render it rather than injecting
 * arbitrary lines into the dnsmasq config.
 *
 * @param {string} hostname Pre-normalized (lowercase, trimmed)
 * @throws {Error} when the hostname is unsafe
 */
function strictHostnameAssert(hostname) {
  if (typeof hostname !== 'string' || hostname.length === 0) {
    throw new Error('hostname empty');
  }
  if (hostname.length > 63) {
    throw new Error('hostname too long');
  }
  if (!HOSTNAME_RE.test(hostname)) {
    throw new Error(`hostname has invalid characters: ${JSON.stringify(hostname)}`);
  }
  if (RESERVED_HOSTNAMES.has(hostname)) {
    throw new Error(`hostname is reserved: ${hostname}`);
  }
  // Control chars, whitespace, #, null — already ruled out by regex, but
  // assert explicitly so a future regex relaxation can't silently open
  // an injection path.
  for (let i = 0; i < hostname.length; i++) {
    const code = hostname.charCodeAt(i);
    if (code < 0x21 || code === 0x23 /* # */ || code > 0x7e) {
      throw new Error(`hostname contains disallowed byte 0x${code.toString(16)}`);
    }
  }
}

/**
 * Validate a route domain (a full FQDN) for safe injection into the
 * dnsmasq addn-hosts file. Unlike strictHostnameAssert (single peer
 * label + reserved-name policy), this allows dotted multi-label names
 * and does NOT apply the peer-specific reserved-name list — route
 * domains like admin.mailpilot.example.com are legitimate. It still
 * enforces per-label structure (reusing HOSTNAME_RE) and rejects any
 * byte that could break out of a hosts-file line (whitespace, '#',
 * control chars, non-ASCII) as defence-in-depth against injection.
 *
 * @param {string} domain Pre-lowercased FQDN
 * @throws {Error} when the domain is unsafe
 */
function assertSafeRouteDomain(domain) {
  if (typeof domain !== 'string' || domain.length === 0) {
    throw new Error('route domain empty');
  }
  if (domain.length > 253) {
    throw new Error('route domain too long');
  }
  const labels = domain.split('.');
  if (labels.length < 2) {
    throw new Error('route domain must be a dotted FQDN');
  }
  for (const label of labels) {
    if (!HOSTNAME_RE.test(label)) {
      throw new Error(`route domain label invalid: ${JSON.stringify(label)}`);
    }
  }
  // Defence-in-depth byte check (mirrors strictHostnameAssert): no
  // control chars, no '#', no whitespace, no non-ASCII — a malformed
  // value must never inject an extra hosts-file directive.
  for (let i = 0; i < domain.length; i++) {
    const code = domain.charCodeAt(i);
    if (code < 0x21 || code === 0x23 /* # */ || code > 0x7e) {
      throw new Error(`route domain disallowed byte 0x${code.toString(16)}`);
    }
  }
}

// ────────────────────────────────────────────────────────────
// Dedup
// ────────────────────────────────────────────────────────────

/**
 * A device name that cannot be given: `code` says why, `suggestion` names a
 * free one (when there is one), `owner` the device that has it.
 *   ERR_HOSTNAME_TAKEN — another device has the name
 *   ERR_HOSTNAME_ROUTE — a route or the portal answers under `<name>.<zone>`
 */
class HostnameUnavailableError extends Error {
  constructor(code, hostname, { suggestion = null, owner = null, fqdn = null } = {}) {
    super(`hostname unavailable: ${hostname}`);
    this.code = code;
    this.hostname = hostname;
    this.suggestion = suggestion;
    this.owner = owner;
    this.fqdn = fqdn;
  }
}

// Hyphens off the end / both ends of a label. A loop on purpose, not
// /-+$/: these run on names from requests, and a regex with a repetition is
// one more thing that can be made slow with a long run of hyphens.
function trimEndHyphens(s) {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 0x2d) end--;
  return s.slice(0, end);
}
function trimHyphens(s) {
  let start = 0;
  while (start < s.length && s.charCodeAt(start) === 0x2d) start++;
  return trimEndHyphens(s.slice(start));
}

// `<candidate>-<n>`, kept within the 63 characters of a DNS label. null when
// the cut leaves an invalid label.
function withSuffix(candidate, n) {
  const suffix = `-${n}`;
  const attempt = trimEndHyphens(candidate.slice(0, 63 - suffix.length)) + suffix;
  try { strictHostnameAssert(attempt); } catch { return null; }
  return attempt;
}

/**
 * Reserve a unique hostname for a peer. A name is taken when another peer has
 * it, or when a route or the portal already answers under `<name>.<zone>` in
 * one of the zones of the device names (services/vpnNames.js).
 *
 *   onClash 'suffix' (names the devices report themselves): append -2, -3, …
 *   onClash 'reject' (names the admin gives): throw HostnameUnavailableError
 *     with the first free suffix as a suggestion — never a silent "-2".
 *
 * The check and the caller's UPDATE run in a single IMMEDIATE transaction so
 * concurrent reporters can't both take the same suffix.
 *
 * The updateFn receives the assigned hostname and MUST write it to the
 * peer row before the transaction commits.
 *
 * @param {string} candidate Pre-normalized candidate hostname
 * @param {number} peerId    Owner peer id (excluded from uniqueness check)
 * @param {(assigned:string) => void} updateFn Runs inside the transaction
 * @param {{ onClash?: 'suffix'|'reject' }} [opts]
 * @returns {string} The final assigned hostname (may differ from candidate)
 */
function reserveUniqueHostname(candidate, peerId, updateFn, { onClash = 'suffix' } = {}) {
  strictHostnameAssert(candidate);

  const db = getDb();
  const vpnNames = require('./vpnNames');
  const findClash = db.prepare(
    'SELECT id, name FROM peers WHERE hostname = ? COLLATE NOCASE AND id != ?'
  );
  // → { code, owner?, fqdn? } | null
  const taken = (name) => {
    const peer = findClash.get(name, peerId);
    if (peer) return { code: 'ERR_HOSTNAME_TAKEN', owner: peer.name };
    const fqdn = vpnNames.deviceNameCollision(name);
    return fqdn ? { code: 'ERR_HOSTNAME_ROUTE', fqdn } : null;
  };

  const tx = db.transaction(() => {
    const first = taken(candidate);
    if (!first) {
      updateFn(candidate);
      return candidate;
    }
    for (let n = 2; n < 100; n++) {
      const attempt = withSuffix(candidate, n);
      if (!attempt || taken(attempt)) continue;
      if (onClash === 'reject') {
        throw new HostnameUnavailableError(first.code, candidate, { suggestion: attempt, owner: first.owner, fqdn: first.fqdn });
      }
      updateFn(attempt);
      return attempt;
    }
    if (onClash === 'reject') throw new HostnameUnavailableError(first.code, candidate, { owner: first.owner, fqdn: first.fqdn });
    throw new Error(`could not find free hostname suffix for ${candidate}`);
  });

  return tx.immediate ? tx.immediate() : tx();
}

// The longest input suggestHostname() looks at: a DNS label has 63
// characters, the rest of an over-long input cannot matter.
const SUGGEST_INPUT_MAX = 255;

/**
 * A name close to `input` that the rules allow: lowercase, accents dropped,
 * every run of other characters becomes one hyphen, at most 63 characters; a
 * reserved name gets "-2". → string | null (nothing usable left)
 *
 * One pass over a bounded input, no regular expression: the input comes
 * straight from a request.
 */
function suggestHostname(input) {
  const raw = String(input == null ? '' : input).slice(0, SUGGEST_INPUT_MAX).normalize('NFKD').toLowerCase();
  let out = '';
  let gap = false; // characters that are not allowed since the last kept one
  for (let i = 0; i < raw.length && out.length < 63; i++) {
    const c = raw.charCodeAt(i);
    if (c >= 0x0300 && c <= 0x036f) continue; // combining accent of the letter before
    const keep = (c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39);
    if (!keep) { gap = true; continue; }
    if (gap && out) out += '-';
    gap = false;
    out += raw[i];
  }
  const s = trimHyphens(out.slice(0, 63));
  if (!s || !HOSTNAME_RE.test(s)) return null;
  if (RESERVED_HOSTNAMES.has(s)) return withSuffix(s, 2);
  return s;
}

// ────────────────────────────────────────────────────────────
// Hosts-file rendering
// ────────────────────────────────────────────────────────────

/** The domains of the enabled routes, lowercased and checked (unsafe ones skipped). */
function routeHosts(db = getDb()) {
  const rows = db.prepare(`
    SELECT DISTINCT domain FROM routes
    WHERE enabled = 1 AND domain IS NOT NULL AND domain != ''
    ORDER BY domain
  `).all();
  const out = [];
  for (const r of rows) {
    const host = r.domain.toLowerCase();
    try {
      assertSafeRouteDomain(host);
    } catch (err) {
      logger.warn({ domain: r.domain, err: err.message }, 'DNS skip: route domain failed strict validation');
      continue;
    }
    out.push(host);
  }
  return out;
}

/**
 * The API host: the host of GC_BASE_URL, without it GC_WG_HOST — as
 * entrypoint.sh picks it for its `host-record=`. Never an IP literal.
 * → lowercased name | ''
 */
function apiHost() {
  const raw = process.env.GC_BASE_URL ? config.app.baseUrl : config.wireguard.host;
  const str = String(raw || '').trim();
  let host = '';
  try { host = new URL(str.includes('://') ? str : `http://${str}`).hostname.toLowerCase(); } catch { return ''; }
  if (!host || require('node:net').isIP(host)) return '';
  try { assertSafeRouteDomain(host); } catch { return ''; }
  return host;
}

/**
 * „Innen immer intern“ for every record type. dnsmasq answers the A record of
 * a route domain, the portal and the API host itself (hosts file,
 * host-record) — but every other type of these names (AAAA, HTTPS/SVCB, MX, …)
 * it would forward, and the upstream answers with the PUBLIC address: a device
 * with IPv6 or a browser that asks for the HTTPS record (Chrome, Safari) would
 * go around the VPN. This file (dnsmasq `servers-file=`, re-read on SIGHUP
 * together with the hosts file) makes dnsmasq answer them itself:
 *
 *   server=/<name>/      never forwarded: the A record from the hosts file,
 *                        every other type an empty answer (NOERROR, NODATA)
 *   server=/*.<name>/#   names BELOW it go on to the normal upstreams as
 *                        before — only the exact name is internal, as for A
 *
 * Names in a zone of the device names (vpnNames: `local=` in dnsmasq.conf) are
 * left out: dnsmasq answers them itself already, and the `#` line would hand
 * their subdomains to the upstream.
 */
function renderServersContent() {
  const db = getDb();
  const zones = require('./vpnNames').current().zones;
  const inZone = (h) => zones.some((z) => h === z || h.endsWith('.' + z));
  const names = new Set(routeHosts(db));
  try {
    for (const h of require('./portalConfig').effectivePortalHost().hosts) {
      const portal = String(h || '').toLowerCase();
      try { assertSafeRouteDomain(portal); names.add(portal); } catch { /* not usable */ }
    }
  } catch { /* no usable portal host */ }
  const api = apiHost();
  if (api) names.add(api);

  const lines = [
    '# Auto-generated by GateControl services/dns.js — do not edit.',
    '# Internal names: dnsmasq answers every record type itself, never the upstream.',
  ];
  for (const n of [...names].sort()) {
    if (inZone(n)) continue;
    lines.push(`server=/${n}/`, `server=/*.${n}/#`);
  }
  return lines.join('\n') + '\n';
}

/**
 * Extract the first /32 IPv4 address from a peer's allowed_ips field.
 * Peers have e.g. "10.8.0.5/32" — we strip the prefix for dnsmasq.
 */
function extractPeerIp(allowedIps) {
  if (!allowedIps) return null;
  const first = String(allowedIps).split(',')[0].trim();
  const ipPart = first.split('/')[0];
  if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(ipPart)) return null;
  return ipPart;
}

/**
 * Render the peer hosts file content from current DB state. Returns the
 * full file body (trailing newline). Skips peers with no hostname, no
 * valid IP, or hostname that fails strict assertion. Skipped peers are
 * logged at debug level — they simply don't resolve until fixed.
 */
function renderHostsContent() {
  const db = getDb();
  // Primary zone first (reverse lookups answer with it), then the legacy
  // zone as the second spelling — see services/vpnNames.js.
  const names = require('./vpnNames').current();
  const zones = names.zones;
  let deviceZone = null;
  let deviceAreaReserved = new Set();
  try {
    const vpnCert = require('./vpnCert');
    if (names.custom) deviceZone = vpnCert.deviceZone(names.primary);
    deviceAreaReserved = vpnCert.DEVICE_AREA_RESERVED;
  } catch { deviceZone = null; }

  const peers = db.prepare(`
    SELECT id, hostname, allowed_ips
    FROM peers
    WHERE hostname IS NOT NULL AND hostname != ''
    ORDER BY hostname
  `).all();

  const lines = [
    '# Auto-generated by GateControl services/dns.js — do not edit.',
    '# Regenerated on every peer mutation and reloaded into dnsmasq via SIGHUP.',
  ];

  for (const peer of peers) {
    const ip = extractPeerIp(peer.allowed_ips);
    if (!ip) {
      logger.debug({ peerId: peer.id, allowedIps: peer.allowed_ips }, 'DNS skip: peer has no valid IPv4');
      continue;
    }
    let hostname;
    try {
      hostname = peer.hostname.toLowerCase();
      strictHostnameAssert(hostname);
    } catch (err) {
      logger.warn({ peerId: peer.id, hostname: peer.hostname, err: err.message }, 'DNS skip: hostname failed strict validation');
      continue;
    }
    // Format: <ip> <fqdn in the primary zone> [<fqdn in the legacy zone>] <short>
    // dnsmasq serves every name. The first one is what a reverse lookup answers.
    lines.push([ip, ...zones.map((z) => `${hostname}.${z}`), hostname].join('\t'));
    // the device area (services/vpnCert.js): <device>.<label>.<zone> as well, for
    // services on the device with the certificate passed on; a few names stay free
    if (deviceZone && !deviceAreaReserved.has(hostname)) lines.push(`${ip}\t${hostname}.${deviceZone}`);
  }

  // The MQTT broker of a gateway with "Gerätezertifikat verwenden" switched on: mqtt-<gateway>.<label>.<zone>
  // → its tunnel address (services/gatewayFeatures.js mqttVpnName; a device of that name keeps its own record)
  if (deviceZone) {
    try {
      for (const r of require('./gatewayFeatures').mqttVpnRecords(deviceZone)) lines.push(`${r.ip}\t${r.host}`);
    } catch (err) { logger.warn({ err: err.message }, 'DNS: MQTT names of the gateways skipped'); }
  }

  // Route domains resolve to the VPN gateway so VPN clients always reach
  // routes internally (split-tunnel-safe), never via the public IP. This
  // applies to ALL enabled routes with a domain (incl. L4), independent of
  // external_enabled. Exact A-records only — no wildcard — so peer names
  // like server.example.com (a peer, not a route) stay untouched.
  const gwIp = config.wireguard.gatewayIp;
  const routes = routeHosts(db);
  for (const host of routes) lines.push(`${gwIp}\t${host}`);

  // Portal home name — VPN clients reach the landing portal via the effective host.
  // Resolves to the gateway IP so the name works on any split-tunnel config.
  // home.<zone> as well while the wildcard of the VPN zone is served
  // (services/vpnCert.js): dnsmasq answers that zone by itself (local=/…/),
  // so the name exists only through this line.
  const { effectivePortalHost } = require('./portalConfig');
  const portalHosts = effectivePortalHost().hosts;
  const portal = portalHosts[0];
  for (const h of portalHosts) lines.push(`${gwIp}\t${h}`);

  // The API host — dnsmasq.conf has it as `host-record=` already (entrypoint.sh);
  // here as well so its A record is there whenever the servers file below
  // keeps its other record types internal.
  const api = apiHost();
  if (api && api !== portal && !routes.includes(api)) lines.push(`${gwIp}\t${api}`);

  return lines.join('\n') + '\n';
}

/**
 * Rewrite the hosts file atomically and reload dnsmasq. Returns the
 * number of peer entries written.
 */
function rebuildNow() {
  if (!config.dns.enabled) {
    logger.debug('DNS disabled — skipping rebuild');
    return 0;
  }

  const content = renderHostsContent();
  try {
    atomicWrite(config.dns.hostsFile, content, { mode: 0o644 });
  } catch (err) {
    logger.error({ err: err.message, path: config.dns.hostsFile }, 'DNS: hosts-file write failed');
    throw err;
  }

  // Written before the SIGHUP below: dnsmasq re-reads both files with it.
  try {
    atomicWrite(config.dns.serversFile, renderServersContent(), { mode: 0o644 });
  } catch (err) {
    logger.error({ err: err.message, path: config.dns.serversFile }, 'DNS: servers-file write failed');
    throw err;
  }

  const entries = content.split('\n').filter((l) => l && !l.startsWith('#')).length;
  logger.info({ entries, path: config.dns.hostsFile }, 'DNS hosts-file rebuilt');

  // The filter service of the DNS protection knows the peers by address and
  // never blocks the names in this file: tell it (a no-op while it is off).
  try { require('./vpnDns').refreshSoon(); } catch (err) { logger.debug({ err: err.message }, 'vpn dns not refreshed'); }

  // SIGHUP dnsmasq — pkill tolerates the process not running (exit 1),
  // we log that as a warning rather than propagating because a missing
  // dnsmasq during tests or cold-start is not a Node-process error.
  execFile('pkill', ['-HUP', 'dnsmasq'], { timeout: 5000 }, (err) => {
    if (err && err.code !== 1) {
      logger.warn({ err: err.message }, 'DNS: pkill -HUP dnsmasq failed');
    }
  });

  return entries;
}

// ────────────────────────────────────────────────────────────
// Debounced rebuild
// ────────────────────────────────────────────────────────────

let _debounceTimer = null;
let _pendingPromise = null;
let _pendingResolve = null;

/**
 * Schedule a rebuild. Multiple calls within the debounce window coalesce
 * into a single trailing-edge rebuild. Returns a promise that resolves
 * after the pending rebuild completes (or rejects with the rebuild
 * error). Useful for tests and any caller that needs to await the flush.
 */
function scheduleRebuild() {
  if (!_pendingPromise) {
    _pendingPromise = new Promise((resolve) => { _pendingResolve = resolve; });
  }

  if (_debounceTimer) clearTimeout(_debounceTimer);
  _debounceTimer = setTimeout(() => {
    _debounceTimer = null;
    const resolve = _pendingResolve;
    _pendingPromise = null;
    _pendingResolve = null;
    try {
      const entries = rebuildNow();
      resolve({ ok: true, entries });
    } catch (err) {
      resolve({ ok: false, error: err.message });
    }
  }, config.dns.rebuildDebounceMs);

  return _pendingPromise;
}

/**
 * Force-flush any pending rebuild immediately. Returns the final entry
 * count. Primarily for tests — production code should rely on debouncing.
 */
async function flushPendingRebuild() {
  if (!_debounceTimer) return null;
  clearTimeout(_debounceTimer);
  _debounceTimer = null;
  const resolve = _pendingResolve;
  _pendingPromise = null;
  _pendingResolve = null;
  try {
    const entries = rebuildNow();
    resolve({ ok: true, entries });
    return { ok: true, entries };
  } catch (err) {
    resolve({ ok: false, error: err.message });
    return { ok: false, error: err.message };
  }
}

// ────────────────────────────────────────────────────────────
// dnsmasq reload
// ────────────────────────────────────────────────────────────

/**
 * Send SIGHUP to dnsmasq to reload its configuration.
 * Tolerates dnsmasq being absent (pkill exits non-zero — treated as warning,
 * not an error, so tests and cold-starts without dnsmasq don't throw).
 */
function reloadDnsmasq() {
  try { require('node:child_process').execFileSync('pkill', ['-HUP', 'dnsmasq']); }
  catch (err) { logger.warn({ err: err.message }, 'dnsmasq HUP failed'); }
}

/**
 * Restart dnsmasq so it re-reads its configuration FILE (upstream `server=`
 * and `add-subnet` lines written by the DNS chain). SIGHUP
 * (reloadDnsmasq) only reloads hosts/cache — dnsmasq does NOT re-read
 * `server=` lines on SIGHUP, so chain apply/revert needs a real restart.
 *
 * dnsmasq is supervised by scripts/wg-wrapper.sh, which respawns it after it
 * exits (reading the current config); terminating it therefore performs a
 * clean restart. Tolerates dnsmasq being absent (tests/cold-start) — pkill
 * exits non-zero, which we log rather than throw.
 */
function restartDnsmasq() {
  try { require('node:child_process').execFileSync('pkill', ['-x', 'dnsmasq']); }
  catch (err) { logger.warn({ err: err.message }, 'dnsmasq restart (pkill) failed'); }
}

// ────────────────────────────────────────────────────────────
// Status
// ────────────────────────────────────────────────────────────

/**
 * Status snapshot for the admin UI / /api/admin/dns/status endpoint.
 */
function getStatus() {
  const db = getDb();
  const row = db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN hostname IS NOT NULL AND hostname != '' THEN 1 ELSE 0 END) AS with_hostname,
      SUM(CASE WHEN hostname_source = 'admin' THEN 1 ELSE 0 END) AS admin_source,
      SUM(CASE WHEN hostname_source = 'agent' THEN 1 ELSE 0 END) AS agent_source,
      SUM(CASE WHEN hostname_source = 'stale' THEN 1 ELSE 0 END) AS stale_source
    FROM peers
  `).get();

  const fs = require('node:fs');
  let hostsFile = null;
  try {
    const stat = fs.statSync(config.dns.hostsFile);
    hostsFile = { path: config.dns.hostsFile, mtime: stat.mtime.toISOString(), size: stat.size };
  } catch { /* file may not exist yet */ }

  const names = require('./vpnNames').current();
  return {
    enabled: config.dns.enabled,
    // `domain` stays the legacy zone (GC_DNS_DOMAIN); `domains` lists every
    // zone the device names answer under, `primary` the one that is shown.
    domain: config.dns.domain,
    domains: names.zones,
    primary: names.primary,
    peers: {
      total: row.total || 0,
      with_hostname: row.with_hostname || 0,
      admin_source: row.admin_source || 0,
      agent_source: row.agent_source || 0,
      stale_source: row.stale_source || 0,
    },
    hostsFile,
  };
}

module.exports = {
  normalizeHostname,
  strictHostnameAssert,
  reserveUniqueHostname,
  suggestHostname,
  HostnameUnavailableError,
  extractPeerIp,
  renderHostsContent,
  renderServersContent,
  apiHost,
  rebuildNow,
  scheduleRebuild,
  flushPendingRebuild,
  reloadDnsmasq,
  restartDnsmasq,
  getStatus,
  RESERVED_HOSTNAMES,
};
