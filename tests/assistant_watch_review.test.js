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
    assert.deepEqual(o.values.map((v) => [v.field, v.label, v.text, v.by]), [['minutes', 'Dauer', '777 Minuten', 'assistant'], ['night', 'Ruhezeit', 'auch in der Ruhezeit', 'person']]);
    assert.deepEqual(o.warnings.map((x) => [x.code, x.field]), [['target_not_named', 'target'], ['assistant_value', 'minutes']]);
    assert.equal(o.tainted, true);
    assert.match(o.taintedText.text, /Auftrag zu deiner Bitte/);
  });
  it('is quiet when the person said it, in whatever words', async () => {
    for (const [q, args] of [['Sag Bescheid, wenn Werkstatt länger als eine Stunde weg ist.', { minutes: 60 }], ['Meld dich, wenn die Werkstatt 90 Minuten offline ist', { minutes: 90 }], ['Bescheid, wenn Werkstatt länger als eine halbe Stunde weg ist', { minutes: 30 }], ['Tell me when Werkstatt is gone for two hours', { minutes: 120 }], ['Bescheid, wenn Werkstatt einen Tag weg ist', { minutes: 1440 }]]) {
      const o = await order(q, { template: 'gateway_away', gateway: second, ...args });
      assert.deepEqual([o.warnings, o.tainted, o.taintedText], [[], false, null], q);
    }
    for (const [q, args] of [['Sieh jeden Montag um 7:40 nach, ob alle Sicherungen da sind.', { day: 1, time: '07:40', days: 7 }], ['Prüfe täglich um 8 Uhr die Sicherungen der letzten 3 Tage', { day: 7, time: '08:00', days: 3 }]]) assert.deepEqual((await order(q, { template: 'backup_check', ...args })).warnings, [], q);
    assert.deepEqual((await order('Bescheid, wenn das Internet bei Werkstatt mehr als dreimal am Tag ausfällt', { template: 'internet_count', gateway: second, count: 3 })).warnings, []);
    assert.deepEqual((await order('Prüfe am Montag die Sicherungen', { template: 'backup_check', day: 2, time: '04:00', days: 30 })).warnings.map((x) => x.field), ['day', 'time', 'days']);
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
