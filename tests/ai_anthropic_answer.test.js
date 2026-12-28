'use strict';

// Structured answers of the Anthropic adapter (services/ai/providers/anthropic.js):
// structured outputs for models that know them, the forced tool for the others,
// one change of form after a 400, thinking within the length of the answer,
// pictures, refusals and cut answers. Against a local stub that behaves like the
// documentation says (December 2026) — no provider is contacted.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const anthropic = require('../src/services/ai/providers/anthropic');
const efforts = require('../src/services/ai/providers/efforts');
const { testBase } = require('../src/services/ai/providers/http');
const schemaLib = require('../src/services/ai/schema');

const yes = { supported: true };
const no = { supported: false };
const model = (o) => ({ id: 'm', capabilities: {
  structured_outputs: o.format ? yes : no,
  effort: o.effort ? { supported: true, low: yes, medium: yes, high: yes } : { supported: false, low: no, medium: no, high: no },
  thinking: { supported: true, types: { adaptive: o.adaptive ? yes : no, disabled: o.disabled ? yes : no, between_tools: o.between ? yes : no, enabled: no } },
} });
const OLD = model({ disabled: true });                                                  // no structured outputs
const SWITCH = model({ format: true, effort: true, adaptive: true, disabled: true });    // thinking can be switched off
const BETWEEN = model({ format: true, effort: true, adaptive: true, between: true });
const ALWAYS = model({ format: true, effort: true, adaptive: true });                    // thinks always

// What the plugins really send (gatecontrol-plugins, December 2026)
const DOC_KINDS = ['invoice', 'contract', 'notice', 'medical', 'certificate', 'statement', 'insurance', 'warranty', 'other'];
const str = (maxLength, nullable) => ({ type: 'string', maxLength, ...(nullable ? { nullable: true } : {}) });
const DRIVE_DOCUMENT = {
  type: 'object',
  required: ['kind', 'title', 'date', 'sender', 'amount', 'currency', 'folder', 'name', 'deadlines'],
  properties: {
    kind: { type: 'string', enum: DOC_KINDS }, title: str(120, true), date: str(10, true), sender: str(120, true),
    amount: { type: 'number', nullable: true }, currency: str(3, true), folder: { type: 'integer', minimum: 0, maximum: 60, nullable: true }, name: str(120, true),
    deadlines: { type: 'array', maxItems: 5, items: { type: 'object', required: ['kind', 'date', 'label'],
      properties: { kind: { type: 'string', enum: ['payment', 'cancellation', 'objection', 'warranty', 'renewal'] }, date: str(10), label: str(120, true) } } },
  },
};
const DRIVE_TERMS = {
  type: 'object', required: ['terms', 'kind', 'sender', 'year'],
  properties: { terms: { type: 'array', maxItems: 8, items: str(40) }, kind: { type: 'string', enum: DOC_KINDS, nullable: true }, sender: str(80, true),
    year: { type: 'integer', minimum: 1900, maximum: 2200, nullable: true } },
};
const DRIVE_TABLE = {
  type: 'object', required: ['title', 'columns', 'rows', 'total'],
  properties: {
    title: str(80, true),
    columns: { type: 'array', maxItems: 30, items: { type: 'object', required: ['name', 'type'],
      properties: { name: str(80), type: { type: 'string', enum: ['text', 'integer', 'number', 'currency', 'date'] }, currency: str(3, true) } } },
    rows: { type: 'array', maxItems: 500, items: { type: 'array', maxItems: 30, items: str(200) } },
    total: { type: 'object', nullable: true, required: ['label', 'cells'], properties: { label: str(40),
      cells: { type: 'array', maxItems: 30, items: { type: 'object', required: ['column', 'op'], properties: { column: { type: 'integer', minimum: 0, maximum: 29 }, op: { type: 'string', enum: ['sum', 'difference', 'average'] } } } } } },
  },
};
const DRIVE_SCAN = {
  type: 'object', required: ['title', 'blocks'],
  properties: { title: str(80, true), blocks: { type: 'array', maxItems: 300, items: { type: 'object', required: ['type', 'text'],
    properties: { type: { type: 'string', enum: ['heading', 'paragraph', 'bullet', 'check', 'open'] }, text: str(4000), level: { type: 'integer', minimum: 1, maximum: 2, nullable: true }, done: { type: 'boolean', nullable: true } } } } },
};
const MAIL_ASSIST = {
  type: 'object', required: ['summary', 'todos', 'replies'],
  properties: {
    summary: str(400, true),
    todos: { type: 'array', maxItems: 5, items: { type: 'object', required: ['kind', 'text'],
      properties: { kind: { type: 'string', enum: ['question', 'deadline', 'event', 'amount', 'task'] }, text: str(160), date: str(10, true), time: str(5, true), amount: { type: 'number', nullable: true }, currency: str(3, true) } } },
    replies: { type: 'array', maxItems: 3, items: { type: 'object', required: ['label', 'text'], properties: { label: str(40), text: str(1500) } } },
  },
};
const MAIL_CARD = {
  type: 'object', required: ['given', 'family'],
  properties: { given: str(80, true), family: str(80, true), company: str(120, true), title: str(120, true),
    phones: { type: 'array', maxItems: 3, items: { type: 'object', required: ['value'], properties: { value: str(40), type: { type: 'string', enum: ['mobile', 'work', 'fax'] } } } },
    street: str(120, true), postalCode: str(20, true), city: str(80, true) },
};
const MAIL_SORT = { type: 'object', required: ['tab'], properties: { tab: { type: 'string', enum: ['relevant', 'other'] } } };
const SENT = { DRIVE_DOCUMENT, DRIVE_TERMS, DRIVE_TABLE, DRIVE_SCAN, MAIL_ASSIST, MAIL_CARD, MAIL_SORT };

/** A schema as the documentation of structured outputs demands it → problems. */
function problems(s, path = '$', out = []) {
  for (const k of Object.keys(s)) if (!['type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'anyOf', 'description'].includes(k)) out.push(`${path}: ${k}`);
  if (s.anyOf) {
    if (s.type || s.properties || s.enum) out.push(`${path}: anyOf next to a type`);
    s.anyOf.forEach((x, i) => problems(x, `${path}|${i}`, out));
    return out;
  }
  if (s.enum && Array.isArray(s.type)) out.push(`${path}: enum with a list of types`);
  if (s.properties) {
    if (s.additionalProperties !== false) out.push(`${path}: open object`);
    for (const [n, x] of Object.entries(s.properties)) problems(x, `${path}.${n}`, out);
  }
  if (s.items) problems(s.items, `${path}[]`, out);
  return out;
}
/** Properties that count towards the limits of earlier models: [optional ones, ones with a union]. */
function counted(s) {
  let optional = 0; let unions = 0;
  (function walk(x) {
    if (x.anyOf || Array.isArray(x.type)) unions++;
    for (const n of Object.keys(x.properties || {})) { if (!x.required.includes(n)) optional++; walk(x.properties[n]); }
    if (x.items) walk(x.items);
  })(s);
  return [optional, unions];
}

let server;
let calls;
let script;
const bad = (message) => ({ status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message } } });
const NO_FORCE = bad('tool_choice: type "tool" and "any" are not supported for this model.');
const USAGE = { input_tokens: 100, output_tokens: 20 };
const say = (content, stop_reason) => ({ status: 200, body: { content, stop_reason, usage: USAGE } });
const json = (v, stop = 'end_turn') => say([{ type: 'text', text: JSON.stringify(v) }], stop);
const tool = (v, stop = 'tool_use') => say([{ type: 'tool_use', id: 't', name: 'result', input: v }], stop);
const THOUGHT = { type: 'thinking', thinking: '', signature: 'sig' };

const ask = (m, o = {}) => anthropic.complete({ key: 'sk-test-0000', model: 'm', instructions: 'Lies.', parts: [{ type: 'text', label: 'Text', text: 'Hallo' }],
  schema: MAIL_SORT, maxOutputTokens: 30, timeoutMs: 5000, answer: m ? efforts.anthropicAnswer(m) : null, ...o });

before(async () => {
  server = http.createServer((req, res) => {
    const parts = [];
    req.on('data', (c) => parts.push(c));
    req.on('end', () => {
      calls.push(JSON.parse(Buffer.concat(parts).toString('utf8')));
      const a = script.shift() || { status: 500, body: {} };
      res.writeHead(a.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(a.body));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  testBase.anthropic = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { delete testBase.anthropic; await new Promise((r) => server.close(r)); });
beforeEach(() => { calls = []; script = []; anthropic._forget(); });

describe('Anthropic: which form', () => {
  it('reads it from the entry of the model list', () => {
    assert.deepEqual([OLD, SWITCH, BETWEEN, ALWAYS].map(efforts.anthropicAnswer), [
      { format: false, quiet: 'disabled' }, { format: true, quiet: 'disabled' }, { format: true, quiet: 'between_tools' }, { format: true, quiet: 'low' }]);
    assert.equal(efforts.anthropicAnswer(model({ format: true, adaptive: true })).quiet, 'always');
    assert.equal(efforts.anthropicAnswer(model({ format: true })).quiet, null);
    assert.equal(efforts.anthropicAnswer({ id: 'x' }), null);
    assert.equal(efforts.anthropicAnswer({ id: 'x', capabilities: null }), null);
  });

  it('an older model keeps the forced tool, unchanged', async () => {
    for (const m of [OLD, null]) {
      calls = []; script = [tool({ tab: 'other' })];
      const r = await ask(m);
      assert.deepEqual(r, { text: '{"tab":"other"}', finish: 'stop', usage: { inputTokens: 100, outputTokens: 20 }, costUsd: null });
      assert.deepEqual(calls, [{ model: 'm', max_tokens: 30, system: 'Lies.', messages: [{ role: 'user', content: [{ type: 'text', text: 'Text:\nHallo' }] }],
        tools: [{ name: 'result', description: 'Return the result.', input_schema: schemaLib.plain(MAIL_SORT) }], tool_choice: { type: 'tool', name: 'result' } }]);
    }
  });

  it('a newer model gets the format, thinking off or short', async () => {
    const body = async (m) => { calls = []; script = [json({ tab: 'other' })]; assert.equal((await ask(m)).text, '{"tab":"other"}'); assert.equal(calls.length, 1); return calls[0]; };
    const format = { type: 'json_schema', schema: { type: 'object', properties: { tab: { type: 'string', enum: ['relevant', 'other'] } }, required: ['tab'], additionalProperties: false } };
    let b = await body(SWITCH);
    assert.equal(b.tools, undefined);
    assert.equal(b.tool_choice, undefined);
    assert.deepEqual([b.output_config, b.thinking, b.max_tokens], [{ format }, { type: 'disabled' }, 30]);
    b = await body(BETWEEN);
    assert.deepEqual([b.output_config, b.thinking, b.max_tokens], [{ format }, { type: 'between_tools' }, 30]);
    b = await body(ALWAYS);
    assert.deepEqual([b.output_config, b.thinking, b.max_tokens], [{ format, effort: 'low' }, undefined, 30 + anthropic.THINKING_ROOM]);
  });

  it('a request without a schema stays as it was', async () => {
    script = [say([THOUGHT, { type: 'text', text: 'Kurz.' }], 'end_turn')];
    assert.equal((await ask(ALWAYS, { schema: null })).text, 'Kurz.');
    assert.deepEqual(Object.keys(calls[0]).sort(), ['max_tokens', 'messages', 'model', 'system']);
    assert.equal(calls[0].max_tokens, 30);
  });
});

describe('Anthropic: a refused form', () => {
  it('forced tool refused: the format once, remembered for the model', async () => {
    script = [NO_FORCE, json({ tab: 'other' }), json({ tab: 'relevant' })];
    const before400 = anthropic.outputLimit({ model: 'm', schema: MAIL_SORT, maxOutputTokens: 30, answer: null });
    const r = await ask(null);
    assert.deepEqual([r.text, r.usage], ['{"tab":"other"}', { inputTokens: 100, outputTokens: 20 }], 'only the answered request counts');
    assert.equal(calls.length, 2);
    assert.equal(calls[1].tool_choice, undefined);
    assert.equal(calls[1].output_config.effort, 'low');
    assert.equal(calls[1].max_tokens, 30 + anthropic.THINKING_ROOM);
    assert.equal((await ask(null)).text, '{"tab":"relevant"}');
    assert.equal(calls.length, 3, 'no second refusal');
    assert.equal(before400, 30);
    assert.equal(anthropic.outputLimit({ model: 'm', schema: MAIL_SORT, maxOutputTokens: 30, answer: null }), 30 + anthropic.THINKING_ROOM);
    script = [tool({ tab: 'other' })];
    await ask(null, { model: 'other-model' });
    assert.ok(calls[3].tool_choice, 'another model is asked as before');
  });

  it('format refused: a free tool call once, thinking still off', async () => {
    script = [bad('Schema is too complex for compilation.'), tool({ tab: 'other' })];
    assert.equal((await ask(SWITCH)).text, '{"tab":"other"}');
    assert.equal(calls.length, 2);
    assert.deepEqual([calls[1].tool_choice, calls[1].output_config, calls[1].thinking, calls[1].max_tokens], [{ type: 'auto' }, undefined, { type: 'disabled' }, 30]);
    assert.match(calls[1].system, /^Lies\.\n\nReturn the result by calling the tool "result"/);
    // the model answers with text instead of the call
    script = [bad('output_config.format: invalid schema'), json({ tab: 'other' })];
    assert.equal((await ask(ALWAYS)).text, '{"tab":"other"}');
    assert.deepEqual(calls[3].output_config, { effort: 'low' });
  });

  it('thinking refused: without the parameter, with room', async () => {
    script = [bad('"thinking.type.disabled" is not supported for this model.'), tool({ tab: 'other' })];
    await ask(SWITCH);
    assert.equal(calls[1].thinking, undefined);
    assert.equal(calls[1].max_tokens, 30 + anthropic.THINKING_ROOM);
  });

  it('never a third request, and no second one for other failures', async () => {
    script = [NO_FORCE, bad('output_config.format.schema: too complex'), json({ tab: 'other' })];
    await assert.rejects(ask(null), (e) => e.kind === 'client' && e.status === 400);
    assert.equal(calls.length, 2);
    for (const [m, first] of [[null, bad('Your credit balance is too low')], [SWITCH, bad('messages.0.content.1.image: could not process image')], [SWITCH, { status: 429, body: {} }], [null, { status: 500, body: {} }]]) {
      calls = []; anthropic._forget(); script = [first, json({ tab: 'other' })];
      await assert.rejects(ask(m));
      assert.equal(calls.length, 1);
    }
  });
});

describe('Anthropic: reading the answer', () => {
  it('thinking blocks before the answer', async () => {
    script = [say([THOUGHT, { type: 'redacted_thinking', data: 'x' }, { type: 'text', text: '{"tab":"other"}' }], 'end_turn')];
    assert.equal((await ask(ALWAYS)).text, '{"tab":"other"}');
  });

  it('pictures go along in both forms', async () => {
    const parts = [{ type: 'image', mime: 'image/jpeg', data: 'QUJD' }, { type: 'text', label: null, text: 'Was ist das?' }];
    script = [tool({ tab: 'other' }), json({ tab: 'other' }), NO_FORCE, json({ tab: 'other' })];
    await ask(OLD, { parts });
    await ask(ALWAYS, { parts });
    await ask(null, { parts });
    assert.equal(calls.length, 4);
    for (const c of calls) assert.deepEqual(c.messages[0].content, [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' } }, { type: 'text', text: 'Was ist das?' }]);
  });

  it('refusal, cut answer, schema not held: with their usage, nothing half counts', async () => {
    const usage = { inputTokens: 100, outputTokens: 20 };
    for (const content of [[], [{ type: 'text', text: 'Das geht nicht.' }]]) {
      script = [say(content, 'refusal')];
      const r = await ask(ALWAYS);
      assert.deepEqual([r.finish, r.usage], ['refused', usage]);
    }
    script = [say([THOUGHT], 'max_tokens')];
    let r = await ask(ALWAYS);
    assert.deepEqual([r.text, r.finish, r.usage], ['', 'length', usage]);
    script = [say([], 'max_tokens')];
    assert.equal((await ask(ALWAYS)).finish, 'length');
    script = [tool({ tab: 'other' }, 'max_tokens')];
    r = await ask(OLD);
    assert.deepEqual([r.text, r.finish], ['', 'length'], 'a cut call can look complete');
    script = [say([{ type: 'text', text: '{"tab":"other"}' }], 'schema_enforcement_failed')];
    r = await ask(ALWAYS);
    assert.deepEqual([r.text, r.finish, r.usage], ['', 'stop', usage]);
    script = [say([], 'end_turn')];
    await assert.rejects(ask(ALWAYS), (e) => e.kind === 'invalid');
  });
});

describe('Anthropic: the schemas of Drive and Mail', () => {
  it('keep to the rules and limits of structured outputs', () => {
    for (const [name, s] of Object.entries(SENT)) {
      schemaLib.check(s);
      const c = schemaLib.closed(s);
      assert.deepEqual(problems(c), [], name);
      const [optional, unions] = counted(c);
      assert.equal(optional, 0, name);
      assert.ok(unions <= 16, `${name}: ${unions} unions`);
    }
  });

  it('limits move into the description, an enum that may be null is a branch', () => {
    const c = schemaLib.closed(DRIVE_TERMS).properties;
    assert.deepEqual(c.kind, { anyOf: [{ type: 'string', enum: DOC_KINDS }, { type: 'null' }] });
    assert.deepEqual(c.year, { type: ['integer', 'null'], description: '(at least 1900, at most 2200)' });
    assert.deepEqual(c.terms, { type: 'array', description: '(entries at most: 8)', items: { type: 'string', description: '(characters at most: 40)' } });
    assert.deepEqual(schemaLib.closed({ type: 'object', properties: { a: { type: 'string', description: 'Name', maxLength: 5 } } }).properties.a, { type: ['string', 'null'], description: 'Name (characters at most: 5)' });
  });

  it('optional properties sent as null are dropped again', () => {
    const v = schemaLib.validate(MAIL_CARD, { given: 'A', family: null, company: null, title: null, phones: [{ value: '1', type: null }], street: null, postalCode: null, city: null });
    assert.equal(v.ok, true, v.errors.join());
    assert.deepEqual(v.value.phones, [{ value: '1' }]);
  });
});
