'use strict';

// Hourly checks (src/server.js): backup reminder and resource thresholds
// (CPU, RAM, disk — Settings → Benachrichtigungen → "Regelmäßige Prüfungen").
//
// Each check writes an activity entry (backup_reminder / resource_alert), and
// activity.log hands it to the notification settings: mail to the one
// recipient when the row is ticked, webhooks subscribed to the type.
//
// De-duplication: a check that stays above its threshold alerts once, then
// again only every REALERT_MS (24 h) while it is still above. When the value
// falls back below threshold − HYSTERESIS the resource is "recovered"
// (resource_recovered, info) and the next crossing alerts at once. The state
// survives restarts (setting alerts.check_state, JSON; never sent to clients).
//
// The disks of the gateways (telemetry.disk of the heartbeat) follow the same
// threshold: gateway_disk_alert / gateway_disk_recovered.
//
// Disk usage comes from the same source as GET /api/v1/system/resources
// (services/system.js getResources().disk — `df /`).

const settings = require('./settings');

const K_STATE = 'alerts.check_state';
const REALERT_MS = 24 * 60 * 60 * 1000;
const HYSTERESIS = 5; // percentage points

// What a NEW installation starts with, and what the settings page offers to
// an existing one that never set the value. Nothing is stored for it: a value
// somebody saved (0 = off included) always wins, and an installation without
// the mark (existing before, or restored from its backup) stays at 0.
const K_DEFAULTS_AT = 'alerts.defaults_at';
const RECOMMENDED = Object.freeze({ 'alerts.backup_reminder_days': 14, 'alerts.resource_disk_threshold': 85 });
// A gateway silent for longer: its last reading says nothing about now.
const GATEWAY_STALE_MS = 30 * 60 * 1000;

const RESOURCES = [
  { id: 'cpu', key: 'alerts.resource_cpu_threshold', label: 'CPU', read: (r) => r && r.cpu && r.cpu.percent },
  { id: 'ram', key: 'alerts.resource_ram_threshold', label: 'RAM', read: (r) => r && r.memory && r.memory.percent },
  { id: 'disk', key: 'alerts.resource_disk_threshold', label: 'Disk', read: (r) => r && r.disk && r.disk.percent },
];

function defaultsAt() {
  const n = parseInt(settings.get(K_DEFAULTS_AT, '0'), 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** A new installation (db/seed.js): the recommended values apply until somebody sets others. */
function markNewInstall(now = Date.now()) { settings.set(K_DEFAULTS_AT, String(now)); }

function licensed() {
  try { return require('./license').hasFeature('email_alerts'); } catch { return false; }
}

/** The value in effect (0 = off). The checks are a licensed feature: without it nobody could change a default. */
function value(key) {
  const raw = settings.get(key, null);
  if (raw !== null) return Math.max(0, parseInt(raw, 10) || 0);
  return RECOMMENDED[key] && defaultsAt() && licensed() ? RECOMMENDED[key] : 0;
}

/** { key: recommended value } for the checks nobody ever set on this installation. */
function suggestions() {
  if (defaultsAt()) return {};
  return Object.fromEntries(Object.entries(RECOMMENDED).filter(([k]) => settings.get(k, null) === null));
}

function threshold(key) {
  const n = value(key);
  return Number.isFinite(n) && n > 0 && n <= 100 ? n : 0;
}

/**
 * Pure: one check step. `prev` = { active, since, lastAlert } or undefined.
 * → { action: 'alert' | 'realert' | 'recovered' | null, state }
 * `over` = the value is above the threshold, `clear` = it is low enough to
 * count as recovered (below threshold − hysteresis).
 */
function step(prev, { over, clear, now }) {
  const p = prev && prev.active ? prev : null;
  if (over) {
    if (!p) return { action: 'alert', state: { active: true, since: now, lastAlert: now } };
    if (now - (p.lastAlert || 0) >= REALERT_MS) return { action: 'realert', state: { ...p, lastAlert: now } };
    return { action: null, state: p };
  }
  if (p && clear) return { action: 'recovered', state: { active: false } };
  return { action: null, state: p || { active: false } };
}

function readState() {
  try {
    const s = JSON.parse(settings.get(K_STATE, '{}'));
    return s && typeof s === 'object' && !Array.isArray(s) ? s : {};
  } catch { return {}; }
}

function fmtBytes(n) {
  if (!Number.isFinite(n)) return '?';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return (i ? v.toFixed(1) : String(v)) + ' ' + u[i];
}

/**
 * Run all checks once. `deps` for tests: { now, resources (async fn),
 * lastBackupAt (fn → ms|null), log (fn(type, message, options)) }.
 * Returns the actions taken, e.g. [{ check: 'disk', action: 'alert' }].
 */
async function run(deps = {}) {
  const now = deps.now != null ? deps.now : Date.now();
  const log = deps.log || ((type, message, options) => require('./activity').log(type, message, options));
  const state = readState();
  const actions = [];

  // ── Backup reminder ──
  const backupDays = value('alerts.backup_reminder_days');
  if (backupDays > 0) {
    const last = deps.lastBackupAt ? deps.lastBackupAt() : lastBackupAt();
    const daysSince = last == null ? null : Math.floor((now - last) / 86400000);
    // no backup yet on a new installation: the days count from its first start
    const young = daysSince == null && defaultsAt() > 0 && now - defaultsAt() < backupDays * 86400000;
    const over = !young && (daysSince == null || daysSince >= backupDays);
    const r = step(state.backup, { over, clear: !over, now });
    state.backup = r.state;
    if (r.action === 'alert' || r.action === 'realert') {
      log('backup_reminder', daysSince == null
        ? `No backup yet (reminder after ${backupDays} days)`
        : `No backup in ${daysSince} days (threshold: ${backupDays})`, {
        source: 'system', severity: 'warning', details: { days_since: daysSince, threshold: backupDays },
      });
      actions.push({ check: 'backup', action: r.action });
    } else if (r.action === 'recovered') {
      actions.push({ check: 'backup', action: r.action });
    }
  } else {
    delete state.backup;
  }

  // ── Resources ──
  const active = RESOURCES.map((res) => ({ ...res, threshold: threshold(res.key) })).filter((x) => x.threshold > 0);
  for (const res of RESOURCES) if (!active.some((a) => a.id === res.id)) delete state[res.id];
  if (active.length) {
    let data = null;
    try { data = await (deps.resources ? deps.resources() : require('./system').getResources({ consumer: 'alerts' })); } catch { data = null; }
    for (const res of active) {
      const value = res.read(data);
      if (!Number.isFinite(value)) continue; // no reading (e.g. df failed) — keep the state
      const over = value > res.threshold;
      const r = step(state[res.id], { over, clear: value < res.threshold - HYSTERESIS, now });
      state[res.id] = r.state;
      if (!r.action) continue;
      const details = { resource: res.id, percent: value, threshold: res.threshold };
      if (res.id === 'disk' && data && data.disk) Object.assign(details, { used: data.disk.used, total: data.disk.total });
      if (r.action === 'recovered') {
        log('resource_recovered', `${res.label} usage back to ${value}% (threshold ${res.threshold}%)`, {
          source: 'system', severity: 'success', details,
        });
      } else {
        const extra = res.id === 'disk' && data && data.disk ? ` (${fmtBytes(data.disk.used)} of ${fmtBytes(data.disk.total)})` : '';
        log('resource_alert', `${res.label} usage ${value}% exceeds threshold ${res.threshold}%${extra}`, {
          source: 'system', severity: 'warning', details: { ...details, repeat: r.action === 'realert' },
        });
      }
      actions.push({ check: res.id, action: r.action });
    }
  }

  actions.push(...gatewayDisks(state, threshold('alerts.resource_disk_threshold'), { now, log, gateways: deps.gateways }));

  settings.set(K_STATE, JSON.stringify(state));
  return actions;
}

/** Disk usage a gateway reported → { percent, used, total } or null (older gateways send none). */
function diskOf(lastHealth) {
  let h = lastHealth;
  if (typeof h === 'string') { try { h = JSON.parse(h); } catch { return null; } }
  const d = h && h.telemetry && h.telemetry.disk;
  if (!d || typeof d !== 'object') return null;
  const { used, total } = d;
  if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0 || used < 0 || used > total) return null;
  return { percent: Math.round((used / total) * 100), used, total };
}

function gatewayRows() {
  return require('../db/connection').getDb().prepare(`SELECT p.id, p.name, gm.last_seen_at, gm.last_health
    FROM gateway_meta gm JOIN peers p ON p.id = gm.peer_id WHERE p.peer_type = 'gateway' AND p.enabled = 1 ORDER BY p.id`).all();
}

/**
 * The disks of the gateways: threshold, hysteresis and repetition of the
 * server's own disk. state.gateways = { "<peer id>": step state + percent }.
 * The first check after the update only remembers a disk that is full already
 * (`silent`) — the next notice is the daily repetition, if it still is.
 */
function gatewayDisks(state, limit, { now, log, gateways }) {
  const actions = [];
  const first = !state.gateways || typeof state.gateways !== 'object';
  const prev = first ? {} : state.gateways;
  const next = {};
  state.gateways = next;
  if (!limit) return actions;
  for (const gw of gateways || gatewayRows()) {
    const key = String(gw.id);
    const disk = diskOf(gw.last_health);
    if (!disk || !gw.last_seen_at || now - gw.last_seen_at > GATEWAY_STALE_MS) { if (prev[key]) next[key] = prev[key]; continue; }
    const r = step(prev[key], { over: disk.percent > limit, clear: disk.percent < limit - HYSTERESIS, now });
    if (r.state.active) next[key] = { ...r.state, percent: disk.percent, threshold: limit };
    if (first && r.action === 'alert') { next[key].silent = true; continue; }
    if (!r.action) continue;
    const details = { peer_id: gw.id, peer_name: gw.name, percent: disk.percent, threshold: limit, used: disk.used, total: disk.total };
    if (r.action === 'recovered') {
      if (prev[key].silent) continue;
      log('gateway_disk_recovered', `Disk usage of gateway ${gw.name} back to ${disk.percent}% (threshold ${limit}%)`, { source: 'system', severity: 'success', details });
    } else {
      delete next[key].silent;
      log('gateway_disk_alert', `Disk usage of gateway ${gw.name} ${disk.percent}% exceeds threshold ${limit}% (${fmtBytes(disk.used)} of ${fmtBytes(disk.total)})`, {
        source: 'system', severity: 'warning', details: { ...details, repeat: r.action === 'realert' },
      });
    }
    actions.push({ check: 'gateway_disk', peer_id: gw.id, action: r.action });
  }
  return actions;
}

/** Gateways over the threshold right now (dashboard): [{ peer_id, name, percent, threshold, since }]. */
function fullGatewayDisks() {
  const st = readState().gateways;
  if (!st || typeof st !== 'object') return [];
  return gatewayRows().filter((g) => st[String(g.id)] && st[String(g.id)].active)
    .map((g) => { const s = st[String(g.id)]; return { peer_id: g.id, name: g.name, percent: s.percent, threshold: s.threshold, since: s.since }; });
}

function lastBackupAt() {
  const row = require('../db/connection').getDb()
    .prepare("SELECT created_at FROM activity_log WHERE event_type IN ('backup_created', 'autobackup_created') ORDER BY created_at DESC LIMIT 1").get();
  return row ? new Date(row.created_at + 'Z').getTime() : null;
}

module.exports = { run, step, value, suggestions, markNewInstall, diskOf, fullGatewayDisks, RECOMMENDED, K_DEFAULTS_AT, GATEWAY_STALE_MS, REALERT_MS, HYSTERESIS, K_STATE, RESOURCES };
