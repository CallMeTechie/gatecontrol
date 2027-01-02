'use strict';

// How Claude in the cloud gets in (docs/feature-mcp-cloud.md „Anmeldung“): OAuth 2.1 with PKCE for exactly one client, the
// one Anthropic publishes, with one address to go back to. Nobody can register another. Of every code and key only the
// hash is stored. Nothing in here asks where a call comes from (routes/mcpCloud.js does, as one barrier more): nothing may rest on that.
//
//   link      the person opened the door for half an hour: her address (`path`) and the passkey that counts
//   ticket    Claude sent her browser here (authorize): what it asked, in memory, for ten minutes
//   code      she agreed: one minute, once
//   tokens    a pair: access 15 minutes, refresh until it is used; each use gives a new pair

const crypto = require('node:crypto');
const { getDb } = require('../../db/connection');
const store = require('./store');
const accesses = require('./accesses');
const requests = require('./requests');
const notices = require('./notices');
const cloud = require('./cloud');
const stage = require('./stage');
const { McpError } = require('./errors');

const CLIENT = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const LINK_MS = 30 * 60000;
const TICKET_MS = 10 * 60000;
const CODE_MS = 60000;
const ACCESS_MS = 15 * 60000;
const IDLE_MS = 14 * 86400000;
const GRACE_MS = 30000; // an answer that got lost is asked for again
const RACE_MS = 5000;   // two that renewed at the same moment, one of them uses the new pair already
const PATH_RE = /^[a-z2-7]{26}$/;
const TICKET_RE = /^aut_[0-9a-f]{24}$/;
const db = () => getDb();
const secret = (kind) => `${kind}_${crypto.randomBytes(32).toString('hex')}`;
const isSecret = (kind, v) => typeof v === 'string' && v.length === 68 && v.startsWith(`${kind}_`) && /^[0-9a-f]{64}$/.test(v.slice(4));
const s256 = (v) => crypto.createHash('sha256').update(v).digest('base64url');
const equal = (a, b) => { const [x, y] = [a, b].map((s) => crypto.createHash('sha256').update(String(s)).digest()); return crypto.timingSafeEqual(x, y); };
/** Not longer than `ms` after `from`, by a clock that may be set back a little, not by much. */
const within = (from, ms, now) => now >= from - 2000 && now - from <= ms;

// ─── The door ───

/** Its name while it is switched on, also when everything is stopped: nothing else may be found under it then either. */
function domain() {
  const d = db().prepare('SELECT domain FROM mcp_cloud WHERE id = 1 AND on_at IS NOT NULL').get();
  return d && d.domain ? d.domain : null;
}
/** → { domain, base } while it can be used, else null: then none of this exists. */
function door() {
  const d = domain();
  return d && accesses.licensed() && !accesses.stopped() ? { domain: d, base: `https://${d}` } : null;
}
const resourceOf = (d, path) => `${d.base}/mcp/${path}`;
/** 130 random bits, in letters and digits that are easy to copy. */
function newPath() {
  const abc = 'abcdefghijklmnopqrstuvwxyz234567';
  return [...crypto.randomBytes(26)].map((b) => abc[b & 31]).join('');
}

const linkOf = (userId) => db().prepare('SELECT * FROM mcp_cloud_links WHERE user_id = ?').get(userId) || null;
const linkAt = (path) => (typeof path === 'string' && PATH_RE.test(path) ? db().prepare('SELECT * FROM mcp_cloud_links WHERE path = ?').get(path) || null : null);
/** Only after the person confirmed with this passkey. The address stays the same while she is connected or this one is still open; otherwise whoever saw an old one could wait for the next time. → the link */
function open(userId, passkeyId, now = Date.now()) {
  if (!accesses.admin(userId)) throw new McpError('not_yours');
  if (!door()) throw new McpError('no_access');
  if (!db().prepare('SELECT 1 FROM admin_passkeys WHERE id = ? AND user_id = ?').get(passkeyId, userId)) throw new McpError('invalid', { field: 'passkey' });
  const was = linkOf(userId);
  const stays = was && (isOpen(was, now) || store.accesses().some((a) => accesses.isCloud(a) && a.owner_user_id === userId && a.cloud_path === was.path && !accesses.problemOf(a, now)));
  db().prepare('INSERT INTO mcp_cloud_links (user_id, path, passkey_id, until) VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET path = excluded.path, passkey_id = excluded.passkey_id, until = excluded.until').run(userId, stays ? was.path : newPath(), passkeyId, now + LINK_MS);
  forget(userId);
  return linkOf(userId);
}
/** She ends it: the address is gone for good, the next one is another. */
function close(userId) {
  for (const t of ['mcp_cloud_links', 'mcp_cloud_codes']) db().prepare(`DELETE FROM ${t} WHERE user_id = ?`).run(userId);
  forget(userId);
}
/** The window closes, the address stays: for somebody who is connected. */
function shut(userId) { db().prepare('UPDATE mcp_cloud_links SET until = 0 WHERE user_id = ?').run(userId); forget(userId); }
const isOpen = (link, now) => !!link && link.until > now && link.until <= now + LINK_MS;

// ─── Claude asks (authorize) ───

const tickets = new Map(); // id → { userId, path, passkeyId, challenge, state, at }; one per person
function forget(userId = null) { for (const [id, t] of tickets) if (userId === null || t.userId === userId) tickets.delete(id); }

/** What the browser brought along. → the ticket, or null: then nobody learns what was wrong, and it goes back nowhere. */
function authorize(q, now = Date.now()) {
  const d = door();
  const one = (k) => (typeof q[k] === 'string' ? q[k] : null);
  if (!d || one('response_type') !== 'code' || one('client_id') !== CLIENT || one('redirect_uri') !== CALLBACK || one('code_challenge_method') !== 'S256') return null;
  const challenge = one('code_challenge');
  const state = one('state');
  const resource = one('resource');
  if (!challenge || !/^[A-Za-z0-9_-]{43}$/.test(challenge) || (q.state !== undefined && (state === null || state.length > 2048)) || !resource || !resource.startsWith(`${d.base}/mcp/`)) return null;
  const link = linkAt(resource.slice(d.base.length + 5));
  if (!isOpen(link, now)) return null;
  forget(link.user_id);
  const id = `aut_${crypto.randomBytes(12).toString('hex')}`;
  tickets.set(id, { userId: link.user_id, path: link.path, passkeyId: link.passkey_id, challenge, state, at: now });
  return id;
}
/** The ticket, for the person whose address it is. Everybody else hears the same as about none. */
function ticket(id, userId, now = Date.now()) {
  const t = typeof id === 'string' && TICKET_RE.test(id) ? tickets.get(id) : null;
  const d = door();
  if (t && !within(t.at, TICKET_MS, now)) tickets.delete(id);
  const link = t ? linkAt(t.path) : null;
  if (!t || !d || !tickets.has(id) || t.userId !== userId || !isOpen(link, now) || link.passkey_id !== t.passkeyId || !accesses.admin(userId)) throw new McpError('not_found');
  return { t, d };
}
function back(d, t, params) {
  const u = new URL(CALLBACK);
  for (const [k, v] of Object.entries({ ...params, ...(t.state === null ? {} : { state: t.state }), iss: resourceOf(d, t.path) })) u.searchParams.set(k, v);
  return u.toString();
}

/** What the page shows before she agrees. */
function view(id, who) {
  const { t } = ticket(id, who.userId);
  const key = db().prepare('SELECT name FROM admin_passkeys WHERE id = ?').get(t.passkeyId);
  return { person: accesses.admin(who.userId).name, client: new URL(CLIENT).hostname, back: new URL(CALLBACK).hostname, days: accesses.CLOUD_MS / 86400000, passkey: key ? key.name : null, sections: cloud.NAMES, overVpn: accesses.cloudFrom(who.ip), expiresAt: requests.iso(t.at + TICKET_MS) };
}
/** Exactly this is confirmed: who asked, with what, what she lets it see, and whether it may propose changes there. Opening to the internet she allows later, by itself. */
function wanted(id, body, who) {
  const { t, d } = ticket(id, who.userId);
  const from = accesses.cloudFrom(who.ip);
  if (from) throw new McpError('cloud_over_vpn', from);
  const sees = cloud.check(body && body.sees);
  const changes = body.changes === undefined ? false : body.changes;
  if (typeof changes !== 'boolean') throw new McpError('invalid', { field: 'changes' });
  const areas = changes ? Object.fromEntries(Object.entries(stage.SEEN).filter(([a, s]) => a !== 'outward' && sees.includes(s)).map(([a]) => [a, 'ask'])) : {};
  return { t, d, sees, areas, purpose: `mcp:cloud:connect:${store.sha(store.canonical({ id, path: t.path, challenge: t.challenge, state: t.state, sees, areas }))}` };
}
async function begin(id, body, who) { const w = wanted(id, body, who); return requests.begin(who, w.purpose, w.t.passkeyId); }
async function agree(id, body, who) {
  await requests.confirmed(who, wanted(id, body, who).purpose, body.confirmation);
  const { t, d, sees, areas } = wanted(id, body, who); // it may be over meanwhile
  const code = secret('gco');
  db().transaction(() => {
    db().prepare('DELETE FROM mcp_cloud_codes WHERE user_id = ? AND access_id IS NULL').run(t.userId);
    db().prepare('INSERT INTO mcp_cloud_codes (hash, user_id, path, passkey_id, person_basis, sees, areas, challenge, made_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(store.sha(code), t.userId, t.path, t.passkeyId, accesses._personBasis(t.userId), JSON.stringify(sees), JSON.stringify(areas), t.challenge, Date.now());
    db().prepare('UPDATE mcp_cloud_links SET until = 0 WHERE user_id = ?').run(t.userId);
  })();
  forget(t.userId);
  return { redirect: back(d, t, { code }) };
}
function refuse(id, who) {
  const { t, d } = ticket(id, who.userId);
  forget(t.userId);
  return { redirect: back(d, t, { error: 'access_denied' }) };
}

// ─── Keys ───

const no = (error, status = 400) => ({ status, body: { error } });
/** Both keys come from the one they were given for and a number that stands here. So the same question has the same answer, and nobody who reads only the database knows it. */
const keysFrom = (from, salt) => ['gcc', 'gcr'].map((kind) => `${kind}_${crypto.createHmac('sha256', from).update(`${kind}:${salt}`).digest('hex')}`);
const answerOf = (access, refresh, until, now) => ({ status: 200, body: { access_token: access, token_type: 'Bearer', expires_in: Math.max(1, Math.floor((until - now) / 1000)), refresh_token: refresh } });
/** The next pair of an access; prev: the one it takes the place of, from: its key. → { status, body } */
function pair(accessId, prev, from, now) {
  const a = store.access(accessId);
  const salt = crypto.randomBytes(32).toString('hex');
  const [access, refresh] = keysFrom(from, salt);
  const until = Math.min(now + ACCESS_MS, a.expires_at);
  db().prepare('INSERT INTO mcp_cloud_tokens (access_id, prev, access_hash, refresh_hash, issued_at, access_until, refresh_until, salt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(accessId, prev, store.sha(access), store.sha(refresh), now, until, Math.min(now + IDLE_MS, a.expires_at), salt);
  return answerOf(access, refresh, until, now);
}
/** It goes off, by what happened to its keys. */
function off(accessId, reason, text) {
  const a = store.access(accessId);
  if (!a || a.enabled !== 1) return;
  store.setAccess(a.id, { enabled: false, areas: accesses.areasOf(a) });
  drop(a.id);
  requests.cancel('off', a.id);
  notices.log('mcp_access_changed', `Access for Claude in the cloud switched off: ${text}`, { accessId: a.id, userId: a.owner_user_id, enabled: false, reason }, { source: 'system', severity: reason === 'reused' ? 'error' : 'info' });
  if (reason === 'reused') notices.access(a, false);
}
/** A key that was used up came back: two have it, and nobody can say which of them is Claude. */
const twice = (accessId) => { off(accessId, 'reused', 'a key that was used up came back'); return no('invalid_grant'); };

function exchange(b, d, now) {
  const c = isSecret('gco', b.code) ? db().prepare('SELECT * FROM mcp_cloud_codes WHERE hash = ?').get(store.sha(b.code)) : null;
  if (!c) return no('invalid_grant');
  if (c.used_at !== null) return c.access_id === null ? no('invalid_grant') : twice(c.access_id);
  const fits = within(c.made_at, CODE_MS, now) && b.redirect_uri === CALLBACK && /^[A-Za-z0-9._~-]{43,128}$/.test(b.code_verifier || '') && equal(s256(b.code_verifier), c.challenge)
    && (b.resource === undefined || b.resource === resourceOf(d, c.path)) && !!linkAt(c.path) && !!accesses.admin(c.user_id) && accesses._personBasis(c.user_id) === c.person_basis;
  // used up by the first try, also a wrong one
  db().prepare('UPDATE mcp_cloud_codes SET used_at = ? WHERE hash = ?').run(now, c.hash);
  if (!fits) return no('invalid_grant');
  const sees = cloud.read(c.sees);
  let id;
  const out = db().transaction(() => {
    id = accesses.addCloud(c.user_id, { passkeyId: c.passkey_id, sees, areas: store.parse(c.areas) || {} }, now);
    db().prepare('UPDATE mcp_accesses SET cloud_path = ? WHERE id = ?').run(c.path, id);
    db().prepare('UPDATE mcp_cloud_codes SET access_id = ? WHERE hash = ?').run(id, c.hash);
    return pair(id, null, secret('gco'), now);
  })();
  sweep(now);
  notices.log('mcp_access_created', 'Access for Claude in the cloud created', { accessId: id, enabled: true, sees, userId: c.user_id, method: 'passkey' }, { severity: 'warning' });
  notices.access(store.access(id), true);
  return out;
}

function renew(b, d, now) {
  const t = isSecret('gcr', b.refresh_token) ? db().prepare('SELECT * FROM mcp_cloud_tokens WHERE refresh_hash = ?').get(store.sha(b.refresh_token)) : null;
  const a = t && store.access(t.access_id);
  if (!t || !accesses.isCloud(a) || accesses.problemOf(a, now) || (b.resource !== undefined && b.resource !== resourceOf(d, a.cloud_path))) return no('invalid_grant');
  if (t.spent_at !== null) {
    const next = db().prepare('SELECT * FROM mcp_cloud_tokens WHERE prev = ?').get(t.id);
    // the answer may have got lost, or two asked at once: the same answer again, never a second pair. Should it be somebody else, both have
    // the same keys: whoever of them renews first uses them up, and with the other one the access ends
    if (!next || next.spent_at !== null || !within(t.spent_at, next.seen_at === null ? GRACE_MS : RACE_MS, now)) return twice(a.id);
    const [access, refresh] = keysFrom(b.refresh_token, next.salt);
    return answerOf(access, refresh, next.access_until, now);
  }
  if (!(t.refresh_until > now)) return no('invalid_grant');
  return db().transaction(() => { db().prepare('UPDATE mcp_cloud_tokens SET spent_at = ? WHERE id = ?').run(now, t.id); return pair(a.id, t.id, b.refresh_token, now); })();
}
/** Whose code or key a call to /oauth/token or /oauth/revoke brings along, to count it there; null: nobody's. */
function whose(b) {
  for (const v of [b.code, b.refresh_token, b.token]) {
    if (isSecret('gco', v)) { const c = db().prepare('SELECT user_id FROM mcp_cloud_codes WHERE hash = ?').get(store.sha(v)); if (c) return `code:${c.user_id}`; }
    if (isSecret('gcr', v) || isSecret('gcc', v)) { const t = db().prepare('SELECT access_id FROM mcp_cloud_tokens WHERE refresh_hash = ? OR access_hash = ?').get(store.sha(v), store.sha(v)); if (t) return `access:${t.access_id}`; }
  }
  return null;
}

/** POST /oauth/token. b: the fields of the form. → { status, body }; body null: there is nothing here */
function token(b, now = Date.now()) {
  const d = door();
  if (!d) return { status: 404, body: null };
  if (Object.values(b).some((v) => typeof v !== 'string')) return no('invalid_request');
  if (b.client_id !== CLIENT || b.client_secret !== undefined || b.client_assertion !== undefined) return no('invalid_client', 401);
  if (b.grant_type === 'authorization_code') return exchange(b, d, now);
  if (b.grant_type === 'refresh_token') return renew(b, d, now);
  return no('unsupported_grant_type');
}

/** The access behind a key at its own address; null: unknown, over, meant for another address, or not usable right now. */
function accessOf(bearer, path, now = Date.now()) {
  if (!door() || !isSecret('gcc', bearer)) return null;
  const t = db().prepare('SELECT * FROM mcp_cloud_tokens WHERE access_hash = ?').get(store.sha(bearer));
  if (!t || !(t.access_until > now) || t.access_until - now > ACCESS_MS + 60000) return null;
  const a = store.access(t.access_id);
  if (!accesses.isCloud(a) || !a.cloud_path || a.cloud_path !== path || !linkAt(path) || accesses.problemOf(a, now)) return null;
  if (t.seen_at === null) db().prepare('UPDATE mcp_cloud_tokens SET seen_at = ? WHERE id = ?').run(now, t.id);
  return a;
}
/** Claude gives a key back: the access ends. Never says whether there was one. */
function revoke(given) {
  const column = isSecret('gcr', given) ? 'refresh_hash' : isSecret('gcc', given) ? 'access_hash' : null;
  const t = column && door() ? db().prepare(`SELECT * FROM mcp_cloud_tokens WHERE ${column} = ?`).get(store.sha(given)) : null;
  if (t && t.spent_at === null) off(t.access_id, 'returned', 'Claude gave its key back');
}
/** Is this the address of somebody? Only then it says how to sign in there. → its full address */
const known = (path) => { const d = door(); return d && linkAt(path) ? resourceOf(d, path) : null; };

// ─── The end ───

const drop = (accessId) => db().prepare('DELETE FROM mcp_cloud_tokens WHERE access_id = ?').run(accessId);
/** Keys and used codes of what is off, codes nobody can use any more. While the access works they stay: none may come back unseen. */
function sweep(now = Date.now()) {
  const gone = 'access_id IN (SELECT id FROM mcp_accesses WHERE enabled = 0 OR revoked_at IS NOT NULL)';
  db().prepare(`DELETE FROM mcp_cloud_tokens WHERE ${gone}`).run();
  db().prepare(`DELETE FROM mcp_cloud_codes WHERE ${gone} OR (access_id IS NULL AND made_at NOT BETWEEN ? AND ?)`).run(now - CODE_MS, now);
  for (const [id, t] of tickets) if (!within(t.at, TICKET_MS, now)) tickets.delete(id);
}
/** „Alles stoppen“: no key works any more, nobody is on the way in. */
function stop() {
  for (const t of ['mcp_cloud_tokens', 'mcp_cloud_codes']) db().prepare(`DELETE FROM ${t}`).run();
  db().prepare('UPDATE mcp_cloud_links SET until = 0').run();
  forget();
}
/** A backup was put in: nothing from before gets in any more, and the door is shut. */
function clear() { stop(); for (const t of ['mcp_cloud_links', 'mcp_cloud']) db().prepare(`DELETE FROM ${t}`).run(); }

module.exports = { CLIENT, CALLBACK, PATH_RE, TICKET_RE, domain, door, whose, known, linkOf, open, close, shut, authorize, view, begin, agree, refuse, token, accessOf, revoke, sweep, stop, clear };
