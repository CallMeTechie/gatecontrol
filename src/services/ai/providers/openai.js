'use strict';

// OpenAI (api.openai.com): chat completions, structured answers as a strict
// JSON schema response format, pictures as data URLs. The model list has no
// capabilities: those come from the provider table (index.js).
//
// chat() — the assistant (services/ai/chat.js) — uses the Responses API: newer
// models take function calls only there. Stateless (store: false): every
// output item goes back unchanged, the encrypted reasoning items included.

const { requestJson, readChat, count, base, textOf, ProviderError } = require('./http');
const schemaLib = require('../schema');
const efforts = require('./efforts');

const HOST = 'https://api.openai.com';
// Models of the list that cannot answer a chat request (embeddings, speech, pictures, moderation …)
const NOT_CHAT_RE = /(embed|tts|whisper|dall-e|moderation|transcribe|realtime|audio|image|search|computer-use|davinci|babbage|codex)/i;

function headers(key) { return { authorization: `Bearer ${key}` }; }

async function listModels(key, { timeoutMs = 15000 } = {}) {
  const j = await requestJson({ url: `${base('openai', HOST)}/v1/models`, headers: headers(key), timeoutMs, secrets: [key] });
  const list = Array.isArray(j.data) ? j.data : [];
  return list.filter((m) => m && typeof m.id === 'string' && !NOT_CHAT_RE.test(m.id))
    .map((m) => ({ id: m.id, name: m.id, chat: efforts.openai(m.id, m) }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** Messages of an OpenAI-compatible chat request. */
function messages(o) {
  const content = o.parts.map((p) => (p.type === 'image'
    ? { type: 'image_url', image_url: { url: `data:${p.mime};base64,${p.data}` } }
    : { type: 'text', text: textOf(p) }));
  return [{ role: 'system', content: o.instructions }, { role: 'user', content }];
}

/** The answer of an OpenAI-compatible chat request → { text, usage, finish }. */
function answer(j) {
  const c = Array.isArray(j.choices) ? j.choices[0] : null;
  const msg = c && c.message;
  if (!msg) throw new ProviderError('invalid', 'the provider sent no answer');
  if (msg.refusal) throw new ProviderError('client', 'the model refused the request');
  const text = typeof msg.content === 'string' ? msg.content
    : (Array.isArray(msg.content) ? msg.content.map((x) => (x && typeof x.text === 'string' ? x.text : '')).join('') : '');
  const u = j.usage || {};
  // OpenRouter adds the real cost in US dollars (usage.cost)
  const cost = u.cost == null ? null : Number(u.cost);
  return {
    text,
    finish: c.finish_reason === 'length' ? 'length' : 'stop',
    usage: { inputTokens: Number(u.prompt_tokens) || 0, outputTokens: Number(u.completion_tokens) || 0 },
    costUsd: Number.isFinite(cost) && cost >= 0 ? cost : null,
  };
}

/**
 * One request. o: { key, model, instructions, parts: [{ type: 'text', label, text } | { type: 'image', mime, data }],
 * schema?, maxOutputTokens, timeoutMs } → { text, finish, usage, costUsd }
 */
async function complete(o) {
  const body = { model: o.model, messages: messages(o), max_completion_tokens: o.maxOutputTokens };
  if (o.schema) body.response_format = { type: 'json_schema', json_schema: { name: 'result', strict: true, schema: schemaLib.strict(o.schema) } };
  const j = await requestJson({ url: `${base('openai', HOST)}/v1/chat/completions`, headers: headers(o.key), body, timeoutMs: o.timeoutMs, secrets: [o.key] });
  return answer(j);
}

/** The neutral message list (services/ai/chat.js) → the input items of a Responses request. */
function chatInput(o) {
  const input = [];
  for (const m of o.messages) {
    if (m.role === 'user') input.push({ role: 'user', content: m.text });
    else if (m.role === 'tool') {
      for (const r of m.results) input.push({ type: 'function_call_output', call_id: r.id, output: r.text });
    } else if (m.raw && m.raw.provider === 'openai' && m.raw.model === o.model) input.push(...m.raw.content);
    else {
      if (m.text) input.push({ role: 'assistant', content: m.text });
      for (const c of m.calls || []) input.push({ type: 'function_call', call_id: c.id, name: c.name, arguments: JSON.stringify(c.args || {}) });
    }
  }
  return input;
}

/** One round of a conversation with tools — see services/ai/chat.js for o and the answer. */
async function chat(o) {
  const body = { model: o.model, instructions: o.system, input: chatInput(o), store: false, max_output_tokens: o.maxOutputTokens };
  if (o.effort) body.reasoning = { effort: o.effort };
  if (o.tools.length) {
    body.tools = o.tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: schemaLib.plain(t.input), strict: false }));
    body.tool_choice = o.toolChoice === 'none' ? 'none' : 'auto';
  }
  const j = await requestJson({ url: `${base('openai', HOST)}/v1/responses`, headers: headers(o.key), body, timeoutMs: o.timeoutMs, secrets: [o.key], signal: o.signal });
  return readChat(j, chatUsage, () => readRound(j, o));
}

/** Tokens of an answer; null: the provider did not say. */
function chatUsage(j) {
  const u = j.usage;
  return { usage: u && typeof u === 'object' ? { inputTokens: count(u.input_tokens), outputTokens: count(u.output_tokens) } : null, costUsd: null };
}

function readRound(j, o) {
  if (j.status === 'failed') throw new ProviderError('server', String((j.error && j.error.message) || 'the provider reported a failure').slice(0, 200));
  const out = Array.isArray(j.output) ? j.output : [];
  let text = '';
  let refused = false;
  const calls = [];
  for (const it of out) {
    if (!it || typeof it !== 'object') continue;
    if (it.type === 'message') {
      for (const c of Array.isArray(it.content) ? it.content : []) {
        if (c && c.type === 'output_text' && typeof c.text === 'string') text += c.text;
        else if (c && c.type === 'refusal') refused = true;
      }
    } else if (it.type === 'function_call') calls.push({ id: String(it.call_id), name: String(it.name), args: parseArgs(it.arguments) });
  }
  const why = j.incomplete_details && j.incomplete_details.reason;
  if (why === 'content_filter') refused = true;
  return {
    text, calls: why ? [] : calls,
    finish: refused ? 'refused' : (why ? 'length' : (calls.length ? 'tools' : 'stop')),
    raw: { provider: 'openai', model: o.model, content: out },
    opaque: out.some((it) => it && it.type === 'reasoning'),
  };
}

/** Arguments of a tool call, a JSON string → an object; null when it is none (the server refuses the call). */
function parseArgs(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  if (v === '' || v == null) return {};
  try {
    const a = JSON.parse(v);
    return a && typeof a === 'object' && !Array.isArray(a) ? a : null;
  } catch { return null; }
}

module.exports = { id: 'openai', HOST, listModels, complete, chat, parseArgs, messages, answer, NOT_CHAT_RE };
