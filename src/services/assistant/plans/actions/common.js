'use strict';

const { domainToUnicode } = require('node:url');
const { getDb } = require('../../../../db/connection');
const { PlanError } = require('../errors');
const { make } = require('../text');

// how long a step waits for its result, and how often it looks (tests shorten them)
const TIMES = { selftestMs: 90000, dnsMs: 45000, certMs: 120000, pollMs: 2000 };

/** The gateway of a step as it is now. */
function gatewayRow(id) {
  const g = getDb().prepare(`SELECT p.id, p.name, m.alive FROM peers p JOIN gateway_meta m ON m.peer_id = p.id WHERE p.id = ? AND p.peer_type = 'gateway' AND p.enabled = 1`).get(id);
  if (!g) throw new PlanError('gone');
  return g;
}
function onlineGateway(id) {
  const g = gatewayRow(id);
  if (g.alive !== 1) throw new PlanError('gateway_offline');
  return g;
}

// errors of the services → a sentence of the plan; anything else is 'service'
const CODES = Object.freeze({
  too_soon: 'too_soon', not_capable: 'unsupported', gateway_unsupported: 'unsupported', not_deconz: 'unsupported', gateway_unreachable: 'gateway_offline', gateway_error: 'gateway_error', deconz_failed: 'gateway_error',
  alarm_armed: 'alarm_armed', firmware_update: 'firmware_update', not_running: 'zigbee_off', same: 'already', NO_SPACE: 'no_space', ENOSPC: 'no_space', not_found: 'gone',
  route_busy: 'route_busy', HOST_EXISTS: 'host_exists', DOMAIN_CONFLICT: 'host_exists', ZONE_NO_GATEWAY: 'host_zone_no_gateway', DOMAIN_UNVERIFIED: 'host_unverified', DOMAIN_COLLISION: 'host_name_own', DEVICE_ZONE: 'host_name_own', DEVICE_ZONE_LEVEL: 'host_name_own', DEVICE_NAME: 'host_name_own',
});
function planError(e) {
  if (e instanceof PlanError) return e;
  const code = e && typeof e.code === 'string' && Object.hasOwn(CODES, e.code) ? CODES[e.code] : 'service';
  const p = new PlanError(code);
  p.cause = e;
  return p;
}

/** Look until look() answers something, at most ms. → its answer or null */
async function poll(look, ms) {
  const until = Date.now() + ms;
  for (;;) {
    const r = await look();
    if (r) return r;
    if (Date.now() >= until) return null;
    await new Promise((resolve) => { setTimeout(resolve, Math.min(TIMES.pollMs, Math.max(1, until - Date.now()))); });
  }
}

/** The texts of a step: assistant.plan.act.<id>.title|before|after|note. warnings: [code] or [[code, params]] */
function texts(id, params, { before = params, after = params, note = params, warnings = [] } = {}) {
  const at = (part, p) => (p === null ? null : make(`assistant.plan.act.${id}.${part}`, p));
  return { title: at('title', params), before: at('before', before), after: at('after', after), note: at('note', note),
    warnings: warnings.filter(Boolean).map((w) => { const [code, p] = Array.isArray(w) ? w : [w, {}]; return { code, ...make(`assistant.plan.warn.${code}`, p) }; }) };
}
const ok = (code, params) => make(`assistant.plan.ok.${code}`, params);
/** Done, but nobody could say yet that it works: never shown as checked. */
const open = (code, params) => ({ ...ok(code, params), open: true, code });
/** A domain in letters of another script stands there as xn--…: say how it reads. */
const readable = (domain) => { const u = /(?:^|\.)xn--/.test(domain || '') ? domainToUnicode(domain.replace(/^\*\./, '')) : ''; return u && u !== domain ? ['readable_name', { name: u }] : null; };

/** The start of today in the server's time zone (ms). */
function midnight(now = Date.now()) {
  const router = require('../../../notify/router');
  const tz = router.serverTz();
  const d = new Date(now);
  const at = now - router.localMinutes(now, tz) * 60000 - d.getUTCSeconds() * 1000 - d.getUTCMilliseconds();
  // on the day the clock changes that lands an hour beside it
  const m = router.localMinutes(at, tz);
  return m > 720 ? at + (1440 - m) * 60000 : at - m * 60000;
}

module.exports = { TIMES, gatewayRow, onlineGateway, planError, poll, texts, ok, open, readable, midnight };
