'use strict';

// „Eine Seite eine Stunde erlauben“ through Claude Code (docs/feature-mcp.md, services/vpnDnsPages.js): always asked, only for
// a VPN device of the person, one answer for every other device, nothing dangerous — neither laid out nor let through.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { world } = require('./helpers/mcp');

let w, kim, pc, phone, foreign, free, gate, access, vd, pages, grants, answer, n = 0;

const ask = (f, params) => w.mcp.propose(access.id, { steps: [{ function: f, params }], request_key: `page-${String(++n).padStart(8, '0')}` });
const page = (params = {}) => ask('home.dns_page', { device: phone, domain: 'shop.example', ...params });
const yes = async (r) => { assert.equal(r.state, 'open', JSON.stringify(r)); await w.approve(kim, w.store.request(r.id)); return w.rest(r.id); };
const code = (c, extra) => (e) => { assert.equal(e.code, c, `${e.message} ${JSON.stringify(e.extra)}`); if (extra) assert.deepEqual(e.extra, extra); return true; };
const rows = () => w.db.prepare('SELECT * FROM dns_grants').all();
const steps = (r) => w.store.steps(r.id);

before(async () => {
  w = await world();
  w.functions._setForTest([]);
  vd = require('../src/services/vpnDns');
  pages = require('../src/services/vpnDnsPages');
  grants = require('../src/services/mcp/grants');
  require('../src/services/dns').restartDnsmasq = () => {};
  vd.allowedPlugins = () => [{ id: 'dns-demo', manifest: { permissions: { vpnDns: true, vpnDnsPages: true } } }];
  vd.control = async (op) => { assert.equal(op, 'test'); return answer; };
  vd.refreshNow = () => {};
  kim = await w.person('kim');
  const other = await w.person('lena', { passkey: false });
  pc = w.peer('werkstatt', '10.8.0.40');
  phone = w.peer('handy', '10.8.0.41', kim.id);
  foreign = w.peer('tablet', '10.8.0.42', other.id);
  free = w.peer('fernseher', '10.8.0.43');
  gate = w.peer('pi', '10.8.0.44', kim.id);
  w.db.prepare("UPDATE peers SET peer_type = 'gateway' WHERE id = ?").run(gate);
  access = await w.access(kim, pc);
  vd.set({ enabled: true, upstream: { provider: 'system' } }, { actor: { id: kim.id, name: 'kim', role: 'admin' } });
});
after(() => w.teardown());
beforeEach(() => {
  for (const t of ['mcp_requests', 'mcp_actions', 'dns_grants', 'group_members']) w.db.prepare(`DELETE FROM ${t}`).run();
  w.store.setAccess(access.id, { enabled: true, areas: { ...require('../src/services/mcp/stage').defaults(), home: 'alone' } });
  answer = { action: 'block', reason: 'list', list: 'ads', danger: false, denied: false };
});

/** The person becomes a child of a family. */
function child() {
  const g = Number(w.db.prepare("INSERT INTO groups (name, kind) VALUES (?, 'family')").run(`f${++n}`).lastInsertRowid);
  w.db.prepare("INSERT INTO group_members (group_id, user_id, role) VALUES (?, ?, 'child')").run(g, kim.id);
}

describe('Claude Code: one page for an hour', () => {
  it('asks, also when the area may act alone, opens it for one hour and takes it back', async () => {
    const r = await page({ domain: 'Shop.Example.' });
    assert.deepEqual(rows(), []);
    const [s] = steps(r);
    const t = JSON.parse(s.texts);
    assert.deepEqual(t.lines.map((l) => [l.key, l.params.word || l.params.value]), [['mcp.line.device', 'handy'], ['mcp.line.dns_page', 'shop.example'], ['mcp.line.dns_page_time', 'mcp.word.hours_1']]);
    assert.ok(!/\d\d:\d\d/.test(s.texts + s.before), 'no time of day: it would be another one when it is confirmed');
    for (const l of ['de', 'en']) for (const k of [t.title.key, t.did.key, t.sum.key, ...t.lines.flatMap((x) => [x.key, x.params.word]), ...t.warnings.map((x) => x.key)].filter(Boolean)) assert.ok(require(`../src/i18n/${l}.json`)[k], `${l} ${k}`);
    assert.equal((await yes(r)).state, 'done');
    const [g] = rows();
    assert.deepEqual([g.peer_id, g.user_id, g.domain, g.until_at - g.from_at, g.over_deny, g.over_danger, g.by_user_id], [phone, kim.id, 'shop.example', 3600_000, 0, 0, kim.id]);
    await assert.rejects(page(), code('no_change'));
    const back = await yes(await w.requests.undo(access.id, r.id));
    assert.equal(back.state, 'done');
    assert.deepEqual(rows(), []);
  });

  it('another administrator sees „a page“ and the device, never its name, and may say no', async () => {
    const mia = await w.person(`mia${++n}`, { passkey: false });
    const look = async (who, id) => JSON.stringify([(await who.get(`/api/v1/mcp/requests/${id}`).expect(200)).body, (await who.get('/api/v1/mcp/requests').expect(200)).body, (await who.get(`/api/v1/mcp/accesses/${access.id}/log`).expect(200)).body]);
    const propose = () => w.mcp.propose(access.id, { steps: [{ function: 'home.dns_page', params: { device: phone, domain: 'shop.example' } }], reason: 'kim needs shop.example', request_key: `page-${String(++n).padStart(8, '0')}` });
    const check = async (r) => {
      const theirs = await look(mia, r.id);
      assert.ok(!theirs.includes('shop.example'), theirs);
      assert.ok(!theirs.includes(w.store.request(r.id).digest), 'nothing that proves a guess');
      assert.ok(theirs.includes('mcp.word.a_page') && theirs.includes('handy'));
      const own = await look(kim, r.id);
      assert.ok(own.includes('"value":"shop.example"') && own.includes('kim needs') && !own.includes('mcp.word.a_page'));
    };
    const r = await propose();
    await check(r);
    await yes(r);
    await check(r);
    const back = await w.requests.undo(access.id, r.id); // names it as well
    assert.ok(!(await look(mia, back.id)).includes('shop.example'));
    const no = await mia.post(`/api/v1/mcp/requests/${back.id}/reject`, {}).expect(200);
    assert.equal(no.body.request.state, 'rejected');
    assert.ok(!JSON.stringify(no.body).includes('shop.example'));
    assert.equal(rows().length, 1, 'still open: taking it back was refused');
    for (const t of ['activity_log', 'notifications']) assert.ok(!JSON.stringify(w.db.prepare(`SELECT * FROM ${t}`).all()).includes('shop.example'), t);
  });

  it('asks during access for a while, too', async () => {
    const was = grants.live;
    grants.live = (id, kind) => (kind === grants.FULL ? { until: Date.now() + 3600_000 } : was(id, kind));
    try { assert.equal((await page()).state, 'open'); } finally { grants.live = was; }
  });

  it('one answer for a device of somebody else, of nobody, a gateway, a number that is not there — and for a child', async () => {
    for (const f of ['home.dns_page', 'home.dns_page_end']) for (const device of [foreign, free, gate, 99999]) await assert.rejects(ask(f, { device, domain: 'shop.example' }), code('not_found', { field: 'device' }), `${f} ${device}`);
    child();
    await assert.rejects(page(), code('not_found', { field: 'device' }));
  });

  it('nothing dangerous and nothing always blocked is laid before the person, and a whole ending is none', async () => {
    answer = { ...answer, danger: true };
    await assert.rejects(page(), code('params', { field: 'domain', reason: 'dangerous' }));
    answer = { ...answer, danger: null };
    await assert.rejects(page(), code('failed', { reason: 'ERR_UNAVAILABLE' }));
    answer = { ...answer, danger: false, denied: true };
    await assert.rejects(page(), code('params', { field: 'domain', reason: 'always_blocked' }));
    await assert.rejects(page({ domain: 'co.uk' }), code('params', { field: 'domain', reason: 'whole_ending' }));
    await assert.rejects(page({ domain: 'not a page' }), code('params', { field: 'domain', reason: 'invalid' }));
    answer = { action: 'allow', reason: 'default', danger: false, denied: false };
    await assert.rejects(page(), code('no_change'));
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM mcp_requests').get().n, 0);
  });

  it('what became dangerous, went to somebody else or became a child\'s after the question does not open', async () => {
    for (const change of [() => { answer = { ...answer, danger: true }; }, () => { answer = { ...answer, denied: true }; }, () => w.db.prepare('UPDATE peers SET user_id = NULL WHERE id = ?').run(phone), child]) {
      answer = { action: 'block', reason: 'list', list: 'ads', danger: false, denied: false };
      w.db.prepare('DELETE FROM mcp_requests').run();
      const r = await page();
      change();
      assert.notEqual((await yes(r)).state, 'done');
      assert.deepEqual(rows(), []);
      w.db.prepare('UPDATE peers SET user_id = ? WHERE id = ?').run(kim.id, phone);
    }
  });

  it('without „Nachsehen“ every answer is the same', async () => {
    w.store.setAccess(access.id, { enabled: true, areas: { ...require('../src/services/mcp/stage').defaults(), home: 'alone', read: 'off' } });
    for (const device of [phone, foreign, 99999]) await assert.rejects(page({ device }), code('refused'));
  });

  it('the endpoint itself refuses the same, whoever calls it', async () => {
    const post = (body) => kim.post('/api/v1/system/dns/pages', body);
    assert.equal((await post({ peerId: phone, domain: 'shop.example', danger: true, minutes: 900 }).expect(200)).body.ok, true);
    const [g] = rows();
    assert.equal(g.until_at - g.from_at, 3600_000, 'always one hour');
    answer = { ...answer, danger: true };
    assert.equal((await post({ peerId: phone, domain: 'phish.example', danger: true }).expect(409)).body.code, 'ERR_PAGE_DANGER');
    answer = { ...answer, danger: false, denied: true };
    assert.equal((await post({ peerId: phone, domain: 'never.example' }).expect(409)).body.code, 'ERR_PAGE_DENIED');
    const said = [];
    for (const peerId of [foreign, free, gate, 99999, 'x', null]) { const r = await post({ peerId, domain: 'shop.example' }); said.push(`${r.status} ${JSON.stringify(r.body)}`); }
    assert.equal(new Set(said).size, 1, said.join('\n'));
    // one of somebody else stays
    const o = Number(w.db.prepare("INSERT INTO dns_grants (peer_id, user_id, domain, from_at, until_at, over_deny, over_danger, by_name) SELECT id, user_id, 'x.example', ?, ?, 0, 0, 'x' FROM peers WHERE id = ?").run(Date.now(), Date.now() + 60_000, foreign).lastInsertRowid);
    const gone = (id) => kim.del(`/api/v1/system/dns/pages/${id}`);
    await gone(o).expect(404);
    assert.equal(rows().length, 2);
    assert.equal((await gone(g.id).expect(200)).body.ended, 1);
    assert.equal((await gone(g.id).expect(200)).body.ended, 0);
  });

  it('Claude in the cloud gets neither, with everything switched on and everything right about the request', async () => {
    const on = (m) => require(`../src/services/mcp/${m}`);
    const pk = w.db.prepare('SELECT id FROM admin_passkeys WHERE user_id = ?').get(kim.id).id;
    const cloud = w.store.access(on('accesses').addCloud(kim.id, { passkeyId: pk, sees: on('cloud').NAMES, areas: {} }));
    w.db.prepare('UPDATE mcp_accesses SET areas = ? WHERE id = ?').run(JSON.stringify(Object.fromEntries(Object.keys(on('stage').AREAS).map((a) => [a, 'ask']))), cloud.id);
    const params = { device: phone, domain: 'shop.example' };
    const ok = { function: 'home.check_domain', params: { domain: 'shop.example' } };
    const real = vd.control;
    let looked = 0;
    vd.control = async (...a) => { looked += 1; return real(...a); };
    const tool = async (name, args) => JSON.parse((await on('tools').call(cloud.id, name, args, { ip: null, lang: 'de' })).content[0].text);
    try {
      for (const f of ['home.dns_page', 'home.dns_page_end']) {
        const step = { function: f, params };
        for (const list of [[step], [step, step], [step, ok]]) await assert.rejects(w.mcp.propose(cloud.id, { steps: list, request_key: `page-${String(++n).padStart(8, '0')}` }), code('refused'), f);
        assert.equal((await tool('gc_describe', { function: f })).error, 'refused');
        assert.equal((await tool('gc_change', { steps: [step], request_key: `page-${String(++n).padStart(8, '0')}` })).error, 'refused');
        assert.ok(!((await tool('gc_find', { words: 'dns page' })).functions || []).some((x) => x.function === f));
      }
      assert.equal(looked, 0, 'the filter is not even asked');
      assert.deepEqual(rows(), []);
    } finally { vd.control = real; }
  });
});
