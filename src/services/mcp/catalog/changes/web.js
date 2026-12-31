'use strict';

// Web addresses (routes). What an address does is judged by how it is afterwards, not by the field that was sent.

const { getDb } = require('../../../../db/connection');
const { McpError } = require('../../errors');
const web = require('../../web');

const flag = (v) => v === 1 || v === true;

/** Everything of a route that decides who gets where: when one of it changes, the request is no longer what was shown. */
function routeState(id) {
  const r = getDb().prepare('SELECT * FROM routes WHERE id = ?').get(id);
  if (!r) throw new McpError('not_found', { field: 'id' });
  const guard = require('../../../routeGuard');
  const login = getDb().prepare('SELECT auth_type, two_factor_enabled FROM route_auth WHERE route_id = ?').get(id);
  const target = r.target_kind === 'gateway' ? [r.target_lan_host, r.target_lan_port || r.target_port] : [r.target_ip, r.target_port];
  const via = r.target_kind === 'gateway' ? r.target_peer_id : r.peer_id;
  const device = via ? getDb().prepare('SELECT name FROM peers WHERE id = ?').get(via) : null;
  return {
    domain: r.domain || null, port: r.route_type === 'l4' ? r.l4_listen_port : null, enabled: flag(r.enabled), managed: r.managed_by || null,
    access: guard.accessOf(r), external: flag(r.external_enabled), login: (guard.authOf(r, login) || { kind: null }).kind, device: device ? device.name : null, target: `${target[0] || '–'}:${target[1] || '–'}`,
  };
}
/** Can somebody without the VPN reach it? A list of devices does not count: whether it holds is not judged here. */
const isPublic = (s) => s.enabled && s.external;
const shown = (v) => require('./index').shown(v);
const puny = (d) => { try { return new URL(`http://${d}`).hostname; } catch { return d; } };
function linesOf(s) {
  const address = s.domain ? (puny(s.domain) === s.domain ? s.domain : `${s.domain} (${puny(s.domain)})`) : `Port ${s.port}`;
  return [['address', address], ['leads_to', s.device ? `${s.device}, ${s.target}` : s.target]];
}

// ─── Addresses for the computer of the access ───

const HOURS_MAX = 168;
const HOURS_OPEN = 24; // on the internet nothing stays for ever by itself

/** What stands under this name now: nothing, or everything that decides who gets where. */
function placeOf(address, ctx) {
  const r = getDb().prepare('SELECT id FROM routes WHERE LOWER(domain) = ?').get(address);
  const p = getDb().prepare('SELECT name, allowed_ips FROM peers WHERE id = ?').get(ctx.access.peer_id);
  if (!p) throw new McpError('no_access');
  return { route: r ? { id: r.id, ...routeState(r.id) } : null, mine: !!web.openOf(ctx.access.id, address), computer: p.name, ip: String(p.allowed_ips).split(',')[0].trim().split('/')[0], domain: ctx.access.web_domain || null };
}
const addressIn = (p) => {
  const address = web.clean(p.address);
  if (!address) throw new McpError('params', { field: 'address', reason: 'invalid' });
  return { ...p, address };
};
const twoWays = (d) => { const u = require('node:url').domainToUnicode(d); return u && u !== d ? `${u} (${d})` : d; };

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
      if (r.login && r.visible !== 'internet') throw new McpError('params', { field: 'login', reason: 'only_internet' });
      if (r.visible === 'internet' && !r.hours) r.hours = HOURS_OPEN;
      return { address: r.address, port: r.port, visible: r.visible, login: r.login === true, https: r.https === true, ...(r.hours ? { hours: r.hours } : {}) };
    },
    state: (p, ctx) => placeOf(p.address, ctx),
    plan(p, now, ctx) {
      const no = (reason) => new McpError('params', { field: 'address', reason });
      if (now.route) throw no('taken');
      const policy = require('../../../routeDomainPolicy').checkDomainPolicy(p.address);
      if (policy.error) throw no(policy.error);
      const open = p.visible === 'internet';
      if (open && policy.internalOnly) throw no('only_vpn');
      const email = p.login ? web.loginEmail(ctx.userId) : null;
      if (p.login && !email) throw new McpError('params', { field: 'login', reason: 'not_possible' });
      const own = web.under(p.address, now.domain);
      const room = web.room(ctx.access.id, p.address);
      return {
        target: `address:${p.address}`, effect: open ? 'outward' : 'vpn_own', always: !open && !(own && room),
        did: [open ? 'web_made_open' : 'web_made', { address: twoWays(p.address) }],
        lines: [['address', twoWays(p.address)], ['leads_to', `${now.computer}, ${now.ip}:${p.port}`], ['who', { word: open ? 'who_internet' : 'who_vpn' }],
          ...(open ? [email ? ['login', { word: 'login_mail', to: shown(email) }] : ['login', { word: 'login_none' }, 'warn']] : []), ['ends', p.hours ? { word: p.hours === 1 ? 'hour' : 'hours', n: p.hours } : { word: 'never' }]],
        warnings: [...(open && !email ? ['open_to_all'] : []), ...(web.listed(p.address) ? ['name_listed'] : []), ...(!open && !own ? ['not_own_domain'] : []), ...(room ? [] : ['many'])],
        undo: { function: 'routes.close', params: { address: p.address } },
      };
    },
    withLogin: (p) => (p.visible === 'internet' && !p.login ? { ...p, login: true } : null),
    async run(p, now, ctx) {
      const open = p.visible === 'internet';
      const publish = require('../../../assistant/plans/actions/publish');
      // its name has to lead here before anybody is told an address
      if (open) { try { await publish.reachable(p.address); } catch { throw new McpError('name_leads_elsewhere'); } }
      const made = await ctx.call('POST /routes', { body: { domain: p.address, peer_id: ctx.access.peer_id, target_port: p.port, route_type: 'http', https_enabled: true, backend_https: p.https, external_enabled: open && !p.login, description: `Claude Code (${now.computer})` } });
      const id = made.route.id;
      web.add({ accessId: ctx.access.id, routeId: id, domain: p.address, targetIp: made.route.target_ip, port: p.port, https: p.https, internet: open, login: p.login, hours: p.hours });
      if (p.login) {
        // closed until the login is there and seen to hold (assistant/plans/actions/publish.js does the same for its plans)
        const accesses = require('../../accesses');
        const may = () => { if (accesses.problemOf(require('../../store').access(ctx.access.id))) throw new McpError('no_access'); };
        try { await publish.guard(id, { email: web.loginEmail(ctx.userId), env: { may }, note: () => {}, mine: () => ({ ...routeState(id), login: null }) }); } catch (e) {
          await require('../../../routes').remove(id);
          web.closed(web.mine(id).id);
          throw e.code === 'publish_cert' ? new McpError('no_certificate') : new McpError('login_not_held');
        }
      }
      const ends = web.mine(id).ends_at;
      return { id, url: `https://${p.address}`, visible: p.visible, login: p.login, ...(made.tls ? { certificate: made.tls.state } : {}), ends_at: ends ? new Date(ends).toISOString() : null };
    },
  },
  'routes.close': {
    route: 'DELETE /routes/:id', partial: true, area: 'vpn_own', effect: 'vpn_own', always: false, deletes: true, why: 'Only addresses Claude itself made for this computer; closing one takes nothing from anybody else.',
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
        lines: [['address', twoWays(p.address)], ['leads_to', `${now.computer}, ${now.ip}:${w.port}`], ['who', { word: `who_${now.route.access}` }]],
        undo: { function: 'routes.create', params: { address: p.address, port: w.port, visible: w.internet ? 'internet' : 'vpn', ...(w.login ? { login: true } : {}), ...(w.https ? { https: true } : {}), ...(left ? { hours: Math.min(left, HOURS_MAX) } : {}) } },
      };
    },
    async run(p, now, ctx) {
      const w = web.openOf(ctx.access.id, p.address);
      if (!w) throw new McpError('not_own');
      await ctx.call('DELETE /routes/:id', { params: { id: w.route_id } });
      web.closed(w.id);
      return { closed: p.address };
    },
  },
  'routes.switch': {
    route: 'POST /routes/bulk', partial: true, area: 'outward', effect: 'change', always: false, why: 'On and off is everyday work and taken back at once; on for everybody counts as opening to the internet.',
    de: 'Webadresse ein- oder ausschalten', en: 'Switch a web address on or off',
    params: { id: { type: 'id', say: 'Number of the route from routes.list' }, on: { type: 'boolean', say: 'true: on, false: off' } },
    state: ({ id }) => routeState(id),
    plan(p, now) {
      if (now.managed) throw new McpError('managed', { by: 'CON10ER' });
      if (now.enabled === p.on) throw new McpError('no_change');
      const next = { ...now, enabled: p.on };
      const open = isPublic(next);
      return {
        target: `route:${p.id}`, effect: open ? 'outward' : 'change',
        did: [p.on ? (open ? 'web_opened' : 'web_on') : 'web_off', { address: now.domain || `Port ${now.port}` }],
        lines: [...linesOf(now), ...(p.on ? [['who', { word: `who_${now.access}` }], ['login', { word: `login_${now.login || 'none'}` }, ...(open && !now.login ? ['warn'] : [])]] : [])],
        warnings: open && !now.login && now.access === 'internet' ? ['open_to_all'] : [],
        undo: { function: 'routes.switch', params: { id: p.id, on: now.enabled } },
      };
    },
    call: (p) => ({ body: { ids: [p.id], set: { enabled: p.on } } }),
    out: (b) => ({ changed: b.changed }),
  },
};
