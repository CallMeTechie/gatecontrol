'use strict';

// A network change on trial (docs/feature-net-trial.md): goes back by itself, whatever happens to the server, the clock or
// the page; only the person who still gets here can keep it.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { world } = require('./helpers/mcp');

const ROOT = path.join(__dirname, '..');
const API = '/api/v1/net-trial';
const VPN = '10.8.0.9';
const OUT = '203.0.113.9';
let w, kim, alex, trials, settings, hub, told, real, at;

const dns = () => settings.get('custom_dns');
const state = () => { const t = w.db.prepare('SELECT state, code FROM net_trials ORDER BY id DESC LIMIT 1').get(); return t ? [t.state, t.code] : null; };
const change = (v = '10.9.9.9', extra = {}) => trials.run({ place: 'vpn_dns', userId: kim.id, change: async () => settings.set('custom_dns', v), ...extra });
/** Time goes by. wall: how far the clock on the wall moves, when it is not the same */
const wait = (ms, wall = ms) => { at.up += ms; at.wall += wall; };
const types = () => told.splice(0);

before(async () => {
  w = await world();
  trials = require('../src/services/netTrial');
  settings = require('../src/services/settings');
  hub = require('../src/services/notify/hub');
  kim = await w.person('kim');
  alex = await w.person('alex');
  real = { emit: hub.emitNetTrial, now: trials._clock.now, effects: trials.PLACES.vpn_dns.effects };
});
after(() => { trials.stop(); w.teardown(); });
beforeEach(() => {
  trials.stop();
  w.db.prepare('DELETE FROM net_trials').run();
  settings.set('custom_dns', '10.8.0.1');
  at = { wall: Date.now(), up: 5000000, boot: 'eins' };
  trials._clock.now = () => ({ ...at });
  trials.PLACES.vpn_dns.effects = real.effects;
  told = [];
  hub.emitNetTrial = (what, x) => { told.push(what); return real.emit(what, x); };
});

describe('by itself', () => {
  it('counts at once and goes back after three minutes, without a request from anywhere', async () => {
    const t = await change();
    assert.deepEqual([t.state, t.secondsLeft, dns()], ['trial', 180, '10.9.9.9']);
    wait(179000);
    await trials._look();
    assert.equal(dns(), '10.9.9.9');
    wait(1000);
    await trials._look();
    assert.deepEqual([dns(), state(), types()], ['10.8.0.1', ['returned', 'time'], ['started', 'returned']]);
  });

  it('its own timer does it', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await change();
    wait(180000);
    t.mock.timers.tick(5000);
    for (let i = 0; i < 50 && state()[0] !== 'returned'; i++) await new Promise((r) => { setImmediate(r); });
    assert.equal(dns(), '10.8.0.1');
  });

  it('a setting that was not there is gone again, and nothing beside it is touched', async () => {
    w.db.prepare("DELETE FROM settings WHERE key = 'custom_dns'").run();
    await change();
    settings.set('portal.prefix', 'anders');
    wait(180000);
    await trials._look();
    assert.deepEqual([w.db.prepare("SELECT 1 FROM settings WHERE key = 'custom_dns'").get(), settings.get('portal.prefix')], [undefined, 'anders']);
  });

  it('the split tunnel the same way', async () => {
    settings.set('split_tunnel_preset', '{"mode":"off"}');
    await trials.run({ place: 'split_tunnel', userId: kim.id, change: async () => settings.set('split_tunnel_preset', '{"mode":"include"}') });
    wait(180000);
    await trials._look();
    assert.equal(settings.get('split_tunnel_preset'), '{"mode":"off"}');
  });

  it('through the real endpoints as well', async () => {
    require('../src/services/license')._overrideForTest({ custom_dns: true, split_tunnel_preset: true, api_tokens: true });
    await trials.run({ place: 'vpn_dns', userId: kim.id, change: () => kim.put('/api/v1/settings/dns', { dns: '10.7.7.7' }).expect(200) });
    assert.equal(dns(), '10.7.7.7');
    wait(180000);
    await trials._look();
    assert.equal(dns(), '10.8.0.1');
  });
});

describe('the clock', () => {
  it('on the wall may jump, in both directions: three minutes stay three minutes', async () => {
    for (const jump of [-3600000, 3600000]) {
      settings.set('custom_dns', '10.8.0.1');
      await change();
      wait(60000, jump);
      await trials._look();
      assert.equal(dns(), '10.9.9.9', `after one minute, ${jump}`);
      wait(120000, 0);
      await trials._look();
      assert.equal(dns(), '10.8.0.1', `after three, ${jump}`);
    }
  });

  it('after the machine was started again the one on the wall counts; begun in the future means over', async () => {
    await change();
    Object.assign(at, { up: 1000, boot: 'zwei', wall: at.wall + 60000 });
    await trials.start();
    assert.equal(trials.current({ userId: kim.id, ip: VPN }).secondsLeft, 120);
    // from here on it does not jump any more
    wait(119000, 3600000);
    await trials._look();
    assert.equal(dns(), '10.9.9.9');
    wait(1000);
    await trials._look();
    assert.equal(dns(), '10.8.0.1');
    await change();
    Object.assign(at, { up: 1000, boot: 'drei', wall: at.wall - 60000 });
    await trials.start();
    assert.equal(dns(), '10.8.0.1');
  });
});

describe('the server goes down', () => {
  /** Another process with a database of its own, ended the hard way. → what a start finds */
  function killed(during, then = '') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-net-trial-'));
    const env = { ...process.env, GC_DB_PATH: path.join(dir, 'x.db'), GC_DATA_DIR: dir, NODE_ENV: 'test' };
    const run = (code) => spawnSync(process.execPath, ['-e', `(async () => { require('./src/db/migrations').runMigrations(); const t = require('./src/services/netTrial'); const s = require('./src/services/settings'); const db = require('./src/db/connection').getDb(); ${code} })().catch((e) => { console.error(e); process.exit(3); });`], { cwd: ROOT, env, encoding: 'utf8', timeout: 60000 });
    const a = run(`s.set('custom_dns', 'alt'); ${during}`);
    assert.equal(a.signal, 'SIGKILL', a.stderr);
    // as entrypoint.sh does it: before anything of the server runs
    const b = spawnSync(process.execPath, ['src/bin/export-caddy-config.js', path.join(dir, 'caddy.json')], { cwd: ROOT, env, encoding: 'utf8', timeout: 60000 });
    const c = run(`${then} const before = s.get('custom_dns'); await t.start(); console.log('\\n@' + JSON.stringify([before, s.get('custom_dns'), db.prepare('SELECT state, code FROM net_trials').all().map((x) => [x.state, x.code])])); process.exit(0);`);
    fs.rmSync(dir, { recursive: true, force: true });
    assert.match(c.stdout, /@/, `${b.stderr}\n${c.stderr}`);
    return JSON.parse(c.stdout.split('@').pop());
  }
  const DIE = "process.kill(process.pid, 'SIGKILL'); await new Promise(() => {});";

  it('in the middle of the change: back before the web server gets its configuration', () => {
    assert.deepEqual(killed(`await t.run({ place: 'vpn_dns', userId: 1, change: async () => { s.set('custom_dns', 'neu'); ${DIE} } });`), ['alt', 'alt', [['returned', 'broke_off']]]);
    assert.deepEqual(killed(`await t.run({ place: 'vpn_dns', userId: 1, change: async () => { ${DIE} } });`), ['alt', 'alt', [['returned', 'broke_off']]]);
  });

  it('on trial: the three minutes go on; over while it was down: back before anything else', () => {
    const go = "await t.run({ place: 'vpn_dns', userId: 1, change: async () => s.set('custom_dns', 'neu') });";
    assert.deepEqual(killed(`${go} ${DIE}`), ['neu', 'neu', [['trial', null]]]);
    assert.deepEqual(killed(`${go} db.prepare('UPDATE net_trials SET up = up - 200000, started_at = started_at - 200000').run(); ${DIE}`), ['alt', 'alt', [['returned', 'time']]]);
  });

  it('between putting back the values and what follows from it: that is done after the start', () => {
    const r = killed(`t.PLACES.vpn_dns.effects = async () => { ${DIE} }; await t.run({ place: 'vpn_dns', userId: 1, change: async () => s.set('custom_dns', 'neu') }); db.prepare('UPDATE net_trials SET up = up - 200000, started_at = started_at - 200000').run(); await t._look();`);
    assert.deepEqual(r, ['alt', 'alt', [['returned', 'time']]]);
  });
});

describe('something in between', () => {
  it('a second one is refused while one is on trial', async () => {
    await change();
    await assert.rejects(trials.run({ place: 'split_tunnel', userId: kim.id, change: async () => assert.fail('must not run') }), (e) => e.code === 'trial_running' && Date.parse(e.extra.until) > Date.now());
  });

  it('a change that fails goes back at once; one that did nothing is none', async () => {
    await assert.rejects(change('10.9.9.9', { change: async () => { settings.set('custom_dns', '10.9.9.9'); throw new Error('mittendrin'); } }), /mittendrin/);
    assert.deepEqual([dns(), state()], ['10.8.0.1', ['returned', 'broke_off']]);
    w.db.prepare('DELETE FROM net_trials').run();
    types();
    await assert.rejects(change('', { change: async () => { throw new Error('gleich'); } }), /gleich/);
    assert.equal(await change('10.8.0.1'), null);
    assert.deepEqual([state(), types()], [null, []]);
  });

  it('somebody changed the same setting by hand: that counts, and the person hears of it', async () => {
    await change();
    settings.set('custom_dns', '9.9.9.9');
    wait(180000);
    await trials._look();
    assert.deepEqual([dns(), state()[0], types()], ['9.9.9.9', 'changed', ['started', 'changed']]);
    await change();
    settings.set('custom_dns', '9.9.9.8');
    const t = trials.current({ userId: kim.id, ip: VPN });
    assert.equal((await kim.post(`${API}/${t.id}/keep`, {}, VPN)).body.code, 'changed');
    assert.equal(dns(), '9.9.9.8');
  });

  it('what follows from putting it back fails: told once, tried until it works, in the problem list meanwhile', async () => {
    const problems = async () => (await require('../src/services/dashboardProblems').list()).problems.filter((p) => p.kind === 'net_trial_stuck').length;
    await change();
    let down = true;
    trials.PLACES.vpn_dns.effects = async () => { if (down) throw new Error('dnsmasq'); };
    wait(180000);
    await trials._look();
    await trials._look();
    assert.deepEqual([dns(), state()[0], types(), await problems()], ['10.8.0.1', 'returning', ['started', 'stuck'], 1]);
    down = false;
    await trials._look();
    assert.deepEqual([state()[0], types(), await problems()], ['returned', ['returned'], 0]);
  });

  it('the database refuses for a moment: tried again, nothing half', async () => {
    await change();
    wait(180000);
    w.db.exec("CREATE TRIGGER zz_full BEFORE UPDATE ON settings BEGIN SELECT RAISE(ABORT, 'full'); END");
    try { await trials._look(); assert.deepEqual([dns(), state()[0], types()], ['10.9.9.9', 'trial', ['started', 'stuck']]); } finally { w.db.exec('DROP TRIGGER zz_full'); }
    await trials._look();
    assert.deepEqual([dns(), state()[0]], ['10.8.0.1', 'returned']);
  });

  it('what fails is tried every 30 seconds, not all the time', async (t) => {
    await change();
    let n = 0;
    trials.PLACES.vpn_dns.effects = async () => { n += 1; throw new Error('dnsmasq'); };
    wait(180000);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await trials._look();
    for (let i = 0; i < 29; i++) { t.mock.timers.tick(1000); await new Promise((r) => { setImmediate(r); }); }
    assert.equal(n, 1);
    t.mock.timers.tick(1000);
    await new Promise((r) => { setImmediate(r); });
    assert.equal(n, 2);
  });

  it('a backup holds the state before it; one that is put in ends it', async () => {
    const backup = require('../src/services/backup');
    await change();
    const file = JSON.parse(JSON.stringify(await backup.createBackup()));
    assert.equal(file.data.settings.find((s) => s.key === 'custom_dns').value, '10.8.0.1');
    assert.equal(JSON.stringify(file).includes('net_trials'), false);
    file.data.settings.find((s) => s.key === 'custom_dns').value = '1.2.3.4';
    const users = [kim.id, alex.id];
    await backup.restoreBackup(file);
    wait(180000);
    await trials._look();
    assert.deepEqual([dns(), state()], ['1.2.3.4', ['replaced', 'restored']]);
    // the people of the next tests are signed in with other numbers now
    [kim.id, alex.id] = ['kim', 'alex'].map((x) => w.db.prepare('SELECT id FROM users WHERE username = ?').get(x).id);
    assert.equal(users.length, 2);
  });
});

describe('„Passt so“', () => {
  let ida, bob;
  before(async () => { ida = await w.person('ida'); bob = await w.person('bob'); });
  const begin = async () => (await trials.run({ place: 'vpn_dns', userId: ida.id, change: async () => settings.set('custom_dns', '10.9.9.9') })).id;

  it('the person from the VPN: stays', async () => {
    const id = await begin();
    const seen = (await ida.get(API, VPN).expect(200)).body.trial;
    assert.deepEqual([seen.id, seen.needsVpn, seen.can, seen.whyNot], [id, true, { keep: true, return: true }, undefined]);
    assert.equal(JSON.stringify(seen).includes('10.9.9.9'), false, 'no values');
    assert.equal((await ida.post(`${API}/${id}/keep`, {}, VPN).expect(200)).body.trial.state, 'kept');
    wait(3600000);
    await trials._look();
    assert.equal(dns(), '10.9.9.9');
  });

  it('not from outside the VPN, not somebody else, not too late, not twice', async () => {
    const id = await begin();
    const out = await ida.post(`${API}/${id}/keep`, {}, OUT);
    assert.deepEqual([out.status, out.body.code], [403, 'not_in_vpn']);
    assert.equal((await ida.get(API, OUT)).body.trial.whyNot, 'not_in_vpn');
    assert.equal((await bob.post(`${API}/${id}/keep`, {}, VPN)).body.code, 'not_yours');
    assert.equal((await ida.post(`${API}/999/keep`, {}, VPN)).status, 404);
    wait(180000);
    assert.equal((await ida.post(`${API}/${id}/keep`, {}, VPN)).body.code, 'over');
    await trials._look();
    assert.equal(dns(), '10.8.0.1');
    assert.equal((await ida.post(`${API}/${id}/keep`, {}, VPN)).body.code, 'over');
  });

  it('back at once: every administrator, from anywhere', async () => {
    const id = await begin();
    const r = await bob.post(`${API}/${id}/return`, {}, OUT).expect(200);
    assert.deepEqual([r.body.trial.state, dns()], ['returned', '10.8.0.1']);
    assert.equal((await bob.post(`${API}/${id}/return`, {}, OUT)).body.code, 'over');
  });

  it('never Claude, an API token or the computer Claude works on', async () => {
    const pc = w.peer('werkstatt', '10.8.0.40');
    const access = await w.access(ida, pc);
    const id = await begin();
    for (const what of ['keep', 'return']) assert.equal((await ida.post(`${API}/${id}/${what}`, {}, '10.8.0.40')).body.code, 'same_computer', what);
    assert.deepEqual((await ida.get(API, '10.8.0.40')).body.trial.can, { keep: false, return: false });
    const dispatch = require('../src/services/mcp/dispatch');
    for (const e of ['GET /net-trial', 'POST /net-trial/:id/keep', 'POST /net-trial/:id/return']) {
      assert.equal(require('../src/services/mcp/catalog/exceptions').exceptionOf(e).locked, true, e);
      assert.equal((await dispatch.call(e, { params: { id } }, { accessId: access.id, userId: ida.id, ip: VPN })).status, 403, e);
    }
    const token = require('../src/services/tokens').create({ name: 't', scopes: ['full-access'] }).rawToken;
    const r = await require('supertest')(w.app).post(`${API}/${id}/keep`).set('Authorization', `Bearer ${token}`).set('X-Forwarded-For', VPN);
    assert.equal(r.status, 403);
    assert.equal(state()[0], 'trial');
  });

  it('every notice and every refusal has its words in both languages', () => {
    for (const l of ['de', 'en']) {
      const t = require(`../src/i18n/${l}.json`);
      for (const x of ['started', 'returned', 'changed', 'stuck']) assert.ok(t[`push.type.net_trial_${x}`] && t[`push.body.net_trial_${x}`], x);
      for (const x of ['not_found', 'over', 'changed', 'not_yours', 'same_computer', 'not_in_vpn', 'trial_running']) assert.ok(t[`net_trial.err.${x}`], x);
    }
  });
});
