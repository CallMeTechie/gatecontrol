'use strict';

// What a device may reach does not go to another person with it (src/services/deviceGrants.js, docs/feature-device-access.md).

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { setup, teardown, getCsrf } = require('./helpers/setup');

let admin; let db; let peers; let users; let grants; let acl; let caddy; let n = 0;
let kim; let alex; let synced; let takes;
const as = (m, p, body = {}) => admin[m](`/api/v1${p}`).set('X-CSRF-Token', getCsrf()).send(body);
const person = async (name) => (await users.create({ username: `${name}${n}`, role: 'user' })).id;
const phone = async (user, x = {}) => (await peers.create({ name: `geraet-${n}-${Math.random().toString(36).slice(2, 7)}`, userId: user, ...x })).id;
const ip = (id) => db.prepare('SELECT allowed_ips FROM peers WHERE id = ?').get(id).allowed_ips.split('/')[0];
let r = 0;
const route = (x = {}, list = []) => {
  const row = { domain: `a${++r}.example.com`, target_ip: '10.8.0.9', target_port: 80, enabled: 1, external_enabled: 1, route_type: 'http', acl_enabled: 1, acl_people: 1, ...x };
  const id = Number(db.prepare(`INSERT INTO routes (${Object.keys(row).join()}) VALUES (${Object.keys(row).map(() => '?').join()})`).run(...Object.values(row)).lastInsertRowid);
  acl.setAclPeers(id, list);
  return id;
};
const get = (id) => db.prepare('SELECT * FROM routes WHERE id = ?').get(id);
/** Who gets in: the addresses, 'nobody' or 'everybody' */
const who = (id) => { const { configured, ranges } = acl.aclRanges(get(id)); return ranges.length ? ranges.map((x) => x.split('/')[0]) : (configured ? 'nobody' : 'everybody'); };
const assign = async (id, user, way = 'form') => (way === 'form' ? as('put', `/peers/${id}`, { user_id: user }) : as('post', '/peers/batch-owner', { peer_ids: [id], user_id: user })).expect(200);

before(async () => {
  ({ agent: admin } = await setup());
  db = require('../src/db/connection').getDb();
  [peers, users, grants, acl, caddy] = ['peers', 'users', 'deviceGrants', 'caddyAcl', 'caddyConfig'].map((x) => require(`../src/services/${x}`));
  require('../src/services/license')._overrideForTest({ vpn_peers: -1, http_routes: -1, l4_routes: -1, route_auth: true, api_tokens: true, peer_acl: true, ip_access_control: true });
  caddy.syncToCaddy = async () => { synced += 1; if (!takes) throw new Error('no web server'); };
});
after(teardown);
beforeEach(async () => { n += 1; synced = 0; takes = true; kim = await person('kim'); alex = await person('alex'); });

describe('to another person', () => {
  for (const way of ['form', 'several at once']) {
    it(`${way}: out of the lists, the others in it stay, and it is said`, async () => {
      const [a, b] = [await phone(kim), await phone(kim)];
      const id = route({}, [a, b]);
      const res = (await assign(a, alex, way)).body;
      assert.deepEqual([who(id), synced], [[ip(b)], 1]);
      const said = way === 'form' ? res.peer.grants_removed : res.grants_removed[0].addresses;
      assert.deepEqual(said, [get(id).domain]);
      const log = db.prepare("SELECT details FROM activity_log WHERE event_type = 'peer_grants_removed' ORDER BY id DESC LIMIT 1").get();
      assert.deepEqual([JSON.parse(log.details).peerId, JSON.parse(log.details).addresses], [a, [get(id).domain]]);
    });
  }

  it('by way of nobody: lost with the next person, kept with the same one', async () => {
    const [a, b] = [await phone(kim), await phone(kim)];
    const [x, y] = [route({}, [a]), route({}, [b])];
    for (const d of [a, b]) await assign(d, null);
    assert.deepEqual([who(x), who(y)], [[ip(a)], [ip(b)]]);
    await assign(a, kim);
    await assign(b, alex);
    assert.deepEqual([who(x), who(y)], [[ip(a)], 'nobody']);
  });

  it('a device that belonged to nobody keeps what it has with its first person, a gateway always', async () => {
    const [a, gw] = [await phone(null), await phone(kim, { peerType: 'gateway' })];
    const id = route({}, [a, gw]);
    await assign(a, alex);
    await assign(gw, alex);
    assert.deepEqual(who(id), [ip(a), ip(gw)]);
  });

  it('asked before: names what is lost, and changes nothing', async () => {
    const a = await phone(kim);
    const id = route({}, [a]);
    const look = async (user) => (await as('post', '/peers/owner-impact', { peer_ids: [a], user_id: user }).expect(200)).body.losing;
    assert.deepEqual((await look(alex)).map((x) => x.addresses), [[get(id).domain]]);
    assert.deepEqual([await look(kim), await look(null)], [[], []]);
    assert.deepEqual([who(id), db.prepare('SELECT user_id FROM peers WHERE id = ?').get(a).user_id], [[ip(a)], kim]);
  });

  it('the household account is no person: a TV that goes there and back keeps it', () => {
    const hh = require('../src/services/household').ensureAccount();
    const a = Number(db.prepare("INSERT INTO peers (name, public_key, allowed_ips, user_id, last_user_id) VALUES (?, ?, '10.8.0.199/32', ?, ?)").run(`tv-${n}`, `tv-${n}`, kim, kim).lastInsertRowid);
    const id = route({}, [a]);
    grants.assign([a], hh);
    grants.assign([a], kim);
    assert.deepEqual(who(id), ['10.8.0.199']);
    grants.assign([a], hh);
    grants.assign([a], alex);
    assert.equal(who(id), 'nobody');
    db.prepare('DELETE FROM peers WHERE id = ?').run(a);
  });
});

describe('out of a backup', () => {
  it('the last person comes with it; in an older file only the present one is known', async () => {
    const backup = require('../src/services/backup');
    const [a, b] = [await phone(kim), await phone(kim)];
    const [na, nb] = [a, b].map((id) => peers.getById(id).name);
    const domain = get(route({}, [a, b])).domain;
    await assign(a, null);
    const file = JSON.parse(JSON.stringify(await backup.createBackup()));
    const old = JSON.parse(JSON.stringify(file));
    for (const p of old.data.peers) delete p.last_user_id;
    peers.rewriteWgConfig = async () => {};
    const after = async (x) => {
      await backup.restoreBackup(x);
      const id = (name) => db.prepare('SELECT id FROM peers WHERE name = ?').get(name).id;
      grants.assign([id(na), id(nb)], alex);
      return who(db.prepare('SELECT id FROM routes WHERE domain = ?').get(domain).id);
    };
    assert.equal(await after(file), 'nobody');
    assert.equal((await after(old)).length, 1, 'whose the one without a person was, nobody knows');
  });
});

describe('the same person after locking it', () => {
  it('keeps what the device may reach', async () => {
    const a = await phone(kim);
    const id = route({}, [a]);
    const device = require('../src/services/deviceAccess');
    const token = () => require('../src/services/tokens').create({ name: 'App', scopes: ['client'], userId: kim, peerId: a });
    await device.revoke(token().token.id, null, {});
    token();
    await device.back(a);
    assert.deepEqual([db.prepare('SELECT enabled FROM peers WHERE id = ?').get(a).enabled, who(id)], [1, [ip(a)]]);
  });
});

describe('the last one in the list', () => {
  it('gone to somebody else, deleted, deleted with its person: nobody gets in, not everybody', async () => {
    const [a, b, c, d] = [await phone(kim), await phone(kim), await phone(kim), await phone(alex)];
    const [w, x, y, z] = [a, b, c, d].map((p) => route({}, [p]));
    await assign(a, alex);
    await as('delete', `/peers/${b}`).expect(200);
    await as('post', '/peers/batch', { action: 'delete', ids: [c] }).expect(200);
    await as('delete', `/users/${alex}`).expect(200);
    assert.deepEqual([w, x, y, z].map(who), ['nobody', 'nobody', 'nobody', 'nobody']);
    const built = JSON.stringify(caddy.buildCaddyConfig());
    for (const i of [w, x, y, z]) assert.ok(new RegExp(`gc_route_${i}"`).test(built));
  });
});

it('before a person is deleted: what the devices may reach, and what nobody reaches any more', async () => {
  const [a, b] = [await phone(kim), await phone(alex)];
  const [x, y] = [route({}, [a]), route({}, [a, b])];
  const im = (await as('get', `/users/${kim}/delete-impact`).expect(200)).body.impact;
  assert.deepEqual([im.devices.off.map((p) => p.reaches), im.closes, im.opens], [[[get(x).domain, get(y).domain].sort()], [get(x).domain], []]);
});

describe('an IP filter', () => {
  const rules = (id) => JSON.parse(get(id).ip_filter_rules).map((x) => x.value);
  const filter = (mode, ...values) => ({ acl_enabled: 0, ip_filter_enabled: 1, ip_filter_mode: mode, ip_filter_rules: JSON.stringify(values.map((value) => ({ type: value.includes('/') ? 'cidr' : 'ip', value }))) });

  it('that lets in exactly this device loses it; ranges and filters that shut out stay', async () => {
    const a = await phone(kim);
    const [one, range, block, port] = [route(filter('whitelist', ip(a), `${ip(a)}/32`, '192.0.2.1')), route(filter('whitelist', '10.8.0.0/24')), route(filter('blacklist', ip(a))), route({ ...filter('whitelist', ip(a)), route_type: 'l4', domain: null, l4_protocol: 'tcp', l4_listen_port: '7001' })];
    await assign(a, alex);
    assert.deepEqual([rules(one), rules(range), rules(block), rules(port)], [['192.0.2.1'], ['10.8.0.0/24'], [ip(a)], []]);
    assert.equal((await require('../src/services/ipFilter').checkAccess(port, ip(a))).allowed, false, 'empty: nobody');
    assert.ok(!('match' in require('../src/services/l4').buildL4FilterRoute(get(port), 'none')), 'empty: closes everybody');
  });

  it('empty after that: a list of who gets in lets nobody in; one of who does not is never touched, whatever it is called', async () => {
    const a = await phone(kim);
    const cases = [['http', 'whitelist', true], ['http', 'blacklist', false], ['http', null, false], ['http', 'allow', false], ['l4', 'whitelist', true], ['l4', 'allow', true], ['l4', null, true], ['l4', 'blacklist', false], ['l4', 'deny', false]];
    const made = cases.map(([type, mode], i) => route({ ...filter(mode, ip(a)), ...(type === 'l4' ? { route_type: 'l4', domain: null, label: `p${i}`, l4_protocol: 'tcp', l4_listen_port: String(7100 + i) } : {}) }));
    const [filters, l4] = [require('../src/services/ipFilter'), require('../src/services/l4')];
    /** Does somebody with this address get in? */
    const lets = async (id, from) => {
      if (get(id).route_type !== 'l4') return (await filters.checkAccess(id, from)).allowed;
      const f = l4.l4IpFilter(get(id));
      return !f || (f.mode === 'allow' ? f.ranges.some((x) => x.split('/')[0] === from) : !f.ranges.some((x) => x.split('/')[0] === from));
    };
    const before = await Promise.all(made.map((id) => lets(id, '203.0.113.7')));
    const closes = (await as('post', '/peers/delete-impact', { ids: [a] }).expect(200)).body.closes;
    assert.deepEqual(closes, made.filter((id, i) => cases[i][2]).map((id) => get(id).domain || get(id).label).sort());
    await as('delete', `/peers/${a}`).expect(200);
    for (const [i, id] of made.entries()) {
      const name = cases[i].join(' ');
      assert.deepEqual(rules(id).length, cases[i][2] ? 0 : 1, name);
      assert.equal(get(id).ip_filter_enabled, 1, name);
      assert.equal(await lets(id, '203.0.113.7'), before[i], `${name}: a stranger gets in only where it was so before`);
      if (cases[i][2]) assert.equal(await lets(id, '203.0.113.7'), false, name);
    }
  });

  it('a deleted device leaves nothing to the next one with its address', async () => {
    const a = await phone(kim);
    const id = route(filter('whitelist', ip(a)));
    await as('delete', `/peers/${a}`).expect(200);
    assert.deepEqual(rules(id), []);
  });
});

it('the web server does not take it: stored, said, and tried again', async () => {
  const sync = require('../src/services/caddySync');
  sync._resetForTest({ firstMs: 20, maxMs: 40 });
  const a = await phone(kim);
  const id = route({}, [a]);
  takes = false;
  const res = (await assign(a, alex)).body;
  assert.deepEqual([res.peer.web_pending, who(id), sync.isPending()], [true, 'nobody', true]);
  takes = true;
  for (let i = 0; i < 100 && sync.isPending(); i++) await new Promise((ok) => { setTimeout(ok, 20); });
  assert.equal(sync.isPending(), false);
});

it('every way to give a device to somebody goes through it', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const files = fs.readdirSync(path.join(__dirname, '../src'), { recursive: true }).filter((f) => f.endsWith('.js') && !f.includes('db/') && !/services\/(?:deviceGrants|peers)\.js$/.test(f));
  assert.ok(files.length > 100);
  const other = files.filter((f) => /UPDATE peers SET(?:[^`'"]*,)? user_id = \?/.test(fs.readFileSync(path.join(__dirname, '../src', f), 'utf8')));
  assert.deepEqual(other, []);
});
