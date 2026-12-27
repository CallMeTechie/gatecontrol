'use strict';

// Anthropic (api.anthropic.com): the Messages API. A structured answer is a
// forced tool call whose input schema is the plugin's schema; pictures are
// base64 image blocks.
//
// chat() — the assistant (services/ai/chat.js): free choice of tools, depth by
// output_config.effort, adaptive thinking. The content blocks of an answer
// (thinking blocks with their signature included) go back unchanged, and the
// history of a run is only ever appended to: the API checks both.

const { requestJson, readChat, count, base, textOf, ProviderError } = require('./http');
const schemaLib = require('../schema');
const efforts = require('./efforts');

const HOST = 'https://api.anthropic.com';
const VERSION = '2023-06-01';
const TOOL = 'result';

function headers(key) { return { 'x-api-key': key, 'anthropic-version': VERSION }; }

async function listModels(key, { timeoutMs = 15000 } = {}) {
  const j = await requestJson({ url: `${base('anthropic', HOST)}/v1/models?limit=1000`, headers: headers(key), timeoutMs, secrets: [key] });
  const list = Array.isArray(j.data) ? j.data : [];
  return list.filter((m) => m && typeof m.id === 'string')
    .map((m) => ({ id: m.id, name: typeof m.display_name === 'string' && m.display_name ? m.display_name : m.id, chat: efforts.anthropic(m) }));
}

async function complete(o) {
  const content = o.parts.map((p) => (p.type === 'image'
    ? { type: 'image', source: { type: 'base64', media_type: p.mime, data: p.data } }
    : { type: 'text', text: textOf(p) }));
  const body = { model: o.model, max_tokens: o.maxOutputTokens, system: o.instructions, messages: [{ role: 'user', content }] };
  if (o.schema) {
    body.tools = [{ name: TOOL, description: 'Return the result.', input_schema: schemaLib.plain(o.schema) }];
    body.tool_choice = { type: 'tool', name: TOOL };
  }
  const j = await requestJson({ url: `${base('anthropic', HOST)}/v1/messages`, headers: headers(o.key), body, timeoutMs: o.timeoutMs, secrets: [o.key] });
  const blocks = Array.isArray(j.content) ? j.content : [];
  let text;
  if (o.schema) {
    const tool = blocks.find((b) => b && b.type === 'tool_use' && b.name === TOOL);
    // without the tool call a JSON text block still counts (checked against the schema afterwards)
    text = tool ? JSON.stringify(tool.input) : blocks.filter((b) => b && b.type === 'text').map((b) => b.text).join('');
  } else {
    text = blocks.filter((b) => b && b.type === 'text').map((b) => b.text).join('');
  }
  if (!blocks.length) throw new ProviderError('invalid', 'the provider sent no answer');
  const u = j.usage || {};
  return {
    text,
    finish: j.stop_reason === 'max_tokens' ? 'length' : 'stop',
    usage: { inputTokens: (Number(u.input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0), outputTokens: Number(u.output_tokens) || 0 },
    costUsd: null,
  };
}

const CACHE = Object.freeze({ type: 'ephemeral' });

/** The neutral message list (services/ai/chat.js) → Messages API messages. */
function chatMessages(o) {
  const list = o.messages.map((m) => {
    if (m.role === 'user') return { role: 'user', content: [{ type: 'text', text: m.text }] };
    if (m.role === 'tool') {
      return { role: 'user', content: m.results.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: r.text, ...(r.error ? { is_error: true } : {}) })) };
    }
    if (m.raw && m.raw.provider === 'anthropic' && m.raw.model === o.model) return { role: 'assistant', content: m.raw.content };
    const content = [];
    if (m.text) content.push({ type: 'text', text: m.text });
    for (const c of m.calls || []) content.push({ type: 'tool_use', id: c.id, name: c.name, input: c.args || {} });
    return { role: 'assistant', content };
  });
  // cache up to the newest question or tool result: the next round reads it at a fraction of the price
  const last = list[list.length - 1];
  if (last && last.role === 'user') {
    const at = last.content.length - 1;
    last.content = last.content.map((b, i) => (i === at ? { ...b, cache_control: CACHE } : b));
  }
  return list;
}

/** One round of a conversation with tools — see services/ai/chat.js for o and the answer. */
async function chat(o) {
  const body = { model: o.model, max_tokens: o.maxOutputTokens, system: [{ type: 'text', text: o.system, cache_control: CACHE }], messages: chatMessages(o) };
  if (o.effort) body.output_config = { effort: o.effort };
  if (o.info && o.info.adaptive) body.thinking = { type: 'adaptive' };
  if (o.tools.length) {
    body.tools = o.tools.map((t) => ({ name: t.name, description: t.description, input_schema: schemaLib.plain(t.input) }));
    body.tool_choice = { type: o.toolChoice === 'none' ? 'none' : 'auto' };
  }
  const j = await requestJson({ url: `${base('anthropic', HOST)}/v1/messages`, headers: headers(o.key), body, timeoutMs: o.timeoutMs, secrets: [o.key], signal: o.signal });
  return readChat(j, chatUsage, () => readRound(j, o));
}

/** Tokens of an answer; null: the provider did not say. Cache reads cost a tenth at most, writes a quarter more: billed as plain input of that size. */
function chatUsage(j) {
  const u = j.usage;
  if (!u || typeof u !== 'object') return { usage: null, costUsd: null };
  const plain = count(u.input_tokens);
  const read = count(u.cache_read_input_tokens);
  const written = count(u.cache_creation_input_tokens);
  return { usage: { inputTokens: plain + read + written, outputTokens: count(u.output_tokens), billedInputTokens: Math.ceil(plain + read * 0.1 + written * 1.25) }, costUsd: null };
}

function readRound(j, o) {
  const blocks = Array.isArray(j.content) ? j.content : [];
  const refused = j.stop_reason === 'refusal';
  if (!blocks.length && !refused) throw new ProviderError('invalid', 'the provider sent no answer');
  return {
    text: blocks.filter((b) => b && b.type === 'text').map((b) => b.text).join(''),
    // tool inputs are only complete when the model stopped for them
    calls: j.stop_reason === 'tool_use' ? blocks.filter((b) => b && b.type === 'tool_use')
      .map((b) => ({ id: String(b.id), name: String(b.name), args: b.input && typeof b.input === 'object' && !Array.isArray(b.input) ? b.input : null })) : [],
    finish: refused ? 'refused' : (j.stop_reason === 'max_tokens' || j.stop_reason === 'model_context_window_exceeded' ? 'length' : (j.stop_reason === 'tool_use' ? 'tools' : 'stop')),
    raw: { provider: 'anthropic', model: o.model, content: blocks },
    opaque: blocks.some((b) => b && (b.type === 'thinking' || b.type === 'redacted_thinking')),
  };
}

module.exports = { id: 'anthropic', HOST, listModels, complete, chat };
