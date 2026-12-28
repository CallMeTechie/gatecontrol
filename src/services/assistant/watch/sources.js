'use strict';

// The fixed rules (docs/feature-ki-assistent-beobachten.md "Die Regeln"): what
// GateControl knows right now → findings. No gateway is asked and nothing is
// decided here: engine.js waits, bundles and closes. Every rule goes through what may be many in slices (ctx.pace).
//
// A finding: { rule, key, gateway?, level 1–3, variant, params, evidence: [text], since?, lastAt, count?, wait (ms),
//   action?: { id, params } | { note }, facts?, names?, told: [[event type, collapse key?, host?]] }
//   lastAt: the newest sign of it (now for a condition that holds)
//   action: the one plan that fits — its target is an object of this finding, nobody can put in another
//   told:   the notifications of GateControl itself that say the same; host: one notice names several certificates
//
// People are no source: no presence, no VPN use, no pages, no children's devices, no alarm, no camera.

const logger = require('../../../utils/logger');
const { make } = require('../plans/text');
const store = require('./store');
const time = require('./time');
const facts = require('./facts');
const { Pace } = require('./pace');

const db = () => ({ prepare: store.sql });
const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = time.DAY;

const RULES = Object.freeze({
  cert: { area: 'certs', go: () => ['certificates'], read: 'domains' },
  backup: { area: 'backups', go: () => ['settings_backup'], read: 'messages' },
  storage: { area: 'backups', go: () => ['dashboard'], read: 'messages' },
  disk: { area: 'backups', go: (o) => (o.gateway ? ['gateway', o.gateway] : ['settings_backup']), read: 'messages' },
  gateway: { area: 'gateways', go: (o) => ['gateway', o.gateway], read: 'gateways', ai: 'gateways' },
  gateway_update: { area: 'gateways', go: (o) => ['gateway', o.gateway], read: 'gateways' },
  zigbee: { area: 'zigbee', go: (o) => ['gateway_radio', o.gateway], read: 'gateways', ai: 'zigbee' },
  internet: { area: 'internet', go: (o) => ['gateway_inet', o.gateway], read: 'gateways', ai: 'gateways' },
  device: { area: 'devices', go: (o) => ['gateway_net', o.gateway], read: null },
});
const LIMITS = Object.freeze({ certDays: 14, drops: 3, awayMs: 30 * MIN, storageMs: 15 * MIN, disk: 90, diskBack: 5, diskSoonDays: 14, inetDay: 3, inetSameDays: 4, zigbeeStale: 45 * MIN, weekMs: 7 * DAY });

const ev = (code, p) => make(`assistant.watch.ev.${code}`, p);
const isoMs = (v) => { if (v == null || v === '') return null; const t = Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(String(v)) ? `${String(v).replace(' ', 'T')}Z` : v); return Number.isFinite(t) ? t : null; };
const spread = (list) => (list.length ? { min: Math.min(...list), max: Math.max(...list) } : null);

function gateways() {
  return db().prepare(`SELECT p.id, p.name, m.last_health, m.last_seen_at, m.update_failure FROM peers p JOIN gateway_meta m ON m.peer_id = p.id
    WHERE p.peer_type = 'gateway' AND p.enabled = 1 ORDER BY p.id`).all();
}
const telemetry = (g) => { const h = store.parse(g.last_health); return (h && h.telemetry) || {}; };

/** Gateways that do not answer right now: id → since when (ms). */
function offline() {
  const out = new Map();
  for (const [id, l] of require('../../gatewayLiveState').all()) if (l.state === 'offline') out.set(id, l.offline_since || null);
  return out;
}

// ─── Certificates ───────────────────────────────

const CERT_REASONS = ['dns', 'caa', 'rate_limited', 'account', 'preflight'];
/** The public certificates of routes: the only ones that can be asked for anew. */
const certs = () => require('../../tlsGuard').listStatus().hosts.filter((h) => h.kind === 'acme' && h.route_id != null);

async function cert(ctx) {
  const out = [];
  for (const h of certs()) {
    await ctx.pace.breathe();
    // asked for a moment ago: neither broken nor fine
    if (h.state === 'pending') { ctx.unknown(`cert:${h.host}`); continue; }
    const variant = h.state === 'failed' ? 'failed' : (h.state === 'paused' ? 'paused' : (h.state === 'issued' && h.days_left != null && h.days_left < LIMITS.certDays ? 'expiring' : null));
    if (!variant) continue;
    const until = isoMs(h.not_after);
    const left = until == null ? null : Math.max(0, Math.floor((until - ctx.now) / DAY));
    const why = String(h.last_error_code || '').split(':')[0];
    out.push({
      rule: 'cert', key: `cert:${h.host}`, level: left == null || left >= 7 ? 1 : (left >= 2 ? 2 : 3), variant: left == null && variant !== 'expiring' ? `${variant}_none` : variant, params: { domain: h.host, ...(left != null ? { days: left } : {}) },
      evidence: [until ? ev('cert_until', { until: { at: until } }) : ev('cert_never'), h.attempts ? ev('cert_attempts', { count: h.attempts }) : null, h.last_error_code ? ev('cert_reason', { why: { t: `tls.err.${CERT_REASONS.includes(why) ? why : 'other'}` } }) : null].filter(Boolean),
      lastAt: ctx.now, wait: variant === 'failed' ? HOUR : 10 * MIN, action: { id: 'cert_retry', params: { host: h.host } }, told: [['tls_renewal_failed', 'tls', h.host], ['tls_expiring', 'tls', h.host]],
    });
  }
  return out;
}

// ─── Backups, storage, disks ────────────────────

const EVERY = Object.freeze({ '6h': 6 * HOUR, '12h': 12 * HOUR, daily: DAY, '3d': 3 * DAY, weekly: 7 * DAY });
const BACKUP_OK = ['ok', 'success', 'done', 'uploaded'];

async function serverDisk() {
  const d = await require('../../system').getDiskUsage();
  const p = d ? Number(d.percent) : NaN;
  return Number.isFinite(p) ? Math.round(p) : null;
}

async function backup(ctx) {
  const auto = require('../../autobackup');
  const out = [];
  const files = await auto.listBackupFilesWithInfo();
  const s = auto.getSettings();
  const newest = files[0] ? Date.parse(files[0].created) : null;
  const good = files.find((f) => f.size > 0 && !(f.incomplete && f.incomplete.length));
  const failed = store.lastEvent(['backup_failed'], 'local');
  const lastRun = isoMs(s.lastRun);
  let variant = null;
  if (failed && failed.at > (newest || 0) && ctx.now - failed.at < LIMITS.weekMs) variant = 'failed';
  else if (files[0] && files[0].incomplete && files[0].incomplete.length) variant = 'incomplete';
  else if (s.enabled && lastRun && ctx.now - lastRun > 2 * (EVERY[s.schedule] || DAY) + HOUR) variant = 'missing';
  if (variant) {
    const disk = await serverDisk().catch(() => null);
    const full = disk != null && disk >= 95;
    out.push({
      rule: 'backup', key: 'backup:local', level: variant === 'incomplete' ? 1 : 2, variant, params: {},
      evidence: [newest ? ev('bk_last', { at: { at: newest } }) : ev('bk_none'), good ? ev('bk_good', { at: { at: Date.parse(good.created) } }) : ev('bk_no_good'), disk != null ? ev('dk_used', { percent: disk }) : null].filter(Boolean),
      lastAt: ctx.now, wait: 30 * MIN, action: full ? { note: 'no_space' } : { id: 'backup_create', params: {} }, told: [['autobackup_failed'], ['autobackup_incomplete'], ['backup_reminder']],
    });
  }
  for (const t of db().prepare('SELECT id, name, last_run_at, last_status FROM backup_targets WHERE enabled = 1 ORDER BY id').all()) {
    if (!t.last_status || BACKUP_OK.includes(String(t.last_status).toLowerCase())) continue;
    const at = isoMs(t.last_run_at);
    out.push({ rule: 'backup', key: `backup:target:${t.id}`, level: at && ctx.now - at > LIMITS.weekMs ? 2 : 1, variant: 'target', params: { target: t.name }, evidence: at ? [ev('bk_tried', { at: { at } })] : [], since: at, lastAt: ctx.now, wait: HOUR, told: [['offsite_backup_failed', `offsite:${t.id}`]] });
  }
  return out;
}

const storageRows = () => db().prepare('SELECT id, label, failing_since FROM storage_targets WHERE failing_since IS NOT NULL AND retired_at IS NULL ORDER BY id').all();
function storage(ctx) {
  return storageRows().map((t) => ({
    rule: 'storage', key: `storage:${t.id}`, level: ctx.now - t.failing_since > DAY ? 2 : 1, variant: 'away', params: { target: t.label }, evidence: [ev('st_since', { at: { at: Math.min(ctx.now, t.failing_since) } }), ev('st_wait')],
    since: t.failing_since, lastAt: ctx.now, wait: LIMITS.storageMs, told: [['storage_target_unreachable', `storage:${t.id}`]],
  }));
}

/** The threshold a person set for disks, else the one of the rule. */
function diskThreshold() {
  const n = require('../../alertChecks').value('alerts.resource_disk_threshold');
  return n > 0 && n <= 100 ? n : LIMITS.disk;
}
/** How full the disks are: [{ gateway: 0 (the server) | id, name, percent }]. A gateway counts only with a word of the last hour. */
async function disks(now) {
  const out = [];
  const own = await serverDisk();
  if (own != null) out.push({ gateway: 0, name: null, percent: own });
  const pace = new Pace();
  for (const g of gateways()) {
    await pace.breathe();
    const d = telemetry(g).disk;
    if (!d || !(Number(d.total) > 0) || !Number.isFinite(Number(d.used)) || now - g.last_seen_at > HOUR) continue;
    out.push({ gateway: g.id, name: g.name, percent: Math.min(100, Math.max(0, Math.round((Number(d.used) / Number(d.total)) * 100))) });
  }
  return out;
}
/** Days until it is full when it goes on like the last days; null when nobody can say. */
function daysLeft(key, percent, now) {
  const seen = store.events('disk', key, now - 14 * DAY);
  if (!seen.length || now - seen[0].at < 3 * DAY || percent < 60) return null;
  const perDay = (percent - seen[0].value) / ((now - seen[0].at) / DAY);
  return perDay > 0.2 ? Math.max(1, Math.ceil((98 - percent) / perDay)) : null;
}
async function disk(ctx) {
  const list = await disks(ctx.now);
  const limit = diskThreshold();
  const out = [];
  for (const d of list) {
    const key = `disk:${d.gateway || 'server'}`;
    const last = store.lastEvent(['disk'], key);
    if (!last || ctx.now - last.at >= 6 * HOUR) store.addEvent('disk', key, ctx.now, d.percent);
    const days = daysLeft(key, d.percent, ctx.now);
    const over = d.percent > limit || (ctx.present('disk', key) && d.percent > limit - LIMITS.diskBack);
    const soon = !over && days != null && days <= LIMITS.diskSoonDays;
    if (!over && !soon) continue;
    out.push({
      rule: 'disk', key, gateway: d.gateway || null, level: d.percent >= 95 ? 3 : (over ? 2 : 1), variant: `${soon ? 'soon' : 'full'}${d.gateway ? '_gateway' : ''}`, params: { percent: d.percent, ...(d.gateway ? { gateway: d.name } : {}), ...(soon ? { days } : {}) },
      evidence: [ev('dk_used', { percent: d.percent }), days != null ? ev('dk_trend', { days }) : null].filter(Boolean), lastAt: ctx.now, wait: HOUR,
      told: d.gateway ? [['gateway_disk_alert', `gateway-disk:${d.gateway}`]] : [['resource_alert', 'resource:disk']],
    });
  }
  ctx.known('disk', new Set(list.map((d) => `disk:${d.gateway || 'server'}`)));
  return out;
}

// ─── Gateways ───────────────────────────────────

/** The outages of a gateway as the activity log told them: [{ at, end, minutes }]. */
function drops(id, since, now) {
  const down = store.events('gw_down', id, since);
  const up = store.events('gw_up', id, since);
  let u = 0; // both in order of time: once through each
  return down.map((d, i) => {
    const next = down[i + 1] ? down[i + 1].at : Infinity;
    while (u < up.length && up[u].at < d.at) u += 1;
    const end = u < up.length && up[u].at <= next ? up[u] : null;
    return { at: d.at, end: end ? end.at : null, minutes: Math.max(1, Math.round(((end ? end.at : Math.min(now, next)) - d.at) / MIN)) };
  });
}
/** The gateways of the same home network, this one included. */
const homeOf = (id) => { try { return require('../../homeNetwork').homeOf(id); } catch { return [Number(id)]; } };
const OUTAGES = 500; // the newest ones say enough
const outages = (ids, since) => db().prepare(`SELECT start_at, end_at, cause, peer_id FROM inetq_outages WHERE peer_id IN (${ids.map(() => '?').join(', ')}) AND start_at >= ? ORDER BY start_at DESC LIMIT ${OUTAGES}`).all(...ids, since).reverse();
/** How many of the outages of a gateway (list) fall together with one of the internet (inet)? Both in order of time. */
function together(list, inet, now) {
  const slack = 10 * MIN;
  let i = 0;
  let latest = -Infinity; // the latest end of the outages that began in time for this one
  let n = 0;
  for (const d of list) {
    while (i < inet.length && inet[i].start_at <= (d.end || d.at) + slack) { latest = Math.max(latest, inet[i].end_at || now); i += 1; }
    if (latest >= d.at - slack) n += 1;
  }
  return n;
}
const zigbeeOf = (id) => { try { return require('../../zigbeeDiag').lastDiagnosis(id); } catch { return undefined; } };

async function gateway(ctx) {
  const out = [];
  for (const g of ctx.gateways) {
    await ctx.pace.breathe();
    const away = ctx.offline.has(g.id);
    const since = away ? ctx.offline.get(g.id) || ctx.now : null;
    const list = drops(g.id, ctx.now - LIMITS.weekMs, ctx.now);
    const flaps = store.events('gw_flap', g.id, ctx.now - LIMITS.weekMs);
    const often = list.length >= LIMITS.drops || flaps.length > 0;
    if (!away && !often) continue;
    const told = [['gateway_offline', `gateway:${g.id}`], ['gateway_down', `gateway:${g.id}`], ['gateway_flap_warning', `gateway-flap:${g.id}`]];
    if (!often) {
      out.push({ rule: 'gateway', key: `gateway:${g.id}`, gateway: g.id, level: ctx.now - since > DAY ? 3 : 2, variant: 'away', params: { gateway: g.name }, evidence: [ev('gw_away', { at: { at: since } })], since, lastAt: ctx.now, wait: LIMITS.awayMs, action: { note: 'gateway_offline' }, told });
      continue;
    }
    const home = homeOf(g.id);
    await ctx.pace.breathe();
    const inet = outages(home, ctx.now - LIMITS.weekMs - HOUR);
    const same = together(list, inet, ctx.now);
    const n = flaps.reduce((m, f) => Math.max(m, Math.round(f.value || 0)), list.length);
    const mins = spread(list.map((d) => d.minutes));
    const diag = zigbeeOf(g.id);
    const uv = diag && diag.diag.host && diag.diag.host.undervoltage;
    const power = !!uv && (uv.now || uv.count > 0);
    const names = { [facts.placeholder('gateway', 1)]: g.name };
    out.push({
      rule: 'gateway', key: `gateway:${g.id}`, gateway: g.id, level: n >= 6 ? 2 : 1, variant: list.length >= LIMITS.drops && same === list.length ? 'often_inet' : 'often', params: { gateway: g.name, count: n }, count: n,
      evidence: [ev('gw_drops', { count: n }), mins ? ev('gw_minutes', mins) : null, same ? ev('gw_inet', { count: same }) : null, power ? ev('gw_power') : null, away ? ev('gw_away', { at: { at: since } }) : null].filter(Boolean),
      lastAt: Math.max(list.length ? list[list.length - 1].at : 0, flaps.length ? flaps[flaps.length - 1].at : 0), wait: 0, action: away ? { note: 'gateway_offline' } : { id: 'selftest_run', params: { gateway: g.id } }, told, names,
      facts: [{ l: 'gateway', v: { ph: 'gateway', n: 1 } }, { l: 'drops', v: n }, ...(list.length ? [{ l: 'at', v: list.slice(-8).map((d) => ({ at: d.at })) }, { l: 'minutes', v: list.slice(-8).map((d) => d.minutes) }] : []),
        { l: 'inet_same', v: same }, { l: 'inet_all', v: inet.length }, { l: 'power', v: { w: power ? 'yes' : (uv ? 'no' : 'unknown') } }, { l: 'offline_now', v: { w: away ? 'yes' : 'no' } }, { l: 'second', v: { w: home.length > 1 ? 'yes' : 'no' } }],
    });
  }
  return out;
}

const UPDATE_REASONS = new Set(['pull_failed', 'no_space', 'up_failed', 'start_crash', 'unhealthy', 'health_timeout', 'out_of_memory', 'interrupted', 'not_changed', 'unknown']);
const version = (v) => (typeof v === 'string' && /^[0-9A-Za-z.-]{1,40}$/.test(v) ? v : '–');
async function gatewayUpdate(ctx) {
  const out = [];
  for (const g of ctx.gateways) {
    await ctx.pace.breathe();
    const f = store.parse(g.update_failure);
    if (!f || !f.confirmed) continue;
    const reason = UPDATE_REASONS.has(f.reason) ? f.reason : 'unknown';
    out.push({ rule: 'gateway_update', key: `gateway_update:${g.id}`, gateway: g.id, level: 1, variant: reason === 'no_space' ? 'no_space' : 'failed', params: { gateway: g.name, reason: { t: `push.gateway_update.reason.${reason}` } },
      evidence: [ev('up_reason', { reason: { t: `push.gateway_update.reason.${reason}` } }), ev('up_versions', { running: version(f.running), wanted: version(f.target) })], since: Number(f.at) || null, lastAt: ctx.now, wait: 10 * MIN, told: [['gateway_update_failed', `gateway-update:${g.id}`]] });
  }
  return out;
}

// ─── Zigbee ─────────────────────────────────────

const ZIGBEE = Object.freeze({ device_gone: 'gone', router_nightly: 'daily', router_weak_daily: 'daily', router_flaky_daily: 'flaky' });
const MAX_NAMES = 5;

async function zigbee(ctx) {
  const out = [];
  for (const g of ctx.gateways) {
    await ctx.pace.breathe();
    const key = `zigbee:${g.id}`;
    const last = zigbeeOf(g.id);
    if (last === undefined) continue; // this gateway has no diagnosis at all
    if (!last || ctx.now - last.at > LIMITS.zigbeeStale) { ctx.unknown(key); continue; }
    const d = last.diag;
    const by = new Map();
    for (const f of d.findings) if (Object.hasOwn(ZIGBEE, f.code)) for (const m of f.devices) if (!by.has(m)) by.set(m, { kind: ZIGBEE[f.code], p: f.params || {} });
    if (!by.size) continue;
    const devices = [...by].map(([mac, x]) => ({ ...x, d: d.devices.find((y) => y.mac === mac) || { mac } }));
    const label = (x) => x.d.name || x.d.mac;
    const shown = devices.slice(0, MAX_NAMES).map(label).join(', ') + (devices.length > MAX_NAMES ? ', …' : '');
    const n = devices.length;
    const now = d.channel.current;
    const best = d.channel.best;
    const move = n >= 3 && best != null && now != null && best !== now && require('../../zigbeeDiag').DECONZ_CHANNELS.includes(best);
    const uv = d.host && d.host.undervoltage;
    const power = !!uv && (uv.now || uv.count > 0);
    const daily = devices.find((x) => x.kind !== 'gone' && time.HHMM_RE.test(x.p.from || '') && time.HHMM_RE.test(x.p.to || ''));
    const names = {};
    const rooms = new Map();
    const list = [];
    devices.slice(0, 8).forEach((x, i) => {
      names[facts.placeholder('device', i + 1)] = label(x);
      if (x.d.room && !rooms.has(x.d.room)) { rooms.set(x.d.room, rooms.size + 1); names[facts.placeholder('room', rooms.size)] = x.d.room; }
      const add = (l, v) => { if (v != null) list.push({ l, v }); };
      add('device', { ph: 'device', n: i + 1 });
      add('room', x.d.room ? { ph: 'room', n: rooms.get(x.d.room) } : null);
      add('kind', ['router', 'end', 'coordinator'].includes(x.d.kind) ? { w: x.d.kind } : null);
      add('supply', ['battery', 'mains'].includes(x.d.power) ? { w: x.d.power } : null);
      add('state', { w: x.kind });
      add('flaps', Number.isSafeInteger(x.d.flaps24h) ? x.d.flaps24h : null);
      add('signal', Number.isSafeInteger(x.d.lqi) ? x.d.lqi : null);
      if (x.kind !== 'gone' && time.HHMM_RE.test(x.p.from || '')) { add('from', { clock: x.p.from }); if (time.HHMM_RE.test(x.p.to || '')) add('to', { clock: x.p.to }); }
      add('days', x.kind !== 'gone' && Number.isSafeInteger(x.p.days) ? x.p.days : null);
    });
    const int = (l, v) => (Number.isSafeInteger(v) ? [{ l, v }] : []);
    out.push({
      rule: 'zigbee', key, gateway: g.id, level: n >= 6 ? 3 : (n >= 3 ? 2 : 1), variant: `${n === 1 ? 'one' : 'many'}_${devices.every((x) => x.kind === 'gone') ? 'gone' : (devices.some((x) => x.kind === 'gone') ? 'mixed' : 'daily')}`, params: { gateway: g.name, names: shown, count: n }, count: n,
      evidence: [ev('zb_devices', { names: shown }), daily ? ev('zb_daily', { from: daily.p.from, to: daily.p.to }) : null, now != null ? (best != null && best !== now ? ev('zb_channel', { now, best }) : ev('zb_channel_ok', { now })) : null,
        d.restarts && d.restarts.count7d ? ev('zb_restarts', { count: d.restarts.count7d }) : null, power ? ev('gw_power') : null].filter(Boolean),
      lastAt: ctx.now, wait: HOUR, action: move ? { id: 'zigbee_channel', params: { gateway: g.id, channel: best } } : { id: 'zigbee_check', params: { gateway: g.id } },
      told: [['zigbee_device_gone', `zigbee-gone:${g.id}`], ['zigbee_router_nightly', `zigbee-nightly:${g.id}`], ['zigbee_router_flaky', `zigbee-flaky:${g.id}`]],
      names, facts: n < 2 ? null : [...int('devices_all', d.devices.length), { l: 'devices_bad', v: n }, ...int('score', d.score), ...int('channel', now), ...int('channel_best', best), ...int('restarts', d.restarts ? d.restarts.count7d : null), { l: 'power', v: { w: power ? 'yes' : 'no' } }, ...list],
    });
  }
  return out;
}

// ─── Internet ───────────────────────────────────

/** One gateway per home network: the one that saw most. */
function homes(list = gateways()) {
  const seen = new Set();
  const out = [];
  for (const g of list) {
    if (seen.has(g.id)) continue;
    const ids = homeOf(g.id);
    ids.forEach((id) => seen.add(id));
    out.push({ g, ids });
  }
  return out;
}
/** Outages of a home, those several gateways saw at once counted once. */
function outagesOf(ids, since) {
  const out = [];
  for (const o of outages(ids, since)) {
    const last = out[out.length - 1];
    if (last && o.start_at <= (last.end_at || last.start_at) + 2 * MIN) { last.end_at = Math.max(last.end_at || 0, o.end_at || 0) || null; continue; }
    out.push({ ...o });
  }
  return out;
}
/** Outages at the same time of day: { days, clock } of the biggest group (± 30 minutes). */
function sameTime(list) {
  const pts = list.slice(-100).map((o) => time.local(o.start_at));
  let best = { days: 0, clock: null };
  for (const p of pts) {
    const near = pts.filter((q) => { const d = Math.abs(q.minutes - p.minutes); return Math.min(d, 1440 - d) <= 30; });
    const days = new Set(near.map((q) => q.date)).size;
    if (days > best.days) best = { days, clock: `${String(Math.floor(p.minutes / 60)).padStart(2, '0')}:${String(p.minutes % 60).padStart(2, '0')}` };
  }
  return best;
}
async function internet(ctx) {
  const out = [];
  for (const { g, ids } of homes(ctx.gateways)) {
    await ctx.pace.breathe();
    const week = outagesOf(ids, ctx.now - LIMITS.weekMs);
    const day = week.filter((o) => o.start_at >= ctx.now - DAY);
    const same = sameTime(week);
    const often = day.length >= LIMITS.inetDay;
    if (!often && same.days < LIMITS.inetSameDays) continue;
    const list = often ? day : week;
    const mins = list.filter((o) => o.end_at).map((o) => Math.max(1, Math.round((o.end_at - o.start_at) / MIN)));
    let uplink = false;
    try { uplink = require('../../uplinkFailover').view(g.id).settings.enabled === true; } catch { uplink = false; }
    const causes = [...new Set(list.map((o) => ({ router: 'cause_router', isp: 'isp' }[o.cause] || 'unknown')))];
    out.push({
      rule: 'internet', key: `internet:${g.id}`, gateway: g.id, level: day.length >= 6 ? 2 : 1, variant: often ? 'often' : 'same_time', params: { gateway: g.name, count: often ? day.length : same.days, ...(often ? {} : { clock: same.clock }) }, count: list.length,
      evidence: [ev('in_day', { count: day.length }), ev('in_week', { count: week.length }), mins.length ? ev('in_minutes', spread(mins)) : null, uplink ? ev('in_uplink') : null].filter(Boolean), lastAt: week[week.length - 1].start_at, wait: 0,
      told: [['uplink_failover', `uplink:${Math.min(...ids)}`], ['uplink_unstable', `uplink-unstable:${g.id}`]], names: { [facts.placeholder('gateway', 1)]: g.name },
      facts: [{ l: 'gateway', v: { ph: 'gateway', n: 1 } }, { l: 'inet_day', v: day.length }, { l: 'inet_all', v: week.length }, { l: 'at', v: week.slice(-10).map((o) => ({ at: o.start_at })) }, ...(mins.length ? [{ l: 'minutes', v: mins.slice(-10) }] : []),
        ...(same.clock ? [{ l: 'days_same', v: same.days }, { l: 'clock', v: { clock: same.clock } }] : []), { l: 'cause', v: causes.map((w) => ({ w })) }, { l: 'uplink', v: { w: uplink ? 'yes' : 'no' } }],
    });
  }
  return out;
}

// ─── New devices: a number and a time, nothing else ──

async function device(ctx) {
  const out = [];
  for (const key of store.eventKeys('new_device', ctx.now - LIMITS.weekMs)) {
    const id = Number(key);
    const g = ctx.gateways.find((x) => x.id === id);
    if (!g) continue;
    await ctx.pace.breathe();
    const seen = store.eventSum('new_device', key, ctx.now - LIMITS.weekMs);
    const ids = homeOf(id);
    const left = db().prepare(`SELECT COUNT(DISTINCT mac) AS n FROM netwatch_devices WHERE status = 'new' AND first_seen >= ? AND peer_id IN (${ids.map(() => '?').join(', ')})`).get(seen.first - DAY, ...ids).n;
    if (!left) continue;
    const n = Math.min(left, seen.sum);
    out.push({ rule: 'device', key: `device:${id}`, gateway: id, level: n > 5 ? 2 : 1, variant: n === 1 ? 'one' : 'many', params: { gateway: g.name, count: n }, count: n, evidence: [ev('dv_at', { at: { at: seen.last } })], since: seen.first, lastAt: seen.last, wait: 10 * MIN, told: [['netwatch_new_device', `netwatch:${id}`]] });
  }
  return out;
}

// ─── All together ───────────────────────────────

const COLLECT = Object.freeze({ cert, backup, storage, disk, gateway, gateway_update: gatewayUpdate, zigbee, internet, device });

/**
 * What holds right now, for the areas that are on.
 * @param {{ now: number, areas: object (settings), present: (rule, key) => boolean }} o
 * → { findings, unknown(rule, key): nobody can say, offline: Map(gateway → since) }
 */
async function collect({ now, areas, present }) {
  const broken = new Set();
  const dark = new Set();
  const only = new Map();
  let off = null;
  try { off = offline(); } catch (e) { logger.warn({ err: e.message }, 'assistant watch: state of the gateways not readable'); }
  const ctx = { now, present, offline: off || new Map(), gateways: gateways(), pace: new Pace(), unknown: (key) => dark.add(key), known: (rule, keys) => only.set(rule, keys) };
  const findings = [];
  for (const [rule, r] of Object.entries(RULES)) {
    if (areas[r.area] === 'off') continue;
    if (!off && rule === 'gateway') { broken.add(rule); continue; }
    await ctx.pace.breathe();
    try { findings.push(...await COLLECT[rule](ctx)); } catch (e) { broken.add(rule); logger.warn({ err: e.message, rule }, 'assistant watch: a source is not readable'); }
  }
  return { findings, offline: ctx.offline, unknown: (rule, key) => broken.has(rule) || dark.has(key) || (only.has(rule) && !only.get(rule).has(key)) };
}

module.exports = { RULES, LIMITS, collect, certs, disks, drops, outagesOf, homeOf, homes, gateways, offline, storageRows, zigbeeOf, diskThreshold, BACKUP_OK, EVERY, isoMs };
