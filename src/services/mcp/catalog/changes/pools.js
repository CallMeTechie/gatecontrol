'use strict';

// Groups of gateways that take over for each other (docs/feature-mcp.md „Verbünde und Gateway-Update (F6)“). Web addresses go into one
// and out of it with hosts.* and addresses.*, one at a time. By its name when it is made or dissolved: the way back finds it again.

const { getDb } = require('../../../../db/connection');
const { McpError } = require('../../errors');
const names = require('../../names');
const { openOf, warnOpen } = require('./behind');
const { no, online } = require('./homekit');
const served = require('./served');

const service = () => require('../../../gatewayPool');
const license = () => require('../../../license');
const POOL = { type: 'id', say: 'Number of the group from pools.list' };
const LIST = { type: 'text', max: 200, say: 'Numbers of the gateways (peer_id) from gateways.list, separated by commas, in their order: the first one works, the next one takes over' };
const MODE = { type: 'choice', of: ['failover', 'load_balancing'], say: 'failover: one works, the next one takes over; load_balancing: all work at the same time' };
const SPREAD = { type: 'choice', of: ['round_robin', 'least_conn', 'ip_hash'], optional: true, say: 'Only with load_balancing: in turn, the one with the fewest connections, or the same one for the same visitor' };
const BACK = { type: 'int', min: 0, max: 86400, say: 'Seconds a gateway has to be back before it takes over again. Usual: 30 container, 60 LXC, 180 Linux, 600 Proxmox, 900 NAS, 1800 Windows' };
const MESSAGE = { type: 'text', max: 500, optional: true, say: 'What visitors read when none of them is reachable; empty: the usual page' };
// the endpoint waits up to ten seconds for the gateways
const PATIENCE = 45000;

const members = (id) => service().listMembers(id).map((m) => m.peer_id);
const ids = (sql, id) => getDb().prepare(sql).all(id).map((r) => r.id);
/** All of a group that is shown or that decides. */
function is(row) {
  if (!row) return null;
  return {
    id: row.id, name: row.name, mode: row.mode, spread: row.lb_policy || null, back: row.failback_cooldown_s, message: row.outage_message || null, on: row.enabled === 1, gateways: members(row.id),
    routes: ids('SELECT id FROM routes WHERE target_pool_id = ? ORDER BY id', row.id), rdp: ids('SELECT id FROM rdp_routes WHERE gateway_pool_id = ? ORDER BY id', row.id),
    domains: ids("SELECT id FROM domains WHERE gateway_kind = 'pool' AND gateway_pool_id = ? ORDER BY id", row.id),
  };
}
const byName = (name) => is(getDb().prepare('SELECT * FROM gateway_pools WHERE name = ?').get(name));
const named = ({ name }) => ({ is: byName(name) });
function need({ pool }) { const p = is(service().getPool(pool)); if (!p) throw new McpError('not_found', { field: 'pool' }); return p; }
const uses = (p) => p.routes.length + p.rdp.length + p.domains.length;
const line = (p) => ['group', p.name];
/** What of it somebody on the internet reaches, remote desktops as well. */
const openBehind = (p) => [...openOf(p.routes), ...p.rdp.map((id) => getDb().prepare("SELECT name FROM rdp_routes WHERE id = ? AND enabled = 1 AND access_mode <> 'internal'").get(id)).filter(Boolean).map((r) => r.name)];
const used = (p, warn) => (uses(p) ? [['behind', { word: uses(p) === 1 ? 'addresses_1' : 'addresses_n', n: uses(p) }, ...(warn ? ['warn'] : [])]] : []);
const device = (id) => ({ device: names.deviceOf(id) });

/** '3, 5' → '3,5', each once and only numbers */
function listed(text, field = 'gateways') {
  const l = String(text).split(',').map((x) => x.trim()).filter(Boolean);
  if (l.some((x) => !/^[1-9]\d{0,14}$/.test(x)) || new Set(l).size !== l.length) throw no(field, 'invalid');
  return l.join(',');
}
const numbers = (text) => (text ? text.split(',').map(Number) : []);
/** Gateways that can take a place in it: there, switched on. Those that are in already may stay. */
function able(list, already = []) {
  for (const id of list) {
    const g = getDb().prepare("SELECT enabled FROM peers WHERE id = ? AND peer_type = 'gateway'").get(id);
    if (!g) throw new McpError('not_found', { field: 'gateways' });
    if (g.enabled !== 1 && !already.includes(id)) throw no('gateways', 'off');
  }
}
/** Who does what, in their order. */
const roles = (list, mode) => list.map((id, i) => [mode === 'load_balancing' ? 'pool_shares' : i ? 'pool_next' : 'pool_first', device(id)]);
/** What a way of working needs: its licence, and the kind of spreading only where something is spread. */
function fits(mode, spread, had = null) {
  if (mode === 'load_balancing' && !spread) throw no('spread', 'missing');
  if (mode !== 'load_balancing' && spread) throw no('spread', 'only_load_balancing');
  if (mode !== had && !license().hasFeature(mode === 'load_balancing' ? 'gateway_pool_load_balancing' : 'gateway_pool_failover')) throw new McpError('license_limit');
}
const licensed = () => { if (!license().hasFeature('gateway_pools')) throw new McpError('license_limit'); };
const offline = (list) => (list.some((id) => !online(id)) ? ['pool_gateway_offline'] : []);
/** Several of them update themselves right now: that began before they took over for each other. */
const busy = (list) => (list.filter(require('../../../gatewayUpdateOrder').updating).length > 1 ? ['pool_updating'] : []);
const made = (p) => ({ name: p.name, mode: p.mode, ...(p.spread ? { spread: p.spread } : {}), back_after: p.back, ...(p.message ? { message: p.message } : {}), ...(p.gateways.length ? { gateways: p.gateways.join(',') } : {}) });
const like = (a, b) => JSON.stringify(made(a)) === JSON.stringify(made(b));
const wanted = (p) => ({ name: p.name, mode: p.mode, spread: p.spread || null, back: p.back_after, message: p.message || null, gateways: numbers(p.gateways) });

/** What is set of a group, by the word it has for the model → what the endpoint takes. */
const KEYS = { name: 'name', mode: 'mode', spread: 'lb_policy', back_after: 'failback_cooldown_s', message: 'outage_message', on: 'enabled' };
const valueOf = (p, k) => (k === 'back_after' ? p.back : p[k]);
/** What changes, with the kind of spreading that goes when nothing is spread any more. */
function patchOf(p, now) {
  const want = Object.fromEntries(Object.keys(KEYS).filter((k) => p[k] !== undefined).map((k) => [k, k === 'message' ? p[k] || null : p[k]]));
  if (want.mode === 'failover' && want.spread === undefined && now.spread) want.spread = null;
  return want;
}
const turned = (p, now) => Object.entries(patchOf(p, now)).filter(([k, v]) => v !== valueOf(now, k)).map(([k]) => k);
const word = { mode: (v) => ({ word: `pool_${v}` }), spread: (v) => (v ? { word: `pool_${v}` } : '–'), back_after: (v) => ({ word: 'seconds_n', n: v }), message: (v) => v || { word: 'pool_usual_page' }, on: (v) => ({ word: v ? 'switched_on' : 'switched_off' }), name: (v) => v };

module.exports = {
  'pools.create': {
    route: 'POST /gateway-pools', area: 'devices', effect: 'change', patience: PATIENCE,
    de: 'Gateway-Verbund anlegen', en: 'Make a group of gateways',
    params: { name: { type: 'text', max: 80, say: 'Name of the group' }, mode: MODE, spread: SPREAD, back_after: BACK, message: MESSAGE, gateways: { ...LIST, optional: true, say: `${LIST.say}. They have to stand in the same network at home` } },
    clean(p) { if (!p.name) throw no('name', 'missing'); return { ...p, ...(p.gateways === undefined ? {} : { gateways: listed(p.gateways) }) }; },
    state: named,
    plan(p, now, ctx) {
      licensed();
      fits(p.mode, p.spread || null);
      if (now.is) throw no('name', require('../../accesses').areasOf(ctx.access).read === 'off' ? 'not_possible' : 'taken');
      const limit = license().getFeatureLimit('gateway_pools_limit');
      if (limit > 0 && service().listPools().length >= limit) throw new McpError('license_limit');
      const list = numbers(p.gateways);
      able(list);
      return {
        target: `pool:${p.name}`, did: ['pool_made', { name: p.name }],
        lines: [['group', p.name], ['pool_mode', word.mode(p.mode)], ...(p.spread ? [['pool_spread', word.spread(p.spread)]] : []), ...roles(list, p.mode), ['pool_back', word.back_after(p.back_after)], ...(p.message ? [['pool_message', p.message]] : [])],
        warnings: list.length > 1 ? ['pool_one_home'] : ['pool_alone'], undo: { function: 'pools.dissolve', params: { name: p.name } },
      };
    },
    notes: (p) => [...offline(numbers(p.gateways)), ...busy(numbers(p.gateways))],
    async run(p, now, ctx) {
      const b = await ctx.call('POST /gateway-pools', { body: { name: p.name, mode: p.mode, ...(p.spread ? { lb_policy: p.spread } : {}), failback_cooldown_s: p.back_after, outage_message: p.message || null }, bare: true });
      const list = numbers(p.gateways);
      if (list.length) {
        try { await told(ctx, 'PUT /gateway-pools/:id/members', { params: { id: b.id }, body: { members: order(list) } }); } catch (e) {
          // all of it or nothing; still at work, nobody can say (index.js)
          if (!e.finished && e.code !== 'gateway_silent') await ctx.call('DELETE /gateway-pools/:id', { params: { id: b.id }, bare: true });
          throw e;
        }
      }
      return { id: b.id, name: b.name };
    },
    reached: (p, now) => !!now.is && now.is.on && !uses(now.is) && like(now.is, wanted(p)),
    isOver: (p) => !byName(p.name),
  },
  'pools.settings': {
    route: 'PUT /gateway-pools/:id', area: 'devices', effect: 'change', patience: PATIENCE,
    de: 'Gateway-Verbund einstellen', en: 'Set up a group of gateways',
    params: { pool: POOL, name: { type: 'text', max: 80, optional: true, say: 'New name' }, mode: { ...MODE, optional: true }, spread: SPREAD, back_after: { ...BACK, optional: true }, message: MESSAGE, on: { type: 'boolean', optional: true, say: 'false: it leads nowhere any more, and nobody takes over' } },
    clean(p) { if (Object.keys(p).length < 2) throw no('name', 'missing'); if (p.name === '') throw no('name', 'missing'); return p; },
    state: need,
    plan(p, now, ctx) {
      licensed();
      const t = turned(p, now);
      if (!t.length) throw new McpError('no_change');
      const next = { ...now, ...patchOf(p, now) };
      if (t.includes('mode') || t.includes('spread')) fits(next.mode, next.spread, now.mode);
      if (t.includes('name') && byName(p.name)) throw no('name', require('../../accesses').areasOf(ctx.access).read === 'off' ? 'not_possible' : 'taken');
      const off = t.includes('on') && !p.on;
      // on again, led otherwise, or another sentence for visitors: whoever opens an address behind it meets that
      const open = (t.includes('on') ? p.on : now.on) && ['on', 'mode', 'spread', 'message'].some((k) => t.includes(k)) ? openBehind(now) : [];
      return {
        opens: open.length > 0,
        target: `pool:${now.name}`, claims: t.includes('name') ? [`pool:${p.name}`] : [], did: ['pool_set', { name: now.name }], ...(off ? { effect: 'hard' } : {}),
        lines: [line(now), ...t.map((k) => [`pool_${k}`, word[k](next[k] === undefined ? valueOf(now, k) : next[k]), ...(k === 'on' && off ? ['warn'] : [])]), ...(off || t.includes('mode') ? used(now, off) : [])],
        warnings: [...warnOpen(open), ...(off ? ['pool_goes'] : []), ...(t.includes('mode') ? [`pool_to_${p.mode}`] : []), ...(t.includes('message') && p.message ? ['pool_message_seen'] : [])],
        undo: { function: 'pools.settings', params: { pool: p.pool, ...Object.fromEntries(t.filter((k) => k !== 'spread' || now.spread).map((k) => [k, k === 'message' ? now.message || '' : valueOf(now, k)])) } },
      };
    },
    reached: (p, now) => !turned(p, now).length,
    async run(p, now, ctx) { const b = await told(ctx, 'PUT /gateway-pools/:id', { params: { id: p.pool }, body: Object.fromEntries(Object.entries(patchOf(p, now)).map(([k, v]) => [KEYS[k], k === 'on' ? (v ? 1 : 0) : v])) }); return { id: b.id, name: b.name }; },
  },
  'pools.gateways': {
    route: 'PUT /gateway-pools/:id/members', area: 'devices', effect: 'change', patience: PATIENCE,
    de: 'Gateways eines Verbunds und ihre Reihenfolge festlegen', en: 'Say which gateways are in a group, and their order',
    params: { pool: POOL, gateways: { ...LIST, say: `${LIST.say}. All of them: one that is not named is taken out. Empty: none` } },
    clean: (p) => ({ ...p, gateways: listed(p.gateways) }),
    state: need,
    plan(p, now) {
      licensed();
      const list = numbers(p.gateways);
      if (list.join() === now.gateways.join()) throw new McpError('no_change');
      able(list, now.gateways);
      if (!list.length && now.routes.length + now.rdp.length) throw no('gateways', 'in_use');
      const out = now.gateways.filter((id) => !list.includes(id));
      const joins = list.length > 1 && list.some((id) => !now.gateways.includes(id));
      // one only less, in the same order: no other place than before
      const less = now.gateways.filter((id) => list.includes(id)).join() === list.join();
      const open = less ? [] : openBehind(now);
      return {
        opens: open.length > 0,
        target: `pool:${now.name}`, did: ['pool_gateways', { name: now.name }],
        lines: [line(now), ...roles(list, now.mode), ...out.map((id) => ['pool_out', device(id), 'warn']), ...used(now, false)],
        warnings: ['pool_now', ...warnOpen(open), ...(joins ? ['pool_one_home'] : []), ...(out.length ? ['pool_apart'] : []), ...(list.length < 2 ? ['pool_alone'] : [])],
        undo: { function: 'pools.gateways', params: { pool: p.pool, gateways: now.gateways.join(',') } },
      };
    },
    notes: (p) => [...offline(numbers(p.gateways)), ...busy(numbers(p.gateways))],
    reached: (p, now) => numbers(p.gateways).join() === now.gateways.join(),
    async run(p, now, ctx) { await told(ctx, 'PUT /gateway-pools/:id/members', { params: { id: p.pool }, body: { members: order(numbers(p.gateways)) } }); return { changed: true }; },
  },
  'pools.dissolve': {
    route: 'POST /gateway-pools/:id/dissolve', area: 'devices', effect: 'hard', deletes: true, patience: PATIENCE,
    de: 'Gateway-Verbund auflösen', en: 'Dissolve a group of gateways',
    params: { name: { type: 'text', max: 80, say: 'Name of the group, as pools.list says it' }, to: { type: 'id', optional: true, say: 'Number of the gateway that what leads through the group goes to. Needed when anything does' } },
    state: named,
    plan(p, { is: now }) {
      licensed();
      if (!now) throw new McpError('not_found', { field: 'name' });
      if (uses(now) && !p.to) throw no('to', 'missing');
      if (!uses(now) && p.to) throw no('to', 'not_needed');
      if (p.to) able([p.to]);
      return {
        target: `pool:${now.name}`, did: ['pool_gone', { name: now.name }],
        lines: [line(now), ...now.gateways.map((id) => ['pool_out', device(id), 'warn']), ...used(now, true), ...(p.to ? [['pool_to', device(p.to)]] : [])],
        warnings: [...(now.gateways.length > 1 ? ['pool_apart'] : []), ...(uses(now) ? ['pool_to_one'] : []), ...(uses(now) || !now.on ? ['no_way_back'] : [])],
        // what led through it would not go back into a new one
        undo: uses(now) || !now.on ? null : { function: 'pools.create', params: made(now) },
      };
    },
    notes: (p) => (p.to && !online(p.to) ? ['pool_to_offline'] : []),
    async run(p, { is: now }, ctx) { await ctx.call('POST /gateway-pools/:id/dissolve', { params: { id: now.id }, body: { pin_to: p.to || null } }); if (uses(now)) await served(); return { dissolved: now.name }; },
    reached: (p, now) => !now.is,
  },
};
/** An endpoint that waits for the gateways. One of them did not confirm: stored all the same, and nobody can say what holds. */
async function told(ctx, route, given) {
  try { return await ctx.call(route, { ...given, bare: true }); } catch (e) {
    if (e instanceof McpError && e.code === 'failed' && e.extra.reason === 'gateway_silent') throw new McpError('gateway_silent');
    throw e;
  }
}
const order = (list) => list.map((id, i) => ({ peer_id: id, priority: i + 1 }));
