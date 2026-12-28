'use strict';

// Notices about certificates (docs/feature-tls-guard.md "Mitteilungen"). A
// check every CHECK_MS compares the state of the certificates (tlsGuard) with
// what was reported before:
//
//   tls_renewal_failed   requests are paused (attempt cap, pre-check), or every
//                        attempt has failed for FAILED_GRACE_MS (attempt cap off)
//   tls_expiring         less than tlsGuard.EXPIRING_DAYS left: Caddy renews
//                        much earlier, so the renewal does not work
//   tls_recovered        a reported certificate is fine again
//
// Each once per certificate and disturbance; what one check finds goes into
// ONE event (details.items), `open` = reported certificates still not fine.
// The state (setting tls.alert_state, JSON; never sent to clients) survives a
// restart. The first check of an installation only remembers what is wrong
// already (silent): an update must not report old news.
//
// tls_paused (tlsGuard.setPaused) stays an entry of the log without a notice.

const settings = require('./settings');
const logger = require('../utils/logger');

const K_STATE = 'tls.alert_state';
const CHECK_MS = 5 * 60 * 1000;
const FAILED_GRACE_MS = 24 * 60 * 60 * 1000;
// A new entry whose DNS does not fit yet: the person who creates it sees that
// right there and may just be setting up the DNS.
const NEW_HOST_GRACE_MS = 60 * 60 * 1000;
const MAX_ITEMS = 50;

function readState() {
  try {
    const s = JSON.parse(settings.get(K_STATE, 'null'));
    return s && typeof s === 'object' && !Array.isArray(s) ? s : null;
  } catch { return null; }
}

function item(h) {
  return {
    host: h.host, state: h.state, reason: h.paused_reason || null, code: h.last_error_code || null,
    attempts: h.attempts || 0, days_left: h.days_left == null ? null : h.days_left, not_after: h.not_after || null,
  };
}

function graceOf(h) {
  if (h.state === 'failed') return FAILED_GRACE_MS;
  return h.paused_reason === 'preflight' && !h.not_after ? NEW_HOST_GRACE_MS : 0;
}

const names = (items) => items.slice(0, 5).map((i) => i.host).join(', ') + (items.length > 5 ? ', …' : '');

/**
 * Pure: one check. prev = state or null (first check), hosts = TlsHost[].
 * Per host { bad: ms (broken since), failed, expiring: 'told' | 'silent' }.
 * → { state, failed: [], expiring: [], recovered: [], open, gone }
 */
function step(prev, hosts, { now, expiringDays }) {
  const first = !prev;
  const old = prev || {};
  const state = {};
  const out = { state, failed: [], expiring: [], recovered: [], open: 0, gone: false };
  for (const h of hosts) {
    if (h.kind !== 'acme') continue;
    // only an object's own entry (a host name is a key here)
    const p = Object.hasOwn(old, h.host) && old[h.host] && typeof old[h.host] === 'object' ? { ...old[h.host] } : {};
    const broken = h.state === 'paused' || h.state === 'failed';
    const short = h.days_left != null && h.days_left < expiringDays;
    if (broken) {
      if (!p.bad) p.bad = now;
      if (!p.failed && first) p.failed = 'silent';
      else if (!p.failed && now - p.bad >= graceOf(h)) { p.failed = 'told'; out.failed.push(item(h)); }
    }
    if (short && !p.expiring) {
      p.expiring = first ? 'silent' : 'told';
      if (!first) out.expiring.push(item(h));
    }
    // "pending" after a retry is no all-clear yet: only an issued certificate is
    if (h.state === 'issued' && !short) {
      if (p.failed === 'told' || p.expiring === 'told') out.recovered.push(item(h));
      continue;
    }
    if (!broken && !p.failed) delete p.bad;
    if (p.bad || p.failed || p.expiring) state[h.host] = p;
  }
  const told = (e) => e && (e.failed === 'told' || e.expiring === 'told');
  out.open = Object.values(state).filter(told).length;
  // a reported name that no longer exists (or needs no certificate any more)
  const back = new Set(out.recovered.map((i) => i.host));
  out.gone = Object.keys(old).some((k) => told(old[k]) && !Object.hasOwn(state, k) && !back.has(k));
  return out;
}

/** One check. deps for tests: { now, hosts, log }. */
function run(deps = {}) {
  const now = deps.now != null ? deps.now : Date.now();
  const tlsGuard = require('./tlsGuard');
  const log = deps.log || ((type, message, options) => require('./activity').log(type, message, options));
  const prev = readState();
  const r = step(prev, deps.hosts || tlsGuard.listStatus().hosts, { now, expiringDays: tlsGuard.EXPIRING_DAYS });
  const json = JSON.stringify(r.state);
  // stored first: better a notice lost in a crash than the same one after every restart
  if (!prev || JSON.stringify(prev) !== json) settings.set(K_STATE, json);
  const say = (type, items, severity, text) => {
    if (items.length) log(type, text(names(items)), { source: 'system', severity, details: { count: items.length, open: r.open, items: items.slice(0, MAX_ITEMS) } });
  };
  // one that failed AND runs out: the shorter time is the more urgent word
  const out = new Set(r.expiring.map((i) => i.host));
  say('tls_renewal_failed', r.failed.filter((i) => !out.has(i.host)), 'warning', (n) => `Certificate could not be issued or renewed: ${n}`);
  say('tls_expiring', r.expiring, 'error', (n) => `Certificate runs out soon and was not renewed: ${n}`);
  say('tls_recovered', r.recovered, 'success', (n) => `Certificate is fine again: ${n}`);
  if (r.gone && r.open === 0) require('./notify/hub').revokeOpen('certificates', 'tls');
  return r;
}

let _timer = null;
function start() {
  if (_timer) return;
  const tick = () => { try { run(); } catch (err) { logger.warn({ err: err.message }, 'certificate notices: check failed'); } };
  _timer = setInterval(require('../utils/loopStall').task('tls.alerts', tick), CHECK_MS);
  if (_timer.unref) _timer.unref();
}
function stop() { if (_timer) { clearInterval(_timer); _timer = null; } }

module.exports = { run, step, start, stop, K_STATE, CHECK_MS, FAILED_GRACE_MS, NEW_HOST_GRACE_MS };
