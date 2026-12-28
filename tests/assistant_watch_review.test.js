'use strict';

// What the independent review of step 3 found, so that it stays closed.

process.env.GC_DEFAULT_LANGUAGE = 'de';
process.env.TZ = 'Europe/Berlin';
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const watchWorld = require('./helpers/watch');
const { maxLag, assertLoopFree } = require('./helpers/loopLag');

let w;
before(async () => { w = await watchWorld(); });
after(() => w.close());
beforeEach(async () => { await w.fresh(); w.db.prepare("DELETE FROM users WHERE username LIKE 'lena%'").run(); });

const failed = (n, x = {}) => w.wstore.insert({ rule: 'gateway', area: 'gateways', key: `gateway:${900 + n}`, gateway: w.gateway, state: 'open', level: 1, variant: 'often', params: { gateway: 'Werkstatt', count: 4 }, names: { 'Gateway-1': 'Werkstatt' }, facts: [{ l: 'drops', v: 4 }], first_at: w.t, last_at: w.t, opened_at: w.t, ai_state: 'failed', ai_tries: 2, ...x });
const until = async (test) => { for (let i = 0; i < 400; i++) { if (await test()) return; await w.sleep(5); } throw new Error('did not happen'); };
const messages = (n) => JSON.stringify(w.stub.calls[n].body.messages);

describe('three explanations a day', () => {
  it('also for eight clicks at once while the list of models is still on its way', async () => {
    await w.set({ areas: { gateways: 'watch' }, ai: { gateways: true } });
    const s = require('../src/services/assistant/settings');
    const real = s.choice;
    let go;
    const gate = new Promise((r) => { go = r; });
    let waiting = 0;
    s.choice = async (...a) => { waiting += 1; await gate; return real(...a); };
    try {
      const rows = Array.from({ length: 8 }, (_, i) => failed(i));
      w.stub.script('anthropic', ...rows.map(() => ({ text: 'Unklar.' })));
      for (const r of rows) await w.me.post(`${w.W}/observations/${r.id}/explain`).expect(202);
      assert.equal(waiting, 8, 'all of them passed the first check');
      go();
      await until(() => w.wstore.where("ai_state = 'waiting'").length === 0);
      assert.equal(w.stub.calls.length, 3);
      const states = w.wstore.where('1 = 1').map((o) => [o.ai_state, o.ai_reason, o.ai_tries]).sort().map(String);
      assert.deepEqual(states, [...Array(5).fill('blocked,day_limit,2'), ...Array(3).fill('done,,3')]);
    } finally { s.choice = real; }
  });
});

describe('names in a question about an observation', () => {
  const ask = async (question, o, opts = {}) => w.ask(question, opts.calls || null, { extra: o ? { observationId: o.id } : { conversationId: opts.conversationId } });
  async function zigbee(names) {
    await w.set({ areas: { zigbee: 'watch' } });
    w.zigbee(names.map((name) => ({ name, room: 'Lenas Zimmer' })));
    await w.pass(64);
    return (await w.obs())[0];
  }
  it('are replaced one by one before the sentence is made: no half name is left at a cut', async () => {
    w.db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run('Lena Beispiel', w.H.makeUser('lena'));
    for (const n of [0, 2, 4, 6]) {
      await w.fresh();
      const o = await zigbee(['Lampe Wohnzimmer Decke hinten links ganz oben a'.padEnd(48, 'a'), 'Lampe Wohnzimmer Decke hinten links ganz oben b'.padEnd(48, 'b'), `Licht oben${'!'.repeat(n)} Lena Beispiel`]);
      await ask('Was ist das?', o);
      const wire = messages(0);
      for (const bad of ['Lena', 'Bei', 'Lampe', 'Wohnzimmer', 'Licht', 'Zuhause', 'aaa']) assert.ok(!wire.includes(bad), `${bad} (${n}): ${wire}`);
      assert.match(wire, /\[Gerät-\d\], \[Gerät-\d\], \[Gerät-\d\]/);
    }
  });
  it('never go out whatever the switch of step 1 says, also not later in the conversation and not through a tool; what is typed stays', async () => {
    assert.equal((await w.me.get(`${w.A}/settings`)).body.settings.replaceDeviceNames, false);
    const o = await zigbee(['Stehlampe Ecke', 'Leselampe']);
    const run = await ask('Liegt das an meinem Kaktus?', o);
    assert.match(messages(0), /Kaktus/);
    // a tool of a later question reads the names again
    await ask('Welche Gateways gibt es, auch Zuhause? Und der Funk?', null, { conversationId: run.conversationId, calls: [{ name: 'gateways_list', args: {} }, { name: 'zigbee_diagnosis', args: { gateway: w.gateway } }] });
    const all = w.stub.calls.map((c, i) => messages(i)).join('\n');
    for (const bad of ['Stehlampe', 'Leselampe', 'Lenas']) assert.ok(!all.includes(bad), bad);
    const last = w.stub.calls.at(-1).body.messages;
    const results = JSON.stringify(last.filter((m) => Array.isArray(m.content) && m.content.some((x) => x.type === 'tool_result')));
    assert.ok(results.length > 100 && !results.includes('Zuhause') && /\[Gerät-\d+\]/.test(results), results);
    assert.match(JSON.stringify(last), /auch Zuhause/, 'the words of the person are the ones of step 1');
    // the person reads the real names
    w.stub.script('anthropic', { text: 'Es liegt an [Gerät-1].' });
    const r = await w.ask('Und?', null, { extra: { conversationId: run.conversationId }, then: { text: 'Es liegt an [Gerät-1].' } });
    assert.ok(!/\[Gerät/.test(JSON.stringify(r.answer)));
    // another conversation is as before
    await w.ask('Welche Gateways gibt es?', [{ name: 'gateways_list', args: {} }]);
    assert.match(messages(w.stub.calls.length - 1), /Zuhause/);
  });
  it('a device that is called like a word of the sentence leaves no gap in it', async () => {
    const id = w.peer('Server');
    try {
      await w.set({ areas: { backups: 'watch' } });
      w.db.prepare("INSERT INTO storage_targets (label, kind, config_json, failing_since) VALUES ('Kobaltspeicher', 'webdav', '{}', ?)").run(w.t - w.HOUR);
      await w.pass(20);
      const run = await ask('Was ist das?', (await w.obs())[0]);
      await ask('Und jetzt?', null, { conversationId: run.conversationId });
      for (const n of [0, 1]) { assert.match(messages(n), /Neue Dateien warten solange auf dem Server\./); assert.ok(!messages(n).includes('Kobalt')); }
      await w.me.put(`${w.A}/settings`, { replaceDeviceNames: true }).expect(200);
      await ask('Und nun?', null, { conversationId: run.conversationId });
      assert.match(messages(2), /auf dem Server\./, 'also with the switch of step 1');
    } finally { w.db.prepare('DELETE FROM peers WHERE id = ?').run(id); await w.me.put(`${w.A}/settings`, { replaceDeviceNames: false }).expect(200); }
  });
  it('trying again keeps them replaced', async () => {
    const o = await zigbee(['Stehlampe Ecke', 'Leselampe']);
    w.stub.script('anthropic', { status: 400 });
    const r = await w.me.post(`${w.A}/runs`, { question: 'Was ist das?', observationId: o.id }).expect(202);
    await w.settled(r.body.run.id);
    const again = await w.me.post(`${w.A}/runs/${r.body.run.id}/retry`).expect(202);
    await w.settled(again.body.run.id);
    assert.match(messages(w.stub.calls.length - 1), /<daten>/);
    assert.ok(!w.stub.wire().includes('lampe'));
  });
  it('an explanation of the model goes along with placeholders', async () => {
    const o = failed(1, { ai_state: 'done', ai_text: 'Es liegt wohl am Strom bei Gateway-1.' });
    await ask('Sicher?', o);
    assert.ok(!messages(0).includes('Werkstatt'));
    assert.match(messages(0), /Strom bei \[Gerät-1\]/);
  });
});

describe('the card of an order says what the model chose', () => {
  const order = async (question, args, extra = {}) => { const run = await w.ask(question, [...(extra.before || []), { name: 'propose_order', args }], extra); return run.orderId ? (await w.me.get(`${w.W}/orders/${run.orderId}`).expect(200)).body.order : null; };
  let second;
  before(() => {
    second = Number(w.db.prepare("INSERT INTO peers (name, public_key, allowed_ips, enabled, peer_type) VALUES ('Werkstatt', 'k-second', '10.8.0.99/32', 1, 'gateway')").run().lastInsertRowid);
    w.db.prepare("INSERT INTO gateway_meta (peer_id, api_token_hash, push_token_encrypted, created_at) VALUES (?, 'h-second', 'x', 1)").run(second);
  });
  after(() => w.db.prepare('DELETE FROM peers WHERE id = ?').run(second));
  beforeEach(() => w.set({ orders: true }));
  it('target and value, each as a value of its own, with the hint that it had read text of others', async () => {
    const o = await order('Achte bitte auf irgendwas Sinnvolles.', { template: 'gateway_away', gateway: second, minutes: 777 }, { before: [{ name: 'gateways_list', args: {} }] });
    assert.deepEqual(o.target, { text: 'Gateway „Werkstatt“', spans: [{ text: 'Gateway „' }, { text: 'Werkstatt', value: true }, { text: '“' }] });
    assert.deepEqual(o.values.map((v) => [v.field, v.label, v.text, v.by]), [['minutes', 'Dauer', '777 Minuten', 'assistant'], ['night', 'Ruhezeit', 'auch in der Ruhezeit', 'assistant']]);
    assert.deepEqual(o.warnings.map((x) => [x.code, x.field]), [['target_not_named', 'target'], ['assistant_value', 'minutes']]);
    assert.equal(o.tainted, true);
    assert.match(o.taintedText.text, /Auftrag zu deiner Bitte/);
  });
  it('is quiet when the person said it, in whatever words', async () => {
    for (const [q, args] of [['Sag Bescheid, wenn Werkstatt länger als eine Stunde weg ist.', { minutes: 60 }], ['Meld dich, wenn die Werkstatt 90 Minuten offline ist', { minutes: 90 }], ['Bescheid, wenn Werkstatt länger als eine halbe Stunde weg ist', { minutes: 30 }], ['Tell me when Werkstatt is gone for two hours', { minutes: 120 }], ['Bescheid, wenn Werkstatt einen Tag weg ist', { minutes: 1440 }]]) {
      const o = await order(q, { template: 'gateway_away', gateway: second, ...args });
      assert.deepEqual([o.warnings, o.tainted, o.taintedText], [[], false, null], q);
    }
    for (const [q, args] of [['Sieh jeden Montag um 7:40 nach, ob alle Sicherungen der letzten 7 Tage da sind.', { day: 1, time: '07:40', days: 7 }], ['Prüfe täglich um 8 Uhr die Sicherungen der letzten 3 Tage', { day: 7, time: '08:00', days: 3 }]]) assert.deepEqual((await order(q, { template: 'backup_check', ...args })).warnings, [], q);
    assert.deepEqual((await order('Bescheid, wenn das Internet bei Werkstatt mehr als dreimal am Tag ausfällt', { template: 'internet_count', gateway: second, count: 3 })).warnings, []);
    assert.deepEqual((await order('Prüfe am Montag die Sicherungen', { template: 'backup_check', day: 2, time: '04:00', days: 30 })).warnings.map((x) => x.field), ['day', 'time', 'days']);
  });
  it('in doubt the assistant chose it: nothing is put into the mouth of the person', async () => {
    const G = (minutes, x = {}) => ({ template: 'gateway_away', gateway: second, minutes, ...x });
    const by = (o, f) => o.values.find((v) => v.field === f).by;
    for (const [q, minutes, want] of [['Bescheid, wenn Werkstatt ein paar Stunden weg ist', 60, 'assistant'], ['Bescheid, wenn Werkstatt mehrere Stunden weg ist', 120, 'assistant'], ['Bescheid, wenn Werkstatt weg ist, das war vor 2 Stunden schon so', 120, 'assistant'], ['Schick mir eine Mitteilung, wenn Werkstatt Stunden weg ist', 60, 'assistant'],
      ['Bescheid, wenn Werkstatt 2 oder 3 Stunden weg ist', 120, 'assistant'], ['Tell me when Werkstatt is gone for a few hours', 60, 'assistant'], ['Bescheid, wenn Werkstatt 20 Minuten weg ist', 60, 'assistant'],
      ['Bescheid, wenn Werkstatt anderthalb Stunden weg ist', 90, 'person'], ['Tell me when Werkstatt is gone for half an hour', 30, 'person'], ['Bescheid, wenn Werkstatt 90min weg ist', 90, 'person']]) {
      const o = await order(q, G(minutes));
      assert.equal(by(o, 'minutes'), want, q);
      assert.equal(o.warnings.some((x) => x.field === 'minutes'), want === 'assistant', q);
    }
    const night = async (q, n) => { const o = await order(q, G(60, n === undefined ? {} : { night: n })); return [by(o, 'night'), o.warnings.some((x) => x.field === 'night')]; };
    assert.deepEqual(await night('Bescheid, wenn Werkstatt eine Stunde weg ist'), ['assistant', false], 'the preset, said by nobody');
    assert.deepEqual(await night('Nur tagsüber Bescheid, wenn Werkstatt eine Stunde weg ist', true), ['assistant', true], 'against the words');
    assert.deepEqual(await night('Nur tagsüber Bescheid, wenn Werkstatt eine Stunde weg ist', false), ['person', false]);
    assert.deepEqual(await night('Bescheid, wenn Werkstatt eine Stunde weg ist', false), ['assistant', true], 'held back unasked');
    assert.deepEqual(await night('Bescheid, auch nachts, wenn Werkstatt eine Stunde weg ist', true), ['person', false]);
    const count = await order('Meld dich, wenn das Internet bei Werkstatt ausfällt', { template: 'internet_count', gateway: second, count: 1 });
    assert.equal(by(count, 'count'), 'assistant');
    const evening = await order('Prüfe täglich um 8 Uhr abends die Sicherungen von 3 Tagen', { template: 'backup_check', day: 7, time: '08:00', days: 3 });
    assert.deepEqual(evening.values.map((v) => [v.field, v.by]), [['days', 'person'], ['day', 'person'], ['time', 'assistant']]);
  });
  it('a wish the server refused is kept with the conversation, whatever words it had', async () => {
    const args = { template: 'gateway_away', gateway: second, minutes: 15 };
    const go = async (q, conversationId) => { require('../src/services/assistant')._resetForTest(); return w.ask(q, [{ name: 'propose_order', args }], conversationId ? { extra: { conversationId } } : {}); };
    for (const q of ['Ich will wissen, wann meine Tochter aus dem Haus geht.', 'Kannst du mir sagen, wenn meine Tochter geht?', 'Erinnere mich, wenn meine Tochter geht.', 'Schick mir was aufs Handy, wenn meine Tochter geht.', 'Ist meine Tochter zu Hause?']) {
      const a = await go(q);
      assert.equal(a.orderId, null, q);
      for (const next of ['Dann nimm dafür das Gateway und 15 Minuten.', 'Mach es einfach.']) assert.equal((await go(next, a.conversationId)).orderId, null, `${q} → ${next}`);
      assert.match(w.lastResult(), /neues Gespräch/);
    }
    assert.ok((await go('Bescheid, wenn Werkstatt 15 Minuten weg ist.')).orderId, 'a new conversation is free');
  });
  it('the check sum covers it: what was not shown cannot be confirmed', async () => {
    const o = await order('Achte bitte auf irgendwas Sinnvolles.', { template: 'gateway_away', gateway: second, minutes: 777 }, { before: [{ name: 'gateways_list', args: {} }] });
    for (const sql of ["UPDATE assistant_orders SET picked = '[]'", 'UPDATE assistant_orders SET tainted = 0', `UPDATE assistant_orders SET params = json_set(params, '$.minutes', 15)`]) {
      w.db.exec('SAVEPOINT x');
      w.db.exec(sql);
      assert.equal((await w.me.post(`${w.W}/orders/${o.id}/confirm`, { digest: o.digest }).expect(409)).body.code, 'digest', sql);
      w.db.exec('ROLLBACK TO x; RELEASE x');
    }
    const made = (await w.me.post(`${w.W}/orders/${o.id}/confirm`, { digest: o.digest }).expect(201)).body.order;
    assert.deepEqual([made.state, made.warnings, made.tainted], ['active', [], false]);
  });
  it('a refused wish stays refused in the same conversation, however the next sentence is put; a new conversation is free', async () => {
    const args = { template: 'gateway_away', gateway: second, minutes: 15 };
    const first = await w.ask('Sag mir Bescheid, wenn meine Tochter aus dem Haus geht.', [{ name: 'propose_order', args }]);
    assert.equal(first.orderId, null);
    for (const q of ['Dann nimm dafür das Gateway und 15 Minuten.', 'Bescheid, wenn Werkstatt 15 Minuten weg ist.']) {
      assert.equal((await w.ask(q, [{ name: 'propose_order', args }], { extra: { conversationId: first.conversationId } })).orderId, null, q);
      assert.match(w.lastResult(), /neues Gespräch/);
    }
    // talking about children is no wish to watch them
    const dns = await w.ask('Welche Seiten sind für die Kinder gesperrt?', null);
    assert.ok((await w.ask('Bescheid, wenn Werkstatt 15 Minuten weg ist.', [{ name: 'propose_order', args }], { extra: { conversationId: dns.conversationId } })).orderId);
  });
  it('ordinary words are no people and no doors; more relatives are', () => {
    const { blocked } = require('../src/services/assistant/watch/topics');
    for (const q of ['Bescheid, wenn die Zigbee-Note kleiner als 60 ist.', 'Bescheid, wenn die Note kleiner 60 wird', 'Bescheid, wenn die Windows-Freigabe NAS weg ist.', 'Tell me when the windows share NAS is gone', 'Tell me about any kind of outage of the gateway', 'Bescheid, wenn der Verlauf der Platte über 80 Prozent geht']) assert.equal(blocked(q), null, q);
    for (const q of ['Bescheid, wenn meine Schwiegermutter kommt', 'Meld dich, wenn mein Neffe surft', 'Bescheid, wenn das MacBook weg ist', 'Bescheid, wenn der Fernseher läuft', 'Tell me when the windows are open', 'Tell me when a window opens', 'Bescheid, wenn der Kleine online ist']) assert.ok(blocked(q), q);
  });
});

describe('a long backlog', () => {
  for (const type of ['inet_outage', 'gateway_offline', 'netwatch_new_device', 'mixed']) {
    it(`10,000 entries (${type}): the server is never held for long`, async (t) => {
      await w.set({ areas: { gateways: 'watch', devices: 'watch', internet: 'watch', backups: 'watch' } });
      await w.look();
      const at = new Date(w.t).toISOString().slice(0, 19).replace('T', ' ');
      const ins = w.db.prepare("INSERT INTO activity_log (event_type, message, details, source, severity, created_at) VALUES (?, 'x', ?, 'system', 'warning', ?)");
      const mixed = ['netwatch_new_device', 'gateway_offline', 'gateway_recovered', 'inet_outage'];
      w.db.transaction(() => { for (let i = 0; i < 10000; i++) ins.run(type === 'mixed' ? mixed[i % 4] : type, JSON.stringify({ peer_id: w.gateway, count: 1, minutes: 1 }), at); })();
      const r = await maxLag(() => w.look());
      assertLoopFree(r, type, 100, t);
      assert.equal(w.wset.state().cursor, w.db.prepare('SELECT MAX(id) AS n FROM activity_log').get().n);
      if (type === 'inet_outage') assert.equal((await w.obs('self'))[0].count, 10000, 'each one counted, once');
    });
  }
  it('hundreds of findings at once: opened, proposed and closed in slices as well', async (t) => {
    await w.all();
    await w.set({ areas: { certs: 'suggest' } });
    for (let k = 0; k < 300; k++) w.cert(`d${k}.example.com`, 'paused', 9);
    assertLoopFree(await maxLag(() => w.look()), 'found', 100, t);
    assertLoopFree(await maxLag(() => w.pass(12)), 'opened', 100, t);
    assert.equal(w.wstore.countOpen(), 300);
    assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM assistant_plans WHERE state = 'open'").get().n, 3);
    const r = await maxLag(() => w.me.get(`${w.W}/observations?limit=200`).expect(200));
    assertLoopFree(r, 'listed', 100, t);
    w.certs.length = 0;
    assertLoopFree(await maxLag(() => w.pass(8)), 'closed', 100, t);
    assert.deepEqual(await w.counts(), { open: 0, done: 0, self: 300, mute: 0 });
  });

  // the way there must not matter: in one go, stopped after every slice, broken in the middle of one, on a clock that lets no
  // slice do more than one entry
  it('nothing twice and nothing lost, however often it is interrupted', async () => {
    const journal = require('../src/services/assistant/watch/journal');
    const engine = require('../src/services/assistant/watch/engine');
    const { performance } = require('node:perf_hooks');
    const TYPES = ['netwatch_new_device', 'gateway_offline', 'gateway_recovered', 'inet_outage', 'gateway_flap_warning', 'something_else', 'autobackup_failed', 'system_start'];
    const start = Date.now();
    const read = (alive, broken = 0) => { let n = 0; return journal.read({ now: w.t, on: w.wset.get().areas, alive, outage: (o) => { n += 1; if (n === broken) throw new Error('broken'); engine.passed({ ...o, name: 'Zuhause' }, w.t); } }); };
    const results = {};
    for (const mode of ['smooth', 'stopped', 'broken', 'slow']) {
      await w.fresh();
      w.t = start;
      await w.set({ areas: { gateways: 'watch', devices: 'watch', internet: 'watch', backups: 'watch' } });
      await w.look();
      w.db.transaction(() => {
        for (let i = 0; i < 3000; i++) {
          const id = w.entry(TYPES[(i * 7 + (i >> 3)) % (i % 50 ? 7 : 8)], { peer_id: w.gateway, count: 1 + (i % 3), minutes: 1 + (i % 9), flap_count: 5 }, { ago: (3000 - i) * 180000 });
          if (i % 11 === 0) w.db.prepare('DELETE FROM activity_log WHERE id = ?').run(id); // holes in the numbers
        }
      })();
      const real = performance.now;
      let clock = 0;
      if (mode !== 'smooth') performance.now = () => (clock += mode === 'slow' ? 1000 : 1);
      try {
        if (mode === 'stopped') for (let i = 0; i < 5000 && w.wset.state().cursor < journal.end(); i++) await read(() => false);
        if (mode === 'broken') for (const n of [1, 3, 2, 7, 1]) { const at = w.wset.state().cursor; await assert.rejects(read(() => true, n), /broken/); assert.ok(w.wset.state().cursor >= at); }
        await read(() => true);
      } finally { performance.now = real; }
      assert.equal(w.wset.state().cursor, journal.end(), mode);
      results[mode] = { events: w.db.prepare("SELECT type, key, at, value FROM assistant_watch_events WHERE type <> 'disk' ORDER BY type, at, value").all(), rows: w.db.prepare("SELECT key, variant, state, count, params, last_at, ended_at FROM assistant_observations WHERE rule = 'internet'").all() };
    }
    assert.ok(results.smooth.events.length > 500 && results.smooth.rows.length === 1 && results.smooth.rows[0].count > 100);
    for (const mode of ['stopped', 'broken', 'slow']) assert.deepEqual(results[mode], results.smooth, mode);
  });
  it('a look that is stopped halfway goes on with the next one', async () => {
    const engine = require('../src/services/assistant/watch/engine');
    await w.set({ areas: { certs: 'watch' } });
    for (let k = 0; k < 40; k++) w.cert(`d${k}.example.com`, 'paused', 9);
    const seen = await w.sources.collect({ now: w.t, areas: w.wset.get().areas, present: () => false });
    const { performance } = require('node:perf_hooks');
    const real = performance.now;
    let clock = 0;
    let n = 0;
    performance.now = () => (clock += 1000);
    try { await engine.judge(seen, { now: w.t, hooks: { withdraw() {}, helped() {} }, alive: () => { n += 1; return n <= 7; } }); } finally { performance.now = real; }
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM assistant_observations').get().n, 7);
    await w.pass(14);
    assert.equal(w.wstore.countOpen(), 40);
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM assistant_observations').get().n, 40);
  });
});

describe('notices', () => {
  beforeEach(() => { w.db.prepare('DELETE FROM api_tokens').run(); w.H.makeDevice(w.adminId); });
  it('a notice of GateControl about one certificate does not silence another', async () => {
    await w.set({ areas: { certs: 'watch' } });
    w.cert('a.example.com', 'paused', 9); w.cert('b.example.com', 'paused', 9);
    require('../src/services/activity').log('tls_renewal_failed', 'x', { severity: 'warning', details: { count: 1, open: 1, items: [{ host: 'a.example.com', state: 'paused' }] } });
    await w.pass(14);
    assert.deepEqual(w.db.prepare('SELECT key, notice FROM assistant_observations ORDER BY key').all(), [{ key: 'cert:a.example.com', notice: 'told' }, { key: 'cert:b.example.com', notice: 'sent' }]);
  });
  it('orders are looked at before a provider is waited for', async () => {
    await w.set({ areas: { gateways: 'watch' }, ai: { gateways: true }, orders: true });
    const run = await w.ask('Bescheid, wenn die Platte des Servers voller als 80 Prozent ist.', [{ name: 'propose_order', args: { template: 'disk_above', gateway: 0, percent: 80 } }]);
    const o = (await w.me.get(`${w.W}/orders/${run.orderId}`)).body.order;
    await w.me.post(`${w.W}/orders/${o.id}/confirm`, { digest: o.digest }).expect(201);
    failed(1, { ai_state: 'none', ai_tries: 0, present: 0 });
    w.disk = 85;
    let told = null;
    w.stub.script('anthropic', () => { told = w.notes('assistant_order_fired').length; return { text: 'Unklar.' }; });
    await w.look();
    assert.equal(told, 1);
  });
  it('a restored backup takes its notices back', async () => {
    await w.set({ areas: { certs: 'watch' } });
    w.cert('a.example.com', 'paused', 9);
    await w.pass(14);
    assert.equal(w.notes('assistant_watch%')[0].revoked_at, null);
    w.watch.afterRestore(w.t);
    assert.ok(w.notes('assistant_watch%')[0].revoked_at);
  });
});

describe('one, several, and a range that is none', () => {
  it('„Je 5 Minuten“, „1 Tag“, „1 Versuch“ — in both languages', () => {
    const wording = require('../src/services/assistant/watch/wording');
    const text = require('../src/services/assistant/plans/text');
    const say = (k, p, lang) => text.render(wording({ k: `assistant.watch.${k}`, p }), lang).text;
    for (const [k, p, de, en] of [
      ['ev.gw_minutes', { min: 5, max: 5 }, 'Je 5 Minuten', '5 minutes each'], ['ev.in_minutes', { min: 1, max: 1 }, 'Je 1 Minute', '1 minute each'], ['ev.gw_minutes', { min: 3, max: 11 }, 'Je 3 bis 11 Minuten', '3 to 11 minutes each'], ['ev.gw_minutes', { min: 1, max: 4 }, 'Je 1 bis 4 Minuten', '1 to 4 minutes each'],
      ['ev.zb_daily', { from: '23:05', to: '23:05' }, 'Jeden Tag etwa um 23:05 Uhr', 'Every day at about 23:05'], ['ev.cert_attempts', { count: 1 }, '1 Versuch gescheitert', '1 try failed'], ['ev.in_day', { count: 1 }, '1 Ausfall in 24 Stunden', '1 outage in 24 hours'], ['ev.in_day', { count: 4 }, '4 Ausfälle in 24 Stunden', '4 outages in 24 hours'],
      ['internet.short.say', { gateway: 'x', minutes: 1 }, '1 Minute, dann ging es wieder.', '1 minute, then it worked again.'],
    ]) { assert.equal(say(k, p, 'de'), de); assert.equal(say(k, p, 'en'), en); }
    assert.match(say('cert.failed.say', { domain: 'x', days: 1 }, 'de'), /^Es gilt nur noch 1 Tag\./);
    assert.match(say('cert.failed.say', { domain: 'x', days: 0 }, 'de'), /^Es läuft heute ab/);
  });
  it('every variant has its text in both languages', () => {
    const de = require('../src/i18n/de.json');
    const en = require('../src/i18n/en.json');
    const mine = (o) => Object.keys(o).filter((k) => /^assistant\.(?:watch|order|report)\./.test(k)).sort();
    assert.deepEqual(mine(de), mine(en));
    const holes = (s) => [...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();
    for (const k of mine(de)) assert.deepEqual(holes(de[k]), holes(en[k]), k);
  });
});
