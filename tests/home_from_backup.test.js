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
const ALL = Symbol('all homes');
const LINE = { enabled: true, router: '198.51.100.1', prefix: 24, address: '198.51.100.9', addressAuto: false, limitMb: 700 };
const DHCP = { stage: 'on', rangeStart: '192.0.2.100', rangeEnd: '192.0.2.150', excludes: [], leaseKnownH: 48, leaseNewH: 6, dns: 'auto', reservations: [{ mac: PRINTER, ip: '192.0.2.20', name: 'Drucker' }], net: { subnet: '192.0.2.0/24', router: '192.0.2.1', self: '192.0.2.2' }, gen: 4 };
const put = (id, more) => db.prepare('INSERT INTO gateway_features (peer_id, settings, updated_at) VALUES (?, ?, 1) ON CONFLICT(peer_id) DO UPDATE SET settings = excluded.settings').run(id, JSON.stringify({ ...features.get(id), ...more }));
const seen = (id, self, net = '192.0.2') => db.prepare('UPDATE gateway_meta SET alive = 1, last_seen_at = ?, last_health = ? WHERE peer_id = ?').run(Date.now(), JSON.stringify({ telemetry: { capabilities: ['dhcp', 'failover-uplink', 'house-failover'],
  lan_ip: `${net}.${self}`, default_gateway_ip: `${net}.1`, lan_subnets: [{ cidr: `${net}.0/24`, primary: true }] } }), id);
const part = (id, kind) => ((from.view(id) || { parts: [] }).parts.find((p) => p.kind === kind));
const copy = async () => JSON.parse(JSON.stringify(await backup.createBackup()));
const api = (method, id, rest = '', digest = (part(id, rest.slice(1)) || {}).digest) => { const r = agent[method](`/api/v1/gateways/${id}/from-backup${rest}`).set('X-CSRF-Token', csrf); return method === 'get' ? r : r.send({ digest }); };
const restore = (file, homes = ALL) => backup.restoreBackup(JSON.parse(JSON.stringify(file)), { homes: pick(file, homes) });
const pick = (file, homes) => (homes === ALL ? require('../src/services/backupHome').look(file.data).homes.map((h) => ({ key: h.key, digest: h.digest })) : homes);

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

  it('something else than what was shown is not taken over, and not discarded either', async () => {
    await restore(then);
    const shown = Object.fromEntries(from.view(a).parts.map((p) => [p.kind, p.digest]));
    // another backup was put down meanwhile, or somebody changed what is there today
    from.note(a, '2025-01-01T00:00:00Z', { dhcp: then.data.home.gateways.find((g) => g.gateway === 'pi-keller').dhcp, uplink: { router: '198.51.100.77', prefix: 24, addressAuto: true }, house: then.data.home.gateways.find((g) => g.gateway === 'pi-keller').house });
    features.set(a, { dhcp: { leaseNewH: 11 } });
    const was = JSON.stringify(features.get(a));
    for (const k of ['dhcp', 'uplink', 'house']) for (const m of ['post', 'delete']) for (const d of [shown[k], undefined, null, 5]) {
      const r = await api(m, a, '/' + k, d === undefined ? '' : d);
      assert.deepEqual([r.status, r.body.code], [409, 'shown_changed'], `${m} ${k}`);
    }
    assert.deepEqual([JSON.stringify(features.get(a)) === was, from.view(a).parts.length], [true, 3]);
    await api('post', a, '/uplink').expect(200);
    assert.equal(features.get(a).uplink.router, '198.51.100.77');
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
    // only these three parts, whatever else an object would answer to
    for (const k of ['x', '__proto__', 'constructor', 'toString', 'hasOwnProperty', 'DHCP', 'dhcp_trial', 'at', 'peer_id']) for (const m of ['post', 'delete']) {
      const bad = await api(m, a, '/' + k);
      assert.deepEqual([bad.status, bad.body.code], [400, 'unknown_kind'], `${m} ${k}`);
    }
    assert.equal(from.view(a).parts.length, 2);
    const token = require('../src/services/tokens').create({ name: 'voll', scopes: ['full-access'] }, '127.0.0.1').rawToken;
    for (const m of ['get', 'post', 'delete']) assert.equal((await require('supertest')(agent.app)[m](`/api/v1/gateways/${a}/from-backup${m === 'get' ? '' : '/dhcp'}`).set('X-API-Token', token)).status, 403, m);
  });

  describe('there and back with the backup made before', () => {
    const dns = () => require('../src/services/homeDns');
    const auto = () => require('../src/services/autobackup');
    const T = { days: [1, 2, 3, 4, 5], from: '20:00', to: '07:00', block: 'all', categories: [], allowAlways: [] };
    // on whichever gateway of the home: what was decided about a device holds for all of them
    const rowOf = () => db.prepare('SELECT name, guest, status FROM netwatch_devices WHERE mac = ? LIMIT 1').get(TABLET);
    /** Everything of a gateway the backup knows, without what only counts up */
    const state = (id) => {
      const [s, f] = [dns().get(id), features.get(id)];
      const { gen: _g, stageAt: _s, net: _n, ...dhcp } = f.dhcp;
      const { gen: _a, stageAt: _b, offAt: _c, vrid: _d, auth: _e, members, ...house } = f.house;
      const { testAt: _t, ...uplink } = f.uplink;
      return { filter: { ...s, profiles: s.profiles.map((p) => ({ ...p, devices: p.devices.length })) }, dhcp, house: { ...house, members: members.map((m) => dns().gatewayName(m)) }, uplink, tablet: rowOf() };
    };
    const made = (r) => JSON.parse(fs.readFileSync(path.join(auto().BACKUP_DIR, r.backup), 'utf8'));
    const go = (file, homes) => backup.restoreBackup(JSON.parse(JSON.stringify(file)), { homes: pick(file, homes), before: auto().runBeforeRestore });
    const all = async (id) => { for (const p of (from.view(id) || { parts: [] }).parts) { const r = await api('post', id, '/' + p.kind); assert.equal(r.status, 200, `${p.kind} ${JSON.stringify(r.body)}`); if (r.body.trial) { trials.gatewayHas(id); trials.keep(r.body.trial, { userId: db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id, ip: '203.0.113.9' }); } } };
    let old;
    beforeEach(async () => {
      dns().setGeneral(a, { enabled: true, allowAll: ['damals.example.com'] });
      old = JSON.parse(JSON.stringify(await backup.createBackup()));
      old.data.home.gateways.find((g) => g.gateway === 'pi-keller').dhcp = then.data.home.gateways.find((g) => g.gateway === 'pi-keller').dhcp;
      for (const k of ['house', 'uplink']) old.data.home.gateways.find((g) => g.gateway === 'pi-keller')[k] = then.data.home.gateways.find((g) => g.gateway === 'pi-keller')[k];
      // today: a filter with a profile, other than in the old file
      dns().setGeneral(a, { enabled: true, allowAll: ['heute.example.com'] });
      for (const p of dns().get(a).profiles.slice(1)) dns().deleteProfile(a, p.id);
      dns().createProfile(a, { name: 'Kinder', devices: [db.prepare('SELECT id FROM netwatch_devices WHERE mac = ? LIMIT 1').get(TABLET).id], lists: ['adult'], schedules: [T] });
    });

    for (const taken of [false, true]) it(`the gateways stay${taken ? ', and everything of the old one was taken over' : ', nothing was decided yet'}: as before, without a switch touched`, async () => {
      const was = state(a);
      const r = await go(old, ALL);
      assert.notDeepEqual(state(a), was);
      if (taken) { await all(a); assert.equal(features.get(a).dhcp.rangeStart, '192.0.2.100'); }
      await go(made(r), ALL);
      assert.deepEqual(from.view(a) === null, !taken, 'nothing of the old one is left to decide');
      await all(a);
      assert.deepEqual(state(a), was);
      assert.equal(from.view(a), null);
    });

    // homes that are not as simple: whatever it was, with the backup made before it is so again
    const prof = (id, name) => dns().get(id).profiles.find((p) => p.name === name);
    const look = (id) => JSON.stringify([dns().get(id).enabled, dns().get(id).allowAll, dns().get(id).profiles.map((p) => [p.name, p.lists, p.schedules, p.users.map((u) => db.prepare('SELECT username FROM users WHERE id = ?').get(u).username),
      p.devices.map((d) => db.prepare('SELECT mac FROM netwatch_devices WHERE id = ?').get(d).mac)])]);
    const cases = {
      'somebody in a profile is locked': async () => {
        const lena = (await require('../src/services/users').create({ username: 'lena', password: 'Probe-Pass-123', role: 'user' })).id;
        dns().updateProfile(a, prof(a, 'Kinder').id, { users: [lena] });
        db.prepare('UPDATE users SET enabled = 0 WHERE id = ?').run(lena);
      },
      'a device is only named in a profile': async () => {
        const id = Number(db.prepare("INSERT INTO netwatch_devices (peer_id, mac, status, online, first_seen, last_seen, created_at, updated_at) VALUES (?, '3c:22:fb:20:00:77', 'known', 0, 1, 1, 1, 1)").run(a).lastInsertRowid);
        dns().updateProfile(a, prof(a, 'Kinder').id, { devices: [id] });
      },
    };
    for (const [what, make] of Object.entries(cases)) it(what, async () => {
      await make();
      const was = [look(a), look(b)];
      const r = await go(old, ALL);
      assert.notDeepEqual([look(a), look(b)], was);
      if (/only named/.test(what)) db.prepare("DELETE FROM netwatch_devices WHERE mac = '3c:22:fb:20:00:77'").run();
      await go(made(r), ALL);
      assert.deepEqual([look(a), look(b)], was);
    });
    it('apart, or it was open which filter holds: each of them has its own again', async () => {
      const members = db.prepare('SELECT * FROM gateway_pool_members').all();
      for (const open of [false, true]) {
        db.prepare('DELETE FROM gateway_pool_members').run();
        db.prepare("DELETE FROM settings WHERE key = 'home_choice'").run();
        dns().setGeneral(b, { allowAll: [`nurb${open}.example.com`] });
        await new Promise((ok) => { setTimeout(ok, 5); });
        dns().setGeneral(a, { allowAll: [`nura${open}.example.com`] });
        if (open) for (const m of members) db.prepare(`INSERT INTO gateway_pool_members (${Object.keys(m).join(', ')}) VALUES (${Object.keys(m).map(() => '?').join(', ')})`).run(...Object.values(m));
        const was = [look(a), look(b)];
        const before_ = await copy();
        await go(old, ALL);
        assert.notDeepEqual([look(a), look(b)], was);
        // the file has each as it was; what it cannot say is which of them holds, and the page does not guess
        const then_ = before_.data.home.gateways;
        assert.notDeepEqual(then_.find((g) => g.gateway === 'pi-keller').filter.allowAll, then_.find((g) => g.gateway === 'pi-dachboden').filter.allowAll);
        const h = require('../src/services/backupHome').look(before_.data).homes;
        assert.ok(h.every((x) => x.unclear), 'together today and different in the file');
        // so each side is brought back where it is kept: at the gateway
        const c = require('../src/services/homeChoice');
        const back = c.replacedView(a);
        const side = back.sides.find((x) => back.sides.length === 1 || /pi-keller/.test(x.name));
        c.restore(a, side.id, back.at, {});
        assert.equal(look(a), was[0]);
      }
    });

    it('the gateway was gone in between: as before once it was taken over and switched on', async () => {
      const was = state(a);
      for (const k of ['peers', 'gateway_meta']) old.data[k] = old.data[k].filter((x) => (x.peer_name || x.name) !== 'pi-keller');
      for (const x of old.data.gateway_pools) if (Array.isArray(x.members)) x.members = x.members.filter((m) => m.peer_name !== 'pi-keller');
      const r = await go(old, []);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM peers WHERE name = 'pi-keller'").get().n, 0);
      const back = await go(made(r), ALL);
      a = db.prepare("SELECT id FROM peers WHERE name = 'pi-keller'").get().id;
      assert.deepEqual([back.home_put.fresh.length + back.home_put.homes.length > 0, back.home_put.decide], [true, ['pi-keller']]);
      seen(a, 2);
      // the house failover needs the address assignment: it waits for it, and says so
      assert.equal(part(a, 'house').cannot.reason, 'dhcp_needed');
      for (const k of ['dhcp', 'uplink']) await api('post', a, '/' + k).expect(200);
      // the filter is as on the other gateway of the home, which was there all the time
      assert.deepEqual([dns().get(a).enabled, features.get(a).dhcp.stage, features.get(a).uplink.enabled], [dns().get(b).enabled, 'off', false], 'nothing is on by itself');
      // switched on by a person, and the gateway sees the devices again
      put(a, { dhcp: { ...features.get(a).dhcp, stage: 'on', net: DHCP.net } });
      db.prepare("UPDATE netwatch_devices SET ip = '192.0.2.30', online = 1, last_seen = ? WHERE mac = ?").run(Date.now(), TABLET);
      await api('post', a, '/house').expect(200);
      const now = state(a);
      assert.deepEqual({ ...now, uplink: { ...now.uplink, enabled: true } }, was);
    });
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
