'use strict';

// Google Gemini (generativelanguage.googleapis.com): generateContent with a
// response schema and JSON output; pictures as inline data. The key goes in
// the x-goog-api-key header, never into the URL.
//
// chat() — the assistant (services/ai/chat.js): function declarations. The
// content of an answer goes back exactly as received (thoughtSignature and
// functionCall.id included), a missing signature is a 400.

const { requestJson, readChat, count, base, textOf, ProviderError } = require('./http');
const schemaLib = require('../schema');
const efforts = require('./efforts');

const HOST = 'https://generativelanguage.googleapis.com';
const MODEL_RE = /^[A-Za-z0-9._-]{1,128}$/;

function headers(key) { return { 'x-goog-api-key': key }; }

async function listModels(key, { timeoutMs = 15000 } = {}) {
  const j = await requestJson({ url: `${base('gemini', HOST)}/v1beta/models?pageSize=1000`, headers: headers(key), timeoutMs, secrets: [key] });
  const list = Array.isArray(j.models) ? j.models : [];
  return list.filter((m) => m && typeof m.name === 'string' && Array.isArray(m.supportedGenerationMethods)
    && m.supportedGenerationMethods.includes('generateContent') && !/embed/i.test(m.name))
    .map((m) => {
      const id = m.name.replace(/^models\//, '');
      return { id, name: typeof m.displayName === 'string' && m.displayName ? m.displayName : id, chat: efforts.gemini(id, m) };
    })
    .filter((m) => MODEL_RE.test(m.id));
}

async function complete(o) {
  if (!MODEL_RE.test(String(o.model || ''))) throw new ProviderError('client', 'invalid model');
  const parts = o.parts.map((p) => (p.type === 'image' ? { inlineData: { mimeType: p.mime, data: p.data } } : { text: textOf(p) }));
  const generationConfig = { maxOutputTokens: o.maxOutputTokens };
  if (o.schema) {
    generationConfig.responseMimeType = 'application/json';
    generationConfig.responseSchema = schemaLib.gemini(o.schema);
  }
  const body = { systemInstruction: { parts: [{ text: o.instructions }] }, contents: [{ role: 'user', parts }], generationConfig };
  const url = `${base('gemini', HOST)}/v1beta/models/${encodeURIComponent(o.model)}:generateContent`;
  const j = await requestJson({ url, headers: headers(o.key), body, timeoutMs: o.timeoutMs, secrets: [o.key] });
  const c = Array.isArray(j.candidates) ? j.candidates[0] : null;
  if (!c) {
    const blocked = j.promptFeedback && j.promptFeedback.blockReason;
    throw new ProviderError(blocked ? 'client' : 'invalid', blocked ? `the request was blocked (${String(blocked).slice(0, 40)})` : 'the provider sent no answer');
  }
  const text = (c.content && Array.isArray(c.content.parts) ? c.content.parts : []).map((p) => (p && typeof p.text === 'string' && !p.thought ? p.text : '')).join('');
  const u = j.usageMetadata || {};
  return {
    text,
    finish: c.finishReason === 'MAX_TOKENS' ? 'length' : 'stop',
    usage: { inputTokens: Number(u.promptTokenCount) || 0, outputTokens: (Number(u.candidatesTokenCount) || 0) + (Number(u.thoughtsTokenCount) || 0) },
    costUsd: null,
  };
}

/** The neutral message list (services/ai/chat.js) → contents of generateContent. */
function chatContents(o) {
  return joined(o.messages.map((m) => {
    if (m.role === 'user') return { role: 'user', parts: [{ text: m.text }] };
    if (m.role === 'tool') {
      return { role: 'user', parts: m.results.map((r) => ({ functionResponse: { ...(String(r.id).startsWith(OWN_ID) ? {} : { id: r.id }), name: r.name, response: r.error ? { error: r.text } : { result: r.text } } })) };
    }
    if (m.raw && m.raw.provider === 'gemini' && m.raw.model === o.model) return m.raw.content;
    const parts = [];
    if (m.text) parts.push({ text: m.text });
    for (const c of m.calls || []) parts.push({ functionCall: { name: c.name, args: c.args || {} } });
    return { role: 'model', parts };
  }));
}

/** Two texts of the user in a row are one turn. Results of functions stay a turn of their own, straight after the calls. */
function joined(list) {
  const words = (c) => c.role === 'user' && c.parts.every((p) => typeof p.text === 'string');
  return list.reduce((out, c) => {
    const last = out[out.length - 1];
    if (last && words(last) && words(c)) out[out.length - 1] = { role: 'user', parts: [...last.parts, ...c.parts] };
    else out.push(c);
    return out;
  }, []);
}

// ids this side gave to calls of models that send none: never sent to the provider
const OWN_ID = 'gc-call-';

/** One round of a conversation with tools — see services/ai/chat.js for o and the answer. */
async function chat(o) {
  if (!MODEL_RE.test(String(o.model || ''))) throw new ProviderError('client', 'invalid model');
  const generationConfig = { maxOutputTokens: o.maxOutputTokens };
  if (o.effort) {
    generationConfig.thinkingConfig = o.info && o.info.budgets ? { thinkingBudget: o.info.budgets[o.effort] } : { thinkingLevel: o.effort };
  }
  const body = { systemInstruction: { parts: [{ text: o.system }] }, contents: chatContents(o), generationConfig };
  if (o.tools.length) {
    body.tools = [{ functionDeclarations: o.tools.map((t) => ({ name: t.name, description: t.description,
      ...(Object.keys(t.input.properties).length ? { parameters: schemaLib.gemini(t.input) } : {}) })) }];
    body.toolConfig = { functionCallingConfig: { mode: o.toolChoice === 'none' ? 'NONE' : 'AUTO' } };
  }
  const url = `${base('gemini', HOST)}/v1beta/models/${encodeURIComponent(o.model)}:generateContent`;
  const j = await requestJson({ url, headers: headers(o.key), body, timeoutMs: o.timeoutMs, secrets: [o.key], signal: o.signal });
  return readChat(j, chatUsage, () => readRound(j, o));
}

/** Tokens of an answer, thinking counts as output; null: the provider did not say. */
function chatUsage(j) {
  const u = j.usageMetadata;
  if (!u || typeof u !== 'object') return { usage: null, costUsd: null };
  return { usage: { inputTokens: count(u.promptTokenCount) + count(u.toolUsePromptTokenCount), outputTokens: count(u.candidatesTokenCount) + count(u.thoughtsTokenCount) }, costUsd: null };
}

function readRound(j, o) {
  const c = Array.isArray(j.candidates) ? j.candidates[0] : null;
  const blocked = j.promptFeedback && j.promptFeedback.blockReason;
  if (!c && !blocked) throw new ProviderError('invalid', 'the provider sent no answer');
  const parts = c && c.content && Array.isArray(c.content.parts) ? c.content.parts : [];
  const calls = parts.filter((p) => p && p.functionCall).map((p, i) => ({
    id: p.functionCall.id ? String(p.functionCall.id) : `${OWN_ID}${o.messages.length}-${i}`,
    name: String(p.functionCall.name),
    args: p.functionCall.args == null ? {} : (typeof p.functionCall.args === 'object' && !Array.isArray(p.functionCall.args) ? p.functionCall.args : null),
  }));
  const why = c ? c.finishReason : null;
  const refused = !!blocked || ['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'RECITATION'].includes(why);
  return {
    text: parts.map((p) => (p && typeof p.text === 'string' && !p.thought ? p.text : '')).join(''),
    calls: why === 'MAX_TOKENS' || refused ? [] : calls,
    finish: refused ? 'refused' : (why === 'MAX_TOKENS' ? 'length' : (calls.length ? 'tools' : 'stop')),
    raw: { provider: 'gemini', model: o.model, content: c && c.content ? { role: 'model', ...c.content } : { role: 'model', parts: [] } },
    opaque: parts.some((p) => p && p.thoughtSignature),
  };
}

module.exports = { id: 'gemini', HOST, listModels, complete, chat };
