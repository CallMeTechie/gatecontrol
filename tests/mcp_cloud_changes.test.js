'use strict';

// What Claude in the cloud may propose to change (docs/feature-mcp-cloud.md „Ändern“): functions named by hand, in four areas,
// only where it may look as well, every one of them asked with the one passkey. Opening to the internet is an area of its own.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { world } = require('./helpers/mcp');

const B = '/api/v1/mcp';
const SEES = ['state', 'addresses', 'devices', 'home', 'plugins'];
const ALL = { web: 'ask', outward: 'ask', devices: 'ask', home: 'ask' };
let w, kim, accesses, stage, store, cloud, catalog, tools, pk, pc, gw, n = 0;
const connect = (areas = ALL, sees = SEES) => store.access(accesses.addCloud(kim.id, { passkeyId: pk, areas, sees }));
const change = (a, f, params) => w.mcp.propose(a.id, { steps: [{ function: f, params }], request_key: `cloud-key-${String(++n).padStart(6, '0')}` });
const code = (fn) => Promise.resolve().then(fn).then(() => null, (e) => e.code || `${e.name}: ${e.message}`);
const areasOf = (id) => { const a = accesses.areasOf(store.access(id)); return Object.fromEntries(Object.keys(ALL).map((k) => [k, a[k]])); };
const route = (domain, external = 0) => Number(w.db.prepare("INSERT INTO routes (domain, target_ip, target_port, enabled, external_enabled, route_type, peer_id, target_kind, https_enabled) VALUES (?, '10.8.0.50', 8080, 1, ?, 'http', ?, 'peer', 1)").run(domain, external, pc).lastInsertRowid);

before(async () => {
  w = await world();
  kim = await w.person('kim');
  w.functions._setForTest([]);
  [accesses, stage, store, cloud, tools] = ['accesses', 'stage', 'store', 'cloud', 'tools'].map((m) => require(`../src/services/mcp/${m}`));
  catalog = require('../src/services/mcp/catalog/changes');
  for (const e of catalog.all().values()) assert.ok(e.id);
  // the functions as they are, not those of the helper
  delete require.cache[require.resolve('../src/services/mcp/functions')];
  const real = require('../src/services/mcp/functions');
  w.functions._setForTest([...catalog.all().keys()].map((id) => real.get(id)).filter(Boolean));
  pk = w.db.prepare('SELECT id FROM admin_passkeys WHERE user_id = ?').get(kim.id).id;
  pc = w.peer('werkstatt', '10.8.0.50');
  gw = (await require('../src/services/gateways').createGateway({ name: 'keller' })).peer.id;
  w.db.prepare("INSERT INTO domains (domain, status) VALUES ('example.com', 'verified')").run();
  require('../src/services/license')._overrideForTest({ vpn_peers: -1, http_routes: -1, l4_routes: -1, gateway_peers: -1, gateway_http_targets: -1, api_tokens: true, route_auth: true, access_windows: true, peer_acl: true, share_links: true });
});
after(() => w.teardown());
beforeEach(() => { w.db.prepare('DELETE FROM mcp_requests').run(); w.db.prepare("DELETE FROM mcp_accesses WHERE kind = 'cloud'").run(); w.db.prepare('DELETE FROM routes').run(); require('../src/services/reauth')._resetForTest(); });

describe('the list', () => {
  it('names functions there are, each in its area, nothing personal and nothing that is closed', () => {
    for (const [area, ids] of Object.entries(cloud.CHANGES)) for (const id of ids) {
      const e = catalog.get(id);
      assert.ok(e, id);
      assert.equal(e.area === 'outward' ? 'web' : e.area, area, id);
      assert.ok(!e.right && !e.closed && !e.aloneWith, id);
      assert.ok(['change', 'hard'].includes(e.effect), id);
    }
  });
  it('a new function is not in it: who gets in, people, the smart home, the own computer and the server are out', () => {
    for (const id of ['routes.set_sign_in', 'routes.remove_sign_in', 'routes.allow_devices', 'routes.add_times', 'routes.new_defaults', 'routes.refusal', 'routes.accept_risk', 'routes.end_guest_link', 'routes.create', 'routes.close', 'home.pair_zigbee', 'home.remove_zigbee',
      'home.plan_channel', 'home.cancel_channel', 'home.dns_page', 'home.dns_page_end', 'home.open_for_alexa', 'home.connect_smarthome', 'home.scan', 'home.find_printers', 'home.forget_sensor', 'home.tv_rule', 'home.tv_to_household', 'home.profile_change', 'locations.change', 'gateways.locate', 'network.dns', 'server.update', 'backups.run', 'nothing.like_it']) assert.equal(cloud.mayChange(id), false, id);
  });
  it('deletes nothing, and takes nothing of Zigbee, the DNS filter or any other protection', () => {
    const mine = Object.values(cloud.CHANGES).flat();
    for (const id of mine) { assert.ok(!catalog.get(id).deletes && !/delete|remove|dissolve|forget/.test(id), id); assert.ok(!/zigbee|lampe|sensor|werbefilter: |wächter|anmeldung|zugriff/i.test(catalog.get(id).de), `${id} ${catalog.get(id).de}`); }
    for (const id of ['routes.delete', 'hosts.delete', 'pools.dissolve', 'home.switch', 'home.dns_switch', 'home.dns_settings', 'home.dns_standard', 'home.dns_exceptions', 'home.wlan_guard_switch', 'home.reconnect_zigbee', 'home.channel_job']) assert.ok(!mine.includes(id) && cloud.CLOSED.includes(id), id);
  });
  it('whatever it changes it can take back as well, but not what it made: that would be deleting', () => {
    const dir = path.join(__dirname, '../src/services/mcp/catalog/changes');
    const src = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
    const made = new Set();
    for (const id of Object.values(cloud.CHANGES).flat()) {
      const at = src.indexOf(`'${id}': {`);
      if (at < 0) continue;
      const end = src.slice(at + 1).search(/\n {2}'[a-z_]+\.[a-z_]+':/);
      const mine = src.slice(at, end < 0 ? undefined : at + 1 + end);
      for (const m of mine.matchAll(/undo: [^\n]*?function: '([a-z_.]+)'/g)) if (!cloud.mayChange(m[1])) made.add(m[1]);
    }
    assert.deepEqual([...made].filter((id) => !['routes.delete', 'hosts.delete', 'pools.dissolve'].includes(id)), []);
  });
  it('Claude finds and describes only these', async () => {
    const a = connect();
    const found = async (words) => JSON.parse((await tools.call(a.id, 'gc_find', { words }, { ip: null, lang: 'de' })).content[0].text);
    const all = JSON.stringify([await found('Anmeldung'), await found('Zugriffszeit'), await found('Zigbee'), await found('Sicherung')]);
    for (const id of ['routes.set_sign_in', 'routes.add_times', 'home.open_for_alexa', 'backups.run']) assert.ok(!all.includes(id), id);
    assert.ok(JSON.stringify(await found('Webadresse')).includes('routes.rename'));
    assert.ok((await tools.call(a.id, 'gc_describe', { function: 'routes.set_sign_in' }, { ip: null, lang: 'de' })).content[0].text.includes('refused'));
  });
  it('every one of them copes with an access that has no computer', async () => {
    const a = connect();
    const r = route('eins.example.com');
    for (const id of Object.values(cloud.CHANGES).flat()) {
      const params = {};
      for (const [k, t] of Object.entries(catalog.get(id).params)) params[k] = t.type === 'id' ? (/^(routes|hosts)/.test(id) ? r : gw) : t.type === 'int' ? t.min ?? 1 : t.type === 'boolean' ? true : t.type === 'choice' ? t.of[0] : /address|domain/.test(k) ? 'zwei.example.com' : 'x';
      for (const p of [params, Object.fromEntries(Object.entries(params).filter(([k]) => !catalog.get(id).params[k].optional))]) {
        const c = await code(() => change(a, id, p));
        assert.ok(c === null || /^[a-z_]+$/.test(c), `${id}: ${c}`);
        w.db.prepare('DELETE FROM mcp_requests').run();
      }
    }
  });
});

describe('the areas', () => {
  it('only where it may look, and opening only with changing', () => {
    for (const [areas, sees] of [[{ web: 'ask' }, ['state']], [{ devices: 'ask' }, ['addresses']], [{ home: 'ask' }, []], [{ outward: 'ask' }, SEES], [{ web: 'alone' }, SEES], [{ nonsense: 'ask' }, SEES], [{ maintenance: 'ask' }, SEES]]) assert.throws(() => connect(areas, sees), (e) => e.code === 'invalid' && e.extra.field === 'areas', JSON.stringify(areas));
    assert.deepEqual(areasOf(connect({ web: 'ask', outward: 'ask' }).id), { web: 'ask', outward: 'ask', devices: 'off', home: 'off' });
  });
  it('a section that goes takes its area along, and does not bring it back', async () => {
    const a = connect();
    await kim.put(`${B}/accesses/${a.id}`, { sees: ['state', 'devices', 'home'] }).expect(200);
    assert.deepEqual(areasOf(a.id), { web: 'off', outward: 'off', devices: 'ask', home: 'ask' });
    await kim.confirmed('put', `${B}/accesses/${a.id}`, `${B}/accesses/${a.id}/confirm`, { sees: SEES });
    assert.deepEqual(areasOf(a.id), { web: 'off', outward: 'off', devices: 'ask', home: 'ask' });
    assert.equal((await kim.put(`${B}/accesses/${a.id}`, { areas: { web: 'ask' } })).body.code, 'confirm_required');
    await kim.confirmed('put', `${B}/accesses/${a.id}`, `${B}/accesses/${a.id}/confirm`, { areas: { web: 'ask' } });
    await kim.confirmed('put', `${B}/accesses/${a.id}`, `${B}/accesses/${a.id}/confirm`, { areas: { outward: 'ask' } });
    await kim.put(`${B}/accesses/${a.id}`, { areas: { web: 'off' } }).expect(200);
    assert.deepEqual(areasOf(a.id), { web: 'off', outward: 'off', devices: 'ask', home: 'ask' });
  });
  it('whatever is written into the table', () => {
    const a = connect({}, ['state']);
    w.db.prepare('UPDATE mcp_accesses SET areas = ? WHERE id = ?').run(JSON.stringify({ ...ALL, web: 'alone', people: 'ask' }), a.id);
    assert.deepEqual(areasOf(a.id), { web: 'off', outward: 'off', devices: 'off', home: 'off' });
  });
  it('a computer does not know `web`', async () => {
    const id = (await w.access(kim, pc)).id;
    assert.equal(Object.hasOwn(accesses.areasOf(store.access(id)), 'web'), false);
    assert.equal((await kim.put(`${B}/accesses/${id}`, { areas: { web: 'ask' } })).body.code, 'invalid');
    assert.ok(!(await kim.get(B)).body.areas.some((x) => x.id === 'web'));
  });
});

describe('a change', () => {
  it('is asked, and her passkey carries it out', async () => {
    const a = connect({ web: 'ask' });
    const id = route('alt.example.com');
    const r = await change(a, 'routes.note', { id, note: 'neu' });
    assert.deepEqual([r.state, r.stage], ['open', 'ask']);
    const shown = (await kim.get(`${B}/requests/${r.id}`)).body.request;
    assert.deepEqual([shown.access.cloud, shown.access.passkey, shown.access.person, shown.access.computer], [true, 'Handy', 'Name kim', null]);
    assert.equal(w.mcp.waiting()[0].computer, 'claude.ai');
    assert.equal((await w.approve(kim, r)).status, 202);
    assert.equal((await w.rest(r.id)).state, 'done');
    assert.equal(w.db.prepare('SELECT description FROM routes WHERE id = ?').get(id).description, 'neu');
  });
  it('what it made only she takes back', async () => {
    const a = connect({ web: 'ask' });
    const r = await change(a, 'routes.add', { address: 'neu.example.com', device: pc, port: 8080, visible: 'vpn' });
    await w.approve(kim, r);
    assert.equal((await w.rest(r.id)).state, 'done', JSON.stringify(store.steps(r.id).map((x) => x.code)));
    assert.equal(await code(() => w.requests.undo(a.id, r.id)), 'refused');
    const back = (await kim.post(`${B}/requests/${r.id}/undo`).expect(201)).body.request;
    await w.approve(kim, back);
    assert.equal((await w.rest(back.id)).state, 'done');
    assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM routes WHERE domain = 'neu.example.com'").get().n, 0);
  });
  it('that opens to the internet needs that area as well, also when it is the way back', async () => {
    const id = route('offen.example.com');
    const a = connect({ web: 'ask' });
    const on = { id, [Object.keys(catalog.get('routes.visible').params).find((k) => k !== 'id')]: 'internet' };
    assert.equal(await code(() => change(a, 'routes.visible', on)), 'refused');
    assert.equal(await code(() => change(connect({ web: 'ask', outward: 'ask' }), 'routes.visible', on)), null);
  });
  it('what an open address leads through is an opening as well, whatever the function is about', async () => {
    const pools = require('../src/services/gatewayPool');
    const spare = (await require('../src/services/gateways').createGateway({ name: 'dachboden' })).peer.id;
    const pool = Number(w.db.prepare("INSERT INTO gateway_pools (name, mode, failback_cooldown_s, enabled) VALUES ('haus', 'failover', 60, 1)").run().lastInsertRowid);
    const join = (...ids) => { w.db.prepare('DELETE FROM gateway_pool_members WHERE pool_id = ?').run(pool); ids.forEach((id, i) => w.db.prepare('INSERT INTO gateway_pool_members (pool_id, peer_id, priority) VALUES (?, ?, ?)').run(pool, id, i + 1)); };
    join(gw);
    assert.ok(pools.getPool(pool));
    const through = route('tor.example.com', 1);
    w.db.prepare("UPDATE routes SET target_kind = 'gateway', peer_id = NULL, target_pool_id = ?, target_lan_host = '192.168.1.9', target_lan_port = 80 WHERE id = ?").run(pool, through);
    const away = Number(w.db.prepare("INSERT INTO peers (name, public_key, allowed_ips, enabled) VALUES ('ruht', 'k-ruht', '10.8.0.77/32', 0)").run().lastInsertRowid);
    w.db.prepare('UPDATE routes SET peer_id = ? WHERE id = ?').run(away, route('schlaf.example.com', 1));
    w.db.prepare('UPDATE gateway_meta SET proxy_port = 8080 WHERE peer_id = ?').run(gw);
    const wishes = { exchange: ['pools.gateways', { pool, gateways: String(spare) }], more: ['pools.gateways', { pool, gateways: `${gw},${spare}` }], said: ['pools.settings', { pool, message: 'Ruf an' }], woken: ['peers.switch', { id: away, on: true }], port: ['gateways.port', { id: gw, port: 8081 }] };
    const all = { web: 'ask', devices: 'ask' };
    for (const [k, [f, p]] of Object.entries(wishes)) {
      assert.equal(await code(() => change(connect(all), f, p)), 'refused', k);
      assert.equal(await code(() => change(connect({ devices: 'ask' }, ['devices']), f, p)), 'refused', `${k} without the web addresses`);
      const r = await change(connect({ ...all, outward: 'ask' }), f, p);
      const [step] = store.steps(r.id);
      assert.equal(step.effect, 'outward', k);
      assert.match(JSON.stringify(store.parse(step.texts).warnings), /behind_open/, k);
      w.db.prepare('DELETE FROM mcp_requests').run();
    }
    // … never beside anything else
    assert.equal(await code(() => w.mcp.propose(connect({ ...all, outward: 'ask' }).id, { steps: [{ function: 'peers.switch', params: { id: away, on: true } }, { function: 'routes.note', params: { id: route('notiz.example.com'), note: 'x' } }], request_key: 'cloud-key-beside-1' })), 'apart');
    // a pool that is off and comes on
    w.db.prepare('UPDATE gateway_pools SET enabled = 0 WHERE id = ?').run(pool);
    assert.equal(await code(() => change(connect(all), 'pools.settings', { pool, on: true })), 'refused');
    w.db.prepare('UPDATE gateway_pools SET enabled = 1 WHERE id = ?').run(pool);
    // less, or nothing on the internet behind it: as ever
    join(gw, spare);
    for (const [f, p] of [['pools.gateways', { pool, gateways: String(gw) }], ['pools.settings', { pool, on: false }], ['pools.settings', { pool, name: 'heim' }], ['peers.switch', { id: gw, on: false }]]) assert.equal(await code(() => change(connect(all), f, p)), null, `${f} ${JSON.stringify(p)}`);
    w.db.prepare('UPDATE routes SET external_enabled = 0').run();
    for (const [f, p] of [['pools.gateways', { pool, gateways: String(spare) }], wishes.woken, wishes.port, wishes.said]) assert.equal(await code(() => change(connect(all), f, p)), null, `closed: ${f}`);
    // opened since it was asked: not what she confirmed
    const a = connect(all);
    const r = await change(a, ...wishes.port);
    w.db.prepare('UPDATE routes SET external_enabled = 1 WHERE id = ?').run(through);
    await w.approve(kim, r);
    assert.notEqual((await w.rest(r.id)).state, 'done');
    assert.equal(w.db.prepare('SELECT proxy_port FROM gateway_meta WHERE peer_id = ?').get(gw).proxy_port, 8080);
    w.db.prepare('DELETE FROM routes').run();
    w.db.prepare('DELETE FROM gateway_pools WHERE id = ?').run(pool);
    w.db.prepare('DELETE FROM peers WHERE id IN (?, ?)').run(away, spare);
  });
  it('a certificate for an open address that rests is an opening', async () => {
    const id = route('zert.example.com', 1);
    w.db.prepare("INSERT OR REPLACE INTO tls_status (host, state) VALUES ('zert.example.com', 'paused')").run();
    assert.equal(await code(() => change(connect({ web: 'ask' }), 'routes.certificate_retry', { address: 'zert.example.com' })), 'refused');
    assert.equal(await code(() => change(connect({ web: 'ask', outward: 'ask' }), 'routes.certificate_retry', { address: 'zert.example.com' })), null);
    const only = (address) => code(() => change(connect({ web: 'ask' }), 'routes.certificate_retry', { address }));
    // a port in the VPN under the same name does not hide it
    const inside = Number(w.db.prepare("INSERT INTO routes (domain, target_ip, target_port, enabled, external_enabled, route_type, peer_id, target_kind, l4_protocol, l4_listen_port, l4_tls_mode) VALUES ('zert.example.com', '10.8.0.50', 22, 1, 0, 'l4', ?, 'peer', 'tcp', '8022', 'none')").run(pc).lastInsertRowid);
    w.db.prepare('UPDATE routes SET id = id + 1000 WHERE id = ?').run(id);
    assert.equal(await only('zert.example.com'), 'refused');
    // … nor does a further name of the host, in both ways a host can have one
    const host = Number(w.db.prepare("INSERT INTO service_bundles (name, domain, aliases, alias_mode) VALUES ('x', 'zert.example.com', '[\"auch\"]', 'redirect')").run().lastInsertRowid);
    w.db.prepare('UPDATE routes SET bundle_id = ? WHERE id = ?').run(host, id + 1000);
    w.db.prepare("INSERT OR REPLACE INTO tls_status (host, state) VALUES ('auch.zert.example.com', 'paused')").run();
    for (const mode of ['redirect', 'serve']) { w.db.prepare('UPDATE service_bundles SET alias_mode = ? WHERE id = ?').run(mode, host); assert.ok(['refused', 'not_found'].includes(await only('auch.zert.example.com')), mode); }
    assert.equal(await only('auch.zert.example.com'), 'refused');
    w.db.prepare('UPDATE routes SET external_enabled = 0').run();
    assert.equal(await only('zert.example.com'), null);
    w.db.prepare('DELETE FROM routes WHERE id IN (?, ?)').run(inside, id + 1000);
    w.db.prepare('DELETE FROM service_bundles WHERE id = ?').run(host);
  });
  it('nothing takes a home past the filter', async () => {
    assert.ok(!cloud.mayChange('home.dhcp_stop'));
    w.db.prepare("UPDATE gateway_meta SET last_health = ? WHERE peer_id = ?").run(JSON.stringify({ telemetry: { capabilities: ['dhcp', 'dns', 'netwatch'] } }), gw);
    const ask = (p) => change(connect({ home: 'ask' }), 'home.dhcp_settings', { gateway: gw, ...p });
    assert.equal(await code(() => ask({ dns: 'router' })), 'refused');
    assert.equal(await code(() => ask({ new_hours: 3 })), null, 'everything else of it goes');
  });
  it('asked before, switched off since: not carried out', async () => {
    const a = connect({ web: 'ask' });
    const r = await change(a, 'routes.note', { id: route('weg.example.com'), note: 'neu' });
    await kim.put(`${B}/accesses/${a.id}`, { areas: { web: 'off' } }).expect(200);
    await w.approve(kim, r).catch(() => {});
    assert.notEqual((await w.rest(r.id)).state, 'done');
  });
});

describe('agreeing to it', () => {
  it('with the consent: only what it may see, never opening; not chosen, nothing', async () => {
    const signIn = require('../src/services/mcp/cloudSignIn');
    const crypto = require('node:crypto');
    for (const [changes, is] of [[true, { web: 'ask', outward: 'off', devices: 'off', home: 'ask' }], [false, { web: 'off', outward: 'off', devices: 'off', home: 'off' }], [undefined, { web: 'off', outward: 'off', devices: 'off', home: 'off' }]]) {
      signIn.clear();
      w.db.prepare("INSERT INTO mcp_cloud (id, domain, on_at) VALUES (1, 'claude.example.com', 1)").run();
      const link = signIn.open(kim.id, pk);
      const ask = signIn.authorize({ response_type: 'code', client_id: signIn.CLIENT, redirect_uri: signIn.CALLBACK, code_challenge: crypto.createHash('sha256').update('v'.repeat(64)).digest('base64url'), code_challenge_method: 'S256', resource: `https://claude.example.com/mcp/${link.path}` });
      const p = `${B}/cloud/connect/${ask}`;
      const what = { sees: ['addresses', 'home'], ...(changes === undefined ? {} : { changes }) };
      assert.equal((await kim.post(`${p}/confirm`, { ...what, changes: 'yes' })).status, 400);
      const c = (await kim.post(`${p}/confirm`, what).expect(200)).body;
      const confirmation = { passkey: kim.key.get(c.passkeyOptions) };
      if (!changes) assert.notEqual((await kim.post(`${p}/agree`, { ...what, changes: true, confirmation })).status, 200, 'confirmed without it');
      const r = changes ? await kim.post(`${p}/agree`, { ...what, confirmation }) : await kim.confirmed('post', `${p}/agree`, `${p}/confirm`, what);
      const got = signIn.token({ grant_type: 'authorization_code', client_id: signIn.CLIENT, redirect_uri: signIn.CALLBACK, code: new URL(r.body.redirect).searchParams.get('code'), code_verifier: 'v'.repeat(64) });
      assert.equal(got.status, 200);
      assert.deepEqual(areasOf(w.db.prepare("SELECT id FROM mcp_accesses WHERE kind = 'cloud' AND enabled = 1").get().id), is);
    }
  });
});
