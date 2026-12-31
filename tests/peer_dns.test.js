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
    for (const l of ['de', 'en']) { const s = require(`../src/i18n/${l}.json`); for (const k of ['later_one', 'later_other', 'later_hint', 'now', 'now_title', 'now_text_one', 'now_text_other', 'now_done']) assert.ok(s[`st.vpn.dns_${k}`], `${l} ${k}`); }
  });
});
