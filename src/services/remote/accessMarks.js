'use strict';

// Access withdrawn while a ticket is being made: the plugin decided with the rights of a moment ago, and there is no
// ticket yet that revoke.js could end. Every withdrawal leaves a mark on what it hit (a person, a login, an app token);
// a request of a person notes where the marks stood when it began (plugins/personContext.js), and sessions.js makes no
// ticket when one came after that.

const KEEP_MS = 10 * 60 * 1000; // longer than any request to a plugin
const marks = new Map(); // 'user:<id>' | 'web:<digest>' | 'app:<token id>' → { seq, at }
let seq = 0;

/** Where the marks stand now. */
function now() { return seq; }

function mark(keys) {
  const at = Date.now();
  for (const [k, m] of marks) if (at - m.at > KEEP_MS) marks.delete(k);
  seq++;
  for (const k of keys) marks.set(k, { seq, at });
}

/** Did one of `keys` lose access after `since` (now() of then)? */
function since(then, keys) { return keys.some((k) => { const m = marks.get(k); return !!m && m.seq > then; }); }

module.exports = { now, mark, since };
