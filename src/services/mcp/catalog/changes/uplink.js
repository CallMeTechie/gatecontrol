'use strict';

// The backup line of a gateway (docs/feature-uplink-failover.md): its own second way to the server over an LTE router. A
// change runs on trial; while the gateway is on that way right now nothing of it is touched, for that would cut it off.

const { McpError } = require('../../errors');
const { GW, no, gateway, is, supports, awayOnTrial, line } = require('./homekit');

const service = () => require('../../../uplinkFailover');
const features = () => require('../../../gatewayFeatures');
const FIELDS = ['enabled', 'router', 'prefix', 'address', 'addressAuto'];
const telemetry = (id) => features().telemetryOf(features().needGateway(id));
/** Does it go over the backup line now? By its last switch or by what it last said: either is enough. */
const onIt = (id) => { const s = service().statusOf(telemetry(id)); return service().lineOf(id).active === 'backup' || (!!s && s.active === 'backup'); };
const patchOf = (p) => ({ ...(p.on === undefined ? {} : { enabled: p.on }), ...(p.router === undefined ? {} : { router: p.router }), ...(p.prefix === undefined ? {} : { prefix: p.prefix }), ...(p.address === undefined ? {} : { address: p.address }) });
/** What it is afterwards, checked as the service does it: said now, not after somebody confirmed it. */
function after(p, was) {
  const patch = patchOf(p);
  const fields = { enabled: 'on', router: 'router', prefix: 'prefix', address: 'address' };
  const next = { ...was };
  for (const [k, v] of Object.entries(patch)) { try { next[k] = service().patchField(k, v); } catch { throw no(fields[k], 'invalid'); } }
  try { return service().finalize(p.gateway, was, next, patch, telemetry(p.gateway)); } catch (e) {
    throw no({ router_required: 'router', address_taken: 'address', not_capable: 'gateway' }[e.code] || 'address', { router_required: 'missing', address_taken: 'taken', not_capable: 'gateway_too_old' }[e.code] || 'invalid');
  }
}
const pick = (s) => Object.fromEntries(FIELDS.map((k) => [k, s[k]]));
const at = (s) => (s.router ? `${s.router}/${s.prefix}` : '–');

module.exports = {
  'home.backup_line': {
    route: 'PUT /gateways/:id/uplink', partial: true, area: 'home', effect: 'change', trial: 'gateway_uplink', notes: (p) => awayOnTrial(p),
    de: 'Notleitung eines Gateways einstellen', en: 'Set up the backup line of a gateway',
    params: { gateway: GW, on: { type: 'boolean', optional: true, say: 'true: on' }, router: { type: 'text', max: 15, optional: true, say: 'IPv4 address of the backup router (LTE, 5G); needed to switch it on' }, prefix: { type: 'int', min: 16, max: 30, optional: true, say: 'Size of its network, mostly 24' },
      address: { type: 'text', max: 15, optional: true, say: 'Address of the gateway in that network; empty: chosen by itself' } },
    clean: (p) => { if (['on', 'router', 'prefix', 'address'].every((k) => p[k] === undefined)) throw no('on', 'missing'); return p; },
    state: ({ gateway: g }) => ({ ...gateway(g), line: pick(service().settingsOf(g)) }),
    plan(p, now, ctx) {
      is(now);
      if (onIt(p.gateway)) throw new McpError('params', { field: 'gateway', reason: 'on_backup_line', say: 'The gateway reaches GateControl over the backup line right now. Changing it would cut the gateway off. Wait until the main line is back.' });
      if (p.on && !ctx.undo && !supports(p.gateway, 'uplink')) throw no('gateway', 'gateway_too_old');
      const next = pick(after(p, service().settingsOf(p.gateway)));
      const was = now.line;
      if (JSON.stringify(next) === JSON.stringify(was)) throw new McpError('no_change');
      const own = (s) => (s.addressAuto || !s.address ? { word: 'by_itself', to: s.address || '–' } : s.address);
      const turns = next.enabled !== was.enabled;
      return {
        target: `uplink:${p.gateway}`, did: [turns ? (next.enabled ? 'uplink_on' : 'uplink_off') : 'uplink_set', { device: now.name }],
        lines: [line(p.gateway), ...(at(next) === at(was) ? [['uplink_router', at(next)]] : [['uplink_router_was', at(was)], ['uplink_router_is', at(next)]]), ...(next.address === was.address && next.addressAuto === was.addressAuto ? [] : [['uplink_address', own(next)]])],
        warnings: turns && !next.enabled ? ['uplink_off_means'] : [...(turns ? ['uplink_uses_data'] : []), 'uplink_router_dhcp'],
        undo: { function: 'home.backup_line', params: { gateway: p.gateway, on: was.enabled, router: was.router, prefix: was.prefix, address: was.addressAuto ? '' : was.address } },
      };
    },
    reached: (p, now) => (p.on === undefined || now.line.enabled === p.on) && (p.router === undefined || now.line.router === p.router) && (p.prefix === undefined || now.line.prefix === p.prefix),
    call: (p) => ({ params: { id: p.gateway }, body: patchOf(p) }), out: () => ({ changed: true }),
  },
};
