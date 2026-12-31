'use strict';

// A long answer goes to the model in parts, and all of them come from the same moment: the whole answer is kept for a
// short while, in memory only. Whoever loses the access loses this with it.

const KEEP_MS = 3 * 60000;
const PER_ACCESS = 2;
const ALL = 20;

const kept = new Map(); // `${accessId} ${key}` → { accessId, text, until }

function sweep(now = Date.now()) { for (const [k, v] of kept) if (v.until <= now) kept.delete(k); }
function keep(accessId, key, text, now = Date.now()) {
  sweep(now);
  const id = `${accessId} ${key}`;
  kept.delete(id);
  const mine = [...kept].filter(([, v]) => v.accessId === accessId).map(([k]) => k);
  for (const k of mine.slice(0, Math.max(0, mine.length - PER_ACCESS + 1))) kept.delete(k);
  while (kept.size >= ALL) kept.delete(kept.keys().next().value);
  kept.set(id, { accessId, text, until: now + KEEP_MS });
}
/** → the whole answer, null when it is gone. */
function find(accessId, key, now = Date.now()) {
  sweep(now);
  const v = kept.get(`${accessId} ${key}`);
  return v ? v.text : null;
}
/** accessId null: of all accesses */
function drop(accessId = null) { for (const [k, v] of kept) if (accessId === null || v.accessId === accessId) kept.delete(k); }

module.exports = { keep, find, drop, sweep, KEEP_MS, _size: () => kept.size };
