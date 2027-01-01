'use strict';

// Web addresses (routes). What an address does is judged by how it is afterwards, not by the field that was sent.

const { getDb } = require('../../../../db/connection');
const config = require('../../../../../config/default');
const { McpError } = require('../../errors');
const names = require('../../names');
const logger = require('../../../../utils/logger');
const web = require('../../web');
const { same } = require('../../store');
const { routeState, isPublic, linesOf, whoOf, nameOf } = require('./webstate');
const served = require('./served');

// ─── Addresses for the computer of the access ───

const HOURS_MAX = 168;
/** Ways onto the computer itself: SSH, its screen (the agent manages both) and WireGuard. */
const RESERVED = [22, 3389, 5900, config.wireguard.port];
const HOURS_OPEN = 24; // on the internet nothing stays for ever by itself

/** What stands under this name now: nothing, or everything that decides who gets where. */
function placeOf(address, ctx) {
  const r = getDb().prepare('SELECT id FROM routes WHERE LOWER(domain) = ?').get(address);
  const p = getDb().prepare('SELECT name, allowed_ips FROM peers WHERE id = ?').get(ctx.access.peer_id);
  if (!p) throw new McpError('no_access');
  const w = web.openOf(ctx.access.id, address);
  return { route: r ? { id: r.id, ...routeState(r.id) } : null, mine: w ? (web.untouched(w) ? 'as_made' : 'changed') : null, computer: p.name, ip: String(p.allowed_ips).split(',')[0].trim().split('/')[0], domain: ctx.access.web_domain || null };
}
const addressIn = (p) => {
  const address = web.clean(p.address);
  if (!address) throw new McpError('params', { field: 'address', reason: 'invalid' });
  return { ...p, address };
};
const twoWays = (d) => { const u = require('node:url').domainToUnicode(d); return u && u !== d ? `${u} (${d})` : d; };

/** The address of routes.create; `row` is where it is written down. */
async function made(p, now, ctx, row) {
  const open = p.visible === 'internet';
  const publish = require('../../../assistant/plans/actions/publish');
  let r;
  try { r = await ctx.call('POST /routes', { body: { domain: p.address, peer_id: ctx.access.peer_id, target_port: p.port, route_type: 'http', https_enabled: true, backend_https: p.https, external_enabled: open && !p.login, description: `${web.NOTE}${now.computer})` } }); } catch (e) { if (!e.finished) web.forget(row); throw e; }
  const id = r.route.id;
  web.link(row, id);
  web.seal(id);
  if (p.login) {
    // closed until the login is there and seen to hold (assistant/plans/actions/publish.js does the same for its plans)
    const accesses = require('../../accesses');
    const may = () => { if (accesses.problemOf(require('../../store').access(ctx.access.id))) throw new McpError('no_access'); };
    try { await publish.guard(id, { email: web.loginEmail(ctx.userId), env: { may }, note: () => {}, mine: () => ({ ...routeState(id), login: null }) }); } catch (e) {
      // over from now on, whatever comes next: not served again, and every round tries to remove it
      web.due(row);
      try { await require('../../../routes').remove(id); web.closed(row); } catch (x) {
        logger.error({ err: x.message, routeId: id }, 'mcp: web address without a login that holds not removed yet');
        throw new McpError('not_closed');
      }
      throw e.code === 'publish_cert' ? new McpError('no_certificate') : new McpError('login_not_held');
    }
  }
  web.seal(id);
  const ends = web.mine(id).ends_at;
  await served(); // it stays, with its end, and GateControl goes on trying
  return { id, url: `https://${p.address}`, visible: p.visible, login: p.login, ...(r.tls ? { certificate: r.tls.state } : {}), ends_at: ends ? new Date(ends).toISOString() : null };
}

module.exports = {
  'routes.create': {
    route: 'POST /routes', partial: true, area: 'vpn_own', effect: 'vpn_own', always: false, why: 'Only for the computer Claude works on, only in the VPN and only below the domain the person set for it; on the internet it always asks.',
    de: 'Webadresse für diesen Rechner anlegen', en: 'Make a web address for this computer',
    params: {
      address: { type: 'text', max: 253, say: 'Full name, for example "vorschau.werkstatt.example.com"; gc_status says below which domain it works without asking' },
      port: { type: 'int', min: 1, max: 65535, say: 'Port on this computer the program listens on; it has to listen on the VPN address, not only on localhost' },
      visible: { type: 'choice', of: ['vpn', 'internet'], say: 'vpn: only devices of the VPN; internet: everybody, the person confirms it' },
      login: { type: 'boolean', optional: true, say: 'Only with visible=internet: a code by mail to the person in front of it' },
      https: { type: 'boolean', optional: true, say: 'true when the program itself speaks https' },
      hours: { type: 'int', min: 1, max: HOURS_MAX, optional: true, say: `Closes by itself after so many hours. Without it: ${HOURS_OPEN} on the internet, in the VPN until it is closed` },
    },
    clean(p) {
      const r = addressIn(p);
      if (RESERVED.includes(r.port)) throw new McpError('params', { field: 'port', reason: 'reserved' });
      if (r.login && r.visible !== 'internet') throw new McpError('params', { field: 'login', reason: 'only_internet' });
      if (r.visible === 'internet' && !r.hours) r.hours = HOURS_OPEN;
      return { address: r.address, port: r.port, visible: r.visible, login: r.login === true, https: r.https === true, ...(r.hours ? { hours: r.hours } : {}) };
    },
    state: (p, ctx) => placeOf(p.address, ctx),
    plan(p, now, ctx) {
      const no = (reason) => new McpError('params', { field: 'address', reason });
      if (now.route) throw no(require('../../accesses').areasOf(ctx.access).read === 'off' ? 'not_possible' : 'taken');
      const policy = require('../../../routeDomainPolicy').checkDomainPolicy(p.address);
      if (policy.error) throw no(policy.error);
      const open = p.visible === 'internet';
      if (open && policy.internalOnly) throw no('only_vpn');
      const email = p.login ? web.loginEmail(ctx.userId) : null;
      if (p.login && !email) throw new McpError('params', { field: 'login', reason: 'not_possible' });
      const own = web.under(p.address, now.domain);
      const room = web.room(ctx.access.id, p.address);
      const known = !open && web.wasOthers(p.address);
      const odd = !open && own && !web.plain(p.address, now.domain) && web.listed(p.address);
      return {
        target: `address:${p.address}`, effect: open ? 'outward' : 'vpn_own', single: open, always: !open && !(own && room && !known && !odd),
        did: [open ? 'web_made_open' : 'web_made', { address: twoWays(p.address) }],
        lines: [['address', twoWays(p.address)], ['leads_to', { device: names.deviceOf(ctx.access.peer_id), rest: `${now.ip}:${p.port}` }], ['who', { word: open ? 'who_internet' : 'who_vpn' }],
          ...(open ? [email ? ['login', { word: 'login_mail', to: email }] : ['login', { word: 'login_none' }, 'warn']] : []), ['ends', p.hours ? { word: p.hours === 1 ? 'hour' : 'hours', n: p.hours } : { word: 'never' }]],
        warnings: [...(open && !email ? ['open_to_all'] : []), ...(web.listed(p.address) ? ['name_listed'] : []), ...(!open && !own ? ['not_own_domain'] : []), ...(known ? ['name_was_other'] : []), ...(odd ? ['name_not_plain'] : []), ...(room ? [] : ['many'])],
        undo: { function: 'routes.close', params: { address: p.address } },
      };
    },
    isOver: (p, accessId) => !web.openOf(accessId, p.address),
    reached: (p, now) => !!now.mine && now.route.external === (p.visible === 'internet' && !p.login) && now.route.targets.length === 1 && now.route.targets[0].at === `${now.ip}:${p.port}`,
    slow: (p) => p.visible === 'internet',
    behindSignIn: (p) => (p.visible === 'internet' && !p.login ? { ...p, login: true } : null),
    async run(p, now, ctx) {
      const open = p.visible === 'internet';
      const publish = require('../../../assistant/plans/actions/publish');
      // its name has to lead here before anybody is told an address
      if (open) { try { await publish.reachable(p.address); } catch { throw new McpError('name_leads_elsewhere'); } }
      const row = web.begin({ accessId: ctx.access.id, domain: p.address, targetIp: now.ip, port: p.port, https: p.https, internet: open, login: p.login, hours: p.hours });
      const done = web.busyWith(row);
      let late = null;
      try { return await made(p, now, ctx, row); } catch (e) { late = e.finished || null; throw e; } finally { if (late) late.then(done); else done(); }
    },
  },
  'routes.close': {
    route: 'DELETE /routes/:id', area: 'vpn_own', effect: 'vpn_own', always: false, deletes: true, why: 'Only addresses Claude itself made for this computer; closing one takes nothing from anybody else.',
    de: 'Eigene Webadresse schließen', en: 'Close a web address of its own',
    params: { address: { type: 'text', max: 253, say: 'Full name of an address made with routes.create' } },
    clean: addressIn,
    state: (p, ctx) => placeOf(p.address, ctx),
    plan(p, now, ctx) {
      const w = now.route && web.openOf(ctx.access.id, p.address);
      if (!w) throw new McpError('not_own');
      const left = w.ends_at ? Math.max(1, Math.ceil((w.ends_at - Date.now()) / 3600000)) : null;
      return {
        target: `address:${p.address}`, did: ['web_closed', { address: twoWays(p.address) }],
        lines: [['address', twoWays(p.address)], ...linesOf(now.route).slice(1), ...whoOf(now.route)],
        // what the person made of it is not Claude's to throw away, and making it anew would not bring it back
        always: now.mine !== 'as_made', warnings: now.mine === 'as_made' ? [] : ['changed_by_person'],
        undo: now.mine !== 'as_made' ? null : { function: 'routes.create', params: { address: p.address, port: w.port, visible: w.internet ? 'internet' : 'vpn', ...(w.login ? { login: true } : {}), ...(w.https ? { https: true } : {}), ...(left ? { hours: Math.min(left, HOURS_MAX) } : {}) } },
      };
    },
    reached: (p, now) => !now.route,
    async run(p, now, ctx) {
      const w = web.openOf(ctx.access.id, p.address);
      if (!w) throw new McpError('not_own');
      await ctx.call('DELETE /routes/:id', { params: { id: w.route_id } });
      web.closed(w.id);
      await served();
      return { closed: p.address };
    },
  },
  'routes.switch': {
    route: 'POST /routes/bulk', partial: true, area: 'outward', effect: 'change', timed: 'Only an address this access made for its own computer, in the VPN, as Claude left it.',
    de: 'Webadresse ein- oder ausschalten', en: 'Switch a web address on or off',
    params: { id: { type: 'id', say: 'Number of the route from routes.list' }, on: { type: 'boolean', say: 'true: on, false: off' } },
    state: ({ id }) => routeState(id),
    plan(p, now, ctx) {
      if (now.managed) throw new McpError('managed', { by: 'CON10ER' });
      if (now.enabled === p.on) throw new McpError('no_change');
      // the person confirms, and takes back, over the very address that would be gone
      const ways = require('../../../assistant/plans/actions/routes');
      if (!p.on && ways.carriesUs(ways.row(p.id), {})) throw new McpError('own_way');
      const next = { ...now, enabled: p.on };
      const open = isPublic(next);
      const w = web.mine(p.id);
      const to = now.targets.length === 1 && !now.mirrors.length ? now.targets[0].device : null;
      return {
        timed: !!w && w.access_id === ctx.access.id && web.untouched(w) && !now.external && to === ctx.access.peer_id,
        target: `route:${p.id}`, claims: now.domain ? [`address:${now.domain.toLowerCase()}`] : [], effect: open ? 'outward' : 'change', single: open, // the same place by its other name
        did: [p.on ? (open ? 'web_opened' : 'web_on') : 'web_off', { address: nameOf(now) }],
        lines: [...linesOf(now), ...(p.on ? [...whoOf(now), ['login', { word: `login_${now.login || 'none'}` }, ...(open && !now.login ? ['warn'] : [])]] : [])],
        warnings: open && !now.login && now.access === 'internet' ? ['open_to_all'] : [],
        undo: { function: 'routes.switch', params: { id: p.id, on: now.enabled } },
      };
    },
    // `sum` moves with it: everything the page names besides has to be as it was
    reached: (p, now, before) => now.enabled === p.on && same({ ...now, sum: 0 }, { ...before, enabled: p.on, sum: 0 }),
    async run(p, now, ctx) {
      const w = web.mine(p.id);
      const own = !!w && web.untouched(w);
      const b = await ctx.call('POST /routes/bulk', { body: { ids: [p.id], set: { enabled: p.on } } });
      if (own) web.seal(p.id);
      await served();
      return { changed: b.changed };
    },
  },
};
