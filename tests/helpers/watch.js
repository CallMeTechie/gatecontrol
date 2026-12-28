'use strict';

// World of the watching (docs/feature-ki-assistent-beobachten.md) on top of the one of the plans: a clock of its own
// (look() moves it), the sources with an outside world replaced by values a test sets. Made-up data only.

const { world } = require('./plans');

/**
 * The clock of the whole process set forward to the next noon in Berlin (TZ of these tests): whatever the hour they run at, none begins
 * in the quiet hours, shortly before midnight (a new day counts anew) or before a fixed time like Monday 07:40. It goes on at its own pace.
 */
function fromNoon() {
  const Real = Date;
  const now = Real.now();
  const noon = new Real(now);
  noon.setHours(12, 0, 0, 0);
  if (noon.getTime() < now) noon.setDate(noon.getDate() + 1);
  const ahead = noon.getTime() - now;
  global.Date = class extends Real {
    constructor(...a) { if (a.length) super(...a); else super(Real.now() + ahead); }
    static now() { return Real.now() + ahead; }
  };
}

const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const OFF = { areas: { certs: 'off', backups: 'off', gateways: 'off', zigbee: 'off', internet: 'off', devices: 'off' }, ai: { gateways: false, zigbee: false, report: false }, orders: false, report: false, quiet: { from: '00:00', to: '00:00' }, budgetCents: 500, maxOpen: 3, maxNotices: 3 };

module.exports = async function watchWorld() {
  fromNoon();
  const w = await world();
  w.W = `${w.A}/watch`;
  Object.assign(w, { MIN, HOUR, DAY });
  w.watch = require('../../src/services/assistant/watch');
  w.wstore = require('../../src/services/assistant/watch/store');
  w.wset = require('../../src/services/assistant/watch/settings');
  w.sources = require('../../src/services/assistant/watch/sources');
  w.watch.stop(); // no timer beside the test
  w.disk = 40;
  require('../../src/services/system').getDiskUsage = async () => (w.disk == null ? null : { percent: w.disk, used: w.disk, total: 100 });
  const tls = require('../../src/services/tlsGuard');
  w.certs = [];
  w.preflight = { ok: true };
  w.retried = [];
  tls.listStatus = () => ({ hosts: w.certs });
  tls.statusFor = (hosts) => hosts.map((h) => w.certs.find((c) => c.host === h) || null);
  tls.preflight = async (h) => (typeof w.preflight === 'function' ? w.preflight(h) : w.preflight);
  tls.retryHost = async (h) => { w.retried.push(h); const c = w.certs.find((x) => x.host === h); Object.assign(c, { state: 'issued', days_left: 89, not_after: new Date(w.t + 89 * DAY).toISOString(), last_error_code: null }); };
  w.cert = (host, state, days, x = {}) => { const c = { host, kind: 'acme', route_id: 1, state, days_left: days, not_after: days == null ? null : new Date(w.t + days * DAY + 3 * HOUR).toISOString(), attempts: 3, last_error_code: state === 'issued' ? null : 'dns', ...x }; w.certs.push(c); return c; };
  const auto = require('../../src/services/autobackup');
  w.files = [];
  auto.listBackupFilesWithInfo = async () => w.files.map((f) => ({ size: 100, incomplete: [], ...f }));
  const zig = require('../../src/services/zigbeeDiag');
  w.diag = null;
  zig.lastDiagnosis = (id) => { if (id !== w.gateway) throw new Error('unsupported'); return w.diag; };
  w.mac = (n) => `00:21:2e:00:00:00:00:${String(n).padStart(2, '0')}`;
  /** devices: [{ name, room?, kind? }]; all of them gone, unless code says otherwise. */
  w.zigbee = (devices, x = {}) => {
    const list = devices.map((d, i) => ({ mac: w.mac(i + 1), kind: 'router', power: 'mains', lqi: 40, flaps24h: 3, state: 'bad', ...d }));
    w.diag = { at: w.t, diag: { score: 60, devices: list, findings: list.length ? [{ code: x.code || 'device_gone', devices: list.map((d) => d.mac), params: x.params || {} }] : [], channel: { current: 11, best: 11, ...x.channel }, host: { undervoltage: { now: false, count: 0 } }, restarts: { count7d: 1 } } };
  };

  w.t = Date.now();
  w.set = async (body) => (await w.me.put(`${w.W}/settings`, body).expect(200)).body;
  /** Let the time pass and look. Every look is a whole one. */
  w.look = async (minutes = 2) => { w.t += minutes * MIN; if (w.diag) w.diag.at = w.t; await w.watch.tick(w.t, { look: true }); };
  /** As the server would do it: every two minutes. */
  w.pass = async (minutes) => { for (let i = 0; i < minutes; i += 2) await w.look(2); };
  w.entry = (type, details, { ago = 0, source = 'system', message = type } = {}) => Number(w.db.prepare('INSERT INTO activity_log (event_type, message, details, source, severity, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(type, message, JSON.stringify(details || {}), source, 'warning', new Date(w.t - ago).toISOString().slice(0, 19).replace('T', ' ')).lastInsertRowid);
  /** An outage of a gateway as the log tells it, that ended. */
  w.drop = (id, { ago = 0, minutes = 5 } = {}) => { w.entry('gateway_offline', { peer_id: id }, { ago }); w.entry('gateway_recovered', { peer_id: id }, { ago: ago - minutes * MIN }); };
  w.online = (id = w.gateway) => w.db.prepare('UPDATE gateway_meta SET alive = 1, last_seen_at = ?, went_down_at = NULL WHERE peer_id = ?').run(Date.now() + 365 * DAY, id);
  /** Away since `ago` (on the clock of the test). */
  w.away = (id, ago = 0) => w.db.prepare('UPDATE gateway_meta SET alive = 0, last_seen_at = ?, went_down_at = ? WHERE peer_id = ?').run(Math.min(Date.now() - 10 * MIN, w.t - ago), w.t - ago, id);
  w.obs = async (state = 'open') => (await w.me.get(`${w.W}/observations?state=${state}`).expect(200)).body.observations;
  w.counts = async () => (await w.me.get(`${w.W}/observations`).expect(200)).body.counts;
  w.ob = async (id) => (await w.me.get(`${w.W}/observations/${id}`).expect(200)).body.observation;
  w.act = async (o, what, body = {}, status = 200) => (await w.me.post(`${w.W}/observations/${o.id}/${what}`, { rev: o.rev, ...body }).expect(status)).body;
  w.notes = (like = 'assistant_%') => w.db.prepare('SELECT event_type, title, body, data, target, collapse_key, revoked_at FROM notifications WHERE event_type LIKE ? ORDER BY id').all(like);
  w.requests = () => w.db.prepare("SELECT * FROM ai_requests WHERE kind = 'chat' ORDER BY id").all();
  w.all = (plan = w.ALL) => w.areas(plan);
  const fresh = w.fresh;
  w.fresh = async () => {
    fresh();
    for (const t of ['assistant_observations', 'assistant_watch_events', 'assistant_watch_mutes', 'assistant_watch_memory', 'assistant_orders', 'assistant_reports', 'assistant_experience', 'ai_requests', 'activity_log', 'inetq_outages', 'netwatch_devices', 'storage_targets', 'backup_targets']) w.db.prepare(`DELETE FROM ${t}`).run();
    w.settings.set('assistant.plans_stopped', '');
    for (const k of ['alerts.resource_disk_threshold', 'autobackup_enabled', 'autobackup_last_run']) w.db.prepare('DELETE FROM settings WHERE key = ?').run(k);
    Object.assign(w, { certs: [], files: [], diag: null, disk: 40, preflight: { ok: true }, retried: [], t: Date.now() });
    w.telemetry();
    w.online();
    w.db.prepare('UPDATE gateway_meta SET update_failure = NULL').run();
    w.db.prepare("UPDATE peers SET name = 'Zuhause' WHERE id = ?").run(w.gateway);
    await w.set(OFF);
    await w.areas(Object.fromEntries(Object.keys(w.ALL).map((k) => [k, 'off'])));
    w.watch.halt(0); // warmed up, nothing remembered
  };
  w.OFF = OFF;
  return w;
};
