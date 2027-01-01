'use strict';

// Names of devices on pages that ask for a confirmation. A name Claude gave a device says what Claude wants it to say: for
// a week the one it had before stands beside it. And a name must not look like an address or like another device.

const { getDb } = require('../../db/connection');
const store = require('./store');

const DAYS = 7;

/**
 * What it was called before Claude renamed it in the last days, as long as it still has that name. target, fn: of the steps;
 * is: its name now; field: where `before` and `after` keep it; given(params, before): what a step without `after` wanted
 * → { value, since } | null
 */
function before(target, fn, is, field, given, now = Date.now()) {
  const steps = getDb().prepare(`SELECT s.before, s.after, s.params, s.state, r.ended_at FROM mcp_request_steps s JOIN mcp_requests r ON r.id = s.request_id
    WHERE s.function = ? AND s.target = ? AND s.state IN ('done', 'attention') AND COALESCE(r.ended_at, r.started_at) > ? ORDER BY r.started_at DESC, r.rowid DESC`).all(fn, target, now - DAYS * 86400000);
  let value = is;
  let was = null;
  // from the name it has now back, as long as one follows from the other: a name the person gave it in between ends it
  for (const s of steps) {
    const old = (store.parse(s.before) || {})[field];
    // nobody knows whether it was done: it was, when the device has that name
    const after = s.after ? store.parse(s.after)[field] : given(store.parse(s.params) || {}, old);
    if (s.state === 'attention' && after !== value) continue;
    if (after !== value || old === undefined) break;
    if (old !== after) { was = { value: old, since: was ? was.since : s.ended_at || now }; value = old; }
  }
  return was && was.value !== is ? was : null;
}
/** → { name, was?, since? } of a device in the VPN */
function deviceOf(id, now = Date.now()) {
  const p = getDb().prepare('SELECT name FROM peers WHERE id = ?').get(id);
  if (!p) return { name: '–' };
  const was = before(`peer:${id}`, 'peers.rename', p.name, 'name', (x, old) => x.name ?? old, now);
  return was && typeof was.value === 'string' ? { name: p.name, was: was.value, since: was.since } : { name: p.name };
}
/** The same of something in the home network. label: the name somebody gave it, null for none; own: what it is called without */
function inHome(target, fn, { label, own }, now = Date.now()) {
  const was = before(target, fn, label, 'label', (x) => (x.name || '').replace(/\s+/g, ' ').trim() || null, now);
  return { name: label || own, ...(was && (was.value || own) !== (label || own) ? { was: was.value || own, since: was.since } : {}) };
}

const fold = (name) => name.toLowerCase().replace(/[\s._-]+/g, '');
/** A domain, or four groups of digits, wherever in it. */
const looksLikeAddress = (name) => /[^\s.]\.[^\s.]/.test(name) || /(?<!\d)\d{1,3}(?:[\s._-]+\d{1,3}){3}(?!\d)/.test(name);
/** Another device whose name only differs in case, dots, dashes or blanks. */
const twin = (name, id) => getDb().prepare('SELECT id, name FROM peers WHERE id <> ?').all(id).some((p) => fold(p.name) === fold(name));

/** Is a device in the VPN called like this, by its name or in DNS? The remote access takes both for the same one then (remote/candidates.js). */
function inVpn(name) {
  const key = require('../remote/candidates').nameKey;
  const mine = [fold(name), key(name)].filter(Boolean);
  return getDb().prepare('SELECT name, hostname FROM peers').all().some((p) => [p.name, p.hostname].some((n) => n && (mine.includes(fold(n)) || (key(n) !== null && mine.includes(key(n))))));
}

/** The other way round: is a device of a home network called like this? */
function atHome(name) {
  const key = require('../remote/candidates').nameKey;
  const mine = [fold(name), key(name)].filter(Boolean);
  return getDb().prepare('SELECT DISTINCT name, hostname FROM netwatch_devices').all().some((d) => [d.name, d.hostname].some((n) => n && (mine.includes(fold(n)) || (key(n) !== null && mine.includes(key(n))))));
}

/** With the person it belongs to beside it. owner goes along unseen: two people can have the same name, and what was shown is compared. */
function withPerson(id) {
  const u = getDb().prepare("SELECT u.id, COALESCE(NULLIF(u.display_name, ''), u.username) AS name FROM peers p JOIN users u ON u.id = p.user_id WHERE p.id = ?").get(id);
  return { device: deviceOf(id), owner: u ? u.id : null, ...(u ? { rest: u.name } : {}) };
}

module.exports = { deviceOf, withPerson, inHome, inVpn, atHome, looksLikeAddress, twin, fold, DAYS };
