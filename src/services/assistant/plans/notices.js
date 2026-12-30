'use strict';

// Notices about plans and their entries in the activity log. The text of a
// notice never holds a name or a domain: a locked phone shows it to everybody.
// services/notify/hub.js makes the buttons „Ansehen“ and „Ablehnen“ of
// assistant_plan_waiting; there is no button that approves.

const { getDb } = require('../../../db/connection');
const activity = require('../../activity');
const logger = require('../../../utils/logger');
const store = require('./store');

const REJECT = 'assistant_plan_reject';
const RISK = ['low', 'medium'];
const highest = (steps) => (steps.some((s) => s.risk === 'medium') ? RISK[1] : RISK[0]);
const keyOf = (id) => `assistant-plan:${id}`;

/** One entry of the activity log; whatever goes wrong here never touches the plan. */
function log(type, message, details, { source = 'assistant', severity = 'info', ip = null } = {}) {
  try { activity.log(type, message, { source, severity, ipAddress: ip, details: source === 'assistant' ? { actor: 'assistant', ...details } : details }); } catch (e) { logger.warn({ err: e.message, type }, 'assistant plan: activity not logged'); }
}

const SENTENCE = {
  assistant_plan_waiting: (n, r) => `AI assistant: a plan with ${n} step${n === 1 ? '' : 's'} (risk ${r}) waits for approval`,
  assistant_plan_closed: () => 'AI assistant: a web address that was still open is closed for sure now',
  assistant_plan_human: () => 'AI assistant: a plan still waits for the step at the computer',
  assistant_plan_done: (n) => `AI assistant: a plan with ${n} step${n === 1 ? '' : 's'} is finished`,
  assistant_plan_failed: () => 'AI assistant: a plan was not finished',
  assistant_plan_attention: () => 'AI assistant: a plan needs a look, the state of a step is not certain',
};
function notice(type, plan) {
  const steps = store.steps(plan.id);
  log(type, SENTENCE[type](steps.length, highest(steps)), { planId: plan.id, steps: steps.length, risk: highest(steps) }, { severity: type === 'assistant_plan_attention' ? 'error' : (type === 'assistant_plan_failed' ? 'warning' : 'info') });
}

/** The place of a step as the log keeps it: an e-mail address only masked. */
const target = (params) => (params && params.email ? { ...params, email: require('../../routeAuth').maskEmail(params.email) } : params);

/** Somebody decided: the question disappears from every phone. */
function withdraw(id) {
  try {
    const rows = getDb().prepare("SELECT id FROM notifications WHERE collapse_key = ? AND event_type IN ('assistant_plan_waiting', 'assistant_plan_human', 'assistant_watch_plan') AND revoked_at IS NULL").all(keyOf(id));
    for (const r of rows) require('../../notify/hub').revoke(r.id);
  } catch (e) { logger.warn({ err: e.message }, 'assistant plan: notice not withdrawn'); }
}

/** The plan a waiting notice of the core is about, null for anything else (a plugin can write any key into its own). */
function planOfNotice(notificationId) {
  const n = getDb().prepare('SELECT source, event_type, collapse_key FROM notifications WHERE id = ?').get(notificationId);
  if (!n || n.source !== 'system' || !['assistant_plan_waiting', 'assistant_watch_plan'].includes(n.event_type)) return null;
  const id = String(n.collapse_key || '').replace(/^assistant-plan:/, '');
  return store.isId(id) ? id : null;
}

module.exports = { REJECT, highest, keyOf, log, notice, target, withdraw, planOfNotice };
