'use strict';

// Where the entries of a backup lead to, on the same server and on another one (services/backupTargets.js).

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { setup, teardown } = require('./helpers/setup');

let db, backup, gateways, pools, a, b, d;
const row = (sql, ...x) => db.prepare(sql).get(...x);
const copy = async () => JSON.parse(JSON.stringify(await backup.createBackup()));
const idOf = (name) => row('SELECT id FROM peers WHERE name = ?', name).id;
const entry = (domain, more) => { const r = { domain, target_ip: '127.0.0.1', target_port: 80, enabled: 1, route_type: 'http', ...more }; const c = Object.keys(r); return Number(db.prepare(`INSERT INTO routes (${c.join(',')}) VALUES (${c.map(() => '?').join(',')})`).run(...c.map((k) => r[k])).lastInsertRowid); };
const of = (domain) => row('SELECT * FROM routes WHERE domain = ?', domain);
/** An older backup: numbers only */
const older = (file) => { delete file.data.gateway_pools; for (const r of file.data.routes) for (const k of ['target_pool_name', 'original_peer_name', 'backend_peers', 'mirror_peers']) delete r[k]; return file; };
const clear = () => { for (const t of ['routes', 'gateway_pools', 'peers']) db.prepare(`DELETE FROM ${t}`).run(); db.prepare("DELETE FROM sqlite_sequence WHERE name IN ('peers', 'gateway_pools')").run(); };
/** Another server: nothing of it is there, and the numbers mean somebody else */
const another = () => {
  clear();
  const enc = require('../src/utils/crypto').encrypt('x');
  for (let i = 1; i < 9; i++) db.prepare("INSERT INTO peers (name, public_key, private_key_encrypted, preshared_key_encrypted, allowed_ips, enabled, peer_type) VALUES (?, ?, ?, ?, ?, 1, 'gateway')").run(`fremd${i}`, `fremd${i}`, enc, enc, `10.8.0.${100 + i}/32`);
  const p = pools.createPool({ name: 'Fremd', mode: 'failover', failback_cooldown_s: 60 });
  db.prepare("UPDATE gateway_pools SET created_at = '2020-01-01 00:00:00'").run();
  pools.addMember(p, 1, 1);
};

before(async () => {
  await setup();
  require('../src/services/license')._overrideForTest({ gateway_peers: 10, gateway_pools: true });
  db = require('../src/db/connection').getDb();
  backup = require('../src/services/backup');
  gateways = require('../src/services/gateways');
  pools = require('../src/services/gatewayPool');
  gateways.notifyConfigChanged = async () => {};
});
after(() => teardown());
beforeEach(async () => {
  clear();
  a = (await gateways.createGateway({ name: 'a' })).peer.id;
  b = (await gateways.createGateway({ name: 'b' })).peer.id;
  const enc = require('../src/utils/crypto').encrypt('x');
  d = Number(db.prepare("INSERT INTO peers (name, public_key, private_key_encrypted, preshared_key_encrypted, allowed_ips, enabled) VALUES ('nas', 'nas', ?, ?, '10.8.0.60/32', 1)").run(enc, enc).lastInsertRowid);
  const p = pools.createPool({ name: 'Zuhause', mode: 'failover', failback_cooldown_s: 90, outage_message: 'gleich' });
  pools.addMember(p, a, 1); pools.addMember(p, b, 2);
  entry('pool.example.com', { target_kind: 'gateway', target_pool_id: p });
  entry('standin.example.com', { target_kind: 'gateway', target_peer_id: b, original_peer_id: a });
  entry('many.example.com', { backends: JSON.stringify([{ peer_id: d, port: 80, weight: 2 }, { peer_id: a, port: 81 }]), mirror_enabled: 1, mirror_targets: JSON.stringify([{ peer_id: d, port: 90 }]) });
});
const check = () => {
  const p = row("SELECT * FROM gateway_pools WHERE name = 'Zuhause'");
  assert.deepEqual([p.mode, p.failback_cooldown_s, p.outage_message, p.enabled], ['failover', 90, 'gleich', 1]);
  assert.deepEqual(db.prepare('SELECT peer_id AS id, priority AS p FROM gateway_pool_members WHERE pool_id = ? ORDER BY priority').all(p.id), [{ id: idOf('a'), p: 1 }, { id: idOf('b'), p: 2 }]);
  assert.deepEqual([of('pool.example.com').target_pool_id, of('pool.example.com').target_peer_id, of('pool.example.com').enabled], [p.id, null, 1]);
  assert.deepEqual([of('standin.example.com').target_peer_id, of('standin.example.com').original_peer_id], [idOf('b'), idOf('a')]);
  assert.deepEqual(JSON.parse(of('many.example.com').backends), [{ peer_id: idOf('nas'), port: 80, weight: 2 }, { peer_id: idOf('a'), port: 81 }]);
  assert.deepEqual(JSON.parse(of('many.example.com').mirror_targets), [{ peer_id: idOf('nas'), port: 90 }]);
  assert.equal(db.pragma('foreign_key_check').length, 0);
};

describe('targets in a backup', () => {
  it('the same server, also with an older backup', async () => {
    for (const file of [await copy(), older(await copy())]) {
      assert.deepEqual(backup.getBackupSummary(file).targets, { off: [], fewer: [], standing_in: [], ways: [] });
      await backup.restoreBackup(file);
      check();
      assert.deepEqual([idOf('a'), idOf('b'), idOf('nas')], [a, b, d]);
    }
  });

  it('another server: everything leads to the same devices, whatever their numbers', async () => {
    const file = await copy();
    another();
    assert.deepEqual(backup.getBackupSummary(file).targets, { off: [], fewer: [], standing_in: [], ways: [] });
    await backup.restoreBackup(file);
    assert.notEqual(idOf('a'), a);
    check();
  });

  it('another server with an older backup: no number is taken for somebody else; such an entry is off, and named', async () => {
    const file = older(await copy());
    another();
    const said = { off: ['pool.example.com', 'many.example.com'], fewer: [], standing_in: ['standin.example.com'], ways: [] };
    assert.deepEqual(backup.getBackupSummary(file).targets, said);
    const r = await backup.restoreBackup(file);
    assert.deepEqual(r.targets, said);
    assert.deepEqual([of('pool.example.com').enabled, of('pool.example.com').target_pool_id], [0, null]);
    assert.deepEqual([of('many.example.com').enabled, of('many.example.com').backends, of('many.example.com').mirror_targets], [0, '[]', '[]']);
    assert.deepEqual([of('standin.example.com').enabled, of('standin.example.com').target_peer_id, of('standin.example.com').original_peer_id], [1, idOf('b'), null]);
    assert.equal(db.pragma('foreign_key_check').length, 0);
  });

  it('a group stays as it is today; renamed since it is still the same, deleted since it comes back', async () => {
    const file = await copy();
    const p = of('pool.example.com').target_pool_id;
    db.prepare("UPDATE gateway_pools SET name = 'Haus', failback_cooldown_s = 5 WHERE id = ?").run(p);
    db.prepare('DELETE FROM gateway_pool_members WHERE peer_id = ?').run(b);
    await backup.restoreBackup(file);
    assert.deepEqual(db.prepare('SELECT id, name, failback_cooldown_s AS s FROM gateway_pools').all(), [{ id: p, name: 'Haus', s: 5 }]);
    assert.deepEqual(db.prepare('SELECT peer_id AS id FROM gateway_pool_members').all(), [{ id: a }]);
    db.prepare('DELETE FROM routes').run();
    db.prepare('DELETE FROM gateway_pools').run();
    await backup.restoreBackup(file);
    check();
  });

  it('an older backup once more on the new server: a number that fits by chance leads nowhere', async () => {
    const file = older(await copy());
    another();
    await backup.restoreBackup(file);
    const said = backup.getBackupSummary(file).targets;
    assert.deepEqual([said.off, said.standing_in], [['pool.example.com', 'many.example.com'], ['standin.example.com']]);
    await backup.restoreBackup(file);
    assert.deepEqual([of('many.example.com').enabled, of('many.example.com').backends, of('standin.example.com').original_peer_id, of('pool.example.com').target_pool_id], [0, '[]', null, null]);
  });

  it('two groups stay two: the other one has its name today', async () => {
    const p = of('pool.example.com').target_pool_id;
    const q = pools.createPool({ name: 'Ferien', mode: 'failover', failback_cooldown_s: 5 });
    pools.addMember(q, b, 1);
    entry('ferien.example.com', { target_kind: 'gateway', target_pool_id: q });
    const file = await copy();
    db.prepare("DELETE FROM routes WHERE domain = 'ferien.example.com'").run();
    db.prepare('DELETE FROM gateway_pools WHERE id = ?').run(q);
    db.prepare("UPDATE gateway_pools SET name = 'Ferien' WHERE id = ?").run(p);
    await backup.restoreBackup(file);
    assert.equal(of('pool.example.com').target_pool_id, p);
    const f = row('SELECT * FROM gateway_pools WHERE id = ?', of('ferien.example.com').target_pool_id);
    assert.deepEqual([f.id === p, f.name, f.failback_cooldown_s], [false, 'Ferien (2)', 5]);
  });

  it('a device that is missing or there twice is no target: off, or fewer, and named', async () => {
    entry('nas.example.com', { peer_id: d });
    entry('gw.example.com', { target_kind: 'gateway', target_peer_id: a });
    const gone = await copy();
    gone.data.peers = gone.data.peers.filter((p) => !['nas', 'a'].includes(p.name));
    const twice = await copy();
    twice.data.peers.push({ ...twice.data.peers.find((p) => p.name === 'nas'), public_key: 'zweit', allowed_ips: '10.8.0.61/32', hostname: null });
    for (const [file, off, fewer] of [[gone, ['many.example.com', 'nas.example.com', 'gw.example.com'], []], [twice, ['nas.example.com'], ['many.example.com']]]) {
      const s = backup.getBackupSummary(file).targets;
      assert.deepEqual([s.off, s.fewer], [off, fewer]);
      await backup.restoreBackup(file);
      for (const x of off) assert.equal(of(x).enabled, 0, x);
      assert.equal(of('nas.example.com').peer_id, null);
    }
    assert.deepEqual(JSON.parse(of('many.example.com').backends).map((x) => x.peer_id), [idOf('a')]);
  });

  it('names beside the numbers that do not fit are said as well', async () => {
    for (const bad of ['x', {}, [null, null], ['fremd', 'fremd']]) { const file = await copy(); file.data.routes.find((r) => r.domain === 'many.example.com').backend_peers = bad; assert.deepEqual(backup.getBackupSummary(file).targets.off, ['many.example.com'], JSON.stringify(bad)); }
  });

  it('targets that are no list: off and named', async () => {
    for (const bad of [{}, '{}', 'kaputt']) {
      const file = await copy();
      file.data.routes.find((r) => r.domain === 'many.example.com').backends = bad;
      assert.deepEqual(backup.getBackupSummary(file).targets.off, ['many.example.com'], JSON.stringify(bad));
      await backup.restoreBackup(file);
      assert.deepEqual([of('many.example.com').enabled, of('many.example.com').backends], [0, null]);
    }
  });

  it('a gateway that comes back with another number takes its place in the group again', async () => {
    const file = await copy();
    db.prepare('DELETE FROM routes').run();
    db.prepare('DELETE FROM peers WHERE id = ?').run(b);
    await backup.restoreBackup(file);
    assert.notEqual(idOf('b'), b);
    check();
  });

  describe('domains and ways out', () => {
    const zone = () => row("SELECT * FROM domains WHERE domain = 'example.com'");
    const way = () => row("SELECT * FROM egress_routes WHERE name = 'Drucker'");
    beforeEach(() => {
      for (const t of ['domains', 'egress_routes', 'service_bundles']) db.prepare(`DELETE FROM ${t}`).run();
      db.prepare("INSERT INTO domains (domain, status, gateway_kind, gateway_peer_id, tls_min_version, default_external_enabled) VALUES ('example.com', 'verified', 'gateway', ?, '1.3', 1)").run(a);
      const h = Number(db.prepare("INSERT INTO service_bundles (name, domain, domain_id, subdomain, gateway_override) VALUES ('pool', 'pool.example.com', ?, 'pool', 1)").run(zone().id).lastInsertRowid);
      db.prepare("UPDATE routes SET bundle_id = ? WHERE domain = 'pool.example.com'").run(h);
      const r = entry(null, { route_type: 'l4', l4_protocol: 'tcp', l4_listen_port: '9100', target_kind: 'gateway', target_peer_id: a, external_enabled: 0 });
      db.prepare("INSERT INTO egress_routes (name, near_peer_id, vip_ip, lan_listen_port, target_route_id, allowed_source_ips) VALUES ('Drucker', ?, '192.0.2.9', 9100, ?, '[\"192.0.2.0/24\"]')").run(b, r);
    });
    const whole = () => {
      const r = row("SELECT id FROM routes WHERE l4_listen_port = '9100'").id;
      assert.deepEqual([way().near_peer_id, way().target_route_id, way().enabled, way().allowed_source_ips, way().vip_prefix], [idOf('b'), r, 1, '["192.0.2.0/24"]', 24]);
      assert.deepEqual([zone().gateway_kind, zone().gateway_peer_id, zone().tls_min_version, zone().default_external_enabled], ['gateway', idOf('a'), '1.3', 1]);
      const h = row("SELECT b.* FROM service_bundles b JOIN routes r ON r.bundle_id = b.id WHERE r.domain = 'pool.example.com'");
      assert.deepEqual([h.domain_id, h.subdomain, h.gateway_override], [zone().id, 'pool', 1]);
      assert.equal(require('../src/services/egressRoutes').resolveForPeer(idOf('b')).length, 1);
    };
    it('the same server: as today, also with an older backup', async () => {
      const id = zone().id;
      const old = older(await copy());
      delete old.data.domains; delete old.data.egress_routes; for (const h of old.data.service_bundles) delete h.zone;
      for (const file of [await copy(), old]) { assert.deepEqual(backup.getBackupSummary(file).targets.ways, []); await backup.restoreBackup(file); whole(); assert.deepEqual([zone().id, zone().status], [id, 'verified']); }
    });
    it('another server: all there, and the domain is checked anew', async () => {
      const file = await copy();
      another();
      for (const t of ['domains', 'egress_routes', 'service_bundles']) db.prepare(`DELETE FROM ${t}`).run();
      db.prepare("INSERT INTO domains (domain, status) VALUES ('anders.example', 'verified')").run();
      assert.deepEqual(backup.getBackupSummary(file).targets.ways, []);
      await backup.restoreBackup(file);
      whole();
      assert.equal(zone().status, 'pending');
    });
    it('a gateway with new keys since: they go along to its new number', async () => {
      const file = await copy();
      for (const g of [a, b]) { db.prepare("UPDATE peers SET public_key = 'neu' || id, created_at = '2020-01-01 00:00:00' WHERE id = ?").run(g); db.prepare("UPDATE gateway_meta SET api_token_hash = 'neu' || peer_id WHERE peer_id = ?").run(g); }
      await backup.restoreBackup(file);
      assert.notEqual(idOf('a'), a);
      whole();
    });
    it('a scan target never goes over to another gateway that has the address of its own in the file', async () => {
      const ip = row('SELECT allowed_ips AS i FROM peers WHERE id = ?', b).i;
      const file = await copy();
      file.data.peers = file.data.peers.filter((p) => p.name !== 'b');
      file.data.peers.find((p) => p.name === 'a').allowed_ips = ip;
      assert.deepEqual(backup.getBackupSummary(file).targets.ways, ['Drucker']);
      await backup.restoreBackup(file);
      assert.deepEqual([way().enabled, way().near_peer_id], [0, null]);
    });
    it('its entry or gateway is not in the backup: off, and named before', async () => {
      const file = await copy();
      file.data.routes = file.data.routes.filter((r) => r.l4_listen_port !== '9100');
      assert.deepEqual(backup.getBackupSummary(file).targets.ways, ['Drucker']);
      await backup.restoreBackup(file);
      assert.equal(way().enabled, 0);
      db.prepare('DELETE FROM egress_routes').run();
      assert.deepEqual(backup.getBackupSummary(file).targets.ways, ['Drucker']);
      await backup.restoreBackup(file);
      assert.equal(way(), undefined);
    });
    it('into an older file without the gateway and back again: the way out and the domain are as before', async () => {
      const now = await copy();
      const old = JSON.parse(JSON.stringify(now));
      for (const k of ['peers', 'gateway_meta']) old.data[k] = old.data[k].filter((x) => !['a', 'b'].includes(x.name || x.peer_name));
      const first = await backup.restoreBackup(old);
      assert.deepEqual(first.missing.filter((m) => m.what === 'domain_gateway').map((m) => m.names), [['example.com']]);
      assert.deepEqual([way().enabled, way().near_peer_id], [0, null]);
      const phone = Number(db.prepare("INSERT INTO peers (name, public_key, allowed_ips, peer_type) VALUES ('phone', 'kp', '10.8.0.77/32', 'regular')").run().lastInsertRowid);
      db.prepare("UPDATE domains SET gateway_kind = 'peer', gateway_peer_id = ?").run(phone);
      assert.deepEqual(backup.getBackupSummary(now).targets.ways, []);
      const back = await backup.restoreBackup(now);
      assert.deepEqual(back.missing.filter((m) => m.what === 'domain_gateway'), []);
      whole();
      // off in the file stays off; one that leads somewhere and is off today as well
      db.prepare('UPDATE egress_routes SET enabled = 0').run();
      await backup.restoreBackup(now);
      assert.equal(way().enabled, 0);
      db.prepare('UPDATE egress_routes SET near_peer_id = NULL').run();
      now.data.egress_routes[0].enabled = 0;
      await backup.restoreBackup(now);
      assert.deepEqual([way().enabled, way().near_peer_id], [0, idOf('b')]);
    });
    it('what cannot be read is said before', async () => {
      const file = await copy();
      for (const [key, bad] of [['domains', 'x'], ['domains', [{ domain: 'a b' }]], ...[{ tls_min_version: 'quatsch' }, { tls_min_version: {} }, { waf_default: 'x' }, { hsts_default: '{' }, { default_external_enabled: 'ja' }, { gateway_kind: 'quatsch' }].map((x) => ['domains', [{ domain: 'b.example', ...x }]]), ['egress_routes', [null]], ['egress_routes', [{ ...file.data.egress_routes[0], allowed_source_ips: 'x' }]]]) assert.equal(backup.validateBackup({ ...file, data: { ...file.data, [key]: bad } }).length, 1, key);
    });
  });

  it('what cannot be read is said before', async () => {
    for (const bad of ['x', [null], [{ name: 'x' }], [{ name: 'x', mode: 'y', failback_cooldown_s: 1, members: [] }], ...[{ lb_policy: {} }, { lb_policy: 'x' }, { outage_message: {} }, { enabled: 'ja' }].map((x) => [{ name: 'x', mode: 'failover', failback_cooldown_s: 1, members: [], ...x }])]) { const file = await copy(); file.data.gateway_pools = bad; assert.equal(backup.validateBackup(file).length, 1, JSON.stringify(bad)); }
    for (const l of ['de', 'en']) for (const k of ['off', 'fewer', 'standing_in', 'ways']) assert.match(require(`../src/i18n/${l}.json`)[`st.bk.targets_${k}`], /\{\{names\}\}/);
  });
});
