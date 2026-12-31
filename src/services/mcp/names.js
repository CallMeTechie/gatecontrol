'use strict';

// Names of devices on pages that ask for a confirmation. A name Claude gave a device says what Claude wants it to say: for
// a week the one it had before stands beside it. And a name must not look like an address or like another device.

const { getDb } = require('../../db/connection');
const store = require('./store');

const DAYS = 7;

/** → { name, was?, since? } — was: what it was called before Claude renamed it in the last days, when it still has that name. */
function deviceOf(id, now = Date.now()) {
  const p = getDb().prepare('SELECT name FROM peers WHERE id = ?').get(id);
  if (!p) return { name: '–' };
  const steps = getDb().prepare(`SELECT s.before, s.after, r.ended_at FROM mcp_request_steps s JOIN mcp_requests r ON r.id = s.request_id
    WHERE s.function = 'peers.rename' AND s.target = ? AND s.state = 'done' AND COALESCE(r.ended_at, r.started_at) > ? ORDER BY r.started_at DESC, r.rowid DESC`).all(`peer:${id}`, now - DAYS * 86400000);
  let name = p.name;
  let was = null;
  // from the name it has now back, as long as one follows from the other: a name the person gave it in between ends it
  for (const s of steps) {
    const before = (store.parse(s.before) || {}).name;
    const after = (store.parse(s.after) || {}).name;
    if (after !== name || typeof before !== 'string') break;
    if (before !== after) { was = { name: before, since: was ? was.since : s.ended_at || now }; name = before; }
  }
  return was && was.name !== p.name ? { name: p.name, was: was.name, since: was.since } : { name: p.name };
}

const fold = (name) => name.toLowerCase().replace(/[\s._-]+/g, '');
const looksLikeAddress = (name) => /^[^\s]+\.[^\s]+$/.test(name.trim());
/** Another device whose name only differs in case, dots, dashes or blanks. */
const twin = (name, id) => getDb().prepare('SELECT id, name FROM peers WHERE id <> ?').all(id).some((p) => fold(p.name) === fold(name));

module.exports = { deviceOf, looksLikeAddress, twin, fold, DAYS };
