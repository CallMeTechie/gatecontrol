'use strict';

// Somebody unblocked the internet on a PC by hand while the kill switch blocked it. The app says so as soon as it reaches the
// server again (docs/feature-client-policies.md "Notausgang"). Kept in the log only.

const { getDb } = require('../db/connection');
const activity = require('./activity');

const EVENT = 'killswitch_freed';
const MAX = 10;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const OLDEST_MS = 90 * 24 * 3600 * 1000;
const AHEAD_MS = 5 * 60 * 1000;

/** What an app sends → the times, each once, oldest first; null: not what it sends. */
function parse(at) {
  if (!Array.isArray(at) || !at.length || at.length > MAX) return null;
  if (!at.every((x) => typeof x === 'string' && ISO.test(x) && Number.isFinite(Date.parse(x)))) return null;
  return [...new Set(at)].sort();
}

/**
 * Writes down what is not there yet (an app that got no answer sends the same again). Administrators are told once per report,
 * and only when the policy prescribes the kill switch for this device. → how many are new
 */
function report(peer, times, { required = false, ip = null, now = Date.now() } = {}) {
  const known = getDb().prepare("SELECT 1 FROM activity_log WHERE event_type = ? AND json_valid(details) AND json_extract(details, '$.peerId') = ? AND json_extract(details, '$.at') = ?");
  const fresh = times.filter((at) => !known.get(EVENT, peer.id, at));
  fresh.forEach((at, i) => {
    const t = Date.parse(at);
    const believable = t <= now + AHEAD_MS && t >= now - OLDEST_MS; // else the clock of that PC is wrong
    activity.log(EVENT, `Kill switch: the internet was unblocked by hand on "${peer.name}"${believable ? ` (${at.slice(0, 16).replace('T', ' ')} UTC)` : ''}`, {
      source: 'client', ipAddress: ip, severity: required ? 'warning' : 'info', quiet: !required || i < fresh.length - 1,
      details: { peerId: peer.id, at, required, ...(believable ? {} : { clock: 'wrong' }) },
    });
  });
  return fresh.length;
}

module.exports = { EVENT, parse, report };
