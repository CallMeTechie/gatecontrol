'use strict';

// The one place that says what may happen with a step: 'off' or 'ask'. Step 4
// adds 'auto' here, with conditions per action; `trigger` and `tainted` are
// handed in for that already. Asked when a plan is proposed, when it is
// approved and again before every step.

const { getDb } = require('../../../db/connection');
const settings = require('./settings');

const TRIGGERS = Object.freeze(['chat']);

/** The account as it is now, null unless it is an active administrator. */
function admin(userId) {
  if (!Number.isSafeInteger(userId)) return null;
  const u = getDb().prepare("SELECT id, username, display_name FROM users WHERE id = ? AND enabled = 1 AND role = 'admin'").get(userId);
  return u ? { id: u.id, username: u.username, name: u.display_name || u.username } : null;
}

function assistantOn() {
  try { return require('../../ai').enabled() && require('../../settings').get('assistant.enabled', '0') === '1'; } catch { return false; }
}

/** @param {{ action: { area: string }, trigger: string, tainted?: boolean, actor: object|null }} q  actor: admin() of the person behind it */
function decide({ action, trigger, actor }) {
  if (!action || !TRIGGERS.includes(trigger) || !actor || !assistantOn()) return 'off';
  return settings.get().areas[action.area] === 'ask' ? 'ask' : 'off';
}

module.exports = { decide, admin, assistantOn, TRIGGERS };
