'use strict';

// Kind 'chat' of the AI service: one round of a conversation with tools, for
// the assistant of GateControl (services/assistant/, docs/feature-ki-assistent.md)
// — the caller is the core (core:assistant), never a plugin.
//
// The message list is neutral, every provider adapter translates it:
//   { role: 'user', text }
//   { role: 'assistant', text, calls: [{ id, name, args }], raw? }   raw: the provider's own blocks, sent
//                                                                   back unchanged to the same model only
//   { role: 'tool', results: [{ id, name, text, error }] }
// A round answers { text, calls, finish: stop|tools|length|refused, raw, opaque, via?, usage }.
//
// What leaves the server is checked here once more: the system instruction and
// every message must have been sealed by the redaction (services/assistant/redact.js
// calls seal()); anything else is refused before a connection is made.
//
// Shared with the plugins: keys, prices, the log. Separate: provider and model
// (the caller names them), the monthly limit with its own reservations. There is
// no fallback provider: the person chose who gets the data.

module.exports = function createChat(core) {
  const { db, logger, providers, http, AiError } = core;
  const reservations = new Map(); // seq → microcents
  let seq = 0;
  const sealed = new WeakSet();

  const IDS = Object.freeze(['anthropic', 'openai', 'gemini', 'openrouter']);
  // room for the answer including the thinking, per step of depth
  const OUTPUT_TOKENS = Object.freeze({ none: 4000, minimal: 5000, low: 8000, medium: 12000, high: 20000, xhigh: 28000, max: 32000 });
  const OUTPUT_DEFAULT = 6000;

  function fail(code, message) { throw new AiError(code, message); }

  /** Mark a message (or { text } of the system instruction) as redacted and freeze it. */
  function seal(m) {
    if (!m || typeof m !== 'object') throw new TypeError('message expected');
    Object.freeze(m);
    sealed.add(m);
    return m;
  }

  /** 'ok' | 'no_key' | 'key_unreadable' | 'off' — a model is not needed here (the assistant has its own). */
  function stateOf(id) {
    if (!IDS.includes(id)) fail('ERR_NOT_FOUND', 'unknown provider');
    const row = core.providerRow(id);
    const key = core.keyOf(row);
    if (!key) return 'no_key';
    if (key === 'invalid') return 'key_unreadable';
    return row.enabled ? 'ok' : 'off';
  }

  function cached(id) {
    const c = core.chatCache.get(id);
    return c && Date.now() - c.at < core.modelsTtlMs ? c : null;
  }

  /**
   * The models of a provider that take tools: from the cache (an hour), else
   * from the provider. → { fetchedAt, models: [{ id, name, maker, price, efforts, … }] }
   * Throws AiError ERR_AI_NOT_CONFIGURED | ERR_AI_PROVIDER (kind = the reason).
   */
  async function models(id, { refresh = false } = {}) {
    if (!core.enabled()) fail('ERR_AI_NOT_CONFIGURED', 'the AI service is switched off on this server');
    if (stateOf(id) !== 'ok') fail('ERR_AI_NOT_CONFIGURED', 'this provider is not set up');
    let c = refresh ? null : cached(id);
    if (!c) {
      const r = await core.testProvider(id);
      if (!r.ok) { const e = new AiError('ERR_AI_PROVIDER', r.message); e.kind = r.code; throw e; }
      c = cached(id);
    }
    return { fetchedAt: c.at, models: c.models.map((m) => ({ ...m, price: priceFor(id, m) })) };
  }

  /** The cached entry of a model: the entry, null when the list is known and lacks it, undefined when no list is known. */
  function cachedModel(id, model) {
    const c = cached(id);
    if (!c) return undefined;
    return c.models.find((m) => m.id === model) || null;
  }

  function priceFor(id, m) {
    return core.priceOf(id, { model_text: m.id, model_info: m.price ? JSON.stringify({ price: m.price }) : null }, core.config());
  }

  function usedMicro(now = Date.now()) {
    const r = db().prepare('SELECT COALESCE(SUM(cost_microcents), 0) AS s, COALESCE(SUM(estimated), 0) AS e FROM ai_requests WHERE at >= ? AND kind = ?').get(core.monthStart(now), core.CHAT_KIND);
    return { micro: Number(r.s) || 0, estimated: Number(r.e) > 0 };
  }

  function reservedMicro() {
    let s = 0;
    for (const v of reservations.values()) s += v;
    return s;
  }

  function outputTokens(effort, info) {
    const want = effort ? OUTPUT_TOKENS[effort] : OUTPUT_DEFAULT;
    return info && info.maxOutput ? Math.min(want, info.maxOutput) : want;
  }

  const textOf = (m) => {
    if (m.role === 'tool') return m.results.reduce((n, r) => n + r.text.length, 0);
    // the provider's own blocks travel too (signatures, thinking)
    return (m.text || '').length + (m.raw ? JSON.stringify(m.raw.content).length : JSON.stringify(m.calls || []).length);
  };

  /**
   * One round.
   * @param {{ userId, provider, model, info, effort, system: {text}, messages: object[], tools: object[],
   *   toolChoice: 'auto'|'none', limitCents: number, timeoutMs: number, signal?: AbortSignal, strictRouting?: boolean }} o
   * → { text, calls, finish, raw, opaque, via, usage: { inputTokens, outputTokens }, micro, estimated }
   * Throws AiError: ERR_AI_NOT_CONFIGURED, ERR_AI_UNSEALED, ERR_AI_BUDGET, or ERR_AI_PROVIDER / ERR_TIMEOUT / ERR_AI_ABORTED with
   * `kind` (the kind of the provider failure) and `reason` ('no_route').
   */
  async function round(o) {
    if (!core.enabled()) fail('ERR_AI_NOT_CONFIGURED', 'the AI service is switched off on this server');
    if (stateOf(o.provider) !== 'ok') fail('ERR_AI_NOT_CONFIGURED', 'this provider is not set up');
    if (!sealed.has(o.system) || !o.messages.length || !o.messages.every((m) => sealed.has(m))) {
      logger.error('ai: a chat request that was not redacted was refused');
      fail('ERR_AI_UNSEALED', 'the request did not pass the redaction');
    }
    const cfg = core.config();
    const price = priceFor(o.provider, { id: o.model, price: o.info ? o.info.price : null });
    const maxOutputTokens = outputTokens(o.effort, o.info);
    const chars = o.system.text.length + o.messages.reduce((n, m) => n + textOf(m), 0) + JSON.stringify(o.tools).length;
    // on the high side: three characters a token, the whole answer room
    const estimate = core.microOf(Math.ceil(chars / 3), maxOutputTokens, price, cfg.eurPerUsd);
    const base = { plugin: core.CHAT_CALLER, user: o.userId, task: 'chat', kind: core.CHAT_KIND, provider: o.provider, model: o.model, route: 'fixed' };
    const started = Date.now();
    if (estimate > 0 && usedMicro().micro + reservedMicro() + estimate > o.limitCents * 1e6) {
      core.book({ ...base, outcome: 'ERR_AI_BUDGET' });
      fail('ERR_AI_BUDGET', 'the monthly limit of the assistant is used up');
    }
    const rid = ++seq;
    reservations.set(rid, estimate);
    try {
      const r = await providers.adapter(o.provider).chat({
        key: core.keyOf(core.providerRow(o.provider)), model: o.model, info: o.info || null, effort: o.effort || null, system: o.system.text, messages: o.messages, tools: o.tools,
        toolChoice: o.toolChoice, maxOutputTokens, timeoutMs: o.timeoutMs, signal: o.signal, strictRouting: o.strictRouting,
      });
      const micro = r.costUsd != null ? core.usdToMicro(r.costUsd, cfg.eurPerUsd)
        : core.microOf(r.usage.billedInputTokens != null ? r.usage.billedInputTokens : r.usage.inputTokens, r.usage.outputTokens, price, cfg.eurPerUsd);
      const estimated = r.costUsd == null && price.estimated;
      core.book({ ...base, inputTokens: r.usage.inputTokens, outputTokens: r.usage.outputTokens, micro, estimated, outcome: r.finish === 'refused' ? 'refused' : 'ok', durationMs: Date.now() - started });
      return { text: r.text || '', calls: r.calls, finish: r.finish, raw: r.raw, opaque: !!r.opaque, via: r.via || null, usage: r.usage, micro, estimated };
    } catch (e) {
      const p = e instanceof http.ProviderError;
      if (!p) logger.warn({ err: e && e.message }, 'ai: chat request failed');
      const kind = p ? e.kind : 'invalid';
      const code = kind === 'timeout' ? 'ERR_TIMEOUT' : (kind === 'aborted' ? 'ERR_AI_ABORTED' : 'ERR_AI_PROVIDER');
      // a request that ran into the time limit or was cancelled may still be billed by the provider: count its input
      const lost = kind === 'timeout' || kind === 'aborted' ? core.microOf(Math.ceil(chars / 4), 0, price, cfg.eurPerUsd) : 0;
      core.book({ ...base, micro: lost, estimated: lost > 0, outcome: code, durationMs: Date.now() - started });
      const err = new AiError(code, p ? e.message : 'the AI request failed');
      err.kind = kind;
      err.status = p ? e.status : null;
      err.reason = p && e.code === 'no_route' ? 'no_route' : null;
      err.micro = lost;
      throw err;
    } finally {
      reservations.delete(rid);
    }
  }

  function _reset() { reservations.clear(); }

  return {
    IDS, seal, isSealed: (m) => sealed.has(m), stateOf, models, cachedModel, round, usedMicro, reservedMicro,
    monthKey: core.monthKey, centsOf: core.centsOf, pluginsUsedMicro: core.usedMicro, _reset,
  };
};
