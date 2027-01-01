'use strict';

// An access list that is on and holds nobody lets nobody in (docs/groups.md, src/services/emptyLists.js).

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setup, teardown, getCsrf } = require('./helpers/setup');

let admin; let db; let peers; let users; let access; let caddy; let acl; let routes; let empty; let n = 0;
const as = (m, p, body = {}) => admin[m](`/api/v1${p}`).set('X-CSRF-Token', getCsrf()).send(body);
const person = async (x = {}) => (await users.create({ username: `person${++n}`, role: 'user', ...x })).id;
const phone = async (user = null) => (await peers.create({ name: `geraet-${++n}`, userId: user })).id;
const route = (x = {}, list = []) => {
  const row = { domain: `a${++n}.example.com`, target_ip: '10.8.0.9', target_port: 80, enabled: 1, external_enabled: 1, https_enabled: 0, route_type: 'http', acl_enabled: 1, acl_people: 1, ...x };
  const id = Number(db.prepare(`INSERT INTO routes (${Object.keys(row).join()}) VALUES (${Object.keys(row).map(() => '?').join()})`).run(...Object.values(row)).lastInsertRowid);
  acl.setAclPeers(id, list);
  return id;
};
const get = (id) => db.prepare('SELECT * FROM routes WHERE id = ?').get(id);
/** What the web server is told: the ranges of the route, null without any. */
const told = (id) => { let out; JSON.stringify(caddy.buildCaddyConfig(), (k, v) => { if (v && v['@id'] === `gc_route_${id}`) out = v; return v; }); return out ? ((out.match || []).map((m) => m.remote_ip && m.remote_ip.ranges).find(Boolean) || null) : undefined; };
const NOBODY = ['0.0.0.0/32'];

before(async () => {
  ({ agent: admin } = await setup());
  db = require('../src/db/connection').getDb();
  [peers, users, access, caddy, acl, routes] = ['peers', 'users', 'groupAccess', 'caddyConfig', 'caddyAcl', 'routes'].map((x) => require(`../src/services/${x}`));
  empty = require('../src/services/emptyLists');
  require('../src/services/license')._overrideForTest({ vpn_peers: -1, http_routes: -1, l4_routes: -1, route_auth: true, api_tokens: true, peer_acl: true });
  db.prepare("INSERT OR IGNORE INTO domains (domain, status) VALUES ('example.com', 'verified')").run();
  caddy.syncToCaddy = async () => {};
});
after(teardown);
beforeEach(() => { db.prepare('DELETE FROM routes').run(); });

describe('nobody in the list: nobody gets in', () => {
  it('whatever way it became empty', async () => {
    const [a, b, c, d] = [await phone(), await phone(), await phone(), await phone()];
    const never = route();
    const gone = route({}, [a]);
    const several = route({}, [b, c]);
    const saved = route({}, [d]);
    assert.deepEqual([told(never), told(gone).length, told(several).length], [NOBODY, 1, 2]);
    await as('delete', `/peers/${a}`).expect(200);
    await as('post', '/peers/batch', { action: 'delete', ids: [b, c] }).expect(200);
    await as('put', `/routes/${saved}`, { acl_enabled: true, acl_peers: [] }).expect(200);
    for (const id of [never, gone, several, saved]) assert.deepEqual([told(id), access.aclRanges(get(id))], [NOBODY, { configured: true, ranges: [] }], get(id).domain);
    await as('put', `/routes/${saved}`, { acl_enabled: false }).expect(200);
    assert.equal(told(saved), null, 'list off: as without one');
  });

  it('made new, only in the VPN, and with a sign-in in front as well', async () => {
    const r = await as('post', '/routes', { domain: 'neu.example.com', peer_id: await phone(), target_port: 80, https_enabled: false, acl_enabled: true, acl_peers: [] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.deepEqual(told(r.body.route.id), NOBODY);
    const inside = route({ external_enabled: 0 });
    assert.deepEqual(told(inside), NOBODY);
    const auth = route();
    db.prepare("INSERT INTO route_auth (route_id, auth_type, password_hash, email) VALUES (?, 'email_password', 'x', 'kim@example.com')").run(auth);
    assert.deepEqual(told(auth), NOBODY);
  });

  it('people and groups: without a device, disabled, deleted, or not let through', async () => {
    const [kim, alex, sam] = [await person(), await person(), await person()];
    const [pk, pa] = [await phone(kim), await phone(alex)];
    const ids = (...x) => ({ user_ids: JSON.stringify(x) });
    const [without, off, deleted, seen] = [route(ids(sam)), route(ids(kim)), route(ids(alex)), route({ ...ids(alex), acl_people: 0 })];
    assert.deepEqual([told(without), told(off).length, told(deleted).length, told(seen)], [NOBODY, 1, 1, NOBODY]);
    await as('put', `/users/${kim}/toggle`).expect(200);
    await as('delete', `/users/${alex}`).expect(200);
    assert.deepEqual([told(off), told(deleted)], [NOBODY, NOBODY]);
    assert.ok(pk && pa);
  });

  it('a device that is off or ran out stays in the list, and nobody else gets in', async () => {
    const a = await phone();
    const id = route({}, [a]);
    await as('put', `/peers/${a}/toggle`).expect(200);
    assert.equal(told(id).length, 1);
    assert.notDeepEqual(told(id), NOBODY);
  });

  it('out of a backup', async () => {
    const a = await phone();
    const [x, y] = [route({}, []), route({}, [a])];
    const [dx, dy] = [get(x).domain, get(y).domain];
    const backup = require('../src/services/backup');
    const data = JSON.parse(JSON.stringify(await backup.createBackup()));
    peers.rewriteWgConfig = async () => {};
    await backup.restoreBackup(data);
    const id = (d) => db.prepare('SELECT id FROM routes WHERE domain = ?').get(d).id;
    assert.deepEqual([told(id(dx)), told(id(dy)).length], [NOBODY, 1]);
  });

  it('what restricted no device by description stays as it was: after the update, and out of an older backup', async () => {
    const [kim, alex] = [await person(), await person()];
    const pk = await phone(kim);
    const m = require('../src/db/migrationList').migrations.find((x) => x.name === 'route_list_off');
    const seen = (id) => [kim, alex].map((u) => access.canSeeRoute(get(id), u));
    const people = { acl_people: 0, user_ids: JSON.stringify([kim]) };
    const make = () => {
      const ids = { people: route(people), group: route({ acl_people: 0 }), broken: route({ acl_people: 0, user_ids: '{' }), nobody: route({ acl_people: 0 }), on: route({ ...people, acl_people: 1, user_ids: JSON.stringify([alex]) }), ticked: route(people, [pk]) };
      const g = Number(db.prepare("INSERT INTO groups (kind, name) VALUES ('team', ?)").run(`T${++n}`).lastInsertRowid);
      db.prepare('INSERT INTO route_group_acl (route_id, group_id) VALUES (?, ?)').run(ids.group, g);
      return ids;
    };
    const check = async (ids, before) => {
      assert.deepEqual([told(ids.people), told(ids.group)], [null, null], 'as before: no device is kept out');
      assert.deepEqual([told(ids.broken), told(ids.nobody), told(ids.on)], [NOBODY, NOBODY, NOBODY]);
      assert.equal(told(ids.ticked).length, 1);
      assert.deepEqual(seen(ids.people), before);
      db.prepare("DELETE FROM activity_log WHERE event_type = 'route_list_off'").run();
      empty.report();
      empty.report();
      const logs = db.prepare("SELECT details FROM activity_log WHERE event_type = 'route_list_off'").all().map((x) => JSON.parse(x.details).items.map((i) => i.host).sort());
      assert.deepEqual(logs, [[get(ids.people).domain, get(ids.group).domain].sort()]);
      // until somebody says that it is meant
      const rows = async () => (await require('../src/services/dashboardProblems').list({ access: null })).problems.filter((p) => p.reason === 'off').map((p) => p.entry.id).sort((q, w) => q - w);
      assert.deepEqual(await rows(), [ids.people, ids.group]);
      await as('post', '/system/notices/route-list-off/dismiss', { id: ids.group }).expect(200);
      await as('post', '/system/notices/route-list-off/dismiss', { id: ids.nobody }).expect(404);
      assert.deepEqual(await rows(), [ids.people]);
      const ok = db.prepare("SELECT details FROM activity_log WHERE event_type = 'route_list_off_ok' ORDER BY id DESC LIMIT 1").get();
      assert.deepEqual([JSON.parse(ok.details).domain, Number.isInteger(JSON.parse(ok.details).userId)], [get(ids.group).domain, true]);
      // meant for the address as it was: asked again when it is reached by others, leads elsewhere, or loses its sign-in
      const auth = () => db.prepare("INSERT INTO route_auth (route_id, auth_type) VALUES (?, 'password')").run(ids.group);
      for (const [now, back] of [[{ external_enabled: 0 }, { external_enabled: 1 }], [{ target_port: 81 }, { target_port: 80 }]]) {
        const set = (x) => { for (const [k, v] of Object.entries(x)) db.prepare(`UPDATE routes SET ${k} = ? WHERE id = ?`).run(v, ids.group); };
        set(now);
        assert.deepEqual(await rows(), [ids.people, ids.group], JSON.stringify(now));
        set(back);
        assert.deepEqual(await rows(), [ids.people]);
      }
      auth();
      assert.deepEqual(await rows(), [ids.people, ids.group], 'a sign-in');
      db.prepare('DELETE FROM route_auth WHERE route_id = ?').run(ids.group);
    };
    const ids = make();
    const before = seen(ids.people);
    assert.deepEqual(before, [true, false]);
    db.exec(m.sql);
    m.run(db);
    await check(ids, before);
    // switched on again and saved: the new rule
    await as('put', `/routes/${ids.people}`, { acl_enabled: true, acl_people: false, acl_peers: [] }).expect(200);
    assert.deepEqual(told(ids.people), NOBODY);

    await as('put', `/routes/${ids.people}`, { acl_enabled: false }).expect(200);
    assert.ok(!empty.list().some((x) => x.kind === 'off'), 'switched off on purpose: not one of the update any more');

    db.prepare('DELETE FROM routes').run();
    const again = make();
    const domains = Object.fromEntries(Object.entries(again).map(([k, id]) => [k, get(id).domain]));
    const backup = require('../src/services/backup');
    const now = JSON.parse(JSON.stringify(await backup.createBackup()));
    const old = JSON.parse(JSON.stringify(now));
    delete old.data.empty_lists;
    // named there, but not among its devices: that list was not empty
    old.data.routes.push({ ...old.data.routes.find((x) => x.domain === domains.people), domain: 'fehlt.example.com', acl_peer_names: ['gibt-es-nicht'] });
    const byName = () => Object.fromEntries(Object.entries(domains).map(([k, d]) => [k, db.prepare('SELECT id FROM routes WHERE domain = ?').get(d).id]));
    peers.rewriteWgConfig = async () => {};
    await backup.restoreBackup(now);
    assert.deepEqual(told(byName().people), NOBODY, 'a file of today means what it says');
    await backup.restoreBackup(old);
    const r = byName();
    assert.deepEqual([told(r.people), told(r.group), told(r.nobody), told(r.on), told(r.ticked).length, told(db.prepare("SELECT id FROM routes WHERE domain = 'fehlt.example.com'").get().id)], [null, null, NOBODY, NOBODY, 1, NOBODY]);
  });

  it('an address counts as GateControl itself only where it really answers: tried with a listener for each setting', async () => {
    const config = require('../config/default');
    const was = { ...config.app };
    const lan = Object.values(require('node:os').networkInterfaces()).flat().filter((x) => x.family === 'IPv4' && !x.internal).map((x) => x.address);
    const answers = (host, port) => new Promise((ok) => { const c = net.connect({ host, port }); const end = (x) => { c.destroy(); ok(x); }; c.once('connect', () => end(true)); c.once('error', () => end(false)); setTimeout(() => end(false), 1500).unref(); });
    config.app.baseUrl = 'https://verwaltung.example.com';
    try {
      for (const host of ['127.0.0.1', '0.0.0.0', '::', ...lan.slice(0, 1)]) {
        const server = net.createServer((c) => c.end());
        const up = await new Promise((ok) => { server.once('error', () => ok(false)); server.listen(0, host, () => ok(true)); });
        if (!up) continue; // no IPv6 here
        Object.assign(config.app, { host, port: server.address().port });
        try {
          for (const target of ['127.0.0.1', '127.0.1.1', config.wireguard.gatewayIp, ...lan]) {
            const id = route({ domain: 'verwaltung.example.com', target_ip: target, target_port: config.app.port });
            const own = access.isManagement(get(id));
            if (own) assert.equal(await answers(target, config.app.port), true, `${target}: taken for GateControl, which listens on ${host}`);
            else if (lan.includes(target) || target.startsWith('127.')) assert.equal(await answers(target, config.app.port), false, `${target}: GateControl on ${host}, not known as such`);
            db.prepare('DELETE FROM routes').run();
          }
        } finally { await new Promise((ok) => { server.close(ok); }); }
      }
      // whichever of the two it is: both are this server
      Object.assign(config.app, { host: 'localhost', port: 3000 });
      for (const [target, is] of [['127.0.0.1', true], ['::1', true], ['localhost', true], [config.wireguard.gatewayIp, false]]) {
        const id = route({ domain: 'verwaltung.example.com', target_ip: target, target_port: 3000 });
        assert.equal(access.isManagement(get(id)), is, target);
        db.prepare('DELETE FROM routes').run();
      }
    } finally { Object.assign(config.app, was); }
  });

  it('everywhere else it is judged the same', async () => {
    const id = route();
    assert.equal(require('../src/services/routeGuard').accessOf(get(id)), 'peers');
    assert.equal(require('../src/services/mcp/catalog/changes/webstate').routeState(id).devices, 0);
    assert.deepEqual(access.aclPeers(get(id)), []);
    // forwards of a port have no such list: a switch that does nothing is not taken for one
    const port = route({ route_type: 'l4', domain: null, l4_protocol: 'tcp', l4_listen_port: '7001', external_enabled: 1 });
    assert.equal(require('../src/services/routeGuard').accessOf(get(port)), 'internet');
  });

  it('GateControl itself is not shut by it: only under its own name and port, and only when the address leads there', async () => {
    const config = require('../config/default');
    const was = config.app.baseUrl;
    const own = { domain: 'verwaltung.example.com', https_enabled: 1, target_ip: '127.0.0.1', target_port: config.app.port };
    const a = await phone();
    try {
      const base1 = 'https://verwaltung.example.com';
      for (const [base, x, is] of [[base1, {}, true], ['https://Verwaltung.Example.com.', {}, true], [base1, { target_ip: 'localhost' }, true],
        // it listens on 127.0.0.1 only: something else may have the port on every other address
        [base1, { target_ip: config.wireguard.gatewayIp }, false], [base1, { target_ip: '127.0.1.1' }, false], [base1, { target_ip: config.wireguard.host }, false],
        // whatever stands in front: the port and the scheme of GC_BASE_URL say nothing
        [`${base1}:8443`, {}, true], ['http://verwaltung.example.com', {}, true], [base1, { https_enabled: 0 }, true], [base1, { backends: '[]' }, true],
        [base1, { target_ip: '10.8.0.9' }, false], [base1, { target_port: 81 }, false], [base1, { target_kind: 'gateway' }, false],
        [base1, { backends: JSON.stringify([{ ip: '192.0.2.5', port: 8080 }]) }, false], [base1, { backends: '{' }, false], [base1, { backends: '{}' }, false],
        [base1, { peer_id: a }, false], ['https://andere.example.com', {}, false], ['kaputt', {}, false]]) {
        config.app.baseUrl = base;
        const id = route({ ...own, ...x });
        const name = `${base} ${JSON.stringify(x)}`;
        assert.equal(access.isManagement(get(id)), is, name);
        if (x.target_kind !== 'gateway') assert.deepEqual(told(id), is ? null : NOBODY, name);
        assert.deepEqual(empty.list().map((y) => y.kind), [is ? 'own' : 'shut'], name);
        assert.equal(require('../src/services/securityCheck').protectionsOf ? require('../src/services/securityCheck').protectionsOf(get(id)).ip_filter : !is, !is, name);
        db.prepare('DELETE FROM routes').run();
      }
      config.app.baseUrl = 'https://verwaltung.example.com';
      const id = route(own, [a]);
      const other = route({}, [a]);
      assert.deepEqual((await as('post', '/peers/delete-impact', { ids: [a] }).expect(200)).body, { ok: true, closes: [get(other).domain], opens: [get(id).domain] });
    } finally { config.app.baseUrl = was; }
  });
});

describe('somebody has to know', () => {
  const log = () => db.prepare("SELECT details FROM activity_log WHERE event_type = 'route_list_empty' ORDER BY id").all().map((x) => JSON.parse(x.details).items.map((i) => i.host));
  beforeEach(() => { db.prepare("DELETE FROM activity_log WHERE event_type = 'route_list_empty'").run(); require('../src/services/settings').set(empty.TOLD, '[]'); });

  it('at the start once, in one notice for all; again when another one is added, and when it was fine in between', async () => {
    const a = await phone();
    const [x, y, z] = [route(), route(), route({}, [a])];
    route({ enabled: 0 });
    route({ acl_enabled: 0 });
    empty.report();
    empty.report();
    assert.deepEqual(log(), [[get(x).domain, get(y).domain].sort()]);
    await as('delete', `/peers/${a}`).expect(200);
    assert.deepEqual(log()[1], [get(z).domain]);
    acl.setAclPeers(x, [await phone()]);
    empty.report();
    acl.setAclPeers(x, []);
    empty.report();
    assert.deepEqual(log()[2], [get(x).domain]);
  });

  for (const type of ['route_list_empty', 'route_list_own', 'route_list_off']) it(`${type}: a notice with a rule, a title and a text; the address stands only in the opened one`, () => {
    const [hub, rules, text] = ['hub', 'rules', 'text'].map((m) => require(`../src/services/notify/${m}`));
    assert.ok(rules.get(rules.eventForType(type).eventId).enabled);
    for (const lang of ['de', 'en']) {
      assert.ok(text.has(lang, `push.type.${type}`));
      const details = { count: 2, items: [{ host: 'a.example.com' }, { host: 'b.example.com' }] };
      const body = hub.coreBody(lang, type, details, {});
      assert.ok(body && !/\{\{|example/.test(body), body);
      assert.deepEqual(hub.coreFacts(lang, type, details, {}).map((f) => f.value), ['a.example.com, b.example.com']);
    }
  });

  it('stands under „Probleme“ as long as it is so', async () => {
    const id = route();
    const rows = async () => (await require('../src/services/dashboardProblems').list({ access: null })).problems.filter((p) => p.kind === 'list_empty').map((p) => p.entry.id);
    assert.deepEqual(await rows(), [id]);
    acl.setAclPeers(id, [await phone()]);
    assert.deepEqual(await rows(), []);
  });

  it('before devices are deleted: names what nobody reaches any more, and only that; looking deletes nothing', async () => {
    const [a, b] = [await phone(), await phone()];
    const [x, y] = [route({}, [a]), route({}, [a, b])];
    assert.deepEqual((await as('get', `/peers/${a}/delete-impact`).expect(200)).body.closes, [get(x).domain]);
    assert.deepEqual((await as('post', '/peers/delete-impact', { ids: [a, b] }).expect(200)).body, { ok: true, closes: [get(x).domain, get(y).domain].sort(), opens: [] });
    for (const ids of [undefined, [], ['1'], [0], 'x']) await as('post', '/peers/delete-impact', { ids }).expect(400);
    assert.ok(peers.getById(a) && peers.getById(b));
  });

  it('also when an account is disabled, somebody leaves a group, or an empty list is saved', async () => {
    const a = await phone();
    const id = route({}, [a]);
    await as('put', `/routes/${id}`, { acl_peers: [] }).expect(200);
    assert.deepEqual(log(), [[get(id).domain]]);
    const kim = await person();
    await phone(kim);
    const other = route({ user_ids: JSON.stringify([kim]) });
    access.stopCaddySync();
    access.startCaddySync({ intervalMs: 1 });
    try {
      await as('put', `/users/${kim}/toggle`).expect(200);
      for (let i = 0; i < 100 && log().length < 2; i++) await new Promise((ok) => { setTimeout(ok, 10); });
      assert.deepEqual(log()[1], [get(other).domain]);
    } finally { access.stopCaddySync(); }
  });
});

describe('the address in the VPN of a deleted device', () => {
  const ip = (id) => peers.getById(id).allowed_ips.split('/')[0];
  const sync = require('../src/services/caddySync');
  let real;
  beforeEach(() => { real = caddy.syncToCaddy; sync._resetForTest({ firstMs: 20, maxMs: 40 }); });

  for (const [how, answer] of [['does not answer', async () => { throw new Error('down'); }], ['refuses', async () => false]]) {
    it(`the web server ${how}: nobody gets it until the lists are taken over, one by one and several at once`, async () => {
      try {
        for (const several of [false, true]) {
          const list = [await phone(), await phone()];
          const ips = list.map(ip);
          caddy.syncToCaddy = answer;
          if (several) await as('post', '/peers/batch', { action: 'delete', ids: list }).expect(200);
          else for (const id of list) await as('delete', `/peers/${id}`).expect(200);
          assert.deepEqual([sync.isPending(), [...sync.released()].sort()], [true, [...ips].sort()]);
          const next = await phone();
          assert.ok(!ips.includes(ip(next)));
          // a server that was started again goes on
          sync.stop();
          caddy.syncToCaddy = async () => {};
          sync.resume();
          for (let i = 0; i < 200 && sync.released().length; i++) await new Promise((ok) => { setTimeout(ok, 10); });
          assert.deepEqual([sync.isPending(), sync.released()], [false, []]);
          assert.equal(ip(await phone()), ips[0], 'free again');
        }
      } finally { caddy.syncToCaddy = real; sync._resetForTest({ firstMs: 3000, maxMs: 60000 }); }
    });
  }

  it('the server ended before it even tried: held, and tried at the start', async () => {
    const a = await phone();
    sync.release([ip(a)]);
    sync.resume();
    for (let i = 0; i < 200 && sync.released().length; i++) await new Promise((ok) => { setTimeout(ok, 10); });
    assert.deepEqual(sync.released(), []);
  });

  it('nothing else free: refused, and it says why', async () => {
    const config = require('../config/default');
    const was = config.wireguard.subnet;
    db.prepare('DELETE FROM peers').run();
    config.wireguard.subnet = '10.8.0.0/30';
    try {
      sync.release(['10.8.0.2']);
      const r = await as('post', '/peers', { name: 'letztes' });
      assert.deepEqual([r.status, r.body.error], [r.status, require('../src/i18n/en.json')['error.peers.ips_waiting']]);
      assert.ok(r.status >= 400);
      sync._resetForTest({ firstMs: 20, maxMs: 40 });
      await as('post', '/peers', { name: 'letztes' }).expect(201);
    } finally { config.wireguard.subnet = was; }
  });
});

const BIN = [process.env.GC_CADDY_BIN, '/usr/local/bin/caddy', '/usr/bin/caddy'].find((b) => b && fs.existsSync(b));
describe('a real Caddy', { skip: BIN ? false : 'no Caddy here' }, () => {
  it('shuts the address with an empty list, and not the one without a list', async () => {
    const [shut, open, auth] = [route(), route({ acl_enabled: 0 }), route()];
    db.prepare("INSERT INTO route_auth (route_id, auth_type, password_hash, email) VALUES (?, 'email_password', 'x', 'kim@example.com')").run(auth);
    const free = () => new Promise((ok, no) => { const s = net.createServer(); s.once('error', no); s.listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => ok(p)); }); });
    const port = await free();
    const backend = http.createServer((q, s) => s.end('hier')).listen(0, '127.0.0.1');
    await new Promise((ok) => { backend.once('listening', ok); });
    const cfg = JSON.parse(JSON.stringify(caddy.buildCaddyConfig(), (k, v) => (k === 'dial' ? `127.0.0.1:${backend.address().port}` : v)));
    const all = Object.values(cfg.apps.http.servers).flatMap((s) => s.routes);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-caddy-list-'));
    fs.writeFileSync(path.join(dir, 'c.json'), JSON.stringify({ admin: { disabled: true, config: { persist: false } }, apps: { http: { servers: { s: { listen: [`127.0.0.1:${port}`], automatic_https: { disable: true }, routes: all } } } } }));
    const child = spawn(BIN, ['run', '--config', path.join(dir, 'c.json')], { env: { PATH: process.env.PATH, HOME: dir, XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir }, stdio: 'ignore' });
    const ask = (id) => new Promise((ok) => { http.get({ host: '127.0.0.1', port, path: '/', headers: { host: get(id).domain } }, (r) => { let body = ''; r.on('data', (x) => { body += x; }); r.on('end', () => ok({ status: r.statusCode, body })); }).on('error', () => ok(null)); });
    try {
      for (let i = 0; i < 100 && !(await ask(open)); i++) await new Promise((r) => { setTimeout(r, 100); });
      assert.equal((await ask(open)).body, 'hier');
      for (const id of [shut, auth]) assert.ok(!(await ask(id)).body.includes('hier'), get(id).domain);
    } finally { child.kill(); backend.close(); }
  });
});
