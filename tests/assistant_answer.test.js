'use strict';

// KI-Assistent: a question that cost money ends with an answer (docs/feature-ki-assistent.md "Ablauf eines Laufs").
// The provider is made up (helpers/aiChatStub.js), the handbook of the plugin „Fernzugriff“ is a short one of its kind.

process.env.GC_DEFAULT_LANGUAGE = 'de';
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setup, teardown, getCsrf } = require('./helpers/setup');
const stubLib = require('./helpers/aiChatStub');

const A = '/api/v1/assistant';
let agent, csrf, stub, ai, assistant, db, registry, listWas, codeWas, constants, dir;
const post = (url, b) => agent.post(url).set('X-CSRF-Token', csrf).send(b || {});
const put = (url, b) => agent.put(url).set('X-CSRF-Token', csrf).send(b);

async function settled(id) {
  for (let i = 0; i < 400; i++) {
    const r = (await agent.get(`${A}/runs/${id}`).expect(200)).body.run;
    if (r.state !== 'running') return r;
    await new Promise((x) => { setTimeout(x, 10); });
  }
  throw new Error('run did not end');
}
const ask = async (question, extra) => settled((await post(`${A}/runs`, { question, ...extra }).expect(202)).body.run.id);
const again = async (run) => settled((await post(`${A}/runs/${run.id}/retry`).expect(202)).body.run.id);
const use = (provider, model, more) => put(`${A}/settings`, { enabled: true, provider, model, ...more }).expect(200);
const sent = async (run) => (await agent.get(`${A}/runs/${run.id}/sent`).expect(200)).body;
const said = (run) => run.answer && run.answer.text;

// An answer without a word: only thinking, or nothing at all
const SILENT = {
  anthropic: { raw: { content: [{ type: 'thinking', thinking: '', signature: 'sig-silent' }], stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 90 } } },
  openai: { raw: { status: 'completed', error: null, output: [{ type: 'reasoning', id: 'rs_silent', summary: [], encrypted_content: 'sig-silent' }], usage: { input_tokens: 1000, output_tokens: 90 } } },
  gemini: { raw: { candidates: [{ content: { role: 'model', parts: [{ text: 'nur gedacht', thought: true, thoughtSignature: 'sig-silent' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 0, thoughtsTokenCount: 90 } } },
  openrouter: { raw: { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: null, reasoning_details: [{ type: 'reasoning.encrypted', data: 'sig-silent' }] } }], usage: { prompt_tokens: 1000, completion_tokens: 90, cost: 0.002 } } },
};
const NOTHING = { raw: { content: [], stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 3 } } };
const PROVIDERS = [['anthropic', 'model-b'], ['openai', 'gpt-9'], ['gemini', 'gemini-3.6-flash-x'], ['openrouter', 'vendor/model-r']];
const choice = { anthropic: (b) => b.tool_choice.type, openai: (b) => b.tool_choice, gemini: (b) => b.toolConfig.functionCallingConfig.mode.toLowerCase(), openrouter: (b) => b.tool_choice };
const list = { anthropic: (b) => b.messages, openai: (b) => b.input, gemini: (b) => b.contents, openrouter: (b) => b.messages.slice(1) };

const HANDBOOK = `# Fernzugriff – Handbuch

## Was das Plugin kann {#was-das-plugin-kann}

Geräte im Browser bedienen: Windows, Linux und das Handy.

### Linux-Gerät mit Agent {#agent-code}

1. **Gerät hinzufügen › „Linux-Gerät mit Agent“ › Weiter.**
2. **„Code erzeugen“**: rechts stehen der Code und der fertige Befehl zum Kopieren.

\`\`\`
sudo gatecontrol-agent enroll https://gate.example.org 4C2E-8A17 --name nas-keller
\`\`\`

#### Danach {#danach}

Der Status zeigt vier Schritte, siehe [Linux-Geräte](#linux).

### Linux-Geräte {#linux}

Ein Linux-Rechner (Debian, Ubuntu) meldet sich über den Dienst **gatecontrol-agent** an.

1. Paket installieren: \`sudo apt install ./gatecontrol-agent_amd64.deb\`
2. Einen Code erzeugen – als Administrator unter **Fernzugriff › Geräte › Gerät hinzufügen › „Linux-Gerät mit Agent“**, siehe [Linux-Gerät mit Agent](#agent-code).
3. Freigeben: \`sudo gatecontrol-agent share ssh --as <konto> --tmux\`

## Neu in 1.0.0 {#neu}

- Linux-Gerät mit Agent.
`;

before(async () => {
  ({ agent } = await setup());
  csrf = getCsrf();
  stub = await stubLib.start();
  ai = require('../src/services/ai');
  assistant = require('../src/services/assistant');
  registry = require('../src/services/plugins/registry');
  constants = require('../src/services/plugins/constants');
  db = require('../src/db/connection').getDb();
  for (const [p] of PROVIDERS) { ai._testBase[p] = `${stub.base}/${p}`; await put(`/api/v1/ai/providers/${p}`, { key: `key-${p}-SECRET-123456` }).expect(200); }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-hb-'));
  fs.writeFileSync(path.join(dir, 'HANDBUCH.md'), HANDBOOK);
  listWas = registry.list;
  codeWas = constants.codeDir;
  constants.codeDir = () => dir;
  registry.list = () => [{ id: 'gatecontrol-remote', name: 'Fernzugriff', version: '1.10.0', status: 'running', signature: 'trusted', manifest: { name: 'Fernzugriff', handbook: { de: 'HANDBUCH.md' } } }];
});
after(() => { registry.list = listWas; constants.codeDir = codeWas; fs.rmSync(dir, { recursive: true, force: true }); stub.server.close(); assistant.stop(); teardown(); });
beforeEach(() => { stub.reset(); assistant._resetForTest(); });

const LOOK = { calls: [{ name: 'gateways_list' }] };

describe('a round without a word', () => {
  for (const [provider, model] of PROVIDERS) {
    it(`${provider}: is asked once more, without tools and without the silent turn, and the answer counts`, async () => {
      await use(provider, model);
      stub.script(provider, LOOK, SILENT[provider], { text: 'Hier ist die Antwort.' });
      const run = await ask('Ist alles da?');
      assert.equal(run.state, 'done', JSON.stringify(run.error));
      assert.equal(said(run), 'Hier ist die Antwort.');
      assert.equal(stub.calls.length, 3);
      const [, second, third] = stub.calls.map((c) => c.body);
      assert.deepEqual([choice[provider](second), choice[provider](third)], ['auto', 'none']);
      // only appended to: what stood there before is unchanged, the silent turn is left out
      const bare = (x) => JSON.parse(JSON.stringify(x, (k, v) => (k === 'cache_control' ? undefined : v)));
      const was = bare(list[provider](second));
      const now = bare(list[provider](third));
      assert.deepEqual(now.slice(0, was.length), was);
      assert.equal(now.length, was.length + 1);
      assert.equal(now.at(-1).role, 'user');
      assert.match(JSON.stringify(now.at(-1)), /Hinweis von GateControl/);
      assert.ok(!stub.wire().includes('sig-silent'));
      const s = await sent(run);
      assert.equal(s.parts.at(-1).role, 'reminder');
      assert.deepEqual(s.requests.map((r) => r.outcome), ['ok', 'ok', 'ok']);
    });
  }

  it('an empty list of blocks is an answer without a word, no broken provider; every round is counted', async () => {
    await use('anthropic', 'model-b');
    stub.script('anthropic', NOTHING, { text: 'Doch noch.' });
    const n = db.prepare('SELECT COUNT(*) AS n FROM ai_requests').get().n;
    assert.equal(said(await ask('Hallo?')), 'Doch noch.');
    assert.deepEqual(db.prepare('SELECT outcome, output_tokens, estimated FROM ai_requests ORDER BY id DESC LIMIT 2').all().map((r) => [r.outcome, r.output_tokens]), [['ok', 100], ['ok', 3]]);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ai_requests').get().n, n + 2);
  });

  it('asks again exactly once; then says so and shows what was found', async () => {
    await use('anthropic', 'model-b');
    stub.script('anthropic', { text: 'Das Gateway fehlt offenbar. [Q1]', calls: [{ name: 'gateways_list' }, { name: 'handbook_read', args: { book: 'guide', section: '05.zigbee-diagnose' } }] }, SILENT.anthropic, NOTHING, { text: 'zu spät' });
    const run = await ask('Und jetzt?');
    assert.deepEqual([run.state, run.error.code, run.error.retryable, run.answer], ['failed', 'answer_empty', true, null]);
    assert.equal(stub.calls.length, 3);
    assert.equal(run.lookups, 2);
    assert.match(run.findings.text, /Das Gateway fehlt offenbar/);
    assert.deepEqual(run.findings.sources.map((x) => [x.n, x.kind]), [[1, 'tool'], [2, 'handbook']]);
  });

  it('nothing found, nothing claimed', async () => {
    await use('anthropic', 'model-b');
    stub.script('anthropic', NOTHING, NOTHING);
    const run = await ask('Und?');
    assert.deepEqual([run.error.code, run.findings], ['answer_empty', null]);
  });

  it('a provider that refuses the reminder: the honest message, not „request rejected“', async () => {
    await use('anthropic', 'model-b');
    stub.script('anthropic', LOOK, NOTHING, { status: 400 });
    assert.equal((await ask('Und?')).error.code, 'answer_empty');
    stub.script('anthropic', LOOK, NOTHING, { status: 503 });
    assert.equal((await ask('Und?')).error.code, 'provider_unavailable');
  });

  it('all the room went into thinking: once more with less depth', async () => {
    await use('anthropic', 'model-b', { effort: 'high' });
    stub.script('anthropic', { stop: 'max_tokens' }, { text: 'Kurz.' });
    const run = await ask('Schwierig?');
    assert.equal(said(run), 'Kurz.');
    assert.deepEqual(stub.calls.map((c) => c.body.output_config.effort), ['high', 'low']);
    assert.deepEqual((await sent(run)).requests.map((r) => r.effort), ['high', 'low']);
    stub.script('anthropic', { stop: 'max_tokens' }, { stop: 'max_tokens' });
    assert.equal((await ask('Schwierig?')).error.code, 'answer_cut');
    await use('anthropic', 'model-b', { effort: 'medium' });
  });

  it('no money left for the reminder: said as that, and not sent', async () => {
    await use('anthropic', 'model-b');
    stub.script('anthropic', LOOK, () => { db.prepare("INSERT INTO settings (key, value) VALUES ('assistant.limit_cents', '0') ON CONFLICT(key) DO UPDATE SET value = '0'").run(); return SILENT.anthropic; });
    const run = await ask('Und?');
    assert.equal(run.error.code, 'budget');
    assert.equal(stub.calls.length, 2);
    await put(`${A}/settings`, { limitCents: 2000 }).expect(200);
  });
});

describe('how often it looks', () => {
  const hints = () => stub.calls.map((c) => { const m = c.body.messages.at(-1).content.at(-1); return m.type === 'tool_result' ? m.content : ''; });

  it('says how many calls are left, inside the result; the round after the last one still has its cache', async () => {
    await use('anthropic', 'model-b');
    const max = assistant.MAX_STEPS;
    stub.script('anthropic', ...Array(max / 2).fill({ calls: [{ name: 'gateways_list' }, { name: 'gateways_list' }] }), { text: 'Das habe ich.' });
    const run = await ask('Alles?');
    assert.equal(said(run), 'Das habe ich.');
    assert.equal(run.lookups, max);
    const h = hints();
    assert.doesNotMatch(h[1], /Hinweis von GateControl/);
    assert.match(h.at(-3), /<\/daten>[\s\S]*Hinweis von GateControl: Noch 4 Aufrufe/);
    assert.match(h.at(-1), /Hinweis von GateControl: Nachsehen geht nicht mehr/);
    assert.deepEqual([...new Set(stub.calls.map((c) => c.body.tool_choice.type))], ['auto'], 'another tool_choice would throw the cache away');
    // text after a tool result makes a model end its turn: there is none
    assert.ok(stub.calls.slice(1).every((c) => c.body.messages.at(-1).content.every((b) => b.type === 'tool_result')));
  });

  it('a model that never stops ends as well: refused once, then no tools', async () => {
    await use('anthropic', 'model-b');
    stub.script('anthropic', ...Array(40).fill((b) => (b.tool_choice.type === 'none' ? { text: 'Gut.' } : { calls: Array(5).fill({ name: 'gateways_list' }) })));
    const run = await ask('Alles?');
    assert.deepEqual([said(run), run.lookups, run.steps.length], ['Gut.', assistant.MAX_STEPS, assistant.MAX_STEPS]);
    assert.deepEqual(stub.calls.map((c) => c.body.tool_choice.type), ['auto', 'auto', 'auto', 'auto', 'auto', 'none']);
  });

  it('little time left: no more tools, the answer comes', async () => {
    await use('anthropic', 'model-b');
    const was = assistant.TIMES.runMs;
    assistant.TIMES.runMs = assistant.TIMES.answerMs - 1000;
    try {
      stub.script('anthropic', LOOK, (b) => (b.tool_choice.type === 'none' ? { text: 'Rechtzeitig.' } : LOOK));
      assert.equal(said(await ask('Schnell?')), 'Rechtzeitig.');
    } finally { assistant.TIMES.runMs = was; }
  });

  it('a plan and an order can still be laid out after the last look, but not without end', async () => {
    await use('anthropic', 'model-b');
    const plans = require('../src/services/assistant/plans');
    const was = [plans.tool, plans.propose, plans.accepted, plans.said];
    let made = 0;
    plans.tool = () => ({ name: 'propose_plan', description: 'x', input: { type: 'object', properties: {} } });
    plans.propose = async () => { made += 1; return { plan: { id: `plan_${made}` } }; };
    plans.accepted = () => 'Vorgelegt.';
    plans.said = () => 'x';
    try {
      const all = { calls: Array(assistant.MAX_STEPS).fill({ name: 'gateways_list' }) };
      stub.script('anthropic', all, { text: 'Der Plan legt eine Sicherung an.', calls: [{ name: 'propose_plan' }] }, SILENT.anthropic);
      let run = await ask('Mach eine Sicherung.');
      assert.deepEqual([made, run.planId, run.lookups], [1, 'plan_1', assistant.MAX_STEPS]);
      assert.match(hints()[1], /propose_plan/);
      assert.equal(said(run), 'Der Plan legt eine Sicherung an.', 'what came with the plan is the answer');
      assert.equal(stub.calls.length, 3);
      // not a word at all: the server says that there is a plan
      stub.reset();
      stub.script('anthropic', { calls: [{ name: 'propose_plan' }] }, NOTHING, NOTHING);
      run = await ask('Noch eine.');
      assert.equal(run.state, 'done');
      assert.match(said(run), /Vorschlag/);
      stub.reset();
      stub.script('anthropic', ...Array(40).fill((b) => (b.tool_choice.type === 'none' ? { text: 'Gut.' } : { calls: [{ name: 'propose_plan' }] })));
      run = await ask('Immer weiter.');
      assert.equal(said(run), 'Gut.');
      assert.ok(stub.calls.length <= 6, String(stub.calls.length));
    } finally { [plans.tool, plans.propose, plans.accepted, plans.said] = was; }
  });
});

describe('„Noch einmal versuchen“ goes on with what is there', () => {
  const failing = async (question = 'Ist alles da?') => {
    stub.script('anthropic', { calls: [{ name: 'gateways_list' }, { name: 'handbook_read', args: { book: 'guide', section: '05.zigbee-diagnose' } }] }, { status: 503 });
    const run = await ask(question);
    assert.equal(run.error.code, 'provider_unavailable');
    stub.reset();
    return run;
  };

  it('the results go along as they were sent, marked as data, with their sources and times', async () => {
    await use('anthropic', 'model-b');
    const first = await failing();
    const before1 = (await sent(first)).parts.filter((p) => p.role === 'tool_result').map((p) => p.text);
    stub.script('anthropic', { text: 'Es fehlt nichts. [Q1] So geht es. [Q2]' });
    const run = await again(first);
    assert.equal(run.state, 'done', JSON.stringify(run.error));
    assert.equal(stub.calls.length, 1);
    const wire = JSON.stringify(stub.calls[0].body.messages);
    for (const t of before1) assert.ok(wire.includes(JSON.stringify(t).slice(1, -1)), t.slice(0, 60));
    assert.deepEqual([run.lookups, run.steps.length, run.steps[0].tool], [0, 1, 'earlier']);
    assert.match(run.steps[0].label, /2/);
    assert.deepEqual(run.answer.sources.map((s) => s.kind), ['tool', 'handbook']);
    assert.equal((await sent(run)).parts.at(-2).role, 'earlier');
    assert.equal(run.retryOf, first.id);
  });

  it('a new source gets a new number; a second retry still has the first results', async () => {
    await use('anthropic', 'model-b');
    const first = await failing();
    stub.script('anthropic', { calls: [{ name: 'plugins_status' }] }, { status: 503 });
    const second = await again(first);
    assert.match(JSON.stringify(stub.calls[1].body.messages.at(-1)), /\[Q3\]/);
    stub.reset();
    stub.script('anthropic', { text: 'Gut. [Q1] [Q3]' });
    const third = await again(second);
    assert.match(third.steps[0].label, /3/);
    assert.equal(third.answer.sources.length, 2);
  });

  it('old results, areas that are off and changed names are looked up anew', async () => {
    await use('anthropic', 'model-b');
    const earlier = async (run) => { stub.script('anthropic', { text: 'Gut.' }); await again(run); return JSON.stringify(stub.calls.at(-1).body.messages); };
    let first = await failing();
    const was = assistant.TIMES.freshMs;
    assistant.TIMES.freshMs = -1;
    try { assert.doesNotMatch(await earlier(first), /Ergebnis von/); } finally { assistant.TIMES.freshMs = was; }

    first = await failing();
    await put(`${A}/settings`, { areas: { gateways: false } }).expect(200);
    let w = await earlier(first);
    await put(`${A}/settings`, { areas: { gateways: true } }).expect(200);
    assert.doesNotMatch(w, /Ergebnis von gateways_list/);
    assert.match(w, /Ergebnis von handbook_read/);

    first = await failing();
    await put(`${A}/settings`, { replaceDeviceNames: true }).expect(200);
    w = await earlier(first);
    await put(`${A}/settings`, { replaceDeviceNames: false }).expect(200);
    assert.doesNotMatch(w, /Ergebnis von/);

    first = await failing();
    await use('openai', 'gpt-9');
    stub.script('openai', { text: 'Gut.' });
    await again(first);
    assert.doesNotMatch(JSON.stringify(stub.calls.at(-1).body.input), /Ergebnis von/, 'another provider gets no results of the one before');
    await use('anthropic', 'model-b');

    first = await failing();
    db.prepare("INSERT INTO domains (domain) VALUES ('neu.example')").run();
    assert.doesNotMatch(await earlier(first), /Ergebnis von/, 'a domain that was not known then');
    db.prepare("DELETE FROM domains WHERE domain = 'neu.example'").run();
  });

  it('what others wrote stays marked as such', async () => {
    await use('anthropic', 'model-b');
    const first = await failing();
    stub.script('anthropic', { text: 'Gut.' });
    const run = await again(first);
    const t = (id) => db.prepare('SELECT tainted FROM assistant_runs WHERE id = ?').get(id).tainted;
    assert.deepEqual([t(first.id), t(run.id)], [1, 1]);
  });
});

describe('anchors of headings are no text', () => {
  it('not in the contents, the hits, the section, the label, the source or on the wire; old links still open', async () => {
    await use('anthropic', 'model-b');
    const get = async (u) => (await agent.get(`${A}/handbook${u}`).expect(200)).body;
    const all = [await get(''), await get(`/search?q=${encodeURIComponent('Linux-Gerät mit Agent')}`)];
    const hit = all[1].results.find((r) => r.title === 'Linux-Gerät mit Agent');
    assert.equal(hit.section, 'h.agent-code');
    all.push(await get(`/section?book=plugin:gatecontrol-remote&section=${hit.section}`));
    assert.equal(all[2].section.next.title, 'Linux-Geräte');
    assert.match(all[2].section.html, /sudo gatecontrol-agent enroll/);
    const old = await get(`/section?book=plugin:gatecontrol-remote&section=${encodeURIComponent('h.linux-gerät-mit-agent-agent-code')}`);
    assert.equal(old.section.title, 'Linux-Gerät mit Agent', 'an answer from before the change');
    stub.script('anthropic', { calls: [{ name: 'handbook_search', args: { query: 'Linux Agent' } }, { name: 'handbook_read', args: { book: 'plugin:gatecontrol-remote', section: 'h.was-das-plugin-kann' } }] }, { text: 'So. [Q1]' });
    const run = await ask('Agent?');
    assert.equal(run.steps[1].label, 'Handbuch, Fernzugriff: Was das Plugin kann');
    assert.doesNotMatch(JSON.stringify([all, run]) + stub.wire(), /\{#/);
    assert.match(stub.wire(), /Der Status zeigt vier Schritte/, 'a section is read with those below it');
  });
});

describe('the question of the first real use', () => {
  const QUESTION = 'Ich habe einen neuen Debian-Server im Heimnetz unter 192.168.77.20, er soll unter server.example.net erreichbar sein und über den Fernzugriff. Kannst du dort den Linux-Agent einrichten? https://github.com/example/linux-agent';

  it('the first search finds both parts', () => {
    const hb = require('../src/services/assistant/handbook');
    const first = (q, n) => hb.search(q, 'de', { limit: n }).map((r) => r.section);
    for (const q of ['Linux-Agent einrichten', 'Linux-Agent Debian Fernzugriff einrichten', 'Fernzugriff Linux Server hinzufügen', 'Linux Agent installieren', 'gatecontrol-agent Debian']) {
      const r = first(q, 3);
      assert.ok(r.includes('h.agent-code') || r.includes('h.linux'), `${q}: ${r}`);
    }
    for (const q of ['Host anlegen', 'neuer Host Domain Weiterleitung anlegen', 'Server im Heimnetz unter Domain erreichbar machen', 'Weiterleitung anlegen Domain Gerät im Heimnetz', 'Route anlegen', 'Gerät unter Domain erreichbar']) {
      assert.equal(first(q, 1)[0], '05.host-anlegen-ein-gerät-im-heimnetz-unter-einer-domain-erreichbar-machen', q);
    }
    const en = hb.search('create host domain device home network', 'en', { limit: 1 })[0];
    assert.match(en.title, /^Create a host/);
  });

  it('eight looks as then, a silent round, and still the steps there are today, with their sources', async () => {
    await use('anthropic', 'model-b');
    const host = '05.host-anlegen-ein-gerät-im-heimnetz-unter-einer-domain-erreichbar-machen';
    const text = ['**Einrichten kann ich das nicht für dich, aber so geht es.**', '', '1. „Domains / Routen“ › „Neuer Host“: Name und LAN-Adresse eintragen, dann „Host anlegen“. [Q3]',
      '2. Im Fernzugriff „Gerät hinzufügen“ › „Linux-Gerät mit Agent“ › „Code erzeugen“. [Q4]', '3. Am Server die Befehle aus der Quelle ausführen. [Q4] https://boese.example/x', '', 'ZIEL: routes'].join('\n');
    const search = (query) => ({ name: 'handbook_search', args: { query } });
    stub.script('anthropic', { calls: [search('Linux-Agent einrichten'), search('Host anlegen Domain')] }, { calls: [{ name: 'gateways_list' }, { name: 'routes_and_certificates' }] },
      { calls: [search('Fernzugriff Linux'), { name: 'handbook_read', args: { book: 'guide', section: host } }] },
      { calls: [{ name: 'handbook_read', args: { book: 'plugin:gatecontrol-remote', section: 'h.agent-code' } }, { name: 'plugins_status' }] }, SILENT.anthropic, { text });
    const run = await ask(QUESTION);
    assert.equal(run.state, 'done', JSON.stringify(run.error));
    assert.equal(run.lookups, 8);
    const steps = run.answer.blocks.find((b) => b.type === 'ol').items.map((i) => i.map((x) => x.text || '').join(''));
    assert.match(steps[0], /Host anlegen/);
    assert.match(steps[1], /Linux-Gerät mit Agent.*Code erzeugen/);
    assert.match(steps[2], /Befehle/);
    assert.deepEqual(run.answer.sources.map((s) => s.handbook && s.handbook.section), [host, 'h.agent-code']);
    assert.equal(run.answer.targets[0].href, '/routes');
    // links of the model never survive; the commands stand in the section the source opens, word for word
    assert.doesNotMatch(run.answer.text, /boese/);
    const s = (await agent.get(`${A}/handbook/section?book=plugin:gatecontrol-remote&section=h.agent-code`).expect(200)).body.section;
    assert.match(s.html, /<pre[^>]*>[\s\S]*sudo gatecontrol-agent enroll https:\/\/gate\.example\.org 4C2E-8A17 --name nas-keller/);
    assert.doesNotMatch(stub.wire(), /192\.168\.77\.20|server\.example\.net/, 'the address and the domain of the question stay here');
    assert.match(stub.calls[0].body.system[0].text, /Befehle/);
  });
});
