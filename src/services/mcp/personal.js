'use strict';

// What is personal, by kind (docs/feature-mcp.md „Persönliches“). The person allows one kind for a while (grants.js); then the
// functions of the catalogue with this `kind` answer. They show what is hers, and what belongs to no person: GateControl
// itself and gateways. Anything that may be somebody else's is not there, and the answer says so — always the same sentence,
// without a number, also when nothing is missing: how many, or since when, would tell.
//
// So nothing is taken out of a page that was made before: what is hers is looked for first, then counted and cut into pages.
// Otherwise a gap, a total or an empty page would say that somebody else did something at that time.

const { getDb } = require('../../db/connection');
const grants = require('./grants');
const { McpError } = require('./errors');

const KINDS = Object.freeze(['activity', 'requests', 'home', 'traffic', 'notices', 'plugins', 'ai']);
const LEFT_OUT = 'What belongs to other people, or may belong to them, is not in this answer. How much that is, is not told. Do not conclude from a gap that nothing happened.';

// ─── Whose is it? ───

const gateways = () => new Set(getDb().prepare("SELECT id FROM peers WHERE peer_type = 'gateway'").all().map((r) => r.id));
/** Devices of the person with the moment from which on they are hers. → Map id → ms */
function devicesOf(userId) {
  return new Map(getDb().prepare("SELECT p.id, s.since FROM peers p JOIN mcp_device_since s ON s.peer_id = p.id WHERE p.user_id = ? AND COALESCE(p.peer_type, 'regular') <> 'gateway'").all(userId).map((r) => [r.id, r.since]));
}
/** The same by address in the VPN. An address from the internet is nobody's for sure: it is left out. */
function addressesOf(userId) {
  const out = new Map();
  const mine = devicesOf(userId);
  for (const r of getDb().prepare('SELECT id, allowed_ips FROM peers WHERE user_id = ?').all(userId)) {
    // only the address itself: a network behind a device has others in it
    if (mine.has(r.id)) for (const a of String(r.allowed_ips || '').split(',')) { const [ip, bits] = a.trim().split('/'); if (ip && (bits === undefined || bits === '32' || bits === '128')) out.set(ip, mine.get(r.id)); }
  }
  return out;
}
const RENUMBERED = 'mcp.accounts_since';
/**
 * From when on the number and the name of this account mean her: after a backup was put in they may have been somebody
 * else's before, and a name is free again when its account is deleted.
 */
function accountSince(userId) {
  const u = getDb().prepare('SELECT created_at FROM users WHERE id = ?').get(userId);
  if (!u) throw new McpError('no_access');
  return Math.max(Number(require('../settings').get(RENUMBERED, '0')) || 0, sqlMs(u.created_at) || 0);
}
/** A backup was put in. */
const renumbered = () => require('../settings').set(RENUMBERED, String(Date.now()));
const plainIp = (ip) => String(ip || '').replace(/^::ffff:/i, '');
const sqlMs = (t) => Date.parse(`${String(t).replace(' ', 'T')}Z`);
const json = (s) => { try { const v = JSON.parse(s); return v && typeof v === 'object' ? v : {}; } catch { return {}; } };

/**
 * Entries that tell of GateControl or a gateway and of nobody's doing, looked at one by one where they are written. A new one
 * is not here until somebody has looked.
 */
const NOBODYS = Object.freeze(['system_start', 'autobackup_created', 'autobackup_failed', 'autobackup_incomplete', 'offsite_backup_failed', 'offsite_backup_recovered', 'gateway_down', 'gateway_alive', 'gateway_offline', 'gateway_recovered',
  'gateway_recovery_interrupted', 'gateway_update_restart', 'gateway_update_back', 'pool_failover_activated', 'pool_failover_restored', 'pool_outage_started', 'pool_outage_resolved', 'circuit_breaker_open', 'circuit_breaker_closed',
  'directory_sync_failed']);
/** Where userId is who did it, and nobody else can have: looked at one by one as well. */
const HERSELF = Object.freeze(['assistant_history_deleted', 'assistant_run', 'logs_exported', 'notify_manual_sent', 'notify_resent', 'notify_rule_updated', 'notify_settings_updated', 'route_guard_ack', 'route_guard_vpn_only', 'route_list_off_ok', 'dhcp_nobody_done',
  'malware_released', 'self_device_revoked', 'self_enrollment_created', 'password_changed', 'print_job_created', 'remote_session_started', 'remote_session_ended', 'remote_session_mode', 'remote_recording_viewed', 'route_app_login', 'app_signin', 'cloud_connected',
  'linux_pair_approved', 'linux_pair_completed', 'mcp_grant_started', 'mcp_grant_ended', 'mcp_full_confirmed', 'mcp_request_approved', 'mcp_request_rejected', 'mcp_access_created', 'mcp_access_changed', 'mcp_access_removed', 'mcp_stopped', 'mcp_resumed', 'mcp_factor_disowned']);
/** What happened by itself to a device of hers. */
const DEVICE = Object.freeze(['peer_connected', 'peer_disconnected', 'peer_expired']);
/**
 * Did she do it? userId of an entry is often the account something was done to: then actorId or `by` says who it was. That
 * somebody else changed her account, when, and from where, is theirs.
 */
function didIt(type, d, me) {
  const by = ['actorId', 'by', 'actor_user_id'].filter((k) => Object.hasOwn(d, k) && typeof d[k] !== 'string');
  if (by.length) return by.every((k) => d[k] === me);
  return d.userId === me && HERSELF.includes(type);
}
/** About her own access and her own trials: they go to her alone. */
const HERS = /^(?:mcp|net_trial)_/;

// a sign-in that failed may have been somebody else
const signIns = (name) => [`User ${name} logged in`];

// ─── Activity ───

const page = (query, most) => { const limit = Math.min(most, Math.max(1, query.limit || 50)); return { limit, page: Math.max(1, query.page || 1) }; };
const cut = (all, { limit, page: n }) => ({ entries: all.slice((n - 1) * limit, n * limit), total: all.length, page: n, limit, totalPages: Math.ceil(all.length / limit) });
const time = (v, name) => { try { return require('../../utils/logQuery').parseTime(v, name); } catch { throw new McpError('params', { field: name }); } };

function activity({ query }, who) {
  const me = getDb().prepare('SELECT id, username FROM users WHERE id = ?').get(who.userId);
  if (!me) throw new McpError('no_access');
  const mine = devicesOf(me.id);
  const begun = accountSince(me.id);
  const gw = gateways();
  const hidden = require('./presence').others(me.id).routes;
  const said = new Set(signIns(me.username));
  const f = require('../activity').filterSql({ severities: query.severity ? [query.severity] : null, category: query.category || null, eventTypes: query.event ? [query.event] : [], from: time(query.from, 'from'), to: time(query.to, 'to') });
  const all = [];
  for (const r of getDb().prepare(`SELECT * FROM activity_log ${f.sql} ORDER BY created_at DESC, id DESC`).iterate(...f.args)) {
    const d = json(r.details);
    const device = d.peerId ?? d.peer_id ?? null;
    let whose = null;
    const since = sqlMs(r.created_at) >= begun;
    if (didIt(r.event_type, d, me.id)) whose = since ? 'hers' : null;
    else if (['userId', 'user_id', 'actorId', 'by', 'username', 'user'].some((k) => d[k] !== undefined && d[k] !== null)) whose = null;
    else if (since && said.has(r.message) || (since && String(r.message).startsWith(`User ${me.username} logged in with passkey `))) whose = 'hers';
    else if (device !== null && mine.has(device)) whose = DEVICE.includes(r.event_type) && sqlMs(r.created_at) >= mine.get(device) && !r.ip_address ? 'hers' : null;
    else if (NOBODYS.includes(r.event_type) && ['system', 'monitor'].includes(r.source) && !r.ip_address && !hidden.has(d.routeId)) whose = [device, d.fromPeerId ?? null, d.toPeerId ?? null].every((x) => x === null || gw.has(x)) ? 'nobodys' : null;
    if (whose) all.push({ event_type: r.event_type, source: r.source, severity: r.severity, created_at: r.created_at, message: r.message });
  }
  return cut(all, page(query, 100));
}

// ─── Requests to web addresses ───

/** A gateway asking GateControl itself. Anything else from its address may be somebody at home. */
const fromGateway = (uri) => /^\/api\/v1\/gateway\//.test(uri);
async function requests({ query }, who) {
  const mine = addressesOf(who.userId);
  const gw = new Set(getDb().prepare("SELECT allowed_ips FROM peers WHERE peer_type = 'gateway'").all().map((r) => String(r.allowed_ips || '').split(',')[0].trim().split('/')[0]).filter(Boolean));
  const from = time(query.from, 'from');
  const to = time(query.to, 'to');
  const all = (await require('../accessLog').entries()).filter((e) => {
    const ip = plainIp(e.remote_ip);
    if (!(mine.has(ip) ? e.ts >= mine.get(ip) : gw.has(ip) && fromGateway(e.uri))) return false;
    return (!query.domain || e.host.toLowerCase().includes(query.domain.toLowerCase())) && (!query.status || Math.floor(e.status / 100) === Number(query.status[0])) && (!query.method || e.method === query.method) && (from === null || e.ts >= from) && (to === null || e.ts <= to);
  }).sort((a, b) => b.ts - a.ts);
  return cut(all.map((e) => ({ timestamp: new Date(e.ts).toISOString(), status: e.status, method: e.method, host: e.host, uri: e.uri, remote_ip: e.remote_ip, duration: e.duration, size: e.size })), page(query, 100));
}
function firewall({ query }, who) {
  const mine = addressesOf(who.userId);
  const limit = Math.min(200, Math.max(1, query.limit || 50));
  const from = time(query.from, 'from');
  const to = time(query.to, 'to');
  const out = [];
  let more = false;
  if (query.cursor && !/^\d{1,15}$/.test(query.cursor)) throw new McpError('params', { field: 'cursor' });
  for (const r of getDb().prepare('SELECT id, ts, host, route_id, client_ip, method, uri, rule_id, severity, message, action FROM waf_events WHERE id < ? ORDER BY id DESC').iterate(query.cursor ? Number(query.cursor) : Number.MAX_SAFE_INTEGER)) {
    const since = mine.get(plainIp(r.client_ip));
    const at = Date.parse(r.ts);
    if (since === undefined || !(at >= since)) continue;
    if ((query.route_id && r.route_id !== query.route_id) || (query.rule_id && r.rule_id !== query.rule_id) || (query.action && r.action !== query.action) || (query.host && r.host !== query.host.toLowerCase()) || (from !== null && at < from) || (to !== null && at > to)) continue;
    if (out.length === limit) { more = true; break; }
    out.push(r);
  }
  return { events: out, next_cursor: more ? String(out[out.length - 1].id) : null };
}

// ─── Devices at home ───

/**
 * The whole list, to manage it: name, maker, address, number, profile. Whether a device is there and since when is hers only:
 * of anybody else's it would say who is at home. A device that is nobody's in the list may be a phone nobody has assigned.
 */
function home(body, who, { params }) {
  const dns = require('../homeDns');
  const rows = getDb().prepare('SELECT id, mac, owner_user_id FROM netwatch_devices WHERE peer_id = ?').all(params.id);
  const s = dns.get(params.id);
  const of = dns.assignment(params.id, s, rows);
  const names = new Map(s.profiles.map((p) => [p.id, p.name]));
  const devices = body.devices.map((d) => {
    const all = { id: d.id, mac: d.mac, ip: d.ip, vendor: d.vendor, hostname: d.hostname, name: d.name, randomMac: d.randomMac, status: d.status, profile: names.get(of.get(d.mac) || dns.DEFAULT_ID) || null, yours: d.ownerUserId === who.userId };
    return all.yours ? { ...all, online: d.online, firstSeen: d.firstSeen, lastSeen: d.lastSeen, ports: d.ports, risks: d.risks } : all;
  });
  // the endpoint puts those that are there first
  return { gateway: body.gateway, devices: devices.sort((a, b) => a.id - b.id), total: devices.length };
}

// ─── Traffic ───

/** Of these devices, summed up, in the buckets of the pages. devices: Map id → since. What was counted right after that still holds something from before. */
function buckets(devices, period) {
  const { bucketFrame } = require('../traffic');
  const frame = bucketFrame(period);
  const sum = new Map(frame.keys.map((k) => [k, { upload: 0, download: 0 }]));
  const q = getDb().prepare('SELECT strftime(?, recorded_at) AS bucket, SUM(upload_bytes) AS up, SUM(download_bytes) AS down FROM peer_traffic_snapshots WHERE peer_id = ? AND recorded_at >= ? AND recorded_at >= ? GROUP BY bucket');
  for (const [id, since] of devices) for (const r of q.all(frame.fmt, id, frame.from, sqlTime(since ? since + 2 * 60000 : 0))) { const x = sum.get(r.bucket); if (x) { x.upload += r.up; x.download += r.down; } }
  return { unit: frame.unit, data: frame.keys.map((k, i) => ({ time: frame.times[i], ...sum.get(k) })) };
}
const sqlTime = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
/** Hers alone: what goes through a gateway is what everybody at home does, and when. */
const counted = (userId) => devicesOf(userId);
const periodOf = (q) => q.period || '24h';

function traffic({ query }, who) { return { period: periodOf(query), ...buckets(counted(who.userId), periodOf(query)) }; }
function deviceTraffic({ params, query }, who) {
  const all = counted(who.userId);
  // somebody else's device and one that is not there are told alike
  if (!all.has(Number(params.id))) throw new McpError('not_found');
  const p = getDb().prepare('SELECT id, name FROM peers WHERE id = ?').get(params.id);
  return { peer: p, ...buckets(new Map([[p.id, all.get(p.id)]]), periodOf(query)) };
}
function topDevices({ query }, who) {
  const period = periodOf(query);
  const peers = [...counted(who.userId)].map(([id, since]) => {
    const t = buckets(new Map([[id, since]]), period).data.reduce((s, x) => ({ upload: s.upload + x.upload, download: s.download + x.download }), { upload: 0, download: 0 });
    return { ...getDb().prepare("SELECT id AS peer_id, name, COALESCE(peer_type, 'regular') AS peer_type FROM peers WHERE id = ?").get(id), ...t, total: t.upload + t.download };
  }).filter((x) => x.total > 0).sort((a, b) => b.total - a.total).slice(0, Math.min(20, Math.max(1, query.limit || 5)));
  return { period, peers };
}

// ─── Notices ───

/** Sent to her, and about GateControl, a gateway or her own access. One of a plugin or a person holds their words. */
const told = (n) => n.source === 'system' && ((NOBODYS.includes(n.event_type) && !/^circuit_breaker_/.test(n.event_type)) || HERS.test(n.event_type || ''));
const NOTE = 'SELECT n.id, n.event_type, n.priority, n.source, n.title, n.body, n.created_at FROM notifications n WHERE EXISTS (SELECT 1 FROM notification_deliveries d WHERE d.notification_id = n.id AND d.user_id = ?)';
function notices({ query }, who) {
  const limit = Math.min(200, Math.max(1, query.limit || 50));
  const from = new Date(Math.max(accountSince(who.userId), Date.now() - Math.min(365, Math.max(1, query.days || 7)) * 86400000)).toISOString();
  const items = getDb().prepare(`${NOTE} AND n.created_at >= ? AND n.id < ? ORDER BY n.id DESC`).all(who.userId, from, query.before || Number.MAX_SAFE_INTEGER).filter(told);
  return { items: items.slice(0, limit), next_before: items.length > limit ? items[limit - 1].id : null };
}
function notice({ params }, who) {
  const n = getDb().prepare(`${NOTE} AND n.id = ?`).get(who.userId, Number(params.id));
  if (!n || !told(n) || Date.parse(n.created_at) < accountSince(who.userId)) throw new McpError('not_found');
  return { notification: n, deliveries: getDb().prepare('SELECT t.name AS device_name, d.state, d.via, d.queued_at, d.delivered_at, d.read_at FROM notification_deliveries d LEFT JOIN api_tokens t ON t.id = d.token_id WHERE d.notification_id = ? AND d.user_id = ? ORDER BY d.seq').all(n.id, who.userId) };
}
/** The devices that get hers. */
function noticeDevices(_given, who) {
  return { devices: require('../notify/admin').devices().filter((d) => d.user && d.user.id === who.userId) };
}

// ─── Logs of the plugins ───

const WORSE = ['warn', 'error'];
/** What went well is what somebody did. → only what went wrong, with its text only from plugins whose lines were looked at */
function pluginLogs({ params }) {
  const { pluginLine } = require('./catalog/fields');
  if (!getDb().prepare('SELECT 1 FROM plugins WHERE id = ?').get(params.id)) throw new McpError('not_found');
  return { logs: getDb().prepare("SELECT level, message, created_at FROM plugin_logs WHERE plugin_id = ? AND level IN ('warn', 'error') ORDER BY id DESC LIMIT 200").all(params.id).map((x) => pluginLine(x, params.id)) };
}
function edgeLogs({ params, query }) {
  const { pluginLine } = require('./catalog/fields');
  if (!gateways().has(Number(params.id))) throw new McpError('not_found');
  const limit = Math.min(500, Math.max(1, query.limit || 200));
  const out = [];
  for (const r of getDb().prepare('SELECT id, plugin_id, kind, level, message, created_at FROM edge_logs WHERE peer_id = ? AND id < ? ORDER BY id DESC').iterate(Number(params.id), query.before || Number.MAX_SAFE_INTEGER)) {
    // GateControl's own lines say that a gateway came and went; a line of a plugin only when something went wrong
    if ((r.plugin_id && !WORSE.includes(r.level)) || (query.plugin && r.plugin_id !== query.plugin) || (query.kind && r.kind !== query.kind)) continue;
    const x = { id: r.id, pluginId: r.plugin_id, kind: r.kind, level: r.level, message: r.message, at: new Date(r.created_at).toISOString() };
    out.push(x.pluginId ? pluginLine(x, x.pluginId) : x);
    if (out.length === limit) break;
  }
  return { entries: out };
}

// ─── Use of the AI ───

function aiRequests({ query }, who) { return { requests: require('../ai').requestsLog({ plugin: query.plugin || null, limit: query.limit, userId: who.userId, since: accountSince(who.userId) }) }; }
function aiUsage({ query }, who) { return { usage: require('../ai').usage(query.month, { userId: who.userId, since: accountSince(who.userId) }) }; }

// ─── Asking for a kind ───

/** What the person confirms: this kind and nothing else. How long, they say on the page (requests.js approve). */
const LOOK = Object.freeze({
  id: 'personal.look', area: 'personal', effect: 'personal', minutes: true,
  async prepare(params, { access, requestId }) {
    const p = params && typeof params === 'object' && !Array.isArray(params) ? params : {};
    if (Object.keys(p).some((k) => k !== 'kind') || !KINDS.includes(p.kind)) throw new McpError('params', { field: 'kind' });
    if (!requestId && grants.live(access.id, p.kind)) throw new McpError('no_change');
    const word = (k) => ({ word: `mcp.word.personal.${p.kind}${k}` });
    return {
      params: { kind: p.kind }, target: `personal:${p.kind}`, before: { kind: p.kind },
      texts: { title: { key: 'mcp.ask.personal', params: {} }, lines: [{ key: 'mcp.line.personal_kind', params: word('') }, { key: 'mcp.line.personal_sees', params: word('.sees') }, { key: p.kind === 'home' ? 'mcp.line.personal_yours' : 'mcp.line.personal_also', params: word('.also') }, { key: 'mcp.line.personal_not', params: word('.not') }],
        warnings: [{ key: 'mcp.warn.personal_never', params: {} }, { key: 'mcp.warn.personal_goes', params: {} }], did: { key: 'mcp.did.personal', params: {} }, sum: { key: `mcp.word.personal.${p.kind}`, params: {} } },
    };
  },
  state: async (params) => ({ kind: params.kind }),
  async apply(params, { access, requestId }) {
    const g = grants.start(access, params.kind, require('./store').request(requestId).minutes);
    return { kind: g.kind, until: new Date(g.ends_at).toISOString() };
  },
});

module.exports = { renumbered, KINDS, LEFT_OUT, NOBODYS, LOOK, activity, requests, firewall, home, traffic, deviceTraffic, topDevices, notices, notice, noticeDevices, pluginLogs, edgeLogs, aiRequests, aiUsage };
