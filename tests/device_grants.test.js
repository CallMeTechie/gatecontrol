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
    assert.equal(await after(old), 'nobody', 'whose the one without a person was nobody knows: gone unless somebody keeps it');
  });
});

describe('nobody knows whose it was before', () => {
  const unknown = (id) => db.prepare('UPDATE peers SET user_id = NULL, last_user_id = 0 WHERE id = ?').run(id);
  it('its grants go with the first person, unless whoever decides keeps them; asked before', async () => {
    for (const keep of [false, true]) {
      for (const way of ['form', 'several']) {
        const a = await phone(null);
        unknown(a);
        const id = route({}, [a]);
        const look = (await as('post', '/peers/owner-impact', { peer_ids: [a], user_id: alex }).expect(200)).body.losing;
        assert.deepEqual([look[0].unknown, look[0].addresses], [true, [get(id).domain]]);
        const more = keep ? { keep_unknown: true } : {};
        if (way === 'form') await as('put', `/peers/${a}`, { user_id: alex, ...more }).expect(200);
        else await as('post', '/peers/batch-owner', { peer_ids: [a], user_id: alex, ...more }).expect(200);
        assert.deepEqual(who(id), keep ? [ip(a)] : 'nobody', `${way} ${keep}`);
      }
    }
    // somebody known: nothing to decide
    const b = await phone(kim);
    const id = route({}, [b]);
    await as('put', `/peers/${b}`, { user_id: alex, keep_unknown: true }).expect(200);
    assert.equal(who(id), 'nobody');
  });
  it('from before: the present person, 0 without one or with the household account; migration and older backup alike', async () => {
    const hh = require('../src/services/household').ensureAccount();
    const [a, b, c] = [await phone(kim), await phone(null), await phone(null)];
    db.prepare('UPDATE peers SET user_id = ? WHERE id = ?').run(hh, c);
    const names = [a, b, c].map((id) => peers.getById(id).name);
    const last = () => names.map((x) => db.prepare('SELECT last_user_id FROM peers WHERE name = ?').get(x).last_user_id);
    const sql = require('../src/db/migrationList').migrations.find((m) => m.name === 'device_grants').sql.split(';')[1];
    db.prepare(sql).run();
    assert.deepEqual(last(), [kim, 0, 0]);
    const backup = require('../src/services/backup');
    const old = JSON.parse(JSON.stringify(await backup.createBackup()));
    for (const p of old.data.peers) delete p.last_user_id;
    peers.rewriteWgConfig = async () => {};
    await backup.restoreBackup(old);
    assert.deepEqual(last(), [kim, 0, 0]);
  });
});

describe('an access of an app goes to somebody else', () => {
  const tokens = () => require('../src/services/tokens');
  const token = (peerId, userId) => tokens().create({ name: 'App', scopes: ['client'], userId, peerId }).token.id;
  const ownerOf = (id) => db.prepare('SELECT user_id FROM peers WHERE id = ?').get(id).user_id;

  it('its device with it, and what that may reach stays behind', async () => {
    const a = await phone(kim);
    const [t, id] = [token(a, kim), route({}, [a])];
    const look = (await as('post', `/tokens/${t}/owner-impact`, { user_id: alex }).expect(200)).body;
    assert.deepEqual([look.device.shared, look.losing.map((x) => x.addresses)], [false, [[get(id).domain]]]);
    const r = (await as('patch', `/tokens/${t}`, { user_id: alex }).expect(200)).body;
    assert.deepEqual([ownerOf(a), who(id), r.grants_removed[0].addresses], [alex, 'nobody', [get(id).domain]]);
    // to nobody, and back to the same person
    const other = route({}, [a]);
    await as('patch', `/tokens/${t}`, { user_id: null }).expect(200);
    await as('put', `/tokens/${t}/assign`, { userId: alex }).expect(200);
    assert.deepEqual([ownerOf(a), who(other)], [alex, [ip(a)]]);
  });

  it('used by somebody else as well: whoever decides says whether the device goes along', async () => {
    for (const [how, setup] of [['a second access', (a) => { token(a, kim); return token(a, kim); }], ['an access of nobody at the device of Kim', (a) => token(a, null)]]) {
      for (const device of [undefined, false, true]) {
        const a = await phone(kim);
        const [t, id] = [setup(a), route({}, [a])];
        assert.equal((await as('post', `/tokens/${t}/owner-impact`, { user_id: alex }).expect(200)).body.device.shared, true, how);
        const nobody = tokens().getById(t).user_id === null;
        const r = nobody ? await as('put', `/tokens/${t}/assign`, { userId: alex, device }) : await as('patch', `/tokens/${t}`, { user_id: alex, device });
        const name = `${how}, ${device}`;
        if (device === undefined) {
          assert.deepEqual([r.status, r.body.code, tokens().getById(t).user_id, who(id)], [409, 'DEVICE_SHARED', nobody ? null : kim, [ip(a)]], name);
        } else assert.deepEqual([r.status, tokens().getById(t).user_id, ownerOf(a), who(id)], [200, alex, device ? alex : kim, device ? 'nobody' : [ip(a)]], name);
      }
    }
  });

  it('the same person sent along is no change, also when others use the device', async () => {
    const a = await phone(kim);
    const [t, id] = [token(a, alex), route({}, [a])];
    token(a, kim);
    assert.equal((await as('post', `/tokens/${t}/owner-impact`, { user_id: alex }).expect(200)).body.device, null);
    await as('patch', `/tokens/${t}`, { name: 'Neu', user_id: alex }).expect(200);
    assert.deepEqual([ownerOf(a), who(id)], [kim, [ip(a)]]);
  });

  it('asked before: whose access stays on it, and whether there is something for the new person only; ended when wanted', async () => {
    const look = async (id, user) => { const r = (await as('post', '/peers/owner-impact', { peer_ids: [id], user_id: user }).expect(200)).body; return [r.accesses.map((x) => x.user), r.own]; };
    for (const way of ['form', 'several']) {
      for (const end of [false, true]) {
        db.prepare('DELETE FROM routes').run();
        const a = await phone(kim);
        const [t, mine] = [token(a, kim), token(a, alex)];
        const name = db.prepare('SELECT username FROM users WHERE id = ?').get(kim).username;
        assert.deepEqual(await look(a, alex), [[name], false]);
        route({ acl_people: 0, user_ids: JSON.stringify([alex]) });
        assert.deepEqual(await look(a, alex), [[name], false], 'devices of people are not let in there');
        route({ user_ids: JSON.stringify([alex]) });
        assert.deepEqual([await look(a, alex), await look(a, kim), await look(a, null)], [[[name], true], [[], false], [[], false]]);
        const more = end ? { end_accesses: true } : {};
        if (way === 'form') await as('put', `/peers/${a}`, { user_id: alex, ...more }).expect(200);
        else await as('post', '/peers/batch-owner', { peer_ids: [a], user_id: alex, ...more }).expect(200);
        assert.deepEqual([ownerOf(a), !!tokens().getById(t), !!tokens().getById(mine)], [alex, !end, true], `${way} ${end}`);
      }
    }
    // the last access on it: the device is locked, as whenever an access ends
    const b = await phone(kim);
    token(b, kim);
    await as('put', `/peers/${b}`, { user_id: alex, end_accesses: true }).expect(200);
    assert.deepEqual(db.prepare('SELECT enabled, new_keys FROM peers WHERE id = ?').get(b), { enabled: 0, new_keys: 1 });
  });

  describe('the accesses of the others end in the same go', () => {
    const accesses = (id) => db.prepare('SELECT user_id FROM api_tokens WHERE peer_id = ? ORDER BY user_id').all(id).map((x) => x.user_id);
    const state = (id) => db.prepare('SELECT user_id, enabled, new_keys FROM peers WHERE id = ?').get(id);
    const send = (way, id, more = {}) => (way === 'form' ? as('put', `/peers/${id}`, { user_id: alex, end_accesses: true, ...more }) : as('post', '/peers/batch-owner', { peer_ids: [id], user_id: alex, end_accesses: true, ...more }));

    for (const way of ['form', 'several']) {
      it(`${way}: while the web server is waited for nobody else has one any more, and one made for the new person meanwhile stays`, async () => {
        const a = await phone(kim);
        route({}, [a]);
        for (const u of [kim, null]) token(a, u);
        let mine; let seen;
        const real = caddy.syncToCaddy;
        caddy.syncToCaddy = async () => { seen = [accesses(a), state(a)]; mine = token(a, alex); };
        try { await send(way, a).expect(200); } finally { caddy.syncToCaddy = real; }
        assert.deepEqual(seen, [[], { user_id: alex, enabled: 0, new_keys: 1 }]);
        assert.deepEqual([accesses(a), !!tokens().getById(mine)], [[alex], true]);
      });

      it(`${way}: something fails afterwards: nothing is left open, and it is said`, async () => {
        const a = await phone(kim);
        for (const u of [kim, kim, null]) token(a, u);
        const revoke = require('../src/services/remote/revoke');
        const remote = revoke.token;
        revoke.token = () => { throw new Error('no'); };
        const wireguard = require('../src/services/wireguard');
        const [remove, up] = [wireguard.removePeer, wireguard.isInterfaceUp];
        wireguard.removePeer = async () => null;
        wireguard.isInterfaceUp = async () => true;
        let r;
        try { r = (await send(way, a).expect(200)).body; } finally { revoke.token = remote; wireguard.removePeer = remove; wireguard.isInterfaceUp = up; }
        assert.deepEqual([accesses(a), state(a), r.vpn_pending], [[], { user_id: alex, enabled: 0, new_keys: 1 }, true]);
        if (way === 'form') assert.deepEqual([r.peer.enabled, r.peer.accesses_ended], [0, 3]);
        await peers.settleWg();
      });

      it(`${way}: the change itself fails: everything as it was`, async () => {
        const a = await phone(kim);
        const id = route({}, [a]);
        token(a, kim);
        db.exec("CREATE TRIGGER no_off BEFORE UPDATE OF new_keys ON peers BEGIN SELECT RAISE(ABORT, 'no'); END");
        try { assert.ok((await send(way, a)).status >= 400); } finally { db.exec('DROP TRIGGER no_off'); }
        assert.deepEqual([accesses(a), state(a), who(id)], [[kim], { user_id: kim, enabled: 1, new_keys: 0 }, [ip(a)]]);
      });
    }

    it('one of nobody is named and ends as well; one of the household account does not', async () => {
      const a = await phone(kim);
      token(a, null);
      assert.deepEqual((await as('post', '/peers/owner-impact', { peer_ids: [a], user_id: alex }).expect(200)).body.accesses.map((x) => x.user), [null]);
      const hh = require('../src/services/household').ensureAccount();
      db.prepare("INSERT INTO api_tokens (name, token_hash, scopes, user_id, peer_id) VALUES ('tv', ?, '[]', ?, ?)").run(`h${n}`, hh, a);
      await send('form', a).expect(200);
      assert.deepEqual([accesses(a), state(a).enabled], [[hh], 1]);
    });

    it('asked before: a device for everybody at home, also when nothing is lost; set up anew only when no access is left', async () => {
      const hh = require('../src/services/household').ensureAccount();
      const home = (id) => db.prepare("INSERT INTO api_tokens (name, token_hash, scopes, user_id, peer_id) VALUES ('tv', ?, '[]', ?, ?)").run(`h${id}`, hh, id);
      const look = async (id) => { const r = (await as('post', '/peers/owner-impact', { peer_ids: [id], user_id: alex }).expect(200)).body; return [r.losing.length, r.accesses.length, r.household.length, r.anew]; };
      const [none, others, mine, tv, both] = [await phone(kim), await phone(kim), await phone(kim), await phone(null), await phone(kim)];
      token(others, kim);
      for (const u of [kim, alex]) token(mine, u);
      home(tv);
      home(both);
      token(both, kim);
      assert.deepEqual([await look(none), await look(others), await look(mine), await look(tv), await look(both)], [[0, 0, 0, false], [0, 1, 0, true], [0, 1, 0, false], [0, 0, 1, false], [0, 1, 1, false]]);
      const nobody = (await as('post', '/peers/owner-impact', { peer_ids: [tv], user_id: null }).expect(200)).body;
      const name = (id) => db.prepare('SELECT name FROM peers WHERE id = ?').get(id).name;
      const several = (await as('post', '/peers/owner-impact', { peer_ids: [none, tv, both], user_id: alex }).expect(200)).body;
      assert.deepEqual(several.household, [name(tv), name(both)], 'the devices are named');
      assert.deepEqual(nobody.household, [], 'a device without a person: nothing to ask');
      for (const [id, enabled] of [[others, 0], [mine, 1], [both, 1]]) { await send('form', id).expect(200); assert.equal(state(id).enabled, enabled); }
    });

    it('an access that goes to somebody else: it, its device and what that reaches change together or not at all', async () => {
      const a = await phone(kim);
      const [t, id] = [token(a, kim), route({}, [a])];
      db.exec("CREATE TRIGGER no_token BEFORE UPDATE OF user_id ON api_tokens BEGIN SELECT RAISE(ABORT, 'no'); END");
      try { assert.ok((await as('patch', `/tokens/${t}`, { user_id: alex })).status >= 400); } finally { db.exec('DROP TRIGGER no_token'); }
      assert.deepEqual([tokens().getById(t).user_id, ownerOf(a), who(id)], [kim, kim, [ip(a)]]);
      let seen;
      const real = caddy.syncToCaddy;
      caddy.syncToCaddy = async () => { seen = [tokens().getById(t).user_id, ownerOf(a), who(id)]; };
      try { await as('patch', `/tokens/${t}`, { user_id: alex }).expect(200); } finally { caddy.syncToCaddy = real; }
      assert.deepEqual(seen, [alex, alex, 'nobody']);
    });
  });

  it('a code says what the device no longer reaches when it is redeemed', async () => {
    const codes = require('../src/services/clientEnrollment');
    const a = await phone(null);
    const id = route({}, [a]);
    assert.deepEqual(codes.createCode({ peerId: a, userId: alex }).drops, [], 'it never was with anybody');
    db.prepare('UPDATE peers SET last_user_id = 0 WHERE id = ?').run(a);
    assert.deepEqual([codes.createCode({ peerId: a, userId: alex }).drops, codes.createTokenCode({ name: 'x', scopes: ['client'], peerId: a, userId: alex }).drops, codes.createCode({ peerId: a }).drops], [[get(id).domain], [get(id).domain], []]);
  });

  it('the change of the access fails: the device stays as well', async () => {
    const a = await phone(kim);
    const [t, id] = [token(a, kim), route({}, [a])];
    db.prepare('UPDATE users SET enabled = 0 WHERE id = ?').run(alex);
    assert.equal((await as('patch', `/tokens/${t}`, { user_id: alex })).status, 400);
    assert.deepEqual([ownerOf(a), who(id)], [kim, [ip(a)]]);
  });

  it('a code for a device of nobody: whoever redeems it gets the device without what it could reach', async () => {
    const codes = require('../src/services/clientEnrollment');
    for (const kind of ['device', 'token']) {
      const a = await phone(kim);
      const id = route({}, [a]);
      await assign(a, null);
      const c = kind === 'device' ? codes.createCode({ peerId: a, userId: alex }) : codes.createTokenCode({ name: 'x', scopes: ['client'], peerId: a, userId: alex });
      await codes.redeemCode(c.code, { platform: 'android', hostname: 'x', clientVersion: '1' });
      assert.deepEqual([ownerOf(a), who(id)], [alex, 'nobody'], kind);
      // given to somebody else while the code waits
      const b = await phone(null);
      const c2 = kind === 'device' ? codes.createCode({ peerId: b, userId: alex }) : codes.createTokenCode({ name: 'x', scopes: ['client'], peerId: b, userId: alex });
      await assign(b, kim);
      await assert.rejects(codes.redeemCode(c2.code, { platform: 'android', hostname: 'x', clientVersion: '1' }), { code: 'peer_owner_mismatch' });
      assert.equal(ownerOf(b), kim);
    }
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

  it('however the address is written there; saved anew it has one spelling, what is stored stays', async () => {
    const a = await phone(kim);
    const x = ip(a);
    const forms = [['ip', x], ['ip', ` ${x} `], ['ip', `::ffff:${x}`], ['cidr', `${x}/32`], ['cidr', `${x}/032`], ['cidr', ` ${x}/32 `], ['cidr', `::ffff:${x}/128`]];
    const made = forms.map(([type, value]) => route({ acl_enabled: 0, ip_filter_enabled: 1, ip_filter_mode: 'whitelist', ip_filter_rules: JSON.stringify([{ type, value }, { type: 'cidr', value: ' 10.8.0.0/024 ' }]) }));
    await assign(a, alex);
    for (const [i, id] of made.entries()) assert.deepEqual(rules(id), [' 10.8.0.0/024 '], forms[i].join(' '));
    const saved = { ip_filter_rules: [{ type: 'ip', value: ` ${x} ` }, { type: 'cidr', value: '192.0.2.0/024' }, { type: 'country', value: 'DE' }] };
    require('../src/services/routesValidation').validateIpFilter(saved, { routeType: 'http' });
    assert.deepEqual(saved.ip_filter_rules.map((r) => r.value), [x, '192.0.2.0/24', 'DE']);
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
