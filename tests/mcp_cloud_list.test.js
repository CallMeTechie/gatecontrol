'use strict';

// Claude in the cloud gets what is named for it, function by function (services/mcp/cloud.js). Everything else is closed, also
// what somebody adds tomorrow: this file fails until they have said which of the lists it belongs to.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { world } = require('./helpers/mcp');

let w, kim, cloud, catalog, changes, functions, tools, store, access, registry, n = 0;
const allowed = () => [...Object.values(cloud.SECTIONS), ...Object.values(cloud.CHANGES)].flat();
const said = async (name, args) => JSON.parse((await tools.call(access.id, name, args, { ip: null, lang: 'de' })).content[0].text);
const change = (...steps) => w.mcp.propose(access.id, { steps: steps.map((f) => ({ function: f, params: {} })), request_key: `list-key-${String(++n).padStart(6, '0')}` }).then(() => null, (e) => e.code || e.message);

before(async () => {
  w = await world();
  kim = await w.person('kim');
  const on = (m) => require(`../src/services/mcp/${m}`);
  [cloud, catalog, changes, functions, tools, store] = ['cloud', 'catalog', 'catalog/changes', 'functions', 'tools', 'store'].map(on);
  functions._setForTest([]); // the ones there are, not those of the helper
  registry = [...catalog.all().keys(), ...changes.all().keys(), 'personal.look'];
  const pk = w.db.prepare('SELECT id FROM admin_passkeys WHERE user_id = ?').get(kim.id).id;
  // everything it can be given, and more: what the table says must not open anything
  access = store.access(on('accesses').addCloud(kim.id, { passkeyId: pk, sees: cloud.NAMES, areas: {} }));
  w.db.prepare('UPDATE mcp_accesses SET areas = ? WHERE id = ?').run(JSON.stringify(Object.fromEntries([...Object.keys(on('stage').AREAS), 'web'].map((a) => [a, 'ask']))), access.id);
});
after(() => w.teardown());

it('every function is either allowed or closed, by name; what is allowed exists', () => {
  const open = new Set(allowed());
  const closed = new Set(cloud.CLOSED);
  assert.ok(registry.length > 250);
  assert.deepEqual(registry.filter((id) => !open.has(id) && !closed.has(id)), [], 'say in services/mcp/cloud.js whether Claude in the cloud gets these');
  assert.deepEqual([...open].filter((id) => closed.has(id)), [], 'in both lists');
  assert.deepEqual([...open].filter((id) => !registry.includes(id)), [], 'allowed, but there is no such function');
  assert.equal(open.size, allowed().length, 'named twice');
});

it('closed for good: what is personal, the smart home, backups, sites of the filter, who gets in, people, the server', () => {
  for (const id of ['personal.look', 'home.pair_zigbee', 'home.remove_zigbee', 'home.plan_channel', 'home.cancel_channel', 'home.dns_page', 'home.dns_page_end', 'home.devices', 'home.profile_change', 'home.open_for_alexa', 'backups.run', 'backups.verify', 'server.update', 'network.dns',
    'routes.set_sign_in', 'routes.allow_devices', 'routes.create', 'people.list', 'security.check', 'peers.keys']) assert.ok(cloud.CLOSED.includes(id) && !cloud.mayChange(id) && cloud.sectionOf(id) === null, id);
  for (const e of [...catalog.all().values(), ...changes.all().values()]) if (e.effect === 'personal' || e.effect === 'identity' || e.right || e.kind || e.closed || ['people', 'personal', 'server', 'maintenance', 'vpn_own'].includes(e.area)) assert.ok(!allowed().includes(e.id), e.id);
});

describe('what is closed', () => {
  it('is not found, not described, not read, not proposed, alone or beside something allowed', async () => {
    const found = new Set();
    for (const words of new Set(registry.flatMap((id) => id.split(/[._]/)))) for (const f of ((await said('gc_find', { words })).functions || [])) found.add(f.function);
    for (const id of found) assert.ok(allowed().includes(id), id);
    for (const id of cloud.CLOSED) {
      const there = registry.includes(id);
      assert.ok(['refused', 'unknown_function'].includes((await said('gc_describe', { function: id })).error), id);
      assert.ok(['refused', 'unknown_function', 'not_given'].includes((await said('gc_read', { function: id })).error), id);
      const is = functions.get(id) ? 'refused' : 'unknown_function';
      assert.equal(await change(id), is, id);
      assert.equal(await change(id, 'routes.check'), is, `${id} first`);
      if (there && functions.get(id)) assert.ok(['refused', 'params'].includes(await change('routes.check', id)), `${id} second`);
    }
    assert.equal(store.list({ accessId: access.id, limit: 100 }).length, 0);
  });

  it('a function nobody has named yet, whatever its entry says', async () => {
    let looked = 0;
    let applied = 0;
    functions._setForTest([{ id: 'home.tomorrow', effect: 'change', area: 'home', always: false, apply: async () => { applied += 1; return {}; }, prepare: async () => { looked += 1; return { params: {}, target: 'x:1', before: {}, texts: { title: { key: 'x', params: {} }, lines: [], warnings: [] } }; } }]);
    try {
      assert.equal(await change('home.tomorrow'), 'refused');
      assert.equal(looked, 0, 'not even looked at');
      // proposed while it was allowed, closed since: not carried out
      cloud._changesForTest(['home.tomorrow']);
      const r = await w.mcp.propose(access.id, { steps: [{ function: 'home.tomorrow', params: {} }], request_key: 'list-key-tomorrow' });
      assert.equal(r.stage, 'ask');
      cloud._changesForTest();
      assert.equal((await w.approve(kim, r)).status, 202);
      assert.deepEqual([(await w.rest(r.id)).state, applied], ['changed', 0]);
    } finally { cloud._changesForTest(); functions._setForTest([]); }
  });
});
