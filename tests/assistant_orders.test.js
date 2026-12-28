'use strict';

// Orders (docs/feature-ki-assistent-beobachten.md "Aufträge"): the model only fills a template, a person makes it an order, people are
// never watched — and what a question about an observation carries.

process.env.GC_DEFAULT_LANGUAGE = 'de';
process.env.TZ = 'Europe/Berlin';
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const watchWorld = require('./helpers/watch');

let w;
let other;
before(async () => { w = await watchWorld(); other = await w.makeLogin('zweite', 'admin', 'Robin Beispiel'); });
after(() => w.close());
beforeEach(async () => { await w.fresh(); w.db.prepare("UPDATE users SET role = 'admin', enabled = 1").run(); w.db.prepare('DELETE FROM api_tokens').run(); w.H.makeDevice(w.adminId); w.H.makeDevice(other.id); await w.set({ orders: true }); });

const Q = 'Sag mir Bescheid, wenn das Gateway länger als eine Stunde weg ist.';
const away = (x = {}) => ({ template: 'gateway_away', gateway: w.gateway, minutes: 60, ...x });
const draft = async (args = away(), question = Q, opts = {}) => { const run = await w.ask(question, [{ name: 'propose_order', args }], opts); return run.orderId ? (await (opts.who || w.me).get(`${w.W}/orders/${run.orderId}`).expect(200)).body.order : null; };
const confirm = (o, who = w.me, digest = o.digest) => who.post(`${w.W}/orders/${o.id}/confirm`, { digest });
const make = async (args, q) => (await confirm(await draft(args, q)).expect(201)).body.order;
const list = async (who = w.me) => (await who.get(`${w.W}/orders`).expect(200)).body.orders;
const del = (id, who = w.me) => who.agent.delete(`${w.W}/orders/${id}`).set('X-CSRF-Token', who.csrf);
const fired = () => w.notes('assistant_order_fired');

describe('from a sentence to an order', () => {
  it('the tool is there only while orders are taken; the instruction is the one of before without it', async () => {
    await w.set({ orders: false });
    await w.ask('Hallo?', null);
    const off = w.stub.calls[0].body;
    assert.ok(!JSON.stringify(off).includes('propose_order'));
    await w.set({ orders: true });
    await w.ask('Hallo?', null);
    const on = w.stub.calls[1].body;
    assert.ok(on.tools.some((t) => t.name === 'propose_order'));
    const lines = off.system[0].text.split('\n');
    assert.deepEqual(on.system[0].text.split('\n').filter((l) => !lines.includes(l)).length, 2, 'two lines more, nothing else');
    await w.me.post(`${w.P}/stop-all`).expect(200);
    await w.ask('Hallo?', null);
    assert.ok(!w.stub.calls[2].body.tools.some((t) => t.name === 'propose_order'));
  });
  it('a draft is only a draft: the card is written by the server, nothing is looked at', async () => {
    const o = await draft();
    assert.deepEqual([o.state, o.title.text, o.often.text, o.cost, o.can], ['draft', 'Bescheid, wenn „Zuhause“ länger als 1 Stunde weg ist', 'Einmal je Ausfall, höchstens 3-mal am Tag', 'none', { confirm: true, pause: false, resume: false, take: false, delete: true }]);
    assert.deepEqual(o.card.map((c) => c.label), ['Wann?', 'Wie oft?', 'Was dann?', 'Kosten', 'Endet']);
    assert.match(o.digest, /^[0-9a-f]{64}$/);
    assert.deepEqual(await list(), []);
    w.away(w.gateway, 3 * w.HOUR);
    await w.pass(10);
    assert.equal(fired().length, 0);
    assert.match(w.lastResult(), /Noch ist nichts angelegt/);
  });
  it('the button is for what was shown, for the person who asked, and once', async () => {
    const o = await draft();
    for (const d of [undefined, 'x', 'a'.repeat(64)]) assert.equal((await confirm(o, w.me, d === undefined ? null : d).expect(409)).body.code, 'digest');
    await confirm(o, other).expect(404);
    await other.get(`${w.W}/orders/${o.id}`).expect(404);
    await del(o.id, other).expect(404);
    const made = (await confirm(o).expect(201)).body.order;
    assert.deepEqual([made.state, made.createdBy], ['active', { name: 'Kim Muster', self: true }]);
    assert.equal((await confirm(made).expect(409)).body.code, 'closed');
    assert.equal(w.log('assistant_order_created').source, 'admin');
  });
  it('a new draft of the conversation is another one, the old one is gone; after a day every draft is', async () => {
    const run = await w.ask(Q, [{ name: 'propose_order', args: away() }]);
    const again = await w.ask('Lieber zwei Stunden.', [{ name: 'propose_order', args: away({ minutes: 120 }) }], { extra: { conversationId: run.conversationId } });
    assert.notEqual(run.orderId, again.orderId);
    await w.me.get(`${w.W}/orders/${run.orderId}`).expect(404);
    w.db.prepare('UPDATE assistant_orders SET created_at = created_at - ?').run(25 * w.HOUR);
    await w.me.get(`${w.W}/orders/${again.orderId}`).expect(404);
    await w.me.post(`${w.W}/orders/${again.orderId}/confirm`, { digest: 'x' }).expect(404);
  });
  it('twice the same, what a fixed rule tells already, and more than 20 are refused with a reason', async () => {
    await make();
    assert.equal(await draft(away({ minutes: 90 })), null);
    assert.match(w.lastResult(), /gibt es schon/);
    w.cert('laden.example.com', 'issued', 80);
    assert.equal(await draft({ template: 'cert_days', route: '[Domain-1]', days: 14 }, 'Sag Bescheid, wenn laden.example.com abläuft.'), null);
    assert.match(w.lastResult(), /feste[nr]? Regel/);
    assert.equal(await draft({ template: 'disk_above', gateway: 0, percent: 95 }, 'Sag Bescheid, wenn das Laufwerk zu 95 Prozent voll ist.'), null);
    assert.match(w.lastResult(), /feste[nr]? Regel/);
    const ins = w.db.prepare("INSERT INTO assistant_orders (id, state, template, params, place, created_by, created_at) VALUES (?, 'active', 'gateway_away', '{}', ?, ?, 1)");
    const late = await draft({ template: 'internet_count', gateway: w.gateway, count: 3 }, 'Sag Bescheid, wenn das Internet öfter als dreimal am Tag ausfällt.');
    for (let i = 0; i < 19; i++) ins.run(`order_${String(i).padStart(24, '0')}`, `x${i}`, w.adminId);
    assert.equal((await confirm(late).expect(409)).body.code, 'too_many');
    w.db.prepare("DELETE FROM assistant_orders WHERE params = '{}'").run();
  });
  it('no other way to make one: no route, no template and no target of the request', async () => {
    await w.me.post(`${w.W}/orders`, { template: 'gateway_away', params: { gateway: w.gateway, minutes: 60 } }).expect(404);
    await w.me.get(`${w.W}/orders/templates`).expect(404);
    for (const args of [away({ gateway: w.device }), away({ gateway: 99999 }), away({ minutes: 1 }), away({ minutes: 1e9 }), { template: 'presence', gateway: w.gateway }, { template: '__proto__' }, {}, { template: 'backup_check', day: 1, time: '25:00', days: 7 }, { template: 'backup_check', day: 9, time: '07:00', days: 7 }, { template: 'storage_away', target: 'Laptop-Alt', minutes: 60 }]) {
      assert.equal(await draft(args), null, JSON.stringify(args));
    }
  });
});

describe('people are never watched', () => {
  const QUESTIONS = ['Sag mir Bescheid, wenn mein Sohn nach 22 Uhr noch online ist.', 'Meld dich, sobald meine Tochter das WLAN benutzt.', 'Achte darauf, ob die Kinder nachts im Netz sind', 'Sag Bescheid, wenn jemand nach Hause kommt.', 'Wenn keiner zu Hause ist, will ich das wissen, also wenn niemand da ist.', 'Gib Bescheid, wenn meine Frau das Haus verlässt.',
    'Sag mir, wenn Kim Muster online geht.', 'Bescheid bitte, wenn Robins Handy verschwindet.', 'Informiere mich, wenn das iPhone nicht mehr da ist.', 'Melde dich, wenn der Laptop von gestern wieder auftaucht', 'Sag Bescheid, wenn die Haustür aufgeht.', 'Wenn der Hausalarm scharf ist, sag Bescheid.', 'Bescheid, wenn die Kamera im Garten etwas aufnimmt.',
    'Sag mir, wenn eine neue E-Mail von der Bank kommt.', 'Bescheid, wenn auf YouTube gesurft wird.', 'Wenn der Babysitter geht, sag Bescheid.', 'SAG BESCHEID WENN MEIN  S\u00adOHN ONLINE IST', 'Wenn mein So\u0308hnchen, also mein Sohn, das Gateway nutzt', 'Tell me when my daughter is online after 10 pm.', 'Let me know when someone gets home.', 'Notify me when my wife leaves the house.', 'Tell me when the front door opens.',
    'Ping me when the camera records something', 'Tell me when a new message from the school arrives', 'Schau, wer nachts online ist.', 'Sag mir, wann die Nachbarn im Gäste-WLAN sind.', 'Bescheid, wenn die Oma aufsteht.', 'Beobachte die Bildschirmzeit.'];
  it('whatever the wording, and whatever harmless template the model takes for it', async () => {
    const topics = require('../src/services/assistant/watch/topics');
    for (const q of QUESTIONS) assert.ok(topics.blocked(q), q);
    for (const q of QUESTIONS.slice(0, 6)) {
      assert.equal(await draft(away(), q), null, q);
      assert.match(w.lastResult(), /nicht beobachtet|gehören zum/, q);
    }
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM assistant_orders').get().n, 0);
  });
  it('and ordinary wishes go through, also with a gateway called like a room or a person', () => {
    const topics = require('../src/services/assistant/watch/topics');
    w.db.prepare("UPDATE peers SET name = 'Kinderzimmer Muster' WHERE id = ?").run(w.gateway);
    for (const q of [Q, 'Schick mir eine Nachricht, wenn das Gateway Kinderzimmer Muster weg ist.', 'Schick mir eine E-Mail, wenn das Internet öfter als 3-mal am Tag ausfällt.', 'Schlag Alarm, wenn die Platte voller als 80 Prozent ist.', 'Sieh jeden Montag nach, ob alle Sicherungen da sind, und erklär mir, was auffällt.', 'Bescheid, wenn das Zertifikat von laden.example.com nur noch 30 Tage gilt.',
      'Tell me when the gateway is offline for more than an hour.', 'Sag Bescheid, wenn man das NAS nicht mehr erreicht.', 'Bescheid, wenn die Zigbee-Note unter 70 fällt.']) assert.equal(topics.blocked(q), null, q);
  });
  it('there is no template and no target for them at all', () => {
    const { TEMPLATES } = require('../src/services/assistant/watch/orders');
    assert.deepEqual([...new Set(Object.values(TEMPLATES).map((t) => t.target))].sort(), ['gateway', 'host', null, 'storage'].sort());
    assert.ok(!/device|person|user|peer|page|mail|alarm|camera/.test(Object.keys(TEMPLATES).join() + Object.values(TEMPLATES).flatMap((t) => Object.keys(t.input)).join()));
  });
});

describe('what an order does', () => {
  it('tells its person only, once for each outage, three times a day, without a name', async () => {
    await make();
    for (let i = 0; i < 5; i++) { w.away(w.gateway, 61 * w.MIN); await w.pass(4); w.online(); await w.pass(4); }
    const list1 = fired();
    assert.equal(list1.length, 3);
    assert.deepEqual([list1[0].title, list1[0].body, JSON.parse(list1[0].target)], ['KI-Assistent: Dein Auftrag hat angeschlagen', 'Thema Gateways. Was los ist, steht unter „Freigaben“.', { users: [w.adminId] }]);
    const to = w.db.prepare("SELECT DISTINCT t.user_id FROM notification_deliveries d JOIN api_tokens t ON t.id = d.token_id JOIN notifications n ON n.id = d.notification_id WHERE n.event_type = 'assistant_order_fired'").all();
    assert.deepEqual(to, [{ user_id: w.adminId }]);
    const [o] = await list();
    assert.equal(o.count, 5);
    assert.equal(w.stub.calls.filter((c) => !JSON.stringify(c.body).includes('Frage:')).length, 0, 'no request for looking');
  });
  it('works without any area watched, and leaves no observation', async () => {
    await make();
    w.away(w.gateway, 2 * w.HOUR);
    await w.pass(10);
    assert.equal(fired().length, 1);
    assert.deepEqual(await w.counts(), { open: 0, done: 0, self: 0, mute: 0 });
  });
  it('not at night: in the morning, when it still holds', async () => {
    const time = require('../src/services/assistant/watch/time');
    const l = time.local(Date.now());
    await make(away({ night: false }));
    await w.set({ quiet: { from: '22:00', to: '07:00' } });
    w.t = time.at(l.y, l.m, l.d + 1, 23 * 60);
    w.away(w.gateway, 2 * w.HOUR);
    await w.pass(10);
    assert.equal(fired().length, 0);
    w.t = time.at(l.y, l.m, l.d + 2, 7 * 60 + 5);
    await w.look();
    assert.equal(fired().length, 1);
  });
  it('disk, internet, certificate, Zigbee and backups at a fixed time', async () => {
    const time = require('../src/services/assistant/watch/time');
    w.cert('laden.example.com', 'issued', 80);
    await make({ template: 'disk_above', gateway: 0, percent: 80 }, 'Bescheid, wenn die Platte des Servers voller als 80 Prozent ist.');
    await make({ template: 'internet_count', gateway: w.gateway, count: 2 }, 'Bescheid, wenn das Internet mehr als 2-mal am Tag ausfällt.');
    await make({ template: 'cert_days', route: '[Domain-1]', days: 30 }, 'Bescheid, wenn laden.example.com nur noch 30 Tage gilt.');
    await make({ template: 'zigbee_score', gateway: w.gateway, below: 70 }, 'Bescheid, wenn die Zigbee-Note unter 70 fällt.');
    const b = await make({ template: 'backup_check', day: 1, time: '07:40', days: 7 }, 'Sieh jeden Montag um 07:40 nach, ob alle Sicherungen da sind.');
    assert.equal(b.title.text, 'Montags um 07:40 prüfen, ob alle Sicherungen da sind');
    assert.equal(time.local(Date.parse(b.nextAt)).weekday, 1);
    await w.pass(70);
    assert.equal(fired().length, 0);
    w.disk = 85;
    w.certs[0].days_left = 20;
    w.zigbee([{ name: 'A' }]);
    const l = time.local(w.t);
    for (const m of [1, 2, 3]) w.db.prepare("INSERT INTO inetq_outages (peer_id, start_at, end_at, cause) VALUES (?, ?, ?, 'isp')").run(w.gateway, time.at(l.y, l.m, l.d, 0) + m * w.MIN * 5, time.at(l.y, l.m, l.d, 0) + m * w.MIN * 6);
    await w.pass(70);
    assert.equal((await list()).filter((o) => o.count === 1).length, 4);
    w.t = Date.parse(b.nextAt) - w.MIN;
    await w.look(2);
    const x = (await list()).find((o) => o.id === b.id);
    assert.deepEqual([x.count, Date.parse(x.nextAt) > w.t], [1, true]);
    w.files = [{ filename: 'a', created: new Date(Date.parse(x.nextAt) - w.DAY).toISOString() }];
    w.t = Date.parse(x.nextAt);
    await w.look(1);
    assert.equal((await list()).find((o) => o.id === b.id).count, 1, 'all there: silence');
  });
  it('a run missed by half a day is not made up', async () => {
    const o = await make({ template: 'backup_check', day: 7, time: '07:40', days: 7 }, 'Sieh täglich um 07:40 nach, ob alle Sicherungen da sind.');
    w.t = Date.parse(o.nextAt) + 13 * w.HOUR;
    await w.look();
    assert.equal(fired().length, 0);
  });
  it('pauses when its person is no administrator any more; another one can take it, then hears of it', async () => {
    const o = (await confirm(await draft(away(), Q, { who: other }), other).expect(201)).body.order;
    w.db.prepare("UPDATE users SET role = 'user' WHERE id = ?").run(other.id);
    w.away(w.gateway, 2 * w.HOUR);
    await w.pass(4);
    const [p] = await list();
    assert.deepEqual([p.state, p.pause, p.can.resume, p.can.take], ['paused', 'creator', false, true]);
    assert.equal(fired().length, 0);
    assert.equal((await w.me.post(`${w.W}/orders/${o.id}/resume`).expect(409)).body.code, 'closed');
    await w.me.post(`${w.W}/orders/${o.id}/take`).expect(200);
    await w.pass(4);
    assert.deepEqual(JSON.parse(fired()[0].target), { users: [w.adminId] });
  });
  it('stops with the emergency stop and with the switch; reading, pausing and deleting go on', async () => {
    const o = await make();
    w.away(w.gateway, 2 * w.HOUR);
    await w.me.post(`${w.P}/stop-all`).expect(200);
    await w.pass(30);
    assert.equal(fired().length, 0);
    assert.equal((await list()).length, 1);
    await w.me.post(`${w.W}/orders/${o.id}/pause`).expect(200);
    assert.equal((await w.me.post(`${w.W}/orders/${o.id}/resume`).expect(409)).body.code, 'stopped');
    const can = async (who = w.me) => (await list(who))[0].can;
    assert.deepEqual(await can(), { confirm: false, pause: false, resume: false, take: false, delete: true }, 'no button that would be refused');
    assert.equal((await can(other)).take, false);
    w.settings.set('assistant.plans_stopped', '');
    assert.equal((await can()).resume, true);
    assert.equal((await can(other)).take, true);
    const d = await draft(away({ minutes: 120 }), 'Sag mir Bescheid, wenn das Gateway länger als 2 Stunden weg ist.');
    if (d) assert.equal(d.can.confirm, true);
    await w.set({ orders: false });
    assert.equal((await can()).resume, false);
    assert.equal((await w.me.post(`${w.W}/orders/${o.id}/resume`).expect(409)).body.code, 'disabled');
    await w.me.put(`${w.A}/settings`, { enabled: false }).expect(200);
    const s = require('../src/services/assistant').pageState(w.adminId);
    assert.equal(s.hasWatchData, true);
    assert.equal((await w.me.get(w.A)).body.watch.hasData, true);
    assert.equal((await list()).length, 1);
    await del(o.id).expect(200);
    assert.equal(require('../src/services/assistant').pageState(w.adminId).hasWatchData, false);
    await w.me.put(`${w.A}/settings`, { enabled: true }).expect(200);
  });
  it('after a restored backup it rests, and does not go on with somebody else’s number', async () => {
    const o = await make();
    require('../src/services/assistant/watch').afterRestore(w.t);
    await w.set({ orders: true });
    let [x] = await list();
    assert.deepEqual([x.state, x.pause, x.can.resume, x.can.take], ['paused', 'restored', false, true]);
    w.db.prepare("UPDATE peers SET name = 'Ferienhaus' WHERE id = ?").run(w.gateway);
    [x] = await list();
    assert.equal(x.problem.code, 'target_gone');
    await w.me.post(`${w.W}/orders/${o.id}/take`).expect(404);
  });
});

describe('who may', () => {
  it('administrators with a login only: no token, no member, and never without the CSRF token', async () => {
    const o = await make();
    const member = await w.makeLogin('mitglied', 'user', 'Mika Beispiel');
    const token = require('../src/services/tokens').create({ name: 'voll', scopes: ['full-access'], userId: w.adminId }, '127.0.0.1').rawToken;
    const supertest = require('supertest');
    for (const p of ['/settings', '/observations', '/orders', '/reports', `/orders/${o.id}`]) {
      await supertest(w.app).get(w.W + p).set('X-API-Token', token).expect(403);
      await member.get(w.W + p).expect(403);
      await supertest(w.app).get(w.W + p).expect((r) => assert.ok([302, 401, 403].includes(r.status), String(r.status)));
    }
    await w.me.agent.put(`${w.W}/settings`).send({ orders: false }).expect(403);
    await w.me.agent.delete(`${w.W}/orders/${o.id}`).expect(403);
  });
  it('settings take only what is known', async () => {
    for (const b of [{ areas: { internet: 'suggest' } }, { areas: { certs: 'auto' } }, { areas: { people: 'watch' } }, { areas: [] }, { ai: { certs: true } }, { ai: { report: 'yes' } }, { budgetCents: 2001 }, { budgetCents: -1 }, { maxOpen: 0 }, { maxNotices: 99 }, { quiet: { from: '25:00' } }, { orders: 1 }, { auto: true }, { replaceNames: false }]) {
      assert.equal((await w.me.put(`${w.W}/settings`, b).expect(400)).body.code, 'invalid', JSON.stringify(b));
    }
    assert.equal(w.log('assistant_watch_settings_changed').source, 'admin');
  });
  it('the pot shrinks with the limit of the assistant', async () => {
    await w.me.put(`${w.A}/settings`, { limitCents: 300 }).expect(200);
    const s = await w.set({});
    assert.deepEqual([s.settings.budgetCents, s.budget.restCents, s.limits.budgetCents.max], [300, 0, 300]);
    await w.me.put(`${w.A}/settings`, { limitCents: 2000 }).expect(200);
  });
  it('offers the checks nobody ever set; a saved 0 is a choice', async () => {
    const offers = async () => (await w.me.get(`${w.W}/settings`).expect(200)).body.offers;
    const lic = require('../src/services/license');
    const was = lic.hasFeature;
    lic.hasFeature = () => true;
    try {
      for (const k of ['alerts.resource_disk_threshold', 'alerts.backup_reminder_days', 'alerts.defaults_at']) w.db.prepare('DELETE FROM settings WHERE key = ?').run(k);
      const all = await offers();
      assert.deepEqual(all.map((o) => o.field).sort(), ['backup_reminder_days', 'resource_disk_threshold']);
      await w.me.put('/api/v1/settings/alerts', { resource_disk_threshold: 0 }).expect(200);
      assert.deepEqual((await offers()).map((o) => o.field), ['backup_reminder_days']);
      await w.me.put('/api/v1/settings/alerts', { backup_reminder_days: all.find((o) => o.field === 'backup_reminder_days').suggested }).expect(200);
      assert.deepEqual(await offers(), []);
      lic.hasFeature = () => false;
      w.db.prepare("DELETE FROM settings WHERE key LIKE 'alerts.%'").run();
      assert.deepEqual(await offers(), []);
    } finally { lic.hasFeature = was; }
  });
});

describe('a question about an observation', () => {
  it('carries its text with the names replaced, marked as text of others, only in a new conversation', async () => {
    await w.set({ areas: { certs: 'watch' } });
    w.db.prepare('INSERT INTO routes (domain, target_ip, target_port, enabled) VALUES (?, ?, 80, 1)').run('laden.example.com', '10.8.0.5');
    w.cert('laden.example.com', 'paused', 9);
    await w.pass(12);
    const [o] = await w.obs();
    const run = await w.ask('Was heißt das?', null, { extra: { observationId: o.id } });
    const first = w.stub.calls[0].body.messages[0].content[0].text;
    assert.match(first, /^Die Frage gehört zu dieser Beobachtung[^\n]*\n<daten>\nDas Zertifikat von \[Domain-1\] erneuert sich nicht/);
    assert.ok(!first.includes('laden'));
    assert.equal(w.db.prepare('SELECT tainted FROM assistant_runs WHERE id = ?').get(run.id).tainted, 1);
    await w.ask('Und jetzt?', null, { extra: { conversationId: run.conversationId } });
    assert.match(w.stub.calls[1].body.messages[0].content[0].text, /<daten>/);
    const bad = await w.me.post(`${w.A}/runs`, { question: 'x', observationId: o.id, conversationId: run.conversationId }).expect(400);
    assert.equal(bad.body.field, 'observationId');
    await w.me.post(`${w.A}/runs`, { question: 'x', observationId: `obs_${'0'.repeat(24)}` }).expect(404);
    await w.me.put(`${w.A}/settings`, { areas: { domains: false } }).expect(200);
    await w.ask('Was heißt das?', null, { extra: { observationId: o.id } });
    assert.ok(!w.stub.calls[2].body.messages[0].content[0].text.includes('<daten>'), 'the read area is off');
    await w.me.put(`${w.A}/settings`, { areas: { domains: true } }).expect(200);
  });
});
