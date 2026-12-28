'use strict';

// The weekly report (docs/feature-ki-assistent-beobachten.md "Wochenbericht"): numbers
// of the server, from the areas that are on. The model may write the one or two
// sentences at the top; it gets sums only. A quiet week costs nothing and rings nowhere.

const { getDb } = require('../../../db/connection');
const eventBus = require('../../eventBus');
const text = require('../plans/text');
const planStore = require('../plans/store');
const { WatchError } = require('./errors');
const explain = require('./explain');
const notices = require('./notices');
const settings = require('./settings');
const sources = require('./sources');
const store = require('./store');
const time = require('./time');
const wording = require('./wording');

const AT = 7 * 60 + 40; // Monday, 07:40
const LATE_DAYS = 2;    // made up until Tuesday evening
const KEEP = 26;
const ID_RE = /^(\d{4})-W(\d{2})$/;
const db = () => getDb();
const MIN = 60000;

const sum = (list) => list.reduce((a, b) => a + b, 0);
const rowOf = (r) => r && { ...r, data: store.parse(r.data) };
const row = (id) => (ID_RE.test(String(id || '')) ? rowOf(db().prepare('SELECT * FROM assistant_reports WHERE id = ?').get(id)) : null);

/** Minutes a gateway was away between two times. */
function away(id, from, to) {
  const list = sources.drops(id, from - 7 * time.DAY, to);
  return sum(list.map((d) => Math.max(0, Math.round((Math.min(to, d.end || to) - Math.max(from, d.at)) / MIN))));
}

async function numbers({ from, to }, { areas, since, now }) {
  const before = from - (to - from);
  const at = (sql, ...a) => db().prepare(sql).get(...a).n;
  const origin = db().prepare('SELECT COALESCE(SUM(cost_microcents), 0) AS n FROM ai_requests WHERE origin IS NOT NULL AND at >= ? AND at < ?').get(from, to).n;
  const data = {
    from, to, partial: !since || since > from + time.DAY,
    numbers: {
      open: store.countOpen(), opened: at('SELECT COUNT(*) AS n FROM assistant_observations WHERE opened_at >= ? AND opened_at < ?', from, to), self: at("SELECT COUNT(*) AS n FROM assistant_observations WHERE state = 'self' AND ended_at >= ? AND ended_at < ?", from, to),
      done: at("SELECT COUNT(*) AS n FROM assistant_observations WHERE state = 'done' AND end_code IN ('plan', 'person') AND ended_at >= ? AND ended_at < ?", from, to),
      plansProposed: at(`SELECT COUNT(*) AS n FROM assistant_plans WHERE "trigger" = 'watch' AND created_at >= ? AND created_at < ?`, from, to),
      plansApproved: at(`SELECT COUNT(*) AS n FROM assistant_plans WHERE "trigger" = 'watch' AND decision = 'approved' AND decided_at >= ? AND decided_at < ?`, from, to), costCents: require('../../ai').chat.centsOf(origin),
    },
    gateways: null, internet: null, certificates: null, backups: null, zigbee: null,
  };
  const known = since && since <= before + time.DAY; // the week before was watched as well
  if (areas.gateways !== 'off') {
    const span = Math.max(1, (to - Math.max(from, since || from)) / MIN);
    data.gateways = sources.gateways().map((g) => { const m = away(g.id, from, to); return { name: g.name, minutes: m, percent: Math.max(0, Math.floor((1 - Math.min(m, span) / span) * 1000) / 10), minutesBefore: known ? away(g.id, before, from) : null }; });
  }
  if (areas.internet !== 'off') {
    data.internet = sources.homes().map(({ g, ids }) => { const list = sources.outagesOf(ids, before); return { name: g.name, outages: list.filter((o) => o.start_at >= from && o.start_at < to).length, outagesBefore: list.filter((o) => o.start_at < from).length }; });
  }
  if (areas.certs !== 'off') { const list = sources.certs(); data.certificates = { all: list.length, valid: list.filter((h) => h.days_left != null && h.days_left > 0).length }; }
  if (areas.backups !== 'off') {
    const files = (await require('../../autobackup').listBackupFilesWithInfo()).filter((f) => Date.parse(f.created) >= from && Date.parse(f.created) < to);
    data.backups = { all: files.length, complete: files.filter((f) => f.size > 0 && !(f.incomplete && f.incomplete.length)).length };
  }
  if (areas.zigbee !== 'off') {
    const last = db().prepare('SELECT data FROM assistant_reports WHERE created_at < ? ORDER BY created_at DESC LIMIT 1').get(now);
    const old = last ? store.parse(last.data).zigbee || [] : [];
    data.zigbee = sources.gateways().map((g) => { const d = sources.zigbeeOf(g.id); return d && d.diag.score != null ? { id: g.id, name: g.name, score: d.diag.score, scoreBefore: (old.find((x) => x.id === g.id) || {}).score ?? null } : null; }).filter(Boolean);
  }
  data.todo = store.where("state = 'open' ORDER BY level DESC, opened_at LIMIT 10").map((o) => ({ observationId: o.id, title: { k: `assistant.watch.${o.rule}.${o.variant}.title`, p: o.params } }));
  return data;
}

/** Sums only: nothing of a single gateway, no placeholder. */
function factsOf(d) {
  const f = (l, v) => (Number.isSafeInteger(v) ? [{ l, v }] : []);
  const all = (list, k) => (list && list.length && list.every((x) => x[k] != null) ? sum(list.map((x) => x[k])) : null);
  const worst = (k) => (d.zigbee && d.zigbee.length && d.zigbee.every((x) => x[k] != null) ? Math.min(...d.zigbee.map((x) => x[k])) : null);
  return [...f('opened', d.numbers.opened), ...f('open', d.numbers.open), ...f('solved', d.numbers.self), ...f('done', d.numbers.done), ...f('plans', d.numbers.plansProposed), ...f('approved', d.numbers.plansApproved),
    ...f('gateways', d.gateways ? d.gateways.length : null), ...f('off_minutes', all(d.gateways, 'minutes')), ...f('off_before', all(d.gateways, 'minutesBefore')), ...f('inet_week', all(d.internet, 'outages')), ...f('inet_before', all(d.internet, 'outagesBefore')),
    ...f('certs_ok', d.certificates ? d.certificates.valid : null), ...f('certs_all', d.certificates ? d.certificates.all : null), ...f('backups_ok', d.backups ? d.backups.complete : null), ...f('backups_all', d.backups ? d.backups.all : null), ...f('zigbee', worst('score')), ...f('zigbee_before', worst('scoreBefore'))];
}

/** The report of the week that ended, once, from Monday 07:40 to Tuesday evening. */
async function make(now, { alive, areas, since }) {
  const w = time.lastWeek(now);
  const from = time.at(w.monday.y, w.monday.m, w.monday.d, AT);
  if (now < from || now >= time.at(w.monday.y, w.monday.m, w.monday.d + LATE_DAYS, 0) || row(w.id) || settings.state().reported === w.id) return null;
  // switched on after that week: there is nothing to tell
  if (!since || since >= w.to) return null;
  const data = await numbers(w, { areas, since, now });
  if (!alive() || !settings.get().report || row(w.id)) return null;
  const n = data.numbers;
  const quiet = !n.opened && !n.open && !n.plansProposed && !n.done;
  db().prepare('INSERT INTO assistant_reports (id, created_at, quiet, data) VALUES (?, ?, ?, ?)').run(w.id, now, quiet ? 1 : 0, JSON.stringify(data));
  settings.setState({ reported: w.id }); // deleted by a person: it does not come back
  if (quiet) return w.id;
  notices.report(w.id, n.open);
  if (!explain.blocked('report', now)) {
    try {
      const r = await explain.ask('report', factsOf(data), { alive: () => alive() && settings.get().ai.report });
      db().prepare('UPDATE assistant_reports SET ai_text = ? WHERE id = ?').run(r.text, w.id);
    } catch { /* the sentence of the server stays */ }
  }
  eventBus.publish('assistant_observation', { id: w.id, state: 'report' });
  return w.id;
}

/** Rows of a table with the names as everywhere else: no direction characters, one line, cut. */
const named = (list) => list && list.map(({ id, ...x }) => { void id; return { ...x, name: text.clean(x.name) }; });

function view(r, lang) {
  const d = r.data;
  const n = d.numbers;
  const t = (k, p = {}) => text.render(text.make(`assistant.report.${k}`, p), lang);
  const title = r.quiet ? 'title.quiet' : (n.open === 0 ? 'title.solved' : (n.open === 1 ? 'title.one' : 'title.many'));
  const { todo, numbers: _n, from, to, partial, ...parts } = d;
  void _n;
  return {
    id: r.id, from: new Date(from).toISOString(), to: new Date(to).toISOString(), partial, quiet: r.quiet === 1, by: r.ai_text ? 'ai' : 'rule', title: t(title, { count: n.open }),
    say: r.ai_text ? { text: r.ai_text, spans: [{ text: r.ai_text }] } : (r.quiet ? t('say.quiet') : t('say.numbers', { opened: n.opened, self: n.self })), numbers: n, ...parts, gateways: named(d.gateways), internet: named(d.internet), zigbee: named(d.zigbee),
    todo: todo.map((x) => { const o = store.get(x.observationId); const p = o && o.plan_id ? planStore.plan(o.plan_id) : null; return { observationId: x.observationId, title: text.render(wording(x.title), lang), planId: p && p.state === 'open' ? p.id : null }; }),
  };
}
const list = (limit, lang) => ({ reports: db().prepare('SELECT * FROM assistant_reports ORDER BY id DESC LIMIT ?').all(Math.min(KEEP, limit)).map((r) => view(rowOf(r), lang)) });
function get(id, lang) { const r = row(id); if (!r) throw new WatchError('not_found'); return view(r, lang); }
function remove(id) { if (!row(id)) throw new WatchError('not_found'); db().prepare('DELETE FROM assistant_reports WHERE id = ?').run(id); }

module.exports = { make, factsOf, list, get, remove, ID_RE };
