'use strict';

// What Claude in the cloud may look up (docs/feature-mcp-cloud.md „Nachsehen“): only the sections the person allowed, only
// functions somebody put into one by hand, and answers without what says where a person is.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { world } = require('./helpers/mcp');

const B = '/api/v1/mcp';
let w, kim, accesses, catalog, cloud, tools, store, pk;
const connect = (sees = [], areas = {}) => store.access(accesses.addCloud(kim.id, { passkeyId: pk, areas, sees }));
const use = async (a, name, args = {}) => { const r = await tools.call(a.id, name, args, { ip: '203.0.113.5', lang: 'de' }); return r && JSON.parse(r.content[0].text); };
const read = (a, fn, params) => use(a, 'gc_read', { function: fn, ...(params ? { params } : {}) });

before(async () => {
  w = await world();
  kim = await w.person('kim');
  [accesses, catalog, cloud, tools, store] = ['accesses', 'catalog', 'cloud', 'tools', 'store'].map((m) => require(`../src/services/mcp/${m}`));
  pk = w.db.prepare('SELECT id FROM admin_passkeys WHERE user_id = ?').get(kim.id).id;
});
after(() => w.teardown());
beforeEach(() => w.db.prepare("DELETE FROM mcp_accesses WHERE kind = 'cloud'").run());

describe('sections', () => {
  it('each function stands in one, exists, and is none of what is personal', () => {
    const all = cloud.NAMES.flatMap((s) => cloud.SECTIONS[s]);
    assert.equal(new Set(all).size, all.length);
    for (const id of all) { const e = catalog.get(id); assert.ok(e, id); assert.deepEqual([e.effect, e.kind, e.locked], ['read', null, undefined], id); }
  });

  it('what tells of people, sign-in, protection, keys, places or files is in none', () => {
    const areas = new Set(cloud.NAMES.flatMap((s) => cloud.SECTIONS[s]).map((id) => id.split('.')[0]));
    for (const a of ['people', 'directories', 'groups', 'security', 'waf', 'notices', 'storage', 'ai', 'edge', 'network']) assert.ok(!areas.has(a), a);
    for (const id of ['status.security', 'routes.sign_in', 'routes.guest_links', 'routes.access_rules', 'gateways.locations', 'gateways.ssh_key', 'gateways.ssh_state', 'peers.keys', 'plugins.settings', 'plugins.public_links', 'home.cameras', 'home.devices', 'settings.ip_block', 'settings.security', 'settings.mail', 'settings.webhooks']) assert.equal(cloud.sectionOf(id), null, id);
  });

  it('no answer has a field for a person, an address of theirs or a place', () => {
    const PERSON = /^(?:owner|ownerName|owner_name|user|users|user_id|userId|username|user_name|person|people|email|mail|acl_peers|group_ids|user_ids|by|serverIp|serverIpv6|resolved_ip|cameras|location|city|country|endpoint|mac|ssid|sensors|zigbeeDevices)$/;
    const keys = (o) => (o === null || typeof o !== 'object' ? [] : Array.isArray(o) ? o.flatMap(keys) : Object.entries(o).flatMap(([k, v]) => [k, ...keys(v)]));
    for (const s of cloud.NAMES) {
      for (const id of cloud.SECTIONS[s]) {
        const sample = (o) => (o === null || typeof o !== 'object' ? 'x' : Array.isArray(o) ? o.map(sample) : Object.fromEntries(Object.entries(o).map(([k, v]) => [k, sample(v)])));
        const value = sample(catalog.get(id).out);
        cloud.trim(id, value, cloud.NAMES);
        // „owner“ of a house failover is the gateway that holds it
        assert.deepEqual(keys(value).filter((k) => PERSON.test(k) && !(id === 'home.house' && k === 'owner')), [], id);
      }
    }
  });
});

describe('looking something up', () => {
  it('only in an allowed section; everything else is refused, whatever the table says', async () => {
    const a = connect(['state']);
    assert.ok((await read(a, 'status.figures')).result);
    for (const id of catalog.all().keys()) {
      if (cloud.sectionOf(id) === 'state') continue;
      const e = catalog.get(id);
      const r = await read(a, id, Object.fromEntries(e.path.map((p) => [p, 1])));
      assert.ok(['refused', 'not_given'].includes(r.error), `${id} ${r.error}`);
    }
    w.db.prepare('UPDATE mcp_accesses SET areas = ? WHERE id = ?').run('{"read":"alone","personal":"ask"}', a.id);
    assert.equal((await read(a, 'peers.list')).error, 'refused');
    for (const bad of [null, '', '"state"', '{"state":true}', '["people"]', 'x']) {
      w.db.prepare('UPDATE mcp_accesses SET sees = ? WHERE id = ?').run(bad, a.id);
      assert.equal((await read(a, 'status.figures')).error, 'refused', String(bad));
    }
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM mcp_requests').get().n, 0, 'nobody is asked for it either');
  });

  it('never says which device of a person is online, nor its own', async () => {
    const mine = w.peer('telefon-kim', '10.8.0.71', kim.id);
    const none = w.peer('kiste', '10.8.0.72');
    const wg = require('../src/services/wireguard');
    const was = wg.getStatus;
    wg.getStatus = async () => ({ peers: [{ publicKey: 'pk-telefon-kim', isOnline: true }, { publicKey: 'pk-kiste', isOnline: true }] });
    try {
      const a = connect(['state', 'devices']);
      const peers = (await read(a, 'peers.list')).result.peers;
      assert.equal(peers.find((p) => p.id === mine).isOnline, 'not shown');
      assert.equal(peers.find((p) => p.id === none).isOnline, true);
      assert.equal((await read(a, 'status.figures')).result.peers.clients.online, 1);
    } finally { wg.getStatus = was; }
  });

  it('what belongs to another section is left out, and it is said', () => {
    const v = () => ({ problems: [{ id: 'x', entry: { fqdn: 'a.example.com' } }] });
    let x = v();
    assert.deepEqual(cloud.trim('status.problems', x, ['state']), ['entry']);
    assert.deepEqual(x, { problems: [{ id: 'x' }] });
    x = v();
    assert.deepEqual(cloud.trim('status.problems', x, ['state', 'addresses']), []);
    assert.deepEqual(x, v());
  });

  it('what was laid by of a long answer goes with the section it came from', async () => {
    const a = connect(['state', 'addresses']);
    const parts = require('../src/services/mcp/parts');
    const key = `status.problems ${store.canonical(undefined)} de`;
    parts.keep(a.id, key, 'x'.repeat(90000));
    assert.ok(parts.find(a.id, key));
    await kim.put(`${B}/accesses/${a.id}`, { sees: ['state'] }).expect(200);
    assert.equal(parts.find(a.id, key), null);
  });

  it('the log names no web address while that section is off', () => {
    const v = () => ({ entries: [{ msg: 'x', fields: { domain: 'a.example.com', code: 1 } }] });
    for (const [sees, left] of [[['state'], { code: 1 }], [['state', 'addresses'], { domain: 'a.example.com', code: 1 }]]) { const x = v(); cloud.trim('logs.server', x, sees); assert.deepEqual(x.entries[0].fields, left); }
  });

  it('200 an hour, not 600', async () => {
    const a = connect(['state']);
    const reads = require('../src/services/mcp/reads');
    for (let i = 0; i < 200; i += 1) reads.count(a.id, 'status.figures');
    assert.equal((await read(a, 'status.figures')).error, 'too_many_reads');
  });
});

describe('the tools', () => {
  it('none for a computer, no word of what it does not have; a computer sees them as before', async () => {
    const a = connect(['state', 'devices'], { devices: 'ask' });
    const list = tools.listOf(a.id);
    assert.ok(!list.some((t) => t.name === 'gc_web_address') && list.length === tools.TOOLS.length - 1);
    assert.equal(await use(a, 'gc_web_address', { address: 'x.example.com', port: 80, visible: 'vpn', request_key: 'k-00000001' }), null);
    assert.equal((await use(a, 'gc_read', { function: 'status.figures', reason: 'x' })).error, 'params');
    assert.ok(!/terminal|one kind at a time/.test(tools.instructionsOf(a.id)) && tools.instructionsOf(a.id).length < 4096);
    const box = await w.access(kim, w.peer('werkstatt', '10.8.0.5'));
    assert.deepEqual([tools.listOf(box.id), tools.instructionsOf(box.id)], [tools.TOOLS, tools.INSTRUCTIONS]);
  });

  it('status and search name only what there is', async () => {
    const a = connect(['state', 'home'], { home: 'ask' });
    const s = await use(a, 'gc_status');
    assert.deepEqual(s.sections, { state: 'allowed', addresses: 'off', devices: 'off', home: 'allowed', plugins: 'off' });
    assert.deepEqual(s.areas, { web: 'off', outward: 'off', devices: 'off', home: 'ask' });
    assert.ok(s.figures && !('computer' in s) && !('account' in s));
    const areas = (await use(a, 'gc_find')).areas;
    for (const x of ['people', 'directories', 'personal', 'security', 'system.update']) assert.ok(!(x in areas), x);
    for (const words of ['Personen', 'Update starten', 'DNS Server', 'Passwort', 'who is at home']) {
      const r = await use(a, 'gc_find', { words });
      assert.equal(r.not_available_yet, undefined);
      for (const f of r.functions) assert.ok(cloud.sectionOf(f.function) || f.changes_something, f.function);
    }
    assert.equal((await use(a, 'gc_describe', { function: 'people.list' })).error, 'refused');
    assert.equal((await use(a, 'gc_describe', { function: 'routes.list' })).stage, 'refuse');
    assert.equal((await use(a, 'gc_describe', { function: 'status.figures' })).stage, 'alone');
    assert.equal((await use(connect([]), 'gc_status')).figures, undefined);
  });
});

it('a section is added only with the passkey, taken away at once; a computer has none', async () => {
  const a = connect(['state']);
  const at = `${B}/accesses/${a.id}`;
  assert.equal((await kim.put(at, { sees: ['state', 'devices'] })).body.code, 'confirm_required');
  const r = await kim.confirmed('put', at, `${at}/confirm`, { sees: ['devices', 'state'] });
  assert.deepEqual(r.body.access.sees, ['state', 'devices']);
  const c = (await kim.post(`${at}/confirm`, { sees: ['state', 'devices', 'home'] }).expect(200)).body;
  assert.equal((await kim.put(at, { sees: ['state', 'devices', 'plugins'], confirmation: { passkey: kim.key.get(c.passkeyOptions) } })).status, 409, 'for exactly these');
  assert.deepEqual((await kim.put(at, { sees: [] }).expect(200)).body.access.sees, []);
  for (const sees of [['people'], ['state', 'state'], 'state', { 0: 'state' }, null]) assert.equal((await kim.put(at, { sees })).body.code, 'invalid', JSON.stringify(sees));
  const box = await w.access(kim, w.peer('box', '10.8.0.6'));
  assert.equal((await kim.put(`${B}/accesses/${box.id}`, { sees: ['state'] })).body.code, 'invalid');
});
