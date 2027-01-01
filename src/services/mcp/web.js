'use strict';

// Web addresses Claude Code made (docs/feature-mcp.md „Nur im VPN, für diesen Rechner“): how many an access may have
// without a question, the domain below which it may make them alone, and closing them when their time is over or their
// computer is not there any more. Which route it is and when it ends stands at the route as well (claude_ref, claude_from,
// claude_until): a backup and the copy before a migration keep that, the rows here they do not. Numbers and names say nothing.

const { domainToASCII } = require('node:url');
const { getDb } = require('../../db/connection');
const { McpError } = require('./errors');
const { validateDomain } = require('../../utils/validate');
const logger = require('../../utils/logger');

const DAY = 86400000;
const OPEN_MAX = 10;
const DAY_MAX = 10;
// Let's Encrypt allows 50 new certificates a week for a domain, and the person needs room, too
const WEEK_MAX = 20;
const SAME_MAX = 2;
const MAKING_MS = 10 * 60000;

/** As a browser asks for it; null for anything that is no name. */
function clean(v) {
  const s = domainToASCII(String(v || '').trim().toLowerCase().replace(/\.$/, ''));
  return s && !validateDomain(s) && s.includes('.') ? s : null;
}
const under = (name, domain) => !!domain && name.endsWith(`.${domain}`) && name.length > domain.length + 1;

/**
 * A plain word or two: the name may get a certificate of its own, and then stands in public lists for good. So nothing that looks
 * like a code, a number or a sentence goes there without the person.
 */
const LABEL = /^[a-z]{2,20}(?:-[a-z]{2,20})?\d{0,2}$/;
const plain = (name, domain) => { const rest = name.slice(0, -(domain.length + 1)).split('.'); return rest.length <= 2 && rest.join('.').length <= 30 && rest.every((l) => LABEL.test(l)); };
const FREED_MS = 30 * DAY;
/** Was it lately the name of something else? Whoever knows it would land somewhere else now. What Claude itself had made does not count. */
function wasOthers(name, now = Date.now()) {
  const first = name.split('.')[0];
  return getDb().prepare("SELECT 1 FROM mcp_freed_names WHERE at > ? AND name IN (?, ?) LIMIT 1").get(now - FREED_MS, name, `alias:${first}`) !== undefined;
}

/** The domain an access may use alone: 'werkstatt.example.com' stands for every name below it. Throws invalid. */
function domainFor(v) {
  if (v === null || v === '') return null;
  const d = typeof v === 'string' ? clean(v.replace(/^\*\./, '')) : null;
  const no = (reason) => new McpError('invalid', { field: 'webDomain', reason });
  if (!d) throw no('name');
  const policy = require('../routeDomainPolicy');
  // neither the name GateControl is reached at, nor above it, nor below it
  const own = new Set();
  try { own.add(new URL(require('../../../config/default').app.baseUrl).hostname.toLowerCase()); } catch { /* no address */ }
  try { own.add(String(require('../portalConfig').effectivePortalHost().host || '').toLowerCase()); } catch { /* no portal */ }
  try { for (const h of require('../vpnCert').managementHosts()) own.add(String(h).toLowerCase()); } catch { /* none */ }
  for (const h of own) if (h && (h === d || under(h, d) || under(d, h))) throw no('own');
  const r = policy.checkDomainPolicy(`gc-probe.${d}`);
  if (r.error) throw no(r.error === 'public_domain_use_verified' ? 'unverified' : 'taken');
  return d;
}

const mine = (id) => getDb().prepare('SELECT * FROM mcp_web WHERE route_id = ? AND closed_at IS NULL').get(id) || null;
const NOTE = 'Claude Code (';
/** The route of a row, null when it is not there (any more). What the person changed about it does not matter here. */
const routeOf = (w) => getDb().prepare('SELECT * FROM routes WHERE claude_ref = ?').get(w.ref) || null;
/** For the row services/routes.js writes: stands there from the first moment. null: not made by routes.create. */
function markFor({ domain, targetIp, port }) {
  const who = require('../../utils/actor').current();
  if (!who || who.kind !== 'claude') return null;
  const w = getDb().prepare('SELECT * FROM mcp_web WHERE access_id = ? AND domain = ? AND target_ip = ? AND port = ? AND route_id IS NULL AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(who.accessId, String(domain || '').toLowerCase(), targetIp, port);
  return w ? { ref: w.ref, from: w.created_at, until: w.ends_at } : null;
}
function link(id, routeId) {
  getDb().prepare('UPDATE mcp_web SET route_id = ? WHERE id = ?').run(routeId, id);
  const w = getDb().prepare('SELECT * FROM mcp_web WHERE id = ?').get(id);
  getDb().prepare('UPDATE routes SET claude_ref = ?, claude_from = ?, claude_until = ? WHERE id = ?').run(w.ref, w.created_at, w.ends_at, routeId);
}

/** Everything somebody can set about a route: keyed, compared only. */
function sumOf(routeId) {
  const place = require('./catalog/changes/place');
  const r = getDb().prepare('SELECT * FROM routes WHERE id = ?').get(routeId);
  if (!r) return null;
  const { claude_until: _, ...rest } = place.strip('routes', r);
  return place.sum({ route: rest, rest: place.onRoute(routeId), rules: place.rows('access_rules', 'target_id', routeId).filter((x) => x.target_type === 'route'), names: r.route_type === 'l4' ? [] : require('../assistant/plans/actions/loginGate').row(routeId).names });
}
/** As Claude left it. */
const seal = (routeId) => getDb().prepare('UPDATE mcp_web SET sum = ? WHERE route_id = ? AND closed_at IS NULL').run(sumOf(routeId), routeId);
/** Did nobody but Claude change it? What cannot be told counts as changed: Claude then asks. */
function untouched(w) {
  if (!w.sum) return false;
  // sealed before an update that sums up differently
  const place = require('./catalog/changes/place');
  return w.sum === place.asOf(place.versionOf(w.sum), () => sumOf(w.route_id));
}

// a clock that was corrected by a moment is no reason, one that was wrong by hours would keep an address open for as long
const CLOCK_MS = 10 * 60000;
const time = (v) => Number.isSafeInteger(v);
/** What is no time (a backup somebody wrote into) is over: nobody can say when it would be. */
const past = (from, until, now) => !time(from) || (until != null && (!time(until) || until <= now || from > now + CLOCK_MS));
/** Never served any more, whatever became of closing it (services/caddyConfig.js). r: a row of routes */
const isOver = (r, now = Date.now()) => r.claude_ref != null && past(r.claude_from, r.claude_until, now);
/** It must not stay: over from this moment, the next round removes it. */
function due(id, now = Date.now()) {
  const w = getDb().prepare('SELECT ref FROM mcp_web WHERE id = ?').get(id);
  if (!w) return; // a backup was put in meanwhile
  getDb().prepare('UPDATE mcp_web SET ends_at = ? WHERE id = ?').run(now, id);
  getDb().prepare('UPDATE routes SET claude_until = ? WHERE claude_ref = ?').run(now, w.ref);
}
// rows whose address is still being made or gets its login; with the server that ends, too
const making = new Set();
/** → done() */
function busyWith(id) { making.add(id); return () => making.delete(id); }
/**
 * An address made for the person, not for the computer of Claude (routes.add): it only has an end while it is being made, so
 * that whatever happens on the way is cleaned up. Finished: it is hers, and nothing here is left of it.
 */
function handOver(id) {
  const db = getDb();
  db.transaction(() => {
    db.prepare('UPDATE routes SET claude_ref = NULL, claude_from = NULL, claude_until = NULL WHERE claude_ref = (SELECT ref FROM mcp_web WHERE id = ?)').run(id);
    db.prepare('DELETE FROM mcp_web WHERE id = ?').run(id);
  })();
}
/** The person keeps it: no end any more, and no longer Claude's. → 'kept' | 'none' | 'busy': it is not finished yet, or it has to go */
function keep(routeId, now = Date.now()) {
  const db = getDb();
  return db.transaction(() => {
    const r = db.prepare('SELECT claude_ref, claude_from, claude_until FROM routes WHERE id = ? AND claude_ref IS NOT NULL').get(routeId);
    if (!r) return 'none';
    if (isOver(r, now) || db.prepare('SELECT id FROM mcp_web WHERE ref = ? AND closed_at IS NULL').all(r.claude_ref).some((w) => making.has(w.id))) return 'busy';
    db.prepare('UPDATE mcp_web SET closed_at = ? WHERE ref = ? AND closed_at IS NULL').run(now, r.claude_ref);
    db.prepare('UPDATE routes SET claude_ref = NULL, claude_from = NULL, claude_until = NULL WHERE id = ?').run(routeId);
    return 'kept';
  })();
}
/** The open address of this access with this name, null when there is none (any more). */
function openOf(accessId, domain) {
  const w = getDb().prepare('SELECT * FROM mcp_web WHERE access_id = ? AND domain = ? AND closed_at IS NULL').get(accessId, domain);
  const r = w && routeOf(w);
  return r ? { ...w, route_id: r.id } : null;
}
/** What is open and stays when the access goes. → [{ address, endsAt }] */
const openFor = (accessId) => getDb().prepare('SELECT * FROM mcp_web WHERE access_id = ? AND closed_at IS NULL ORDER BY domain').all(accessId).filter(routeOf).map((w) => ({ id: w.id, address: w.domain, endsAt: w.ends_at ? new Date(w.ends_at).toISOString() : null }));
/** Over now, all of them. → the names that could not be closed yet */
async function closeAll(accessId) {
  const list = openFor(accessId);
  for (const w of list) due(w.id);
  await sweep();
  return openFor(accessId).map((w) => w.address);
}
/** The address a code for the login goes to, null when there can be none (licence, no mail server, no address). */
function loginEmail(userId) {
  const publish = require('../assistant/plans/actions/publish');
  if (publish.missing()) return null;
  return publish.address((getDb().prepare('SELECT email FROM users WHERE id = ?').get(userId) || {}).email);
}
const wildcard = (name) => !!require('../tlsGuard').coveringWildcard(name);
/** Its name gets a certificate of its own and stands in public lists from then on. */
const listed = (name) => require('../caddyTlsAutomation').isPublicDomain(name) && !wildcard(name);

/** Is one more within what an access may have without a question? */
function room(accessId, name, now = Date.now()) {
  const n = (sql, ...a) => getDb().prepare(`SELECT COUNT(*) AS n FROM mcp_web WHERE ${sql}`).get(...a).n;
  if (n('access_id = ? AND closed_at IS NULL', accessId) >= OPEN_MAX || n('access_id = ? AND created_at > ?', accessId, now - DAY) >= DAY_MAX) return false;
  return !listed(name) || (n('listed = 1 AND created_at > ?', now - 7 * DAY) < WEEK_MAX && n('domain = ? AND listed = 1 AND created_at > ?', name, now - 7 * DAY) < SAME_MAX);
}

/** Written down before it is made, so that nothing is open without an end. → its number here */
function begin(w, now = Date.now()) {
  return Number(getDb().prepare('INSERT INTO mcp_web (access_id, domain, target_ip, port, https, internet, login, listed, created_at, ends_at, ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(w.accessId, w.domain, w.targetIp, w.port, w.https ? 1 : 0, w.internet ? 1 : 0, w.login ? 1 : 0, listed(w.domain) ? 1 : 0, now, w.hours ? now + w.hours * 3600000 : null, require('node:crypto').randomBytes(12).toString('hex')).lastInsertRowid);
}
const closed = (id, now = Date.now()) => getDb().prepare('UPDATE mcp_web SET closed_at = ? WHERE id = ? AND closed_at IS NULL').run(now, id);
/** It was not made after all. */
const forget = (id) => getDb().prepare('DELETE FROM mcp_web WHERE id = ?').run(id);

/** Marked routes without a row (a backup, the copy before a migration, another server): they get one again. */
async function adopt() {
  const db = getDb();
  const lost = db.prepare('SELECT * FROM routes WHERE claude_ref IS NOT NULL AND NOT EXISTS (SELECT 1 FROM mcp_web w WHERE w.ref = routes.claude_ref AND w.closed_at IS NULL)').all();
  if (!lost.length) return;
  const open = lost.filter((r) => r.external_enabled && r.claude_until == null && !isOver(r)).map((r) => r.id);
  // first: a row says it was looked at
  let shut = true;
  if (open.length) try { await require('../routes').bulkUpdate({ ids: open, set: { external_enabled: false } }); } catch (e) { shut = false; logger.warn({ err: e.message }, 'mcp: web addresses of a backup without an end not closed yet'); }
  // one by one: what cannot be taken over does not hold up the others
  for (const r of lost.filter((x) => shut || !open.includes(x.id))) try {
    const was = db.prepare('SELECT a.id FROM mcp_web w JOIN mcp_accesses a ON a.id = w.access_id WHERE w.ref = ? ORDER BY w.id DESC').get(r.claude_ref);
    db.prepare('INSERT INTO mcp_web (access_id, route_id, domain, target_ip, port, https, internet, listed, created_at, ends_at, ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(was ? was.id : null, r.id, String(r.domain).toLowerCase(), r.target_ip, r.target_port, r.backend_https ? 1 : 0, r.external_enabled && r.claude_until != null ? 1 : 0, listed(r.domain) ? 1 : 0, time(r.claude_from) ? r.claude_from : 0, isOver(r) ? 1 : r.claude_until, r.claude_ref);
  } catch (e) { logger.warn({ err: e.message, routeId: r.id }, 'mcp: web address of a backup not taken over yet'); }
}

let round = null;
/** Whoever stopped Claude or switched it off, and whatever the server was doing before: the end of an address holds. Closes what is over: its time, or its computer left or has another address. What does not work is tried again. One round at a time; who comes during one waits for one of their own. */
async function sweep(now = Date.now()) {
  while (round) await round.catch(() => {});
  round = sweeping(now);
  try { await round; } finally { round = null; }
}
async function sweeping(now) {
  try { await adopt(); } catch (e) { logger.warn({ err: e.message }, 'mcp: web addresses of a backup not taken over yet'); }
  for (const w of getDb().prepare('SELECT w.*, a.peer_id FROM mcp_web w LEFT JOIN mcp_accesses a ON a.id = w.access_id WHERE w.closed_at IS NULL').all()) {
    const r = routeOf(w);
    if (!r) { if (w.route_id !== null || now - w.created_at > MAKING_MS || w.created_at > now + CLOCK_MS) closed(w.id, now); continue; } // somebody deleted it, or it was never made
    if (w.route_id !== r.id) getDb().prepare('UPDATE mcp_web SET route_id = ? WHERE id = ?').run(r.id, w.id);
    // the access may be gone; the person may have led it elsewhere, then the computer does not matter
    const p = getDb().prepare('SELECT allowed_ips FROM peers WHERE id = ?').get(w.peer_id == null ? r.peer_id : w.peer_id);
    const there = making.has(w.id) || r.target_ip !== w.target_ip || (!!p && String(p.allowed_ips).split(',').some((x) => x.trim().split('/')[0] === w.target_ip));
    const over = past(w.created_at, w.ends_at, now) || isOver(r, now);
    if (there && !over) continue;
    try {
      await require('../routes').remove(r.id);
      closed(w.id, now);
      require('./notices').log('mcp_web_closed', `Web address of Claude Code closed: ${over ? 'its time is over' : 'its computer is not there any more'}`, { accessId: w.access_id, routeId: r.id, domain: w.domain, reason: over ? 'time' : 'computer' }, { source: 'system' });
    } catch (e) { logger.warn({ err: e.message, routeId: r.id }, 'mcp: web address not closed yet'); }
  }
}

/** A backup was put in, inside its transaction: the routes are others now, what they say about their end counts. */
function relink(rows) {
  const db = getDb();
  db.prepare('DELETE FROM mcp_web').run();
  const add_ = db.prepare('INSERT INTO mcp_web (access_id, route_id, domain, target_ip, port, https, internet, login, listed, created_at, ends_at, closed_at, ref, sum) VALUES (@access_id, @route_id, @domain, @target_ip, @port, @https, @internet, @login, @listed, @created_at, @ends_at, @closed_at, @ref, @sum)');
  for (const w of rows) {
    const r = w.closed_at ? null : routeOf(w);
    if (w.access_id == null || db.prepare('SELECT 1 FROM mcp_accesses WHERE id = ?').get(w.access_id)) add_.run({ ...w, route_id: r ? r.id : w.route_id, closed_at: r ? null : w.closed_at || Date.now() });
  }
  // only with an end that counts
  db.prepare('UPDATE routes SET external_enabled = 0 WHERE claude_ref IS NOT NULL AND claude_until IS NULL').run();
}
const rows = () => getDb().prepare('SELECT * FROM mcp_web').all();

module.exports = { plain, wasOthers, loginEmail, clean, under, domainFor, mine, openOf, openFor, closeAll, markFor, seal, untouched, isOver, due, keep, handOver, busyWith, listed, room, begin, link, forget, NOTE, closed, sweep, rows, relink, OPEN_MAX, DAY_MAX, WEEK_MAX, SAME_MAX };
