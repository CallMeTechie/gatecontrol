'use strict';

// A made-up AI provider on 127.0.0.1 for the assistant's tests: it speaks the
// four chat dialects (OpenAI Responses, Anthropic Messages, Gemini
// generateContent, OpenRouter chat completions). script(provider, …turns):
// a turn is { text } | { calls: [{ name, args }] , text? } | { status, body } |
// { delayMs, … } | { raw } (the body as it is) | a function (request body) → turn.

const http = require('node:http');

const MODELS = {
  anthropic: { data: [
    { id: 'model-b', display_name: 'Model B', created_at: '2026-06-01T00:00:00Z', line: 'sonnet', max_tokens: 64000, max_input_tokens: 200000, lifecycle: 'active',
      capabilities: { effort: { supported: true, low: { supported: true }, medium: { supported: true }, high: { supported: true }, xhigh: null, max: { supported: true } }, thinking: { supported: true, types: { adaptive: { supported: true } } } } },
    { id: 'model-b-old', display_name: 'Model B old', created_at: '2024-06-01T00:00:00Z', line: 'haiku', capabilities: { effort: { supported: false } } },
  ] },
  openai: { data: [{ id: 'gpt-9' }, { id: 'gpt-9-mini' }, { id: 'text-embed-x' }, { id: 'gpt-4.9' }] },
  gemini: { models: [
    { name: 'models/gemini-3.6-flash-x', displayName: 'Model G', thinking: true, supportedGenerationMethods: ['generateContent'], outputTokenLimit: 65536, inputTokenLimit: 1000000 },
    { name: 'models/gemini-3.6-flash-image', displayName: 'Picture', supportedGenerationMethods: ['generateContent'] },
  ] },
  openrouter: { data: [
    { id: 'vendor/model-r', name: 'Vendor: Model R', context_length: 100000, architecture: { input_modalities: ['text'], output_modalities: ['text'] }, supported_parameters: ['tools', 'reasoning'], reasoning: { supported_efforts: ['high', 'low', 'none'] }, pricing: { prompt: '0.000003', completion: '0.000015' } },
    { id: 'vendor/no-tools', name: 'Vendor: No tools', architecture: { input_modalities: ['text'], output_modalities: ['text'] }, supported_parameters: [], pricing: { prompt: '0', completion: '0' } },
    { id: 'vendor/free', name: 'Vendor: Free', architecture: { input_modalities: ['text'], output_modalities: ['text'] }, supported_parameters: ['tools'], pricing: { prompt: '0', completion: '0' } },
  ] },
};

let seq = 0;
const FORMAT = {
  anthropic: (t) => ({
    content: [...(t.calls ? [{ type: 'thinking', thinking: '', signature: 'sig-anthropic' }] : []), ...(t.text ? [{ type: 'text', text: t.text }] : []),
      ...(t.calls || []).map((c) => ({ type: 'tool_use', id: `toolu_${++seq}`, name: c.name, input: c.args || {} }))],
    stop_reason: t.stop || (t.calls ? 'tool_use' : 'end_turn'), usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: t.cached || 0 },
  }),
  openai: (t) => ({
    status: t.stop === 'length' ? 'incomplete' : 'completed', ...(t.stop === 'length' ? { incomplete_details: { reason: 'max_output_tokens' } } : {}), error: null,
    output: [...(t.calls ? [{ type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'enc-openai' }] : []),
      ...(t.text ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: t.text, annotations: [] }] }] : []),
      ...(t.calls || []).map((c) => ({ type: 'function_call', call_id: `call_${++seq}`, name: c.name, arguments: typeof c.args === 'string' ? c.args : JSON.stringify(c.args || {}) }))],
    usage: { input_tokens: 1000, output_tokens: 100 },
  }),
  gemini: (t) => ({
    candidates: [{ content: { role: 'model', parts: [...(t.text ? [{ text: t.text }] : []), ...(t.calls || []).map((c, i) => ({ functionCall: { id: `fc_${++seq}`, name: c.name, args: c.args || {} }, ...(i === 0 ? { thoughtSignature: 'sig-gemini' } : {}) }))] }, finishReason: t.stop === 'length' ? 'MAX_TOKENS' : 'STOP' }],
    usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 60, thoughtsTokenCount: 40 },
  }),
  openrouter: (t) => ({
    provider: 'Beispielfirma', choices: [{ finish_reason: t.stop || (t.calls ? 'tool_calls' : 'stop'), message: { role: 'assistant', content: t.text || null,
      ...(t.calls ? { tool_calls: t.calls.map((c) => ({ id: `or_${++seq}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args || {}) } })), reasoning_details: [{ type: 'reasoning.encrypted', data: 'enc-openrouter' }] } : {}) } }],
    usage: { prompt_tokens: 1000, completion_tokens: 100, cost: 0.002 },
  }),
};

function start() {
  const s = { calls: [], queue: { anthropic: [], openai: [], gemini: [], openrouter: [] }, models: JSON.parse(JSON.stringify(MODELS)) };
  s.server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const provider = Object.keys(FORMAT).find((p) => req.url.startsWith(`/${p}/`));
      const reply = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (!provider) return reply(404, {});
      if (req.method === 'GET') return reply(200, s.models[provider]);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      s.calls.push({ provider, path: req.url.slice(provider.length + 1), headers: req.headers, body });
      let turn = s.queue[provider].shift() || { text: 'Fertig.' };
      if (typeof turn === 'function') turn = await turn(body);
      if (turn.delayMs) await new Promise((r) => { setTimeout(r, turn.delayMs); });
      if (turn.status) return reply(turn.status, turn.body || { error: { message: 'stub error' } });
      return reply(200, turn.raw || FORMAT[provider](turn));
    });
  });
  s.script = (provider, ...turns) => { s.queue[provider] = turns; };
  s.reset = () => { s.calls.length = 0; for (const p of Object.keys(s.queue)) s.queue[p] = []; s.models = JSON.parse(JSON.stringify(MODELS)); };
  /** Everything a provider got, as one string. */
  s.wire = () => JSON.stringify(s.calls.map((c) => c.body));
  return new Promise((resolve) => s.server.listen(0, '127.0.0.1', () => { s.base = `http://127.0.0.1:${s.server.address().port}`; resolve(s); }));
}

module.exports = { start, MODELS };
