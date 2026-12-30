'use strict';

// How often a sudo password may be tried (docs/feature-ssh-files.md): 2 wrong ones per person and device, then a pause
// of 15 minutes. Many systems lock the whole account after 3 (pam_faillock) — GateControl must not be what locks the
// person out of their server. Counted when the try starts, so that two at once are two. In memory only.

const MAX = 2;
const PAUSE_MS = 15 * 60 * 1000;
const KEEP_MAX = 5000;
const wrong = new Map(); // key → { n, until }

function keyOf(userId, target) { return `${Number(userId)}\n${String(target)}`; }

function entry(key, now) {
  const e = wrong.get(key);
  if (e && now >= e.until) { wrong.delete(key); return null; }
  return e || null;
}

/** Take one try → { ok: true, left } | { ok: false, waitMs }. A right password gives it back with right(). */
function take(userId, target, now = Date.now()) {
  const key = keyOf(userId, target);
  const e = entry(key, now);
  if (e && e.n >= MAX) return { ok: false, waitMs: e.until - now };
  const n = (e ? e.n : 0) + 1;
  wrong.delete(key);
  if (wrong.size >= KEEP_MAX) wrong.delete(wrong.keys().next().value);
  wrong.set(key, { n, until: now + PAUSE_MS });
  return { ok: true, left: MAX - n };
}

/** The password was right: nothing counts any more. */
function right(userId, target) { wrong.delete(keyOf(userId, target)); }

/** The try did not reach the password (no connection, no sudo …): it does not count. */
function giveBack(userId, target) {
  const key = keyOf(userId, target);
  const e = wrong.get(key);
  if (!e) return;
  if (e.n <= 1) wrong.delete(key); else e.n--;
}

module.exports = { take, right, giveBack, MAX, PAUSE_MS, _reset: () => wrong.clear() };
