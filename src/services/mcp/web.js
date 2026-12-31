'use strict';

// Web addresses Claude Code made (docs/feature-mcp.md „Nur im VPN, für diesen Rechner“): how many an access may have
// without a question, the domain below which it may make them alone, and closing them when their time is over or their
// computer is not there any more. An address belongs to its row here only as long as name and target are the same: a
// number alone could mean another one after a backup was put in.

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
/** The route of a row, null when it is not there (any more) or became something else. */
function routeOf(w) {
  if (w.route_id !== null) return getDb().prepare('SELECT id FROM routes WHERE id = ? AND LOWER(domain) = ? AND target_ip = ? AND target_port = ?').get(w.route_id, w.domain, w.target_ip, w.port) || null;
  // made, but nobody heard of it (the server went down, no answer in time): it gets its end all the same
  const r = getDb().prepare('SELECT id FROM routes WHERE LOWER(domain) = ? AND target_ip = ? AND target_port = ? AND substr(description, 1, ?) = ?').get(w.domain, w.target_ip, w.port, NOTE.length, NOTE) || null;
  if (r) link(w.id, r.id);
  return r;
}
const link = (id, routeId) => getDb().prepare('UPDATE mcp_web SET route_id = ? WHERE id = ?').run(routeId, id);
/** The open address of this access with this name, null when there is none (any more). */
function openOf(accessId, domain) {
  const w = getDb().prepare('SELECT * FROM mcp_web WHERE access_id = ? AND domain = ? AND closed_at IS NULL').get(accessId, domain);
  const r = w && routeOf(w);
  return r ? { ...w, route_id: r.id } : null;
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
  return Number(getDb().prepare('INSERT INTO mcp_web (access_id, domain, target_ip, port, https, internet, login, listed, created_at, ends_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(w.accessId, w.domain, w.targetIp, w.port, w.https ? 1 : 0, w.internet ? 1 : 0, w.login ? 1 : 0, listed(w.domain) ? 1 : 0, now, w.hours ? now + w.hours * 3600000 : null).lastInsertRowid);
}
const closed = (id, now = Date.now()) => getDb().prepare('UPDATE mcp_web SET closed_at = ? WHERE id = ? AND closed_at IS NULL').run(now, id);
/** It was not made after all. */
const forget = (id) => getDb().prepare('DELETE FROM mcp_web WHERE id = ?').run(id);

let busy = false;
/** Whoever stopped Claude or switched it off, and whatever the server was doing before: the end of an address holds. Closes what is over: its time, or its computer left or has another address. What does not work is tried again. */
async function sweep(now = Date.now()) {
  if (busy) return;
  busy = true;
  try {
    for (const w of getDb().prepare('SELECT w.*, a.peer_id FROM mcp_web w LEFT JOIN mcp_accesses a ON a.id = w.access_id WHERE w.closed_at IS NULL').all()) {
      const r = routeOf(w);
      if (!r) { if (w.route_id !== null || now - w.created_at > MAKING_MS) closed(w.id, now); continue; } // somebody deleted it or made it their own
      const p = w.peer_id == null ? null : getDb().prepare('SELECT allowed_ips FROM peers WHERE id = ?').get(w.peer_id);
      const there = !!p && String(p.allowed_ips).split(',').some((x) => x.trim().split('/')[0] === w.target_ip);
      if (there && !(w.ends_at && w.ends_at <= now)) continue;
      try {
        await require('../routes').remove(r.id);
        closed(w.id, now);
        require('./notices').log('mcp_web_closed', `Web address of Claude Code closed: ${there ? 'its time is over' : 'its computer is not there any more'}`, { accessId: w.access_id, routeId: r.id, domain: w.domain, reason: there ? 'time' : 'computer' }, { source: 'system' });
      } catch (e) { logger.warn({ err: e.message, routeId: r.id }, 'mcp: web address not closed yet'); }
    }
  } finally { busy = false; }
}

/** A backup was put in: the numbers of the routes may be others. What is still there keeps its end. */
function relink(rows) {
  const db = getDb();
  db.prepare('DELETE FROM mcp_web').run();
  const add_ = db.prepare('INSERT INTO mcp_web (access_id, route_id, domain, target_ip, port, https, internet, login, listed, created_at, ends_at, closed_at) VALUES (@access_id, @route_id, @domain, @target_ip, @port, @https, @internet, @login, @listed, @created_at, @ends_at, @closed_at)');
  for (const w of rows) {
    const r = w.closed_at ? null : db.prepare('SELECT id FROM routes WHERE LOWER(domain) = ? AND target_ip = ? AND target_port = ?').get(w.domain, w.target_ip, w.port);
    if (w.access_id != null && db.prepare('SELECT 1 FROM mcp_accesses WHERE id = ?').get(w.access_id)) add_.run({ ...w, route_id: r ? r.id : w.route_id, closed_at: r ? null : w.closed_at || Date.now() });
  }
}
const rows = () => getDb().prepare('SELECT * FROM mcp_web').all();

module.exports = { loginEmail, clean, under, domainFor, mine, openOf, listed, room, begin, link, forget, NOTE, closed, sweep, rows, relink, OPEN_MAX, DAY_MAX, WEEK_MAX, SAME_MAX };
