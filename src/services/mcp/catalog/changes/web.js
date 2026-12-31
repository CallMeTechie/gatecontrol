'use strict';

// Web addresses (routes). What an address does is judged by how it is afterwards, not by the field that was sent.

const { getDb } = require('../../../../db/connection');
const { McpError } = require('../../errors');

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
const puny = (d) => { try { return new URL(`http://${d}`).hostname; } catch { return d; } };
function linesOf(s) {
  const address = s.domain ? (puny(s.domain) === s.domain ? s.domain : `${s.domain} (${puny(s.domain)})`) : `Port ${s.port}`;
  return [['address', address], ['leads_to', s.device ? `${s.device}, ${s.target}` : s.target]];
}

module.exports = {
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
