'use strict';

// One explanation of the model for one observation (docs/feature-ki-assistent-beobachten.md
// "KI-Erklärung"): one request without tools, made of facts.js only. The model
// decides nothing: its answer is plain text for the person, cut and without
// links; the names come back in when it is shown.

const ai = require('../../ai');
const logger = require('../../../utils/logger');
const notifyText = require('../../notify/text');
const settings = require('./settings');
const assistant = require('../settings');
const { Redactor } = require('../redact');
const { dropLinks } = require('../answer');
const { clean } = require('../plans/text');
const facts = require('./facts');
const time = require('./time');
const { getDb } = require('../../../db/connection');

const PER_DAY = 3;
const MAX_OUTPUT = 2000;
const TEXT_MAX = 600;
const TIMES = { callMs: 120000, retryMs: 3600000 };
const NOBODY = Object.freeze({ users: [], domains: [], devices: [] });

const LANGUAGE = { de: 'Deutsch, in der Anrede „du“', en: 'Englisch' };
const RULES = (lang) => `- Antworte auf ${LANGUAGE[lang] || LANGUAGE.de}, als Fließtext ohne Überschrift, Liste, Auszeichnung, Link oder Quelle.
- Du bekommst nur Zahlen, Uhrzeiten, feste Wörter und Platzhalter wie Gateway-1. Benutze Platzhalter genau so weiter. Erfinde nichts dazu.
- Trenne Gemessenes von Vermutung: Schreibe „wahrscheinlich“, wenn du vermutest, und sage kurz, was sich nicht prüfen lässt. Reicht es für keine Vermutung, sage genau das.
- Schlage keine Änderungen, Befehle oder Programme vor. Mache nichts dramatischer, als es ist.`;
const INSTRUCTIONS = {
  watch: (lang) => `Du erklärst einem Administrator von GateControl (Gateways im Heimnetz, Zigbee-Funk, Internetanschluss) eine Beobachtung. Schreibe zwei bis vier kurze Sätze: die wahrscheinlichste Ursache zuerst, dann, was dafür spricht.\n${RULES(lang)}`,
  report: (lang) => `Du fasst für einen Administrator von GateControl die Zahlen einer Woche zusammen. Schreibe höchstens zwei kurze Sätze: was sich gegenüber der Vorwoche geändert hat und was zuerst dran ist.\n${RULES(lang)}`,
};

/** Requests of today that were sent, whatever came of them. */
function usedToday(now = Date.now()) {
  return getDb().prepare("SELECT COUNT(*) AS n FROM ai_requests WHERE origin = 'watch' AND at >= ? AND outcome <> 'ERR_AI_BUDGET'").get(time.dayStart(now)).n;
}

/** The own limit of the month: { limitCents, usedCents, estimated, level } */
function budget(s = settings.get()) {
  const u = ai.chat.potMicro();
  const limit = s.budgetCents * 1e6;
  return { month: ai.chat.monthKey(), limitCents: s.budgetCents, usedCents: ai.chat.centsOf(u.micro), estimated: u.estimated, level: u.micro >= limit ? 'full' : (u.micro >= limit * 0.8 ? 'warn' : 'ok'), restCents: Math.max(0, settings.limitCents() - s.budgetCents) };
}

/** Why nothing may be sent for this kind ('gateways' | 'zigbee' | 'report') right now, null: go on. */
function blocked(kind, now = Date.now()) {
  const s = settings.get();
  if (!s.ai[kind]) return 'not_allowed';
  const a = assistant.get();
  // what the assistant may not look up does not leave this way either
  if (kind !== 'report' && a.areas.gateways !== true) return 'read_area_off';
  const why = assistant.reason(a);
  if (why) return why === 'budget' ? 'budget' : 'not_ready';
  if (budget(s).level === 'full') return 'budget';
  if (kind !== 'report' && usedToday(now) >= PER_DAY) return 'day_limit';
  return null;
}

/** The answer as plain text: one paragraph, no marks, no address, cut at a sentence. */
function plain(raw, max = TEXT_MAX) {
  const s = clean(dropLinks(String(raw || '').slice(0, 8000), '').replace(/[*_`#>|<[\]]+/g, ' ').replace(/^\s*[-•]\s+/gm, ''), 8000).replace(/\s+([.,;:!?])/g, '$1');
  if (s.length <= max) return s;
  const head = s.slice(0, max - 1);
  const stop = Math.max(head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? '));
  return stop > max / 3 ? head.slice(0, stop + 1) : `${head.replace(/\s+\S*$/, '')}…`;
}

const PLACE_RE = /(?<![\p{L}\p{N}-])((?:Gateway|Gerät|Raum)-\d{1,2})(?![\p{L}\p{N}])/gu;
/** The stored text with the real names → { text, spans }; an unknown placeholder stays as it is. */
function view(stored, names, show = clean) {
  if (!stored) return null;
  const spans = [];
  let last = 0;
  const add = (t, v) => { if (t) spans.push(v ? { text: t, value: true } : { text: t }); };
  for (const m of stored.matchAll(PLACE_RE)) {
    if (!names || !Object.hasOwn(names, m[1])) continue;
    add(stored.slice(last, m.index), false);
    add(show(names[m[1]]), true);
    last = m.index + m[0].length;
  }
  add(stored.slice(last), false);
  return { text: spans.map((x) => x.text).join(''), spans };
}

const current = new Set(); // the requests under way
/** Give up what is under way: the answer is thrown away, what it cost counts. */
function abort() { for (const c of current) c.abort(); }

/**
 * One request. → { text, sent: { at, provider, model, instructions, text, micro, estimated } }; throws { code: 'budget' | 'not_ready' | 'day_limit' | 'provider' | 'empty' | 'aborted', sent? }
 */
async function ask(origin, list, { alive }) {
  const fail = (code, sent) => Object.assign(new Error(code), { code, sent });
  const lang = notifyText.serverLang();
  const body = facts.render(list); // throws for anything that is no fact
  const s = assistant.get();
  let choice;
  try { choice = await assistant.choice(s); } catch (e) { throw fail(e && e.code === 'provider_error' ? 'provider' : 'not_ready'); }
  if (!alive()) throw fail('aborted');
  const redactor = new Redactor(null, { known: NOBODY });
  const system = redactor.system(INSTRUCTIONS[origin](lang));
  const message = redactor.message({ role: 'user', text: body, fixed: true });
  const sent = { at: Date.now(), provider: choice.provider, model: choice.model, instructions: system.text, text: message.text, micro: 0, estimated: false };
  const mine = new AbortController();
  current.add(mine);
  try {
    // counted once more where nothing waits any more: round() writes its row before the first await
    if (origin === 'watch' && usedToday() >= PER_DAY) throw fail('day_limit');
    const r = await ai.chat.round({ userId: null, provider: choice.provider, model: choice.model, info: choice.info, effort: choice.info.efforts[0] || null, system, messages: [message], tools: [], toolChoice: 'none',
      limitCents: s.limitCents, pot: { origin, limitCents: settings.get().budgetCents }, maxOutput: MAX_OUTPUT, timeoutMs: TIMES.callMs, signal: mine.signal, strictRouting: s.openrouterStrict });
    sent.micro = r.micro;
    sent.estimated = r.estimated;
    if (!alive()) throw fail('aborted', sent);
    const text = r.finish === 'refused' ? '' : plain(r.text, origin === 'report' ? 300 : TEXT_MAX);
    if (!text) throw fail('empty', sent);
    return { text, sent };
  } catch (e) {
    if (e.sent || e.code === 'day_limit') throw e;
    if (!alive() || mine.signal.aborted) throw fail('aborted', sent);
    if (e.code === 'ERR_AI_BUDGET') throw fail('budget');
    if (e.code === 'ERR_AI_NOT_CONFIGURED') throw fail('not_ready');
    sent.micro = e.micro || 0;
    sent.estimated = !!e.estimated;
    logger.warn({ err: e.message }, 'assistant watch: no explanation');
    throw fail('provider', sent);
  } finally { current.delete(mine); try { assistant.budgetNotice(); } catch { /* told with the next question */ } }
}

module.exports = { PER_DAY, MAX_OUTPUT, TEXT_MAX, TIMES, usedToday, budget, blocked, plain, view, ask, abort, INSTRUCTIONS };
