'use strict';

// A network change of Claude Code on trial (docs/feature-net-trial.md „Was Claude sieht“): confirmed, tried out for three
// minutes, kept by the person from a device that works with it, or back by itself.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { world } = require('./helpers/mcp');

const HOME = '10.8.0.40';
const PHONE = '10.8.0.9';
const OUT = '203.0.113.9';
const DAY = '2026-07-28';
const META = { 'io.modelcontextprotocol/protocolVersion': DAY, 'io.modelcontextprotocol/clientCapabilities': {} };
let w, kim, alex, phone, access, key, trials, settings, hub, told, at, n = 0;

const gc = async (name, args = {}) => {
  const r = await supertest(w.app).post('/mcp').set({ 'X-Forwarded-For': HOME, Authorization: `Bearer ${key}`, 'MCP-Protocol-Version': DAY, 'Mcp-Method': 'tools/call', 'Mcp-Name': name })
    .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: META } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return JSON.parse(r.body.result.content[0].text);
};
const steps = (list) => gc('gc_change', { steps: list.map(([f, params]) => ({ function: f, params })), request_key: `key-${String(++n).padStart(8, '0')}` });
const change = (f, params) => steps([[f, params]]);
const seen = async (id, from = OUT, who = kim) => (await who.get(`/api/v1/mcp/requests/${id}`, from).expect(200)).body.request;
const turn = async (is) => { for (let i = 0; i < 300 && !is(); i++) await new Promise((r) => { setTimeout(r, 5); }); assert.ok(is(), 'in time'); };
/** Confirmed, and the three minutes run. */
const onTrial = async (r) => { assert.equal(r.state, 'waiting', JSON.stringify(r)); await w.approve(kim, await seen(r.request)); await turn(() => { const t = w.db.prepare('SELECT state FROM net_trials ORDER BY id DESC LIMIT 1').get(); return t && t.state === 'trial'; }); return seen(r.request); };
/** What Claude hears at this moment, without waiting for the end. */
const hears = (id) => require('../src/services/mcp/tools')._told(id);
const keep = (id, from = PHONE) => kim.post(`/api/v1/net-trial/${id}/keep`, {}, from);
const over = async () => { at.up += 180000; at.wall += 180000; await trials._look(); await w.requests._idle(); };
const areas = (a) => w.store.setAccess(access.id, { enabled: true, areas: { ...require('../src/services/mcp/stage').defaults(), ...a } });
const dns = () => settings.get('custom_dns');

before(async () => {
  w = await world();
  require('../src/services/mcp/functions')._setForTest([]);
  require('../src/services/license')._overrideForTest({ api_tokens: true, custom_dns: true });
  trials = require('../src/services/netTrial');
  settings = require('../src/services/settings');
  hub = require('../src/services/notify/hub');
  kim = await w.person('kim');
  alex = await w.person('alex');
  const pc = w.peer('werkstatt', HOME);
  phone = w.peer('handy', PHONE, kim.id);
  w.peer('filter', '10.8.0.53', kim.id);
  w.peer('alex-laptop', '10.8.0.50', alex.id);
  w.peer('niemandes', '10.8.0.51');
  w.db.prepare("UPDATE peers SET client_platform = 'android' WHERE id = ?").run(phone);
  access = await w.access(kim, pc);
  key = require('../src/services/mcp/keys').issue(pc, 'demo', HOME).token;
  const [trial, mcp] = [hub.emitNetTrial, hub.emitMcp];
  hub.emitNetTrial = (what, x) => { told.push(`trial_${what}`); return trial(what, x); };
  hub.emitMcp = (what, x) => { told.push(what); return mcp(what, x); };
});
after(() => { trials.stop(); w.teardown(); });
beforeEach(async () => {
  trials.stop();
  w.db.prepare("UPDATE net_trials SET state = 'returned' WHERE state NOT IN ('kept', 'returned', 'changed', 'replaced')").run();
  trials.dropAll();
  await w.requests._idle();
  for (const t of ['mcp_requests', 'net_trials', 'notifications']) w.db.prepare(`DELETE FROM ${t}`).run();
  settings.set('custom_dns', '');
  at = { wall: Date.now(), up: 5000000, boot: 'eins' };
  trials._clock.now = () => ({ ...at });
  told = [];
  areas({ server: 'ask' });
});

describe('a network change of Claude', () => {
  it('is off until the person wants it, always asks, and stands alone', async () => {
    areas({});
    assert.equal(require('../src/services/mcp/stage').defaults().server, 'off');
    assert.equal((await change('network.dns', { servers: '10.8.0.53' })).error, 'refused');
    areas({ server: 'ask' });
    assert.equal((await steps([['network.dns', { servers: '10.8.0.53' }], ['locations.create', { name: 'Werkstatt' }]])).error, 'alone');
    for (const servers of ['10.8.0.300', 'dns.example.com', '1.1.1.1,1.1.1.1', '1.1.1.1,2.2.2.2,3.3.3.3,4.4.4.4', '::1']) assert.equal((await change('network.dns', { servers })).field, 'servers', servers);
    assert.equal((await change('network.dns', { servers: '' })).error, 'no_change');
  });

  it('confirmed, tried out, kept from the VPN: done, and the way back is a trial again', async () => {
    const r = await change('network.dns', { servers: '10.8.0.53' });
    const s = (await seen(r.request)).steps[0];
    assert.deepEqual(s.texts.warnings.map((x) => x.key), ['mcp.warn.trial_first', 'mcp.warn.trial_device', 'mcp.warn.dns_names_gone', 'mcp.warn.dns_back']);
    assert.deepEqual(s.texts.lines.map((l) => [l.key, l.params.value || l.params.to]), [['mcp.line.before', '10.8.0.1'], ['mcp.line.after', 'filter'], ['mcp.line.taken_by', undefined], ['mcp.line.for_whom', undefined]]);
    const v = await onTrial(r);
    assert.deepEqual([v.state, v.trial.state, v.trial.secondsLeft, v.trial.can, v.trial.whyNot, dns()], ['running', 'trial', 180, { keep: false, return: true }, 'not_in_vpn', '10.8.0.53']);
    assert.equal((await seen(r.request, PHONE)).trial.whyNot, 'not_fetched');
    assert.equal((await seen(r.request, PHONE, alex)).trial.whyNot, 'not_yours');
    const h = hears(r.request);
    assert.equal(h.state, 'on_trial');
    assert.ok(Math.abs(Date.parse(h.until) - Date.parse(v.trial.until)) < 5000);
    assert.ok(!JSON.stringify(h).includes('trial":'), 'no numbers of the inside');
    // the notice leads to the page
    const note = w.db.prepare("SELECT data FROM notifications WHERE event_type = 'net_trial_started'").get();
    assert.ok(note.data.includes(`/portal/claude/${r.request}`), note.data);
    assert.equal((await keep(v.trial.id, OUT)).body.code, 'not_in_vpn');
    trials.fetched(phone, 'config');
    assert.equal((await seen(r.request, PHONE)).trial.can.keep, true);
    await keep(v.trial.id).expect(200);
    await w.requests._idle();
    const done = await gc('gc_wait', { request: r.request });
    assert.deepEqual([done.state, done.steps[0].result, done.can_be_taken_back, dns()], ['done', { changed: true }, true, '10.8.0.53']);
    const back = await gc('gc_undo', { request: r.request });
    const b = await onTrial(back);
    assert.equal(dns(), '');
    await keep(b.trial.id).expect(403); // not fetched yet
    trials.fetched(phone, 'config');
    await keep(b.trial.id).expect(200);
    await w.requests._idle();
    assert.equal((await seen(r.request)).undone, true);
  });

  it('nobody says anything: back by itself, said once, and nothing to take back', async () => {
    const r = await change('network.dns', { servers: '10.8.0.53' });
    await onTrial(r);
    told.length = 0;
    await over();
    const v = await seen(r.request);
    assert.deepEqual([dns(), v.state, v.steps[0].code, v.trial.state, v.trial.code, v.undo], ['', 'failed', 'trial_returned', 'returned', 'time', false]);
    assert.deepEqual(told, ['trial_returned'], 'one notice, not two');
    const h = await gc('gc_wait', { request: r.request });
    assert.deepEqual([h.state, h.steps[0].code], ['failed', 'trial_returned']);
  });

  it('put back by hand, changed by hand meanwhile, or a backup put in', async () => {
    let r = await change('network.dns', { servers: '10.8.0.53' });
    let v = await onTrial(r);
    await alex.post(`/api/v1/net-trial/${v.trial.id}/return`, {}, OUT).expect(200);
    await w.requests._idle();
    assert.deepEqual([(await seen(r.request)).steps[0].code, dns()], ['trial_returned_now', '']);
    r = await change('network.dns', { servers: '10.8.0.53' });
    await onTrial(r);
    settings.set('custom_dns', '9.9.9.9');
    await over();
    v = await seen(r.request);
    assert.deepEqual([v.state, v.steps[0].code, dns()], ['needs_attention', 'trial_changed', '9.9.9.9']);
    r = await change('network.dns', { servers: '10.8.0.53' });
    await onTrial(r);
    trials.dropAll();
    await w.requests._idle();
    assert.equal((await seen(r.request)).steps[0].code, 'trial_replaced');
  });

  it('S4: while one is on, another is neither laid out nor confirmed for nothing', async () => {
    const one = await change('network.dns', { servers: '10.8.0.53' });
    const two = await change('network.dns', { servers: '10.8.0.54' });
    const v = await onTrial(one);
    const three = await change('network.dns', { servers: '10.8.0.55' });
    assert.equal(three.error, 'trial_running');
    assert.ok(Date.parse(three.until) > 0);
    const open = await seen(two.request);
    assert.deepEqual([open.can.approve, open.whyNot], [false, 'trial_running']);
    const c = await kim.post(`/api/v1/mcp/requests/${two.request}/confirm`, { digest: open.digest });
    assert.deepEqual([c.status, c.body.code], [409, 'trial_running']);
    await kim.post(`/api/v1/net-trial/${v.trial.id}/return`, {}, OUT).expect(200);
    await w.requests._idle();
    assert.equal((await seen(two.request)).can.approve, true);
    await onTrial(two);
    assert.equal(dns(), '10.8.0.54');
  });

  it('the server was started again meanwhile: the request waits for the same trial as before', async () => {
    const r = await change('network.dns', { servers: '10.8.0.53' });
    const v = await onTrial(r);
    await w.requests.settle();
    assert.equal(w.store.request(r.request).state, 'running');
    trials.fetched(phone, 'config');
    await keep(v.trial.id).expect(200);
    await w.requests._idle();
    assert.deepEqual([w.store.request(r.request).state, (await seen(r.request)).undo], ['done', true]);
    // over while it was down
    const q = await change('network.dns', { servers: '10.8.0.54' });
    await onTrial(q);
    at.up += 180000;
    at.wall += 180000;
    trials.beforeStart();
    await w.requests.settle();
    await trials.start();
    await w.requests._idle();
    assert.deepEqual([w.store.request(q.request).state, dns()], ['failed', '10.8.0.53']);
  });

  describe('what the person has to know before (from the review)', () => {
    /** → { lines: [[line, value]], warnings: [word or [word, server]] } */
    const page = async (r) => {
      assert.equal(r.state, 'waiting', JSON.stringify(r));
      const t = (await seen(r.request)).steps[0].texts;
      w.db.prepare('DELETE FROM mcp_requests').run();
      return { lines: t.lines.slice(0, -2).map((l) => [l.key.slice(9), l.params.word ? [l.params.word.slice(9), l.params.to].filter(Boolean).join(' ') : [l.params.value, l.params.rest].filter(Boolean).join(' '), ...(l.kind ? [l.kind] : [])]), warnings: t.warnings.slice(2, -1).map((x) => (x.params.server ? [x.key.slice(9), x.params.server] : x.key.slice(9))) };
    };

    it('S1: no DNS server that is no other computer', async () => {
      for (const servers of ['127.0.0.1', '127.1.2.3', '0.0.0.0', '255.255.255.255', '224.0.0.1', '239.1.1.1', '169.254.169.254', '240.0.0.1', '10.8.0.1,127.0.0.1']) assert.deepEqual([(await change('network.dns', { servers })).field, (await change('network.dns', { servers })).reason], ['servers', 'invalid'], servers);
    });

    it('S1: who sees what all devices look up: every server outside by itself, a device in the VPN by its name', async () => {
      assert.deepEqual(await page(await change('network.dns', { servers: '10.8.0.1, 185.66.6.66, 8.8.8.8' })), {
        lines: [['before', 'dns_own 10.8.0.1'], ['after', 'dns_own 10.8.0.1'], ['after', '185.66.6.66', 'warn'], ['after', '8.8.8.8', 'warn']], warnings: [['dns_sees', '185.66.6.66'], ['dns_sees', '8.8.8.8'], 'dns_names_gone'],
      });
      const p = await page(await change('network.dns', { servers: `10.8.0.53, ${HOME}, 10.8.0.99` }));
      assert.deepEqual(p.lines.slice(1), [['after', 'filter 10.8.0.53'], ['after', `werkstatt ${HOME}`], ['after', '10.8.0.99']]);
      assert.deepEqual(p.warnings, [['dns_sees_claude', HOME], ['dns_nobody', '10.8.0.99'], 'dns_names_gone']);
      assert.deepEqual((await page(await change('network.dns', { servers: '192.168.1.5' }))).warnings, [['dns_home', '192.168.1.5'], 'dns_names_gone']);
      settings.set('custom_dns', '8.8.8.8');
      assert.deepEqual((await page(await change('network.dns', { servers: '' }))).warnings, [], 'back to GateControl');
    });

    it('T1: „GateControl“ is only the server’s own address; a foreign default is named as one, with its warning', async () => {
      const cfg = require('../config/default').wireguard;
      const was = cfg.dns;
      cfg.dns = ['1.1.1.1'];
      try {
        settings.set('custom_dns', '10.8.0.53');
        for (const servers of ['', '1.1.1.1']) {
          const p = await page(await change('network.dns', { servers }));
          assert.deepEqual([p.lines.at(-1), p.warnings], [['after', 'dns_default 1.1.1.1', 'warn'], [['dns_sees', '1.1.1.1'], 'dns_names_gone']], servers || 'empty');
        }
        assert.deepEqual((await page(await change('network.dns', { servers: '10.8.0.1' }))).warnings, []);
      } finally { cfg.dns = was; }
    });

    it('T2: a device in the VPN that is not the person’s own sees it as well', async () => {
      for (const [servers, who] of [['10.8.0.50', 'alex-laptop (10.8.0.50)'], ['10.8.0.51', 'niemandes (10.8.0.51)']]) assert.deepEqual((await page(await change('network.dns', { servers }))).warnings, [['dns_sees', who], 'dns_names_gone']);
      assert.deepEqual((await page(await change('network.dns', { servers: '10.8.0.53' }))).warnings, ['dns_names_gone'], 'their own');
    });

    it('which devices take it over, and how they come back', async () => {
      const r = await change('network.dns', { servers: '10.8.0.53' });
      const t = (await seen(r.request)).steps[0].texts;
      assert.deepEqual([t.lines.at(-1).key, t.lines.at(-1).params.word, t.warnings.at(-1).key], ['mcp.line.for_whom', 'mcp.word.dns_takers', 'mcp.warn.dns_back']);
    });

    it('nobody would take it over: not laid out at all', async () => {
      const off = (v) => w.db.prepare('UPDATE peers SET dns = ? WHERE id = ?').run(v, phone);
      off('9.9.9.9');
      try { const r = await change('network.dns', { servers: '10.8.0.53' }); assert.deepEqual([r.field, r.reason], ['servers', 'for_nobody']); } finally { off(null); }
    });

    it('a device made the normal way: takes the new servers, keeps them after „Passt so“, has the old ones again otherwise', async () => {
      const peers = require('../src/services/peers');
      const made = await peers.create({ name: 'normal', userId: kim.id });
      const ip = w.db.prepare('SELECT allowed_ips FROM peers WHERE id = ?').get(made.id).allowed_ips.split('/')[0];
      w.db.prepare("UPDATE peers SET client_platform = 'android' WHERE id = ?").run(made.id);
      w.db.prepare('UPDATE peers SET enabled = 0 WHERE id = ?').run(phone);
      const { rawToken } = require('../src/services/tokens').create({ name: 'normal-app', scopes: ['client'], userId: kim.id });
      w.db.prepare("UPDATE api_tokens SET peer_id = ? WHERE name = 'normal-app'").run(made.id);
      const gets = async () => /^DNS = (.*)$/m.exec((await require('supertest')(w.app).get(`/api/v1/client/config?peerId=${made.id}`).set('Authorization', `Bearer ${rawToken}`).set('X-Forwarded-For', ip)).body.config)[1];
      try {
        assert.equal(await gets(), '10.8.0.1');
        const r = await change('network.dns', { servers: '10.8.0.53' });
        const v = await onTrial(r);
        const said = v.steps[0].texts.lines.find((l) => l.key === 'mcp.line.taken_by').params;
        assert.deepEqual(said, { word: 'mcp.word.devices_1', n: 1 });
        assert.equal((await keep(v.trial.id, ip)).body.code, 'not_fetched');
        assert.equal(await gets(), '10.8.0.53');
        await over();
        assert.equal(await gets(), '10.8.0.1', 'back');
        const v2 = await onTrial(await change('network.dns', { servers: '10.8.0.54' }));
        assert.equal(await gets(), '10.8.0.54');
        await keep(v2.trial.id, ip).expect(200);
        await w.requests._idle();
        assert.equal(await gets(), '10.8.0.54');
      } finally { w.db.prepare('DELETE FROM peers WHERE id = ?').run(made.id); w.db.prepare('UPDATE peers SET enabled = 1 WHERE id = ?').run(phone); }
    });

    it('P1: taken back when no device takes it over any more: refused, with where to change it', async () => {
      const peers = require('../src/services/peers');
      const { id } = await peers.create({ name: 'p-eins', userId: kim.id });
      w.db.prepare("UPDATE peers SET client_platform = 'android' WHERE id = ?").run(id);
      w.db.prepare('UPDATE peers SET enabled = 0 WHERE id = ?').run(phone);
      const ip = w.db.prepare('SELECT allowed_ips FROM peers WHERE id = ?').get(id).allowed_ips.split('/')[0];
      try {
        const r = await change('network.dns', { servers: '10.8.0.53' });
        const v = await onTrial(r);
        trials.fetched(id, 'config');
        await keep(v.trial.id, ip).expect(200);
        await w.requests._idle();
        await peers.update(id, { dns: '9.9.9.9' });
        const u = await gc('gc_undo', { request: r.request });
        assert.equal(u.error, 'undo_for_nobody');
        assert.ok(u.message.includes('Settings'));
        const mine = await kim.post(`/api/v1/mcp/requests/${r.request}/undo`);
        assert.deepEqual([mine.status, mine.body.code, mine.body.error.includes('VPN')], [409, 'undo_for_nobody', true]);
        assert.equal(dns(), '10.8.0.53');
        await peers.update(id, { dns: '' });
        assert.equal((await gc('gc_undo', { request: r.request })).state, 'waiting', 'and again once one does');
      } finally { w.db.prepare('DELETE FROM peers WHERE id = ?').run(id); w.db.prepare('UPDATE peers SET enabled = 1 WHERE id = ?').run(phone); }
    });

    it('only devices of other people: the person hears that none of theirs can say „Passt so“', async () => {
      const { id } = await require('../src/services/peers').create({ name: 'von-alex', userId: alex.id });
      w.db.prepare("UPDATE peers SET client_platform = 'windows' WHERE id = ?").run(id);
      const words = async () => (await seen((await change('network.dns', { servers: '10.8.0.53' })).request)).steps[0].texts.warnings.map((x) => x.key.slice(9));
      try {
        assert.ok(!(await words()).includes('dns_only_others'));
        w.db.prepare('DELETE FROM mcp_requests').run();
        w.db.prepare('UPDATE peers SET enabled = 0 WHERE id = ?').run(phone);
        assert.ok((await words()).includes('dns_only_others'));
      } finally { w.db.prepare('DELETE FROM peers WHERE id = ?').run(id); w.db.prepare('UPDATE peers SET enabled = 1 WHERE id = ?').run(phone); }
    });

    it('how many of the devices that take them over leave the DNS protection, and none where it did not hold before', async () => {
      const peers = require('../src/services/peers');
      const vpn = require('../src/services/vpnDns');
      const cfg = require('../config/default');
      const was = [vpn.available, cfg.dns.enabled, cfg.wireguard.dns];
      [vpn.available, cfg.dns.enabled] = [() => true, true];
      w.db.prepare('INSERT INTO vpn_dns (id, settings, updated_at) VALUES (1, ?, 1)').run(JSON.stringify({ enabled: true, profiles: [{ id: 'default' }] }));
      const family = w.db.prepare("INSERT INTO groups (name, kind) VALUES ('Familie', 'family')").run().lastInsertRowid;
      w.db.prepare("INSERT INTO group_members (group_id, user_id, role) VALUES (?, ?, 'child')").run(family, alex.id);
      const made = [];
      const make = async (name, platform, userId) => { const { id } = await peers.create({ name, userId }); made.push(id); w.db.prepare('UPDATE peers SET client_platform = ? WHERE id = ?').run(platform, id); };
      /** → [taken over by, who leaves] with `now` in the setting */
      const said = async (now, servers) => {
        settings.set('custom_dns', now);
        const t = (await seen((await change('network.dns', { servers })).request)).steps[0].texts;
        w.db.prepare('DELETE FROM mcp_requests').run();
        const x = t.warnings.find((y) => y.key === 'mcp.warn.dns_unprotected');
        return [t.lines.find((l) => l.key === 'mcp.line.taken_by').params.n, x ? [Number(x.params.n), Number(x.params.kids)] : null];
      };
      try {
        // the phone of before(), one of a child, and an iPhone with plain WireGuard, which takes nothing over by itself
        await make('kinderhandy', 'android', alex.id);
        await make('iphone', null, kim.id);
        assert.deepEqual(await said('', '9.9.9.9'), [2, [2, 1]]);
        assert.deepEqual(await said('10.8.0.1', '10.8.0.1, 9.9.9.9'), [2, [2, 1]]);
        assert.deepEqual(await said('9.9.9.9', ''), [2, null], 'back to GateControl');
        assert.deepEqual(await said('10.8.0.1,9.9.9.9', '9.9.9.9'), [2, null], 'mixed before');
        assert.deepEqual(await said('10.8.0.1,9.9.9.9', '10.8.0.1,8.8.8.8'), [2, null], 'mixed before and after');
        cfg.wireguard.dns = ['1.1.1.1'];
        assert.deepEqual(await said('', '9.9.9.9'), [2, null], 'a foreign default before');
      } finally {
        [vpn.available, cfg.dns.enabled, cfg.wireguard.dns] = was;
        w.db.prepare('DELETE FROM vpn_dns').run();
        w.db.prepare('DELETE FROM group_members WHERE group_id = ?').run(family);
        w.db.prepare('DELETE FROM groups WHERE id = ?').run(family);
        for (const id of made) w.db.prepare('DELETE FROM peers WHERE id = ?').run(id);
      }
    });

    it('devices the setting does not hold for yet: said before, and a trial that goes back does not take them along', async () => {
      const peerDns = require('../src/services/peerDns');
      const old = w.peer('von-frueher', '10.8.0.71', kim.id);
      w.db.prepare("UPDATE peers SET dns = '10.8.0.1' WHERE id = ?").run(old);
      settings.set('custom_dns', '10.8.0.53');
      settings.set(peerDns.DONE, '');
      try {
        const v = await onTrial(await change('network.dns', { servers: '' }));
        assert.ok(v.steps[0].texts.warnings.some((x) => x.key === 'mcp.warn.dns_later_1'));
        assert.deepEqual([dns(), peerDns.waiting().length], ['', 0]);
        peerDns.settle();
        await over();
        assert.deepEqual([dns(), w.db.prepare('SELECT dns FROM peers WHERE id = ?').get(old).dns, peerDns.waiting().length], ['10.8.0.53', '10.8.0.1', 1]);
      } finally { w.db.prepare('DELETE FROM peers WHERE id = ?').run(old); settings.set(peerDns.DONE, '1'); }
    });

    it('the split tunnel is no function: the apps would not go back to the old one', async () => {
      assert.equal(require('../src/services/mcp/catalog/changes').get('network.split_tunnel'), null);
      assert.ok(require('../src/services/mcp/catalog/pending.json').includes('PUT /settings/split-tunnel'));
      assert.ok((await change('network.split_tunnel', { mode: 'off' })).error);
    });
  });

  it('S3: over, but not put back yet: nothing to press any more, and it says that it takes longer', async () => {
    const r = await change('network.dns', { servers: '10.8.0.53' });
    await onTrial(r);
    trials.fetched(phone, 'config');
    w.db.exec("CREATE TRIGGER zz BEFORE UPDATE ON settings BEGIN SELECT RAISE(ABORT, 'full'); END");
    try {
      at.up += 180000;
      at.wall += 180000;
      await trials._look();
      const { trial } = await seen(r.request, PHONE);
      assert.deepEqual([trial.state, trial.stuck, trial.whyNot, trial.can], ['trial', true, 'over', { keep: false, return: false }]);
      assert.equal((await keep(trial.id)).body.code, 'over');
    } finally { w.db.exec('DROP TRIGGER zz'); }
    await trials._look();
    await w.requests._idle();
    assert.equal(dns(), '');
  });

  it('S3: too long, and somebody saved theirs: theirs holds, and that is what is said', async (t) => {
    const dispatch = require('../src/services/mcp/dispatch');
    const { McpError } = require('../src/services/mcp/errors');
    const real = dispatch.call;
    let done;
    t.mock.method(dispatch, 'call', async (route, given, who, finished) => { if (route !== 'PUT /settings/dns') return real(route, given, who, finished); done = finished; throw new McpError('timeout'); });
    const r = await change('network.dns', { servers: '10.8.0.53' });
    const flush = async () => { for (let i = 0; i < 60; i++) await new Promise((ok) => { setImmediate(ok); }); };
    const v = await seen(r.request);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await w.approve(kim, v);
    await flush();
    assert.ok(done);
    settings.set('custom_dns', '9.9.9.9');
    t.mock.timers.tick(180000);
    await flush();
    t.mock.timers.reset();
    assert.deepEqual([hears(r.request).state, hears(r.request).steps[0].code, dns()], ['needs_attention', 'trial_changed', '9.9.9.9']);
    done();
    await flush();
    assert.equal(dns(), '9.9.9.9');
  });

  it('S5: its number could not be written down: the page has it all the same, and it goes on after a restart', async (t) => {
    const real = w.store.setResult;
    let locked = true;
    t.mock.method(w.store, 'setResult', (...a) => { if (locked) throw new Error('locked'); return real(...a); });
    const r = await change('network.dns', { servers: '10.8.0.53' });
    const v = await onTrial(r);
    assert.equal(w.store.steps(r.request)[0].result, null);
    assert.equal(v.trial.state, 'trial');
    assert.equal(hears(r.request).state, 'on_trial');
    assert.ok(w.db.prepare("SELECT data FROM notifications WHERE event_type = 'net_trial_started'").get().data.includes(r.request));
    await w.requests.settle();
    locked = false;
    trials.fetched(phone, 'config');
    await keep(v.trial.id).expect(200);
    await w.requests._idle();
    assert.equal(w.store.request(r.request).state, 'done');
  });

  it('S3: which picture the page draws, also when the request takes a moment longer or nobody answers', () => {
    const src = require('node:fs').readFileSync(require.resolve('../public/js/claude-code.js'), 'utf8');
    const code = /function picture\(offline\) \{\n[\s\S]*?\n {4}\}/.exec(src);
    const clock = /const CLOCK = (\[[^\]]*\])/.exec(src);
    assert.ok(code && clock);
    const draws = (trial, offline = false) => require('node:vm').runInNewContext(`(${code[0]})(${offline})`, { r: { trial: { stuck: false, whyNot: null, can: { keep: false }, ...trial } } });
    for (const state of ['kept', 'changed', 'replaced', 'returned']) assert.deepEqual([draws({ state }), draws({ state }, true)], [state, state]);
    assert.equal(draws({ state: 'returning' }), 'back');
    assert.equal(draws({ state: 'returning', stuck: true }), 'stuck');
    assert.equal(draws({ state: 'trial', stuck: true, whyNot: 'over' }), 'stuck', 'the database refuses');
    assert.equal(draws({ state: 'trial', whyNot: 'over' }), 'back');
    assert.equal(draws({ state: 'trial' }, true), 'offline');
    assert.equal(draws({ state: 'trial', can: { keep: true } }), 'works');
    for (const keep of [true, false]) assert.equal(draws({ state: 'trial', waits: 'main_line', can: { keep } }), 'main_line');
    for (const whyNot of ['not_in_vpn', 'not_fetched', 'no_app', 'not_affected', 'same_computer', 'not_yours', 'gateway_waits', 'gateway_offline']) { assert.equal(draws({ state: 'trial', whyNot }), whyNot); assert.ok(clock[1].includes(`'${whyNot}'`)); }
    for (const x of ['kept', 'changed', 'replaced', 'returned', 'stuck', 'back']) assert.ok(!clock[1].includes(`'${x}'`), `${x}: no time that runs`);
    // signed out meanwhile: back to this page after signing in, and only to a page the login lets through
    assert.match(src, /status === 401\) window\.location\.assign\(box\.dataset\.request \? `\/login\?returnTo=\$\{encodeURIComponent\(window\.location\.pathname\)\}` : '\/login'\)/);
    assert.equal(require('../src/middleware/auth').safeApprovalsLink(`/settings/mcp/requests/req_${'a'.repeat(24)}`), `/settings/mcp/requests/req_${'a'.repeat(24)}`);
  });

  it('everything it says is there in both languages', () => {
    for (const l of ['de', 'en']) {
      const s = require(`../src/i18n/${l}.json`);
      for (const x of ['works', 'not_in_vpn', 'not_fetched', 'no_app', 'not_affected', 'not_yours', 'same_computer', 'gateway_waits', 'gateway_offline', 'main_line', 'offline', 'back', 'kept', 'changed', 'replaced', 'returned', 'stuck']) for (const k of [`mcp.ui.trial.${x}`, `mcp.ui.trial.${x}.text`]) assert.ok(s[k], `${l} ${k}`);
      for (const x of ['returned', 'person', 'changed', 'replaced']) assert.ok(s[`mcp.ui.trial.how.${x}`]);
      for (const x of ['running', 'returned', 'returned_now', 'changed', 'replaced', 'too_long']) assert.ok(s[`mcp.ui.reason.trial_${x}`]);
      for (const p of Object.keys(trials.PLACES)) assert.ok(s[`mcp.ui.trial.hint.${p}`]);
      for (const x of ['trial_device', 'trial_gateway', 'gateway_offline_trial', 'dns_sees', 'dns_sees_claude', 'dns_nobody', 'dns_home', 'dns_names_gone', 'dns_back']) assert.ok(s[`mcp.warn.${x}`]);
      assert.ok(s['mcp.ui.why.trial_running'] && s['mcp.err.trial_running'] && s['mcp.word.dns_takers'] && s['mcp.line.taken_by'] && s['mcp.warn.dns_later_1'] && s['mcp.warn.dns_later_n'] && s['mcp.warn.dns_only_others'] && s['mcp.warn.dns_unprotected'] && s['mcp.err.undo_for_nobody'] && s['mcp.word.dns_default'] && s['pl.dns_trial'] && s['mcp.line.for_whom'] && s['net_trial.err.not_affected']);
    }
  });
});
