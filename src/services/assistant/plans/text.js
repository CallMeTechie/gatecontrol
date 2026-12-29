'use strict';

// The text of a plan: written by the server, never by the model. Stored is the
// key and its values, so everybody reads it in their own language and the check
// sum covers what is said, not how. Rendered as { text, spans }: a real value (a
// name, a domain) is a span of its own, so the page can set it apart and a
// device called "… Risiko niedrig" never passes for text of the plan.
//
//   { k: 'assistant.plan.act.route_off.title', p: { domain: 'x', until: { at: ms }, why: { t: 'key' } } }

const i18n = require('../../notify/text');

const VALUE_MAX = 120;

/** One value: no controls, no invisible, blank-looking or direction characters, no piles of accents, one line, cut. */
function clean(v, max = VALUE_MAX) {
  const s = String(v == null ? '' : v).replace(/[\p{Cf}\p{Co}\p{Cs}\p{Cn}\p{Default_Ignorable_Code_Point}\u2800]/gu, '').replace(/[\p{Cc}\p{Z}\s]+/gu, ' ').replace(/(\p{M}{2})\p{M}+/gu, '$1').trim();
  const c = [...s];
  return c.length > max ? `${c.slice(0, max - 1).join('')}…` : s;
}

/** A text with cleaned values. */
function make(k, p = {}) {
  const out = {};
  for (const [name, v] of Object.entries(p)) {
    if (v == null) continue;
    out[name] = typeof v === 'object' || typeof v === 'number' ? v : clean(v);
  }
  return { k, p: out };
}

function when(ms, lang) {
  const tz = require('../../notify/router').serverTz();
  return new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : 'de-DE', { dateStyle: 'short', timeStyle: 'short', timeZone: tz }).format(new Date(ms));
}

/** The same with a text of a signed package ({ de, en }) in the place of the key: it is kept with the plan, word for word. */
const template = (tpl, p = {}) => ({ tpl: { de: tpl.de, en: tpl.en }, p: make('', p).p });

/** → { text, spans } in the language of the reader, null without a text. */
function render(t, lang) {
  if (!t || (!t.k && !t.tpl)) return null;
  const spans = [];
  const add = (text, value) => { if (text !== '') spans.push(value ? { text, value: true } : { text }); };
  let last = 0;
  const source = t.tpl ? t.tpl[lang === 'en' ? 'en' : 'de'] : i18n.t(lang, t.k);
  for (const m of source.matchAll(/\{\{([a-zA-Z]+)\}\}/g)) {
    add(source.slice(last, m.index), false);
    last = m.index + m[0].length;
    const v = t.p ? t.p[m[1]] : undefined;
    if (v == null) add('–', false);
    else if (typeof v === 'object') add(v.t ? i18n.t(lang, v.t) : when(v.at, lang), false);
    else add(String(v), true);
  }
  add(source.slice(last), false);
  return { text: spans.map((s) => s.text).join(''), spans };
}

module.exports = { clean, make, template, render };
