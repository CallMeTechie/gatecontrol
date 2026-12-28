'use strict';

// What a model of the provider's list can do in a conversation with tools
// (services/ai/chat.js, the assistant): does it take tools at all, and which
// steps of depth ("effort") it knows, in ascending order — [] when it has none.
//
//   anthropic   the model list says it (capabilities.effort)
//   openrouter  the model list says it (supported_parameters, reasoning)
//   openai      the list has only ids: rules by model series, from the model
//               pages of the documentation (December 2026)
//   gemini      the list says only "thinking": rules by model series, from the
//               table of thinking levels of the documentation (December 2026)
//
// A series these rules do not know gets the steps every current model of the
// provider takes, or none: the provider's default then holds. This file is the
// place for new series — no model id anywhere else.

const LEVELS = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

const upTo = (from, to) => LEVELS.slice(LEVELS.indexOf(from), LEVELS.indexOf(to) + 1);
const known = (list) => LEVELS.filter((l) => list.includes(l));
const num = (v) => (Number.isSafeInteger(v) && v > 0 ? v : null);

/** Preselected step: medium, without it the middle one. */
function defaultOf(levels) {
  if (!levels.length) return null;
  return levels.includes('medium') ? 'medium' : levels[Math.floor((levels.length - 1) / 2)];
}

function entry(o) {
  // one single step is no choice
  const efforts = o.tools && o.efforts.length > 1 ? o.efforts : [];
  return { tools: !!o.tools, efforts, effortDefault: defaultOf(efforts), maxOutput: o.maxOutput || null, contextTokens: o.contextTokens || null,
    maker: o.maker || null, deprecated: !!o.deprecated, rank: o.rank || 0, adaptive: !!o.adaptive, budgets: o.budgets || null };
}

const ok = (c) => !!(c && c.supported === true);

function anthropic(m) {
  const caps = m.capabilities && typeof m.capabilities === 'object' ? m.capabilities : {};
  const e = ok(caps.effort) ? caps.effort : null;
  const created = Date.parse(m.created_at || '');
  return entry({
    tools: true, maker: 'Anthropic',
    efforts: e ? LEVELS.filter((l) => ok(e[l])) : [],
    adaptive: !!(caps.thinking && caps.thinking.types && ok(caps.thinking.types.adaptive)),
    maxOutput: num(m.max_tokens), contextTokens: num(m.max_input_tokens), deprecated: m.lifecycle === 'deprecated',
    // the suggestion: the middle size of the newest series
    rank: (m.line === 'sonnet' ? 2e9 : 1e9) + (Number.isFinite(created) ? Math.floor(created / 86400000) : 0) - (m.lifecycle === 'deprecated' ? 5e9 : 0),
  });
}

/**
 * How a model gives a structured answer without a conversation (gc.ai.extract),
 * from its entry in the model list: { format, quiet }, null without capabilities.
 *   format  it knows structured outputs
 *   quiet   how thinking stays out of a short answer: the type that switches it
 *           off ('disabled' | 'between_tools'), 'low' (effort, where it cannot be
 *           switched off), 'always' (no way), null (it does not think)
 */
function anthropicAnswer(m) {
  const caps = m.capabilities && typeof m.capabilities === 'object' ? m.capabilities : null;
  if (!caps) return null;
  const types = (caps.thinking && caps.thinking.types) || {};
  const off = ['disabled', 'between_tools'].find((t) => ok(types[t])) || null;
  const still = ok(types.adaptive) ? (ok(caps.effort) && ok(caps.effort.low) ? 'low' : 'always') : null;
  return { format: ok(caps.structured_outputs), quiet: off || still };
}

const OPENAI_NO_TOOLS = /(instruct|deep-research|preview|chatgpt|^gpt-3|^gpt-4(?:-|$)|^o1-mini|oss|cyber|rosalind|daybreak)/;

function openaiEfforts(id) {
  if (/^o\d/.test(id)) return upTo('low', 'high');
  const m = /^gpt-(\d+)(?:\.(\d+))?(?:-([a-z]+))?/.exec(id);
  if (!m) return [];
  const major = Number(m[1]);
  const minor = Number(m[2] || 0);
  const kind = m[3] || '';
  if (major < 5 || /chat/.test(id)) return [];
  if (kind === 'pro') return major === 5 && minor >= 2 ? upTo('medium', 'xhigh') : [];
  if (major === 5) {
    if (minor === 0) return upTo('minimal', 'high');
    if (minor === 1) return known(['none', 'low', 'medium', 'high']);
    if (minor <= 5) return known(['none', 'low', 'medium', 'high', 'xhigh']);
    return known(['none', 'low', 'medium', 'high', 'xhigh', 'max']);
  }
  if (major === 6) {
    // the two small sizes and the first middle one can do without reasoning, the others refuse "none"
    const none = kind === 'terra' || kind === 'luna' || (kind === 'sol' && minor === 0);
    return known([...(none ? ['none'] : []), 'low', 'medium', 'high', 'xhigh', 'max']);
  }
  return upTo('low', 'high');
}

function openai(id, m = {}) {
  const v = /^gpt-(\d+)(?:\.(\d+))?(-[a-z]+)?$/.exec(id);
  return entry({
    tools: !OPENAI_NO_TOOLS.test(id) && /^(gpt-\d|o\d|chat-)/.test(id), maker: 'OpenAI', efforts: openaiEfforts(id), deprecated: !!m.shutdown_date,
    // the suggestion: the newest series, there the middle size
    rank: v ? Number(v[1]) * 1000 + (v[3] === '-sol' ? 500 : 0) + Number(v[2] || 0) - (m.shutdown_date || v[3] === '-pro' ? 1e6 : 0) : -1e6,
  });
}

const GEMINI_NO_TOOLS = /(image|banana|tts|audio|live|robotics|computer|gemma|learnlm|aqa|lyria|veo|imagen|omni|decision|deep-research|embedding)/;
// the 2.5 series counts tokens instead of steps
const GEMINI_BUDGETS = Object.freeze({ low: 1024, medium: 8192, high: 24576 });

function gemini(id, m = {}) {
  const v = /^gemini-(\d+)(?:\.(\d+))?-(.+)$/.exec(id);
  const major = v ? Number(v[1]) : 0;
  const minor = v ? Number(v[2] || 0) : 0;
  const rest = v ? v[3] : '';
  // models named without a number
  const name = (/^gemini-([a-z]+)/.exec(id) || [])[1] || '';
  let efforts = [];
  let budgets = null;
  if (m.thinking !== false) {
    if (name === 'helium') efforts = upTo('minimal', 'xhigh');
    else if (major === 4) efforts = /^(neon|hydrogen)/.test(rest) ? upTo('low', 'xhigh') : upTo('low', 'high');
    else if (major === 3 && /^pro/.test(rest)) efforts = minor === 0 ? known(['low', 'high']) : upTo('low', 'high');
    else if (major === 3 && /^flash-lite/.test(rest)) efforts = upTo('minimal', 'high');
    else if (major === 3) efforts = minor <= 6 ? upTo('minimal', 'high') : upTo('low', 'high');
    else if (major === 2 && minor === 5) { efforts = upTo('low', 'high'); budgets = GEMINI_BUDGETS; }
  }
  const tools = /^gemini-/.test(id) && !GEMINI_NO_TOOLS.test(id);
  return entry({
    tools, maker: 'Google', efforts, budgets, maxOutput: num(m.outputTokenLimit), contextTokens: num(m.inputTokenLimit),
    rank: v ? major * 1000 + minor * 10 + (/preview|exp|lite/.test(rest) ? -500 : 0) : 0,
  });
}

function openrouter(m) {
  const params = Array.isArray(m.supported_parameters) ? m.supported_parameters : [];
  const r = m.reasoning && typeof m.reasoning === 'object' ? m.reasoning : null;
  let efforts = [];
  if (r && Array.isArray(r.supported_efforts)) efforts = known(r.supported_efforts).filter((l) => !(l === 'none' && r.mandatory === true));
  // null: the model takes every step — the three every model behind it can map
  else if (r && r.supported_efforts === null) efforts = upTo('low', 'high');
  const maker = /^([^:]{2,40}): /.exec(String(m.name || ''));
  const top = m.top_provider && typeof m.top_provider === 'object' ? m.top_provider : {};
  // a router without a price of its own (negative) says nothing about who answers and what it costs
  const priced = Number(m.pricing && m.pricing.prompt) >= 0 && Number(m.pricing && m.pricing.completion) >= 0;
  return entry({
    tools: params.includes('tools') && priced, maker: maker ? maker[1] : String(m.id).replace(/^~/, '').split('/')[0], efforts,
    maxOutput: num(top.max_completion_tokens), contextTokens: num(m.context_length), deprecated: !!m.expiration_date,
  });
}

module.exports = { LEVELS, defaultOf, anthropic, anthropicAnswer, openai, gemini, openrouter };
