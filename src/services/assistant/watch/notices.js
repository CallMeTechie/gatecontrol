'use strict';

// What reaches a phone (docs/feature-ki-assistent-beobachten.md "Mitteilungen").
// The texts name nobody and nothing: a locked phone shows them. Only the own
// notices are held back in the quiet hours, limited and bundled; everything
// else of GateControl goes its way as before.

const { getDb } = require('../../../db/connection');
const logger = require('../../../utils/logger');
const planNotices = require('../plans/notices');
const planStore = require('../plans/store');
const settings = require('./settings');
const store = require('./store');
const time = require('./time');

const log = planNotices.log;
const HOUR = 3600000;

/** One notice for several certificates: did an entry of the log behind it name this one? */
function toldHost(type, key, host, row) {
  const from = new Date(row.first_at - 14 * time.DAY).toISOString().slice(0, 19).replace('T', ' ');
  const said = getDb().prepare(`SELECT a.event_type, a.created_at FROM activity_log a, json_each(CASE WHEN json_valid(a.details) THEN a.details ELSE '{}' END, '$.items') i
    WHERE a.event_type IN (?, 'tls_recovered') AND a.created_at >= ? AND json_extract(i.value, '$.host') = ? ORDER BY a.id DESC LIMIT 1`).get(type, from, host);
  // fine again since then: what is wrong now is something new
  if (!said || said.event_type !== type) return false;
  // … and it became a notification (the rule is on)
  return !!getDb().prepare('SELECT 1 FROM notifications WHERE event_type = ? AND collapse_key = ? AND updated_at >= ? LIMIT 1').get(type, key, new Date(Date.parse(`${said.created_at.replace(' ', 'T')}Z`) - 60000).toISOString());
}

/** Did GateControl itself already tell the same? told: [[event type, collapse key?, host?]] */
function told(f, row) {
  if (!f || !f.told || !f.told.length) return false;
  const since = new Date(row.first_at - HOUR).toISOString();
  const seen = getDb().prepare('SELECT 1 FROM notifications WHERE event_type = ? AND updated_at >= ? AND (? IS NULL OR collapse_key = ?) LIMIT 1');
  return f.told.some(([type, key, host]) => (host ? toldHost(type, key, host, row) : !!seen.get(type, since, key || null, key || null)));
}

function revoke(key) {
  try {
    for (const r of getDb().prepare("SELECT id FROM notifications WHERE collapse_key = ? AND source = 'system' AND revoked_at IS NULL").all(key)) require('../../notify/hub').revoke(r.id);
  } catch (e) { logger.warn({ err: e.message }, 'assistant watch: notice not withdrawn'); }
}
const DIGEST = 'assistant-watch:digest';
/** It is over or somebody dealt with it: it disappears from every phone. */
function withdraw(row) {
  if (row.notice !== 'sent' && row.notice !== 'digest') return;
  revoke(`assistant-obs:${row.id}`);
  if (row.notice === 'digest' && !store.where("state = 'open' AND notice = 'digest' AND id <> ?", row.id).length) revoke(DIGEST);
}

const openPlan = (row) => { const p = row.plan_id ? planStore.plan(row.plan_id) : null; return p && p.state === 'open' ? p : null; };

/** One more notice today? */
function room(now, max) {
  const s = settings.state();
  const day = time.local(now).date;
  const n = s.day === day ? s.notices || 0 : 0;
  if (n >= max) return false;
  settings.setState({ day, notices: n + 1 });
  return true;
}
const sentToday = (now) => { const s = settings.state(); return s.day === time.local(now).date ? s.notices || 0 : 0; };

function single(row) {
  const p = openPlan(row);
  if (p) {
    const risk = planNotices.highest(planStore.steps(p.id));
    log('assistant_watch_plan', `AI assistant: a suggestion waits for approval (${row.area})`, { observationId: row.id, planId: p.id, area: row.area, steps: 1, risk });
  } else log('assistant_watch_note', `AI assistant: noticed something (${row.area})`, { observationId: row.id, area: row.area });
}

/**
 * Tell what is due. findings: Map(rule|key → finding) of this look; flood: { … } | null
 */
function tell({ now, findings, flood }) {
  const s = settings.get();
  const due = [];
  for (const row of store.where("state = 'open' AND notice = 'due' ORDER BY level DESC, opened_at")) {
    if (told(findings.get(`${row.rule}|${row.key}`), row)) store.set(row.id, { notice: 'told' });
    else due.push(row);
  }
  // a flood is told once; what comes up while it lasts waits for its end
  if (!due.length || time.within(s.quiet, now) || (flood && flood.told)) return 0;
  const many = due.length > 1;
  if (!room(now, s.maxNotices)) { for (const row of due) store.set(row.id, { notice: 'limit' }); return 0; }
  if (many) {
    // solved while it was held back: only the number
    const first = Math.min(...due.map((r) => r.opened_at));
    const solved = store.where("state = 'self' AND ended_at >= ? AND opened_at IS NOT NULL AND notified_at IS NULL", first).length;
    log('assistant_watch_digest', `AI assistant: ${due.length} observations`, { count: due.length, solved });
  } else single(due[0]);
  if (flood) flood.told = true;
  for (const row of due) store.set(row.id, { notice: many ? 'digest' : 'sent', notified_at: now });
  return 1;
}

/** An order of a person found something: only that person hears of it. */
function order(o, area) { log('assistant_order_fired', `AI assistant: an order found something (${area})`, { orderId: o.id, userId: o.created_by, area }); }
function report(id, open) { log('assistant_week_report', 'AI assistant: the weekly report is there', { report: id, open }); }

module.exports = { told, withdraw, tell, single, order, report, sentToday, log };
