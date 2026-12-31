'use strict';

// Web addresses (routes). What an address does is judged by how it is afterwards, not by the field that was sent.

const { getDb } = require('../../../../db/connection');
const { McpError } = require('../../errors');
const names = require('../../names');
const place = require('./place');

const flag = (v) => v === 1 || v === true;

const parse = (v) => { try { const x = JSON.parse(v || '[]'); return Array.isArray(x) ? x : []; } catch { return []; } };
const deviceRow = (id) => (id ? getDb().prepare('SELECT id, name, allowed_ips, enabled, user_id FROM peers WHERE id = ?').get(id) || null : null);
const ipOf = (p) => String(p.allowed_ips).split(',')[0].trim().split('/')[0];
/** As the web server uses them (caddyBackends.js, caddyConfig.js): a device that is off or gone gets nothing. */
const targetsOf = (list) => list.map((t) => { const p = deviceRow(t && t.peer_id); return p && p.enabled ? { device: p.id, at: `${ipOf(p)}:${t.port}` } : null; }).filter(Boolean);

/**
 * Everything of a route that decides who gets where. What the page names stands by itself; `sum` goes over the whole row,
 * everything that hangs on it, the devices it leads to and the addresses its list lets in (place.js).
 */
function routeState(id) {
  const r = getDb().prepare('SELECT * FROM routes WHERE id = ?').get(id);
  if (!r) throw new McpError('not_found', { field: 'id' });
  const guard = require('../../../routeGuard');
  const { aclRanges } = require('../../../groupAccess');
  const http = r.route_type !== 'l4';
  const login = getDb().prepare('SELECT auth_type, two_factor_enabled FROM route_auth WHERE route_id = ?').get(id);
  const single = r.target_kind === 'gateway' ? { device: r.target_peer_id, at: `${r.target_lan_host || '–'}:${r.target_lan_port || r.target_port || '–'}` } : { device: r.peer_id, at: `${r.peer_id && deviceRow(r.peer_id) ? ipOf(deviceRow(r.peer_id)) : r.target_ip || '–'}:${r.target_port || '–'}` };
  const several = http && r.target_kind !== 'gateway' ? targetsOf(parse(r.backends)) : [];
  const targets = several.length ? several : [{ device: single.device || null, at: single.at }];
  const mirrors = http && flag(r.mirror_enabled) ? targetsOf(parse(r.mirror_targets).slice(0, 5)) : [];
  // a group of gateways: any of them may answer, and the same address in the home network exists in every second home
  const pool = r.target_kind === 'gateway' && r.target_pool_id ? getDb().prepare('SELECT * FROM gateway_pools WHERE id = ?').get(r.target_pool_id) || null : null;
  const members = pool ? place.rows('gateway_pool_members', 'pool_id', pool.id) : [];
  const list = flag(r.acl_enabled) ? aclRanges(r) : null;
  const allowed = list && list.configured ? [...list.ranges].sort() : null;
  const aliases = http && r.domain ? require('../../../assistant/plans/actions/loginGate').row(id).names.slice(1) : [];
  const devices = [...new Set([r.peer_id, r.target_peer_id, r.original_peer_id, ...members.map((m) => m.peer_id), ...parse(r.backends).map((t) => t && t.peer_id), ...parse(r.mirror_targets).map((t) => t && t.peer_id)].filter((x) => Number.isSafeInteger(x)))].sort((a, b) => a - b);
  return {
    domain: r.domain || null, port: http ? null : r.l4_listen_port, enabled: flag(r.enabled), managed: r.managed_by || null,
    access: guard.accessOf(r), external: flag(r.external_enabled), login: (guard.authOf(r, login) || { kind: null }).kind, targets, group: pool ? { name: pool.name, gateways: members.map((m) => m.peer_id).sort((a, b) => a - b) } : null, mirrors, devices: allowed ? allowed.length : null, names: aliases,
    sum: place.sum({ route: place.strip('routes', r), rest: Object.fromEntries(place.ofRoutes().map((t) => [t, place.rows(t, 'route_id', id)])), rules: place.rows('access_rules', 'target_id', id).filter((x) => x.target_type === 'route'), devices: devices.map(deviceRow), pool: place.strip('gateway_pools', pool), members, allowed, names: aliases }),
  };
}
/** Can somebody without the VPN reach it? A list of devices does not count: whether it holds is not judged here. */
const isPublic = (s) => s.enabled && s.external;
const puny = (d) => { try { return new URL(`http://${d}`).hostname; } catch { return d; } };
const written = (d) => (puny(d) === d ? d : `${d} (${puny(d)})`);
const to = (t) => (t.device ? { device: names.deviceOf(t.device), rest: t.at } : t.at);
/** Every name it answers to, every place it leads to, and who gets a copy. */
function linesOf(s) {
  return [['address', s.domain ? written(s.domain) : `Port ${s.port}`], ...s.names.map((n) => ['also_address', written(n)]),
    ['leads_to', to(s.targets[0])], ...(s.group ? [['via_group', s.group.name], ...s.group.gateways.map((g) => ['via_gateway', { device: names.deviceOf(g) }])] : []), ...s.targets.slice(1).map((t) => ['also_leads_to', to(t)]), ...s.mirrors.map((t) => ['mirrored', to(t), 'warn'])];
}
/** Who gets in, once it is on. */
const whoOf = (s) => [['who', { word: `who_${s.access}` }], ...(s.devices === null ? [] : [['devices', { word: s.devices === 1 ? 'devices_1' : 'devices_n', n: s.devices }]])];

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
        lines: [...linesOf(now), ...(p.on ? [...whoOf(now), ['login', { word: `login_${now.login || 'none'}` }, ...(open && !now.login ? ['warn'] : [])]] : [])],
        warnings: open && !now.login && now.access === 'internet' ? ['open_to_all'] : [],
        undo: { function: 'routes.switch', params: { id: p.id, on: now.enabled } },
      };
    },
    call: (p) => ({ body: { ids: [p.id], set: { enabled: p.on } } }),
    out: (b) => ({ changed: b.changed }),
  },
};
