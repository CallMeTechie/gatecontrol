'use strict';

// „Diese Seite eine Stunde erlauben“ (services/vpnDnsPages.js, docs/feature-vpn-dns-filter.md): the plugin API
// gc.vpnDns.grant / endGrant / grants / checkPage / recent with the real filter service on its real control socket and
// DNS port. The engine's own rules (order, clock): gatecontrol-gateway tests/dns_grants.test.js.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const dgram = require('node:dgram');

const STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-test-pages-'));
process.env.GC_VPNDNS_DIR = STATE;

const { dnsPackage } = require('./helpers/plugins');
const { setup, teardown, getCsrf } = require('./helpers/setup');
const H = require('./helpers/notify');
const { dnsPort: freePort } = require('./helpers/dns-port');
const { wire } = require('../src/services/vpnDnsFilter/dnsfilter-core');
const { FilterService } = require('../src/services/vpnDnsFilter/service');

const P = 'dns-demo';
const UP = '93.184.216.34';
const HOUR = 3600_000;
const OPEN = [UP];
const SHUT = ['0.0.0.0'];

let agent, csrf, db, vd, pages, hostApi, ctx, plugins, groups, svc, upstream, admin, anna, mia, boss, clock;
const dev = {};
const IP = { laptop: '10.8.0.11', phone: '10.8.0.12', tablet: '10.8.0.13', bossPc: '10.8.0.14', adminPc: '10.8.0.15', tv: '10.8.0.16', ownDns: '10.8.0.17' };

function fakeFetch(url, dest) {
  const body = url.includes('light') ? '||shop.example^\n||tracker.example^\n||both.example^\n||co.uk^\n' : '||evil.shop.example^\n||both.example^\n||phish.example^\n';
  fs.writeFileSync(dest, body);
  return Promise.resolve({ status: 200, bytes: body.length, sha256: 'x', etag: null, lastModified: null });
}

/** One query as dnsmasq sends it. → { tc, a, ttl } */
function dns(name, ip, { tcp = true } = {}) {
  const q = wire.buildQuery({ id: 7, name, qtype: wire.TYPE.A, edns: { do: false, ecs: { address: ip, sourcePrefix: 32 } } });
  const read = (b) => { const m = wire.parseResponse(b); return { tc: m.tc, a: m.answers.map((x) => [...x.rdata].join('.')), ttl: m.answers[0] ? m.answers[0].ttl : null }; };
  if (!tcp) {
    return new Promise((res, rej) => {
      const s = dgram.createSocket('udp4');
      const t = setTimeout(() => { s.close(); rej(new Error('timeout')); }, 3000);
      s.on('message', (m) => { clearTimeout(t); s.close(); res(read(m)); });
      s.send(q, vd.filterPort(), '127.0.0.1');
    });
  }
  return new Promise((res, rej) => {
    const c = net.connect(vd.filterPort(), '127.0.0.1');
    const l = Buffer.alloc(2); l.writeUInt16BE(q.length);
    let b = Buffer.alloc(0);
    c.on('connect', () => c.write(Buffer.concat([l, q]))).on('error', rej);
    c.on('data', (d) => { b = Buffer.concat([b, d]); if (b.length > 2 && b.length >= 2 + b.readUInt16BE(0)) { c.destroy(); res(read(b.subarray(2))); } });
  });
}
/** What the device gets, as dnsmasq would have it: truncated over UDP → again over TCP. */
async function ask(name, d) {
  const u = await dns(name, IP[d], { tcp: false });
  return (u.tc ? await dns(name, IP[d]) : u).a;
}

/** The host API inside a request of a person (write: a changing one). */
const as = (user, op, args, write = true) => ctx.run(P, user, write, () => hostApi.handle(plugins.get(P), 'vpnDns.' + op, args));
const grant = async (user, d, domain, o = { minutes: 60 }) => { const r = await as(user, 'grant', { target: { peerId: dev[d], domain, ...o } }); await sync(); return r; };
const refused = (code) => (e) => { assert.equal(e.code, code, e.message); return true; };
/** The service has read what the server wrote. */
const sync = () => svc.loadConfig(true);
const count = () => db.prepare('SELECT COUNT(*) AS n FROM dns_grants').get().n;
const set = async (patch) => { vd.set(patch, { actor: { id: admin, name: 'admin', role: 'admin' } }); vd.refreshNow(); await sync(); };

before(async () => {
  process.env.GC_VPNDNS_PORT = String(await freePort());
  const up = await freePort();
  process.env.GC_DNSMASQ_UPSTREAMS = `127.0.0.1#${up}`;
  upstream = dgram.createSocket('udp4');
  upstream.on('message', (m, r) => { const q = wire.parseQuery(m); upstream.send(wire.buildResponse(q, { answers: [{ name: q.name, type: wire.TYPE.A, ttl: 86400, rdata: wire.ipv4Rdata(UP) }] }), r.port, r.address); });
  await new Promise((r) => upstream.bind(up, '127.0.0.1', r));
  ({ agent } = await setup());
  csrf = getCsrf();
  db = require('../src/db/connection').getDb();
  vd = require('../src/services/vpnDns');
  pages = require('../src/services/vpnDnsPages');
  hostApi = require('../src/services/plugins/hostApi');
  ctx = require('../src/services/plugins/personContext');
  plugins = require('../src/services/plugins');
  groups = require('../src/services/groups');
  require('../src/services/dns').restartDnsmasq = () => {};

  admin = db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id;
  anna = H.makeUser('Anna'); mia = H.makeUser('Mia'); boss = H.makeUser('Boss', { role: 'admin' });
  const peer = (k, user, o = {}) => { dev[k] = Number(db.prepare('INSERT INTO peers (name, public_key, allowed_ips, enabled, peer_type, user_id, dns) VALUES (?, ?, ?, 1, ?, ?, ?)').run(k, 'k-' + k, IP[k] + '/32', 'regular', user, o.dns || null).lastInsertRowid); };
  peer('laptop', anna); peer('phone', anna); peer('tablet', mia); peer('bossPc', boss); peer('adminPc', admin); peer('tv', null); peer('ownDns', anna, { dns: '1.1.1.1' });

  const r = await agent.post('/api/v1/plugins/inspect').set('X-CSRF-Token', csrf).set('Content-Type', 'application/octet-stream').send(dnsPackage());
  assert.equal((await agent.post('/api/v1/plugins/install').set('X-CSRF-Token', csrf).send({ token: r.body.token, accept: true })).status, 200);
  assert.equal(await require('../src/services/plugins/runtime').waitRunning(P), true);
  vd.set({ enabled: true, upstream: { provider: 'system' }, deny: ['never.example'], profiles: [{ id: 'default', lists: ['ads'] }] }, { actor: { id: admin, name: 'admin', role: 'admin' } });
  vd.writeConfig();
  clock = { now: null, mono: null };
  svc = new FilterService({ stateDir: STATE, fetch: fakeFetch, watchMs: 600_000, now: () => clock.now || Date.now(), mono: () => clock.mono || performance.now() });
  await svc.start();
  for (let i = 0; i < 100 && !svc.lists.lists.has('malware'); i++) await new Promise((res) => setTimeout(res, 20));
  assert.ok(svc.lists.lists.has('malware'), 'loaded although no profile uses it');
});
after(async () => {
  if (svc) svc.stop();
  upstream.close();
  vd.stop();
  require('../src/services/dnsChain').stop();
  await plugins.stop();
  teardown();
  fs.rmSync(STATE, { recursive: true, force: true });
});
beforeEach(async () => { db.prepare('DELETE FROM dns_grants').run(); pages._ends.clear(); clock.now = clock.mono = null; svc.recent.clear(); vd.refreshNow(); await sync(); });

describe('one page for one device', () => {
  it('open with everything below it, for this device only; the rest stays blocked; ended by hand', async () => {
    assert.deepEqual(await ask('pay.shop.example', 'laptop'), SHUT);
    const g = await grant(anna, 'laptop', 'Shop.Example.');
    assert.equal(g.domain, 'shop.example');
    assert.equal(g.stronger, null);
    assert.ok(Math.abs(Date.parse(g.until) - Date.now() - HOUR) < 5000);
    assert.deepEqual(await ask('pay.shop.example', 'laptop'), OPEN);
    assert.deepEqual(await ask('pay.shop.example', 'phone'), SHUT, 'another device of the same person');
    assert.deepEqual(await ask('tracker.example', 'laptop'), SHUT);
    assert.equal((await dns('shop.example', IP.laptop)).ttl, 60);
    assert.deepEqual((await as(anna, 'grants', { who: { userId: anna } }, false)).map((x) => [x.domain, x.device, x.by.userId]), [['shop.example', 'laptop', anna]]);
    assert.equal(await as(anna, 'endGrant', { target: { id: g.id } }), 1);
    await sync();
    assert.deepEqual(await ask('shop.example', 'laptop'), SHUT);
    assert.equal(await as(anna, 'endGrant', { target: { id: g.id } }), 0);
  });

  it('two devices ask at the same moment: over UDP nobody gets an answer dnsmasq could hand to the other', async () => {
    await grant(anna, 'laptop', 'shop.example');
    const r = await Promise.all(['laptop', 'phone', 'bossPc'].map((d) => dns('shop.example', IP[d], { tcp: false })));
    assert.deepEqual(r.map((x) => [x.tc, x.a]), [[true, []], [true, []], [true, []]]);
    assert.equal((await dns('tracker.example', IP.phone, { tcp: false })).tc, false, 'other names as before');
  });

  it('the same page again replaces the running one; at most ten per device', async () => {
    await grant(anna, 'laptop', 'shop.example', { minutes: 15 });
    await grant(anna, 'laptop', 'shop.example', { minutes: 60 });
    assert.equal(count(), 1);
    for (let i = 0; i < 9; i++) await grant(anna, 'laptop', `s${i}.example`);
    await assert.rejects(grant(anna, 'laptop', 'more.example'), refused('ERR_PAGE_LIMIT'));
    await grant(anna, 'laptop', 'shop.example');
    await grant(anna, 'phone', 'more.example');
    assert.equal(count(), 11);
  });

  it('what is no page: endings, addresses, wildcards; what is no duration', async () => {
    for (const d of ['com', 'co.uk', 'github.io', 'example', '*.shop.example', '192.0.2.1', 'https://shop.example/x', '', null, 5]) {
      await assert.rejects(grant(anna, 'laptop', d), (e) => ['ERR_INVALID', 'ERR_PAGE_SUFFIX'].includes(e.code), String(d));
    }
    await assert.rejects(grant(anna, 'laptop', 'co.uk'), refused('ERR_PAGE_SUFFIX'));
    for (const o of [{}, { minutes: 0 }, { minutes: 1.5 }, { minutes: 36 * 60 + 1 }, { minutes: '60' }, { until: 'bald' }, { until: new Date(Date.now() - 1000).toISOString() }, { until: new Date(Date.now() + 37 * HOUR).toISOString() }]) {
      await assert.rejects(grant(anna, 'laptop', 'shop.example', o), refused('ERR_INVALID'), JSON.stringify(o));
    }
    await grant(anna, 'laptop', 'shop.co.uk');
    assert.equal(count(), 1);
  });
});

describe('stronger than an opened page', () => {
  it('a time and "Internet pausiert"', async () => {
    const all = { days: [1, 2, 3, 4, 5, 6, 7], from: '00:00', to: '24:00', block: 'all', categories: [], allowAlways: [] };
    await set({ profiles: [{ id: 'default' }, { name: 'Kinder', lists: ['ads'], users: [mia], schedules: [all] }] });
    try {
      const g = await grant(anna, 'tablet', 'shop.example');
      assert.equal(g.stronger, 'schedule');
      assert.deepEqual(await ask('shop.example', 'tablet'), SHUT);
      db.prepare("INSERT INTO home_internet (user_id, kind, until_at, created_at) VALUES (?, 'extend', ?, ?)").run(mia, Date.now() + HOUR, Date.now());
      vd.refreshNow(); await sync();
      assert.deepEqual(await ask('shop.example', 'tablet'), OPEN, '"Heute länger" lifts the times, the page is open');
      db.prepare("INSERT INTO home_internet (user_id, kind, until_at, created_at) VALUES (?, 'pause', ?, ?)").run(mia, Date.now() + HOUR, Date.now());
      vd.refreshNow(); await sync();
      assert.deepEqual(await ask('shop.example', 'tablet'), SHUT);
    } finally {
      db.prepare('DELETE FROM home_internet').run();
      await set({ profiles: [{ id: 'default' }] });
    }
  });

  it('a dangerous page: refused, named as such, and blocked below an opened one', async () => {
    await assert.rejects(grant(anna, 'laptop', 'phish.example'), refused('ERR_PAGE_DANGER'));
    await assert.rejects(grant(anna, 'laptop', 'phish.example', { minutes: 5, danger: true }), refused('ERR_PAGE_DANGER'));
    await assert.rejects(grant(anna, 'laptop', 'both.example'), refused('ERR_PAGE_DANGER'), 'the advertising list names it first');
    await assert.rejects(grant(anna, 'laptop', 'x.evil.shop.example'), refused('ERR_PAGE_DANGER'));
    assert.equal((await as(anna, 'checkPage', { domain: 'both.example', who: { peerId: dev.laptop } })).danger, true);
    await grant(anna, 'laptop', 'shop.example');
    assert.deepEqual(await ask('evil.shop.example', 'laptop'), SHUT);
  });

  it('… an administrator, for an own device, at most 15 minutes, said explicitly; the log names it', async () => {
    await assert.rejects(grant(admin, 'adminPc', 'phish.example', { minutes: 5 }), refused('ERR_PAGE_DANGER'));
    await assert.rejects(grant(admin, 'adminPc', 'phish.example', { minutes: 16, danger: true }), refused('ERR_INVALID'));
    for (const d of ['laptop', 'tablet', 'tv', 'bossPc']) await assert.rejects(grant(admin, d, 'phish.example', { minutes: 5, danger: true }), refused('ERR_PAGE_DANGER'), d);
    await grant(admin, 'adminPc', 'both.example', { minutes: 15, danger: true });
    assert.deepEqual(await ask('both.example', 'adminPc'), OPEN);
    const a = db.prepare("SELECT message, severity FROM activity_log WHERE event_type = 'vpn_dns_page_allowed' ORDER BY id DESC").get();
    assert.match(a.message, /both\.example/);
    assert.equal(a.severity, 'warning');
  });

  it('the list of dangerous pages is not loaded: nothing is opened, and what was open stays shut', async () => {
    await grant(anna, 'laptop', 'shop.example');
    const keep = svc.lists.lists.get('malware');
    svc.lists.lists.delete('malware'); svc._rebuildPolicy();
    try {
      assert.deepEqual(await ask('shop.example', 'laptop'), SHUT);
      await assert.rejects(grant(anna, 'laptop', 'tracker.example'), refused('ERR_UNAVAILABLE'));
    } finally { svc.lists.lists.set('malware', keep); svc._rebuildPolicy(); }
  });

  it('"Immer gesperrt": only an administrator', async () => {
    await assert.rejects(grant(anna, 'laptop', 'never.example'), refused('ERR_PAGE_DENIED'));
    await grant(admin, 'laptop', 'never.example');
    assert.deepEqual(await ask('never.example', 'laptop'), OPEN);
  });
});

describe('who', () => {
  it('not for a device of an administrator or of nobody, whatever the plugin says; not without a person', async () => {
    for (const d of ['bossPc', 'adminPc', 'tv']) await assert.rejects(grant(anna, d, 'shop.example'), refused('ERR_FORBIDDEN'), d);
    await grant(admin, 'tv', 'shop.example');
    await assert.rejects(as(anna, 'endGrant', { target: { peerId: dev.tv } }), refused('ERR_FORBIDDEN'));
    await assert.rejects(grant(anna, 'ownDns', 'shop.example'), refused('ERR_NOT_FILTERING'));
    await assert.rejects(as(anna, 'grant', { target: { peerId: 99999, domain: 'shop.example', minutes: 5 } }), refused('ERR_NOT_FOUND'));
    await assert.rejects(as(anna, 'grant', { target: { peerId: dev.laptop, domain: 'shop.example', minutes: 5 } }, false), refused('ERR_NOT_PERSON'), 'a GET changes nothing');
    await assert.rejects(hostApi.handle(plugins.get(P), 'vpnDns.grant', { target: { peerId: dev.laptop, domain: 'shop.example', minutes: 5 } }), refused('ERR_NOT_PERSON'));
  });

  it('recently blocked: only the person of the device, only while asking, never an administrator', async () => {
    await ask('tracker.example', 'tablet'); await ask('evil.shop.example', 'tablet'); await ask('never.example', 'tablet'); await ask('fine.example', 'tablet');
    const r = await as(mia, 'recent', { who: { peerId: dev.tablet } }, false);
    assert.deepEqual(r.map((e) => [e.domain, e.list, e.danger]), [['evil.shop.example', 'ads', true], ['tracker.example', 'ads', false]]);
    assert.ok(r.every((e) => e.agoSeconds < 30));
    for (const u of [anna, admin, boss]) await assert.rejects(as(u, 'recent', { who: { peerId: dev.tablet } }), refused('ERR_FORBIDDEN'));
    await assert.rejects(hostApi.handle(plugins.get(P), 'vpnDns.recent', { who: { peerId: dev.tablet } }), refused('ERR_FORBIDDEN'), 'in the background');
    await assert.rejects(as(admin, 'recent', { who: { peerId: dev.tv } }), refused('ERR_FORBIDDEN'), 'a device of nobody');
    await assert.rejects(as(mia, 'recent', { who: {} }), refused('ERR_NOT_FOUND'));
    assert.deepEqual(await as(anna, 'recent', { who: { peerId: dev.phone } }), []);
    assert.ok(!JSON.stringify(svc.status()).includes('tracker.example'));
    assert.ok(!fs.readFileSync(path.join(STATE, 'config.json'), 'utf8').includes('tracker.example'));
    await grant(mia, 'tablet', 'tracker.example');
    assert.deepEqual((await as(mia, 'recent', { who: { peerId: dev.tablet } })).map((e) => e.domain), ['evil.shop.example'], 'open by now');
  });

  it('recently blocked stays with the person: whoever gets the device next, an administrator included, sees nothing of it', async () => {
    const to = async (user) => { db.prepare('UPDATE peers SET user_id = ? WHERE id = ?').run(user, dev.laptop); vd.refreshNow(); await sync(); };
    const names = async (user) => (await as(user, 'recent', { who: { peerId: dev.laptop } }, false)).map((e) => e.domain);
    try {
      await ask('tracker.example', 'laptop');
      await to(admin);
      assert.deepEqual(await names(admin), []);
      await ask('shop.example', 'laptop');
      assert.deepEqual(await names(admin), ['shop.example']);
      await to(mia);
      assert.deepEqual(await names(mia), []);
      // the server has given it away, the filter does not know yet: still nothing of the one before
      await to(anna);
      db.prepare('UPDATE peers SET user_id = ? WHERE id = ?').run(mia, dev.laptop);
      assert.deepEqual(await names(mia), []);
      await to(null);
      await ask('both.example', 'laptop');
      assert.ok(![...svc.recent.clients.keys()].some((k) => !k.includes('@')), 'nothing is kept for a device of nobody');
    } finally { await to(anna); }
  });

  it('who loses the role or the account while the filter is asked does not open it', async () => {
    const real = vd.control;
    const during = async (sql, id, run) => { vd.control = async (...a) => { const r = await real(...a); if (a[0] === 'test') db.prepare(sql).run(id); return r; }; try { await run(); } finally { vd.control = real; } };
    try {
      await during("UPDATE users SET role = 'user' WHERE id = ?", boss, () => assert.rejects(grant(boss, 'tablet', 'never.example'), refused('ERR_PAGE_DENIED')));
      await during('UPDATE users SET enabled = 0 WHERE id = ?', anna, () => assert.rejects(grant(anna, 'phone', 'shop.example'), refused('ERR_FORBIDDEN')));
      assert.equal(count(), 0);
    } finally {
      db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(boss);
      db.prepare('UPDATE users SET enabled = 1 WHERE id = ?').run(anna);
    }
  });

  it('the permission vpnDnsPages is needed', async () => {
    const without = { ...plugins.get(P), manifest: { ...plugins.get(P).manifest, permissions: { ...plugins.get(P).manifest.permissions, vpnDnsPages: false } } };
    for (const op of ['grants', 'checkPage', 'recent', 'grant', 'endGrant']) await assert.rejects(hostApi.handle(without, 'vpnDns.' + op, {}), refused('ERR_VPN_DNS_DENIED'), op);
  });

  it('the activity log names no page', async () => {
    const g = await grant(anna, 'laptop', 'shop.example');
    await as(anna, 'endGrant', { target: { id: g.id } });
    const rows = db.prepare("SELECT message, details FROM activity_log WHERE event_type IN ('vpn_dns_page_allowed', 'vpn_dns_page_ended') ORDER BY id DESC LIMIT 2").all();
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => !(r.message + r.details).includes('shop')), JSON.stringify(rows));
  });
});

describe('the end', () => {
  it('at its time; the clock set back does not prolong it, neither in the filter nor after the next round', async () => {
    clock.now = Date.now(); clock.mono = 1_000_000;
    await grant(anna, 'laptop', 'shop.example', { minutes: 15 });
    clock.mono += 14 * 60_000; clock.now -= 5 * HOUR;
    vd.writeConfig(); await sync();
    assert.deepEqual(await ask('shop.example', 'laptop'), OPEN);
    clock.mono += 60_001;
    assert.deepEqual(await ask('shop.example', 'laptop'), SHUT);
  });

  it('the server forgets what ran out, also by the monotonic clock', async () => {
    const g = await grant(anna, 'laptop', 'shop.example');
    assert.equal(pages.sweep(), 0);
    pages._ends.set(g.id, performance.now() - 1);
    assert.deepEqual(pages.list(), []);
    assert.equal(pages.sweep(Date.now() - 5 * HOUR), 1);
    assert.equal(count(), 0);
    await grant(anna, 'laptop', 'shop.example');
    assert.equal(pages.sweep(Date.now() + HOUR), 1);
  });

  it('a restart of the server: it goes on with the time that is left', async () => {
    await grant(anna, 'laptop', 'shop.example');
    db.prepare('UPDATE dns_grants SET from_at = from_at - 3000000, until_at = until_at - 3000000').run();
    pages._ends.clear();
    vd._run.lastConfig = null;
    vd.writeConfig(); await sync();
    assert.deepEqual(await ask('shop.example', 'laptop'), OPEN);
    assert.ok(Math.abs(Date.parse(pages.list()[0].until) - Date.now() - 600_000) < 5000);
  });

  it('another person gets the device, the page switch or the protection goes off', async () => {
    await grant(anna, 'laptop', 'shop.example');
    db.prepare('UPDATE peers SET user_id = ? WHERE id = ?').run(mia, dev.laptop);
    try {
      assert.deepEqual(pages.list(), []);
      vd.writeConfig(); await sync();
      assert.deepEqual(await ask('shop.example', 'laptop'), SHUT);
      assert.equal(pages.sweep(), 1);
    } finally { db.prepare('UPDATE peers SET user_id = ? WHERE id = ?').run(anna, dev.laptop); }

    await grant(anna, 'laptop', 'shop.example');
    await ask('tracker.example', 'laptop');
    await set({ pages: { allow: false } });
    assert.equal(count(), 0);
    assert.deepEqual(await ask('shop.example', 'laptop'), SHUT);
    assert.equal(svc.recent.clients.size, 0);
    await assert.rejects(grant(anna, 'laptop', 'shop.example'), refused('ERR_PAGES_OFF'));
    await assert.rejects(as(anna, 'recent', { who: { peerId: dev.laptop } }), refused('ERR_PAGES_OFF'));
    await set({ pages: { allow: true, recent: false } });
    await assert.rejects(as(anna, 'recent', { who: { peerId: dev.laptop } }), refused('ERR_PAGES_OFF'));
    for (let i = 0; i < 100 && !svc.lists.lists.has('malware'); i++) await new Promise((res) => setTimeout(res, 20));
    await grant(anna, 'laptop', 'shop.example');
    await set({ pages: { recent: true } });
    assert.equal(count(), 1);
    for (const bad of [{ pages: true }, { pages: { allow: 1 } }, { pages: { x: true } }]) assert.throws(() => vd.set(bad, { actor: { id: admin, role: 'admin' } }), refused('ERR_INVALID'));
  });
});
