'use strict';

// Plans the server lays out by itself (docs/feature-ki-assistent-beobachten.md "Vorschläge"), and that step 2 stays what it was.

process.env.GC_DEFAULT_LANGUAGE = 'de';
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const watchWorld = require('./helpers/watch');

let w;
let policy;
before(async () => { w = await watchWorld(); policy = require('../src/services/assistant/plans/policy'); });
after(() => w.close());
beforeEach(async () => { await w.fresh(); await w.all(); });
const PASSWORD = { password: 'TestPass123!' };
const plansOf = () => w.db.prepare('SELECT * FROM assistant_plans ORDER BY rowid').all();
const password = () => ({ password: process.env.GC_ADMIN_PASSWORD || PASSWORD.password });
async function certs(n = 1, mode = 'suggest') {
  await w.set({ areas: { certs: mode } });
  for (let i = 0; i < n; i++) w.cert(`d${i}.example.com`, 'paused', 9);
  await w.pass(12);
  return w.obs();
}
async function confirmed(plan, what = 'approve', status = 202) {
  await w.me.post(`${w.P}/${plan.id}/confirm`, { digest: plan.digest, for: what }).expect(200);
  return (await w.me.post(`${w.P}/${plan.id}/${what}`, { digest: plan.digest, upTo: 1, confirmation: password() }).expect(status)).body;
}

describe('policy', () => {
  it('nothing goes beyond asking: what is barred stays barred whatever is stored', () => {
    const { ACTIONS } = require('../src/services/assistant/plans/actions');
    const actor = policy.admin(w.adminId);
    for (const action of ACTIONS.values()) {
      for (const tainted of [true, false]) for (const mode of ['off', 'ask', 'auto', 'AUTO', '', undefined]) for (const trigger of ['chat', 'watch']) assert.notEqual(policy.decide({ action, trigger, tainted, actor, mode }), 'auto');
      assert.equal(policy.barred({ action, tainted: true }), 'tainted');
      assert.equal(policy.barred({ action }), 'tainted', 'not said counts as tainted');
      assert.equal(policy.decide({ action, trigger: 'chat', tainted: true, actor, mode: 'auto' }), 'ask', 'text of others: a person decides');
    }
    const never = [...ACTIONS.values()].filter((a) => policy.barred({ action: a, tainted: false }) === 'never_alone').map((a) => a.id).sort();
    assert.deepEqual(never, ['cert_retry', 'dns_allow', 'host_create', 'host_create_login', 'host_publish', 'phone_add', 'problem_mute', 'route_off', 'route_on', 'zigbee_channel']);
    for (const id of never) assert.equal(policy.decide({ action: ACTIONS.get(id), trigger: 'chat', tainted: false, actor, mode: 'auto' }), 'ask');
    assert.deepEqual(require('../src/services/assistant/plans/settings').MODES, ['off', 'ask'], 'there is no such mode to choose');
  });
  it('the server itself has five actions and its own way; an account never comes with it', () => {
    const { ACTIONS } = require('../src/services/assistant/plans/actions');
    const may = [...ACTIONS.values()].filter((a) => policy.suggest(a) === null).map((a) => a.id).sort();
    assert.deepEqual(may, ['backup_create', 'cert_retry', 'selftest_run', 'zigbee_channel', 'zigbee_check']);
    assert.equal(policy.decide({ action: ACTIONS.get('cert_retry'), trigger: 'watch', tainted: false, actor: null }), 'off');
    assert.equal(policy.decide({ action: ACTIONS.get('route_off'), trigger: 'watch', tainted: false, actor: policy.admin(w.adminId) }), 'off');
  });
});

describe('a suggestion', () => {
  it('has its action and target from the rule, no account, and always asks who approves', async () => {
    const [o] = await certs();
    const plan = await w.plan(o.plan.id);
    assert.deepEqual([plan.trigger, plan.requestedBy, plan.needsConfirm, plan.tainted, plan.steps.length, plan.steps[0].action], ['watch', { name: 'KI-Assistent', self: false, assistant: true }, true, false, 1, 'cert_retry']);
    assert.equal(plan.origin.observationId, o.id);
    assert.match(plan.origin.text.text, /von selbst vor/);
    assert.ok(!/deine[rn]? Bitte/.test(JSON.stringify(plan)));
    const row = plansOf()[0];
    assert.deepEqual([row.requested_by, row.requested_name, row.request_session, row.conversation_id], [null, null, null, null]);
    const log = w.log('assistant_plan_created');
    assert.equal(log.source, 'assistant');
    assert.ok(!/Kim|admin/.test(log.message + log.details));
    assert.equal((await w.approve(plan)).body.code, 'confirm_required');
    assert.equal(w.requests().length, 0, 'the model had no part in it');
    await confirmed(plan);
    await w.rest(plan.id);
    assert.deepEqual(w.retried, ['d0.example.com']);
    await w.look();
    const d = await w.ob(o.id);
    assert.deepEqual([d.state, d.end.code, d.end.by], ['done', 'plan', 'Kim Muster']);
  });
  it('needs both switches: „Auch vorschlagen“ here and „Fragen“ there; otherwise it says why', async () => {
    await w.areas({ routes: 'off' });
    let [o] = await certs();
    assert.deepEqual([o.plan, o.planNote.code, o.can.plan], [null, 'area_off', false]);
    await w.areas({ routes: 'ask' });
    await w.look();
    [o] = await w.obs();
    assert.equal(o.plan.state, 'open');
  });
  it('is not made when the preliminary check fails, and tried again only an hour later', async () => {
    let asked = 0;
    w.preflight = () => { asked += 1; return { ok: false, code: 'a_mismatch' }; };
    let [o] = await certs();
    assert.equal(o.planNote.code, 'cert_preflight');
    assert.match(o.planNote.text.text, /DNS-Eintrag zeigt nicht/);
    await w.pass(30);
    assert.equal(asked, 1);
    w.preflight = { ok: true };
    await w.pass(40);
    [o] = await w.obs();
    assert.equal(o.plan.state, 'open');
  });
  it('is withdrawn when the trouble is over; a notice of it disappears', async () => {
    w.H.makeDevice(w.adminId);
    const [o] = await certs();
    assert.equal(w.notes('assistant_watch_plan')[0].revoked_at, null);
    w.certs[0].state = 'issued'; w.certs[0].days_left = 80;
    await w.pass(10);
    const p = await w.plan(o.plan.id);
    assert.deepEqual([p.state, p.result.code], ['canceled', 'resolved']);
    assert.match(p.result.title.text, /erledigt/);
    assert.ok(w.notes('assistant_watch_plan')[0].revoked_at);
    assert.equal((await w.me.get(`${w.W}/settings`)).body.experience.find((x) => x.action === 'cert_retry').withdrawn, 1);
  });
  it('rejected once: only when something new happens; twice: 30 days', async () => {
    let [o] = await certs();
    await w.me.post(`${w.P}/${o.plan.id}/reject`).expect(200);
    await w.pass(120);
    [o] = await w.obs();
    assert.deepEqual([o.planNote.code, plansOf().length, o.can.plan], ['rejected', 1, true]);
    w.certs[0].days_left = 5; w.certs[0].not_after = new Date(w.t + 5 * w.DAY).toISOString(); // worse
    await w.pass(4);
    [o] = await w.obs();
    assert.equal(o.level, 2);
    assert.equal(plansOf().length, 2);
    await w.me.post(`${w.P}/${o.plan.id}/reject`).expect(200);
    w.certs[0].days_left = 1; w.certs[0].not_after = new Date(w.t + w.DAY).toISOString();
    await w.pass(120);
    [o] = await w.obs();
    assert.deepEqual([o.planNote.code, plansOf().length], ['paused', 2]);
    assert.match(o.planNote.text.text, /Bis \d/);
  });
  it('expired: the observation stays, no plan every day, a person can ask for it', async () => {
    let [o] = await certs();
    w.db.prepare('UPDATE assistant_plans SET expires_at = 1').run();
    await w.pass(120);
    [o] = await w.obs();
    assert.deepEqual([o.state, o.planNote.code, plansOf().length, o.can.plan], ['open', 'expired', 1, true]);
    const r = await w.act(o, 'plan', {}, 201);
    assert.deepEqual([r.plan.requestedBy, r.plan.needsConfirm, r.plan.trigger, r.observation.plan.id], [{ name: 'Kim Muster', self: true }, true, 'watch', r.plan.id]);
    assert.equal((await w.approve(r.plan)).body.code, 'confirm_required', 'also in the login that asked for it');
  });
  it('done, but it did not help: open again after the time to check, and counted', async () => {
    const [o] = await certs();
    require('../src/services/tlsGuard').retryHost = async (h) => { w.retried.push(h); };
    w.certs[0].state = 'pending';
    w.certs[0].state = 'paused';
    const step = w.store.steps(o.plan.id)[0];
    w.store.move(o.plan.id, 'open', 'done', { decided_name: 'Kim Muster', result_code: 'done' });
    w.store.setStep(o.plan.id, step.n, { state: 'ok' });
    await w.look();
    assert.equal((await w.ob(o.id)).state, 'done');
    await w.pass(600);
    assert.equal((await w.ob(o.id)).state, 'done', 'not every two minutes anew');
    w.t += 15 * w.HOUR;
    await w.pass(40);
    assert.equal((await w.ob(o.id)).state, 'open');
    const x = w.store.experience().find((e) => e.action === 'cert_retry');
    assert.deepEqual([x.not_helped, x.helped, x.recent.includes('n')], [1, 0, true]);
  });
  it('asked for by two at once: one plan', async () => {
    const [o] = await certs(1, 'watch');
    w.preflight = async () => { await w.sleep(20); return { ok: true }; };
    const r = await Promise.all([0, 1, 2].map(() => w.me.post(`${w.W}/observations/${o.id}/plan`, { rev: o.rev })));
    assert.deepEqual(r.map((x) => x.status).sort(), [201, 409, 409]);
    assert.ok(r.filter((x) => x.status === 409).every((x) => x.body.code === 'plan_open' && x.body.planId));
    assert.equal(plansOf().length, 1);
  });
  it('a plan made anew from it keeps the confirmation and belongs to the observation', async () => {
    const [o] = await certs();
    await w.me.post(`${w.P}/${o.plan.id}/reject`).expect(200);
    const n = (await w.me.post(`${w.P}/${o.plan.id}/renew`).expect(201)).body.plan;
    assert.deepEqual([n.needsConfirm, n.trigger, n.origin.observationId], [true, 'watch', o.id]);
    assert.equal((await w.ob(o.id)).plan.id, n.id);
  });
});

describe('limits apart', () => {
  it('three open suggestions; a person still has all five places, and the other way round', async () => {
    const list = await certs(5);
    assert.equal(list.filter((o) => o.plan).length, 3);
    assert.deepEqual([...new Set(list.filter((o) => !o.plan).map((o) => o.planNote.code))], ['room']);
    for (let i = 0; i < 5; i++) await w.propose('Schalte fotos.example.com aus.', [{ action: 'route_off', route: '[Domain-1]' }]);
    assert.match(await w.refused('Schalte fotos.example.com aus.', [{ action: 'route_off', route: '[Domain-1]' }]), /zu viele Pläne/);
    await w.me.post(`${w.P}/${list.find((o) => o.plan).plan.id}/reject`).expect(200);
    await w.look();
    assert.equal((await w.obs()).filter((o) => o.plan && o.plan.state === 'open').length, 3, 'the people do not take the room of the suggestions');
  });
  it('the steps of a day are counted for each', async () => {
    await w.me.put(`${w.P}/settings`, { perDay: 1 }).expect(200);
    const list = await certs(2);
    await confirmed(await w.plan(list[0].plan.id));
    await w.rest(list[0].plan.id);
    const p = await w.plan(list[1].plan.id);
    await w.me.post(`${w.P}/${p.id}/confirm`, { digest: p.digest, for: 'approve' }).expect(200);
    assert.equal((await w.me.post(`${w.P}/${p.id}/approve`, { digest: p.digest, upTo: 1, confirmation: password() })).body.code, 'daily_limit');
    const mine = await w.propose('Schalte fotos.example.com aus.', [{ action: 'route_off', route: '[Domain-1]' }]);
    assert.equal((await w.go(mine)).state, 'done');
    assert.equal((await w.me.get(`${w.P}/settings`)).body.today.used, 1);
    assert.deepEqual((await w.me.get(`${w.P}/settings`)).body.stats.map((s) => s.action), ['route_off'], 'the counters of step 2 count the conversations');
    await w.me.put(`${w.P}/settings`, { perDay: 10 }).expect(200);
  });
});

describe('what a person saw is what counts', () => {
  it('done, mute and plan need the state that was shown', async () => {
    const [o] = await certs(1, 'watch');
    for (const what of ['done', 'mute', 'plan']) {
      for (const rev of [undefined, 'x', null, {}]) assert.equal((await w.me.post(`${w.W}/observations/${o.id}/${what}`, { scope: 'this', rev }).expect(409)).body.code, 'changed');
    }
    w.certs[0].days_left = 1; w.certs[0].not_after = new Date(w.t + w.DAY + w.MIN * 9).toISOString();
    await w.look();
    const r = await w.act(o, 'done', {}, 409);
    assert.equal(r.observation.level, 3);
    assert.equal((await w.act(r.observation, 'done')).observation.state, 'done');
    assert.equal((await w.act(r.observation, 'done', {}, 409)).code, 'changed');
  });
  it('„Ist erledigt“ holds until it was gone and comes back, or gets worse', async () => {
    let [o] = await certs(1, 'watch');
    await w.act(o, 'done');
    await w.pass(200);
    assert.equal((await w.ob(o.id)).state, 'done');
    w.certs[0].days_left = 1; w.certs[0].not_after = new Date(w.t + w.DAY + w.MIN * 9).toISOString();
    await w.look();
    o = await w.ob(o.id);
    assert.equal(o.state, 'open');
  });
  it('muted: 30 days for this, for ever for all of its kind; worse breaks through; nothing else is muted', async () => {
    let [a, b] = await certs(2, 'watch');
    a = (await w.act(a, 'mute', { scope: 'this' })).observation;
    assert.ok(a.mutedUntil && a.state === 'mute' && a.end.by === 'Kim Muster');
    await w.pass(20);
    assert.deepEqual(await w.counts(), { open: 1, done: 0, self: 0, mute: 1 });
    const c = w.certs.find((x) => a.title.text.includes(x.host));
    c.days_left = 1; c.not_after = new Date(w.t + w.DAY + w.MIN * 9).toISOString();
    await w.look();
    assert.equal((await w.ob(a.id)).state, 'open');
    await w.act(b, 'mute', { scope: 'rule' });
    let s = (await w.me.get(`${w.W}/settings`)).body;
    assert.deepEqual(s.mutedRules, [{ rule: 'cert', label: 'Zertifikate' }]);
    assert.equal((await w.ob(a.id)).state, 'open', 'worse than what was muted');
    w.cert('neu.example.com', 'paused', 9);
    await w.pass(20);
    assert.equal((await w.obs('mute')).length, 2);
    assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM log_problems WHERE status = 'muted'").get().n, 0);
    s = (await w.me.post(`${w.W}/unmute-rule`, { rule: 'cert' }).expect(200)).body;
    assert.deepEqual(s.mutedRules, []);
    await w.look();
    assert.equal((await w.obs()).length, 3);
    await w.me.post(`${w.W}/unmute-rule`, { rule: '__proto__' }).expect(400);
  });
  it('a mute that ran out: it is told again', async () => {
    const [o] = await certs(1, 'watch');
    await w.act(o, 'mute', { scope: 'this' });
    w.t += 31 * w.DAY;
    await w.look();
    assert.equal((await w.ob(o.id)).state, 'open');
  });
});

describe('the emergency stop, at any moment', () => {
  const stop = () => w.me.post(`${w.P}/stop-all`).expect(200);
  it('ends the watching and the suggestions; afterwards it warms up and starts at the end of the log', async () => {
    const [o] = await certs();
    await stop();
    assert.equal((await w.plan(o.plan.id)).result.code, 'stopped');
    for (const h of [3, 2, 1]) w.drop(w.gateway, { ago: h * w.HOUR });
    await w.set({ areas: { gateways: 'watch' } });
    w.cert('neu.example.com', 'paused', 9);
    await w.pass(60);
    assert.equal((await w.obs()).length, 1, 'nothing new');
    assert.equal((await w.me.post(`${w.W}/observations/${o.id}/plan`, { rev: (await w.ob(o.id)).rev }).expect(409)).body.code, 'stopped');
    await w.act(await w.ob(o.id), 'mute', { scope: 'this' });
    await w.me.post(`${w.P}/resume/confirm`).expect(200);
    await w.me.post(`${w.P}/resume`, { confirmation: password() }).expect(200);
    w.watch._setForTest({ armedAt: w.t });
    await w.pass(12);
    assert.equal((await w.me.get(w.A)).body.watch.warming, true);
    assert.equal((await w.obs()).length, 0);
    await w.pass(20);
    assert.deepEqual((await w.obs()).map((x) => x.rule), ['cert'], 'the outages during the stop do not count');
  });
  it('during the preliminary check: no plan turns up', async () => {
    w.preflight = async () => { await stop(); return { ok: true }; };
    await w.set({ areas: { certs: 'suggest' } });
    w.cert('d.example.com', 'paused', 9);
    await w.pass(12);
    assert.equal(plansOf().length, 0);
    assert.equal(w.notes('assistant_watch%').length, 0);
  });
  it('an area switched off meanwhile: no plan either, and what is open in it is closed', async () => {
    w.preflight = async () => { await w.set({ areas: { certs: 'off' } }); return { ok: true }; };
    await w.set({ areas: { certs: 'suggest', backups: 'watch' } });
    w.cert('d.example.com', 'paused', 9);
    await w.pass(12);
    assert.equal(plansOf().length, 0);
    const [o] = await w.obs('done');
    assert.equal(o.end.code, 'area_off');
  });
  it('from „Auch vorschlagen“ to „Beobachten“: the plan goes, the observation stays', async () => {
    const [o] = await certs();
    await w.set({ areas: { certs: 'watch' } });
    assert.equal((await w.plan(o.plan.id)).state, 'canceled');
    assert.equal((await w.ob(o.id)).state, 'open');
  });
});

describe('a restored backup', () => {
  it('switches everything off, closes what is open, pauses the orders and finds nothing by its old number', async () => {
    const [o] = await certs(2);
    await w.act(o, 'mute', { scope: 'this' });
    const backup = require('../src/services/backup');
    const data = JSON.parse(JSON.stringify(await backup.createBackup()));
    assert.ok(!JSON.stringify(data).includes('assistant_observations') && !JSON.stringify(data).includes(o.id));
    await backup.restoreBackup(data);
    assert.deepEqual(w.wset.get().areas, w.OFF.areas);
    assert.deepEqual([w.wset.get().orders, w.wset.get().report, w.wset.get().ai], [false, false, { gateways: false, zigbee: false, report: false }]);
    const rows = w.db.prepare('SELECT * FROM assistant_observations').all();
    assert.ok(rows.length === 2 && rows.every((r) => r.state === 'done' && r.end_code === 'restored' && r.key.startsWith('restored:') && r.gateway === null && r.action === null && r.present === 0));
    assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM assistant_plans WHERE state = 'open'").get().n, 0);
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM assistant_watch_events').get().n, 0);
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM assistant_watch_mutes').get().n, 0);
  });
});
