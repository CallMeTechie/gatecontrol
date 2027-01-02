'use strict';

// The factors of a person as the access for Claude Code counts them (docs/feature-mcp.md „Welcher Faktor zählt“): which
// one does, from when on a young one does, and what the person hears when a new one is set up.
//
// Whoever slipped one in has an open session of the person: they can change the address, take a device out, mark things
// as read. So the word goes to the devices and by mail, also to the address of before, and comes again (watch) until the
// factor counts. mcp_factors holds one row per factor somebody was told about.
//
// „Das war ich nicht“ on that notice works without signing in, also on a locked phone: it only takes away. The new
// factor goes, every browser session of the person ends, Claude is stopped everywhere — lifting that needs an old factor.
// Pressed too late, when the factor counts already, everything but taking it away still happens, and the person reads what
// is left to do. The only factor of a person stays (else the password alone would sign in) and is blocked for Claude for good.

const { getDb } = require('../../db/connection');
const store = require('./store');
const accesses = require('./accesses');
const notices = require('./notices');
const reauth = require('../reauth');
const activity = require('../activity');
const logger = require('../../utils/logger');

const NOT_ME = 'mcp_factor_not_me';
const KEY_RE = /^mcp-factor:(passkey:[1-9]\d{0,11}|totp:\d{10,14})$/;
const DAY = 86400000;
const LATE_MS = 30 * DAY;  // so long after it counts the notice is there and its button works
const MAILS_A_DAY = 6;     // per person, the first word about a factor always goes out
const GONE_MAX = 3;        // per factor: told at once that a device is gone

const db = () => getDb();
const keyOf = (f) => `${f.kind}:${f.ref}`;
const rowOf = (userId, factor) => db().prepare('SELECT * FROM mcp_factors WHERE user_id = ? AND factor = ?').get(userId, factor) || null;

/**
 * [{ kind: 'passkey' | 'totp', ref, name, since, from, blocked }] — from: ms from which on it counts here, null when its
 * time is over; blocked: the person said it is not theirs, it never counts.
 */
function list(userId, now = Date.now()) {
  const blocked = new Set(db().prepare('SELECT factor, since FROM mcp_factors WHERE user_id = ? AND blocked = 1').all(userId).map((r) => `${r.factor}@${r.since}`));
  return reauth.factorList(userId).map((f) => {
    const no = blocked.has(`${keyOf(f)}@${f.since}`);
    const from = Math.max(accesses.tooNew(userId, f.since, now) || 0, f.since + reauth.FACTOR_WAIT_MS);
    return { ...f, from: !no && from > now ? from : null, blocked: no };
  });
}
const does = (f) => f.from === null && !f.blocked;

/** Does a factor set up at `since` decide here? What reauth asks before it offers one. */
function counts(userId, kind, since, now = Date.now()) {
  const same = list(userId, now).filter((f) => f.kind === kind && f.since === since);
  return same.length > 0 && same.every(does);
}

/** For the page: what a person can confirm with, and what not yet. method: the one that is asked for, as in reauth. */
function view(userId, now = Date.now()) {
  const all = list(userId, now);
  const ok = all.filter(does);
  return {
    ready: ok.length > 0, none: !all.length, method: ok.length ? (ok.some((f) => f.kind === 'passkey') ? 'passkey' : 'totp') : null,
    young: all.filter((f) => f.from !== null).map((f) => ({ kind: f.kind, name: f.name, from: new Date(f.from).toISOString() })),
    blocked: all.filter((f) => f.blocked).map((f) => ({ kind: f.kind, name: f.name })),
  };
}

function when(ms, lang) {
  return new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : 'de-DE', { dateStyle: 'long', timeStyle: 'short', timeZone: require('../notify/router').serverTz() }).format(new Date(ms));
}

/** A moment within the next day or so: „heute, 14:20 Uhr“, „morgen, 14:20 Uhr“. */
function soon(ms, lang, now = Date.now()) {
  const timeZone = require('../notify/router').serverTz();
  const day = (t) => new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date(t));
  const time = new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : 'de-DE', { timeStyle: 'short', timeZone }).format(new Date(ms));
  // noon, so that the change of the clock does not skip or repeat a day
  const next = day(Date.parse(`${day(now)}T12:00:00Z`) + 86400000);
  const word = day(ms) === day(now) ? ['heute', 'today'] : day(ms) === next ? ['morgen', 'tomorrow'] : null;
  if (!word) return when(ms, lang);
  return lang === 'en' ? `${word[1]}, ${time}` : `${word[0]}, ${time} Uhr`;
}

// ─── Telling the person ───

const devicesOf = (userId) => require('../notify/router').devicesOfUsers([userId]).map((d) => d.token_id).sort((a, b) => a - b);
const mailOf = (userId) => (db().prepare('SELECT email FROM users WHERE id = ?').get(userId) || {}).email || null;

/** Now's address, the one when the factor came, and the one before a change in the week before that. */
function addresses(userId, row) {
  const m = db().prepare("SELECT old_email, email_changed_at FROM mcp_marks WHERE kind = 'user' AND ref = ?").get(userId);
  const before = m && m.old_email && m.email_changed_at > row.told_at - 7 * DAY ? m.old_email : null;
  return [...new Set([mailOf(userId), row.mail, before].filter(Boolean).map((a) => String(a).trim().toLowerCase()))];
}

// in memory: after a restart it starts anew, that is some mails at most
const mails = new Map(); // user → [ms]
const goneTold = new Map(); // `user:factor@since` → n
function mayMail(userId, isFirst, now) {
  const list = (mails.get(userId) || []).filter((at) => now - at < DAY);
  if (!isFirst && list.length >= MAILS_A_DAY) return false;
  mails.set(userId, [...list, now]);
  return true;
}

function mail(userId, f, row, isFirst, now) {
  try {
    const email = require('../email');
    if (!email.isSmtpConfigured() || !mayMail(userId, isFirst, now)) return;
    const text = require('../notify/text');
    const lang = text.userLang(userId);
    const body = `${text.t(lang, `push.mail.mcp_factor_${f.kind}`, { when: when(row.counts_at, lang) })}\n\n${text.t(lang, 'push.mail.mcp_factor_help')}\n`;
    for (const to of addresses(userId, row)) {
      Promise.resolve(email.sendMail({ to, subject: text.t(lang, `push.type.mcp_factor_new_${f.kind}`), text: body })).catch((e) => logger.warn({ err: e.message }, 'mcp: mail about a new factor not sent'));
    }
  } catch (e) { logger.warn({ err: e.message }, 'mcp: mail about a new factor not sent'); }
}

/** First word or reminder, on every device and by mail. */
function tell(userId, f, row, now, isFirst = false) {
  mail(userId, f, row, isFirst, now);
  return notices.factor(userId, { ref: keyOf(f), kind: f.kind, when: (lang) => when(row.counts_at, lang), ttlS: Math.round((Math.max(row.counts_at, now) + LATE_MS - now) / 1000) });
}

function first(userId, f, now) {
  db().prepare(`INSERT INTO mcp_factors (user_id, factor, since, counts_at, mail, devices, told_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, factor) DO UPDATE SET since = excluded.since, counts_at = excluded.counts_at, mail = excluded.mail, devices = excluded.devices, told_at = excluded.told_at, reminded = 0, pressed_at = NULL, blocked = 0`)
    .run(userId, keyOf(f), f.since, f.from, mailOf(userId), JSON.stringify(devicesOf(userId)), now);
  return tell(userId, f, rowOf(userId, keyOf(f)), now, true);
}

const owners = () => [...new Set(store.accesses().map((a) => a.owner_user_id).filter((id) => id != null))];

/** A factor was set up (services/loginFactors.js). Only for a person with an access, also one that is switched off. */
function added(userId, kind, now = Date.now()) {
  if (!owners().includes(userId)) return null;
  const f = list(userId, now).filter((x) => x.kind === kind && x.from !== null).sort((a, b) => b.since - a.since || b.ref - a.ref)[0];
  return f ? first(userId, f, now) : null;
}

/**
 * Every half minute: the word again after a day, on the day before it counts (half of a shorter wait) and as soon as a
 * device that got it is gone; the first word for a young factor nobody was told about. → how many were told
 */
function watch(now = Date.now()) {
  let n = 0;
  for (const userId of owners()) {
    const all = list(userId, now);
    for (const f of all) {
      if (f.from === null) continue;
      const row = rowOf(userId, keyOf(f));
      // also one that counted already and does not any more, because an older one went
      if (!row || row.since !== f.since || (row.counts_at <= now && !row.pressed_at)) { first(userId, f, now); n += 1; continue; }
      if (row.counts_at !== f.from) db().prepare('UPDATE mcp_factors SET counts_at = ? WHERE user_id = ? AND factor = ?').run(f.from, userId, row.factor);
      if (row.pressed_at) continue;
      const devices = devicesOf(userId);
      const gone = (store.parse(row.devices) || []).some((d) => !devices.includes(d));
      const last = Math.max(f.from - DAY, row.told_at + (f.from - row.told_at) / 2);
      const step = now >= last ? 2 : (now >= row.told_at + DAY ? 1 : 0);
      if (!gone && step <= row.reminded) continue;
      const key = `${userId}:${row.factor}@${row.since}`;
      const told = goneTold.get(key) || 0;
      if (gone) goneTold.set(key, told + 1);
      db().prepare('UPDATE mcp_factors SET reminded = ?, devices = ? WHERE user_id = ? AND factor = ?').run(Math.max(step, row.reminded), JSON.stringify(devices), userId, row.factor);
      if (step <= row.reminded && told >= GONE_MAX) continue;
      tell(userId, f, { ...row, counts_at: f.from }, now);
      n += 1;
    }
  }
  // over: long after it counts, or it is gone. What is blocked stays as long as the factor does.
  for (const r of db().prepare('SELECT user_id, factor, since, counts_at, blocked FROM mcp_factors WHERE blocked = 1 OR counts_at <= ?').all(now)) {
    if ((!r.blocked && r.counts_at <= now - LATE_MS) || !reauth.factorList(r.user_id).some((f) => keyOf(f) === r.factor && f.since === r.since)) db().prepare('DELETE FROM mcp_factors WHERE user_id = ? AND factor = ?').run(r.user_id, r.factor);
  }
  if (goneTold.size > 1000) goneTold.clear();
  return n;
}

// ─── „Das war ich nicht“ ───

/** The person says it was somebody else: once per factor, up to a month after it counts. → did anything happen? */
function notMe(userId, key, now = Date.now()) {
  const m = KEY_RE.exec(String(key || ''));
  if (!m) return false;
  if (!db().prepare('UPDATE mcp_factors SET pressed_at = ? WHERE user_id = ? AND factor = ? AND pressed_at IS NULL AND blocked = 0 AND counts_at > ?').run(now, userId, m[1], now - LATE_MS).changes) return false;
  require('./index').stopAll({ userId, ip: null });
  const all = list(userId, now);
  const f = all.find((x) => keyOf(x) === m[1] && x.since === rowOf(userId, m[1]).since);
  let removed = false;
  // one that counts by now is not taken away: from a locked phone that would be a way to weaken the sign-in
  const stays = !!f && f.from === null;
  if (f && f.from !== null) {
    const block = () => db().prepare('UPDATE mcp_factors SET blocked = 1 WHERE user_id = ? AND factor = ?').run(userId, m[1]);
    if (all.length === 1) block();
    else {
      try {
        if (f.kind === 'passkey') require('../adminPasskeys').remove(userId, f.ref, null);
        else require('../adminTwoFactor').disable(userId, null);
        removed = true;
      } catch (e) { block(); logger.error({ err: e.message, userId }, 'mcp: the new factor could not be removed, it is blocked instead'); }
    }
  }
  let ended = 0;
  // also the remote sessions of those sign-ins
  try { ended = require('../../middleware/sessionStore').prototype.destroyByUserId.call(null, userId); } catch (e) { logger.error({ err: e.message, userId }, 'mcp: sessions not ended'); }
  activity.log('mcp_factor_disowned', `A new sign-in factor was disowned by its person: ${removed ? 'removed' : (stays ? 'still there, it counts already' : 'blocked for Claude Code')}, signed out everywhere, Claude Code stopped`, {
    source: 'user', severity: 'warning', details: { userId, kind: m[1].split(':')[0], removed, sessions: ended },
  });
  if (stays) notices.factorStays(userId, m[1]);
  return true;
}

// ─── Restoring a backup: numbers and names may be others afterwards. In doubt a factor stays blocked. ───

function blockedBefore() {
  return db().prepare("SELECT f.factor, f.since, k.credential_id AS credential FROM mcp_factors f LEFT JOIN admin_passkeys k ON f.factor = 'passkey:' || k.id WHERE f.blocked = 1").all();
}
/** Every factor of anybody that is the same passkey, or of the same kind and set up in the same second. */
function blockedAfter(rows, now = Date.now()) {
  db().prepare('DELETE FROM mcp_factors').run();
  if (!rows.length) return;
  const add = db().prepare('INSERT OR IGNORE INTO mcp_factors (user_id, factor, since, counts_at, told_at, pressed_at, blocked) VALUES (?, ?, ?, ?, ?, ?, 1)');
  const credential = db().prepare('SELECT credential_id FROM admin_passkeys WHERE id = ?');
  for (const { id } of db().prepare('SELECT id FROM users').all()) {
    for (const f of reauth.factorList(id)) {
      const own = f.kind === 'passkey' ? (credential.get(f.ref) || {}).credential_id : null;
      if (rows.some((r) => (r.credential && r.credential === own) || (r.factor.startsWith(`${f.kind}:`) && r.since === f.since))) add.run(id, keyOf(f), f.since, now, now, now);
    }
  }
}

module.exports = { NOT_ME, KEY_RE, list, counts, view, when, soon, added, watch, notMe, blockedBefore, blockedAfter,
  _mailsForTest: (userId, n) => { if (process.env.NODE_ENV === 'test') mails.set(userId, Array(n).fill(Number.MAX_SAFE_INTEGER)); },
};
