'use strict';

// Actions a plugin offers the KI-Assistent (docs/feature-ki-assistent-einrichten.md "Aktionen eines Plugins"):
// what plugin.json may say about them. Fixed in the signed package: name, fields, risk, texts. The mechanism is
// the part the core carries out itself; there is one, `enrollment` (a device code of gc.remote.enrollment).

const MAX = 4;
const ID_RE = /^[a-z][a-z0-9_]{1,31}$/;
const FIELD_RE = /^[a-z][a-zA-Z]{0,19}$/;
const CODE_RE = /^[a-z][a-z0-9_]{1,39}$/;
const MECHANISMS = Object.freeze({ enrollment: { permission: 'remote', params: ['name', 'account'] } });
const TEXTS = Object.freeze({ title: 160, before: 160, after: 300, note: 400, undone: 400, registered: 80 });
const KEYS = ['id', 'mechanism', 'risk', 'params', 'texts', 'errors'];

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** { de, en }, both there, plain text, {{…}} only for the given fields; null when not. */
function text(v, max, fields) {
  if (!isObj(v) || Object.keys(v).some((k) => k !== 'de' && k !== 'en')) return null;
  const out = {};
  for (const l of ['de', 'en']) {
    const s = typeof v[l] === 'string' ? v[l].trim() : '';
    if (!s || s.length > max || /[\p{Cc}\p{Cf}\p{Co}]/u.test(s)) return null;
    if ((s.match(/\{\{|\}\}/g) || []).length !== 2 * [...s.matchAll(/\{\{([a-zA-Z]+)\}\}/g)].filter((m) => fields.includes(m[1])).length) return null;
    out[l] = s;
  }
  return out;
}

function validate(raw, permissions, err) {
  if (!Array.isArray(raw) || raw.length > MAX) { err(`assistantActions: at most ${MAX} entries`); return []; }
  const out = [];
  for (const [i, a] of raw.entries()) {
    const bad = (what) => err(`assistantActions[${i}]: ${what}`);
    if (!isObj(a) || Object.keys(a).some((k) => !KEYS.includes(k)) || !ID_RE.test(a.id || '') || out.some((x) => x.id === a.id)) { bad('invalid entry or id'); continue; }
    const m = Object.hasOwn(MECHANISMS, String(a.mechanism)) ? MECHANISMS[a.mechanism] : null;
    if (!m) { bad('mechanism: enrollment'); continue; }
    if (permissions[m.permission] !== true) { bad(`needs permissions.${m.permission}`); continue; }
    if (!['low', 'medium'].includes(a.risk)) { bad('risk: low or medium'); continue; }
    const names = isObj(a.params) ? Object.keys(a.params) : [];
    if (names.length !== m.params.length || !m.params.every((n) => names.includes(n) && FIELD_RE.test(n) && isObj(a.params[n]) && Object.keys(a.params[n]).every((k) => k === 'maxLength') && Number.isInteger(a.params[n].maxLength) && a.params[n].maxLength >= 1 && a.params[n].maxLength <= 100)) { bad(`params: ${m.params.join(', ')} with maxLength`); continue; }
    const texts = {};
    let wrong = !isObj(a.texts) || Object.keys(a.texts).some((k) => !Object.hasOwn(TEXTS, k)) ? 'texts' : null;
    for (const [k, max] of Object.entries(TEXTS)) if (!wrong) { texts[k] = text(a.texts[k], max, names); if (!texts[k]) wrong = `texts.${k}`; }
    const errors = {};
    if (!wrong && a.errors != null) {
      if (!isObj(a.errors) || Object.keys(a.errors).length > 20) wrong = 'errors';
      else for (const [k, v] of Object.entries(a.errors)) { const x = CODE_RE.test(k) ? text(v, 200, names) : null; if (!x) { wrong = `errors.${k.slice(0, 40)}`; break; } errors[k] = x; }
    }
    if (wrong) { bad(wrong); continue; }
    out.push({ id: a.id, mechanism: a.mechanism, risk: a.risk, params: Object.fromEntries(names.map((n) => [n, { maxLength: a.params[n].maxLength }])), texts, errors });
  }
  return out;
}

module.exports = { validate, MECHANISMS, TEXTS, MAX };
