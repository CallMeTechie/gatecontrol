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
// (the caller names them) and the monthly limit. There is no fallback provider:
// the person chose who gets the data.
//
// The limit counts what may have been spent: before a request leaves, its row
// stands in ai_requests with the highest possible price (outcome 'open'). The
// answer corrects it. When nobody can say what it cost — cancelled, out of time, a
// broken connection, no usage in the answer, the server gone in between — the
// highest price stays, marked as estimated. A provider that reports a failure of
// its own costs the input at most. Only a request that was turned away
// before any work (no connection, 4xx, overloaded) costs nothing.

module.exports = function createChat(core) {
  const { db, logger, providers, http, AiError } = core;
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

  /** This month: micro = settled, open = held by requests under way. */
  function usedMicro(now = Date.now()) {
    const r = db().prepare(`SELECT COALESCE(SUM(CASE WHEN outcome <> 'open' THEN cost_microcents ELSE 0 END), 0) AS s, COALESCE(SUM(CASE WHEN outcome = 'open' THEN cost_microcents ELSE 0 END), 0) AS o,
      COALESCE(SUM(estimated), 0) AS e FROM ai_requests WHERE at >= ? AND kind = ?`).get(core.monthStart(now), core.CHAT_KIND);
    return { micro: Number(r.s) || 0, open: Number(r.o) || 0, estimated: Number(r.e) > 0 };
  }

  /** What the watching (docs/feature-ki-assistent-beobachten.md) spent of its own pot this month: micro with the requests under way. */
  function potMicro(now = Date.now()) {
    const r = db().prepare('SELECT COALESCE(SUM(cost_microcents), 0) AS s, COALESCE(SUM(estimated), 0) AS e FROM ai_requests WHERE at >= ? AND kind = ? AND origin IS NOT NULL').get(core.monthStart(now), core.CHAT_KIND);
    return { micro: Number(r.s) || 0, estimated: Number(r.e) > 0 };
  }

  /** After a restart: requests nobody finished keep the highest price. */
  function settleOpen() {
    return db().prepare("UPDATE ai_requests SET outcome = 'interrupted' WHERE outcome = 'open' AND kind = ?").run(core.CHAT_KIND).changes;
  }

  /** The row of a request before it leaves. */
  function reserve(o, estimate) {
    return db().prepare(`INSERT INTO ai_requests (at, plugin_id, user_id, task, provider, model, kind, cost_microcents, outcome, estimated, route, origin)
      VALUES (?, ?, ?, 'chat', ?, ?, ?, ?, 'open', ?, 'fixed', ?)`).run(Date.now(), core.CHAT_CALLER, o.userId || null, o.provider, o.model, core.CHAT_KIND, estimate, estimate > 0 ? 1 : 0, o.pot ? o.pot.origin : null).lastInsertRowid;
  }

  function settle(id, r) {
    db().prepare('UPDATE ai_requests SET input_tokens = ?, output_tokens = ?, cost_microcents = ?, estimated = ?, outcome = ?, duration_ms = ? WHERE id = ?')
      .run(r.usage ? r.usage.inputTokens : 0, r.usage ? r.usage.outputTokens : 0, r.micro, r.estimated ? 1 : 0, r.outcome, r.durationMs, id);
  }

  // cap: a request that asks for a few sentences only
  function outputTokens(effort, info, cap) {
    const want = Math.min(effort ? OUTPUT_TOKENS[effort] : OUTPUT_DEFAULT, cap || Infinity);
    return info && info.maxOutput ? Math.min(want, info.maxOutput) : want;
  }

  // bytes, not characters: a Chinese character is a token of its own and three bytes long
  const bytes = (s) => Buffer.byteLength(s || '');
  const textOf = (m) => {
    if (m.role === 'tool') return m.results.reduce((n, r) => n + bytes(r.text), 0);
    // the provider's own blocks travel too (signatures, thinking)
    return bytes(m.text) + bytes(JSON.stringify(m.raw ? m.raw.content : m.calls || []));
  };

  /** The highest price of a round (and of its input alone), in microcents. On the high side: three bytes a token, the whole answer room. */
  function priceOfRound(o, { inputOnly = false } = {}) {
    const size = bytes(o.system.text) + o.messages.reduce((n, m) => n + textOf(m), 0) + bytes(JSON.stringify(o.tools));
    return core.microOf(Math.ceil(size / 3), inputOnly ? 0 : outputTokens(o.effort, o.info, o.maxOutput), priceFor(o.provider, { id: o.model, price: o.info ? o.info.price : null }), core.config().eurPerUsd);
  }

  /**
   * One round.
   * @param {{ userId, provider, model, info, effort, system: {text}, messages: object[], tools: object[],
   *   toolChoice: 'auto'|'none', limitCents: number, timeoutMs: number, signal?: AbortSignal, strictRouting?: boolean,
   *   maxOutput?: number, pot?: { origin: 'watch'|'report', limitCents: number } }} o  pot: a request nobody asked for; it counts for its own limit too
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
    const maxOutputTokens = outputTokens(o.effort, o.info, o.maxOutput);
    const estimate = priceOfRound(o);
    const started = Date.now();
    const used = usedMicro();
    if (estimate > 0 && (used.micro + used.open + estimate > o.limitCents * 1e6 || (o.pot && potMicro().micro + estimate > o.pot.limitCents * 1e6))) {
      settle(reserve(o, 0), { usage: null, micro: 0, estimated: false, outcome: 'ERR_AI_BUDGET', durationMs: 0 });
      fail('ERR_AI_BUDGET', 'the monthly limit of the assistant is used up');
    }
    // no row, no request: what is not written down cannot be counted
    const row = reserve(o, estimate);
    /** What a request cost: said by the provider, by its tokens, else the highest price. */
    const priced = (usage, costUsd, highest = estimate) => {
      if (costUsd != null) return { usage, micro: core.usdToMicro(costUsd, cfg.eurPerUsd), estimated: false };
      if (!usage || (usage.inputTokens === 0 && usage.outputTokens === 0)) return { usage: null, micro: highest, estimated: highest > 0 };
      return { usage, micro: core.microOf(usage.billedInputTokens != null ? usage.billedInputTokens : usage.inputTokens, usage.outputTokens, price, cfg.eurPerUsd), estimated: !!price.estimated };
    };
    try {
      const r = await providers.adapter(o.provider).chat({
        key: core.keyOf(core.providerRow(o.provider)), model: o.model, info: o.info || null, effort: o.effort || null, system: o.system.text, messages: o.messages, tools: o.tools,
        toolChoice: o.toolChoice, maxOutputTokens, timeoutMs: o.timeoutMs, signal: o.signal, strictRouting: o.strictRouting,
      });
      // something was written, though the count says nothing: the count is not to be trusted
      const silent = r.usage && r.usage.outputTokens === 0 && (r.text || r.calls.length);
      const c = priced(silent ? null : r.usage, r.costUsd);
      settle(row, { ...c, outcome: r.finish === 'refused' ? 'refused' : 'ok', durationMs: Date.now() - started });
      return { text: r.text || '', calls: r.calls, finish: r.finish, raw: r.raw, opaque: !!r.opaque, via: r.via || null, usage: c.usage, micro: c.micro, estimated: c.estimated };
    } catch (e) {
      const p = e instanceof http.ProviderError;
      if (!p) logger.warn({ err: e && e.message }, 'ai: chat request failed');
      const kind = p ? e.kind : 'invalid';
      const code = kind === 'timeout' ? 'ERR_TIMEOUT' : (kind === 'aborted' ? 'ERR_AI_ABORTED' : 'ERR_AI_PROVIDER');
      const c = p && turnedAway(e) ? { usage: null, micro: 0, estimated: false } : priced(p ? e.usage : null, p ? e.costUsd : null, p && gaveUp(e) ? priceOfRound(o, { inputOnly: true }) : estimate);
      settle(row, { ...c, outcome: code, durationMs: Date.now() - started });
      const err = new AiError(code, p ? e.message : 'the AI request failed');
      err.kind = kind;
      err.status = p ? e.status : null;
      err.reason = p && e.code === 'no_route' ? 'no_route' : null;
      err.micro = c.micro;
      err.estimated = c.estimated;
      throw err;
    }
  }

  // not sent at all, refused as a request, or overloaded: no model worked on it
  function turnedAway(e) {
    return e.unsent === true || (e.status >= 400 && e.status < 500 && e.status !== 408) || e.status === 503 || e.status === 529;
  }

  // the provider itself said that it failed and wrote nothing: the input at most
  function gaveUp(e) { return e.status >= 500 || e.reported === true; }

  return {
    IDS, seal, priceOfRound, isSealed: (m) => sealed.has(m), stateOf, models, cachedModel, round, usedMicro, potMicro, settleOpen,
    monthKey: core.monthKey, centsOf: core.centsOf, pluginsUsedMicro: core.usedMicro,
  };
};
