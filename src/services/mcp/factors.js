'use strict';

// The factors of a person as the access for Claude Code counts them (docs/feature-mcp.md „Welcher Faktor zählt“): which
// one does, from when on a young one does, and what the person hears when a new one is set up.
//
// „Das war ich nicht“ on that notice works without signing in, also on a locked phone: it only takes away. The new
// factor goes, every browser session of the person ends, Claude is stopped everywhere — lifting that needs an old factor.

const { getDb } = require('../../db/connection');
const store = require('./store');
const accesses = require('./accesses');
const notices = require('./notices');
const reauth = require('../reauth');
const activity = require('../activity');
const logger = require('../../utils/logger');

const NOT_ME = 'mcp_factor_not_me';
const KEY_RE = /^mcp-factor:(passkey:[1-9]\d{0,11}|totp:\d{10,14})$/;

/** [{ kind: 'passkey' | 'totp', ref, name, since, from }] — from: ms from which on it counts here, null when it does. */
function list(userId, now = Date.now()) {
  return reauth.factorList(userId).map((f) => {
    const from = Math.max(accesses.tooNew(userId, f.since, now) || 0, f.since + reauth.FACTOR_WAIT_MS);
    return { ...f, from: from > now ? from : null };
  });
}

/** For the page: what a person can confirm with, and what not yet. */
function view(userId) {
  const all = list(userId);
  const young = all.filter((f) => f.from !== null);
  return {
    ready: all.some((f) => f.from === null), none: !all.length,
    young: young.map((f) => ({ kind: f.kind, name: f.name, from: new Date(f.from).toISOString() })),
  };
}

function when(ms, lang) {
  return new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : 'de-DE', { dateStyle: 'long', timeStyle: 'short', timeZone: require('../notify/router').serverTz() }).format(new Date(ms));
}

/** A factor was set up (services/loginFactors.js). Only for a person with an access, also one that is switched off. */
function added(userId, kind) {
  if (!store.accesses().some((a) => a.owner_user_id === userId)) return null;
  const f = list(userId).filter((x) => x.kind === kind).sort((a, b) => b.since - a.since || b.ref - a.ref)[0];
  if (!f) return null;
  const from = f.from || Date.now();
  return notices.factor(userId, { ref: `${f.kind}:${f.ref}`, kind, when: (lang) => when(from, lang), ttlS: Math.max(3600, Math.round((from - Date.now()) / 1000)) });
}

/** The person says it was somebody else. → did anything happen? */
function notMe(userId, key) {
  const m = KEY_RE.exec(String(key || ''));
  if (!m) return false;
  const [kind, ref] = m[1].split(':');
  const f = list(userId).find((x) => x.kind === kind && String(x.ref) === ref);
  const mcp = require('./index');
  mcp.stopAll({ userId, ip: null });
  // one that counts by now is not taken away by a press on an old notice
  if (f && f.from !== null) {
    try {
      if (kind === 'passkey') require('../adminPasskeys').remove(userId, f.ref, null);
      else require('../adminTwoFactor').disable(userId, null);
    } catch (e) { logger.error({ err: e.message, userId }, 'mcp: the new factor could not be removed'); }
  }
  let ended = 0;
  // also the remote sessions of those sign-ins
  try { ended = require('../../middleware/sessionStore').prototype.destroyByUserId.call(null, userId); } catch (e) { logger.error({ err: e.message, userId }, 'mcp: sessions not ended'); }
  activity.log('mcp_factor_disowned', 'A new sign-in factor was disowned by its person: removed, signed out everywhere, Claude Code stopped', {
    source: 'user', severity: 'warning', details: { userId, kind, removed: !!(f && f.from !== null), sessions: ended },
  });
  return true;
}

module.exports = { NOT_ME, KEY_RE, list, view, when, added, notMe };
