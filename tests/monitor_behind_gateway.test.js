'use strict';

// Uptime of a route behind a gateway (services/monitor.js): the gateway looks, not this server. target_ip of such a route is a
// placeholder (127.0.0.1), so before this fix GateControl looked at its own ports: „down“ for a service that is there, and
// „up“ for one that is gone, as soon as something of this server listened on the same port number.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const http = require('node:http');
const { setup, teardown } = require('./helpers/setup');

let db, monitor, gateways, gw, gw2, own, wake;
const row = (id) => db.prepare('SELECT * FROM routes WHERE id = ?').get(id);
function route(extra = {}) {
  const f = { domain: 'nas.example.com', target_ip: '127.0.0.1', target_port: own.address().port, route_type: 'http', target_kind: 'gateway', target_peer_id: gw, target_lan_host: '192.168.1.20', target_lan_port: 5000, enabled: 1, monitoring_enabled: 1, ...extra };
  return Number(db.prepare(`INSERT INTO routes (${Object.keys(f).join(', ')}) VALUES (${Object.keys(f).map(() => '?').join(', ')})`).run(...Object.values(f)).lastInsertRowid);
}
const events = () => db.prepare("SELECT event_type AS e FROM activity_log WHERE event_type IN ('route_up', 'route_down', 'circuit_breaker_open') ORDER BY id").all().map((x) => x.e);

before(async () => {
  await setup();
  db = require('../src/db/connection').getDb();
  require('../src/services/license')._overrideForTest({ gateway_peers: 10, http_routes: -1, l4_routes: -1 });
  gateways = require('../src/services/gateways');
  monitor = require('../src/services/monitor');
  gw = (await gateways.createGateway({ name: 'pi-keller' })).peer.id;
  gw2 = (await gateways.createGateway({ name: 'pi-dach' })).peer.id;
  // something of this server on the very port number the route names
  own = http.createServer((req, res) => res.end('GateControl')).listen(0, '127.0.0.1');
  await new Promise((ok) => { own.once('listening', ok); });
});
after(async () => { await new Promise((ok) => { own.close(ok); own.closeAllConnections(); }); teardown(); });
beforeEach((t) => {
  for (const x of ['routes', 'gateway_pool_members', 'gateway_pools', 'activity_log']) db.prepare(`DELETE FROM ${x}`).run();
  db.prepare('UPDATE gateway_meta SET alive = 1, last_health = NULL').run();
});
/** What the gateways answer: { [peerId]: answer }; → what they were asked */
function probe(t, answers) {
  const asked = [];
  t.mock.method(gateways, 'probeGatewayTarget', async (id, host, port) => { asked.push([id, host, port]); return answers[id] === undefined ? null : answers[id]; });
  wake = t.mock.method(gateways, 'notifyWol', async () => ({ success: true }));
  return asked;
}
const YES = { probed_target: '192.168.1.20:5000', probe_result: true, probe_latency_ms: 7 };
const NO = { probed_target: '192.168.1.20:5000', probe_result: false };

describe('uptime behind a gateway', () => {
  it('gone at home while this server answers on the same port number: down, not „all is well“', async (t) => {
    const asked = probe(t, { [gw]: NO });
    const id = route();
    assert.equal((await monitor.checkRouteById(id)).up, false);
    assert.equal(row(id).monitoring_status, 'down');
    assert.deepEqual(asked, [[gw, '192.168.1.20', 5000]]);
  });

  it('there at home while nothing of this server listens: up, no false alarm, and the address is not cut off', async (t) => {
    probe(t, { [gw]: YES });
    const free = await new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });
    const id = route({ target_port: free, monitoring_status: 'up', circuit_breaker_enabled: 1, circuit_breaker_threshold: 1 });
    assert.deepEqual(await monitor.checkRouteById(id), { up: true, responseTime: 7, status: 'up', changed: false });
    assert.deepEqual([row(id).monitoring_status, row(id).monitoring_response_time, row(id).circuit_breaker_status || 'closed', events()], ['up', 7, 'closed', []]);
  });

  it('nobody could look (gateway away, old, or it does not look there): what is known stays, nobody is told anything', async (t) => {
    const answers = {};
    probe(t, answers);
    const id = route({ monitoring_status: 'up', circuit_breaker_enabled: 1, circuit_breaker_threshold: 1 });
    for (const a of [undefined, { healthy: true }, { ...NO, rejected: 'out_of_lan_scope' }]) {
      answers[gw] = a;
      assert.equal(await monitor.checkRouteById(id), null, JSON.stringify(a));
      assert.deepEqual([row(id).monitoring_status, row(id).monitoring_last_check, events()], ['up', null, []]);
    }
    // then what the gateway found itself with its last sign of life counts, as long as it is there
    db.prepare('UPDATE gateway_meta SET last_health = ? WHERE peer_id = ?').run(JSON.stringify({ route_reachability: [{ route_id: id, reachable: false }] }), gw);
    db.prepare('UPDATE gateway_meta SET alive = 0 WHERE peer_id = ?').run(gw);
    assert.equal(await monitor.checkRouteById(id), null);
    db.prepare('UPDATE gateway_meta SET alive = 1 WHERE peer_id = ?').run(gw);
    assert.equal((await monitor.checkRouteById(id)).up, false);
    assert.deepEqual([row(id).monitoring_status, row(id).monitoring_response_time, events()[0]], ['down', null, 'route_down']);
    assert.doesNotMatch(db.prepare("SELECT message FROM activity_log WHERE event_type = 'route_down'").get().message, /undefined|null/);
  });

  it('through a group: the next member when the first cannot look', async (t) => {
    const asked = probe(t, { [gw2]: YES });
    const pool = Number(db.prepare("INSERT INTO gateway_pools (name, mode, enabled, failback_cooldown_s, created_at) VALUES ('Verbund', 'failover', 1, 300, 1)").run().lastInsertRowid);
    for (const [g, p] of [[gw, 1], [gw2, 2]]) db.prepare('INSERT INTO gateway_pool_members (pool_id, peer_id, priority) VALUES (?, ?, ?)').run(pool, g, p);
    const wakeUp = require('../src/services/gatewayWake');
    assert.deepEqual(wakeUp.wakeCandidates({ poolId: pool }), [gw, gw2]);
    const id = route({ target_peer_id: null, target_pool_id: pool });
    assert.equal((await monitor.checkRouteById(id)).up, true);
    assert.deepEqual(asked.map(([g]) => g), [gw, gw2]);
  });

  it('a TCP port the same way; UDP cannot be looked at like that', async (t) => {
    const asked = probe(t, { [gw]: NO });
    assert.equal((await monitor.checkRouteById(route({ domain: null, route_type: 'l4', l4_protocol: 'tcp', l4_listen_port: '2222' }))).up, false);
    assert.equal(await monitor.checkRouteById(route({ domain: null, route_type: 'l4', l4_protocol: 'udp', l4_listen_port: '2223' })), null);
    assert.equal(asked.length, 1);
  });

  it('going away wakes the device where that is wanted, but not one that is off on purpose', async (t) => {
    probe(t, { [gw]: NO });
    const wol = { monitoring_status: 'up', wol_enabled: 1, wol_mac: 'AA:BB:CC:DD:EE:FF' };
    await monitor.checkRouteById(route({ ...wol, on_demand: 1 }));
    assert.equal(wake.mock.callCount(), 0);
    await monitor.checkRouteById(route({ ...wol, domain: 'zwei.example.com' }));
    assert.equal(wake.mock.callCount(), 1);
  });

  it('a device of the VPN is looked at as before', async (t) => {
    const asked = probe(t, {});
    assert.equal((await monitor.checkRouteById(route({ target_kind: 'peer', target_peer_id: null, target_lan_host: null, target_lan_port: null }))).up, true);
    assert.equal(asked.length, 0);
  });

  it('the update forgets what was looked at on this server, and nothing else', () => {
    const { migrations } = require('../src/db/migrationList');
    const [a, b] = [route({ monitoring_status: 'down' }), route({ domain: 'b.example.com', target_kind: 'peer', target_peer_id: null, monitoring_status: 'down' })];
    db.exec(migrations.find((m) => m.name === 'monitoring_behind_gateways_anew').sql);
    assert.deepEqual([row(a).monitoring_status, row(b).monitoring_status], [null, 'down']);
  });
});
