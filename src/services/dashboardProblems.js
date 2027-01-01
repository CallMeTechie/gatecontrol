'use strict';

// Dashboard problems (docs/feature-next-package.md S3 §1).
//
//   list()  → { generated_at, summary, problems: [...], on_demand: [...] }
//
// Nothing is measured here — every row is assembled from data GateControl
// already has, so the endpoint stays cheap enough for the dashboard's 30 s
// refresh (public/js/dashboard.js, REFRESH.problems) and the SSE-driven
// reloads:
//
//   gateway_offline      gateway_meta.alive = 0
//   entry_down           uptime monitoring (routes.monitoring_status) and/or
//                        Caddy's access log, see below
//   tls_failed/paused    tls_status via tlsGuard.listStatus()
//   tls_expiring         an issued certificate with < 14 days left
//                        (tlsGuard.EXPIRING_DAYS, same rule as /tls/status)
//   update_failed        .auto-update-state.json via autoUpdate.getStatus()
//   update_rolled_back   ditto
//   backup_failed        backup_targets.last_status
//   backup_incomplete    the newest local backup misses a plugin part
//                        (plugins_incomplete of the file, autobackup.latestBackupInfo)
//   gateway_disk         a gateway reports a disk above the threshold of the
//                        regular checks (alertChecks.fullGatewayDisks)
//   waf_engine_missing   waf.engineAvailable() while entries have the WAF on
//   gateway_vpn_cert_stale  a gateway in "Darf abholen" still holds an older
//                        wildcard of the VPN names for more than 24 h
//                        (vpnCert.staleGateways — a short delay is no problem)
//   net_trial_waits      one is not put back yet: for more than an hour its gateway is on the backup line (netTrial.js)
//   dhcp_nobody          the gateway that handed out the addresses at home was deleted: does somebody do it now?
//   net_trial_stuck      a network change on trial was put back, but what follows from it fails (netTrial.js)
//   sign_in_blocked      the sign-in in front of an entry lets nobody in: a second
//                        factor after a code, which needs a password nobody has set, or one
//                        CON10ER asked for that nobody has set up yet
//   vpn_pending          the running WireGuard interface did not take over who may be in
//                        yet (peers.js vpnPending); tried again every 30 s
//   account_off          devices are on in the VPN while the account of their person is
//                        disabled (deviceAccess.js)
//   list_empty           the access list of an entry is on and holds nobody: nobody gets in (emptyLists.js); or the update
//                        switched it off, for it had kept nobody out: until somebody says that is meant
//   license_offline      the licence server cannot be reached, the signed
//                        licence runs in its offline grace: days until the
//                        fallback to Community (error from 3 days left)
//   license_fallback     a licence key runs in Community mode (offline beyond
//                        the grace, revoked / expired) or entries the fallback
//                        switched off wait to come back
//   license_upgrade      the licence is for an older main version
//   child_vpn            a VPN device of a child on which the rules of the home
//                        do not hold (childProtection.js) — with `people` only
//                        (an administrator's session): it names a child
//
// "Gateway erreichbar, Dienst im LAN antwortet nicht": the reason cannot be
// read literally — Caddy's access log carries no `error` field, only the
// status and the duration of the request (verified against the production
// log). The reverse proxy maps the dial result onto exactly that pair:
//
//   502 + duration < SLOW_MS   the dial was refused right away (ECONNREFUSED):
//                              the machine answers, the service does not
//   504, or 502 after the
//   proxy's dial timeout       nothing answered at all (EHOSTUNREACH /
//                              host off or asleep)
//
// L4 entries never appear in the HTTP access log; for them only the uptime
// monitoring can tell "down", and the reason stays null.
//
// Entries with routes.on_demand are never a problem — they are reported
// separately (`on_demand`) so the section can carry the note instead.

const fs = require('node:fs');
const path = require('node:path');
const config = require('../../config/default');
const { getDb } = require('../db/connection');
const logger = require('../utils/logger');
const { speedtestCut } = require('./accessLog');

// Bounded tail of the access log, like the WAF assistant (wafAssistant.js).
const ACCESS_TAIL_BYTES = 2 * 1024 * 1024;
const ACCESS_CACHE_MS = 60 * 1000;
// Only failures from the last WINDOW_MS count — an outage from yesterday is
// not a problem of right now.
const ACCESS_WINDOW_MS = 30 * 60 * 1000;
// A dial that fails faster than this was refused; anything slower ran into a
// timeout. Caddy's default dial timeout is seconds, a refusal is ~20 ms.
const SLOW_MS = 1000;

const BACKUP_OK_STATUSES = ['ok', 'success', 'done', 'uploaded'];

function nowIso() { return new Date().toISOString(); }

function isoOf(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? new Date(v).toISOString() : null;
  const s = String(v);
  const d = new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(s) ? s.replace(' ', 'T') + 'Z' : s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function normHost(h) {
  return String(h || '').toLowerCase().replace(/\.$/, '').replace(/:\d+$/, '');
}

// ─── Access log ─────────────────────────────────────────

let _access = { at: 0, file: null, hosts: null, promise: null };

function accessLogPath() {
  return path.join(config.caddy.dataDir || '/data/caddy', 'access.log');
}

/**
 * Classify one access-log entry. Returns 'refused' | 'unreachable' | 'ok' |
 * null (the line says nothing about the upstream).
 */
function classifyLine(status, durationS) {
  const s = Number(status);
  if (!Number.isFinite(s)) return null;
  if (s < 500) return 'ok';
  const ms = Number(durationS) * 1000;
  if (s === 502) return Number.isFinite(ms) && ms < SLOW_MS ? 'refused' : 'unreachable';
  if (s === 504) return 'unreachable';
  // 500/503 and friends come from the app or from GateControl itself
  // (circuit breaker), they say nothing about reachability.
  return null;
}

/**
 * Tail of Caddy's access log → Map(host → { refused, unreachable, ok,
 * last_fail_at, last_ok_at }). Cached for ACCESS_CACHE_MS, never throws
 * (unreachable log → null, the problems then come from the monitoring only).
 */
async function scanAccessLog(now = Date.now()) {
  const file = accessLogPath();
  if (_access.promise) return _access.promise;
  if (_access.file === file && now - _access.at < ACCESS_CACHE_MS) return _access.hosts;
  _access.promise = (async () => {
    let fh;
    const hosts = new Map();
    let ok = true;
    try {
      fh = await fs.promises.open(file, 'r');
      const size = (await fh.stat()).size;
      const start = Math.max(0, size - ACCESS_TAIL_BYTES);
      const buf = Buffer.alloc(size - start);
      await fh.read(buf, 0, buf.length, start);
      let text = buf.toString('utf8');
      if (start > 0) { const nl = text.indexOf('\n'); text = nl === -1 ? '' : text.slice(nl + 1); }
      const from = (now - ACCESS_WINDOW_MS) / 1000;
      for (const line of text.split('\n')) {
        if (!line) continue;
        let e;
        try { e = JSON.parse(line); } catch { continue; }
        const ts = Number(e && e.ts);
        if (!Number.isFinite(ts) || ts < from) continue;
        const host = e.request && e.request.host ? normHost(e.request.host) : null;
        if (!host) continue;
        // the end of a gateway's speed test upload says nothing about the upstream (accessLog.speedtestCut)
        if (speedtestCut(e.request.method, e.request.uri, e.status)) continue;
        const cls = classifyLine(e.status, e.duration);
        if (!cls) continue;
        const iso = new Date(ts * 1000).toISOString();
        const cur = hosts.get(host) || { refused: 0, unreachable: 0, ok: 0, last_fail_at: null, last_ok_at: null };
        if (cls === 'ok') {
          cur.ok += 1;
          if (!cur.last_ok_at || iso > cur.last_ok_at) cur.last_ok_at = iso;
        } else {
          cur[cls] += 1;
          if (!cur.last_fail_at || iso > cur.last_fail_at) cur.last_fail_at = iso;
        }
        hosts.set(host, cur);
      }
    } catch {
      ok = false;
    } finally {
      if (fh) { try { await fh.close(); } catch { /* ignore */ } }
    }
    _access = { at: now, file, hosts: ok ? hosts : null, promise: null };
    return _access.hosts;
  })();
  return _access.promise;
}

/**
 * The verdict of the access log for one host:
 * { reason: 'refused' | 'unreachable', since } or null (fine / no evidence).
 */
function accessVerdict(hosts, host) {
  if (!hosts) return null;
  const h = hosts.get(normHost(host));
  if (!h || !h.last_fail_at) return null;
  // A later success ends the outage.
  if (h.last_ok_at && h.last_ok_at > h.last_fail_at) return null;
  return {
    reason: h.unreachable > h.refused ? 'unreachable' : 'refused',
    since: h.last_fail_at,
    fails: h.refused + h.unreachable,
  };
}

function _resetAccessCacheForTest() { _access = { at: 0, file: null, hosts: null, promise: null }; }

// ─── Entries ────────────────────────────────────────────

function fqdnOf(row) {
  if (row.subdomain != null && row.subdomain !== '' && row.zone_domain) {
    return row.subdomain === '@' ? row.zone_domain : row.subdomain + '.' + row.zone_domain;
  }
  return row.bundle_domain || row.domain || null;
}

function entryView(row, rdpIds) {
  const isL4 = row.route_type === 'l4';
  const gw = row.target_kind === 'gateway';
  return {
    id: row.id,
    label: row.label || null,
    fqdn: fqdnOf(row),
    proto: isL4 ? (row.l4_protocol === 'udp' ? 'UDP' : 'TCP') : (row.https_enabled ? 'HTTPS' : 'HTTP'),
    listen: isL4 ? (row.l4_listen_port != null ? String(row.l4_listen_port) : null) : (row.https_enabled ? '443' : '80'),
    target: String((gw ? (row.target_lan_port || row.target_port) : row.target_port) || ''),
    lan_host: gw ? row.target_lan_host || null : null,
    external: !!row.external_enabled,
    on_demand: !!row.on_demand,
    rdp_owned: rdpIds.has(row.id),
  };
}

function entryHref(row, rdpIds) {
  if (rdpIds.has(row.id)) return '/rdp';
  if (row.zone_id != null && row.bundle_id != null) return '/routes?domain=' + row.zone_id + '&host=' + row.bundle_id;
  return '/routes';
}

// ─── Assembly ───────────────────────────────────────────

const SEVERITY_RANK = { error: 0, warning: 1, info: 2 };
const KIND_RANK = [
  'vpn_pending', 'net_trial_stuck', 'net_trial_waits', 'dhcp_nobody', 'gateway_offline', 'entry_down', 'account_off', 'sign_in_blocked', 'list_empty', 'tls_failed', 'tls_paused', 'tls_expiring',
  'update_failed', 'update_rolled_back', 'backup_failed', 'backup_incomplete', 'gateway_disk', 'waf_engine_missing',
  'gateway_vpn_cert_stale', 'license_upgrade', 'license_fallback', 'license_offline', 'child_vpn',
];

const LICENSE_OFFLINE_ERROR_DAYS = 3;

// Offline = the live state of services/gatewayLiveState.js: not a gateway that
// answers again and only waits for its pool's failback cooldown (alive = 0
// until then), and not one restarting for an update GateControl asked for.
// A gateway whose heartbeat is stale shows here before the watchdog tick.
function offlineGateways(db) {
  try {
    const rows = db.prepare(`
      SELECT gm.peer_id, gm.went_down_at, gm.last_seen_at, gm.alive, p.name
      FROM gateway_meta gm JOIN peers p ON p.id = gm.peer_id
      WHERE p.enabled = 1 AND p.peer_type = 'gateway'
      ORDER BY p.name COLLATE NOCASE`).all();
    let live = null;
    try { live = require('./gatewayLiveState').all(); } catch { live = null; }
    if (!live) return rows.filter((r) => r.alive === 0);
    return rows.filter((r) => {
      const ls = live.get(r.peer_id);
      // never heard of: only when the routing flag says down (as before)
      if (!ls || ls.state === 'unknown') return r.alive === 0;
      return ls.state === 'offline';
    }).map((r) => {
      const ls = live.get(r.peer_id);
      return ls && ls.offline_since != null ? { ...r, went_down_at: r.went_down_at || ls.offline_since } : r;
    });
  } catch (err) {
    logger.warn({ err: err.message }, 'problems: gateway state unavailable');
    return [];
  }
}

function activeRoutes(db) {
  return db.prepare(`
    SELECT r.id, r.domain, r.label, r.on_demand, r.enabled, r.external_enabled, r.route_type,
           r.https_enabled, r.l4_protocol, r.l4_listen_port,
           r.target_kind, r.target_peer_id, r.target_pool_id,
           r.target_lan_host, r.target_lan_port, r.target_port,
           r.wol_enabled, r.wol_mac,
           r.monitoring_enabled, r.monitoring_status, r.monitoring_last_change,
           r.bundle_id, sb.subdomain, sb.domain AS bundle_domain,
           sb.domain_id AS zone_id, d.domain AS zone_domain
    FROM routes r
    LEFT JOIN service_bundles sb ON sb.id = r.bundle_id
    LEFT JOIN domains d ON d.id = sb.domain_id
    WHERE r.enabled = 1
    ORDER BY r.id`).all();
}

function rdpOwnedIds(db) {
  try {
    return new Set(db.prepare('SELECT gateway_l4_route_id AS id FROM rdp_routes WHERE gateway_l4_route_id IS NOT NULL')
      .all().map((r) => r.id));
  } catch { return new Set(); }
}

function wolInfo(row, licensed) {
  if (row.target_kind !== 'gateway') return null;
  return { licensed: !!licensed, enabled: !!row.wol_enabled, mac: row.wol_mac || null };
}

function tlsProblems() {
  let st;
  let expiringDays = 14;
  try {
    const tlsGuard = require('./tlsGuard');
    st = tlsGuard.listStatus();
    if (Number.isFinite(tlsGuard.EXPIRING_DAYS)) expiringDays = tlsGuard.EXPIRING_DAYS;
  } catch (err) { logger.warn({ err: err.message }, 'problems: tls status unavailable'); return []; }
  const hosts = st.hosts || [];
  const broken = hosts
    .filter((h) => h.state === 'failed' || h.state === 'paused')
    .map((h) => ({
      id: 'tls:' + h.host,
      kind: h.state === 'failed' ? 'tls_failed' : 'tls_paused',
      severity: h.state === 'failed' ? 'error' : 'warning',
      href: '/certificates',
      since: isoOf(h.paused_at || h.last_attempt_at),
      tls: {
        host: h.host,
        code: h.last_error_code || null,
        paused_reason: h.paused_reason || null,
        attempts: h.attempts,
        max_attempts: h.max_attempts,
      },
    }));
  // Issued, but running out: Caddy renews 30 days ahead, so a certificate
  // this close to its end means the renewal keeps failing.
  const expiring = hosts
    .filter((h) => h.state === 'issued' && h.days_left != null && h.days_left < expiringDays)
    .map((h) => ({
      id: 'tls_expiring:' + h.host,
      kind: 'tls_expiring',
      severity: 'warning',
      href: '/certificates',
      since: null,
      tls: {
        host: h.host,
        days_left: h.days_left,
        not_after: isoOf(h.not_after),
        code: h.last_error_code || null,
      },
    }));
  return broken.concat(expiring);
}

function updateProblem() {
  let st;
  try { st = require('./autoUpdate').getStatus(); }
  catch (err) { logger.warn({ err: err.message }, 'problems: auto-update state unavailable'); return []; }
  if (st.last_action !== 'failed' && st.last_action !== 'rolled_back') return [];
  const failed = st.last_action === 'failed';
  return [{
    id: 'update',
    kind: failed ? 'update_failed' : 'update_rolled_back',
    severity: failed ? 'error' : 'warning',
    href: '/dashboard#auto-update',
    since: isoOf(st.checked_at),
    update: {
      bad_version: st.bad_version || null,
      running_version: st.running_version || null,
      rollback_failed: failed && !!st.bad_image,
    },
  }];
}

/** Stored before only e-mail and password could have a second factor: the sign-in page asks for a password there is none of. */
function signInProblems(db, rows, rdpIds) {
  // with a password of the web server in front it is not used; 'password' is what CON10ER makes, to be set up here
  const why = new Map(db.prepare(`SELECT a.route_id, a.auth_type FROM route_auth a JOIN routes r ON r.id = a.route_id
    WHERE COALESCE(r.basic_auth_enabled, 0) = 0 AND (a.auth_type = 'password' OR (a.two_factor_enabled = 1 AND a.auth_type IN ('email_code', 'totp')))
    AND (COALESCE(a.password_hash, '') = '' OR COALESCE(a.email, '') = '')`).all().map((a) => [a.route_id, a.auth_type === 'password' ? 'not_set_up' : 'second_factor']));
  return rows.filter((r) => why.has(r.id) && r.route_type !== 'l4')
    .map((r) => ({ id: 'sign_in:' + r.id, kind: 'sign_in_blocked', reason: why.get(r.id), severity: 'warning', href: entryHref(r, rdpIds), since: null, entry: entryView(r, rdpIds) }));
}

/** Devices still on while their account is disabled (services/deviceAccess.js): how many, no names. */
function accountProblem() {
  const n = require('./deviceAccess').ofDisabledAccounts().length;
  return n ? [{ id: 'account_off', kind: 'account_off', severity: 'warning', href: '/users', since: null, devices: { count: n } }] : [];
}

/** An access list that is on and holds nobody (services/emptyLists.js). */
function emptyListProblems(rows, rdpIds) {
  const empty = new Map(require('./emptyLists').list().map((x) => [x.route, x.kind]));
  return rows.filter((r) => empty.has(r.id)).map((r) => ({ id: 'list_empty:' + r.id, kind: 'list_empty', reason: empty.get(r.id), severity: 'warning', href: entryHref(r, rdpIds), since: null, entry: entryView(r, rdpIds) }));
}

/** A network change that was put back, but not everywhere yet (services/netTrial.js). */
function netTrialProblem() {
  const t = require('./netTrial').stuck();
  if (t) return [{ id: 'net_trial', kind: 'net_trial_stuck', severity: 'error', href: '/logs', since: t.since }];
  const w = require('./netTrial').waitsLong();
  return w ? [{ id: 'net_trial', kind: 'net_trial_waits', severity: 'warning', href: w.request ? `/settings/mcp/requests/${w.request}` : '/logs', since: w.since }] : [];
}

/** A gateway that handed out the addresses at home was deleted, and it is not known who does it since (services/homeDhcp.js). */
function nobodyProblems(now) {
  let list;
  try { list = require('./homeDhcp').nobody(now); } catch (err) { logger.warn({ err: err.message }, 'problems: address assignment unavailable'); return []; }
  return list.map((x) => ({ id: 'dhcp_nobody:' + x.id, kind: 'dhcp_nobody', severity: 'warning', href: '/gateways#gw/' + x.gateway + '/lte', since: x.since, gateway: { peer_id: x.gateway, name: x.name }, notice: x.id }));
}

function backupProblems(db) {
  let rows;
  try {
    rows = db.prepare('SELECT id, name, last_run_at, last_status FROM backup_targets WHERE enabled = 1 ORDER BY id').all();
  } catch { return []; }
  return rows
    .filter((t) => t.last_status && !BACKUP_OK_STATUSES.includes(String(t.last_status).toLowerCase()))
    .map((t) => ({
      id: 'backup:' + t.id,
      kind: 'backup_failed',
      severity: 'warning',
      href: '/settings/backup',
      since: isoOf(t.last_run_at),
      backup: { target_id: t.id, name: t.name, status: String(t.last_status) },
    }));
}

// The newest local backup is not complete: a plugin part was left out (too
// large / read error). Gone with the next complete backup.
async function backupIncompleteProblem() {
  let latest;
  try { latest = await require('./autobackup').latestBackupInfo(); } catch { return []; }
  if (!latest || !Array.isArray(latest.incomplete) || !latest.incomplete.length) return [];
  return [{
    id: 'backup_incomplete',
    kind: 'backup_incomplete',
    severity: 'warning',
    href: '/settings/backup',
    since: isoOf(latest.created),
    backup: {
      file: latest.filename,
      plugins: latest.incomplete.slice(0, 20).map((p) => ({ id: p.id, name: p.name, parts: p.parts })),
    },
  }];
}

function gatewayDiskProblems() {
  let list;
  try { list = require('./alertChecks').fullGatewayDisks(); } catch (err) { logger.warn({ err: err.message }, 'problems: gateway disks unavailable'); return []; }
  return list.map((g) => ({
    id: 'gateway_disk:' + g.peer_id,
    kind: 'gateway_disk',
    severity: 'warning',
    href: '/gateways#gw/' + g.peer_id,
    since: isoOf(g.since),
    gateway: { peer_id: g.peer_id, name: g.name },
    disk: { percent: g.percent, threshold: g.threshold },
  }));
}

function wafEngineProblem(db) {
  let waf;
  try { waf = require('./waf'); } catch { return []; }
  let count = 0;
  try { count = db.prepare('SELECT COUNT(*) AS c FROM routes WHERE waf_enabled = 1 AND enabled = 1').get().c; }
  catch { return []; }
  if (count === 0) return [];
  let available = true;
  try { available = waf.engineAvailable(); } catch { return []; }
  if (available) return [];
  return [{
    id: 'waf_engine',
    kind: 'waf_engine_missing',
    severity: 'warning',
    href: '/waf',
    since: null,
    waf: { routes: count },
  }];
}

// A gateway still holds an older certificate of the VPN names (> 24 h): its
// services there show the old one until it fetches the new.
function gatewayVpnCertProblems(now) {
  let list;
  try { list = require('./vpnCert').staleGateways(now); } catch (err) { logger.warn({ err: err.message }, 'problems: vpn cert state unavailable'); return []; }
  return list.map((g) => ({
    id: 'gateway_vpn_cert:' + g.peer_id,
    kind: 'gateway_vpn_cert_stale',
    severity: 'warning',
    href: '/gateways#gw/' + g.peer_id,
    since: isoOf(g.status.stale_since),
    gateway: { peer_id: g.peer_id, name: g.name },
    vpn_cert: { fingerprint: g.status.fingerprint, current_fingerprint: g.status.current_fingerprint, not_after: g.status.not_after },
  }));
}

// The licence: offline grace running out, fallback to Community, upgrade needed.
function licenseProblems() {
  let license;
  let info;
  try { license = require('./license'); info = license.getLicenseInfo(); } catch { return []; }
  if (!info) return [];
  const out = [];
  const href = '/settings/lizenz';
  if (info.upgrade_required && !info.unlicensed) {
    out.push({
      id: 'license_upgrade', kind: 'license_upgrade', severity: 'error', href, since: null,
      license: { licensed: info.upgrade_required.licensed, installed: info.upgrade_required.installed },
    });
  }
  const off = info.offline;
  if (info.verification === 'signed_offline' && off && !info.unlicensed) {
    out.push({
      id: 'license_offline', kind: 'license_offline',
      severity: off.days_left <= LICENSE_OFFLINE_ERROR_DAYS ? 'error' : 'warning',
      href, since: off.last_ok_at || null,
      license: { days_left: off.days_left, fallback_at: off.fallback_at, reason: info.lastCheck && !info.lastCheck.ok ? info.lastCheck.reason : null },
    });
  }
  const counts = typeof license.licenseDisabledCounts === 'function' ? license.licenseDisabledCounts() : { peers: 0, routes: 0, pools: 0 };
  const waiting = counts.peers + counts.routes + counts.pools;
  const reason = info.fallback_reason && info.fallback_reason !== 'upgrade' ? info.fallback_reason : null;
  if (reason || waiting > 0) {
    out.push({
      id: 'license_fallback', kind: 'license_fallback', severity: reason ? 'error' : 'warning', href, since: null,
      license: { reason, peers: counts.peers, routes: counts.routes, pools: counts.pools },
    });
  }
  return out;
}

// Rules a child has at home do not hold on one of its VPN devices. Hidden ones stay away (childProtection.dismiss).
function childProblems(now) {
  let list;
  let child;
  try { child = require('./childProtection'); list = child.open(now); } catch (err) { logger.warn({ err: err.message }, 'problems: child protection unavailable'); return []; }
  return list.map((n) => ({
    id: 'child_vpn:' + n.id,
    kind: 'child_vpn',
    severity: 'warning',
    href: n.why === 'device' ? '/peers' : child.href(),
    since: isoOf(n.since),
    child: { key: n.id, sig: n.sig, user_id: n.userId, name: n.name, devices: n.devices, why: n.why, home: n.home },
  }));
}

/**
 * All current problems. `now` and `access` are injectable for tests.
 */
async function list({ now = Date.now(), access, people = false } = {}) {
  const db = getDb();
  const hosts = access !== undefined ? access : await scanAccessLog(now);
  const rdpIds = rdpOwnedIds(db);
  let wolLicensed = false;
  try { wolLicensed = require('./license').hasFeature('gateway_wol'); } catch { /* unlicensed */ }

  const problems = [];
  const onDemand = [];

  // 1. Gateways that stopped answering.
  const offline = offlineGateways(db);
  const offlineIds = new Set(offline.map((g) => g.peer_id));
  const gatewayRows = new Map();
  for (const g of offline) {
    const row = {
      id: 'gateway:' + g.peer_id,
      kind: 'gateway_offline',
      severity: 'error',
      href: '/gateways',
      since: isoOf(g.went_down_at || g.last_seen_at),
      gateway: { peer_id: g.peer_id, name: g.name, entries: 0 },
    };
    gatewayRows.set(g.peer_id, row);
    problems.push(row);
  }

  // 2. Entries whose target does not answer.
  const active = activeRoutes(db);
  for (const row of active) {
    const offlineGw = row.target_kind === 'gateway' && row.target_peer_id != null && offlineIds.has(row.target_peer_id);
    if (offlineGw) {
      // The gateway row already says it — count the entry there instead of
      // repeating the same outage per entry.
      const gwRow = gatewayRows.get(row.target_peer_id);
      if (gwRow) gwRow.gateway.entries += 1;
      continue;
    }
    const verdict = row.domain ? accessVerdict(hosts, row.domain) : null;
    const monitorDown = !!row.monitoring_enabled && row.monitoring_status === 'down';
    if (!verdict && !monitorDown) continue;

    const entry = entryView(row, rdpIds);
    const base = {
      id: 'entry:' + row.id,
      kind: 'entry_down',
      href: entryHref(row, rdpIds),
      reason: verdict ? verdict.reason : null,
      evidence: verdict ? 'access_log' : 'monitor',
      since: (verdict && verdict.since) || isoOf(row.monitoring_last_change),
      entry,
      wol: wolInfo(row, wolLicensed),
    };
    if (row.on_demand) {
      // "Nur bei Bedarf": never a problem, only the note.
      onDemand.push({ ...base, kind: 'on_demand', severity: 'info' });
      continue;
    }
    problems.push({ ...base, severity: row.external_enabled ? 'error' : 'warning' });
  }

  // 3–7. Certificates (broken or expiring), update, off-site backups, WAF module, gateways with an old VPN certificate.
  if (require('./peers').vpnPending()) problems.push({ id: 'vpn_pending', kind: 'vpn_pending', severity: 'error', href: '/logs', since: null });
  problems.push(...accountProblem(), ...signInProblems(db, active, rdpIds), ...emptyListProblems(active, rdpIds), ...tlsProblems(), ...updateProblem(), ...backupProblems(db), ...(await backupIncompleteProblem()), ...gatewayDiskProblems(), ...wafEngineProblem(db), ...gatewayVpnCertProblems(now),
    ...netTrialProblem(), ...nobodyProblems(now), ...licenseProblems(), ...(people ? childProblems(now) : []));

  problems.sort((a, b) => {
    const s = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (s !== 0) return s;
    const k = KIND_RANK.indexOf(a.kind) - KIND_RANK.indexOf(b.kind);
    if (k !== 0) return k;
    return String(a.id).localeCompare(String(b.id));
  });

  const summary = {
    total: problems.length,
    error: problems.filter((p) => p.severity === 'error').length,
    warning: problems.filter((p) => p.severity === 'warning').length,
    on_demand: onDemand.length,
    // The access log is optional input — the UI says so when it is missing.
    access_log: hosts ? 'ok' : 'unavailable',
  };

  return { generated_at: nowIso(), summary, problems, on_demand: onDemand };
}

module.exports = {
  list,
  offlineGateways,
  scanAccessLog, accessVerdict, classifyLine,
  ACCESS_TAIL_BYTES, ACCESS_WINDOW_MS, SLOW_MS,
  _resetAccessCacheForTest,
};
