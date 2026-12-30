'use strict';

// How often a sudo password may be tried (docs/feature-ssh-files.md): 2 wrong ones, then a pause of 15 minutes — per
// person and device, and per account on the device whoever tries (`account`: host key and user name; two devices of
// GateControl may lead to the same one). Many systems lock the whole account after 3 (pam_faillock), and sudo has
// counted one more as soon as it asks again. Counted when the try starts, so that two at once are two. In memory only.

const MAX = 2;
const PAUSE_MS = 15 * 60 * 1000;
const KEEP_MAX = 20000;
const wrong = new Map(); // key → { n, until }

function keysOf(userId, target, account) {
  return [`p\n${Number(userId)}\n${String(target)}`, ...(account == null ? [] : [`a\n${String(account)}`])];
}
function entry(key, now) {
  const e = wrong.get(key);
  if (e && now >= e.until) { wrong.delete(key); return null; }
  return e || null;
}

/** Take one try → { ok: true, left } | { ok: false, waitMs }. Then right() or, if nothing was sent, giveBack(). */
function take(userId, target, account = null, now = Date.now()) {
  const keys = keysOf(userId, target, account);
  const at = keys.map((k) => entry(k, now));
  const stop = at.filter((e) => e && e.n >= MAX);
  if (stop.length) return { ok: false, waitMs: Math.max(...stop.map((e) => e.until)) - now };
  if (wrong.size + keys.length > KEEP_MAX) {
    for (const k of [...wrong.keys()]) entry(k, now);
    // full of entries that still count: nobody is forgotten for a new one
    if (wrong.size + keys.length > KEEP_MAX) return { ok: false, waitMs: PAUSE_MS };
  }
  keys.forEach((k, i) => wrong.set(k, { n: (at[i] ? at[i].n : 0) + 1, until: now + PAUSE_MS }));
  return { ok: true, left: MAX - Math.max(...keys.map((k) => wrong.get(k).n)) };
}

/** The password was right: nothing counts any more, on the device neither. */
function right(userId, target, account = null) { for (const k of keysOf(userId, target, account)) wrong.delete(k); }

/** Only for a try whose password was never sent (no err.sent of openRoot): it does not count. */
function giveBack(userId, target, account = null) {
  for (const k of keysOf(userId, target, account)) {
    const e = wrong.get(k);
    if (e && e.n > 1) e.n--; else wrong.delete(k);
  }
}

module.exports = { take, right, giveBack, MAX, PAUSE_MS, KEEP_MAX, _reset: () => wrong.clear(), _size: () => wrong.size };
