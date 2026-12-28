'use strict';

// Days, weeks and clock times in the time zone of the server, also on the days the clock changes.

const router = require('../../notify/router');

const DAY = 86400000;
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

// one formatter for a zone: making one costs more than using it a thousand times
let formatter = null;
function format(ms) {
  const zone = router.serverTz();
  if (!formatter || formatter.zone !== zone) {
    formatter = { zone, f: new Intl.DateTimeFormat('en-GB', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }) };
  }
  return formatter.f.formatToParts(new Date(ms));
}

/** A time as the clock on the wall shows it: { y, m, d, minutes, weekday (0 = Sunday), date: 'YYYY-MM-DD' } */
function local(ms) {
  const p = {};
  for (const x of format(ms)) p[x.type] = Number(x.value);
  const two = (n) => String(n).padStart(2, '0');
  return { y: p.year, m: p.month, d: p.day, minutes: p.hour * 60 + p.minute, seconds: p.second, weekday: new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay(), date: `${p.year}-${two(p.month)}-${two(p.day)}` };
}

function offset(ms) {
  const l = local(ms);
  return Date.UTC(l.y, l.m - 1, l.d, 0, l.minutes, l.seconds) - Math.floor(ms / 1000) * 1000;
}

/** The moment a clock shows `minutes` on this date. Twice that day: the first time. Not at all: right after the gap. */
function at(y, m, d, minutes) {
  const wall = Date.UTC(y, m - 1, d, 0, minutes);
  const tries = [...new Set([offset(wall - DAY), offset(wall + DAY)])].map((o) => wall - o).sort((a, b) => a - b);
  return tries.find((t) => offset(t) === wall - t) ?? tries[tries.length - 1];
}

const dayStart = (ms) => { const l = local(ms); return at(l.y, l.m, l.d, 0); };
/** The start of the day `n` days after (before) the one of ms. */
const dayPlus = (ms, n) => { const l = local(ms); return at(l.y, l.m, l.d + n, 0); };
const parse = (hhmm) => { const m = HHMM_RE.exec(hhmm || ''); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };

/** The next moment after ms on this weekday (0–6, 7: every day) at this time. */
function next(ms, weekday, hhmm) {
  const l = local(ms);
  for (let i = 0; i <= 8; i += 1) {
    const t = at(l.y, l.m, l.d + i, parse(hhmm));
    if (t > ms && (weekday === 7 || new Date(Date.UTC(l.y, l.m - 1, l.d + i)).getUTCDay() === weekday)) return t;
  }
  return null;
}

/** The week before the one of ms: { id: '2026-W52', from, to } (Monday to Monday). */
function lastWeek(ms) {
  const l = local(ms);
  const back = (l.weekday + 6) % 7;
  const to = at(l.y, l.m, l.d - back, 0);
  const from = at(l.y, l.m, l.d - back - 7, 0);
  // the week belongs to the year of its Thursday
  const thursday = new Date(Date.UTC(l.y, l.m - 1, l.d - back - 4));
  const week = 1 + Math.floor((thursday - Date.UTC(thursday.getUTCFullYear(), 0, 1)) / (7 * DAY));
  return { id: `${thursday.getUTCFullYear()}-W${String(week).padStart(2, '0')}`, from, to, monday: { y: l.y, m: l.m, d: l.d - back } };
}

/** Is ms inside these hours ({ from, to })? Equal times: never. */
function within(hours, ms) {
  const from = parse(hours.from);
  const to = parse(hours.to);
  if (from === null || to === null || from === to) return false;
  const cur = local(ms).minutes;
  return from < to ? cur >= from && cur < to : cur >= from || cur < to;
}

module.exports = { DAY, HHMM_RE, local, at, dayStart, dayPlus, parse, next, lastWeek, within };
