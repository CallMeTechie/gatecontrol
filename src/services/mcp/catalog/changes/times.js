'use strict';

// The times of a profile of the DNS filter, as text for Claude and spelled out for the person: when is what blocked, and
// what is open afterwards that was not before. Pure: no database.
//
//   „mon-fri 20:00-07:00 all; sat,sun 22:00-08:00 social+games“

const { McpError } = require('../../errors');

const DAYS = Object.freeze(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);
const CATEGORIES = () => require('../../../homeDnsCatalog').CATEGORY_IDS;
const DAY = 1440;
const WEEK = 7 * DAY;
const bad = () => new McpError('params', { field: 'times', reason: 'invalid', say: 'For example "mon-fri 20:00-07:00 all; sat,sun 22:00-08:00 social+games". Empty: no times.' });

/** 'mon-wed,sun' → [1, 2, 3, 7] */
function daysOf(text) {
  const out = new Set();
  for (const part of text.split(',')) {
    const [a, b, more] = part.split('-').map((d) => DAYS.indexOf(d));
    if (more !== undefined || a < 0 || b < 0) throw bad();
    for (let d = a; ; d = (d + 1) % 7) { out.add(d + 1); if (b === undefined || d === b) break; }
  }
  return [...out].sort((x, y) => x - y);
}
/** → [{ days, from, to, block, categories }] as the filter stores it. Throws McpError params. */
function parse(text) {
  return text.split(';').map((x) => x.trim().toLowerCase()).filter(Boolean).map((x) => {
    const m = /^([a-z,-]+) +([0-2]\d:[0-5]\d)-([0-2]\d:[0-5]\d) +([a-z+]+)$/.exec(x.replace(/\s+/g, ' ').replace(/ ?, ?/g, ',').replace(/ ?- ?/g, '-'));
    if (!m) throw bad();
    const all = m[4] === 'all';
    const categories = all ? [] : m[4].split('+');
    if (categories.some((c) => !CATEGORIES().includes(c))) throw bad();
    const clock = (t) => t <= '24:00';
    if (!clock(m[2]) || m[2] === '24:00' || !clock(m[3]) || (m[2] === m[3] && m[2] !== '00:00')) throw bad();
    return { days: daysOf(m[1]), from: m[2], to: m[3] === '24:00' && m[2] !== '00:00' ? '00:00' : (m[2] === '00:00' && m[3] === '00:00' ? '24:00' : m[3]), block: all ? 'all' : 'categories', categories: CATEGORIES().filter((c) => categories.includes(c)) };
  });
}
/** The same back, for the way back. */
const write = (list) => list.map((x) => `${x.days.map((d) => DAYS[d - 1]).join(',')} ${x.from}-${x.to} ${x.block === 'all' ? 'all' : x.categories.join('+')}`).join('; ');
const key = (x) => JSON.stringify([x.days, x.from, x.to, x.block, x.categories]);

const minute = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
const clock = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
/** Every minute of the week: is this blocked? what: 'all' or a category (blocked too while everything is) */
function blocked(list, what) {
  const on = new Uint8Array(WEEK);
  for (const x of list) {
    if (x.block !== 'all' && !x.categories.includes(what)) continue;
    const long = (minute(x.to) - minute(x.from) + DAY) % DAY || DAY;
    for (const d of x.days) for (let i = 0; i < long; i += 1) on[((d - 1) * DAY + minute(x.from) + i) % WEEK] = 1;
  }
  return on;
}
/** Minutes of the week → [{ days, from, to }]: one entry for the same span on several days; more than a day is split at midnight. */
function spans(on) {
  const start = on.findIndex((v, i) => v && !on[(i + WEEK - 1) % WEEK]);
  const out = new Map();
  const add = (at, len) => { const k = `${clock(at % DAY)}|${len === DAY && at % DAY === 0 ? '24:00' : clock((at + len) % DAY)}`; out.set(k, [...(out.get(k) || []), Math.floor(at / DAY) % 7 + 1]); };
  if (start < 0) { if (on[0]) for (let d = 0; d < 7; d += 1) add(d * DAY, DAY); } else {
    for (let i = 0; i < WEEK;) {
      const at = (start + i) % WEEK;
      if (!on[at]) { i += 1; continue; }
      let len = 1;
      while (i + len < WEEK && on[(at + len) % WEEK]) len += 1;
      if (len < DAY) add(at, len); else for (let p = 0; p < len;) { const here = (at + p) % WEEK; const part = Math.min(len - p, DAY - (here % DAY)); add(here, part); p += part; }
      i += len;
    }
  }
  return [...out].map(([k, days]) => { const [from, to] = k.split('|'); return { days: [...new Set(days)].sort((a, b) => a - b), from, to }; }).sort((a, b) => a.days[0] - b.days[0] || (a.from < b.from ? -1 : 1));
}
/** What is open with `after` and was blocked with `before` → [{ days, from, to, what }], what: 'all' | a category */
function freed(before, after) {
  const was = blocked(before, 'all');
  const now = blocked(after, 'all');
  const out = spans(was.map((v, i) => (v && !now[i] ? 1 : 0))).map((x) => ({ ...x, what: 'all' }));
  for (const c of CATEGORIES()) {
    const a = blocked(before, c);
    const b = blocked(after, c);
    out.push(...spans(a.map((v, i) => (v && !b[i] && !was[i] ? 1 : 0))).map((x) => ({ ...x, what: c })));
  }
  return out;
}

/** Does an entry of a list settle it? "x.de" is that and everything below, "*.x.de" only what is below. */
const covers = (list, site) => { const b = site.replace(/^\*\./, ''); return list.some((x) => x === site || b.endsWith(`.${x.replace(/^\*\./, '')}`) || (!x.startsWith('*.') && x === b)); };
/**
 * Exceptions a time has of its own count only while no other time blocks as well. What of them is open with `after` and was
 * blocked with `before`, beside what freed() says → [{ site, days, from, to }]
 */
function freedSites(before, after) {
  const out = [];
  const but = (list, site) => list.filter((x) => !covers(x.allowAlways || [], site));
  for (const site of [...new Set(after.flatMap((x) => x.allowAlways || []))].sort()) {
    const on = new Uint8Array(WEEK);
    for (const what of ['all', ...CATEGORIES()]) {
      const [a, b] = [blocked(but(before, site), what), blocked(but(after, site), what)];
      // still blocked for everything else: else freed() has said it
      const rest = blocked(after, what);
      for (let i = 0; i < WEEK; i += 1) if (a[i] && !b[i] && rest[i]) on[i] = 1;
    }
    out.push(...spans(on).map(({ days, from, to }) => ({ site, days, from, to })));
  }
  return out;
}

module.exports = { freedSites, parse, write, key, freed, spans, blocked };
