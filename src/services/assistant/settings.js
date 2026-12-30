'use strict';

// Settings of the assistant (settings rows assistant.*, docs/feature-ki-assistent.md
// "Einstellungen") and its own monthly limit. Off after the installation.
// Provider, model and depth are the assistant's own choice, apart from the
// default provider of the plugins; the keys come from „KI-Anbieter“.

const settings = require('../settings');
const ai = require('../ai');
const activity = require('../activity');
const { AREAS, DEFAULT_AREAS, NEVER, TOOLS, offered } = require('./tools');
const prompt = require('./prompt');
const { LEVELS } = require('../ai/providers/efforts');
const text = require('../notify/text');
const logger = require('../../utils/logger');

const LIMITS = Object.freeze({
  limitCents: Object.freeze({ min: 0, max: ai.LIMITS.budgetCentsMax, def: 2000 }), // 20 €
  historyDays: Object.freeze({ min: 1, max: 365, def: 30 }),
  perHour: Object.freeze({ min: 1, max: 500, def: 30 }),
});
const K = Object.freeze({
  enabled: 'assistant.enabled', provider: 'assistant.provider', models: 'assistant.models', limitCents: 'assistant.limit_cents', replaceDeviceNames: 'assistant.replace_device_names',
  areas: 'assistant.areas', historyDays: 'assistant.history_days', perHour: 'assistant.per_hour', openrouterStrict: 'assistant.openrouter_strict', budgetNotified: 'assistant.budget_notified',
});
const NAMES = Object.freeze({ anthropic: 'Claude (Anthropic)', openai: 'ChatGPT (OpenAI)', gemini: 'Gemini (Google)', openrouter: 'OpenRouter' });
const MODEL_RE = /^[A-Za-z0-9~][A-Za-z0-9._:/@+~-]{0,199}$/;
const SWITCHES = Object.freeze(AREAS.filter((a) => a !== 'handbook'));

class SettingsError extends Error {
  constructor(code, field, message) { super(message || code); this.code = code; this.field = field || null; }
}

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
function json(key) { try { const v = JSON.parse(settings.get(key, '{}') || '{}'); return isObj(v) ? v : {}; } catch { return {}; } }
function int(key, l) { const n = Number(settings.get(key, null)); return settings.get(key, null) !== null && Number.isSafeInteger(n) && n >= l.min && n <= l.max ? n : l.def; }

/** The remembered choice of a provider: { model, effort } (nulls without one). */
function choiceOf(id, all = json(K.models)) {
  const c = isObj(all[id]) ? all[id] : {};
  return { model: typeof c.model === 'string' && MODEL_RE.test(c.model) ? c.model : null, effort: LEVELS.includes(c.effort) ? c.effort : null };
}

/** What the provider called the chosen model when it was last seen: { name, effort } — the list itself is only in memory, gone after a restart. */
function seenOf(id, model) {
  const c = json(K.models)[id];
  const fits = isObj(c) && !!model && c.model === model;
  return { name: fits && typeof c.name === 'string' && c.name ? c.name.slice(0, 200) : null, effort: fits && LEVELS.includes(c.depth) ? c.depth : null };
}
const seen = (info) => ({ name: info.name, ...(info.effortDefault ? { depth: info.effortDefault } : {}) });
/** The choices of all providers as they are stored, the one of `id` replaced. */
function stored(id, choice) {
  const all = json(K.models);
  return JSON.stringify(Object.fromEntries(ai.chat.IDS.map((x) => [x, x === id ? choice : { ...(isObj(all[x]) ? all[x] : {}), ...choiceOf(x, all) }])));
}

function get() {
  const provider = settings.get(K.provider, '');
  const p = ai.chat.IDS.includes(provider) ? provider : null;
  const stored = json(K.areas);
  const areas = {};
  for (const a of SWITCHES) areas[a] = typeof stored[a] === 'boolean' ? stored[a] : DEFAULT_AREAS[a];
  return {
    enabled: settings.get(K.enabled, '0') === '1', provider: p, ...(p ? choiceOf(p) : { model: null, effort: null }),
    limitCents: int(K.limitCents, LIMITS.limitCents), replaceDeviceNames: settings.get(K.replaceDeviceNames, '0') === '1', areas,
    historyDays: int(K.historyDays, LIMITS.historyDays), perHour: int(K.perHour, LIMITS.perHour), openrouterStrict: settings.get(K.openrouterStrict, '1') !== '0',
  };
}

// ─── Models ─────────────────────────────────────

/** The model a provider starts with: the text model of „KI-Anbieter“ when it takes tools, else by the rules of the provider file. */
function suggest(id, models) {
  const chosen = ai.providerView(id).modelText;
  if (chosen && models.some((m) => m.id === chosen)) return chosen;
  if (id === 'openrouter') return null;
  const best = models.filter((m) => !m.deprecated && m.rank > 0).sort((a, b) => b.rank - a.rank)[0];
  return best ? best.id : null;
}

function modelView(m) {
  return { id: m.id, name: m.name, maker: m.maker, price: { input: m.price.input, output: m.price.output, estimated: !!m.price.estimated }, efforts: m.efforts, effortDefault: m.effortDefault,
    contextTokens: m.contextTokens, deprecated: m.deprecated };
}

function modelsFailed(e) {
  if (e instanceof ai.AiError && e.code === 'ERR_AI_NOT_CONFIGURED') return new SettingsError(ai.enabled() ? 'no_provider' : 'ai_off');
  if (e instanceof ai.AiError && e.code === 'ERR_AI_PROVIDER') return new SettingsError('provider_error', null, e.message);
  return e;
}

async function models(id, { refresh = false } = {}) {
  if (!ai.chat.IDS.includes(id)) throw new SettingsError('not_found');
  let r;
  try { r = await ai.chat.models(id, { refresh }); } catch (e) { throw modelsFailed(e); }
  const selected = choiceOf(id).model;
  return { provider: id, fetchedAt: new Date(r.fetchedAt).toISOString(), models: r.models.map(modelView), suggested: suggest(id, r.models), selected, selectedMissing: !!selected && !r.models.some((m) => m.id === selected) };
}

/** Provider, model and depth of a question, checked against the provider's list. Throws SettingsError. */
async function choice(s = get()) {
  if (!s.provider || ai.chat.stateOf(s.provider) !== 'ok') throw new SettingsError('no_provider');
  if (!s.model) throw new SettingsError('no_model');
  let list;
  try { list = (await ai.chat.models(s.provider)).models; } catch (e) { throw modelsFailed(e); }
  const info = list.find((m) => m.id === s.model);
  if (!info) throw new SettingsError('model_gone');
  // chosen before names were kept, or renamed by the provider
  if (seenOf(s.provider, s.model).name !== info.name) settings.set(K.models, stored(s.provider, { model: s.model, effort: s.effort, ...seen(info) }));
  // a remembered depth the model does not know (any more): its default, never an invalid request
  const effort = info.efforts.includes(s.effort) ? s.effort : info.effortDefault;
  return { provider: s.provider, model: info.id, info, effort };
}

// ─── Saving ─────────────────────────────────────

/** PUT /settings: only the given fields. Throws SettingsError; → the new settings. */
async function save(b, { ip } = {}) {
  if (!isObj(b)) throw new SettingsError('invalid', 'body');
  const has = (k) => Object.prototype.hasOwnProperty.call(b, k);
  const FIELDS = ['enabled', 'provider', 'model', 'effort', 'limitCents', 'replaceDeviceNames', 'areas', 'historyDays', 'perHour', 'openrouterStrict'];
  for (const k of Object.keys(b)) if (!FIELDS.includes(k)) throw new SettingsError('invalid', 'body');
  const before = get();
  const writes = [];
  for (const k of ['enabled', 'replaceDeviceNames', 'openrouterStrict']) {
    if (!has(k)) continue;
    if (typeof b[k] !== 'boolean') throw new SettingsError('invalid', k);
    writes.push([K[k], b[k] ? '1' : '0']);
  }
  for (const k of ['limitCents', 'historyDays', 'perHour']) {
    if (!has(k)) continue;
    if (!Number.isSafeInteger(b[k]) || b[k] < LIMITS[k].min || b[k] > LIMITS[k].max) throw new SettingsError('invalid', k);
    writes.push([K[k], String(b[k])]);
  }
  if (has('areas')) {
    if (!isObj(b.areas)) throw new SettingsError('invalid', 'areas');
    if (Object.keys(b.areas).some((a) => !AREAS.includes(a)) || (Object.hasOwn(b.areas, 'handbook') && b.areas.handbook !== true)) throw new SettingsError('invalid', 'areas');
    // the names come from the fixed list, never from the input
    const next = {};
    for (const a of SWITCHES) {
      const v = Object.hasOwn(b.areas, a) ? b.areas[a] : before.areas[a];
      if (typeof v !== 'boolean') throw new SettingsError('invalid', 'areas');
      next[a] = v;
    }
    writes.push([K.areas, JSON.stringify(next)]);
  }
  let provider = before.provider;
  if (has('provider')) {
    provider = b.provider === null ? null : ai.chat.IDS.find((id) => id === b.provider);
    if (provider === undefined) throw new SettingsError('invalid', 'provider');
    writes.push([K.provider, provider || '']);
  }
  if (has('model') || has('effort') || (has('provider') && provider)) {
    if (!provider) throw new SettingsError('invalid', 'provider');
    const picked = await pick(provider, b, has);
    if (picked) writes.push([K.models, stored(provider, picked)]);
  }
  for (const [k, v] of writes) settings.set(k, v);
  const after = get();
  const changed = Object.keys(after).filter((k) => JSON.stringify(after[k]) !== JSON.stringify(before[k]));
  if (changed.length) {
    activity.log('assistant_settings_changed', `AI assistant settings changed: ${changed.join(', ')}`, {
      source: 'admin', ipAddress: ip, severity: 'info',
      details: { changed, enabled: after.enabled, ...(changed.includes('limitCents') ? { limitCents: after.limitCents } : {}), ...(changed.includes('areas') ? { areas: after.areas } : {}),
        ...(changed.includes('provider') ? { provider: after.provider } : {}) },
    });
  }
  return after;
}

/** Model and depth to remember for a provider. */
async function pick(id, b, has) {
  const known = choiceOf(id);
  if (has('model') && b.model !== null && (typeof b.model !== 'string' || !MODEL_RE.test(b.model))) throw new SettingsError('invalid', 'model');
  if (has('effort') && b.effort !== null && !LEVELS.includes(b.effort)) throw new SettingsError('invalid', 'effort');
  const naming = (has('model') && b.model !== null) || (has('effort') && b.effort !== null);
  if (has('model') && b.model === null) return { model: null, effort: null };
  if (!naming && known.model && !has('effort')) return null; // back to a provider with a remembered choice
  let list;
  try { list = (await ai.chat.models(id)).models; } catch (e) {
    if (naming) throw modelsFailed(e);
    // choosing a provider works without its list; the model follows later
    logger.debug({ provider: id, err: e.message }, 'assistant: no model suggested');
    return null;
  }
  const model = has('model') ? b.model : (known.model || suggest(id, list));
  if (!model) { if (naming) throw new SettingsError('invalid', 'model'); return null; }
  const info = list.find((m) => m.id === model);
  if (!info) throw new SettingsError('model_gone', 'model');
  let effort = has('effort') ? b.effort : known.effort;
  if (has('effort') && effort !== null && !info.efforts.includes(effort)) throw new SettingsError('effort_invalid', 'effort');
  if (effort !== null && !info.efforts.includes(effort)) effort = null;
  return { model, effort, ...seen(info) };
}

// ─── Limit ──────────────────────────────────────

function budget(s = get()) {
  const u = ai.chat.usedMicro();
  const limit = s.limitCents * 1e6;
  const plugins = ai.config().budgetCents;
  return {
    month: ai.chat.monthKey(),
    assistant: { limitCents: s.limitCents, usedCents: ai.chat.centsOf(u.micro), estimated: u.estimated, level: u.micro >= limit ? 'full' : (u.micro >= limit * 0.8 ? 'warn' : 'ok') },
    plugins: { limitCents: plugins, usedCents: ai.chat.centsOf(ai.chat.pluginsUsedMicro()) },
    maxTotalCents: s.limitCents + plugins,
  };
}

/** Nothing can be asked any more: the limit is reached, or what is left does not cover the first request of the smallest question. */
function usedUp(s = get()) {
  const b = budget(s);
  if (s.limitCents > 0 && b.assistant.level === 'full') return true;
  if (!s.provider || !s.model) return false;
  const info = ai.chat.cachedModel(s.provider, s.model) || null;
  // only OpenRouter's list says what a model costs, or that it is free
  if (!info && s.provider === 'openrouter') return false;
  const effort = info ? (info.efforts.includes(s.effort) ? s.effort : info.effortDefault) : s.effort;
  // with the plans switched on every question carries propose_plan as well, with the orders propose_order
  let plan = null;
  let order = null;
  try { const p = require('./plans'); plan = p.tool(p.anyAdmin(), 'chat'); order = require('./watch').orders.tool(); } catch { plan = null; }
  const least = ai.chat.priceOfRound({ provider: s.provider, model: s.model, info, effort, system: { text: prompt.system({ lang: 'de', maxSteps: 8, plans: !!plan, orders: !!order }) }, messages: [], tools: offered(s.areas).concat(plan || [], order || []) });
  return least > 0 && ai.chat.usedMicro().micro + least > s.limitCents * 1e6;
}

/** The administrators hear of 80 % and of 100 % of the assistant's limit, each once a month (its own row, apart from ai_budget). */
function budgetNotice(reachedNow = false) {
  const s = get();
  if (s.limitCents === 0) return;
  const b = budget(s);
  let told = json(K.budgetNotified);
  if (told.month !== b.month) told = { month: b.month };
  const full = reachedNow || b.assistant.level === 'full';
  const level = full ? 'full' : (b.assistant.level === 'warn' ? 'warn' : null);
  if (!level || told[level] || (level === 'warn' && told.full)) return;
  told[level] = true;
  settings.set(K.budgetNotified, JSON.stringify(told));
  const money = (c) => `${(c / 100).toFixed(2)} €`;
  activity.log(full ? 'assistant_budget_reached' : 'assistant_budget_warning', full
    ? `Monthly limit of the AI assistant reached (${money(b.assistant.usedCents)} of ${money(s.limitCents)}) — it answers again next month`
    : `Monthly limit of the AI assistant at ${Math.floor((b.assistant.usedCents / s.limitCents) * 100)} % (${money(b.assistant.usedCents)} of ${money(s.limitCents)})`, {
    source: 'system', severity: full ? 'warning' : 'info', details: { month: b.month, usedCents: b.assistant.usedCents, limitCents: s.limitCents },
  });
}

// ─── Views ──────────────────────────────────────

/** Why the assistant cannot answer right now, null when it can. */
function reason(s = get(), { limit = true } = {}) {
  if (!ai.enabled()) return 'ai_off';
  if (!s.enabled) return 'disabled';
  if (!s.provider || ai.chat.stateOf(s.provider) !== 'ok') return 'no_provider';
  if (!s.model) return 'no_model';
  if (ai.chat.cachedModel(s.provider, s.model) === null) return 'model_gone';
  if (limit && usedUp(s)) return 'budget';
  return null;
}

function view(lang) {
  const s = get();
  const all = json(K.models);
  return {
    settings: s,
    providers: ai.chat.IDS.map((id) => ({ id, name: NAMES[id], state: ai.chat.stateOf(id), ...choiceOf(id, all) })),
    areas: AREAS.map((a) => ({ id: a, locked: a === 'handbook', on: a === 'handbook' || s.areas[a], label: text.t(lang, `assistant.area.${a}`), hint: text.t(lang, `assistant.area.${a}_hint`),
      tools: [...TOOLS.values()].filter((t) => t.area === a).map((t) => t.name) })),
    never: NEVER.map((id) => ({ id, label: text.t(lang, `assistant.never.${id}`) })),
    limits: Object.fromEntries(Object.entries(LIMITS).map(([k, l]) => [k, { min: l.min, max: l.max }])),
    budget: budget(s),
    aiEnabled: ai.enabled(),
  };
}

module.exports = { SettingsError, LIMITS, K, NAMES, seenOf, get, save, models, choice, suggest, budget, budgetNotice, usedUp, reason, view };
