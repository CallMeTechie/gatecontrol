'use strict';

// Out to the internet, only with a login in front (docs/feature-ki-assistent-einrichten.md „Paket 4“).
// Made only from a card a person filled in.
//
//   host_create_login   { zone, sub, lan, port, email }   a new web address
//   host_publish        { route, email | null }            one that is there and only for the VPN; null: it keeps the login it has
//
// Always in this order: closed, the login, the look whether it holds, and only then open; and once more a look. Whatever goes
// wrong on the way: closed first, then the rest. No way in here opens an address whose login was not seen to hold.

const { TIMES, poll, texts, ok, open, readable } = require('./common');
const { PlanError } = require('../errors');
const { make } = require('../text');
const { getDb } = require('../../../../db/connection');
const { validateEmail } = require('../../../../utils/validate');
const webhosts = require('./webhosts');
const routes = require('./routes');
const place = require('./place');
const login = require('./loginGate');
const { hold, isHeld, isClosing } = require('../../../routeHold');

const DNS_MS = 8000;
const SESSION_MS = 86400000;

const service = () => ({ routes: require('../../../routes'), auth: require('../../../routeAuth'), tls: require('../../../tlsGuard') });
const sync = () => require('../../../caddyConfig').syncToCaddy();

/** Why a login by e-mail code cannot be had at all: 'mail' | 'license' | null */
function missing() {
  if (!require('../../../license').hasFeature('route_auth')) return 'license';
  return require('../../../email').isSmtpConfigured() ? null : 'mail';
}
/** An address a code can go to, null for anything else. */
function address(v) {
  const s = String(v || '').trim();
  return s && s.length <= 254 && !/[\s\p{C}]/u.test(s) && !validateEmail(s) ? s : null;
}
function need(email) {
  if (!require('../../../license').hasFeature('route_auth')) throw new PlanError('license');
  // a login that is there may need the mail as well, but it is not ours to judge
  if (email !== null && missing()) throw new PlanError('publish_mail');
  if (email !== null && address(email) !== email) throw new PlanError('bad_input');
}
/** Its name has to lead here from outside: without that there is neither a certificate nor a way in. */
async function reachable(domain) {
  const dns = await place.within(service().tls.preflight(domain).catch(() => null), DNS_MS, null);
  if (!dns || !dns.ok || dns.code === 'not_public') throw new PlanError('publish_dns', { domain });
}

async function setExternal(routeId, on) { await service().routes.bulkUpdate({ ids: [routeId], set: { external_enabled: on } }); }
const notClosed = () => Object.assign(new PlanError('publish_not_closed'), { unsure: true });
/**
 * Closed, and seen to be: every way to it asks for an address of the VPN. opened: this step tried to open it — then only what
 * the web server says it runs counts. It may have loaded although GateControl heard nothing, and a reload may not have
 * happened at all without an error (syncToCaddy: false). Else publish_not_closed, and the login stays in front.
 */
async function shut(routeId, { opened = true } = {}) {
  const stored = !!(getDb().prepare('SELECT external_enabled AS e FROM routes WHERE id = ?').get(routeId) || {}).e;
  // written as open already, even when nobody got to note it
  const strict = opened || stored;
  const fail = () => {
    // whatever became of the reload: what is stored from now on is „nur im VPN“, so that no later one opens it again
    getDb().prepare('UPDATE routes SET external_enabled = 0 WHERE id = ?').run(routeId);
    return notClosed();
  };
  try {
    if (stored) await setExternal(routeId, false);
    // the stored state may say closed already while the web server runs the open one
    if (strict && (await sync()) === false) throw notClosed();
  } catch { throw fail(); }
  let live = null;
  try { live = await require('../../../caddyConfig').caddyApi('/config/'); } catch { live = null; }
  const read = !!(live && live.apps);
  if (read ? webhosts.gateOf(live, routeId) === 'open' : strict) throw fail();
}

/**
 * The login, the look, and open. note(x): what was made, at once. mine(): is everything as this step left it? Asked in one
 * go with the write that opens.
 */
const guard = (routeId, x) => hold(routeId, () => guarded(routeId, x));
async function guarded(routeId, { email, env, note, mine }) {
  if (email !== null) {
    await service().auth.createOrUpdateAuth(routeId, { auth_type: 'email_code', two_factor_enabled: false, two_factor_method: null, email, session_max_age: SESSION_MS, app_login: false });
    note({ login: true });
    await sync();
  }
  const x = login.row(routeId);
  // the emergency stop ends this wait as well
  const issued = await poll(() => { env.may(); const l = service().tls.statusFor(x.names); return l.every((s) => s && s.state === 'issued') ? 'yes' : (l.some((s) => s && ['failed', 'paused'].includes(s.state)) ? 'no' : null); }, TIMES.certMs);
  if (issued !== 'yes') throw new PlanError('publish_cert', { domain: x.r.domain });
  const before = mine();
  await login.check(routeId, { open: false, email });
  // from here to the write nothing waits
  env.may();
  if (JSON.stringify(mine()) !== JSON.stringify(before) || !login.stored(login.row(routeId), email)) throw new PlanError('changed');
  note({ opened: true });
  try { await setExternal(routeId, true); } catch (e) { await shut(routeId); throw e; }
  await stillHeld(routeId, email);
}

/** Open now: does the login hold? If not, it is closed again before anything else happens. Whoever calls holds the route. */
async function stillHeld(routeId, email) {
  try { await login.check(routeId, { open: true, email }); } catch (e) { await shut(routeId); throw e; }
}

/** Where a route leads and whether something answers there: { answers: true | false | null (the gateway could not be asked), port, gateway } */
async function answers(r, again) {
  if (r.target_kind !== 'gateway') return { answers: (await require('../../../monitor').checkTcp(r.target_ip, r.target_port)).up, port: r.target_port };
  const target = r.target_pool_id ? { kind: 'pool', pool_id: r.target_pool_id } : { kind: 'gateway', peer_id: r.target_peer_id };
  return { answers: await place.probe(target, r.target_lan_host, r.target_lan_port, { again }), port: r.target_lan_port, gateway: place.nameOf(target) };
}
/** Open and guarded? What is missing beyond that is said, not hidden. */
async function verify(routeId, again = false) {
  const { r } = login.row(routeId);
  const a = await answers(r, again);
  if (a.answers) return ok('publish', { domain: r.domain });
  return open(a.answers === null ? 'publish_gateway' : 'publish_port', { domain: r.domain, port: a.port, gateway: a.gateway });
}
/** „Erneut prüfen“ never opens anything; an address whose login does not hold any more is closed. */
async function again(routeId, email) {
  await hold(routeId, () => stillHeld(routeId, email));
  return verify(routeId, true);
}
/** Open right now with nothing in front? Then a refusal to take it back says so. → its name | null */
function exposed(routeId) {
  const x = routeId ? login.row(routeId) : null;
  return x && x.r.enabled === 1 && x.r.external_enabled === 1 && !routes.read({ route: routeId }).guarded ? x.r.domain : null;
}

/** The stored state is „nur im VPN“ already: loaded, and seen to be served like that. The route is not held for it. */
async function servedClosed(routeId) {
  if ((await sync()) === false) throw notClosed();
  const live = await require('../../../caddyConfig').caddyApi('/config/');
  if (!live || !live.apps || webhosts.gateOf(live, routeId) === 'open') throw notClosed();
}
/**
 * The step could not see it closed: once more (plans/closing.js). → 'back' closed and the rest taken back | 'closed' closed, but
 * somebody changed something since, the rest stays | 'changed' a person opened it again; throws while it is not seen.
 * As long as the web server is silent nobody has to wait for this: the route is held only once there is something to take back.
 */
async function closeAgain(action, p, applied, stand) {
  const reopened = () => { const x = login.row(applied.route); return !!x && x.r.external_enabled === 1; };
  if (reopened()) return 'changed';
  await servedClosed(applied.route); // deleted by hand: the web server still has to hear of it
  // from here to the hold nothing waits
  if (reopened()) return 'changed';
  if (!login.row(applied.route) || (applied.closing && JSON.stringify(action.print(p)) !== JSON.stringify(applied.closing.print))) return 'closed';
  try { await action.undo(p, stand, { ...applied, opened: false }); } catch (e) { if (e.code === 'publish_others') return 'closed'; throw e; }
  return 'back';
}

// ─── A new one ──────────────────────────────────

const routeOfHost = (h) => (h ? getDb().prepare('SELECT * FROM routes WHERE bundle_id = ? ORDER BY id LIMIT 1').get(h.id) : null);
const holds = (r, email) => r.external_enabled === 0 || login.stored(login.row(r.id), email);

const create = {
  id: 'host_create_login', area: 'publish', needs: ['hosts'], risk: 'medium', reversible: 'yes', readArea: 'domains',
  card: true, confirm: 'always', notes: true, publishes: (p) => webhosts.fqdnOf(p), hint: '', input: {},
  resolve() { throw new PlanError('bad_input'); },
  async prepare(p, env) {
    need(p.email);
    const { target, fqdn } = webhosts.check(p, env);
    const [own, port] = await Promise.all([place.checkNames(p.lan, env), place.probe(target, p.lan, p.port), reachable(fqdn)]);
    const v = { domain: fqdn, gateway: place.nameOf(target), lan: p.lan, port: p.port, email: p.email, how: { t: `assistant.plan.host.${webhosts.TLS_PORTS.includes(p.port) ? 'https' : 'http'}` } };
    return { key: `host:${fqdn}`, texts: texts('host_create_login', v, { warnings: [['publish', v], readable(fqdn), !own.known && ['host_own_unknown', v], port === false && ['host_port_silent', v], port === null && ['host_port_unknown', v]] }) };
  },
  read: webhosts.read,
  mark: webhosts.mark,
  async apply(p, env) {
    const made = {};
    const note = (x) => env.note({ ...Object.assign(made, x) });
    await require('../../../hosts').create(p.zone, webhosts.input(p), { beforeWrite: () => { env.still(); webhosts.check(p, env); }, onCreated: (id) => note({ host: id }), plain: true });
    const r = routeOfHost(webhosts.hostRow(p));
    if (!r || r.external_enabled !== 0) throw new PlanError('publish_unchecked');
    note({ route: r.id });
    await guard(r.id, { email: p.email, env, note, mine: () => webhosts.mark(p) });
    return { ...made };
  },
  // on the way it is closed, at the end it has its login: anything else is not what this step made
  reached(p, s, { applied }) {
    if (!s.host || !applied || applied.host !== s.host.id) return false;
    const r = routeOfHost(webhosts.hostRow(p));
    return !!r && r.route_type !== 'l4' && r.target_lan_host === p.lan && Number(r.target_lan_port) === p.port && holds(r, p.email);
  },
  verify: (_p, applied) => verify(applied.route),
  recheck: (p, applied) => again(applied.route, p.email),
  link: (p) => `https://${webhosts.fqdnOf(p)}/`,
  async undo(p, _before, applied) {
    const h = webhosts.hostRow(p);
    if (!h || !applied || applied.host !== h.id) throw new PlanError('changed');
    const entries = () => getDb().prepare('SELECT id FROM routes WHERE bundle_id = ? ORDER BY id').all(h.id).map((r) => r.id);
    // the host goes only with the one entry this step made: whatever else is in it, a person put there
    const remove = (mine) => { if (entries().some((id) => id !== mine)) throw new PlanError('publish_others'); return require('../../../hosts').remove(h.id); };
    const mine = applied.route || entries()[0];
    if (!entries().includes(mine)) return remove(null);
    return hold(mine, async () => { await shut(mine, { opened: !!applied.opened }); await remove(mine); });
  },
  exposed: (_p, applied) => exposed(applied && applied.route),
  held: (_p, applied) => !!applied && isHeld(applied.route),
  print: webhosts.mark,
  closeAgain(p, applied, stand) { return closeAgain(this, p, applied, stand); },
  undone: () => make('assistant.plan.ok.publish_undone'),
};

// ─── One that is there ──────────────────────────

const links = (id) => getDb().prepare("SELECT COUNT(*) AS n FROM route_auth_share_links WHERE route_id = ? AND revoked_at IS NULL AND datetime(expires_at) > datetime('now')").get(id).n;
/** Sessions of the login that are valid now → { n, days: how long the longest still is } */
function sessions(id) {
  const r = getDb().prepare("SELECT COUNT(*) AS n, MAX(julianday(expires_at) - julianday('now')) AS d FROM route_auth_sessions WHERE route_id = ? AND two_factor_pending = 0 AND datetime(expires_at) > datetime('now')").get(id);
  return { sessions: r.n, days: Math.max(1, Math.ceil(r.d || 0)) };
}
const others = (r) => (r.bundle_id ? getDb().prepare('SELECT COUNT(*) AS n FROM routes WHERE bundle_id = ? AND id <> ? AND enabled = 1').get(r.bundle_id, r.id).n : 0);

/** The web address of this name as a person would mean it → route id; throws. */
function find(domain) {
  const l = getDb().prepare('SELECT id, route_type FROM routes WHERE LOWER(domain) = ? ORDER BY id').all(domain);
  const web = l.filter((r) => r.route_type !== 'l4');
  if (web.length !== 1) throw new PlanError(l.length && !web.length ? 'publish_kind' : (web.length ? 'route_two' : 'publish_none'), { domain });
  return web[0].id;
}
/** Has it a login that stays? */
const keeps = (id) => !!login.loginOf(login.row(id));

/** Everything that needs no waiting. */
function may(p, env) {
  const x = login.row(p.route);
  if (!x) throw new PlanError('gone');
  const { r } = x;
  const v = { domain: r.domain };
  if (r.route_type === 'l4') throw new PlanError('publish_kind', v);
  if (require('../../../routeOwnership').isManaged(r)) throw new PlanError('route_managed');
  if (routes.carriesUs(routes.row(p.route), env)) throw new PlanError('publish_own');
  if (r.enabled !== 1) throw new PlanError('publish_off', v);
  if (isClosing(r.id)) throw new PlanError('publish_not_closed');
  if (r.external_enabled !== 0) throw new PlanError('already');
  if (r.acl_enabled) throw new PlanError('publish_acl', v);
  if (r.basic_auth_enabled) throw new PlanError('publish_basic', v);
  if (x.login && x.login.auth_type === 'share') throw new PlanError('publish_share', v);
  if (!r.https_enabled) throw new PlanError('publish_plain', v);
  // the plan says which login it will be: the one that is there, or the new one
  if (!!login.loginOf(x) !== (p.email === null)) throw new PlanError('changed');
  need(p.email);
  return x;
}

const publish = {
  id: 'host_publish', area: 'publish', risk: 'medium', reversible: 'yes', readArea: 'domains',
  card: true, confirm: 'always', notes: true, publishes: (p) => { const x = login.row(p.route); return x ? x.r.domain : null; }, hint: '', input: {},
  resolve() { throw new PlanError('bad_input'); },
  async prepare(p, env) {
    const x = may(p, env);
    const [a] = await Promise.all([answers(x.r), reachable(x.r.domain)]);
    const l = login.loginOf(x);
    const v = { port: a.port, domain: x.r.domain, email: p.email || '', login: l ? { t: `assistant.plan.login.${l.auth_type}` } : '', n: links(p.route), ...sessions(p.route) };
    const t = texts('host_publish', v, { warnings: [['publish', v], readable(x.r.domain), !l && 'publish_vpn_too', !l && 'publish_apps', v.n > 0 && ['publish_links', v], l && v.sessions > 0 && ['publish_sessions', v], others(x.r) > 0 && 'publish_other', a.answers === false && ['host_port_silent', v], a.answers === null && ['host_port_unknown', v]] });
    if (l) { t.before = make('assistant.plan.act.host_publish.before_kept', v); t.after = make('assistant.plan.act.host_publish.after_kept', v); }
    return { key: `route:${p.route}`, texts: t };
  },
  read: ({ route }) => { const s = routes.read({ route }); const x = login.row(route); return { ...s, login: keeps(route), names: x.names, session: x.login ? [x.login.app_login, x.login.session_max_age] : null }; },
  async apply(p, env) {
    const made = {};
    const note = (x) => env.note({ ...Object.assign(made, x) });
    env.still();
    may(p, env);
    note({ route: p.route });
    await guard(p.route, { email: p.email, env, note, mine: () => routes.read({ route: p.route }) });
    return { ...made };
  },
  reached: (p, s, { applied }) => !!applied && applied.route === p.route && s.on && holds({ id: p.route, external_enabled: s.external ? 1 : 0 }, p.email),
  verify: (p) => verify(p.route),
  recheck: (p) => again(p.route, p.email),
  link: (p) => { const x = login.row(p.route); return x ? `https://${x.r.domain}/` : null; },
  async undo(p, _before, applied) {
    if (!applied || applied.route !== p.route) throw new PlanError('changed');
    await hold(p.route, async () => {
      await shut(p.route, { opened: !!applied.opened });
      // only the one this step set, and only now that nobody from outside gets there
      if (applied.login) { service().auth.deleteAuth(p.route); await sync(); }
    });
  },
  exposed: (p) => exposed(p.route),
  held: (p) => isHeld(p.route),
  print(p) { return this.read(p); },
  closeAgain(p, applied, stand) { return closeAgain(this, p, applied, stand); },
  undone: () => make('assistant.plan.ok.publish_undone'),
};

module.exports = [create, publish];
Object.assign(module.exports, { guard, need, reachable, missing, address, find, keeps });
