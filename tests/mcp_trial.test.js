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
  require('../src/services/license')._overrideForTest({ api_tokens: true, custom_dns: true, split_tunnel_preset: true });
  trials = require('../src/services/netTrial');
  settings = require('../src/services/settings');
  hub = require('../src/services/notify/hub');
  kim = await w.person('kim');
  alex = await w.person('alex');
  const pc = w.peer('werkstatt', HOME);
  phone = w.peer('handy', PHONE, kim.id);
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
  settings.set('split_tunnel_preset', '{}');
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
    assert.equal((await steps([['network.dns', { servers: '10.8.0.53' }], ['network.split_tunnel', { mode: 'exclude', networks: '192.168.1.0/24' }]])).error, 'alone');
    for (const servers of ['10.8.0.300', 'dns.example.com', '1.1.1.1,1.1.1.1', '1.1.1.1,2.2.2.2,3.3.3.3,4.4.4.4', '::1']) assert.equal((await change('network.dns', { servers })).field, 'servers', servers);
    assert.equal((await change('network.dns', { servers: '' })).error, 'no_change');
  });

  it('confirmed, tried out, kept from the VPN: done, and the way back is a trial again', async () => {
    const r = await change('network.dns', { servers: '10.8.0.53' });
    const s = (await seen(r.request)).steps[0];
    assert.deepEqual(s.texts.warnings.map((x) => x.key), ['mcp.warn.trial_first', 'mcp.warn.trial_device', 'mcp.warn.dns_names_gone']);
    assert.deepEqual(s.texts.lines.map((l) => [l.key, l.params.value || l.params.to]), [['mcp.line.before', '10.8.0.1'], ['mcp.line.after', '10.8.0.53']]);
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

  it('a second one waits for nothing: it is told that one is on', async () => {
    const one = await change('network.dns', { servers: '10.8.0.53' });
    const two = await change('network.split_tunnel', { mode: 'exclude', networks: '192.168.1.0/24' });
    await onTrial(one);
    await w.approve(kim, await seen(two.request));
    await turn(() => w.store.request(two.request).state !== 'approved' && w.store.request(two.request).state !== 'running');
    assert.deepEqual([w.store.request(two.request).state, w.store.steps(two.request)[0].code], ['failed', 'trial_running']);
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

  it('the split tunnel with its names, exactly back', async () => {
    const was = { mode: 'exclude', networks: [{ cidr: '192.168.1.0/24', label: 'Mein Zuhause' }, { cidr: '10.0.0.0/8', label: '' }], locked: true };
    settings.set('split_tunnel_preset', JSON.stringify(was));
    const r = await change('network.split_tunnel', { mode: 'include', networks: '10.8.0.0/24 VPN' });
    const s = (await seen(r.request)).steps[0].texts;
    assert.deepEqual(s.lines.map((l) => l.params.value || l.params.word.slice(9)), ['split_exclude', '192.168.1.0/24 Mein Zuhause', '10.0.0.0/8', 'yes', 'split_include', '10.8.0.0/24 VPN', 'yes']);
    assert.ok(s.warnings.some((x) => x.key === 'mcp.warn.split_only_these'));
    const v = await onTrial(r);
    trials.fetched(phone, 'split');
    await keep(v.trial.id).expect(200);
    await w.requests._idle();
    await onTrial(await gc('gc_undo', { request: r.request }));
    assert.deepEqual(JSON.parse(settings.get('split_tunnel_preset')), was);
    for (const networks of ['192.168.1.0', '192.168.1.0/33', '192.168.1/24', 'x/8', '']) assert.equal((await change('network.split_tunnel', { mode: 'include', networks })).field, 'networks', networks);
    settings.set('split_tunnel_preset', JSON.stringify({ mode: 'exclude', networks: [{ cidr: '10.0.0.0/8', label: 'a, b' }], locked: false }));
    assert.equal((await change('network.split_tunnel', { mode: 'off' })).reason, 'no_way_back');
  });

  it('everything it says is there in both languages', () => {
    const src = require('node:fs').readFileSync(require.resolve('../src/services/netTrial.js'), 'utf8');
    assert.ok(src);
    for (const l of ['de', 'en']) {
      const s = require(`../src/i18n/${l}.json`);
      for (const x of ['works', 'not_in_vpn', 'not_fetched', 'no_app', 'not_yours', 'same_computer', 'offline', 'back']) for (const k of [`mcp.ui.trial.${x}`, `mcp.ui.trial.${x}.text`]) assert.ok(s[k], `${l} ${k}`);
      for (const x of ['returned', 'person', 'changed', 'replaced']) assert.ok(s[`mcp.ui.trial.how.${x}`]);
      for (const x of ['running', 'returned', 'returned_now', 'changed', 'replaced', 'too_long']) assert.ok(s[`mcp.ui.reason.trial_${x}`]);
      for (const p of Object.keys(trials.PLACES)) assert.ok(s[`mcp.ui.trial.hint.${p}`]);
      for (const m of ['off', 'exclude', 'include']) assert.ok(s[`mcp.word.split_${m}`]);
    }
  });
});
