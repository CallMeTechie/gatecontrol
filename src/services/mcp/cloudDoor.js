'use strict';

// Switching on the way in for Claude in the cloud (docs/feature-mcp-cloud.md „Eingang“): its own name, whether that leads
// here, and the door of a person for half an hour. Off is the state of every server until an administrator confirms with a
// passkey, and off means: no name in the web server, no address, no key that works.

const { getDb } = require('../../db/connection');
const accesses = require('./accesses');
const requests = require('./requests');
const notices = require('./notices');
const store = require('./store');
const factors = require('./factors');
const signIn = require('./cloudSignIn');
const { McpError } = require('./errors');
const { RANGES } = require('./cloudRange');
const { CLOUD } = require('../../utils/doors');
const logger = require('../../utils/logger');

const PATHS = Object.freeze(['/mcp/*', '/oauth/token', '/oauth/revoke', '/.well-known/oauth-protected-resource/mcp/*', '/.well-known/oauth-authorization-server/mcp/*']);
const ACME = Object.freeze(['/.well-known/acme-challenge/*']);
const NAME_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2,}[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/;
const db = () => getDb();

const row = () => db().prepare('SELECT * FROM mcp_cloud WHERE id = 1').get() || null;
/** The name while it is switched on, for the web server and for who may not take it. */
function name() { try { const r = row(); return r && r.on_at !== null && NAME_RE.test(r.domain) ? r.domain : null; } catch { return null; } }

// ─── The name ───

/** As somebody types or pastes it → the name alone, null when it is none. */
function clean(v) {
  if (typeof v !== 'string' || v.length > 300) return null;
  let s = v.trim().toLowerCase();
  for (const x of ['https://', 'http://']) if (s.startsWith(x)) s = s.slice(x.length);
  while (s.endsWith('/') || s.endsWith('.')) s = s.slice(0, -1);
  return NAME_RE.test(s) ? s : null;
}
/** The name GateControl itself has: its entry at the DNS provider is right. */
const management = () => { try { return new URL(require('../../../config/default').app.baseUrl).hostname.toLowerCase(); } catch { return null; } };
/** claude.<a domain of this server>. */
function suggestion() {
  const now = row();
  if (now) return now.domain;
  const bases = require('../domains').baseDomains();
  const own = management();
  const base = bases.find((b) => own && own.endsWith(`.${b}`)) || bases[0] || (own && own.split('.').length > 2 ? own.split('.').slice(1).join('.') : null);
  return base ? clean(`claude.${base}`) : null;
}
/** Is the name somebody's already? */
function taken(domain) {
  if (db().prepare('SELECT 1 FROM routes WHERE lower(domain) = ?').get(domain) || require('../hosts').usesName(domain)) return true;
  return !!require('../routeDomainPolicy').checkDomainPolicy(domain, { currentDomain: name(), skipBaseVerification: true }).error;
}
/** → { domain, ok, code } — code: invalid, taken, not_public, or what the DNS says (tlsGuard). */
async function check(given) {
  const domain = clean(given);
  if (!domain) return { domain: null, ok: false, code: 'invalid' };
  if (taken(domain)) return { domain, ok: false, code: 'taken' };
  let r;
  try { r = await require('../tlsGuard').preflight(domain); } catch (e) { logger.warn({ err: e.message }, 'mcp cloud: name not checked'); r = { ok: false, code: 'resolver_unreachable' }; }
  const ok = r.ok === true && r.code !== 'not_public';
  return { domain, ok, code: ok ? 'ok' : r.code };
}

// ─── A person ───

/** Her passkeys that count here, the only thing she can confirm with; and the ones that will (from). */
function passkeys(userId) {
  const meta = new Map(require('../adminPasskeys').list(userId).map((p) => [p.id, p]));
  return factors.list(userId).filter((f) => f.kind === 'passkey' && !f.blocked && meta.has(f.ref)).map((f) => ({
    id: f.ref, name: f.name, from: f.from === null ? null : new Date(f.from).toISOString(),
    // it may be on other devices as well, also on the one Claude works on
    synced: meta.get(f.ref).device_type === 'multiDevice' || meta.get(f.ref).backed_up === true,
  }));
}
const accessOf = (userId) => store.accesses().find((a) => accesses.isCloud(a) && a.owner_user_id === userId) || null;

const keyName = (a) => { const p = require('../adminPasskeys').list(a.owner_user_id).find((x) => x.id === a.passkey_id); return p ? p.name : null; };

/** For the page. Whoever looks sees her own address only, and only while it waits. */
function view({ userId, ip = null }, now = Date.now()) {
  const on = name();
  const link = on ? signIn.linkOf(userId) : null;
  return {
    licensed: accesses.licensed(), stopped: !!accesses.stopped(), on: !!on, elsewhere: (!on && accesses.onItsComputer(ip)) || accesses.cloudFrom(ip) !== null, overVpn: accesses.cloudFrom(ip), domain: on || suggestion(), passkeys: passkeys(userId), sections: require('./cloud').NAMES, needs: require('./stage').SEEN,
    waiting: link && link.until > now ? { address: `https://${on}/mcp/${link.path}`, until: new Date(link.until).toISOString(), secondsLeft: Math.ceil((link.until - now) / 1000) } : null,
    accesses: store.accesses().filter(accesses.isCloud).map((a) => ({ ...accesses.view(a, userId), passkey: keyName(a) })).sort((a, b) => Number(!!(b.owner && b.owner.self)) - Number(!!(a.owner && a.owner.self))),
  };
}

/** What she asks for, checked. → { domain, passkey, turnsOn, purpose } */
function wanted(body, who) {
  const b = body && typeof body === 'object' ? body : {};
  if (!accesses.admin(who.userId)) throw new McpError('not_yours');
  if (!accesses.licensed()) throw new McpError('license');
  if (accesses.stopped()) throw new McpError('stopped');
  const all = passkeys(who.userId);
  if (!all.length) throw new McpError('no_passkey');
  const key = all.find((p) => p.id === b.passkey);
  if (!key) throw new McpError('invalid', { field: 'passkey' });
  if (key.from !== null) throw new McpError('factor_new', { from: key.from, older: false });
  const on = name();
  // a door into the whole server: as „Wieder erlauben“
  if (!on && accesses.onItsComputer(who.ip)) throw new McpError('same_computer');
  const from = accesses.cloudFrom(who.ip); // also when it is on: a new connection, or a longer one
  if (from) throw new McpError('cloud_over_vpn', from);
  const domain = on || clean(b.domain);
  if (!domain) throw new McpError('name', { reason: 'invalid' });
  return { domain, passkey: key.id, turnsOn: !on, purpose: `mcp:cloud:open:${store.sha(store.canonical({ domain, passkey: key.id, turnsOn: !on }))}` };
}
async function usable(domain) { const c = await check(domain); if (!c.ok) throw new McpError('name', { reason: c.code }); }
async function begin(body, who) { const w = wanted(body, who); if (w.turnsOn) await usable(w.domain); return requests.begin(who, w.purpose, w.passkey); }

let turn = Promise.resolve(); // one change of the web server after the other
const inTurn = (fn) => { const p = turn.then(fn); turn = p.catch(() => {}); return p; };
async function open(body, who) {
  const { purpose } = wanted(body, who);
  await requests.confirmed(who, purpose, body.confirmation);
  return inTurn(async () => {
    const w = wanted(body, who);
    if (w.purpose !== purpose) throw new McpError('confirm_expired');
    if (w.turnsOn) await turnOn(w.domain, who);
    signIn.open(who.userId, w.passkey);
    notices.log('mcp_cloud_opened', 'Claude in the cloud may be connected for half an hour', { userId: who.userId, method: 'passkey' }, { ip: who.ip, severity: 'warning' });
    return view(who);
  });
}
async function turnOn(domain, who) {
  await usable(domain); // it may be another moment
  db().prepare('INSERT INTO mcp_cloud (id, domain, on_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET domain = excluded.domain, on_at = excluded.on_at').run(domain, Date.now());
  let served = false;
  try { served = (await require('../caddyConfig').syncToCaddy()) !== false; } catch (e) { logger.warn({ err: e.message }, 'mcp cloud: web server did not take the name'); }
  if (!served) {
    db().prepare('UPDATE mcp_cloud SET on_at = NULL WHERE id = 1').run();
    await require('../caddySync').syncUntilDone('Claude in the cloud: not switched on');
    throw new McpError('web_server');
  }
  notices.log('mcp_cloud_on', 'The way in for Claude in the cloud is switched on', { userId: who.userId, domain }, { ip: who.ip, severity: 'warning' });
}

/** She does not want to connect after all. */
function cancel(who) {
  if (accessOf(who.userId)) signIn.shut(who.userId); else signIn.close(who.userId);
  return view(who);
}

/** Every administrator, from anywhere, without a confirmation: for everybody, at once. The web server follows. */
async function off(who) {
  const was = name();
  db().prepare('UPDATE mcp_cloud SET on_at = NULL WHERE id = 1').run();
  signIn.stop();
  for (const a of store.accesses().filter(accesses.isCloud)) { store.setAccess(a.id, { enabled: false, areas: accesses.areasOf(a) }); requests.cancel('off', a.id); }
  if (was) {
    notices.log('mcp_cloud_off', 'The way in for Claude in the cloud is switched off', { userId: who.userId }, { ip: who.ip, severity: 'warning' });
    await inTurn(() => require('../caddySync').syncUntilDone('Claude in the cloud: switched off'));
  }
  return view(who);
}

// ─── The web server ───

/** What the web server says with every request there: that it is one, and the name as it is, however somebody spelled it. */
const says = (domain) => ({ [CLOUD]: ['1'], Host: [domain] });
/** Its entry for caddyConfig.js; only while it is on, so that the configuration is the one it always was while it is not. */
function site(proxy) {
  const nothing = { handler: 'static_response', status_code: 404 };
  return {
    listen: [':443', ':80'],
    routes: [
      { match: [{ path: [...ACME] }], handle: [] },
      { match: [{ protocol: 'https', remote_ip: { ranges: [...RANGES] }, path: [...PATHS] }], handle: [proxy] },
      { match: [{ not: [{ path: [...ACME] }] }], handle: [nothing] },
    ],
  };
}

module.exports = { PATHS, name, management, check, suggestion, passkeys, keyName, view, begin, open, cancel, off, says, site };
