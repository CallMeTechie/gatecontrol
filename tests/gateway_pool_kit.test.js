'use strict';

// Gateways page with pools: the pure rules (public/js/gateway-pool-kit.js) and
// the static contract of the new views (gateway-pools-ui.js, gateways.js,
// gateway-net.js): every text exists in German and English with the same
// placeholders, no innerHTML, the tab "Funktionen" carries every switch row.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const PK = require('../public/js/gateway-pool-kit');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const de = JSON.parse(read('src/i18n/de.json'));
const en = JSON.parse(read('src/i18n/en.json'));

const gw = (id, extra) => ({ peer_id: id, name: 'G' + id, status: 'online', routes: [], health: { telemetry: {} }, ...extra });
const tel = (subnets, router) => ({ health: { telemetry: { lan_subnets: subnets.map((cidr) => ({ cidr })), default_gateway_ip: router } } });

describe('gateway-pool-kit: hash, groups, roles, status', () => {
  it('#pool/<id> ↔ { id }; anything else is no pool address', () => {
    assert.deepEqual(PK.parsePoolHash('#pool/7'), { id: 7 });
    assert.equal(PK.parsePoolHash('#pool/0'), null);
    assert.equal(PK.parsePoolHash('#pool/x'), null);
    assert.equal(PK.parsePoolHash('#gw/7'), null);
  });

  it('fleetGroups: one group per pool in priority order, a gateway in two pools in both, the rest single', () => {
    const gws = [gw(1), gw(2), gw(3), gw(4)];
    const pools = [
      { id: 10, members: [{ peer_id: 2, priority: 2 }, { peer_id: 1, priority: 1 }, { peer_id: 99, priority: 3 }] },
      { id: 11, members: [{ peer_id: 2, priority: 1 }, { peer_id: 3, priority: 2 }] },
    ];
    const r = PK.fleetGroups(gws, pools);
    assert.deepEqual(r.groups.map((g) => g.members.map((m) => m.g.peer_id)), [[1, 2], [2, 3]], 'disabled member 99 left out');
    assert.deepEqual(r.singles.map((g) => g.peer_id), [4]);
    assert.deepEqual(PK.poolsOf(pools, 2).map((p) => p.id), [10, 11]);
  });

  it('roleOf: rank, serving / reserve / recovering with minutes / offline; load balancing', () => {
    const pool = { mode: 'failover', members: [{ peer_id: 1, priority: 1, state: 'recovering', failback_at: 1000 + 5 * 60000 - 1 }, { peer_id: 2, priority: 2, state: 'active' }, { peer_id: 3, priority: 3, state: 'offline' }] };
    assert.deepEqual(PK.roleOf(pool, pool.members[1], 1000), { tone: 'blue', key: 'gwp.role.active', params: { n: 2 } });
    assert.deepEqual(PK.roleOf(pool, pool.members[0], 1000), { tone: 'amber', key: 'gwp.role.recovering_in', params: { n: 1, min: 5, left: '5:00' }, until: 1000 + 5 * 60000 - 1 });
    assert.equal(PK.roleOf(pool, { ...pool.members[0], failback_takes_routes: false }, 1000).key, 'gwp.role.recovering_reserve_in');
    assert.equal(PK.roleOf(pool, pool.members[2]).key, 'gwp.role.offline');
    // away on purpose (live state of the server): an update / a restart under way
    assert.deepEqual(PK.roleOf(pool, { ...pool.members[2], live_state: 'updating' }), { tone: 'blue', key: 'gwp.role.updating', params: { n: 3 } });
    assert.equal(PK.roleOf(pool, { ...pool.members[2], live_state: 'restarting' }).key, 'gwp.role.restarting');
    assert.equal(PK.roleOf({ ...pool, mode: 'load_balancing' }, pool.members[1]).key, 'gwp.role.lb_active');
    assert.equal(PK.roleOf(pool, { peer_id: 4, priority: 9, state: 'standby' }).key, 'gwp.role.standby');
    assert.equal(PK.activeMember({ active_peer_ids: [2], members: pool.members }).peer_id, 2);
    assert.equal(PK.activeMember({ active_peer_ids: [], members: pool.members }), null);
  });

  it('reserve check: a standby that misses targets → "teilweise geschützt", amber member tag; no data keeps today\'s wording', () => {
    const routes = [{ id: 1 }, { id: 2 }];
    const pool = (reserve, extra) => ({ mode: 'failover', status: 'protected', routes, active_peer_ids: [1], ...extra,
      members: [{ peer_id: 1, priority: 1, state: 'active', reserve: null }, { peer_id: 2, priority: 2, state: 'standby', reserve }] });
    const miss = { total: 2, checked: 2, reachable: 1, missing: [{ id: 2, domain: 'phoscon.example.com' }] };
    const p = pool(miss);
    assert.equal(PK.effectiveStatus(p), 'partial');
    assert.equal(PK.statusTone('partial'), 'amber');
    assert.deepEqual(PK.reserveGap(p, p.members[1]), { k: 1, n: 2, missing: miss.missing });
    assert.deepEqual(PK.roleOf(p, p.members[1]), { tone: 'amber', key: 'gwp.role.standby_partial', params: { n: 2 } });
    assert.equal(PK.nextStandby(p).peer_id, 2);
    // reaches everything / reports nothing / load balancing / not "protected" anyway: unchanged
    const ok = pool({ total: 2, checked: 2, reachable: 2, missing: [] });
    assert.equal(PK.effectiveStatus(ok), 'protected');
    assert.equal(PK.roleOf(ok, ok.members[1]).key, 'gwp.role.standby');
    assert.equal(PK.effectiveStatus(pool(null)), 'protected');
    assert.equal(PK.reserveGap(pool(null), pool(null).members[1]), null);
    assert.equal(PK.effectiveStatus(pool(miss, { mode: 'load_balancing' })), 'protected');
    assert.equal(PK.effectiveStatus(pool(miss, { status: 'no_reserve' })), 'no_reserve');
    assert.equal(PK.effectiveStatus({ ...p, status: 'partial' }), 'partial', 'the server may say it itself');
  });

  it('reach check: the same rules for every member — the serving one says "erreicht nicht alle Ziele" too', () => {
    const miss = { total: 3, checked: 2, reachable: 1, missing: [{ id: 2, domain: 'b.example.com' }] };
    const ok = { total: 3, checked: 2, reachable: 2, missing: [] };
    const pool = (a, b, extra) => ({ mode: 'failover', status: 'protected', active_peer_ids: [1], ...extra,
      routes: [{ id: 1, enabled: 1 }, { id: 2, enabled: 1 }, { id: 3, enabled: 1, on_demand: true }, { id: 4, enabled: 0 }],
      members: [{ peer_id: 1, priority: 1, state: 'active', reserve: a }, { peer_id: 2, priority: 2, state: 'standby', reserve: b }] });
    const both = pool(miss, miss);
    assert.equal(PK.stateKey(both, both.members[0]), 'active_partial');
    assert.equal(PK.stateKey(both, both.members[1]), 'standby_partial');
    assert.deepEqual(PK.roleOf(both, both.members[0]), { tone: 'amber', key: 'gwp.role.active_partial', params: { n: 1 } });
    assert.deepEqual(PK.reserveGap(both, both.members[0]), { k: 2, n: 3, missing: miss.missing });
    const fine = pool(ok, ok);
    assert.equal(PK.stateKey(fine, fine.members[0]), 'active');
    assert.equal(PK.stateKey(fine, fine.members[1]), 'standby');
    assert.deepEqual(PK.roleOf(fine, fine.members[0]), { tone: 'blue', key: 'gwp.role.active', params: { n: 1 } });
    const lb = pool(miss, ok, { mode: 'load_balancing', active_peer_ids: [1, 2] });
    lb.members[1].state = 'active';
    assert.equal(PK.stateKey(lb, lb.members[0]), 'lb_active_partial');
    assert.equal(PK.stateKey(lb, lb.members[1]), 'lb_active');
    assert.equal(PK.roleOf(lb, lb.members[0]).key, 'gwp.role.lb_active_partial');
    // no data: no claim; away on purpose; offline
    assert.equal(PK.stateKey(pool(null, null), pool(null, null).members[0]), 'active');
    assert.equal(PK.stateKey(both, { peer_id: 3, state: 'offline', live_state: 'updating' }), 'updating');
    assert.equal(PK.stateKey(both, { peer_id: 3, state: 'recovering' }), 'recovering');
    assert.equal(PK.stateKey(both, null), 'offline');
    // a switched-off route is not counted (the fallback count when the server sends no total)
    assert.deepEqual(PK.liveRoutes(both).map((r) => r.id), [1, 2, 3]);
    assert.equal(PK.reserveGap(both, { state: 'standby', reserve: { checked: 2, reachable: 1, missing: [] } }).n, 3);
  });

  it('checkedReach: routes "nur bei Bedarf" do not count in "x von n Routen erreichbar"', () => {
    const g = gw(1, { on_demand_route_ids: [7], health: { telemetry: {}, route_reachability: [{ route_id: 6, reachable: true }, { route_id: 7, reachable: false }] } });
    assert.deepEqual(PK.checkedReach(g).map((r) => r.route_id), [6]);
    assert.equal(PK.checkedReach(gw(2)).length, 0);
    const checks = PK.healthChecks(g, { status: 'online' });
    const routes = checks.find((c) => c.key === 'gwp.state.routes');
    assert.deepEqual(routes.params, { up: 1, n: 1 });
    assert.equal(routes.tone, 'ok');
  });

  it('reserve check: the gap counts against what the member stands by for (pool routes + routes pinned to its partners)', () => {
    // one pool route, two routes pinned to the partner — the standby misses one of the pinned ones
    const miss = { total: 3, checked: 3, reachable: 2, missing: [{ id: 9, domain: 'drucker.example.com' }] };
    const p = { mode: 'failover', status: 'partial', routes: [{ id: 1 }], active_peer_ids: [1],
      members: [{ peer_id: 1, priority: 1, state: 'active', reserve: null }, { peer_id: 2, priority: 2, state: 'standby', reserve: miss }] };
    assert.deepEqual(PK.reserveGap(p, p.members[1]), { k: 2, n: 3, missing: miss.missing });
    // an answer without `total` (older server): the pool's routes, as before
    assert.deepEqual(PK.reserveGap({ ...p, routes: [{ id: 1 }, { id: 2 }] }, { reserve: { checked: 2, reachable: 1, missing: [{ id: 2 }] } }), { k: 1, n: 2, missing: [{ id: 2 }] });
  });

  it('feature chips of a fleet card: a few names, the rest behind "+N"', () => {
    assert.equal(PK.CHIP_LIMIT, 3);
    assert.deepEqual(PK.featureChips(['netwatch', 'inetq', 'presence']), { shown: ['netwatch', 'inetq', 'presence'], more: [] });
    assert.deepEqual(PK.featureChips(['print', 'cameras']), { shown: ['print', 'cameras'], more: [] });
    // a fourth one folds: the names stay one row of the card
    assert.deepEqual(PK.featureChips(['print', 'cameras', 'radio', 'ai']), { shown: ['print', 'cameras', 'radio'], more: ['ai'] });
    // six switched on: three names and "+3"
    const many = PK.featureChips(['print', 'cameras', 'radio', 'ai', 'cache', 'netwatch']);
    assert.deepEqual(many, { shown: ['print', 'cameras', 'radio'], more: ['ai', 'cache', 'netwatch'] });
    assert.deepEqual(PK.featureChips(PK.CHIP_KEYS).more.length, PK.CHIP_KEYS.length - 3);
    assert.deepEqual(PK.featureChips(['print', 'cameras', 'radio', 'ai', 'cache', 'dns'], 2), { shown: ['print', 'cameras'], more: ['radio', 'ai', 'cache', 'dns'] });
    // nothing on, no data, unknown or repeated keys
    assert.deepEqual(PK.featureChips([]), { shown: [], more: [] });
    assert.deepEqual(PK.featureChips(undefined), { shown: [], more: [] });
    assert.deepEqual(PK.featureChips(['print', 'print', 'teleport', null, 'ai']), { shown: ['print', 'ai'], more: [] });
  });

  it('feature chips: every key has a name in German and English, the same list as the server', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const de = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src/i18n/de.json'), 'utf8'));
    const en = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src/i18n/en.json'), 'utf8'));
    for (const k of PK.CHIP_KEYS) assert.ok(de['gwp.fname.' + k] && en['gwp.fname.' + k], k);
    for (const k of ['gwp.card.features', 'gwp.card.features_more', 'gwp.rt.pinned_ok', 'gwp.rt.pinned_missing', 'gwp.routes.reserve_for']) assert.ok(de[k] && en[k], k);
    assert.deepEqual(PK.CHIP_KEYS, require('../src/services/gatewayFeatures').CHIP_KEYS);
  });

  it('statusTone covers every server status', () => {
    for (const s of ['protected', 'partial', 'on_reserve', 'no_reserve', 'single', 'down', 'off']) assert.ok(['green', 'amber', 'red', 'grey'].includes(PK.statusTone(s)), s);
    assert.equal(PK.statusTone('protected'), 'green');
    assert.equal(PK.statusTone('down'), 'red');
  });
});

describe('gateway-pool-kit: failback presets and durations', () => {
  it('the presets of the former page, proposal from the platform of the first gateway', () => {
    assert.deepEqual(PK.COOLDOWN_PRESETS.map((p) => p.s), [30, 60, 180, 600, 900, 1800, 3600]);
    assert.equal(PK.proposeCooldown('synology').s, 900);
    assert.equal(PK.proposeCooldown('proxmox').s, 600);
    assert.equal(PK.proposeCooldown('rpi').s, 180);
    assert.equal(PK.proposeCooldown('linux').s, 180);
    assert.equal(PK.proposeCooldown(null).s, 180);
    assert.equal(PK.presetFor(900).key, 'nas');
    assert.equal(PK.presetFor(901), null);
  });
  it('durations in plain words', () => {
    assert.deepEqual(PK.duration(90), { key: 'gwp.dur.s', n: 90 });
    assert.deepEqual(PK.duration(1), { key: 'gwp.dur.s_one', n: 1 });
    assert.deepEqual(PK.duration(180), { key: 'gwp.dur.min', n: 3 });
    assert.deepEqual(PK.duration(900), { key: 'gwp.dur.min', n: 15 });
    assert.deepEqual(PK.duration(3600), { key: 'gwp.dur.h_one', n: 1 });
    assert.deepEqual(PK.duration(7200), { key: 'gwp.dur.h', n: 2 });
  });
});

describe('gateway-pool-kit: same LAN and the hint card', () => {
  it('sameLan: overlapping private subnets, not with different routers, never with itself', () => {
    const a = gw(1, tel(['192.168.178.0/24'], '192.168.178.1'));
    const b = gw(2, tel(['192.168.178.0/24'], '192.168.178.1'));
    const c = gw(3, tel(['192.168.178.0/24'], '192.168.178.254'));
    const d = gw(4, tel(['192.168.0.0/16']));
    const e = gw(5, tel(['10.8.0.0/24', '172.20.0.0/16']));
    assert.equal(PK.sameLan(a, b), '192.168.178.0/24');
    assert.equal(PK.sameLan(a, c), null, 'another router: another household');
    assert.equal(PK.sameLan(a, d), '192.168.0.0/16', 'the wider subnet');
    assert.equal(PK.sameLan(a, e), null);
    assert.equal(PK.sameLan(a, a), null);
    assert.equal(PK.sameLan(gw(6, tel(['8.8.8.0/24'])), gw(7, tel(['8.8.8.0/24']))), null, 'public subnets do not count');
  });
  it('sameLan: home networks without IPv4 — overlapping unique local subnets (lan_subnets6)', () => {
    const tel6 = (subnets) => ({ health: { telemetry: { lan_subnets: [], lan_subnets6: subnets.map((cidr) => ({ iface: 'eth0', cidr })) } } });
    const a = gw(1, tel6(['fd00:db8:1::/64']));
    const b = gw(2, tel6(['fd00:db8:1:0::/64']));
    const c = gw(3, tel6(['fd00:db8:2::/64']));
    const d = gw(4, tel6(['fd00:db8::/32']));
    assert.equal(PK.sameLan(a, b), 'fd00:db8:1::/64');
    assert.equal(PK.sameLan(a, c), null);
    assert.equal(PK.sameLan(a, d), 'fd00:db8::/32', 'the wider subnet');
    assert.equal(PK.sameLan(gw(5, tel6(['2001:db8::/64'])), gw(6, tel6(['2001:db8::/64']))), null, 'global subnets do not count');
    assert.equal(PK.sameLan(gw(7, tel6(['fe80::/64'])), gw(8, tel6(['fe80::/64']))), null, 'link-local does not count');
    assert.equal(PK.sameLan(gw(9, tel6(['fd00::1::/64', 'fd00:/64', 'x'])), a), null, 'malformed entries are ignored');
    assert.deepEqual(PK.subnets6Of(a).map((x) => x.text), ['fd00:db8:1::/64']);
  });
  it('suggestion: the single gateway with most routes, a partner in the same LAN when there is one', () => {
    const a = gw(1, { ...tel(['192.168.1.0/24']), routes: [{ id: 1 }, { id: 2 }] });
    const b = gw(2, tel(['192.168.1.0/24']));
    const c = gw(3, { ...tel(['10.0.0.0/24']), routes: [{ id: 3 }] });
    assert.deepEqual(PK.suggestion([c, a, b]), { g: a, partner: b, lan: '192.168.1.0/24' });
    assert.deepEqual(PK.suggestion([c]), { g: c, partner: null, lan: null });
    assert.equal(PK.suggestion([gw(9, { never_connected: true })]), null);
  });
});

describe('gateway-pool-kit: "Zustand" of a gateway', () => {
  it('all fine: tunnel, routes, sync — ordered problems first', () => {
    const g = gw(1, { health: { config_hash: 'abc', route_reachability: [{ route_id: 1, reachable: true }, { route_id: 2, reachable: true }] } });
    const c = PK.healthChecks(g, { status: 'online', agoText: 'vor 12 s' });
    assert.deepEqual(c.map((x) => x.key), ['gwp.state.tunnel', 'gwp.state.routes', 'gwp.state.synced']);
    assert.equal(PK.overall(c), 'ok');
  });
  it('problems: offline first, unreachable routes, new devices with link, update info', () => {
    const g = gw(1, { update_available: true, health: { route_reachability: [{ route_id: 1, reachable: false }, { route_id: 2, reachable: true }] } });
    const c = PK.healthChecks(g, { status: 'online', fresh: 7, latest: '1.24.0' });
    assert.deepEqual(c.map((x) => [x.tone, x.key]), [['warn', 'gwp.state.routes'], ['warn', 'gwp.state.sync_unknown'], ['warn', 'gwp.state.new'],
      ['info', 'gwp.state.update'], ['ok', 'gwp.state.tunnel']]);
    assert.equal(c.find((x) => x.key === 'gwp.state.new').link, 'net');
    assert.equal(PK.overall(c), 'warn');
    const off = PK.healthChecks(gw(2), { status: 'offline' });
    assert.equal(off[0].key, 'gwp.state.offline');
    assert.equal(PK.overall(off), 'bad');
    assert.deepEqual(PK.healthChecks(gw(3, { never_connected: true }), {}).map((x) => x.key), ['gwp.state.never']);
  });
});

describe('gateway-pool-kit: "Zustand" names the missing listeners of TCP/UDP routes', () => {
  const texts = (c, dict) => c.map((x) => Object.keys(x.params || {}).reduce((s, p) => s.split('{{' + p + '}}').join(String(x.params[p])), dict[x.key])
    + (x.note ? ' ' + dict[x.note.key].replace('{{name}}', x.note.params.name) : ''));
  const healthy = { config_hash: 'abc', http_proxy_healthy: true, api_healthy: true, tcp_listeners: [] };

  it('a heartbeat of a gateway before the new fields: degraded stays the general hint, nothing else', () => {
    // GET /api/v1/gateways of a server before the field, and of this one for an old gateway
    for (const l4 of [undefined, { issues: [], direct: [] }]) {
      const g = gw(1, { health: { ...healthy, overall_healthy: false, l4_listeners_missing: 1 }, l4_listeners: l4 });
      const c = PK.healthChecks(g, { status: 'degraded' });
      assert.deepEqual(c.map((x) => [x.tone, x.key]), [['warn', 'gwp.state.degraded'], ['ok', 'gwp.state.tunnel'], ['ok', 'gwp.state.synced']]);
    }
  });

  it('port taken: route, protocol, port, reason and the advice — instead of the general hint', () => {
    const g = gw(1, { health: { ...healthy, overall_healthy: false, l4_listeners_missing: 1 },
      l4_listeners: { issues: [{ route_id: 9, listen_port: 5335, reason: 'port_in_use', code: 'EADDRINUSE', domain: 'dns.example.com', protocol: 'udp', reserve_of: 'DS218+' }], direct: [] } });
    const c = PK.healthChecks(g, { status: 'degraded' });
    assert.deepEqual(c.map((x) => [x.tone, x.key]), [['warn', 'gwp.state.l4_port_in_use'], ['ok', 'gwp.state.tunnel'], ['ok', 'gwp.state.synced']]);
    assert.deepEqual(c[0].params, { route: 'dns.example.com', proto: 'UDP', port: 5335, code: 'EADDRINUSE' });
    assert.equal(texts(c, de)[0], 'Route „dns.example.com“ (UDP 5335): Port 5335 ist auf diesem Gateway schon von einem anderen Dienst belegt – die Weiterleitung läuft hier nicht. Wähle in der Route einen anderen Listen-Port. Läuft das Gateway auf demselben Rechner wie der GateControl-Server, muss der Server im Host-Netz laufen (network_mode: host) – dann bedient er solche Routen selbst. (Reserve für DS218+)');
    assert.match(texts(c, en)[0], /^Route “dns\.example\.com” \(UDP 5335\): port 5335 is already taken .* Choose a different listen port in the route\. .*network_mode: host.* \(reserve for DS218\+\)$/);
    assert.equal(PK.overall(c), 'warn');
  });

  it('every reason has its line; an unknown one and a route without a name still say port and code', () => {
    const issue = (reason, extra) => ({ route_id: 4, listen_port: 80, reason, code: 'EACCES', domain: null, protocol: 'tcp', reserve_of: null, ...extra });
    const g = gw(1, { health: { ...healthy, overall_healthy: false },
      l4_listeners: { issues: [issue('permission_denied'), issue('address_unavailable'), issue('error', { code: 'EMFILE' }), issue('whatever', { code: null })] } });
    const c = PK.healthChecks(g, { status: 'degraded' });
    assert.deepEqual(c.filter((x) => x.key.startsWith('gwp.state.l4_')).map((x) => x.key),
      ['gwp.state.l4_permission_denied', 'gwp.state.l4_address_unavailable', 'gwp.state.l4_error', 'gwp.state.l4_error']);
    const t = texts(c, de);
    assert.match(t[0], /^Route „#4“ \(TCP 80\): Das Gateway darf Port 80 nicht öffnen/);
    assert.match(t[2], /Fehler EMFILE/);
    assert.match(t[3], /Fehler —/);
    assert.equal(c.some((x) => x.key === 'gwp.state.degraded'), false);
  });

  it('something else is wrong as well (proxy, API, a failing listener): the general hint stays next to the reasons', () => {
    const l4 = { issues: [{ route_id: 9, listen_port: 5335, reason: 'port_in_use', protocol: 'tcp' }] };
    for (const extra of [{ http_proxy_healthy: false }, { api_healthy: false }, { tcp_listeners: [{ port: 22, status: 'listener_failed' }] }]) {
      const c = PK.healthChecks(gw(1, { health: { ...healthy, ...extra, overall_healthy: false }, l4_listeners: l4 }), { status: 'degraded' });
      assert.deepEqual(c.filter((x) => x.tone === 'warn').map((x) => x.key), ['gwp.state.degraded', 'gwp.state.l4_port_in_use']);
    }
  });

  it('the target service holds the port itself: an info, the gateway stays "online"; not answering is a warning', () => {
    const d = (reachable) => ({ route_id: 9, listen_port: 5335, reachable, domain: 'dns.example.com', protocol: 'tcp', reserve_of: null });
    const g = gw(1, { health: { ...healthy, overall_healthy: true, l4_listeners_missing: 0 }, l4_listeners: { issues: [], direct: [d(true)] } });
    assert.equal(PK.liveOf({ ...g, state: 'online' }).key, 'online');
    const c = PK.healthChecks(g, { status: 'online' });
    assert.deepEqual(c.map((x) => [x.tone, x.key]), [['info', 'gwp.state.l4_direct'], ['ok', 'gwp.state.tunnel'], ['ok', 'gwp.state.synced']]);
    assert.equal(PK.overall(c), 'ok');
    assert.equal(texts(c, de)[0], 'Route „dns.example.com“ (TCP 5335): Das Ziel ist dieses Gateway selbst und der Zieldienst belegt Port 5335 – er wird direkt erreicht, eine Weiterleitung ist nicht nötig.');
    const down = PK.healthChecks({ ...g, l4_listeners: { direct: [d(false)] } }, { status: 'online' });
    assert.deepEqual(down[0], { tone: 'warn', key: 'gwp.state.l4_direct_down', params: { route: 'dns.example.com', proto: 'TCP', port: 5335, code: '—' }, note: null });
  });

  it('a gateway that is away says nothing about its listeners', () => {
    const g = gw(1, { health: { ...healthy }, l4_listeners: { issues: [{ route_id: 9, listen_port: 5335, reason: 'port_in_use' }], direct: [{ route_id: 8, listen_port: 53 }] } });
    assert.deepEqual(PK.healthChecks(g, { status: 'offline' }).map((x) => x.key), ['gwp.state.offline']);
  });
});

describe('gateway-pool-kit: live state (gatewayLiveState)', () => {
  const NOW = 1_000_000_000;
  it('clock: m:ss, never negative', () => {
    assert.equal(PK.clock(0), '0:00');
    assert.equal(PK.clock(-5000), '0:00');
    assert.equal(PK.clock(61_000), '1:01');
    assert.equal(PK.clock(14 * 60_000 + 59_500), '15:00');
  });
  it('liveOf: online / degraded / failback wait / updating / restarting / offline / pending', () => {
    assert.deepEqual(PK.liveOf(gw(1, { state: 'online', reachable: true }), NOW), { key: 'online', tone: 'green', hint: null });
    assert.equal(PK.liveOf(gw(1, { state: 'online', health: { overall_healthy: false } }), NOW).key, 'degraded');
    // the sliding window's offline for a heartbeat reporting a failure: degraded, not offline
    assert.equal(PK.liveOf(gw(1, { state: 'online', status: 'offline' }), NOW).key, 'degraded');
    // reachable again, the routes wait for the failback cooldown: online + countdown hint
    const back = PK.liveOf(gw(1, { state: 'online', alive: false, failback_at: NOW + 90_000, failback_takes_routes: true }), NOW);
    assert.deepEqual(back, { key: 'online', tone: 'green', hint: { key: 'gwp.live.failback_in', until: NOW + 90_000 } });
    assert.equal(PK.liveOf(gw(1, { state: 'online', failback_at: NOW + 1, failback_takes_routes: false }), NOW).hint.key, 'gwp.live.reserve_in');
    assert.equal(PK.liveOf(gw(1, { state: 'online', failback_at: NOW - 1 }), NOW).hint, null);
    // the old `status` of an update in progress is 'offline' — the state wins
    assert.deepEqual(PK.liveOf(gw(1, { state: 'updating', status: 'offline', expected_back_by: NOW + 600_000 }), NOW),
      { key: 'updating', tone: 'blue', hint: { key: 'gwp.live.expected_by', until: NOW + 600_000 } });
    assert.equal(PK.liveOf(gw(1, { state: 'restarting', status: 'offline' }), NOW).key, 'restarting');
    assert.deepEqual(PK.liveOf(gw(1, { state: 'offline', status: 'offline' }), NOW), { key: 'offline', tone: 'grey', hint: null });
    assert.equal(PK.liveOf(gw(1, { state: 'unknown', status: 'unknown' }), NOW).key, 'pending');
  });
  it('liveOf: an older server answer without `state` keeps the old rule', () => {
    assert.equal(PK.liveOf(gw(1), NOW).key, 'online');
    assert.equal(PK.liveOf(gw(1, { status: 'offline' }), NOW).key, 'offline');
    assert.equal(PK.liveOf(gw(1, { status: 'unknown' }), NOW).key, 'pending');
    assert.equal(PK.liveOf(gw(1, { health: { overall_healthy: false } }), NOW).key, 'degraded');
  });
  it('pollDelay: 5 s while a gateway is on its way back or just went away, else 30 s', () => {
    assert.equal(PK.pollDelay([gw(1, { state: 'online' })], NOW), 30000);
    assert.equal(PK.pollDelay([gw(1, { state: 'online' }), gw(2, { state: 'updating' })], NOW), 5000);
    assert.equal(PK.pollDelay([gw(2, { state: 'restarting' })], NOW), 5000);
    assert.equal(PK.pollDelay([gw(2, { state: 'online', update_state: 'updating' })], NOW), 5000);
    assert.equal(PK.pollDelay([gw(2, { state: 'online', failback_at: NOW + 1000 })], NOW), 5000);
    assert.equal(PK.pollDelay([gw(2, { state: 'offline', offline_since: NOW - 60_000 })], NOW), 5000);
    assert.equal(PK.pollDelay([gw(2, { state: 'offline', offline_since: NOW - 3_600_000 })], NOW), 30000);
    assert.equal(PK.pollDelay([], NOW), 30000);
  });
  it('healthChecks: an update / restart under way is a warning, no claims about routes or sync', () => {
    const g = gw(1, { health: { config_hash: 'abc', route_reachability: [{ route_id: 1, reachable: true }] } });
    const c = PK.healthChecks(g, { status: 'updating', agoText: 'vor 40 s', untilText: '14:20' });
    assert.deepEqual(c.map((x) => [x.tone, x.key]), [['warn', 'gwp.state.updating']]);
    assert.deepEqual(c[0].params, { ago: 'vor 40 s', time: '14:20' });
    assert.equal(PK.overall(c), 'warn');
    const fb = PK.healthChecks(g, { status: 'online', failback: { key: 'gwp.live.failback_in', left: '1:30', until: 5 } });
    assert.deepEqual(fb.find((x) => x.key === 'gwp.live.failback_in'), { tone: 'info', key: 'gwp.live.failback_in', params: { left: '1:30' }, until: 5 });
  });
});

describe('gateway-pool-kit: tab "Funktionen"', () => {
  const d = {
    features: { netwatch: { enabled: true }, inetq: { enabled: false }, presence: { enabled: true }, ups: { enabled: false } },
    dns: { enabled: true }, cache: { enabled: false }, edge: { enabled: true, mqtt: false }, zigbee: null,
    lanDiscovery: { available: true, enabled: false }, timezone: { tz: 'Europe/Berlin' },
    memory: { parts: [{ key: 'gateway', mb: 80 }, { key: 'netwatch', mb: 15 }, { key: 'edge', mb: 70 }, { key: 'mosquitto', mb: 10 }] },
  };
  it('the groups hold every switch row of gateway-net.js / gateway-home.js exactly once', () => {
    const all = PK.FEATURE_GROUPS.flatMap((g) => g.features);
    assert.deepEqual(all.slice().sort(), ['ai', 'cache', 'cameras', 'dns', 'edge', 'inetq', 'lan', 'netwatch', 'presence', 'print', 'radio', 'setuppage', 'setuppagevpn', 'timezone', 'transcode', 'ups', 'vpnnames', 'wlan', 'zigbee']);
    assert.equal(new Set(all).size, all.length);
    const net = read('public/js/gateway-net.js');
    const home = read('public/js/gateway-home.js');
    for (const k of ['netwatch', 'inetq', 'presence', 'ups', 'edge', 'zigbee', 'lan', 'print', 'ai', 'cameras', 'transcode', 'vpnnames']) assert.match(net, new RegExp("rows\\.set\\('" + k + "'"), k);
    for (const k of ['dns', 'cache', 'timezone']) assert.match(home, new RegExp("'" + k + "'\\)\\);"), k);
    // phase 3c, step 2: the row "Funk" comes from gateway-radio.js (the old Zigbee row only without it)
    assert.match(net, /rows\.set\('radio', radioRow\)/);
    assert.match(read('public/js/gateway-radio.js'), /'data-feature': 'radio'/);
    assert.equal(PK.groupOf('radio'), 'devices');
    assert.equal(PK.groupOf('zigbee'), 'devices');
    assert.equal(PK.groupOf('dns'), 'wide');
    assert.equal(PK.groupOf('ups'), 'power');
    assert.equal(PK.groupOf('print'), 'devices');
    // phase 3c, step 3: the local AI between printing and radio
    assert.equal(PK.groupOf('ai'), 'devices');
    // phase 3c, step 4: the cameras right after printing
    assert.deepEqual(PK.FEATURE_GROUPS.find((g) => g.key === 'devices').features, ['print', 'cameras', 'transcode', 'ai', 'radio', 'zigbee']);
    assert.equal(PK.memoryOf({ memory: { parts: [{ key: 'ai', mb: 2660, kind: 'ai' }] } }, 'ai'), 2660);
  });
  it('featureStates: on/off of what this gateway has; presence needs the network watch; MQTT needs edge', () => {
    const s = PK.featureStates(d);
    assert.deepEqual(s.filter((x) => x.on).map((x) => x.key), ['netwatch', 'presence', 'dns', 'edge', 'timezone']);
    assert.deepEqual(s.filter((x) => !x.on).map((x) => x.key), ['inetq', 'cache', 'mqtt', 'ups', 'lan']);
    assert.equal(PK.featureStates({ ...d, features: { ...d.features, netwatch: { enabled: false } } }).find((x) => x.key === 'presence').on, false);
    assert.deepEqual(PK.featureStates(null), []);
  });
  it('tabOff: tabs of switched-off functions', () => {
    assert.equal(PK.tabOff(d, 'net'), false);
    assert.equal(PK.tabOff(d, 'inet'), true);
    assert.equal(PK.tabOff(d, 'cache'), true);
    assert.equal(PK.tabOff(d, 'mqtt'), true);
    assert.equal(PK.tabOff(d, 'edge'), false);
    assert.equal(PK.tabOff(d, 'overview'), false);
    assert.equal(PK.tabOff(null, 'net'), false, 'unknown: not muted');
  });
  it('memoryOf: only parts the estimate names (no invented numbers); edge with its broker', () => {
    assert.equal(PK.memoryOf(d, 'netwatch'), 15);
    assert.equal(PK.memoryOf(d, 'edge'), 80);
    assert.equal(PK.memoryOf(d, 'inetq'), null);
    assert.equal(PK.memoryOf(d, 'timezone'), null);
  });
});

describe('the views: texts and safety', () => {
  const files = ['public/js/gateway-pools-ui.js', 'public/js/gateways.js', 'public/js/gateway-net.js', 'public/js/gateway-pool-kit.js', 'templates/aurora/pages/gateways.njk'];
  const placeholders = (s) => (String(s).match(/\{\{\w+\}\}/g) || []).sort();
  it('every gwp.* key exists in de.json and en.json with the same placeholders', () => {
    const keys = new Set();
    for (const f of files) for (const m of read(f).matchAll(/'(gwp\.[a-z0-9_.]+[a-z0-9_])'(?!\s*\+)/g)) keys.add(m[1]);
    // keys built from a prefix
    PK.COOLDOWN_PRESETS.forEach((p) => keys.add('gwp.cool.' + p.key));
    PK.FEATURE_GROUPS.forEach((g) => keys.add('gwp.fgrp.' + g.key));
    for (const k of ['netwatch', 'inetq', 'presence', 'dns', 'cache', 'edge', 'mqtt', 'zigbee', 'ups', 'lan', 'timezone']) keys.add('gwp.fname.' + k);
    for (const k of ['failover', 'failback', 'outage', 'restored', 'change']) { keys.add('gwp.hist.' + k); keys.add('gwp.hist.kind_' + k); }
    for (const k of ['proxy', 'api', 'dns']) { keys.add('gwp.load.' + k + '_ok'); keys.add('gwp.load.' + k + '_bad'); }
    for (const k of ['failover', 'load_balancing']) { keys.add('gwp.mode.' + k); keys.add('gwp.mode.' + k + '_d'); }
    for (const k of ['ok', 'warn', 'bad']) keys.add('gwp.state.overall_' + k);
    for (const k of ['ok', 'warn', 'bad', 'info']) keys.add('gwp.state.tone_' + k);
    for (const k of ['port_in_use', 'permission_denied', 'address_unavailable', 'error']) keys.add('gwp.state.l4_' + k);
    for (const k of ['protected', 'partial', 'on_reserve', 'no_reserve', 'single', 'down', 'off']) { keys.add('gwp.status.' + k); keys.add('gwp.status_short.' + k); }
    for (const k of ['ok', 'tight', 'too_much']) keys.add('gwp.feat.level_' + k);
    for (const k of ['active', 'lb_active', 'standby', 'standby_partial', 'active_partial', 'lb_active_partial', 'recovering', 'offline', 'updating', 'restarting']) keys.add('gwp.mstate.' + k);
    for (const k of ['active_partial', 'lb_active_partial']) keys.add('gwp.role.' + k);
    // live state: keys built from the state
    for (const k of ['updating', 'restarting']) {
      for (const x of ['gwp.live.', 'gwp.role.', 'gwp.state.', 'gwp.mem.', 'gwp.ban.first_']) keys.add(x + k);
      keys.add('gwp.live.' + k + '_card');
    }
    assert.ok(keys.size > 250, String(keys.size));
    for (const k of keys) {
      assert.ok(de[k], 'de ' + k);
      assert.ok(en[k], 'en ' + k);
      assert.deepEqual(placeholders(de[k]), placeholders(en[k]), k);
    }
    for (const k of ['gwe.tabs.features', 'gwe.tabs.off']) assert.ok(de[k] && en[k], k);
  });
  it('no innerHTML / insertAdjacentHTML / document.write in the new scripts', () => {
    for (const f of ['public/js/gateway-pools-ui.js', 'public/js/gateway-pool-kit.js']) {
      const code = read(f).split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
      assert.equal(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(code), false, f);
    }
  });
  it('the head of a gateway: "Mehr" is a real menu button; no "Gateway entfernen" (there is no such action here)', () => {
    const js = read('public/js/gateways.js');
    assert.match(js, /more\.setAttribute\('aria-haspopup', 'menu'\)/);
    assert.match(js, /menu\.setAttribute\('role', 'menu'\)/);
    assert.match(js, /b\.setAttribute\('role', 'menuitem'\)/);
    for (const a of ['compose', 'setup', 'disc-settings', 'pool-add']) assert.ok(js.includes("item('" + a + "'"), a);
    assert.doesNotMatch(js, /gateway_remove|gw-remove/);
  });
  it('"Erkannte Geräte" and "Scan-Ziele" moved to the tab "Netzwerk"', () => {
    const js = read('public/js/gateways.js');
    const ov = js.slice(js.indexOf('function overview('), js.indexOf('function netExtras('));
    assert.doesNotMatch(ov, /discoveredDevicesCard|egressCard/);
    const ex = js.slice(js.indexOf('function netExtras('), js.indexOf('var openTab'));
    assert.match(ex, /discoveredDevicesCard\(g\)/);
    assert.match(ex, /egressCard\(g\)/);
  });
});
