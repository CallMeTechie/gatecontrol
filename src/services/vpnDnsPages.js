'use strict';

// "Diese Seite eine Stunde erlauben" — one domain (with everything below it) opened for ONE device for a while, the
// rest of the DNS protection stays on (docs/feature-vpn-dns-filter.md "One page for a while").
//
//   dns_grants   one row per device and domain: from, until, by whom. The filter service enforces it (config.json →
//                policy.grants, dnsfilter-core/grants.js): pauses and times stay stronger, a dangerous name below an
//                opened domain stays blocked.
//   recent       what the lists blocked on a device in the last ten minutes — only in the memory of the filter
//                service, and only handed out while the person of that device has a request to the plugin in flight
//                (hostApi.js): nobody reads it for somebody else, no parent and no administrator.
//
// Who may open what for whom is the plugin's decision (own devices, parents for their children), like suspending.
// Fixed here, whatever a plugin decides:
//   - never a public ending (com, co.uk, github.io)
//   - a dangerous name (DANGER lists): only an administrator, only for a device of their own, at most 15 minutes,
//     and only when asked for as such (`danger: true`)
//   - a name on "Immer gesperrt": only an administrator
//   - a device without a person, or of an administrator: only an administrator (or that administrator)
// The activity log names person, device and end, never the domain — except a dangerous one.
//
// Only while a plugin with permissions.vpnDnsPages may run and the setting `pages.allow` is on.

const { performance } = require('node:perf_hooks');
const { getDomain } = require('tldts');
const { getDb } = require('../db/connection');
const logger = require('../utils/logger');

const MINUTE = 60 * 1000;
const DANGER = Object.freeze(['malware']); // lists of homeDnsCatalog.js
const LIMITS = Object.freeze({ perDevice: 10, minutes: 36 * 60, dangerMinutes: 15 });
const STRONGER = ['paused', 'schedule', 'schedule_category'];

const vpn = () => require('./vpnDns');
const db = () => getDb();
const iso = (ms) => new Date(ms).toISOString();
function fail(code, message) { return new (vpn().VpnDnsError)(code, message); }

// id → end on the monotonic clock: a clock that is set back does not make a grant longer
const ends = new Map();

/** Is there a plugin that offers it, and is it switched on? { allow, recent } */
function on(s) {
  const allow = s.pages.allow && vpn().allowedPlugins().some((p) => p.manifest.permissions.vpnDnsPages === true);
  return { allow, recent: allow && s.pages.recent };
}

/** 'Shop.Example.' → 'shop.example'; throws for what is no domain or a public ending. */
function domainOf(v) {
  const d = typeof v === 'string' ? require('./homeDns').normPattern(v.trim()) : null;
  if (!d || d.startsWith('*.')) throw fail('ERR_INVALID', 'a domain like example.com');
  if (!getDomain(d, { allowPrivateDomains: true })) throw fail('ERR_PAGE_SUFFIX', 'a whole ending cannot be opened');
  return d;
}

/** The running grants whose device still belongs to the same person. */
function rows(now = Date.now()) {
  let list;
  try {
    list = db().prepare(`SELECT g.*, p.name AS peer_name FROM dns_grants g JOIN peers p ON p.id = g.peer_id
      WHERE g.until_at > ? AND p.user_id IS g.user_id ORDER BY g.peer_id, g.domain`).all(now);
  } catch { return []; }
  const mono = performance.now();
  return list.filter((r) => {
    if (!ends.has(r.id)) ends.set(r.id, mono + Math.min(r.until_at - now, r.until_at - r.from_at));
    return ends.get(r.id) > mono;
  });
}

/** policy.grants of the filter service. */
function entries(s, now = Date.now()) {
  if (!on(s).allow) return [];
  return rows(now).map((r) => ({ clients: [`peer:${r.peer_id}`], pattern: r.domain, from: r.from_at, until: r.until_at, overDeny: r.over_deny === 1, overDanger: r.over_danger === 1 }));
}

function view(r) {
  return {
    id: r.id, peerId: r.peer_id, device: r.peer_name, userId: r.user_id, domain: r.domain, since: iso(r.from_at), until: iso(r.until_at),
    danger: r.over_danger === 1, by: r.by_user_id ? { userId: r.by_user_id, name: r.by_name } : null,
  };
}

/** gc.vpnDns.grants({ peerId | userId }?) → the running ones. */
function list(who = {}, now = Date.now()) {
  if (!on(vpn().get()).allow) return [];
  return rows(now).filter((r) => (who.peerId == null || r.peer_id === who.peerId) && (who.userId == null || r.user_id === who.userId)).map(view);
}

function device(peerId) {
  const d = Number.isSafeInteger(peerId) ? vpn().resolve().find((x) => x.peerId === peerId && x.type === 'peer') : null;
  if (!d) throw fail('ERR_NOT_FOUND', 'unknown device');
  return d;
}

/** What holds whatever a plugin decides. */
function needMay(d, ctx) {
  const a = ctx.actor;
  if (!a) throw fail('ERR_NOT_PERSON', 'no acting person');
  if (a.role === 'admin') return;
  if (!d.user) throw fail('ERR_FORBIDDEN', 'a device without a person: only an administrator');
  if (d.user.role === 'admin' && d.user.id !== a.id) throw fail('ERR_FORBIDDEN', 'not for the devices of an administrator');
}

/** The acting person as they are now: whoever lost the role or the account while the service was asked may not go on. */
function actorNow(ctx) {
  const u = ctx.actor ? db().prepare('SELECT role, enabled FROM users WHERE id = ?').get(ctx.actor.id) : null;
  if (!u || u.enabled !== 1) throw fail('ERR_FORBIDDEN', 'this person may no longer do that');
  return { ...ctx, actor: { ...ctx.actor, role: u.role } };
}

function needOn() {
  if (!on(vpn().get()).allow) throw fail('ERR_PAGES_OFF', 'opening single pages is switched off');
}

/** How the filter would decide, and whether the name is dangerous or always blocked — asked from the service, which has the lists. */
async function ask(domain, peerId) {
  const r = await vpn().control('test', { domain, key: `peer:${peerId}` }, 3000);
  if (r.error) throw fail('ERR_UNAVAILABLE', `the filter service could not check the domain (${r.error})`);
  return { action: r.action, reason: r.reason, list: r.list || null, danger: typeof r.danger === 'boolean' ? r.danger : null, denied: r.denied === true };
}

/**
 * gc.vpnDns.checkPage(domain, { peerId }) → { domain, action, reason, list, danger: true | false | null (the list is not
 * loaded yet), denied } — before somebody is asked whether to open it.
 */
async function check(raw, who = {}) {
  const domain = domainOf(raw);
  needOn();
  return { domain, ...(await ask(domain, device(who.peerId).peerId)) };
}

function untilOf(t, at) {
  let until = NaN;
  if (t.minutes !== undefined) { if (Number.isInteger(t.minutes) && t.minutes > 0) until = at + t.minutes * MINUTE; } else if (typeof t.until === 'string' && t.until.length <= 64) until = Date.parse(t.until);
  if (!(until > at) || until - at > LIMITS.minutes * MINUTE) throw fail('ERR_INVALID', `minutes (1…${LIMITS.minutes}) or until (ISO)`);
  return until;
}

/** gc.vpnDns.grant({ peerId, domain, minutes | until, danger? }) → the grant. A running one of the same domain is replaced. */
async function grant(args, given = {}) {
  const t = args && typeof args === 'object' ? args : {};
  const domain = domainOf(t.domain);
  needOn();
  needMay(device(t.peerId), given);
  const q = await ask(domain, t.peerId);
  // everything from here on in one go: the device, its person, the acting one and the settings may have changed while the
  // service was asked
  needOn();
  const ctx = actorNow(given);
  const d = device(t.peerId);
  needMay(d, ctx);
  if (ctx.own) ownDevice(ctx.actor.id, d.peerId);
  if (d.state !== 'filtered') throw fail('ERR_NOT_FILTERING', 'this device is not filtered');
  const at = Date.now();
  const until = untilOf(t, at);
  const admin = ctx.actor.role === 'admin';
  if (q.danger === null) throw fail('ERR_UNAVAILABLE', 'the list of dangerous pages is not loaded yet');
  if (q.danger) {
    if (!admin || !d.user || d.user.id !== ctx.actor.id || t.danger !== true) throw fail('ERR_PAGE_DANGER', 'reported as dangerous');
    if (until - at > LIMITS.dangerMinutes * MINUTE) throw fail('ERR_INVALID', `a dangerous page: at most ${LIMITS.dangerMinutes} minutes`);
  }
  if (q.denied && (!admin || ctx.own)) throw fail('ERR_PAGE_DENIED', 'always blocked by an administrator');
  const userId = d.user ? d.user.id : null;
  sweep(at);
  const r = db().transaction(() => {
    db().prepare('DELETE FROM dns_grants WHERE peer_id = ? AND domain = ?').run(d.peerId, domain);
    if (db().prepare('SELECT COUNT(*) AS n FROM dns_grants WHERE peer_id = ?').get(d.peerId).n >= LIMITS.perDevice) throw fail('ERR_PAGE_LIMIT', `at most ${LIMITS.perDevice} pages per device at a time`);
    const id = db().prepare(`INSERT INTO dns_grants (peer_id, user_id, domain, from_at, until_at, over_deny, over_danger, by_user_id, by_name, plugin_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(d.peerId, userId, domain, at, until, q.denied ? 1 : 0, q.danger ? 1 : 0, ctx.actor.id, ctx.actor.name, ctx.pluginId || null).lastInsertRowid;
    return { ...db().prepare('SELECT * FROM dns_grants WHERE id = ?').get(id), peer_name: d.name };
  })();
  vpn().audit('vpn_dns_page_allowed', `DNS protection: ${q.danger ? `the page ${domain}, reported as dangerous,` : 'a single page'} opened for device "${d.name}" until ${iso(until)}`,
    { peer_id: d.peerId, until: iso(until), ...(q.danger ? { domain, danger: true } : {}) }, ctx, q.danger ? 'warning' : 'info');
  vpn().refreshNow();
  // opened, and still blocked for now: a pause or a time is stronger
  return { ...view(r), stronger: q.action === 'block' && STRONGER.includes(q.reason) ? q.reason : null };
}

// ─── For the administration (routes/api/system.js), Claude Code included ───
// Less than a plugin may: only a device of that administrator, never of somebody who is a child in a family, one hour,
// and nothing dangerous or always blocked — that is decided where the page itself asks for it.
const HOUR_MINUTES = 60;

/** The device when it is one of this person and no child's, else the same error whatever the reason is. */
function ownDevice(userId, peerId) {
  const d = Number.isSafeInteger(peerId) ? vpn().resolve().find((x) => x.peerId === peerId) : null;
  if (!d || d.type !== 'peer' || !d.user || d.user.id !== userId || require('./householdSignin').isChild(userId)) throw fail('ERR_NOT_FOUND', 'unknown device');
  return d;
}
function actorOf(userId) {
  const u = require('./users').getById(userId);
  if (!u || u.role !== 'admin') throw fail('ERR_FORBIDDEN', 'only an administrator');
  return { id: u.id, name: u.display_name || u.username, role: u.role };
}
async function grantOwn(userId, { peerId, domain } = {}) {
  ownDevice(userId, peerId);
  return grant({ peerId, domain, minutes: HOUR_MINUTES }, { actor: actorOf(userId), own: true });
}
/** → how many ended (0: it had run out or never was). Another person's: ERR_NOT_FOUND, like a device that is not there. */
function endOwn(userId, id) {
  const g = rows().find((r) => r.id === id);
  if (!g) return 0;
  ownDevice(userId, g.peer_id);
  return end({ id }, { actor: actorOf(userId) });
}
/** The running grant of exactly this page on this device, or null. */
function running(peerId, domain) { return rows().find((r) => r.peer_id === peerId && r.domain === domain) || null; }

/** gc.vpnDns.endGrant({ id } | { peerId }) → how many ended. */
function end(args, ctx = {}) {
  const t = args && typeof args === 'object' ? args : {};
  const [column, value] = Number.isSafeInteger(t.id) ? ['id', t.id] : ['peer_id', t.peerId];
  if (!Number.isSafeInteger(value)) throw fail('ERR_INVALID', 'id or peerId');
  const found = db().prepare(`SELECT id, peer_id FROM dns_grants WHERE ${column} = ?`).all(value);
  if (!found.length) return 0;
  const d = device(found[0].peer_id);
  needMay(d, ctx);
  remove(found.map((r) => r.id));
  vpn().audit('vpn_dns_page_ended', `DNS protection: ${found.length === 1 ? 'a single page is' : `${found.length} single pages are`} blocked again for device "${d.name}"`, { peer_id: d.peerId, count: found.length }, ctx);
  vpn().refreshNow();
  return found.length;
}

function remove(ids) {
  for (const id of ids) { db().prepare('DELETE FROM dns_grants WHERE id = ?').run(id); ends.delete(id); }
}

/** What ran out, or whose device changed hands: removed for good (the domain is nobody's business any more). → how many */
function sweep(now = Date.now()) {
  let all;
  try { all = db().prepare('SELECT id FROM dns_grants').all().map((r) => r.id); } catch { return 0; }
  const live = new Set(rows(now).map((r) => r.id));
  const gone = all.filter((id) => !live.has(id));
  remove(gone);
  for (const id of ends.keys()) if (!live.has(id)) ends.delete(id);
  return gone.length;
}

/** Switched off: what runs ends. */
function endAll() {
  try { db().prepare('DELETE FROM dns_grants').run(); ends.clear(); } catch (e) { logger.debug({ err: e.message }, 'dns grants not ended'); }
}

/**
 * gc.vpnDns.recent({ peerId }) → [{ domain, agoSeconds, list, danger }], newest first. `mayRead(userId)`: has the person
 * of the device a request in flight right now?
 */
async function recent(who, mayRead) {
  if (!on(vpn().get()).recent) throw fail('ERR_PAGES_OFF', 'recently blocked names are switched off');
  const d = device(who && who.peerId);
  if (!d.user || !mayRead(d.user.id)) throw fail('ERR_FORBIDDEN', 'only the person of the device');
  const r = await vpn().control('recent', { key: `peer:${d.peerId}`, userId: d.user.id }, 3000);
  if (!Array.isArray(r.entries)) throw fail('ERR_UNAVAILABLE', 'the filter service does not know it');
  return r.entries.map((e) => ({ domain: e.name, agoSeconds: Math.round(e.agoMs / 1000), list: e.list || null, danger: typeof e.danger === 'boolean' ? e.danger : null }));
}

module.exports = { DANGER, LIMITS, on, domainOf, untilOf, entries, list, check, grant, end, sweep, endAll, recent, ownDevice, grantOwn, endOwn, running, _ends: ends };
