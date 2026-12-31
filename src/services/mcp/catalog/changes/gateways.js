'use strict';

// Gateways: looking after them, and where they stand.

const { getDb } = require('../../../../db/connection');
const { McpError } = require('../../errors');
const names = require('../../names');

const ID = { type: 'id', say: 'Number of the gateway (peer_id) from gateways.list' };
const PLACE = { type: 'id', say: 'Number of the location from gateways.locations' };

function gateway(id) {
  const g = getDb().prepare("SELECT p.id, p.name, p.user_id, p.enabled, gm.location_id FROM peers p JOIN gateway_meta gm ON gm.peer_id = p.id WHERE p.id = ? AND p.peer_type = 'gateway'").get(id);
  if (!g) throw new McpError('not_found', { field: 'id' });
  return g;
}
const service = () => require('../../../gatewayLocations');
const location = (id) => { const l = id ? service().get(id) : null; return l ? { id: l.id, name: l.name, street: l.street, postal_code: l.postal_code, city: l.city, country: l.country, gateways: l.gateways.map((g) => g.peer_id) } : null; };
const need = (id) => { const l = location(id); if (!l) throw new McpError('not_found', { field: 'location' }); return l; };
const addressOf = (l) => [l.street, [l.postal_code, l.city].filter(Boolean).join(' '), l.country].filter(Boolean).join(', ') || '–';

// however many accesses ask: a gateway that does not answer for a moment is not to be called gone because of it
const CHECK_MS = 30000;
const TEST_MS = 10 * 60000;
const checked = new Map(); // gateway → when, by a clock that does not jump

/** Asks the gateway to do something that leaves everything as it is: nothing to take back. */
const nudge = (e) => ({
  area: 'devices', effect: 'change', always: false,
  params: { id: ID },
  state({ id }) { const g = gateway(id); return { name: g.name, enabled: g.enabled === 1 }; },
  plan(p, now) {
    if (!now.enabled) throw new McpError('params', { field: 'id', reason: 'off' });
    const wait = e.wait(p.id);
    if (wait > 0) throw new McpError('too_soon', { seconds: Math.ceil(wait / 1000) });
    if (e.can && !e.can(p.id)) throw new McpError('params', { field: 'id', reason: 'gateway_too_old' });
    return { target: `peer:${p.id}`, did: [e.word, { device: now.name }], lines: [['gateway', { device: names.deviceOf(p.id) }]] };
  },
  async run({ id }, now, ctx) { if (e.began) e.began(id); return e.out(await ctx.call(e.route, { params: { id }, body: {} })); },
  ...e,
});

/** The place „location of this name“, for making and deleting alike: the way back is compared with it. Gone is a state, too. */
function byName(p) { const l = service().list().find((x) => service().foldName(x.name) === service().foldName(p.name)); return { is: l ? location(l.id) : null }; }

const FIELDS = {
  name: { type: 'text', max: 80, say: 'Name, for example "Zuhause"' }, street: { type: 'text', max: 120, optional: true, say: 'Street and number' }, postal_code: { type: 'text', max: 16, optional: true, say: 'Postal code' },
  city: { type: 'text', max: 80, optional: true, say: 'Town' }, country: { type: 'text', max: 2, optional: true, say: 'Two letters, for example DE' },
};
/** As the service would store it: refused now, not after somebody confirmed it. */
function normal(p, except, ctx) {
  const { value, fields } = service().normalize(p);
  if (fields) { const [field, reason] = Object.entries(fields)[0]; throw new McpError('params', { field, reason }); }
  if (service().nameTaken(value.name, except)) throw new McpError('params', { field: 'name', reason: ctx && require('../../accesses').areasOf(ctx.access).read === 'off' ? 'not_possible' : 'taken' });
  return value;
}
const given = (l) => Object.fromEntries(Object.keys(FIELDS).filter((k) => l[k]).map((k) => [k, l[k]]));
const sameLocation = (a, b) => Object.keys(FIELDS).every((k) => (a[k] || null) === (b[k] || null));

module.exports = {
  'gateways.check': nudge({
    route: 'POST /gateways/:id/probe', word: 'gateway_checked', wait: (id) => (checked.get(id) || -CHECK_MS) + CHECK_MS - performance.now(), began: (id) => checked.set(id, performance.now()), why: 'Only asks the gateway how it is.',
    de: 'Gateway jetzt prüfen', en: 'Check a gateway now', out: (b) => ({ reachable: b.reachable === true }),
  }),
  'gateways.self_test': nudge({
    route: 'POST /gateways/:id/platform-check/run', word: 'gateway_tested', wait: (id) => { const at = require('../../../gatewayFeatures').get(id).platformCheck.runAt; return at && at <= Date.now() ? at + TEST_MS - Date.now() : 0; }, can: (id) => require('../../../gatewayPlatform').view(id).capable === true, why: 'Runs the self-test of the gateway again; it changes nothing at home.',
    de: 'Selbsttest eines Gateways starten', en: 'Start the self-test of a gateway', out: () => ({ started: true, result: 'gateways.platform_check, in a minute or two' }),
  }),
  'gateways.locate': {
    route: 'PUT /gateways/:id/location', partial: true, area: 'devices', effect: 'change', always: false, why: 'A location only says where a gateway stands; it is taken back at once.',
    de: 'Einem Gateway einen Standort geben', en: 'Give a gateway a location',
    params: { id: ID, location: { ...PLACE, optional: true, say: `${PLACE.say}; without it the gateway has none` } },
    state(p) { const g = gateway(p.id); return { name: g.name, owner: g.user_id, now: location(g.location_id) }; },
    plan(p, now, ctx) {
      const next = p.location ? need(p.location) : null;
      if ((now.now ? now.now.id : null) === (p.location || null)) throw new McpError('no_change');
      return {
        target: `peer:${p.id}`, did: ['gateway_located', { device: now.name, to: next ? next.name : '–' }],
        lines: [['gateway', { device: names.deviceOf(p.id) }], ['old_location', now.now ? now.now.name : '–'], ['new_location', next ? next.name : '–']],
        always: now.owner !== null && now.owner === ctx.userId,
        undo: { function: 'gateways.locate', params: { id: p.id, ...(now.now ? { location: now.now.id } : {}) } },
      };
    },
    reached: (p, now) => (now.now ? now.now.id : null) === (p.location || null),
    call: (p) => ({ params: { id: p.id }, body: { location_id: p.location || null } }),
    out: (b) => ({ changed: b.changed.length }),
  },
  'locations.create': {
    route: 'POST /gateway-locations', area: 'devices', effect: 'change',
    de: 'Standort anlegen', en: 'Make a location', params: FIELDS,
    state: byName,
    plan(p, now, ctx) {
      const v = normal(p, null, ctx);
      return {
        target: `location:${service().foldName(v.name)}`, did: ['location_made', { name: v.name }], lines: [['location', v.name], ['place', addressOf(v)]],
        undo: { function: 'locations.delete', params: { name: v.name } },
      };
    },
    reached: (p, now) => !!now.is && sameLocation(now.is, normal(p, now.is.id)) && !now.is.gateways.length,
    isOver: (p) => !byName(p).is,
    call: (p) => ({ body: p }),
    out: (b) => ({ id: b.location.id, name: b.location.name }),
  },
  'locations.change': {
    route: 'PUT /gateway-locations/:id', area: 'devices', effect: 'change',
    de: 'Standort ändern', en: 'Change a location', params: { location: PLACE, ...FIELDS },
    state: (p) => need(p.location),
    plan(p, now, ctx) {
      const v = normal(p, now.id, ctx);
      if (sameLocation(v, now)) throw new McpError('no_change');
      return {
        target: `location:${service().foldName(now.name)}`, claims: [`location:${service().foldName(v.name)}`].filter((x) => x !== `location:${service().foldName(now.name)}`), did: ['location_changed', { name: now.name }],
        lines: [['old_location', now.name], ['place', addressOf(now)], ['new_location', v.name], ['place', addressOf(v)]],
        undo: { function: 'locations.change', params: { location: now.id, ...given(now) } },
      };
    },
    reached: (p, now) => sameLocation(normal(p, now.id), now),
    call: ({ location: id, ...body }) => ({ params: { id }, body }),
    out: (b) => ({ id: b.location.id, name: b.location.name }),
  },
  'locations.delete': {
    route: 'DELETE /gateway-locations/:id', area: 'devices', effect: 'hard', deletes: true,
    de: 'Standort löschen', en: 'Delete a location', params: { name: { type: 'text', max: 80, say: 'Name of the location, as gateways.locations says it' } },
    state: byName,
    plan(p, { is }) {
      if (!is) throw new McpError('not_found', { field: 'name' });
      return {
        target: `location:${service().foldName(is.name)}`, did: ['location_deleted', { name: is.name }],
        lines: [['location', is.name], ['place', addressOf(is)], ...is.gateways.map((id) => ['gateway', { device: names.deviceOf(id) }, 'warn'])],
        // its gateways would not find back to a new one with the same name
        warnings: is.gateways.length ? ['location_in_use'] : [], undo: is.gateways.length ? null : { function: 'locations.create', params: given(is) },
      };
    },
    async run(p, { is }, ctx) { await ctx.call('DELETE /gateway-locations/:id', { params: { id: is.id } }); return { deleted: is.name }; },
    reached: (p, now) => !now.is,
  },
};
