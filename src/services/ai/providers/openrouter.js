'use strict';

// OpenRouter (openrouter.ai): OpenAI-compatible chat completions. Its model
// list names input types, supported parameters and prices per model; the
// cost of a request comes with the answer (usage.cost, US dollars). A strict
// JSON schema only for models that support structured outputs — the others
// get the schema in the instructions (the answer is checked either way).
//
// chat() — the assistant (services/ai/chat.js): tools as with OpenAI, depth by
// reasoning.effort, the answer message goes back unchanged (reasoning_details).
// OpenRouter hands a request on to other companies: strict = only those that
// neither collect nor store data.

const { requestJson, reportedFailure, readChat, count, base, ProviderError } = require('./http');
const openai = require('./openai');
const schemaLib = require('../schema');
const efforts = require('./efforts');

const HOST = 'https://openrouter.ai';

function headers(key) { return { authorization: `Bearer ${key}`, 'x-title': 'GateControl' }; }

/** US dollars per token (string) → per million tokens, null when unknown. */
function perMillion(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 1e6 * 1e6) / 1e6 : null;
}

async function listModels(key, { timeoutMs = 15000 } = {}) {
  const j = await requestJson({ url: `${base('openrouter', HOST)}/api/v1/models`, headers: headers(key), timeoutMs, secrets: [key] });
  const list = Array.isArray(j.data) ? j.data : [];
  return list.filter((m) => m && typeof m.id === 'string').map((m) => {
    const arch = m.architecture || {};
    const inputs = Array.isArray(arch.input_modalities) ? arch.input_modalities : String(arch.modality || 'text').split('->')[0].split('+');
    const outputs = Array.isArray(arch.output_modalities) ? arch.output_modalities : ['text'];
    const caps = [];
    if (inputs.includes('text') && outputs.includes('text')) caps.push('text');
    if (inputs.includes('image')) caps.push('vision');
    if (inputs.includes('audio')) caps.push('audio');
    if (inputs.includes('video')) caps.push('video');
    const params = Array.isArray(m.supported_parameters) ? m.supported_parameters : [];
    const pricing = m.pricing || {};
    const input = perMillion(pricing.prompt);
    const output = perMillion(pricing.completion);
    return {
      id: m.id,
      name: typeof m.name === 'string' && m.name ? m.name : m.id,
      capabilities: caps,
      structured: params.includes('structured_outputs') || params.includes('response_format'),
      price: input != null && output != null ? { input, output } : null,
      chat: efforts.openrouter(m),
    };
  }).filter((m) => m.capabilities.includes('text'));
}

/** o as openai.complete, plus structured (the model supports a strict schema). */
async function complete(o) {
  const body = { model: o.model, messages: openai.messages(o), max_tokens: o.maxOutputTokens, usage: { include: true } };
  if (o.schema) {
    if (o.structured !== false) {
      body.response_format = { type: 'json_schema', json_schema: { name: 'result', strict: true, schema: schemaLib.strict(o.schema) } };
    } else {
      body.messages[0].content += `\n\nAnswer with JSON only, matching this JSON schema:\n${JSON.stringify(schemaLib.plain(o.schema))}`;
    }
  }
  const j = await requestJson({ url: `${base('openrouter', HOST)}/api/v1/chat/completions`, headers: headers(o.key), body, timeoutMs: o.timeoutMs, secrets: [o.key] });
  return openai.answer(j);
}

/** The neutral message list (services/ai/chat.js) → chat completion messages. */
function chatMessages(o) {
  const out = [{ role: 'system', content: o.system }];
  for (const m of o.messages) {
    // some of the models behind it want user and assistant to take turns
    if (m.role === 'user' && out[out.length - 1].role === 'user') out[out.length - 1].content += `\n\n${m.text}`;
    else if (m.role === 'user') out.push({ role: 'user', content: m.text });
    else if (m.role === 'tool') for (const r of m.results) out.push({ role: 'tool', tool_call_id: r.id, content: r.text });
    else if (m.raw && m.raw.provider === 'openrouter' && m.raw.model === o.model) out.push(m.raw.content);
    else {
      out.push({ role: 'assistant', content: m.text || null,
        ...((m.calls || []).length ? { tool_calls: m.calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args || {}) } })) } : {}) });
    }
  }
  return out;
}

/** One round of a conversation with tools — see services/ai/chat.js for o and the answer. */
async function chat(o) {
  const body = { model: o.model, messages: chatMessages(o), max_tokens: o.maxOutputTokens, usage: { include: true },
    provider: { require_parameters: true, ...(o.strictRouting === false ? {} : { data_collection: 'deny', zdr: true }) } };
  if (o.effort) body.reasoning = { effort: o.effort };
  if (o.tools.length) {
    body.tools = o.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: schemaLib.plain(t.input) } }));
    body.tool_choice = o.toolChoice === 'none' ? 'none' : 'auto';
  }
  let j;
  try {
    j = await requestJson({ url: `${base('openrouter', HOST)}/api/v1/chat/completions`, headers: headers(o.key), body, timeoutMs: o.timeoutMs, secrets: [o.key], signal: o.signal });
  } catch (e) {
    // no company is left that serves this model under these conditions
    if (e instanceof ProviderError && e.status === 404 && /no (allowed )?(endpoints|providers)|data policy/i.test(e.message)) e.code = 'no_route';
    throw e;
  }
  return readChat(j, chatUsage, () => readRound(j, o));
}

/** Tokens and the real price of an answer, failed ones included; null: OpenRouter did not say. */
function chatUsage(j) {
  const u = j.usage;
  if (!u || typeof u !== 'object') return { usage: null, costUsd: null };
  const cost = u.cost == null ? NaN : Number(u.cost);
  return { usage: { inputTokens: count(u.prompt_tokens), outputTokens: count(u.completion_tokens) }, costUsd: Number.isFinite(cost) && cost >= 0 ? cost : null };
}

function readRound(j, o) {
  const choice = Array.isArray(j.choices) ? j.choices[0] : null;
  const failed = j.error || (choice && choice.error);
  if (failed) throw reportedFailure(failed.message);
  const msg = choice && choice.message;
  if (!msg) throw new ProviderError('invalid', 'the provider sent no answer');
  const length = choice.finish_reason === 'length';
  const refused = !!msg.refusal || choice.finish_reason === 'content_filter';
  const calls = (Array.isArray(msg.tool_calls) ? msg.tool_calls : []).filter((c) => c && c.function)
    .map((c) => ({ id: String(c.id), name: String(c.function.name), args: openai.parseArgs(c.function.arguments) }));
  return {
    text: refused ? '' : openai.answer(j).text, calls: length || refused ? [] : calls,
    finish: refused ? 'refused' : (length ? 'length' : (calls.length ? 'tools' : 'stop')),
    raw: { provider: 'openrouter', model: o.model, content: msg },
    opaque: Array.isArray(msg.reasoning_details) && msg.reasoning_details.length > 0,
    via: typeof j.provider === 'string' ? j.provider.slice(0, 60) : null,
  };
}

module.exports = { id: 'openrouter', HOST, listModels, complete, chat, perMillion };
