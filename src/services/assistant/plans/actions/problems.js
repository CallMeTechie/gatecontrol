'use strict';

const { texts, ok } = require('./common');
const { PlanError } = require('../errors');
const { getDb } = require('../../../../db/connection');
const i18n = require('../../../notify/text');

const DAY = 86400000;
// What may be muted: a fixed list of faults of the machine. Never a refused login, a missing right, a door lock, a
// certificate, a damaged database — and nothing this list does not name, a new code included.
const MUTABLE = Object.freeze(['storage_worker_restarted', 'storage_timeout', 'event_loop_blocked', 'slow_plugin_db', 'slow_disk', 'plugin_start_timeout',
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EHOSTUNREACH', 'EPIPE']);
// entries of the activity log that are about security or the alarm: a problem that holds one is not muted
const GUARDED = /^(?:wlan_|alarm|malware_|ip_block|vpn_|waf_|tls_|security_|login|app_signin|passkey|account_|password|user_|token_|machine_binding|gateway_ssh|lock_|remote_)/;

const titleOf = (lang, code) => { const k = `lg.code.${code}.title`; return i18n.has(lang, k) ? i18n.t(lang, k) : code; };
const label = (code) => (i18n.has('de', `lg.code.${code}.title`) ? { t: `lg.code.${code}.title` } : code);

/** The stored state; a mute that is over reads as open. */
function read({ code }) {
  const r = getDb().prepare('SELECT status, muted_until FROM log_problems WHERE key = ?').get(`c:${code}`);
  const status = !r || (r.status === 'muted' && !(r.muted_until > Date.now())) ? 'open' : r.status;
  return { code, status, until: status === 'muted' ? r.muted_until : null };
}

async function guarded(code) {
  const events = require('../../../logEvents');
  const problems = require('../../../logProblems');
  for await (const e of events.merged(['activity'], { from: Date.now() - 7 * DAY, to: Date.now(), desc: true })) {
    if (problems.isProblem(e) && problems.keyOf(e) === `c:${code}` && GUARDED.test(e.fields.event || '')) return true;
  }
  return false;
}

module.exports = [{
  id: 'problem_mute', area: 'problems', risk: 'medium', reversible: 'yes', readArea: 'messages', input: { problem: { type: 'string', maxLength: 200 } }, MUTABLE,
  hint: 'gehäuften Fehler des Serverprotokolls 7 Tage stummschalten. problem: sein Titel wie in activity_and_errors',
  resolve(a, t) {
    t.area('messages');
    const want = String(a.problem || '').trim().toLowerCase();
    const known = [...require('../../../logEvents').KNOWN_CODES, ...require('../../tools/events').CAUSES];
    const code = known.find((c) => want && [c, titleOf('de', c), titleOf('en', c)].some((x) => x.toLowerCase() === want));
    if (!code) throw new PlanError('problem_unknown');
    if (!MUTABLE.includes(code)) throw new PlanError('problem_guarded');
    return { code };
  },
  read,
  async prepare({ code }) {
    if (!MUTABLE.includes(code)) throw new PlanError('problem_guarded');
    const s = read({ code });
    if (s.status === 'muted') throw new PlanError('already');
    if (s.status === 'resolved') throw new PlanError('problem_resolved');
    const p = (await require('../../../logProblems').listProblems({ from: Date.now() - 7 * DAY, to: Date.now(), allowed: ['server', 'plugins'], status: s.status })).problems.find((x) => x.key === `c:${code}`);
    if (!p) throw new PlanError('problem_unknown');
    if (await guarded(code)) throw new PlanError('problem_guarded');
    return { key: `problem:${code}`, texts: texts('problem_mute', { problem: label(code) }, { before: { count: p.count } }) };
  },
  // by nobody: the log names the assistant and who approved
  apply({ code }) { return { until: require('../../../logProblems').setState(`c:${code}`, { status: 'muted' }, null).muted_until }; },
  reached: (_p, s) => s.status === 'muted',
  async verify(_p, applied) { return ok('muted', { until: { at: applied.until } }); },
  undo({ code }, before) { require('../../../logProblems').setState(`c:${code}`, { status: before.status }, null); },
}];
