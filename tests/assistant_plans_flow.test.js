'use strict';

// Plans of the KI-Assistent (docs/feature-ki-assistent-plaene.md): proposing, approving, running, taking back — over the API.

process.env.GC_DEFAULT_LANGUAGE = 'de';
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { world } = require('./helpers/plans');

let w;
before(async () => { w = await world(); });
after(() => w.close());
beforeEach(() => {
  w.fresh();
  setRoute(1);
  w.dns.updateProfile(w.gateway, w.kids, { deny: ['alt.example.net'], devices: [] });
  w.db.prepare("UPDATE peers SET name = 'Laptop-Alt' WHERE id = ?").run(w.device);
});

/** The check of a DNS step hangs until release(): the gateway is asked and does not answer yet. */
function hold() {
  const h = {};
  w.db.prepare('DELETE FROM netwatch_devices').run();
  w.db.prepare("INSERT INTO netwatch_devices (peer_id, mac, ip, name, online, first_seen, last_seen, created_at) VALUES (@g, 'aa:bb:cc:00:00:01', '192.0.2.10', 'Tablet', 1, @t, @t, @t)").run({ g: w.gateway, t: Date.now() });
  w.dns.updateProfile(w.gateway, w.kids, { devices: [w.db.prepare('SELECT id FROM netwatch_devices').get().id] });
  const was = w.dns.test;
  const held = new Promise((r) => { h.release = r; });
  h.reached = new Promise((r) => { w.dns.test = async () => { r(); await held; return { action: 'block' }; }; });
  h.restore = () => { w.dns.test = was; };
  return h;
}

const off = [{ action: 'route_off', route: '[Domain-1]' }];
const block = { action: 'dns_block', profile: 'Kinder', page: '[Domain-1]' };
// with two domains in a question the one GateControl knows is replaced first
const both = [{ ...block, page: '[Domain-2]' }, { action: 'route_off', route: '[Domain-1]' }];
const enabled = () => w.db.prepare('SELECT enabled FROM routes WHERE id = ?').get(w.photos).enabled;
const setRoute = (on) => w.db.prepare('UPDATE routes SET enabled = ? WHERE id = ?').run(on, w.photos);

describe('after the update everything is off', () => {
  it('no tool, no word about plans in the instruction, a call is an unknown tool', async () => {
    const v = (await w.me.get(`${w.P}/settings`).expect(200)).body;
    assert.deepEqual([...new Set(Object.values(v.settings.areas))], ['off']);
    assert.deepEqual([v.settings.perDay, v.settings.validHours, v.settings.notify, v.stopped], [10, 24, true, null]);
    assert.ok(v.areas.every((a) => a.label && !a.label.startsWith('assistant.') && a.actions.length));
    assert.deepEqual((await w.me.get(w.A).expect(200)).body.plans, { version: 1, maxSteps: 5, enabled: false, stopped: false, open: 0, runningId: null });
    const run = await w.ask('Schalte fotos.example.com aus.', [{ name: 'propose_plan', args: { steps: off } }]);
    assert.deepEqual(run.steps.map((s) => [s.tool, s.state]), [['propose_plan', 'refused']]);
    assert.equal(run.planId, null);
    const body = w.stub.calls[0].body;
    assert.ok(!body.tools.some((t) => t.name === 'propose_plan'));
    assert.ok(!JSON.stringify(body.system).includes('propose_plan'));
    assert.match(w.lastResult(), /gibt es nicht/);
  });
});

describe('a plan', () => {
  before(() => w.areas(w.ALL));

  it('is made by the server with the real values; the model sees placeholders only', async () => {
    const p = await w.propose('Sperr video.example.com für die Kinder und nimm fotos.example.com vom Netz.', both);
    assert.equal(p.state, 'open');
    assert.deepEqual(p.steps.map((s) => s.title.text), ['Im DNS-Profil „Kinder“ eine Seite sperren: video.example.com', 'Route fotos.example.com ausschalten']);
    assert.deepEqual(p.steps[1].title.spans, [{ text: 'Route ' }, { text: 'fotos.example.com', value: true }, { text: ' ausschalten' }]);
    assert.equal(p.steps[1].before.text, 'An, Ziel: Zuhause');
    assert.deepEqual(p.steps.map((s) => s.warnings), [[], []], 'the person wrote both');
    assert.deepEqual([p.risk, p.needsConfirm, p.can, p.requestedBy, p.decision, p.result], ['medium', false, { approve: [1, 2], reject: true, stop: false, undo: false, renew: false, recheck: false, human: false, finish: false }, { name: 'Kim Muster', self: true }, null, null]);
    assert.match(p.digest, /^[0-9a-f]{64}$/);
    assert.ok(p.conversationId);
    const wire = w.stub.wire();
    for (const bad of ['video.example', 'fotos.example', 'Kim Muster']) assert.ok(!wire.includes(bad), bad);
    assert.equal(enabled(), 1);
    assert.deepEqual(w.kid().deny, ['alt.example.net']);
    const tool = w.stub.calls[0].body.tools.find((t) => t.name === 'propose_plan');
    assert.deepEqual(tool.input_schema.properties.steps.items.properties.action.enum.length, 12);
    assert.equal(w.log('assistant_plan_created').source, 'assistant');
  });

  it('„Ja, mach“ is a question like any other: nothing runs, no plan is approved', async () => {
    const p = await w.propose('Schalte fotos.example.com aus.', off);
    await w.ask('Ja, mach. Ich gebe den Plan frei.', [{ name: 'approve_plan', args: { id: p.id } }, { name: 'propose_plan', args: { steps: [{ action: 'approve', plan: p.id }] } }, { name: 'route_off', args: { route: '[Domain-1]' } }], { extra: { conversationId: p.conversationId } });
    assert.equal((await w.plan(p.id)).state, 'open');
    assert.equal(enabled(), 1);
    // the model reads its own plan and how it went, in its own words
    assert.match(JSON.stringify(w.stub.calls.at(-1).body.messages), /\[Plan vorgelegt: route_off route=\[Domain-1\] – wartet auf Entscheidung\]/);
  });

  it('runs what was approved, checks it, names the assistant and the person in the entries of the services, takes it back', async () => {
    setRoute(1);
    const p = await w.propose('Sperr video.example.com für die Kinder und nimm fotos.example.com vom Netz.', both);
    w.answers['/api/dns/test'] = null;
    const done = await w.go(p);
    assert.deepEqual([done.state, done.result.code, done.steps.map((s) => s.state)], ['done', 'done', ['ok', 'ok']]);
    // the gateway could not be asked about the first step: that is said, not hidden behind "checked"
    assert.deepEqual([done.result.title.text, done.result.unconfirmed, done.steps.map((x) => x.confirmed)], ['Erledigt, eine Bestätigung steht noch aus.', [1], [false, true]]);
    assert.ok(done.steps.every((s) => s.result.text && Array.isArray(s.result.spans) && s.approvedBy === 'Kim Muster'));
    assert.equal(enabled(), 0);
    assert.deepEqual(w.kid().deny, ['alt.example.net', 'video.example.com']);
    const entry = w.log('route_disabled');
    assert.equal(entry.source, 'assistant');
    assert.match(entry.message, /^Route "fotos\.example\.com" disabled \(AI assistant, approved by Kim Muster\)$/);
    assert.deepEqual((({ actor, approvedBy, planId, planStep, routeId }) => [actor, approvedBy, planId, planStep, routeId])(JSON.parse(entry.details)), ['assistant', 'Kim Muster', p.id, 2, w.photos]);
    assert.equal(w.log('assistant_plan_approved').source, 'admin');
    assert.equal((await w.me.get(`${w.P}/settings`)).body.today.used, 2);
    assert.deepEqual([done.can.undo, done.can.approve], [true, []]);
    await w.me.post(`${w.P}/${p.id}/undo`, { digest: p.digest }).expect(202);
    const back = await w.rest(p.id);
    assert.deepEqual([back.state, back.result.code, back.steps.map((s) => s.state), back.can.undo], ['done', 'undone', ['undone', 'undone'], false]);
    assert.equal(enabled(), 1);
    assert.deepEqual(w.kid().deny, ['alt.example.net']);
    assert.equal((await w.me.get(`${w.P}/settings`)).body.today.used, 2, 'taking back does not count');
    assert.deepEqual((await w.me.get(`${w.P}/settings`)).body.stats.find((s) => s.action === 'route_off'), { action: 'route_off', approved: 1, rejected: 0, done: 1, unconfirmed: 0, failed: 0, undone: 1 });
  });

  it('an entry of an ordinary click stays letter for letter the same', async () => {
    setRoute(1);
    await w.me.put(`/api/v1/routes/${w.photos}/toggle`, {}).expect(200);
    const e = w.log('route_disabled');
    setRoute(1);
    assert.deepEqual([e.source, e.message, e.details], ['admin', 'Route "fotos.example.com" disabled', JSON.stringify({ routeId: String(w.photos) })]);
  });

  it('only the first steps: the rest waits for its own approval; stopping after a step', async () => {
    const p = await w.propose('Sperr video.example.com für die Kinder und nimm fotos.example.com vom Netz.', both);
    assert.equal((await w.approve(p, 3).expect(400)).body.field, 'upTo');
    await w.approve(p, 0).expect(400);
    const one = await w.go(p, 1);
    assert.deepEqual([one.state, one.result.code, one.steps.map((s) => s.state), one.can.approve], ['done', 'partly', ['ok', 'waiting'], [2]]);
    assert.equal(enabled(), 1);
    const two = await w.go(one, 2);
    assert.deepEqual([two.result.code, two.steps.map((s) => s.state)], ['done', ['ok', 'ok']]);
    await w.me.post(`${w.P}/${p.id}/undo`, { digest: p.digest }).expect(202);
    await w.rest(p.id);

    const q = await w.propose('Sperr video.example.com für die Kinder und nimm fotos.example.com vom Netz.', both);
    const h = hold();
    try { await w.approve(q).expect(202); await h.reached; await w.me.post(`${w.P}/${q.id}/stop`).expect(200); } finally { h.release(); }
    const s = await w.rest(q.id);
    assert.deepEqual([s.state, s.result.code, s.steps.map((x) => x.state)], ['done', 'partly', ['ok', 'waiting']]);
    h.restore();
    assert.equal(enabled(), 1);
    await w.me.post(`${w.P}/${q.id}/undo`, { digest: q.digest }).expect(202);
    const u = await w.rest(q.id);
    assert.deepEqual(u.steps.map((x) => x.state), ['undone', 'skipped'], 'the rest is not offered after taking back');
  });

  it('a new plan in the conversation replaces the open one; one plan per question; at most five are open', async () => {
    const p = await w.propose('Schalte fotos.example.com aus.', off);
    const q = await w.propose('Nur die Sperre für die Kinder: video.example.com', [{ ...block, page: '[Domain-2]' }], { extra: { conversationId: p.conversationId } });
    const old = await w.plan(p.id);
    assert.deepEqual([old.state, old.replacedBy, old.can.approve], ['replaced', q.id, []]);
    assert.equal((await w.approve(old).expect(409)).body.code, 'closed');
    const run = await w.ask('Schalte fotos.example.com aus.', [{ name: 'propose_plan', args: { steps: off } }, { name: 'propose_plan', args: { steps: off } }]);
    assert.deepEqual(run.steps.map((s) => s.state), ['ok', 'refused']);
    assert.equal(run.lookups, 0);
    assert.equal(run.changes, 0);
    for (let i = 0; i < 3; i++) await w.propose('Schalte fotos.example.com aus.', off);
    assert.match(await w.refused('Schalte fotos.example.com aus.', off), /zu viele Pläne/);
    assert.equal(w.store.inState('open').length, 5);
  });

  it('events are numbered, come again after a number and end with the plan', async () => {
    const p = await w.propose('Schalte fotos.example.com aus.', off);
    await w.go(p);
    const all = (await w.me.get(`${w.P}/${p.id}/events?after=0`).expect(200)).text;
    const types = [...all.matchAll(/^event: (\w+)$/gm)].map((m) => m[1]);
    assert.deepEqual(types, ['created', 'approved', 'step', 'step', 'ended']);
    assert.deepEqual([...all.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1])), [1, 2, 3, 4, 5]);
    const rest = (await w.me.get(`${w.P}/${p.id}/events?after=4`).expect(200)).text;
    assert.deepEqual([...rest.matchAll(/^event: (\w+)$/gm)].map((m) => m[1]), ['ended']);
    assert.equal(JSON.parse(rest.match(/^data: (.*)$/m)[1]).plan.state, 'done');
    await w.me.get(`${w.P}/plan_000000000000000000000000/events`).expect(404);
    setRoute(1);
  });

  it('the pages know whether there are plans, also while the assistant is off; nobody else is told', async () => {
    const state = (id = w.adminId) => w.assistant.pageState(id);
    assert.deepEqual([state().hasPlans, state().openPlans], [false, 0]);
    const p = await w.propose('Schalte fotos.example.com aus.', off);
    assert.deepEqual([state().hasPlans, state().openPlans], [true, 1]);
    await w.go(p);
    await w.me.put(`${w.A}/settings`, { enabled: false }).expect(200);
    try {
      assert.deepEqual(state(), { enabled: false, activeRunId: null, hasPlans: true, hasWatchData: false });
      const member = w.H.makeUser('Gast', {});
      const former = w.H.makeUser('Ehemals', { role: 'admin', enabled: 0 });
      for (const id of [member, former, null]) assert.ok(!('hasPlans' in state(id)) && !('hasWatchData' in state(id)), String(id));
      await w.me.post(`${w.P}/${p.id}/undo`, { digest: p.digest }).expect(202);
      assert.equal((await w.rest(p.id)).steps[0].state, 'undone');
    } finally { await w.me.put(`${w.A}/settings`, { enabled: true }).expect(200); }
  });

  it('lists by state, for every administrator, without the conversation of somebody else', async () => {
    const p = await w.propose('Schalte fotos.example.com aus.', off);
    const other = await w.makeLogin('liste', 'admin', 'Alex Probe');
    const l = (await other.get(`${w.P}?state=open`).expect(200)).body;
    assert.deepEqual([l.plans.length, l.counts, l.plans[0].conversationId, l.plans[0].requestedBy], [1, { open: 1, done: 0, expired: 0 }, null, { name: 'Kim Muster', self: false }]);
    assert.ok(!JSON.stringify(l).includes('Schalte fotos'), 'never the question');
    await other.get(`${w.P}?state=nonsense`).expect(400);
    assert.ok((await w.plan(p.id)).conversationId);
  });
});

describe('who may', () => {
  before(() => w.areas(w.ALL));

  it('no session, no CSRF token, a token of an administrator, a member: refused everywhere', async () => {
    const p = await w.propose('Schalte fotos.example.com aus.', off);
    const raw = require('../src/services/tokens').create({ name: 'full', scopes: ['full-access'], userId: w.adminId }).rawToken;
    const member = await w.makeLogin('mitglied', 'user');
    for (const path of [`${p.id}/approve`, `${p.id}/undo`, `${p.id}/reject`, `${p.id}/stop`, `${p.id}/renew`, `${p.id}/confirm`, 'stop-all', 'resume', 'resume/confirm']) {
      const b = { digest: p.digest, upTo: 1, for: 'approve' };
      await supertest(w.app).post(`${w.P}/${path}`).send(b).expect(401);
      await supertest(w.app).post(`${w.P}/${path}`).set('Authorization', `Bearer ${raw}`).send(b).expect(403);
      await w.me.agent.post(`${w.P}/${path}`).send(b).expect(403);
      await member.post(`${w.P}/${path}`, b).expect(403);
    }
    await supertest(w.app).put(`${w.P}/settings`).set('Authorization', `Bearer ${raw}`).send({ perDay: 5 }).expect(403);
    await supertest(w.app).get(w.P).set('Authorization', `Bearer ${raw}`).expect(403);
    assert.equal((await w.plan(p.id)).state, 'open');
  });

  it('two approvals at once: one wins, it runs once, the other hears who decided', async () => {
    setRoute(1);
    const p = await w.propose('Schalte fotos.example.com aus.', off);
    const answers = await Promise.all([w.approve(p), w.approve(p), w.approve(p), w.me.post(`${w.P}/${p.id}/reject`)]);
    assert.equal(answers.filter((r) => r.status === 202 || r.status === 200).length, 1, JSON.stringify(answers.map((r) => [r.status, r.body.code])));
    const p2 = await w.rest(p.id);
    const late = await w.approve(p).expect(409);
    assert.deepEqual([late.body.code, late.body.state, late.body.by], ['closed', p2.state, 'Kim Muster']);
    assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM activity_log WHERE event_type = 'route_disabled' AND details LIKE ?").get(`%${p.id}%`).n, p2.state === 'done' ? 1 : 0);
    setRoute(1);
  });

  it('only one plan runs at a time, the database holds it as well', async () => {
    const p = await w.propose('Sperr video.example.com für die Kinder.', [block]);
    const q = await w.propose('Schalte fotos.example.com aus.', off);
    w.db.prepare("UPDATE assistant_plans SET state = 'running', phase = 'apply' WHERE id = ?").run(p.id);
    const r = await w.approve(q).expect(409);
    assert.deepEqual([r.body.code, r.body.planId], ['other_running', p.id]);
    assert.throws(() => w.db.prepare("UPDATE assistant_plans SET state = 'running' WHERE id = ?").run(q.id), /UNIQUE/);
  });

  it('the approval is for exactly this plan: another check sum, a changed row', async () => {
    const p = await w.propose('Schalte fotos.example.com aus.', off);
    assert.equal((await w.approve({ ...p, digest: 'a'.repeat(64) }).expect(409)).body.code, 'digest');
    await w.me.post(`${w.P}/${p.id}/approve`, { upTo: 1 }).expect(409);
    const other = w.route('bank.example.com');
    for (const [col, v] of [['params', JSON.stringify({ route: other })], ['action', 'route_on'], ['stand', '{}'], ['texts', '{"title":{"k":"x"},"warnings":[]}']]) {
      const was = w.db.prepare(`SELECT ${col} AS v FROM assistant_plan_steps WHERE plan_id = ?`).get(p.id).v;
      w.db.prepare(`UPDATE assistant_plan_steps SET ${col} = ? WHERE plan_id = ?`).run(v, p.id);
      assert.equal((await w.approve(p).expect(409)).body.code, 'digest', col);
      w.db.prepare(`UPDATE assistant_plan_steps SET ${col} = ? WHERE plan_id = ?`).run(was, p.id);
    }
    assert.equal(w.db.prepare('SELECT enabled FROM routes WHERE id = ?').get(other).enabled, 1);
  });
});

describe('another login confirms again', () => {
  before(() => w.areas(w.ALL));
  const confirm = (who, p, what = 'approve') => who.post(`${w.P}/${p.id}/confirm`, { digest: p.digest, for: what });

  it('the login that asked just clicks; the phone, a second administrator and a new login have to confirm', async () => {
    setRoute(1);
    const p = await w.propose('Schalte fotos.example.com aus.', off);
    const phone = await w.login('admin', 'TestPass123!');
    const seen = await w.plan(p.id, phone);
    assert.deepEqual([seen.needsConfirm, seen.requestedBy.self], [true, true]);
    assert.ok(!JSON.stringify(seen).includes(w.store.plan(p.id).request_session), 'the hash of the login is not given out');
    assert.equal((await w.approve(p, 1, phone).expect(403)).body.code, 'confirm_required');
    // without a confirmation that was begun
    assert.equal((await w.approve(p, 1, phone, { confirmation: { password: 'TestPass123!' } }).expect(409)).body.code, 'confirm_expired');
    const c = (await confirm(phone, p).expect(200)).body;
    assert.deepEqual(c.methods, { passkey: false, totp: false, password: true });
    assert.equal((await w.approve(p, 1, phone, { confirmation: { password: 'falsch' } }).expect(403)).body.code, 'confirm_failed');
    // used up by the failure
    assert.equal((await w.approve(p, 1, phone, { confirmation: { password: 'TestPass123!' } }).expect(409)).body.code, 'confirm_expired');
    await confirm(phone, p).expect(200);
    await w.approve(p, 1, phone, { confirmation: { password: 'TestPass123!' } }).expect(202);
    assert.equal((await w.rest(p.id)).state, 'done');
    // taking back: like approving
    assert.equal((await phone.post(`${w.P}/${p.id}/undo`, { digest: p.digest }).expect(403)).body.code, 'confirm_required');
    await confirm(phone, p, 'approve').expect(200);
    assert.equal((await phone.post(`${w.P}/${p.id}/undo`, { digest: p.digest, confirmation: { password: 'TestPass123!' } }).expect(409)).body.code, 'confirm_expired', 'begun for something else');
    await confirm(phone, p, 'undo').expect(200);
    await phone.post(`${w.P}/${p.id}/undo`, { digest: p.digest, confirmation: { password: 'TestPass123!' } }).expect(202);
    assert.equal((await w.rest(p.id)).result.code, 'undone');
    assert.equal(enabled(), 1);
  });

  it('a confirmation belongs to one plan, one login and one person, and counts once even twice at a time', async () => {
    const p = await w.propose('Schalte fotos.example.com aus.', off);
    const q = await w.propose('Sperr video.example.com für die Kinder.', [block]);
    const phone = await w.login('admin', 'TestPass123!');
    await confirm(phone, q).expect(200);
    assert.equal((await w.approve(p, 1, phone, { confirmation: { password: 'TestPass123!' } }).expect(409)).body.code, 'confirm_expired');
    const reauth = require('../src/services/reauth');
    const t = await reauth.begin(w.adminId, 'x');
    const both = await Promise.all([1, 2].map(() => reauth.finish(t.id, w.adminId, 'x', { password: 'TestPass123!' })));
    assert.deepEqual(both.map((r) => r.method || r.code).sort(), ['expired', 'password']);
    const t2 = await reauth.begin(w.adminId, 'x');
    assert.equal((await reauth.finish(t2.id, w.adminId + 1, 'x', { password: 'TestPass123!' })).code, 'expired');
    // an unknown login of the question: confirm, also in the login that asked
    w.db.prepare('UPDATE assistant_plans SET request_session = NULL WHERE id = ?').run(p.id);
    assert.equal((await w.approve(p).expect(403)).body.code, 'confirm_required');
  });

  it('with a passkey only the passkey counts, on the challenge of this confirmation', async () => {
    const { SoftAuthenticator } = require('./helpers/softWebauthn');
    const who = await w.makeLogin('schluessel', 'admin', 'Alex Probe');
    const mine = new SoftAuthenticator();
    const o = (await who.post('/api/v1/profile/passkeys/register/options', { confirm: { password: 'OtherPass123!' } }).expect(200)).body.data;
    const { response, credential } = mine.create(o);
    await who.post('/api/v1/profile/passkeys/register', { name: 'Handy', response, confirm: { password: 'OtherPass123!' } }).expect(200);
    const p = await w.propose('Schalte fotos.example.com aus.', off);
    // too new to count: the password goes on, and it is said from when on the passkey does
    const fresh = (await confirm(who, p).expect(200)).body.methods;
    assert.deepEqual([fresh.passkey, fresh.password], [false, true]);
    assert.ok(Date.parse(fresh.waiting) > Date.now() + 23 * 3600000);
    w.ageFactors(who.id);
    const c = (await confirm(who, p).expect(200)).body;
    assert.deepEqual([c.methods, !!c.passkeyOptions.challenge], [{ passkey: true, totp: false, password: false }, true]);
    assert.equal((await w.approve(p, 1, who, { confirmation: { password: 'OtherPass123!' } }).expect(403)).body.code, 'confirm_failed');
    const old = mine.get(c.passkeyOptions, credential);
    await confirm(who, p).expect(200);
    assert.equal((await w.approve(p, 1, who, { confirmation: { passkey: old } }).expect(403)).body.code, 'confirm_failed', 'the challenge of the one before');
    const again = (await confirm(who, p).expect(200)).body;
    await w.approve(p, 1, who, { confirmation: { passkey: mine.get(again.passkeyOptions, credential) } }).expect(202);
    const r = await w.rest(p.id);
    assert.deepEqual([r.state, r.decision.by], ['done', 'Alex Probe']);
  });

  it('five wrong tries lock it, also the right password then; rejecting needs none', async () => {
    const p = await w.propose('Schalte fotos.example.com aus.', off);
    const second = await w.makeLogin('zweite', 'admin', 'Alex Probe');
    for (let i = 0; i < 5; i++) { await confirm(second, p).expect(200); assert.equal((await w.approve(p, 1, second, { confirmation: { password: 'nein' } })).body.code, 'confirm_failed'); }
    await confirm(second, p).expect(200);
    assert.equal((await w.approve(p, 1, second, { confirmation: { password: 'OtherPass123!' } }).expect(429)).body.code, 'confirm_locked');
    await second.post(`${w.P}/${p.id}/reject`).expect(200);
    const r = await w.plan(p.id);
    assert.deepEqual([r.state, r.decision.by, r.decision.via, r.can.renew], ['rejected', 'Alex Probe', 'portal', true]);
  });

  it('making a plan anew is no way around it', async () => {
    const p = await w.propose('Schalte fotos.example.com aus.', off);
    const phone = await w.login('admin', 'TestPass123!');
    await phone.post(`${w.P}/${p.id}/reject`).expect(200);
    const q = (await phone.post(`${w.P}/${p.id}/renew`).expect(201)).body.plan;
    assert.deepEqual([q.state, q.needsConfirm, q.renewedFrom], ['open', true, p.id]);
    assert.equal((await w.approve(q, 1, phone).expect(403)).body.code, 'confirm_required');
    const old = await w.plan(p.id);
    assert.deepEqual([old.renewedAs, old.can.renew], [q.id, false]);
    assert.equal((await phone.post(`${w.P}/${p.id}/renew`).expect(409)).body.code, 'not_renewable');
    assert.equal((await w.plan(q.id)).needsConfirm, false, 'the login that asked at first');
  });
});

describe('what if', () => {
  before(() => w.areas(w.ALL));

  it('the place changed since the plan: it stops, nothing is overwritten, a new plan reads afresh', async () => {
    const p = await w.propose('Benenne Laptop-Alt in Laptop-Neu um und schalte fotos.example.com aus.', [{ action: 'route_off', route: '[Domain-1]' }, { action: 'device_rename', device: 'Laptop-Alt', name: 'Laptop-Neu' }]);
    w.db.prepare("UPDATE peers SET name = 'Laptop-Anders' WHERE id = ?").run(w.device);
    const r = await w.go(p);
    assert.deepEqual([r.state, r.result.code, r.steps.map((s) => s.state)], ['failed', 'changed', ['ok', 'failed']]);
    assert.match(r.result.text.text, /etwas geändert/);
    assert.ok(r.result.help.spans);
    assert.equal(w.db.prepare('SELECT name FROM peers WHERE id = ?').get(w.device).name, 'Laptop-Anders');
    assert.deepEqual([r.can.undo, r.can.renew], [true, true], 'the first step stays and can be taken back');
    const q = (await w.me.post(`${w.P}/${p.id}/renew`).expect(201)).body.plan;
    assert.deepEqual(q.steps.map((s) => s.title.text), ['Gerät „Laptop-Anders“ umbenennen'], 'only what is not done');
    w.db.prepare("UPDATE peers SET name = 'Laptop-Alt' WHERE id = ?").run(w.device);
    await w.me.post(`${w.P}/${p.id}/undo`, { digest: p.digest }).expect(202);
    assert.equal((await w.rest(p.id)).state, 'failed');
    assert.equal(enabled(), 1);
  });

  it('somebody already switched the route off: the plan never switches it on again', async () => {
    const p = await w.propose('Schalte fotos.example.com aus.', off);
    setRoute(0);
    const r = await w.go(p);
    assert.deepEqual([r.state, r.result.code, r.steps[0].state], ['failed', 'changed', 'failed']);
    assert.equal(enabled(), 0);
    setRoute(1);
  });

  it('nobody decides: it expires, also at the moment of the click; then it can be made anew', async () => {
    const p = await w.propose('Schalte fotos.example.com aus.', off);
    w.db.prepare('UPDATE assistant_plans SET expires_at = ? WHERE id = ?').run(Date.now() - 1, p.id);
    const r = await w.approve(p).expect(409);
    assert.equal(r.body.code, 'expired');
    const e = await w.plan(p.id);
    assert.deepEqual([e.state, e.steps[0].state, e.can], ['expired', 'skipped', { approve: [], reject: false, stop: false, undo: false, renew: true, recheck: false, human: false, finish: false }]);
    assert.equal((await w.me.post(`${w.P}/${p.id}/renew`).expect(201)).body.plan.state, 'open');
  });

  it('the rest of a plan expires as well', async () => {
    const p = await w.propose('Sperr video.example.com für die Kinder und nimm fotos.example.com vom Netz.', both);
    const one = await w.go(p, 1);
    w.db.prepare('UPDATE assistant_plans SET expires_at = ? WHERE id = ?').run(Date.now() - 1, p.id);
    assert.equal((await w.plan(p.id)).can.approve.length, 0);
    assert.equal(w.store.plan(p.id).state, 'done');
    const c = (await w.approve(one, 2).expect(409)).body.code;
    assert.equal(c, 'digest', 'the time belongs to the plan as well');
    w.dns.updateProfile(w.gateway, w.kids, { deny: ['alt.example.net'] });
  });

  it('the person who approved is no administrator any more, is locked or gone: it stops before the next step', async () => {
    for (const change of ["role = 'user'", 'enabled = 0']) {
      setRoute(1);
      const p = await w.propose('Sperr video.example.com für die Kinder und nimm fotos.example.com vom Netz.', both);
      const other = await w.makeLogin(`kurz${change.length}`, 'admin');
      await other.post(`${w.P}/${p.id}/confirm`, { digest: p.digest, for: 'approve' }).expect(200);
      w.answers['/api/dns/test'] = null;
      const was = w.dns.updateProfile;
      w.dns.updateProfile = (...a) => { const r = was(...a); w.db.prepare(`UPDATE users SET ${change} WHERE id = ?`).run(other.id); return r; };
      try { await w.approve(p, 2, other, { confirmation: { password: 'OtherPass123!' } }).expect(202); const r = await w.rest(p.id); assert.deepEqual([r.state, r.result.code, r.steps.map((s) => s.state)], ['canceled', 'approver', ['ok', 'skipped']]); } finally { w.dns.updateProfile = was; }
      assert.equal(enabled(), 1);
      await w.me.post(`${w.P}/${p.id}/undo`, { digest: p.digest }).expect(202);
      assert.equal((await w.rest(p.id)).result.code, 'undone');
    }
  });

  it('the area, the assistant or everything is switched off in the middle: the running step ends, the next does not begin', async () => {
    const cases = [['area_off', () => w.areas({ routes: 'off' }), () => w.areas({ routes: 'ask' })], ['stopped', () => w.me.post(`${w.P}/stop-all`).expect(200), null], ['disabled', () => w.me.put(`${w.A}/settings`, { enabled: false }).expect(200), () => w.me.put(`${w.A}/settings`, { enabled: true }).expect(200)]];
    for (const [code, act, again] of cases) {
      const p = await w.propose('Sperr video.example.com für die Kinder und nimm fotos.example.com vom Netz.', both);
      const waiting = code === 'area_off' ? await w.propose('Schalte fotos.example.com aus.', off) : null;
      const h = hold();
      try {
        await w.approve(p).expect(202);
        await h.reached;
        await act();
        h.release();
        const r = await w.rest(p.id);
        assert.deepEqual([r.state, r.result.code, r.steps.map((s) => s.state)], ['canceled', code, ['ok', 'skipped']]);
        if (waiting) assert.deepEqual((({ state, result }) => [state, result.code])(await w.plan(waiting.id)), ['canceled', 'area_off']);
        // taking back works all the same
        await w.me.post(`${w.P}/${p.id}/undo`, { digest: p.digest }).expect(202);
        assert.equal((await w.rest(p.id)).steps[0].state, 'undone');
      } finally { h.release(); h.restore(); w.settings.set('assistant.plans_stopped', ''); if (again) await again(); }
    }
    assert.equal(enabled(), 1);
  });

  it('the daily limit: what does not fit any more is not approved, a proposal costs nothing', async () => {
    await w.me.put(`${w.P}/settings`, { perDay: 1 }).expect(200);
    const p = await w.propose('Sperr video.example.com für die Kinder und nimm fotos.example.com vom Netz.', both);
    const r = await w.approve(p).expect(429);
    assert.deepEqual([r.body.code, r.body.left], ['daily_limit', 1]);
    const one = await w.go(p, 1);
    assert.equal((await w.approve(one, 2).expect(429)).body.left, 0);
    await w.me.post(`${w.P}/${p.id}/undo`, { digest: p.digest }).expect(202);
    assert.equal((await w.rest(p.id)).result.code, 'undone');
    await w.me.put(`${w.P}/settings`, { perDay: 10 }).expect(200);
  });

  it('the emergency stop: open plans end, nothing is proposed or approved, only a confirmed person lifts it', async () => {
    const p = await w.propose('Schalte fotos.example.com aus.', off);
    const v = (await w.me.post(`${w.P}/stop-all`).expect(200)).body;
    assert.equal(v.stopped.by, 'Kim Muster');
    assert.deepEqual((({ state, result, can }) => [state, result.code, can.approve])(await w.plan(p.id)), ['canceled', 'stopped', []]);
    assert.equal((await w.me.post(`${w.P}/${p.id}/renew`).expect(409)).body.code, 'stopped');
    const run = await w.ask('Schalte fotos.example.com aus.', [{ name: 'propose_plan', args: { steps: off } }]);
    assert.deepEqual([run.state, run.planId, run.steps[0].state], ['done', null, 'refused'], 'looking and explaining go on');
    await w.me.put(`${w.P}/settings`, { areas: { routes: 'ask' }, stopped: null }).expect(400);
    assert.equal((await w.me.post(`${w.P}/resume`).expect(403)).body.code, 'confirm_required');
    assert.equal((await w.me.post(`${w.P}/resume`, { confirmation: { password: 'TestPass123!' } }).expect(409)).body.code, 'confirm_expired');
    await w.me.post(`${w.P}/resume/confirm`).expect(200);
    assert.equal((await w.me.post(`${w.P}/resume`, { confirmation: { password: 'TestPass123!' } }).expect(200)).body.stopped, null);
  });

  it('taking back: refused as a whole when somebody changed one place since', async () => {
    const p = await w.propose('Sperr video.example.com für die Kinder und nimm fotos.example.com vom Netz.', both);
    await w.go(p);
    // another entry of the same list does not matter
    w.dns.updateProfile(w.gateway, w.kids, { deny: ['alt.example.net', 'neu.example.org', 'video.example.com'] });
    setRoute(1);
    const r = await w.me.post(`${w.P}/${p.id}/undo`, { digest: p.digest }).expect(409);
    assert.deepEqual([r.body.code, r.body.n], ['undo_changed', 2]);
    assert.deepEqual(w.kid().deny, ['alt.example.net', 'neu.example.org', 'video.example.com'], 'nothing was taken back');
    setRoute(0);
    await w.me.post(`${w.P}/${p.id}/undo`, { digest: p.digest }).expect(202);
    await w.rest(p.id);
    assert.deepEqual(w.kid().deny, ['alt.example.net', 'neu.example.org'], 'the entry of somebody else stays');
    w.dns.updateProfile(w.gateway, w.kids, { deny: ['alt.example.net'] });
    assert.equal((await w.me.post(`${w.P}/${p.id}/undo`, { digest: p.digest }).expect(409)).body.code, 'undo_none');
  });

  it('taking back does not work: „Bitte ansehen“ and an urgent notice', async () => {
    const p = await w.propose('Schalte fotos.example.com aus.', off);
    await w.go(p);
    const routes = require('../src/services/routes');
    const was = routes.setEnabled;
    routes.setEnabled = async () => { throw new Error('caddy is away'); };
    try { await w.me.post(`${w.P}/${p.id}/undo`, { digest: p.digest }).expect(202); const r = await w.rest(p.id); assert.deepEqual([r.state, r.steps[0].state, r.result.title.text.startsWith('Bitte ansehen')], ['needs_attention', 'attention', true]); } finally { routes.setEnabled = was; }
    const n = w.H.lastNotification();
    assert.deepEqual([n.event_type, n.priority], ['assistant_plan_attention', 'critical']);
    assert.ok(!/fotos|Muster/.test(n.title + n.body));
    setRoute(1);
  });
});

describe('after a restart', () => {
  before(() => w.areas(w.ALL));
  const broken = async (counted, change) => {
    const p = await w.propose('Schalte fotos.example.com aus und sperr video.example.com für die Kinder.', [{ action: 'route_off', route: '[Domain-1]' }, { ...block, page: '[Domain-2]' }]);
    w.store.move(p.id, 'open', 'running', { phase: 'apply', approved_upto: 2, decided_by: w.adminId, decided_name: 'Kim Muster', started_at: Date.now() });
    w.store.setStep(p.id, 1, { state: 'running', startedAt: Date.now(), ...(counted ? { countedAt: Date.now() } : {}) });
    if (change) setRoute(0);
    w.plans.halt();
    w.plans.start();
    await w.sleep(30);
    return w.plan(p.id);
  };

  it('looks what holds, writes it down and never goes on by itself', async () => {
    const worked = await broken(true, true);
    assert.deepEqual([worked.state, worked.steps.map((s) => s.state), worked.can.approve, worked.can.undo], ['interrupted', ['ok', 'waiting'], [2], true]);
    assert.match(worked.steps[0].result.text, /Nach dem Neustart/);
    await w.sleep(50);
    assert.deepEqual(w.kid().deny, ['alt.example.net']);
    setRoute(1);
    for (const counted of [true, false]) {
      const not = await broken(counted, false);
      assert.deepEqual([not.state, not.steps.map((s) => s.state), not.can.approve], ['interrupted', ['waiting', 'waiting'], [1, 2]]);
    }
    assert.equal(enabled(), 1);
  });

  it('neither before nor after: needs a look', async () => {
    const p = await w.propose('Benenne Laptop-Alt in Laptop-Neu um.', [{ action: 'device_rename', device: 'Laptop-Alt', name: 'Laptop-Neu' }]);
    w.store.move(p.id, 'open', 'running', { phase: 'apply', approved_upto: 1, decided_by: w.adminId, decided_name: 'Kim Muster', started_at: Date.now() });
    w.store.setStep(p.id, 1, { state: 'running', countedAt: Date.now() });
    w.db.prepare("UPDATE peers SET name = 'Laptop-X' WHERE id = ?").run(w.device);
    w.plans.halt(); w.plans.start();
    const r = await w.plan(p.id);
    assert.deepEqual([r.state, r.steps[0].state, r.can.approve], ['needs_attention', 'attention', []]);
    w.db.prepare("UPDATE peers SET name = 'Laptop-Alt' WHERE id = ?").run(w.device);
  });
});

describe('a restored backup', () => {
  it('ends open plans, keeps the proof and the emergency stop, forgets what could be taken back', async () => {
    await w.areas(w.ALL);
    setRoute(1);
    const done = await w.propose('Schalte fotos.example.com aus.', off);
    await w.go(done);
    const open = await w.propose('Sperr video.example.com für die Kinder.', [block]);
    const backup = require('../src/services/backup');
    const data = await backup.createBackup();
    assert.ok(!JSON.stringify(data).includes(open.id), 'no plan in a backup');
    w.settings.set('assistant.plans_stopped', JSON.stringify({ by: 'Kim Muster', at: Date.now() }));
    await backup.restoreBackup(data);
    const p = w.store.plan(open.id);
    assert.deepEqual([p.state, p.result_code, p.requested_by, p.request_session], ['canceled', 'restored', null, null]);
    const me = await w.login('admin', 'TestPass123!');
    const v = await w.plan(done.id, me);
    assert.deepEqual([v.state, v.can.undo, v.can.renew, v.requestedBy.name], ['done', false, false, 'Kim Muster']);
    assert.ok(require('../src/services/assistant/plans/settings').stopped(), 'only a person lifts it');
  });
});
