'use strict';

// Anthropic (api.anthropic.com): the Messages API; pictures are base64 image
// blocks. A structured answer (complete() with a schema) comes in one of two
// forms:
//   format  structured outputs (output_config.format) — for a model whose entry
//           in the model list says so (efforts.anthropicAnswer), and for one
//           that refused the forced tool
//   tool    a forced tool call whose input schema is the plugin's schema — for
//           every other model
// Newer models refuse a forced tool with a 400. When a form is refused, the
// other one is tried once; a 400 is not billed.
//
// A forced tool call skips thinking, the format does not, and thinking counts
// against max_tokens. So the format goes with thinking off where the model
// allows that, else with low effort and room on top (outputLimit()).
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
// room for the thinking of a model that cannot do without, on top of the plugin's maxOutputTokens
const THINKING_ROOM = 4000;
// stop reasons after which an answer is not complete, whatever it looks like
const CUT = new Set(['max_tokens', 'model_context_window_exceeded']);

// models that refused the forced tool since the start (their entry of the model list is not known here)
const noForcedTool = new Set();

function headers(key) { return { 'x-api-key': key, 'anthropic-version': VERSION }; }

async function listModels(key, { timeoutMs = 15000 } = {}) {
  const j = await requestJson({ url: `${base('anthropic', HOST)}/v1/models?limit=1000`, headers: headers(key), timeoutMs, secrets: [key] });
  const list = Array.isArray(j.data) ? j.data : [];
  return list.filter((m) => m && typeof m.id === 'string')
    .map((m) => ({ id: m.id, name: typeof m.display_name === 'string' && m.display_name ? m.display_name : m.id, chat: efforts.anthropic(m),
      ...(efforts.anthropicAnswer(m) ? { answer: efforts.anthropicAnswer(m) } : {}) }));
}

/** How the schema is asked for: { format, quiet } — quiet: how thinking is kept short (efforts.anthropicAnswer). */
function answerForm(o) {
  if (o.answer && o.answer.format) return { format: true, quiet: o.answer.quiet || null };
  // the models that refuse a forced tool think always (one can switch it off, low effort holds there too)
  return noForcedTool.has(o.model) ? { format: true, quiet: 'low' } : { format: false, quiet: null };
}

const thinks = (quiet) => quiet === 'low' || quiet === 'always';

/** The most output tokens one request can cost: what the budget reserves (services/ai/index.js). */
function outputLimit(o) {
  return o.maxOutputTokens + (o.schema && thinks(answerForm(o).quiet) ? THINKING_ROOM : 0);
}

/** Length and thinking of a request, the depth inside output_config. */
function quietBody(o, quiet, config = {}) {
  const outputConfig = { ...config, ...(quiet === 'low' ? { effort: 'low' } : {}) };
  return {
    max_tokens: o.maxOutputTokens + (thinks(quiet) ? THINKING_ROOM : 0),
    ...(Object.keys(outputConfig).length ? { output_config: outputConfig } : {}),
    ...(quiet === 'disabled' || quiet === 'between_tools' ? { thinking: { type: quiet } } : {}),
  };
}

/** The parts of the body that ask for the schema, one per form. */
function formatBody(o, quiet) {
  return quietBody(o, quiet, { format: { type: 'json_schema', schema: schemaLib.closed(o.schema) } });
}

function toolBody(o, forced) {
  return {
    tools: [{ name: TOOL, description: 'Return the result.', input_schema: schemaLib.plain(o.schema) }],
    tool_choice: forced ? { type: 'tool', name: TOOL } : { type: 'auto' },
    // no model refuses a free choice; without the call a JSON text counts as well
    ...(forced ? {} : { system: `${o.instructions}\n\nReturn the result by calling the tool "${TOOL}" once.` }),
  };
}

/** Did the provider refuse the form of the request (not its content)? */
function refusedForm(e, re) { return e instanceof ProviderError && e.status === 400 && re.test(e.message); }

/** The request in the form for this model, on a refusal of that form once in the other one. */
async function askStructured(o, send) {
  const { format, quiet } = answerForm(o);
  if (!format) {
    try { return await send(toolBody(o, true)); } catch (e) {
      if (!refusedForm(e, /tool_choice/i)) throw e;
      noForcedTool.add(o.model);
      return send(formatBody(o, answerForm(o).quiet));
    }
  }
  try { return await send(formatBody(o, quiet)); } catch (e) {
    // a schema past the limits of structured outputs, or an entry of the model list that no longer holds
    if (!refusedForm(e, /schema|output_config|structured|thinking|effort/i)) throw e;
    return send({ ...quietBody(o, /thinking|effort/i.test(e.message) ? 'always' : quiet), ...toolBody(o, false) });
  }
}

async function complete(o) {
  const content = o.parts.map((p) => (p.type === 'image'
    ? { type: 'image', source: { type: 'base64', media_type: p.mime, data: p.data } }
    : { type: 'text', text: textOf(p) }));
  const url = `${base('anthropic', HOST)}/v1/messages`;
  const until = Date.now() + o.timeoutMs;
  const send = (extra) => requestJson({ url, headers: headers(o.key), timeoutMs: until - Date.now(), secrets: [o.key],
    body: { model: o.model, max_tokens: o.maxOutputTokens, system: o.instructions, messages: [{ role: 'user', content }], ...extra } });
  const j = o.schema ? await askStructured(o, send) : await send({});
  const blocks = Array.isArray(j.content) ? j.content : [];
  const texts = blocks.filter((b) => b && b.type === 'text').map((b) => b.text);
  const cut = CUT.has(j.stop_reason);
  const refused = j.stop_reason === 'refusal';
  // the model could not hold the schema: nothing of the answer counts, the correction round asks again
  const failed = j.stop_reason === 'schema_enforcement_failed';
  if (!blocks.length && !cut && !refused && !failed) throw new ProviderError('invalid', 'the provider sent no answer');
  let text = texts.join('');
  if (o.schema) {
    const tool = blocks.find((b) => b && b.type === 'tool_use' && b.name === TOOL);
    // the input of a cut call can look complete (a shorter list): it does not count.
    // Without the tool call a JSON text block counts (checked against the schema afterwards)
    if (tool) text = cut ? '' : JSON.stringify(tool.input);
    if (failed) text = '';
  }
  const u = j.usage || {};
  return {
    text,
    finish: refused ? 'refused' : (cut ? 'length' : 'stop'),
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
  // no blocks and a stop reason: the model ended its turn without a word, which happens after tool results. That is a round
  // without text (the caller asks once more), not a broken answer. pause_turn only comes with tools the provider runs: none here
  if (!blocks.length && typeof j.stop_reason !== 'string') throw new ProviderError('invalid', 'the provider sent no answer');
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

module.exports = { id: 'anthropic', HOST, listModels, complete, outputLimit, chat, THINKING_ROOM, _forget: () => noForcedTool.clear() };
