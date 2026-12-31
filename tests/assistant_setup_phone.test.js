'use strict';

// „Handy für eine vorhandene Person einrichten“ (docs/feature-ki-assistent-einrichten.md "Paket 6a"): the card, the plan, the
// code only for who approved, and what makes the phone the right one. The app redeems over its own API, an iPhone only shakes hands.

process.env.GC_DEFAULT_LANGUAGE = 'de';
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { world } = require('./helpers/plans');

const PASSWORD = 'TestPass123!';
const config = require('../config/default');
const baseUrl = config.app.baseUrl;
let w;
let mia;
let ben;
let sent; // what every answer but the one with the code contained

before(async () => {
  w = await world();
  w.runner.times.lookMs = 15;
  // the configuration of an iPhone names the key of the server
  const keys = require('../src/utils/crypto');
  const { privateKey, publicKey } = await keys.generateKeyPair();
  keys.derivePublicKey = async () => publicKey; // there is no `wg` where the tests run
  require('node:fs').mkdirSync(require('node:path').dirname(config.wireguard.configPath), { recursive: true });
  require('node:fs').writeFileSync(config.wireguard.configPath, `[Interface]\nPrivateKey = ${privateKey}\n`);
  await w.me.put(`${w.P}/settings`, { perDay: 50 }).expect(200);
  mia = w.H.makeUser('mia.muster', { role: 'user' });
  ben = w.H.makeUser('ben', { role: 'user' });
  w.db.prepare("UPDATE users SET display_name = 'Mia Muster' WHERE id = ?").run(mia);
  w.db.prepare("UPDATE users SET display_name = 'Ben Beispiel' WHERE id = ?").run(ben);
});
after(() => { config.app.baseUrl = baseUrl; w.close(); });
beforeEach(async () => {
  config.app.baseUrl = 'https://gate.example.com';
  w.runner.haltWaiting();
  w.fresh();
  for (const t of ['client_enrollment_codes', 'api_tokens', 'home_internet', 'vpn_dns', 'vpn_dns_pauses']) w.db.prepare(`DELETE FROM ${t}`).run();
  w.db.prepare("DELETE FROM peers WHERE peer_type <> 'gateway' AND id <> ?").run(w.device);
  w.db.prepare("DELETE FROM groups WHERE kind = 'family'").run();
  w.dns.updateProfile(w.gateway, w.kids, { users: [], schedules: [], lists: [], safeSearch: false, allow: [], deny: ['alt.example.net'] });
  w.dns.updateProfile(w.gateway, 'default', { schedules: [], safeSearch: false, deny: [], allow: [] });
  w.db.prepare('UPDATE users SET enabled = 1').run();
  w.db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(w.adminId);
  require('../src/services/assistant/setup')._resetForTest();
  require('../src/services/assistant/plans/settings').setStopped(null);
  require('../src/services/license')._overrideForTest({ vpn_peers: -1, http_routes: -1, l4_routes: -1, gateway_http_targets: -1, gateway_peers: -1 });
  await w.areas({ phones: 'ask', hosts: 'off' });
  sent = [];
});

const url = (run) => `${w.A}/runs/${run.id}/setup`;
const open = (q = 'Richte bitte das Handy von Mia Muster ein.', args = { person: '[Person-1]' }) => w.ask(q, [{ name: 'ask_setup', args: { template: 'phone', ...args } }]);
const card = async (run) => (await w.me.get(url(run)).expect(200)).body.setup;
const again = () => require('../src/services/assistant/setup')._resetForTest();
const submit = (run, x = {}) => { again(); return w.me.post(`${url(run)}/plan`, { values: { person: String(mia), name: 'Mias Handy', kind: 'android', ...x } }); };
const make = async (x) => { const run = await open(); const r = await submit(run, x); assert.equal(r.status, 201, JSON.stringify(r.body)); return w.plan(r.body.planId); };
const until = async (id, fn) => { for (let i = 0; i < 800; i++) { const p = await w.plan(id); sent.push(p); if (fn(p)) return p; await w.sleep(5); } throw new Error(`not reached: ${JSON.stringify(await w.plan(id))}`); };
const waiting = async (x) => {
  const p = await make(x);
  await w.me.post(`${w.P}/${p.id}/confirm`, { digest: p.digest, for: 'approve' }).expect(200);
  await w.approve(p, 1, w.me, { confirmation: { password: PASSWORD } }).expect(202);
  return until(p.id, (q) => q.state === 'waiting_human');
};
const rest = (id) => until(id, (p) => !['running', 'waiting_human', 'open'].includes(p.state));
const human = (p, who = w.me, extra = {}) => who.post(`${w.P}/${p.id}/human`, { digest: p.digest, ...extra });
const code = async (p) => { const r = await human(p); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.command; };
const redeem = (c, x = {}) => supertest(w.app).post('/api/v1/client/enroll').send({ code: c.code, hostname: 'Pixel 9', platform: 'android', clientVersion: '3.0.0', ...x });
const own = `peer_type = 'regular' AND id <> `;
const devices = () => w.db.prepare(`SELECT * FROM peers WHERE ${own} ?`).all(w.device);
const handshake = (offset = 1) => w.db.prepare(`UPDATE peers SET latest_handshake = ? WHERE ${own} ?`).run(Math.floor(Date.now() / 1000) + offset, w.device);
const tokens = () => w.db.prepare('SELECT * FROM api_tokens').all();
const usable = () => w.db.prepare('SELECT COUNT(*) AS n FROM client_enrollment_codes WHERE revoked_at IS NULL AND consumed_at IS NULL').get().n;
const ahead = async (ms, fn) => { const real = Date.now; Date.now = () => real() + ms; try { return await fn(); } finally { Date.now = real; } };
const child = (id) => {
  const g = Number(w.db.prepare("INSERT INTO groups (name, kind) VALUES ('Familie Muster', 'family')").run().lastInsertRowid);
  w.db.prepare("INSERT INTO group_members (group_id, user_id, role) VALUES (?, ?, 'child')").run(g, id);
};
const undo = async (p) => { await w.me.post(`${w.P}/${p.id}/undo`, { digest: p.digest }).expect(202); return rest(p.id); };
const done = async (x) => { const p = await waiting(x); const c = await code(p); if (c.kind === 'app') await redeem(c).expect(200); handshake(); return rest(p.id); };

describe('the card', () => {
  it('opens with the person the administrator named; the model hears no name and nothing of what is filled in', async () => {
    const run = await open();
    const c = await card(run);
    assert.deepEqual([c.template, c.values.person, c.remote, c.access, c.blocked], ['phone', String(mia), null, [], null]);
    assert.deepEqual(c.people.map((p) => p.name), ['Ben Beispiel', 'Kim Muster', 'Mia Muster']);
    await submit(run, { name: 'Geheimes Klapphandy' }).expect(201);
    await w.ask('Und jetzt?', null, { extra: { conversationId: run.conversationId } });
    const wire = w.stub.wire();
    for (const x of ['Mia', 'Muster', 'Ben Beispiel', 'Klapphandy', 'mia.muster']) assert.ok(!wire.includes(x), x);
    assert.match(wire, /Karte zum Einrichten eines Handys/);
  });

  it('a name nobody typed, somebody unknown or switched off: the field stays empty', async () => {
    assert.equal((await card(await open('Richte ein Handy ein.', { person: '[Person-7]' }))).values.person, '');
    assert.equal((await card(await open('Richte ein Handy ein.', {}))).values.person, '');
    w.db.prepare('UPDATE users SET enabled = 0 WHERE id = ?').run(mia);
    const c = await card(await open());
    assert.deepEqual([c.values.person, c.people.some((p) => p.id === String(mia))], ['', false]);
  });

  it('what is wrong is said at its field; nobody is ever made', async () => {
    const run = await open();
    const users = w.db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
    for (const [person, reason] of [['', 'person_empty'], ['99999', 'person'], ['Mia Neu', 'person'], ['-1', 'person'], ['1 OR 1=1', 'person']]) {
      const e = (await submit(run, { person }).expect(422)).body;
      assert.deepEqual([e.code, e.field, e.reason], ['field', 'person', reason], person);
    }
    const hh = Number(w.db.prepare("INSERT INTO users (username, password_hash, role, enabled, system_account) VALUES ('haushalt-x', 'x', 'user', 1, 'household')").run().lastInsertRowid);
    try { assert.equal((await submit(run, { person: String(hh) })).status, 422, 'no household account'); } finally { w.db.prepare('DELETE FROM users WHERE id = ?').run(hh); }
    for (const x of [{ kind: 'pc' }, { kind: 'toString' }, { rights: 'full-access' }, { rights: 'constructor' }, { scopes: 'x' }]) assert.equal((await submit(run, x)).status, 400, JSON.stringify(x));
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM users').get().n, users);
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM assistant_plans').get().n, 0);
  });

  it('licence and https are looked at before', async () => {
    const run = await open();
    require('../src/services/license')._overrideForTest({ vpn_peers: 2 });
    const e = (await submit(run).expect(422)).body;
    assert.deepEqual([e.code, e.reason], ['not_ready', 'phone_limit']);
    for (const k of ['error', 'helps', 'holds']) assert.ok(e[k] && !e[k].startsWith('assistant.'), k);
    require('../src/services/license')._overrideForTest({ vpn_peers: -1 });
    config.app.baseUrl = 'http://192.0.2.9:3000';
    assert.equal((await submit(run).expect(422)).body.reason, 'phone_https');
    await submit(run, { kind: 'iphone' }).expect(201);
  });

  it('off after the update: no template, no plan', async () => {
    require('../src/services/assistant/plans/settings').allOff();
    const settings = (await w.me.get(`${w.P}/settings`).expect(200)).body;
    assert.equal(settings.settings.areas.phones, 'off');
    assert.deepEqual(settings.areas.find((a) => a.id === 'phones').actions, ['phone_add']);
    await w.areas({ hosts: 'ask' });
    await w.ask('Handy einrichten', null);
    const tool = w.stub.calls[0].body.tools.find((t) => t.name === 'ask_setup');
    assert.ok(!tool.input_schema.properties.template.enum.includes('phone') && !tool.input_schema.properties.person);
    await w.areas({ hosts: 'off', phones: 'ask' });
    const run = await open();
    await w.areas({ phones: 'off' });
    await submit(run).expect(409);
  });

  it('never from the model as a step, never alone, never suggested', async () => {
    const policy = require('../src/services/assistant/plans/policy');
    const action = require('../src/services/assistant/plans/actions').get('phone_add');
    assert.equal(policy.barred({ action, tainted: false }), 'never_alone');
    assert.equal(policy.suggest(action), 'action');
    await w.refused('Handy für Mia Muster', [{ action: 'phone_add', person: '[Person-1]' }]);
  });
});

describe('the plan', () => {
  it('names the person, the phone and what it may do, and always asks „Bist du es?“', async () => {
    const p = await make();
    const s = p.steps[0];
    assert.deepEqual([p.steps.length, s.action, s.area, s.risk, s.reversible, s.du, p.confirm.approve], [1, 'phone_add', 'phones', 'medium', 'yes', true, true]);
    assert.equal(s.title.text, 'Mias Handy für Mia Muster einrichten');
    assert.match(s.after.text, /Android mit der App GateControl.*Es darf: VPN, freigegebene Dienste, Remote Desktop/);
    assert.match(s.note.text, /Am Konto, an Rechten und an Gruppen von Mia Muster ändert sich nichts/);
    assert.deepEqual(s.warnings.map((x) => x.code), ['phone_hand']);
    await w.approve(p, 1).expect(403);
    const i = (await make({ kind: 'iphone', rights: 'app', name: '' })).steps[0];
    assert.match(i.title.text, /^Handy von Mia Muster für/);
    assert.match(i.after.text, /nur das VPN\. Die App von GateControl gibt es für iPhones nicht/);
    assert.deepEqual(i.warnings.map((x) => x.code), ['phone_hand', 'phone_key']);
    assert.deepEqual(devices(), [], 'nothing exists before the code is asked for');
  });

  it('the person changed since: nothing begins', async () => {
    const p = await make();
    w.db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(mia);
    try {
      await w.me.post(`${w.P}/${p.id}/confirm`, { digest: p.digest, for: 'approve' }).expect(200);
      await w.approve(p, 1, w.me, { confirmation: { password: PASSWORD } }).expect(202);
      assert.equal((await rest(p.id)).result.code, 'changed');
    } finally { w.db.prepare("UPDATE users SET role = 'user' WHERE id = ?").run(mia); }
  });
});

describe('the app', () => {
  it('from the code to the phone: it belongs to the person, never to who approved', async () => {
    const before = w.db.prepare('SELECT * FROM users ORDER BY id').all();
    const p = await waiting();
    assert.deepEqual([p.steps[0].human.ask, p.steps[0].human.phase, usable()], ['android', 'idle', 0]);
    const c = await code(p);
    assert.deepEqual(Object.keys(c).sort(), ['code', 'expiresAt', 'kind', 'link', 'owner', 'qr']);
    assert.equal(c.link, `gatecontrol://enroll?url=${encodeURIComponent('https://gate.example.com')}&code=${c.code}`);
    assert.match(c.qr, /^data:image\/png;base64,/);
    await redeem(c).expect(200);
    await until(p.id, (q) => q.steps[0].human && q.steps[0].human.phase === 'redeemed');
    handshake();
    const q = await rest(p.id);
    assert.deepEqual([q.state, q.result.code, q.steps[0].confirmed], ['done', 'done', true], JSON.stringify(q.steps[0]));
    assert.match(q.steps[0].result.text, /Mias Handy gehört Mia Muster.*Pixel/);
    const [t] = tokens();
    assert.deepEqual([t.user_id, t.name, devices()[0].user_id, JSON.parse(t.scopes)], [mia, 'Mias Handy', mia, ['client', 'client:services', 'client:traffic', 'client:dns', 'client:rdp']]);
    assert.deepEqual(w.db.prepare('SELECT * FROM users ORDER BY id').all(), before, 'nothing about any account');
    await redeem(c).expect(400);
  });

  it('says whether it is the phone of who asks: only then this page may offer to open it here first', async () => {
    for (const kind of ['android', 'iphone']) {
      assert.deepEqual((await code(await waiting({ kind }))).owner, { self: false, name: 'Mia Muster' });
      assert.deepEqual((await code(await waiting({ kind, person: String(w.adminId) }))).owner, { self: true, name: 'Kim Muster' });
    }
  });

  it('only the VPN when that was chosen', async () => {
    await done({ rights: 'vpn' });
    assert.deepEqual(JSON.parse(tokens()[0].scopes), ['client']);
  });

  it('the code stands in one answer and nowhere else', async () => {
    const p = await waiting();
    const c = await code(p);
    await redeem(c).expect(200);
    handshake();
    await rest(p.id);
    sent.push((await w.me.get(`${w.P}?state=done`)).body);
    await w.ask('Wie steht es?', null);
    const bare = c.code.replace(/-/g, '');
    const all = [JSON.stringify(sent), w.stub.wire()];
    for (const { name } of w.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '%_fts%' AND name <> 'sessions'").all()) all.push(JSON.stringify(w.db.prepare(`SELECT * FROM "${name}"`).all()));
    for (const s of all) assert.ok(!s.includes(c.code) && !s.includes(bare) && !s.includes(c.qr) && !s.includes('gatecontrol://enroll'), s.slice(0, 80));
    const made = w.db.prepare("SELECT * FROM activity_log WHERE event_type = 'client_enrollment_created' ORDER BY id DESC").get();
    const d = JSON.parse(made.details);
    assert.deepEqual([made.source, d.userId, d.issuedBy], ['assistant', mia, w.adminId]);
    assert.equal(JSON.parse(w.log('assistant_plan_code').details).userId, w.adminId);
  });

  it('only who approved gets the code, the person does not either', async () => {
    const p = await waiting();
    const alex = await w.makeLogin(`alex${Date.now() % 1000}`);
    const seen = await w.plan(p.id, alex);
    assert.deepEqual([seen.can.human, seen.steps[0].human.yours, seen.can.finish], [false, false, true]);
    assert.equal((await human(p, alex)).body.code, 'not_yours');
    const other = await w.login('admin', PASSWORD);
    assert.equal((await human(p, other)).body.code, 'confirm_required');
    assert.equal(usable(), 0);
  });

  it('one valid code at most, none after the end', async () => {
    const p = await waiting();
    const a = await code(p);
    assert.equal((await human(p)).body.code, 'too_soon');
    const b = await ahead(6000, () => code(p));
    assert.equal(usable(), 1);
    await redeem(a).expect(400);
    await w.me.post(`${w.P}/${p.id}/finish`).expect(200);
    await rest(p.id);
    await redeem(b).expect(400);
    assert.deepEqual([usable(), devices().length, tokens().length], [0, 0, 0]);
  });

  it('every other end closes it as well: emergency stop, area off, the person switched off', async () => {
    for (const end of [() => w.me.post(`${w.P}/stop-all`), () => w.areas({ phones: 'off' })]) {
      const p = await waiting();
      const c = await code(p);
      await redeem(c).expect(200);
      await end();
      const q = await rest(p.id);
      assert.equal(q.steps[0].state, 'rolled_back');
      assert.deepEqual([tokens().length, devices().filter((x) => x.enabled).length], [0, 0]);
      require('../src/services/assistant/plans/settings').setStopped(null);
      await w.areas({ phones: 'ask' });
      w.db.prepare(`DELETE FROM peers WHERE ${own} ?`).run(w.device);
    }
    const p = await waiting();
    const c = await code(p);
    w.db.prepare('UPDATE users SET enabled = 0 WHERE id = ?').run(mia);
    await redeem(c).expect(403);
    const r = await ahead(6000, () => human(p));
    assert.deepEqual([r.status, r.body.reason], [409, 'phone_person']);
    assert.equal(usable(), 0);
  });

  it('something else than an Android phone used the code: locked at once', async () => {
    for (const platform of ['windows', 'linux', 'android-tv', '']) {
      const p = await waiting();
      await redeem(await code(p), { platform }).expect(200);
      const q = await rest(p.id);
      assert.deepEqual([q.state, q.steps[0].state, tokens().length, devices().filter((x) => x.enabled).length], ['failed', 'rolled_back', 0, 0], platform);
      assert.match(q.steps[0].result.text, /kein Android-Handy/);
      w.db.prepare(`DELETE FROM peers WHERE ${own} ?`).run(w.device);
    }
  });

  it('the device was given to somebody else on the way: locked, not done', async () => {
    const p = await waiting();
    await redeem(await code(p)).expect(200);
    w.db.prepare('UPDATE api_tokens SET user_id = ?').run(ben);
    handshake();
    const q = await rest(p.id);
    assert.equal(q.steps[0].state, 'rolled_back');
    assert.match(q.steps[0].result.text, /gehört nicht Mia Muster/);
    assert.equal(tokens().length, 0);
  });

  it('used but quiet: says what helps, and goes on by itself', async () => {
    const p = await waiting();
    await redeem(await code(p)).expect(200);
    await until(p.id, (q) => q.steps[0].human.phase === 'redeemed');
    const h = await ahead(125000, async () => (await until(p.id, (q) => q.steps[0].human.hint)).steps[0].human.hint);
    assert.equal(h.code, 'phone_quiet');
    assert.ok(h.title && h.text);
    handshake();
    assert.equal((await rest(p.id)).state, 'done');
  });

  it('taking back locks this phone alone', async () => {
    const other = w.peer('Mias-Tablet', mia);
    const q = await done();
    const b = await undo(q);
    assert.deepEqual([b.steps[0].state, tokens().length], ['undone', 0]);
    assert.deepEqual(devices().map((x) => [x.id === other, x.enabled]).sort(), [[false, 0], [true, 1]]);
    assert.equal(w.db.prepare('SELECT enabled FROM users WHERE id = ?').get(mia).enabled, 1);
  });

  it('H2: renamed since, it can be taken back all the same; with another owner not, and then it says how by hand', async () => {
    for (const kind of ['android', 'iphone']) {
      const q = await done({ kind });
      w.db.prepare(`UPDATE peers SET name = 'Umbenannt', allowed_ips = '10.8.0.222/32' WHERE ${own} ?`).run(w.device);
      const b = await undo(q);
      assert.deepEqual([b.steps[0].state, tokens().length, devices().map((x) => [x.enabled, x.new_keys])], ['undone', 0, [[0, 1]]], kind);
      w.db.prepare(`DELETE FROM peers WHERE ${own} ?`).run(w.device);
    }
    const q = await done();
    w.db.prepare(`UPDATE peers SET name = 'Anders', user_id = ${ben} WHERE ${own} ?`).run(w.device);
    const r = await w.me.post(`${w.P}/${q.id}/undo`, { digest: q.digest });
    assert.deepEqual([r.status, r.body.code, tokens().length], [409, 'undo_changed', 1]);
    assert.match(r.body.error, /Peers \/ Clients.*Anders/);
    assert.match(r.body.error, /„Benutzer“.*Mias Handy/, 'the access of the app is another thing than the VPN device');
  });

  it('K3: the VPN device is off by hand already: taking back still ends the access of the app', async () => {
    const q = await done();
    await require('../src/services/peers').toggle(devices()[0].id);
    assert.deepEqual([tokens().length, devices()[0].enabled], [1, 0]);
    const b = await undo(q);
    assert.deepEqual([b.steps[0].state, tokens().length, devices()[0].enabled], ['undone', 0, 0]);
    w.db.prepare(`DELETE FROM peers WHERE ${own} ?`).run(w.device);
    const i = await done({ kind: 'iphone' });
    await require('../src/services/peers').toggle(devices()[0].id);
    const r = await w.me.post(`${w.P}/${i.id}/undo`, { digest: i.digest });
    assert.equal(r.status, 409);
    assert.match(r.body.error, /schon ausgeschaltet/);
    assert.doesNotMatch(r.body.error, /Besitzer/);
  });

  it('no plugin can read or end the code', async () => {
    const p = await waiting();
    await code(p);
    const ticket = w.store.steps(p.id)[0].applied.ticket;
    const e = require('../src/services/remote/enrollment');
    for (const id of ['gatecontrol-remote', 'assistant']) for (const fn of ['status', 'revoke']) assert.throws(() => e[fn]({ id }, ticket), (x) => x.code === 'not_found');
    const { validateManifest } = require('../src/services/plugins/manifest');
    if (validateManifest) assert.throws(() => { const r = validateManifest({ id: '#assistant', name: 'x', version: '1.0.0' }); if (r && (r.ok === false || (r.errors || []).length)) throw new Error('refused'); });
  });
});

describe('an iPhone', () => {
  it('gets the configuration for WireGuard: only the VPN, done with the first handshake', async () => {
    const p = await waiting({ kind: 'iphone', name: 'Mias größtes iPhone' });
    assert.deepEqual([p.steps[0].human.ask, devices().length], ['iphone', 0]);
    const c = await code(p);
    assert.deepEqual(Object.keys(c).sort(), ['expiresAt', 'file', 'kind', 'owner', 'qr']);
    assert.match(c.file.text, /^\[Interface\]\nPrivateKey = /);
    assert.match(c.file.name, /^[A-Za-z0-9_-]{1,15}\.conf$/);
    const [d] = devices();
    assert.deepEqual([d.name, d.user_id, tokens().length], ['Mias groesstes iPhone', mia, 0]);
    const key = /PrivateKey = (\S+)/.exec(c.file.text)[1];
    handshake();
    const q = await rest(p.id);
    assert.deepEqual([q.state, q.steps[0].confirmed], ['done', true]);
    const all = JSON.stringify(sent) + JSON.stringify(w.db.prepare('SELECT * FROM assistant_plan_steps').all()) + JSON.stringify(w.db.prepare('SELECT * FROM activity_log').all()) + JSON.stringify(w.db.prepare('SELECT * FROM peers').all());
    assert.ok(!all.includes(key) && !all.includes(c.qr));
    const b = await undo(q);
    assert.deepEqual([b.steps[0].state, devices().map((x) => [x.enabled, x.new_keys])], ['undone', [[0, 1]]]);
  });

  it('a new code, the end and ten minutes without it: the device goes, the picture is worth nothing', async () => {
    const p = await waiting({ kind: 'iphone' });
    await code(p);
    const first = devices()[0].id;
    await ahead(6000, () => code(p));
    assert.deepEqual([devices().length, devices()[0].id === first && devices()[0].public_key], [1, false]);
    await ahead(11 * 60000, () => until(p.id, (q) => q.steps[0].human.phase === 'expired'));
    assert.equal(devices().length, 0);
    await ahead(12 * 60000, () => code(p));
    assert.equal(devices().length, 1);
    await w.me.post(`${w.P}/${p.id}/finish`).expect(200);
    await rest(p.id);
    assert.equal(devices().length, 0);
  });

  it('the last place of the licence is enough', async () => {
    const n = w.db.prepare('SELECT COUNT(*) AS n FROM peers').get().n;
    require('../src/services/license')._overrideForTest({ vpn_peers: n + 1 });
    const p = await waiting({ kind: 'iphone' });
    await code(p);
    await ahead(6000, () => code(p));
    assert.equal(devices().length, 1);
  });

  it('H3: until the first handshake it runs out by itself, also from a backup or after a crash', async () => {
    const p = await waiting({ kind: 'iphone' });
    await code(p);
    const at = Date.parse(devices()[0].expires_at) - Date.now();
    assert.ok(at > 9 * 60000 && at <= 10 * 60000, String(at));
    w.runner.haltWaiting();
    w.db.prepare(`UPDATE peers SET expires_at = ? WHERE ${own} ?`).run(new Date(Date.now() - 1000).toISOString(), w.device);
    await require('../src/services/peers').checkExpiredPeers();
    assert.equal(devices()[0].enabled, 0);
    await w.me.post(`${w.P}/${p.id}/finish`).expect(200);
    await rest(p.id);
    assert.equal(devices().length, 0);
    await done({ kind: 'iphone' });
    assert.deepEqual([devices()[0].expires_at, devices()[0].enabled], [null, 1], 'in use it stays');
  });

  it('K2: a handshake in the last seconds, switched off before the plan looked: a new code works, nothing is left over', async () => {
    const p = await waiting({ kind: 'iphone' });
    await code(p);
    w.runner.haltWaiting();
    await w.sleep(40);
    handshake();
    w.db.prepare(`UPDATE peers SET enabled = 0 WHERE ${own} ?`).run(w.device); // the check of every minute
    const c = await ahead(6000, () => human(p));
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.deepEqual(devices().map((x) => x.enabled), [1], 'the old one is gone');
  });

  it('H4: the old device cannot be removed: no unhandled error, and it runs out', async () => {
    const peers = require('../src/services/peers');
    const was = peers.remove;
    const loose = [];
    const note = (e) => loose.push(e);
    process.on('unhandledRejection', note);
    const p = await waiting({ kind: 'iphone' });
    await code(p);
    peers.remove = async () => { throw new Error('no'); };
    try { await ahead(6000, () => code(p)); await w.sleep(30); } finally { peers.remove = was; process.off('unhandledRejection', note); }
    assert.equal(loose.length, 0);
    assert.ok(devices().every((x) => x.expires_at));
    assert.equal(devices().filter((x) => x.enabled).length, 1, 'only the new one');
  });

  it('a device with the same number after a restored backup is somebody else’s: left alone', async () => {
    const p = await waiting({ kind: 'iphone' });
    await code(p);
    w.runner.haltWaiting();
    w.db.prepare(`UPDATE peers SET public_key = 'other', name = 'Bens-Laptop', user_id = ${ben} WHERE ${own} ?`).run(w.device);
    await w.me.post(`${w.P}/${p.id}/finish`).expect(200);
    await rest(p.id);
    assert.deepEqual(devices().map((x) => [x.name, x.enabled]), [['Bens-Laptop', 1]]);
  });
});

describe('a child', () => {
  const vpn = () => require('../src/services/vpnDns');
  /** The DNS protection of the VPN runs, with one profile for Mia: x changes it. fn(set): set(x) changes it again. */
  const vpnOn = async (x, fn) => {
    const v = vpn();
    const was = [v.available, v.status, config.dns.enabled];
    v.available = () => true;
    v.status = () => ({ state: 'filtering' });
    config.dns.enabled = true;
    const set = ({ profile = {}, ...all } = {}) => {
      const s = v.normalize({ enabled: true, ...all, profiles: [{ id: 'default' }, { id: 'kinder', name: 'Kinder unterwegs', users: [mia], deny: ['alt.example.net'], ...profile }] });
      w.db.prepare('DELETE FROM vpn_dns').run();
      v.save ? v.save(s) : w.db.prepare('INSERT INTO vpn_dns (id, settings, updated_at) VALUES (1, ?, ?)').run(JSON.stringify(s), Date.now());
    };
    set(x);
    try { return await fn(set); } finally { [v.available, v.status, config.dns.enabled] = was; }
  };
  const NIGHT = { days: [1, 2, 3, 4, 5, 6, 7], from: '20:00', to: '07:00', block: 'all', categories: [], allowAlways: [] };
  const atHome = (x) => w.dns.updateProfile(w.gateway, w.kids, { users: [mia], ...x });
  const tries = async () => { const r = await submit(await open()); return r.status === 201 ? 'plan' : r.body.reason; };

  it('the plan says so and what holds; „Nur VPN“ is the choice before', async () => {
    child(mia);
    const run = await open();
    assert.equal((await card(run)).people.find((p) => p.id === String(mia)).child, true);
    const p = await make();
    assert.deepEqual(p.steps[0].warnings.map((x) => x.code), ['phone_child', 'phone_child_free', 'phone_hand']);
    assert.match(p.steps[0].after.text, /nur das VPN, keine Dienste-Liste/);
    assert.match((await make({ rights: 'app' })).steps[0].after.text, /Remote Desktop/);
  });

  it('rules at home that do not hold in the VPN: no plan, why, and what to do', async () => {
    child(mia);
    atHome({});
    const run = await open();
    const e = (await submit(run).expect(422)).body;
    assert.deepEqual([e.reason, e.field], ['phone_child_off', 'person']);
    assert.match(e.error, /DNS-Profil Kinder/, 'which rules at home');
    assert.match(e.helps, /DNS-Schutz.*[Vv]erbinde.*Profil/);
    assert.equal((await submit(run, { kind: 'iphone' })).status, 422);
    await submit(run, { person: String(ben) }).expect(201);
  });

  it('H1: a profile of the VPN counts only when it holds everything the one at home does', async () => {
    child(mia);
    atHome({ schedules: [NIGHT], safeSearch: true, lists: ['adult'], allow: ['schule.example.org'] });
    const full = { schedules: [NIGHT], safeSearch: true, lists: ['ads', 'adult'], allow: ['schule.example.org'] };
    await vpnOn({ profile: full }, async (set) => {
      assert.equal(await tries(), 'plan');
      for (const [why, x, all] of [
        ['empty', { schedules: [], safeSearch: false, lists: [], allow: [], deny: [] }], ['no times', { schedules: [] }], ['no safe search', { safeSearch: false }], ['a list less', { lists: ['ads'] }], ['a page less', { deny: [] }],
        ['begins later', { schedules: [{ ...NIGHT, from: '21:00' }] }], ['ends earlier', { schedules: [{ ...NIGHT, to: '06:00' }] }], ['a day less', { schedules: [{ ...NIGHT, days: [1, 2, 3, 4, 5, 6] }] }],
        ['only some pages', { schedules: [{ ...NIGHT, block: 'categories', categories: ['games'] }] }], ['an exception in the time', { schedules: [{ ...NIGHT, allowAlways: ['video.example.net'] }] }],
        ['an exception more', { allow: ['schule.example.org', 'video.example.net'] }], ['an exception for everybody', {}, { allow: ['video.example.net'] }], ['somebody else\'s', { users: [ben] }],
      ]) {
        set({ profile: { ...full, ...x }, ...all });
        assert.equal(await tries(), 'phone_child_rules', why);
        const e = (await submit(await open())).body;
        assert.ok(/DNS-Profil Kinder/.test(e.error) && /^Verbinde .*Profil zu Hause/.test(e.helps), e.error);
      }
      set({ profile: { ...full, schedules: [{ ...NIGHT, from: '19:00', to: '08:00' }], deny: ['alt.example.net', 'neu.example.net'] } });
      assert.equal(await tries(), 'plan', 'more is fine');
    });
  });

  it('H1: linked with this very home it holds; linked with another one of the same name it does not', async () => {
    child(mia);
    atHome({ schedules: [NIGHT] });
    const other = (await w.gateways.createGateway({ name: 'Ferienhaus' })).peer.id;
    try {
      w.dns.setGeneral(other, { enabled: true });
      // the settings of the first house, taken over once: the same number, but without the times
      w.db.prepare('UPDATE gateway_dns SET settings = (SELECT settings FROM gateway_dns WHERE peer_id = ?) WHERE peer_id = ?').run(w.gateway, other);
      const there = w.kids;
      w.dns.updateProfile(other, there, { users: [], schedules: [] });
      await vpnOn({ profile: { home: { gateway: w.gateway, profile: w.kids } } }, async (set) => {
        assert.equal(await tries(), 'plan');
        w.dns.updateProfile(other, there, { users: [mia] });
        set({ profile: { home: { gateway: other, profile: there } } });
        assert.equal(await tries(), 'phone_child_rules');
      });
    } finally { w.db.prepare('DELETE FROM peers WHERE id = ?').run(other); }
  });

  it('H1: interrupted, switched off, not running, or never asked by the phone: it does not hold', async () => {
    child(mia);
    atHome({ schedules: [NIGHT] });
    await vpnOn({ profile: { schedules: [NIGHT] } }, async (set) => {
      const pause = (scope, id, until) => { w.db.prepare('DELETE FROM vpn_dns_pauses').run(); if (scope) w.db.prepare('INSERT INTO vpn_dns_pauses (scope, target_id, until_at, automated, created_at) VALUES (?, ?, ?, 0, ?)').run(scope, id, until, Date.now()); };
      for (const [scope, id, until, want] of [['all', 0, null, 'phone_child_paused'], ['all', 0, Date.now() + 600000, 'phone_child_paused'], ['user', mia, null, 'phone_child_paused'], ['user', ben, null, 'plan'], ['all', 0, Date.now() - 1000, 'plan']]) {
        pause(scope, id, until);
        assert.equal(await tries(), want, `${scope} ${id} ${until}`);
      }
      pause();
      vpn().status = () => ({ state: 'fallback' });
      assert.equal(await tries(), 'phone_child_off');
      vpn().status = () => ({ state: 'filtering' });
      const dns = config.wireguard.dns;
      config.wireguard.dns = ['1.1.1.1'];
      try { assert.equal(await tries(), 'phone_child_off'); } finally { config.wireguard.dns = dns; }
      set({ enabled: false });
      assert.equal(await tries(), 'phone_child_off');
    });
  });

  it('H1: rules that reach the child by a device or by the profile for everybody count as well', async () => {
    child(mia);
    w.dns.updateProfile(w.gateway, 'default', { schedules: [NIGHT] });
    assert.equal(await tries(), 'phone_child_off');
    w.dns.updateProfile(w.gateway, 'default', { schedules: [] });
    assert.equal(await tries(), 'plan');
    const id = Number(w.db.prepare("INSERT INTO netwatch_devices (peer_id, mac, name, owner_user_id, first_seen, last_seen, created_at, updated_at) VALUES (?, '02:00:00:00:00:01', 'Tablet', ?, 1, 1, 1, 1)").run(w.gateway, mia).lastInsertRowid);
    try {
      w.dns.updateProfile(w.gateway, w.kids, { devices: [id], schedules: [NIGHT] });
      assert.equal(await tries(), 'phone_child_off');
    } finally { w.dns.updateProfile(w.gateway, w.kids, { devices: [] }); w.db.prepare('DELETE FROM netwatch_devices WHERE id = ?').run(id); }
  });

  it('H1: the plan promises only what holds, and that it needs the VPN', async () => {
    child(mia);
    const said = async () => (await make()).steps[0].warnings.map((x) => [x.code, x.text]);
    assert.deepEqual((await said()).map((x) => x[0]), ['phone_child', 'phone_child_free', 'phone_hand']);
    atHome({ schedules: [NIGHT] });
    await vpnOn({ profile: { schedules: [NIGHT] } }, async (set) => {
      const l = await said();
      assert.deepEqual(l.map((x) => x[0]), ['phone_child', 'phone_child_dns', 'phone_child_foreign', 'phone_hand']);
      assert.match(l[1][1], /Kinder unterwegs.*nur, solange das VPN eingeschaltet ist/);
      set({ profile: { schedules: [NIGHT] }, blockForeignDns: true });
      assert.deepEqual((await said()).map((x) => x[0]), ['phone_child', 'phone_child_dns', 'phone_hand']);
      atHome({ users: [], schedules: [] });
      set({ profile: { schedules: [], deny: [] } });
      assert.deepEqual((await said()).map((x) => x[0]), ['phone_child', 'phone_child_free', 'phone_hand'], 'an empty profile is nothing');
    });
  });

  it('a pause of the internet counts as well', async () => {
    child(mia);
    w.db.prepare("INSERT INTO home_internet (user_id, kind, until_at, created_at) VALUES (?, 'pause', ?, ?)").run(mia, Date.now() + 3600000, Date.now());
    assert.match((await submit(await open())).body.error, /„Internet pausieren“/);
    assert.equal(await tries(), 'phone_child_off');
    await vpnOn({}, async (set) => {
      assert.equal(await tries(), 'plan');
      set({ homeInternet: false });
      assert.equal(await tries(), 'phone_child_rules');
    });
  });

  it('set after the code was shown: the phone does not stay', async () => {
    child(mia);
    const p = await waiting();
    const c = await code(p);
    w.dns.updateProfile(w.gateway, w.kids, { users: [mia] });
    await redeem(c).expect(200);
    handshake();
    const q = await rest(p.id);
    assert.deepEqual([q.steps[0].state, tokens().length], ['rolled_back', 0]);
    assert.match(q.steps[0].result.text, /Zu Hause gelten/);
  });

  it('set between the approval and the code: no code', async () => {
    child(mia);
    const p = await waiting();
    w.dns.updateProfile(w.gateway, w.kids, { users: [mia] });
    const r = await human(p);
    assert.equal(r.status, 409);
    assert.equal(usable(), 0);
    w.dns.updateProfile(w.gateway, w.kids, { users: [] });
    const c = await code(p);
    w.dns.updateProfile(w.gateway, w.kids, { users: [mia] });
    const r2 = await ahead(6000, () => human(p));
    assert.deepEqual([r2.status, r2.body.reason, usable()], [409, 'phone_child_off', 0]);
    await redeem(c).expect(400);
  });
});
