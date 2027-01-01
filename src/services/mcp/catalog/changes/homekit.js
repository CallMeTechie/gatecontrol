'use strict';

// What the functions about the home network have in common: which gateway, can it do this, did it reach it.

const { getDb } = require('../../../../db/connection');
const { McpError } = require('../../errors');
const names = require('../../names');

const GW = { type: 'id', say: 'Number of the gateway (peer_id) from gateways.list' };
const no = (field, reason) => new McpError('params', { field, reason });


function gateway(id) {
  const g = getDb().prepare("SELECT p.id, p.name, p.enabled FROM peers p JOIN gateway_meta gm ON gm.peer_id = p.id WHERE p.id = ? AND p.peer_type = 'gateway'").get(id);
  if (!g) throw new McpError('not_found', { field: 'gateway' });
  return { name: g.name, on: g.enabled === 1 };
}
const features = (id) => require('../../../gatewayFeatures').get(id);
const is = (g) => { if (!g.on) throw no('gateway', 'off'); };
/** Can it do this at all? What the gateway last said about itself; one that never said anything is not refused. */
function supports(id, what) {
  const f = require('../../../gatewayFeatures');
  const tel = f.telemetryOf(f.needGateway(id));
  if (!Object.keys(tel).length) return true;
  return what === 'uplink' ? Array.isArray(tel.capabilities) && tel.capabilities.includes('failover-uplink') : f.support(tel)[what] === true;
}
const away = (g, home) => (home ? homeOf(g) : [g]).filter((id) => !online(id));
/** What is saved here reaches the gateway only when it is there. Shown and answered, never compared: it moves by itself. */
const online = (id) => { const m = getDb().prepare('SELECT alive, last_seen_at FROM gateway_meta WHERE peer_id = ?').get(id); return !!m && m.alive === 1 && m.last_seen_at !== null; };
/** For what runs on trial: while the gateway is away nothing begins there, and after three minutes the old state holds again. */
const awayOnTrial = (p, home = false) => { const off = away(p.gateway, home); return !off.length ? [] : [off.includes(p.gateway) ? 'gateway_offline_trial' : 'gateway_offline_other']; };
/** home: it goes for every gateway of the home, so every one of them has to be there. */
const later = (e, { home = false } = {}) => ({
  ...e, notes: (p) => { const off = away(p.gateway, home); return !off.length ? [] : [off.includes(p.gateway) ? 'gateway_offline' : 'gateway_offline_other']; }, outcome: (r) => (r.arrived === false ? { ...(e.gone || {}), sum: 'home_later' } : null),
  async run(p, now, ctx) {
    const out = e.run ? await e.run(p, now, ctx) : e.out(await ctx.call(e.route, e.call(p, now)));
    const off = away(p.gateway, home);
    return !off.length ? out : { ...out, arrived: false, say: off.includes(p.gateway) ? 'The gateway is offline. This reaches it only when it is back; tell the person.' : 'Another gateway of this home is offline. This reaches it only when it is back; tell the person.' };
  },
});
/** The same for what every access that looks things up may see: with „Nachsehen“ off each answer is the same. */
function mayLook(p, ctx) {
  if (ctx && ctx.access && !ctx.undo && require('../../accesses').areasOf(ctx.access).read === 'off') throw new McpError('refused');
  return p;
}
/** Has the person allowed to see who is at home, for now? (../../grants.js) */
const atHome = (ctx) => require('../../grants').live(ctx.access.id, 'home') !== null;
/** May Claude know without asking how it is now? Else „it is like that already“ would tell. */
const knows = (ctx) => !ctx || !ctx.access || atHome(ctx);
/**
 * Who is at home stays closed: without that right every answer is the same, whether the device is there or not. The way back
 * of what was done stays open. With `right` in the entry, so that it is not offered before.
 */
function mayKnow(p, ctx) {
  // once laid out the person decides; they may have allowed it for a shorter time than they take
  if (!ctx || !ctx.access || ctx.undo || ctx.requestId) return p;
  if (require('../../accesses').areasOf(ctx.access).personal === 'off') throw new McpError('not_available_yet');
  if (!atHome(ctx)) throw new McpError('personal_first');
  return p;
}
/** Nobody can allow this yet (`closed` in the entry): each answer is the same, whatever holds there. */
function stays(p, ctx) {
  if (ctx && ctx.access && !ctx.undo && !ctx.requestId) throw new McpError('not_available_yet');
  return p;
}
const line = (id) => ['gateway', { device: names.deviceOf(id) }];
/** Every gateway of this home: what is set for one of them goes for all. */
const homeOf = (g) => [...new Set([...require('../../../netwatch').homeIds(g).map(Number), Number(g)])].sort((a, b) => a - b);
const marks = (l) => l.map(() => '?').join(',');

module.exports = { GW, no, gateway, features, is, supports, online, later, awayOnTrial, mayKnow, stays, mayLook, knows, atHome, line, homeOf, marks };
