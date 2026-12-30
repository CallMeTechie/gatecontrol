'use strict';

// The one place that says what may happen with a step: 'off' or 'ask'. Asked
// when a plan is proposed, when it is approved and again before every step.
//
//   decide()   a person asks, approves or runs
//   suggest()  the server itself wants to lay out a plan (docs/feature-ki-assistent-beobachten.md): no account
//              stands behind it, so it has its own, narrower way and can do nothing else
//   barred()   why a step must never run without a person, for a later step: there is no mode, no switch and no
//              way that would let it, decide() keeps it at 'ask' whatever is stored

const { getDb } = require('../../../db/connection');
const settings = require('./settings');

const TRIGGERS = Object.freeze(['chat', 'watch']);
// the only actions the server proposes by itself, always with the target of its rule
const SUGGESTED = Object.freeze(['selftest_run', 'zigbee_check', 'backup_create', 'cert_retry', 'zigbee_channel']);
// never without a person, however often it went well: routes, certificates, muting, allowing a page, the Zigbee channel, setting up something new
const NEVER_ALONE = Object.freeze(['route_on', 'route_off', 'cert_retry', 'problem_mute', 'dns_allow', 'zigbee_channel', 'host_create', 'host_create_login', 'host_publish', 'phone_add']);

/** The account as it is now, null unless it is an active administrator. */
function admin(userId) {
  if (!Number.isSafeInteger(userId)) return null;
  const u = getDb().prepare("SELECT id, username, display_name FROM users WHERE id = ? AND enabled = 1 AND role = 'admin'").get(userId);
  return u ? { id: u.id, username: u.username, name: u.display_name || u.username } : null;
}

function assistantOn() {
  try { return require('../../ai').enabled() && require('../../settings').get('assistant.enabled', '0') === '1'; } catch { return false; }
}

/** 'tainted' (text of others was read on the way) | 'never_alone' | null */
function barred({ action, tainted }) {
  if (tainted !== false) return 'tainted';
  // whatever a plugin offers sets up an access
  if (!action || action.plugin || NEVER_ALONE.includes(action.id)) return 'never_alone';
  return null;
}

/** A mode as it counts for this step. What is barred never gets beyond asking; for the others there is no such mode yet either. */
function ceiling(mode, step) {
  if (barred(step)) return mode === 'ask' || mode === 'auto' ? 'ask' : 'off';
  return mode === 'ask' ? 'ask' : 'off';
}

/**
 * @param {{ action: { id: string, area: string }, trigger: string, tainted?: boolean, actor: object|null, mode?: string }} q
 *   actor: admin() of the person behind it; mode: only for tests, else the setting
 */
function decide({ action, trigger, tainted, actor, mode }) {
  if (!action || !TRIGGERS.includes(trigger) || !actor || !assistantOn()) return 'off';
  if (trigger === 'watch' && !SUGGESTED.includes(action.id)) return 'off';
  if ((action.needs || []).some((a) => ceiling(mode || settings.get().areas[a], { action, tainted }) === 'off')) return 'off';
  return ceiling(mode || settings.get().areas[action.area], { action, tainted: tainted === undefined ? true : !!tainted });
}

/** May the server lay out a plan with this action right now? → null or why not: 'action' | 'disabled' | 'stopped' | 'area_off' */
function suggest(action) {
  if (!action || !SUGGESTED.includes(action.id)) return 'action';
  if (!assistantOn()) return 'disabled';
  if (settings.stopped()) return 'stopped';
  return settings.get().areas[action.area] === 'ask' ? null : 'area_off';
}

module.exports = { decide, suggest, barred, ceiling, admin, assistantOn, TRIGGERS, SUGGESTED, NEVER_ALONE };
