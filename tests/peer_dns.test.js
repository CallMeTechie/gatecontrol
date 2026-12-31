'use strict';

// Which DNS servers a device gets (services/peerDns.js). Every device here is made the normal way (peers.create), as in the
// product: rows written by hand hid for a long time that „DNS-Server für Peers“ held for nobody.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { setup, teardown, getAgent, getCsrf } = require('./helpers/setup');

let db; let peers; let settings; let peerDns; let agent; let csrf; let license;
const OLD = '10.8.0.1';
before(async () => {
  await setup();
  [agent, csrf] = [getAgent(), getCsrf()];
  ({ getDb: db } = require('../src/db/connection'));
  [peers, settings, peerDns, license] = ['peers', 'settings', 'peerDns', 'license'].map((x) => require(`../src/services/${x}`));
  license._overrideForTest({ vpn_peers: -1, custom_dns: true });
});
after(teardown);
beforeEach(() => {
  db().prepare('DELETE FROM peers').run();
  settings.set('custom_dns', '');
  settings.set(peerDns.DONE, '1');
});
const entry = (id) => db().prepare('SELECT dns FROM peers WHERE id = ?').get(id).dns;
const gets = async (id) => /^DNS = (.*)$/m.exec(await peers.getClientConfig(id))[1];
let n = 0;
const make = async (data = {}) => (await peers.create({ name: `geraet-${++n}`, ...data })).id;
/** A device as it was made up to 1.381, on a server that was not looked at yet. */
const old = async (data = {}) => { const id = await make(data); db().prepare('UPDATE peers SET dns = COALESCE(dns, ?) WHERE id = ?').run(OLD, id); db().prepare('DELETE FROM settings WHERE key = ?').run(peerDns.DONE); return id; };
const put = (path, body) => agent.put(`/api/v1${path}`).set('X-CSRF-Token', csrf).send(body);
const post = (path, body = {}) => agent.post(`/api/v1${path}`).set('X-CSRF-Token', csrf).send(body);
const seen = async () => (await agent.get('/api/v1/settings/dns').expect(200)).body.data;

describe('a device made the normal way', () => {
  it('has no DNS servers of its own: „DNS-Server für Peers“ holds for it, and nothing means the default', async () => {
    const id = await make();
    assert.deepEqual([entry(id), await gets(id)], [null, OLD]);
    await put('/settings/dns', { dns: '10.8.0.53, 9.9.9.9' }).expect(200);
    assert.equal(await gets(id), '10.8.0.53,9.9.9.9');
    assert.equal(await gets(await make()), '10.8.0.53,9.9.9.9', 'also one made afterwards');
    await put('/settings/dns', { dns: '' }).expect(200);
    assert.equal(await gets(id), OLD);
  });

  it('its own servers win, and emptied in the dialogue it is as all the others', async () => {
    const id = await make({ dns: '10.8.0.77' });
    settings.set('custom_dns', '10.8.0.53');
    assert.equal(await gets(id), '10.8.0.77');
    await put(`/peers/${id}`, { description: 'nur das' }).expect(200);
    assert.equal(entry(id), '10.8.0.77', 'not named: not touched');
    await put(`/peers/${id}`, { dns: '' }).expect(200);
    assert.deepEqual([entry(id), await gets(id)], [null, '10.8.0.53']);
    // the dialogue sends the emptied field
    assert.match(require('node:fs').readFileSync(require.resolve('../public/js/peers.js'), 'utf8'), /group_id: group_id, dns: dns,\n\s+user_id: editOwnerEl/);
  });

  it('a gateway finds the names of this server whatever stands there', async () => {
    const id = await make({ peerType: 'gateway' });
    settings.set('custom_dns', '9.9.9.9');
    assert.deepEqual([entry(id), await gets(id)], [OLD, OLD]);
    // D5: also emptied through the API, and one that has none for whatever reason
    await put(`/peers/${id}`, { dns: '' }).expect(200);
    assert.deepEqual([entry(id), await gets(id)], [OLD, OLD]);
    db().prepare('UPDATE peers SET dns = NULL WHERE id = ?').run(id);
    assert.equal(await gets(id), OLD);
  });
});

describe('devices made before', () => {
  it('nothing in „DNS-Server für Peers“: the entries go at the start, and no config changes by it', async () => {
    const ids = [await old(), await old({ dns: '9.9.9.9' }), await old({ peerType: 'gateway' })];
    const was = await Promise.all(ids.map((id) => peers.getClientConfig(id)));
    peerDns.settle();
    assert.deepEqual(ids.map(entry), [null, '9.9.9.9', OLD]);
    assert.deepEqual(await Promise.all(ids.map((id) => peers.getClientConfig(id))), was);
  });

  it('the default written out there is the same as nothing', async () => {
    const id = await old();
    settings.set('custom_dns', ` ${OLD} `);
    peerDns.settle();
    assert.deepEqual([entry(id), (await seen()).not_yet], [null, 0]);
  });

  it('something else there: nothing changes until a person says so, and then only what nobody entered', async () => {
    const [a, b, own, gateway] = [await old(), await old(), await old({ dns: '9.9.9.9' }), await old({ peerType: 'gateway' })];
    settings.set('custom_dns', '10.8.0.53');
    peerDns.settle();
    peerDns.settle();
    assert.deepEqual([entry(a), await gets(a)], [OLD, OLD], 'the update changes nothing');
    assert.equal((await seen()).not_yet, 2);
    // another value does not reach them either, and says so
    await put('/settings/dns', { dns: '10.8.0.54' }).expect(200);
    assert.deepEqual([await gets(a), (await seen()).not_yet], [OLD, 2]);
    const told = [];
    const control = require('../src/services/notify/control');
    const real = control.configChanged;
    control.configChanged = (x) => told.push(x);
    try { assert.equal((await post('/settings/dns/take-over').expect(200)).body.devices, 2); } finally { control.configChanged = real; }
    assert.deepEqual(told, [{ peerIds: [a, b] }]);
    assert.deepEqual([await gets(a), await gets(b), await gets(own), await gets(gateway), (await seen()).not_yet], ['10.8.0.54', '10.8.0.54', '9.9.9.9', OLD, 0]);
    assert.equal((await post('/settings/dns/take-over').expect(200)).body.devices, 0);
  });

  it('emptied before anybody said so: the entries go, nobody gets anything else', async () => {
    const id = await old();
    settings.set('custom_dns', '10.8.0.53');
    peerDns.settle();
    await put('/settings/dns', { dns: '' }).expect(200);
    assert.deepEqual([entry(id), await gets(id)], [null, OLD]);
  });

  it('emptied only on trial: not settled, what comes back would hold for them for the first time', async () => {
    const id = await old();
    settings.set('custom_dns', '10.8.0.53');
    const trials = require('../src/services/netTrial');
    try {
      await trials.run({ place: 'vpn_dns', userId: 1, change: () => put('/settings/dns', { dns: '' }).expect(200) });
      peerDns.settle();
      assert.equal(entry(id), OLD);
    } finally { trials.stop(); trials.dropAll(); }
    settings.set('custom_dns', '10.8.0.53');
    assert.deepEqual([await gets(id), (await seen()).not_yet], [OLD, 1]);
  });

  it('after that, the default entered at a device is one somebody made: it stays', async () => {
    const id = await make({ dns: OLD });
    peerDns.settle();
    settings.set('custom_dns', '10.8.0.53');
    assert.deepEqual([await gets(id), (await seen()).not_yet], [OLD, 0]);
  });

  it('D3: not while other servers are on trial, and the page hears why', async () => {
    const id = await old();
    settings.set('custom_dns', '10.8.0.53');
    const trials = require('../src/services/netTrial');
    try {
      await trials.run({ place: 'vpn_dns', userId: 1, change: () => put('/settings/dns', { dns: '10.8.0.66' }).expect(200) });
      assert.equal((await seen()).on_trial, true);
      const r = await post('/settings/dns/take-over');
      assert.deepEqual([r.status, r.body.code, entry(id)], [409, 'trial_running', OLD]);
      assert.ok(r.body.error.length > 20);
    } finally { trials.stop(); trials.dropAll(); }
    assert.equal((await seen()).on_trial, false);
  });

  it('D6: devices with servers of their own are counted, one with an earlier default among them', async () => {
    const cfg = require('../config/default').wireguard;
    const [a] = [await old(), await old({ dns: '9.9.9.9' }), await old({ peerType: 'gateway' })];
    settings.set('custom_dns', '10.8.0.53');
    assert.deepEqual([(await seen()).not_yet, (await seen()).own], [1, 1]);
    const was = cfg.dns;
    cfg.dns = ['1.1.1.1'];
    try { assert.deepEqual([(await seen()).not_yet, (await seen()).own], [0, 2]); } finally { cfg.dns = was; }
    await post('/settings/dns/take-over').expect(200);
    assert.deepEqual([entry(a), (await seen()).own], [null, 1]);
  });

  it('D2: for a person in the browser only, no API token', async () => {
    const app = require('../src/app').createApp();
    for (const scope of ['settings', 'full-access']) {
      const { rawToken } = require('../src/services/tokens').create({ name: `t-${scope}`, scopes: [scope], userId: 1 });
      const by = (m, p) => require('supertest')(app)[m](`/api/v1/settings/dns${p}`).set('Authorization', `Bearer ${rawToken}`).send({});
      assert.deepEqual([(await by('post', '/take-over')).status, (await by('put', '')).status, (await by('get', '')).status], [403, 403, 403], scope);
    }
  });

  it('without the licence nobody takes over', async () => {
    const id = await old();
    settings.set('custom_dns', '10.8.0.53');
    license._overrideForTest({ vpn_peers: -1, custom_dns: false });
    try { await post('/settings/dns/take-over').expect(403); } finally { license._overrideForTest({ vpn_peers: -1, custom_dns: true }); }
    assert.equal(entry(id), OLD);
  });

  it('a backup of then brings the entries back: looked at again', async () => {
    const backup = require('../src/services/backup');
    const id = await old();
    const file = JSON.parse(JSON.stringify(await backup.createBackup()));
    assert.ok(!file.data.settings.some((s) => s.key === peerDns.DONE));
    settings.set(peerDns.DONE, '1');
    const { name } = db().prepare('SELECT name FROM peers WHERE id = ?').get(id);
    await backup.restoreBackup(file);
    assert.equal(db().prepare('SELECT dns FROM peers WHERE name = ?').get(name).dns, null);
    assert.equal(settings.get(peerDns.DONE), '1');
  });
});

describe('the DNS protection, for children as well', () => {
  let was; let mia; let vpn; let child; let cfg;
  before(async () => {
    [vpn, child, cfg] = [require('../src/services/vpnDns'), require('../src/services/childProtection'), require('../config/default')];
    was = [vpn.available, vpn.status, cfg.dns.enabled];
    vpn.available = () => true;
    vpn.status = () => ({ state: 'filtering' });
    cfg.dns.enabled = true;
    mia = require('./helpers/notify').makeUser('mia', { role: 'user' });
    const g = db().prepare("INSERT INTO groups (name, kind) VALUES ('Familie', 'family')").run().lastInsertRowid;
    db().prepare("INSERT INTO group_members (group_id, user_id, role) VALUES (?, ?, 'child')").run(g, mia);
    db().prepare('INSERT INTO vpn_dns (id, settings, updated_at) VALUES (1, ?, 1)').run(JSON.stringify({ enabled: true, profiles: [{ id: 'default' }, { id: 'kinder', name: 'Kinder', users: [mia], safeSearch: true }] }));
  });
  after(() => { [vpn.available, vpn.status, cfg.dns.enabled] = was; db().prepare('DELETE FROM vpn_dns').run(); });

  it('D1: a device still to come is judged by the servers it will really get', async () => {
    const dns = require('../src/services/homeDns');
    const home = await make({ peerType: 'gateway' });
    db().prepare('INSERT OR IGNORE INTO gateway_meta (peer_id, api_port, api_token_hash, push_token_encrypted, created_at) VALUES (?, 9876, ?, ?, 1)').run(home, 'h', 'e');
    dns.setGeneral(home, { enabled: true });
    dns.updateProfile(home, dns.createProfile(home, { name: 'Kinder' }).id, { users: [mia], safeSearch: true });
    assert.equal(child.forNewDevice(mia).why, null);
    await put('/settings/dns', { dns: '1.1.1.1' }).expect(200);
    assert.equal(child.forNewDevice(mia).why, 'off');
    const id = await make({ userId: mia });
    assert.equal(await gets(id), '1.1.1.1', 'and that is what it gets');
    // the help names the setting it comes from
    for (const [l, x] of [['de', 'st.vpn.dns'], ['en', 'st.vpn.dns']]) { const t = require(`../src/i18n/${l}.json`); assert.ok(t['assistant.setup.help.phone_child_off'].includes(t[x]), l); }
    // one of two is enough to go around it
    await put('/settings/dns', { dns: `${OLD}, 1.1.1.1` }).expect(200);
    assert.equal(child.forNewDevice(mia).why, 'off');
  });

  it('D4: how many leave the protection, and how many of them are a child’s', async () => {
    const [a] = [await old({ userId: mia }), await old(), await old({ dns: '9.9.9.9' })];
    settings.set('custom_dns', '1.1.1.1');
    assert.deepEqual((await seen()).protection, { follow: { devices: 0, children: 0 }, not_yet: { devices: 2, children: 1 }, asks_us: false });
    await post('/settings/dns/take-over').expect(200);
    assert.equal(vpn.resolve().find((d) => d.peerId === a).state, 'ownDns');
    await put('/settings/dns', { dns: '' }).expect(200);
    assert.deepEqual((await seen()).protection, { follow: { devices: 2, children: 1 }, not_yet: { devices: 0, children: 0 }, asks_us: true });
    cfg.dns.enabled = false;
    try { assert.equal((await seen()).protection, null); } finally { cfg.dns.enabled = true; }
  });
});

describe('who else asks for it', () => {
  it('what Claude did to a device before the update can still be taken back', async () => {
    const place = require('../src/services/mcp/catalog/changes/place');
    const id = await old();
    const sums = () => [3, 2].map((v) => place.asOf(v, () => place.deviceSum(id)));
    const was = sums();
    peerDns.settle();
    assert.equal(entry(id), null);
    assert.deepEqual(sums(), was);
    const now = place.deviceSum(id);
    db().prepare("UPDATE peers SET dns = '9.9.9.9' WHERE id = ?").run(id);
    assert.notEqual(place.deviceSum(id), now);
    assert.notDeepEqual(sums(), was);
  });

  it('GET /client/dns-check names the servers of this very device', async () => {
    const id = await make({ dns: '10.8.0.77' });
    settings.set('custom_dns', '10.8.0.53');
    const { rawToken } = require('../src/services/tokens').create({ name: 'app', scopes: ['client', 'client:dns'], userId: 1 });
    db().prepare("UPDATE api_tokens SET peer_id = ? WHERE name = 'app'").run(id);
    const ask = async () => (await require('supertest')(require('../src/app').createApp()).get('/api/v1/client/dns-check').set('Authorization', `Bearer ${rawToken}`)).body.vpnDns;
    assert.equal(await ask(), '10.8.0.77');
    db().prepare('UPDATE peers SET dns = NULL WHERE id = ?').run(id);
    assert.equal(await ask(), '10.8.0.53');
  });

  it('both languages have the words of the line', () => {
    for (const l of ['de', 'en']) { const s = require(`../src/i18n/${l}.json`); for (const k of ['later_one', 'later_other', 'later_hint', 'now', 'now_title', 'now_text_one', 'now_text_other', 'now_done', 'own_one', 'own_other', 'own_hint', 'own_look', 'on_trial', 'leaves_one', 'leaves_other', 'leaves_child_only', 'leaves_child_one', 'leaves_child_other', 'save_title', 'save_ok']) assert.ok(s[`st.vpn.dns_${k}`], `${l} ${k}`); }
  });
});
