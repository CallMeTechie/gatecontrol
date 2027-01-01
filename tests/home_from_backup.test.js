'use strict';

// Address assignment, house failover and backup line from a backup (services/homeFromBackup.js): a restore only puts them down, a person
// takes them over at the gateway. Nothing is switched on or off by it, and the backup line runs on trial.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, teardown, getCsrf } = require('./helpers/setup');

const TABLET = '3c:22:fb:20:00:01';
const PRINTER = '3c:22:fb:20:00:02';
let agent, csrf, db, backup, features, from, trials, a, b, then;
const KEY = ['pi-dachboden', 'pi-keller'].join('\n');
const LINE = { enabled: true, router: '198.51.100.1', prefix: 24, address: '198.51.100.9', addressAuto: false, limitMb: 700 };
const DHCP = { stage: 'on', rangeStart: '192.0.2.100', rangeEnd: '192.0.2.150', excludes: [], leaseKnownH: 48, leaseNewH: 6, dns: 'auto', reservations: [{ mac: PRINTER, ip: '192.0.2.20', name: 'Drucker' }], net: { subnet: '192.0.2.0/24', router: '192.0.2.1', self: '192.0.2.2' }, gen: 4 };
const put = (id, more) => db.prepare('INSERT INTO gateway_features (peer_id, settings, updated_at) VALUES (?, ?, 1) ON CONFLICT(peer_id) DO UPDATE SET settings = excluded.settings').run(id, JSON.stringify({ ...features.get(id), ...more }));
const seen = (id, self, net = '192.0.2') => db.prepare('UPDATE gateway_meta SET alive = 1, last_seen_at = ?, last_health = ? WHERE peer_id = ?').run(Date.now(), JSON.stringify({ telemetry: { capabilities: ['dhcp', 'failover-uplink', 'house-failover'],
  lan_ip: `${net}.${self}`, default_gateway_ip: `${net}.1`, lan_subnets: [{ cidr: `${net}.0/24`, primary: true }] } }), id);
const part = (id, kind) => ((from.view(id) || { parts: [] }).parts.find((p) => p.kind === kind));
const api = (method, id, rest = '') => agent[method](`/api/v1/gateways/${id}/from-backup${rest}`).set('X-CSRF-Token', csrf);
const restore = (file, homes = [KEY]) => backup.restoreBackup(JSON.parse(JSON.stringify(file)), { homes });

before(async () => {
  ({ agent } = await setup());
  csrf = getCsrf();
  db = require('../src/db/connection').getDb();
  require('../src/services/license')._overrideForTest({ gateway_peers: 10, api_tokens: true, vpn_peers: -1, http_routes: -1 });
  const gateways = require('../src/services/gateways');
  gateways.notifyConfigChanged = async () => {};
  require('../src/services/peers').rewriteWgConfig = async () => {};
  require('../src/services/routes').syncToCaddy = async () => {};
  backup = require('../src/services/backup');
  features = require('../src/services/gatewayFeatures');
  from = require('../src/services/homeFromBackup');
  trials = require('../src/services/netTrial');
  [a, b] = [(await gateways.createGateway({ name: 'pi-keller' })).peer.id, (await gateways.createGateway({ name: 'pi-dachboden' })).peer.id];
  const pool = require('../src/services/gatewayPool');
  const p = pool.createPool({ name: 'Zuhause', mode: 'failover', failback_cooldown_s: 60, outage_message: null });
  [a, b].forEach((id, i) => pool.addMember(p, id, 100 + i));
  db.prepare("INSERT INTO netwatch_devices (peer_id, mac, ip, name, status, decided_at, online, first_seen, last_seen, created_at, updated_at) VALUES (?, ?, '192.0.2.30', 'Tablet', 'known', 1000, 1, 1, ?, 1, 1)").run(a, TABLET, Date.now());
});
after(() => { trials.stop(); teardown(); });
beforeEach(async () => {
  trials.stop();
  db.prepare('DELETE FROM net_trials').run();
  db.prepare("DELETE FROM settings WHERE key = 'home_from_backup'").run();
  seen(a, 2); seen(b, 3);
  put(a, { uplink: LINE, dhcp: DHCP, house: { stage: 'off', vip: '192.0.2.5', members: [a, b], devices: [{ mac: TABLET, ip: '192.0.2.30', name: 'Tablet' }], limitMb: 900, vrid: 7, auth: 'Geheim12' } });
  then = JSON.parse(JSON.stringify(await backup.createBackup()));
  put(a, { uplink: { ...LINE, router: '203.0.113.1', address: '203.0.113.9', limitMb: 500 }, dhcp: { ...DHCP, rangeStart: '192.0.2.120', rangeEnd: '192.0.2.200', reservations: [] }, house: { stage: 'off', vip: '192.0.2.6', members: [a], devices: [], vrid: 7, auth: 'Geheim12' } });
});

describe('from a backup, decided at the gateway', () => {
  it('a restore changes nothing of it: it is put down, and only when the backup was chosen', async () => {
    const was = JSON.stringify(features.get(a));
    assert.deepEqual(require('../src/services/backupHome').look(then.data).homes[0].rest.sort(), ['dhcp', 'house', 'uplink']);
    assert.deepEqual((await restore(then, [])).home_put.decide, []);
    assert.equal(from.view(a), null);
    assert.deepEqual((await restore(then)).home_put.decide, ['pi-keller']);
    assert.equal(JSON.stringify(features.get(a)), was);
    const v = from.view(a);
    assert.deepEqual(v.parts.map((p) => [p.kind, p.changes.map((c) => c.key), p.was_on, p.runs, p.cannot]), [
      ['dhcp', ['range', 'fixed'], true, true, undefined], ['house', ['vip', 'members', 'devices', 'limits'], false, false, undefined], ['uplink', ['router', 'address', 'limit'], true, true, undefined]]);
    assert.ok(!JSON.stringify(v).includes('Geheim12'));
    // another restore that leaves the home as it is keeps what is still to be decided
    await restore(then, []);
    assert.equal(from.view(a).parts.length, 3);
  });

  it('taken over: range and fixed addresses, on or off as before; then it is gone from the card', async () => {
    await restore(then);
    const r = await api('post', a, '/dhcp').expect(200);
    assert.deepEqual([r.body.trial, r.body.from.parts.map((p) => p.kind)], [null, ['house', 'uplink']]);
    const d = features.get(a).dhcp;
    assert.deepEqual([d.stage, d.rangeStart, d.rangeEnd, d.reservations.map((x) => x.ip)], ['on', '192.0.2.100', '192.0.2.150', ['192.0.2.20']]);
    await api('post', a, '/house').expect(200);
    const h = features.get(a).house;
    assert.deepEqual([h.stage, h.vip, h.members, h.devices.map((x) => x.mac), h.limitMb, h.auth], ['off', '192.0.2.5', [a, b], [TABLET], 900, 'Geheim12']);
    // somebody changes it later: the backup does not come back with it
    features.set(a, { dhcp: { leaseNewH: 9 } });
    assert.equal(part(a, 'dhcp'), undefined);
  });

  it('switched off today it stays off', async () => {
    put(a, { dhcp: { ...DHCP, stage: 'off', rangeStart: '', rangeEnd: '', reservations: [], net: null }, uplink: { enabled: false } });
    await restore(then);
    assert.deepEqual([part(a, 'dhcp').was_on, part(a, 'dhcp').runs, part(a, 'uplink').on_trial], [true, false, undefined]);
    await api('post', a, '/dhcp').expect(200);
    const r = await api('post', a, '/uplink').expect(200);
    assert.deepEqual([features.get(a).dhcp.stage, features.get(a).dhcp.rangeStart, r.body.trial, features.get(a).uplink.enabled, features.get(a).uplink.router], ['off', '192.0.2.100', null, false, '198.51.100.1']);
  });

  it('the backup line runs on trial: kept it is done, given back it can be taken over once more', async () => {
    await restore(then);
    for (const end of ['return', 'keep']) {
      const r = await api('post', a, '/uplink').expect(200);
      assert.ok(r.body.trial);
      assert.deepEqual([features.get(a).uplink.router, features.get(a).uplink.enabled, part(a, 'uplink').trial], ['198.51.100.1', true, r.body.trial]);
      assert.equal((await api('delete', a, '/uplink')).body.code, 'on_trial');
      assert.equal((await api('post', a, '/uplink')).status, 409);
      if (end === 'keep') trials.gatewayHas(a);
      const e = await agent.post(`/api/v1/net-trial/${r.body.trial}/${end}`).set('X-CSRF-Token', csrf).send({});
      assert.equal(e.status, 200, JSON.stringify(e.body));
      // the limit is not on trial: it holds at once and stays
      assert.equal(features.get(a).uplink.limitMb, 700);
      assert.equal(features.get(a).uplink.router, end === 'keep' ? '198.51.100.1' : '203.0.113.1');
      assert.equal(!!part(a, 'uplink'), end === 'return');
    }
  });

  it('what does not fit any more is said and cannot be taken over', async () => {
    await restore(then);
    const cannot = async (kind, code) => {
      assert.equal(part(a, kind).cannot.code, code);
      const was = JSON.stringify(features.get(a));
      const r = await api('post', a, '/' + kind);
      assert.deepEqual([r.status, r.body.code, r.body.cannot.code, JSON.stringify(features.get(a)) === was], [409, 'cannot', code, true]);
    };
    seen(a, 2, '192.168.77');
    await cannot('dhcp', 'other_net');
    db.prepare('UPDATE gateway_meta SET last_health = NULL').run();
    put(a, { dhcp: { ...DHCP, stage: 'off', net: null, rangeStart: '', rangeEnd: '' } });
    await cannot('dhcp', 'not_seen');
    seen(a, 2); seen(b, 3);
    put(b, { dhcp: DHCP });
    await cannot('dhcp', 'other_gateway');
    put(b, { dhcp: { stage: 'off' } });
    db.prepare("UPDATE peers SET name = 'pi-anders' WHERE id = ?").run(b);
    await cannot('house', 'gateway_gone');
    db.prepare("UPDATE peers SET name = 'pi-dachboden' WHERE id = ?").run(b);
    db.prepare('UPDATE gateway_meta SET last_health = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: { capabilities: ['failover-uplink'], uplink: { active: 'backup' }, uplinkFailover: { active: 'backup' } } }), a);
    const t = require('../src/services/netTrialGateway');
    if (t.onBackupLine([`gateway:uplink:${a}:router`])) await cannot('uplink', 'on_backup_line');
  });

  it('discarded: gone, and everything as today; only a signed-in administrator decides', async () => {
    await restore(then);
    const was = JSON.stringify(features.get(a));
    const r = await api('delete', a, '/house').expect(200);
    assert.deepEqual([r.body.from.parts.map((p) => p.kind), JSON.stringify(features.get(a)) === was], [['dhcp', 'uplink'], true]);
    assert.equal((await api('delete', a, '/house')).status, 404);
    for (const k of ['x', '__proto__', 'constructor']) assert.equal((await api('post', a, '/' + k)).status, 404, k);
    const token = require('../src/services/tokens').create({ name: 'voll', scopes: ['full-access'] }, '127.0.0.1').rawToken;
    for (const m of ['get', 'post', 'delete']) assert.equal((await require('supertest')(agent.app)[m](`/api/v1/gateways/${a}/from-backup${m === 'get' ? '' : '/dhcp'}`).set('X-API-Token', token)).status, 403, m);
  });

  it('what the file says is not trusted: nonsense is nothing', async () => {
    for (const x of ['x', [], { rangeStart: {}, reservations: [5, { mac: 'x' }], excludes: 'x', dnsServers: [{}], standby: {} }, { vip: 5, members: [{}, null], devices: 'x' }, { router: 7, prefix: 'x', limitMb: -1 }, { rangeStart: 'x'.repeat(300000) }]) {
      for (const k of from.KINDS) {
        from.note(a, 'x', { [k]: x });
        from.open(a, { [k]: x });
        assert.doesNotThrow(() => from.view(a), `${k} ${JSON.stringify(x).slice(0, 60)}`);
      }
    }
  });

  it('the page has the words', () => {
    const js = fs.readFileSync(path.join(__dirname, '../public/js/gateway-from-backup.js'), 'utf8');
    assert.ok(!/innerHTML/.test(js));
    const src = fs.readFileSync(path.join(__dirname, '../src/services/homeFromBackup.js'), 'utf8');
    const codes = [...src.matchAll(/code: '([a-z_]+)'|\? '([a-z_]+)' :/g)].map((m) => m[1] || m[2]);
    for (const l of ['de', 'en']) {
      const words = require(`../src/i18n/${l}.json`);
      for (const k of js.match(/'gfb\.[a-z_.]+[a-z](?=')/g)) assert.ok(words[k.slice(1)], `${l} ${k}`);
      for (const c of codes.filter((x) => ['other_gateway', 'not_seen', 'other_net', 'refused', 'gateway_gone', 'not_in_home', 'on_backup_line'].includes(x))) assert.ok(words[`gfb.cannot.${c}`], `${l} ${c}`);
      for (const [k, list] of Object.entries({ dhcp: ['range', 'range_was', 'range_none', 'excludes', 'lease', 'dns_auto', 'dns_router', 'dns_custom', 'fixed', 'fixed_gone', 'then_on', 'then_off'], house: ['vip', 'vip_was', 'vip_b', 'vip_b_gone', 'members', 'devices', 'devices_gone', 'guests', 'guests_not', 'limits', 'then_on', 'then_off'], uplink: ['router', 'router_was', 'address', 'address_auto', 'every', 'limit', 'limit_none', 'trial', 'then_on', 'then_off'] })) for (const x of list) assert.ok(words[`gfb.${k}.${x}`], `${l} ${k}.${x}`);
    }
  });
});
