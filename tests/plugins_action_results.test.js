'use strict';

// Results that come later (docs/plugins.md "Results that come later", services/plugins/actionResults.js): an action
// that is only under way answers `pending`, its plugin reports the end with gc.actions.report, the plugin that asked
// gets the hook actionResult. Only these two know the runId.

const crypto = require('node:crypto');
process.env.GC_ENCRYPTION_KEY = process.env.GC_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const { describe, it, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const supertest = require('supertest');
const { helloPackage, HELLO } = require('./helpers/plugins');
const { setup, teardown, getCsrf } = require('./helpers/setup');
const H = require('./helpers/notify');

let agent, csrf, app, runtime, plugins, results, anna;
const API = '/api/v1/plugins';
const base = JSON.parse(fs.readFileSync(path.join(HELLO, 'plugin.json'), 'utf8'));

async function install(buf) {
  const r = await agent.post(API + '/inspect').set('X-CSRF-Token', csrf).set('Content-Type', 'application/octet-stream').send(buf).expect(200);
  await agent.post(API + '/install').set('X-CSRF-Token', csrf).send({ token: r.body.token, accept: true }).expect(200);
}
const kv = (id, key, value) => agent.post(`${API}/${id}/api/kv`).set('X-CSRF-Token', csrf).send({ key, value }).expect(200);
const kvGet = async (id, key) => (await agent.get(`${API}/${id}/api/kv`).query({ key }).expect(200)).body.value;
const call = (op, opts, id) => agent.post(`${API}/${id}/api/actions`).set('X-CSRF-Token', csrf).send({ op, opts });
const run = async (userId = anna) => (await call('run', { userId, actionId: 'hello/lock:1' }, 'hello-auto').expect(200)).body.result;
const report = async (runId, o = {}, id = 'hello') => (await call('report', { runId, result: 'failed', ...o }, id).expect(200)).body.result;
const got = async () => (await kvGet('hello-auto', 'action-results')) || [];
const rows = () => H.db().prepare('SELECT * FROM plugin_action_runs ORDER BY created_at').all();
async function until(fn, what) {
  for (const end = Date.now() + 30000; Date.now() < end;) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 30)); }
  return assert.fail('never: ' + what);
}
const gone = () => until(() => !rows().length, 'the run is over');
/** Like the sweep of every minute, until nothing is open. A sweep passes over a run that is just being handed over, so a fixed number of them proves nothing. */
const sweptAway = () => until(async () => { await results.sweep(); return !rows().length; }, 'swept away');

before(async () => {
  ({ agent, app } = await setup());
  csrf = getCsrf();
  runtime = require('../src/services/plugins/runtime');
  plugins = require('../src/services/plugins');
  results = require('../src/services/plugins/actionResults');
  await install(helloPackage());
  await install(helloPackage({ overrides: { id: 'hello-auto', name: 'Automatik', permissions: { ...base.permissions, actions: true } } }));
  await install(helloPackage({ overrides: { id: 'hello-two', name: 'Zweites' } }));
  for (const id of ['hello', 'hello-auto', 'hello-two']) assert.equal(await runtime.waitRunning(id), true, id);
});
beforeEach(async () => {
  require('../src/services/plugins/hostApi')._resetActionsBudgetForTest();
  results.dropAll();
  anna = H.makeUser('ar-anna');
  await kv('hello', 'quick-actions', [{ id: 'lock:1', title: 'Schloss' }]);
  await kv('hello', 'quick-result', { ok: true, pending: true, message: 'Befehl unterwegs' });
  await kv('hello', 'quick-report', null);
  await kv('hello-auto', 'action-results', []);
  await kv('hello-auto', 'action-result-mode', null);
});
after(async () => { await plugins.stop(); teardown(); });

describe('results that come later', () => {
  it('pending → report → actionResult: once, the message as plain text, the log without text and runId', async () => {
    const r = await run();
    assert.match(r.runId, /^[0-9a-f]{32}$/);
    assert.deepEqual([r.ok, r.pending, r.message], [true, true, 'Befehl unterwegs']);
    assert.equal(await kvGet('hello', 'quick-run-id'), r.runId);
    assert.deepEqual(await report(r.runId, { message: ` Auto\n\u202e meldet:\u0000 <b>offen</b>\u200b ${'x'.repeat(300)}` }), { accepted: true });
    const [x] = await until(async () => { const l = await got(); return l.length && l; }, 'the hook');
    assert.deepEqual({ ...x, at: 0, message: 0 }, { runId: r.runId, plugin: 'hello', id: 'lock:1', userId: anna, result: 'failed', message: 0, at: 0 });
    assert.ok(x.message.startsWith('Auto meldet: <b>offen</b> xxx') && x.message.length === 120, x.message);
    assert.ok(Date.now() - Date.parse(x.at) < 60000);
    await gone();
    assert.deepEqual(await report(r.runId), { accepted: false }, 'only once');
    const log = H.db().prepare("SELECT * FROM activity_log WHERE event_type LIKE 'plugin_automation%' ORDER BY id DESC LIMIT 2").all();
    assert.match(log[1].message, /\(pending\)$/);
    assert.match(log[0].message, /ended \(failed\)$/);
    assert.equal(log[0].severity, 'warning');
    assert.deepEqual(JSON.parse(log[0].details), { plugin: 'hello-auto', target: 'hello', action: 'lock:1', userId: anna, result: 'failed' });
    for (const t of ['activity_log', 'plugin_logs']) {
      let all = '';
      try { all = JSON.stringify(H.db().prepare(`SELECT * FROM ${t}`).all()); } catch { continue; }
      assert.ok(!all.includes(r.runId), `${t}: no runId`);
    }
  });

  it('not pending (or failed): no runId for the caller, nothing stays open', async () => {
    for (const answer of [{ ok: true }, { ok: false, pending: true }, { ok: true, pending: 'yes' }]) {
      await kv('hello', 'quick-result', answer);
      const r = await run();
      assert.ok(!('pending' in r) && !('runId' in r), JSON.stringify(answer));
      assert.deepEqual(await report(await kvGet('hello', 'quick-run-id')), { accepted: false });
    }
    assert.equal(rows().length, 0);
  });

  it('a report before the answer is kept until the caller has it', async () => {
    await kv('hello', 'quick-report', { result: 'ok' });
    const r = await run();
    assert.deepEqual(await kvGet('hello', 'quick-reported'), { accepted: true });
    const [x] = await until(async () => { const l = await got(); return l.length && l; }, 'the hook');
    assert.deepEqual([x.runId, x.result, x.message], [r.runId, 'ok', null]);
  });

  it('an app gets pending, never a runId, and its plugin gets none either', async () => {
    const d = H.makeDevice(anna);
    const r = await supertest(app).post('/api/v1/client/actions/hello/lock:1').set('X-API-Token', d.raw).send({});
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body, { ok: true, message: 'Befehl unterwegs', state: null, widget: null, unchanged: false, pending: true });
    assert.equal(await kvGet('hello', 'quick-run-id'), null);
    assert.match(H.db().prepare("SELECT message FROM activity_log WHERE event_type = 'plugin_quick_action' ORDER BY id DESC").get().message, /\(pending\)$/);
  });

  it('another plugin, an unknown or an old run: the same answer; malformed arguments are refused', async () => {
    const { runId } = await run();
    for (const id of ['hello-two', 'hello-auto']) assert.deepEqual(await report(runId, {}, id), { accepted: false }, id);
    assert.deepEqual(await report('0'.repeat(32)), { accepted: false });
    H.db().prepare('UPDATE plugin_action_runs SET created_at = created_at - ?').run(results.OPEN_MS);
    assert.deepEqual(await report(runId), { accepted: false }, 'after two hours');
    await results.sweep();
    assert.equal(rows().length, 0);
    for (const bad of [{ runId: 'x' }, { runId: 7 }, { result: 'done' }, { result: undefined }, { message: { a: 1 } }]) {
      const r = await call('report', { runId, result: 'ok', ...bad }, 'hello');
      assert.deepEqual([r.status, r.body.code], [400, 'ERR_INVALID'], JSON.stringify(bad));
      assert.ok(!JSON.stringify(r.body).includes(runId));
    }
    assert.deepEqual(await got(), []);
  });

  it('access withdrawn in between: taken without an error, told to nobody', async () => {
    const silent = async (change) => {
      const { runId } = await run();
      await change();
      assert.deepEqual(await report(runId), { accepted: true });
      await gone();
      assert.deepEqual(await got(), []);
    };
    await silent(() => kv('hello', 'quick-actions', []));
    await kv('hello', 'quick-actions', [{ id: 'lock:1', title: 'Schloss' }]);
    await silent(() => H.db().prepare('UPDATE users SET enabled = 0 WHERE id = ?').run(anna));
    anna = H.makeUser('ar-berta');
    const { runId } = await run();
    H.db().prepare('DELETE FROM users WHERE id = ?').run(anna);
    assert.equal(rows().length, 0, 'the account is gone');
    assert.deepEqual(await report(runId), { accepted: false });
  });

  it('the caller does not run or fails: tried again, not for ever', async () => {
    let { runId } = await run();
    await runtime.ensureStopped('hello-auto');
    assert.deepEqual(await report(runId, { result: 'unknown' }), { accepted: true });
    await results.sweep();
    assert.equal(rows().length, 1, 'kept');
    await plugins.reconcile();
    assert.equal(await runtime.waitRunning('hello-auto'), true);
    await sweptAway();
    assert.deepEqual((await got()).map((x) => [x.runId, x.result]), [[runId, 'unknown']]);

    await kv('hello-auto', 'action-result-mode', 'throw');
    ({ runId } = await run());
    await report(runId);
    await until(async () => (await got()).length === 2, 'the first try');
    await sweptAway();
    await results.sweep();
    assert.equal((await got()).length, 1 + results.MAX_TRIES, 'exactly that often');
    const n = H.db().prepare("SELECT COUNT(*) AS n FROM activity_log WHERE event_type = 'plugin_automation_result' AND json_extract(details, '$.userId') = ?").get(anna).n;
    assert.equal(n, 2, 'one log row per result');
  });

  /** While fn() runs, `method` of plugin `id` goes through tap(original call). */
  async function tapped(id, method, tap, fn) {
    const call0 = runtime.call;
    runtime.call = (p, m, ...r) => (p === id && m === method ? tap(() => call0(p, m, ...r)) : call0(p, m, ...r));
    try { await fn(); } finally { runtime.call = call0; }
  }

  it('access withdrawn while GateControl asks the other plugin: not handed over', async () => {
    const plugin = () => H.db().prepare("SELECT manifest FROM plugins WHERE id = 'hello-auto'").get().manifest;
    const setManifest = (m) => H.db().prepare("UPDATE plugins SET manifest = ? WHERE id = 'hello-auto'").run(m);
    const before0 = plugin();
    const less = JSON.parse(before0);
    delete less.permissions.actions;
    const cases = {
      'account disabled': [() => H.db().prepare('UPDATE users SET enabled = 0 WHERE id = ?').run(anna), 0],
      'account deleted': [() => H.db().prepare('DELETE FROM users WHERE id = ?').run(anna), 0],
      'permission gone': [() => setManifest(JSON.stringify(less)), 0],
      'caller stopped': [() => runtime.ensureStopped('hello-auto'), 1],
    };
    for (const [name, [change, left]] of Object.entries(cases)) {
      anna = H.makeUser('ar-weg');
      const { runId } = await run();
      let asked = false;
      await tapped('hello', 'quickActions', async (go) => { const r = await go(); await change(); asked = true; return r; }, async () => {
        await report(runId, { message: 'geheim' });
        await until(() => asked, name);
        await new Promise((r) => setTimeout(r, 100));
      });
      assert.equal(rows().length, left, name);
      setManifest(before0);
      await plugins.reconcile();
      assert.equal(await runtime.waitRunning('hello-auto'), true);
      assert.deepEqual(await got(), [], name);
      results.dropAll();
    }
  });

  it('one sweep at a time; a plugin that does not answer costs one wait, the others get theirs', async () => {
    const add = H.db().prepare("INSERT INTO plugin_action_runs (run_id, caller, target, action, user_id, created_at, result, reported_at) VALUES (?, 'hello-auto', ?, 'lock:1', ?, ?, 'ok', ?)");
    const id = () => crypto.randomBytes(16).toString('hex');
    const now = Date.now();
    await kv('hello-two', 'quick-actions', [{ id: 'lock:1', title: 'Schloss' }]);
    for (let i = 0; i < 20; i++) add.run(id(), 'hello', anna, now, now - 1000);
    const other = id();
    add.run(other, 'hello-two', anna, now, now);
    const never = () => Promise.reject(Object.assign(new Error('no answer'), { code: 'ERR_TIMEOUT' }));
    let n = 0;
    await tapped('hello', 'quickActions', async () => { n += 1; await new Promise((r) => setTimeout(r, 50)); return never(); }, () => Promise.all([results.sweep(), results.sweep(), results.sweep()]));
    assert.equal(n, 1, 'asked once');
    assert.deepEqual((await got()).map((x) => x.runId), [other]);
    assert.equal(rows().length, 20, 'kept for the next time');
    // the same for the plugin that asked; one that answers with an error gets the others all the same
    n = 0;
    await tapped('hello-auto', 'actionResult', () => { n += 1; return never(); }, () => results.sweep());
    assert.equal(n, 1);
    n = 0;
    await tapped('hello-auto', 'actionResult', () => { n += 1; return Promise.reject(new Error('broken')); }, () => results.sweep());
    assert.equal(n, 20);
    await sweptAway();
  });

  it('a message that only looks empty is none', () => {
    for (const m of ['\u3164', ' \u115f\u1160 \uffa0', '\u2800\u2800', '\ufe0f', '\u00a0\u3000', '\u200b', '', 5, null]) assert.equal(results.clean(m), null, JSON.stringify(m));
    assert.equal(results.clean('Tür \u2764\ufe0f offen'), 'Tür \u2764\ufe0f offen');
  });

  it('at most 100 open runs per pair of plugins; old ones do not count', async () => {
    const add = H.db().prepare("INSERT INTO plugin_action_runs (run_id, caller, target, action, user_id, created_at) VALUES (?, ?, 'hello', 'x', ?, ?)");
    for (let i = 0; i < results.MAX_OPEN; i++) add.run(crypto.randomBytes(16).toString('hex'), 'hello-auto', anna, Date.now());
    const full = await run();
    assert.equal(full.pending, true);
    assert.ok(!('runId' in full));
    H.db().prepare("UPDATE plugin_action_runs SET created_at = 1 WHERE rowid = (SELECT MIN(rowid) FROM plugin_action_runs)").run();
    assert.ok((await run()).runId);
    results.dropAll();
    for (let i = 0; i < results.MAX_OPEN; i++) add.run(crypto.randomBytes(16).toString('hex'), 'somebody-else', anna, Date.now());
    assert.ok((await run()).runId, 'another pair has its own');
  });

  it('no backup holds them', async () => {
    const { runId } = await run();
    const backup = require('../src/services/backup');
    const b = await backup.createBackup();
    const text = JSON.stringify(b);
    assert.ok(!text.includes(runId) && !text.includes('plugin_action_runs'));
  });

  it('removing either plugin ends its open runs, restoring a backup all of them', async () => {
    await run();
    await plugins.uninstall('hello-two', { mode: 'keep' });
    assert.equal(rows().length, 1, 'not its business');
    await plugins.uninstall('hello-auto', { mode: 'keep' });
    assert.equal(rows().length, 0);
    H.db().prepare("INSERT INTO plugin_action_runs (run_id, caller, target, action, user_id, created_at) VALUES ('a', 'b', 'hello', 'x', ?, ?)").run(anna, Date.now());
    await plugins.uninstall('hello', { mode: 'keep' });
    assert.equal(rows().length, 0);

    // restoring a backup ends them too, also for an account that stays
    const backup = require('../src/services/backup');
    const b = JSON.parse(JSON.stringify(await backup.createBackup()));
    delete b.data.users;
    H.db().prepare("INSERT INTO plugin_action_runs (run_id, caller, target, action, user_id, created_at) VALUES ('a', 'b', 'c', 'x', ?, ?)").run(anna, Date.now());
    await backup.restoreBackup(b);
    assert.equal(rows().length, 0);
  });
});
