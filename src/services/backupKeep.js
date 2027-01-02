'use strict';

// Restoring a backup on the server it comes from. Devices, people and entries are not deleted and made anew any more when they are
// surely the same today: their row stays and is written anew with what the file says. So whatever hangs on them, or names them by
// their number, stays as it is: time rules, profiles of the DNS filters, the settings of a gateway at home, passkeys, connected
// accounts … Most of that is in no backup.
//
// The same is: a device with the same key (a gateway also by its sign-in; with new keys since: the moment it was made, and its
// name or address in the VPN), a person with the same user name, number and day it was
// made, an entry with the same kind and domain (without one: protocol and port), a device group with the same name. Each of them only
// once on both sides. Anything else comes back as new. The keys and the sign-in of a device are those of today: that is what it has.
//
// A lock never gets looser by it: who or what is locked today stays locked, or ends when it does today, also what only could be it
// (a device: backupRules.js; an account: the same number and moment, or the same name). Whoever is locked today and is nobody of
// the file is named before. A device has the access it has today, or none; the one in the file does not come back.
//
//   look(data)                          for the preview and the summary after it
//   keep(db, data)                      at the beginning of the restore, in its transaction
//   kept.clear(table)                   instead of DELETE FROM table: all but the rows that stay
//   kept.settle(table, fromFile, id)    the row was inserted as `id` → the number it has from now on
//   kept.sameId(id)                     a device that keeps its row?
//   kept.clearTokens(), .hasToken(t)    the accesses of the devices that stay, and whether one of the file is left out for them
//   kept.numbers(userIdByName)          for a file without the numbers of its people: Map(number → account now)
//   kept.done({ userIdByName })         everything is back
//   known(data)                         { peer, route }: Map(number today → row in the file), for backupRules.js

const { getDb } = require('../db/connection');
const logger = require('../utils/logger');
const { KINDS: RULE_KINDS, places } = require('./backupRules');

// Every table of the database, and what a restore on the same server does with it; tests/backup_keep.test.js: none is missing.
const TABLES = Object.freeze({
  // from the file
  file: ['api_tokens', 'ai_plugin_policy', 'ai_providers', 'core_key_lines', 'directories', 'directory_conflicts', 'directory_links', 'gateway_locations', 'gateway_meta', 'group_invites', 'group_members', 'groups', 'ip_blocks',
    'midea_device_owners', 'midea_devices', 'peer_groups', 'peers', 'plugin_targets', 'plugins', 'rdp_routes', 'remote_host_keys', 'remote_vault', 'route_auth', 'route_group_acl', 'route_guard_acks', 'route_peer_acl', 'routes',
    'scan_exceptions', 'service_bundles', 'settings', 'skoda_accounts', 'skoda_vehicle_owners', 'skoda_vehicles', 'smarthome_gateways', 'smarthome_resource_owners', 'smarthome_resources', 'smarthome_rules', 'storage_targets', 'tags',
    'user_avatars', 'user_emails', 'user_phones', 'user_place_usage', 'user_places', 'users', 'webhooks'],
  // in the file only when the messenger bridges were ever on (bridges/backup.js), else as today
  bridges: ['bridge_backlog', 'bridge_inbox', 'bridge_media', 'bridge_rooms', 'bridge_txns'],
  // hangs on a device, a person or an entry and is in no file: stays with them
  stays: ['admin_passkeys', 'cache_stats_day', 'client_layouts', 'cloud_connections', 'device_users', 'dhcp_events', 'dhcp_ha_certs', 'dhcp_leases', 'dns_reports', 'dns_stats_day', 'edge_assignments', 'edge_logs', 'gateway_ble_sensors',
    'gateway_cache', 'gateway_dns', 'gateway_edge', 'gateway_features', 'gateway_transcode', 'gateway_zigbee_devices', 'home_cache_have', 'home_camera_events', 'home_camera_gateways', 'home_cameras', 'home_internet',
    'inetq_hourly', 'inetq_outages', 'inetq_samples', 'inetq_speedtests', 'mqtt_accounts', 'netwatch_devices', 'notify_email_subscriptions', 'notify_routes', 'peer_traffic_snapshots', 'plugin_kiosk_users', 'presence_consent', 'presence_state', 'print_devices', 'route_auth_share_links', 'uplink_events', 'user_bridge_accounts', 'user_bridge_selves',
    'wlan_events', 'wlan_incidents'],
  // as today, and what only the file has is added (backupTargets.js, backupZones.js)
  adds: ['domains', 'egress_routes', 'gateway_pool_members', 'gateway_pools'],
  // ends with a restore, also for those that stay: sign-ins, codes that wait, what somebody sent in or printed, and public links of
  // plugins: their data comes from the file, and a number may mean something else in it
  goes: ['assistant_conversations', 'assistant_runs', 'client_enrollment_codes', 'client_service_keys', 'device_locations', 'directory_runs', 'directory_sync_state', 'dns_grants', 'gateway_pairing_codes', 'home_device_requests', 'home_page_grants', 'household_sessions', 'kiosk_devices', 'kiosk_pair_codes', 'mcp_agents',
    'mcp_cloud', 'mcp_cloud_codes', 'mcp_cloud_links', 'mcp_cloud_tokens', 'mcp_factors', 'peer_endpoints_seen', 'plugin_action_runs', 'plugin_media_lost', 'plugin_public_link_events', 'plugin_public_link_files', 'plugin_public_link_uploads', 'plugin_public_links', 'portal_pin_failures', 'print_jobs', 'portal_tickets', 'print_ocr', 'print_scans', 'rdp_sessions', 'route_app_tickets', 'route_auth_otp', 'route_auth_sessions', 'support_bundles', 'user_invites'],
  // in no file, and not touched: names others by their number, if at all. What Claude Code had for a while (mcp_grants) ends with a
  // restore (services/mcp beforeRestore), its row stays to be read; mcp_device_since is kept by triggers
  alone: ['access_rules', 'activity_log', 'admin_totp_used', 'ai_requests', 'assistant_action_stats', 'assistant_experience', 'assistant_observations', 'assistant_orders', 'assistant_plan_events', 'assistant_plan_steps', 'assistant_plans',
    'assistant_reports', 'assistant_watch_events', 'assistant_watch_memory', 'assistant_watch_mutes', 'backup_targets', 'con10er_installations', 'gateway_pool_events', 'home_alarm_events',
    'home_cache_blobs', 'ip_block_failures', 'ip_block_strikes', 'log_problems', 'log_saved_views', 'login_attempts', 'mcp_accesses', 'mcp_actions', 'mcp_device_since', 'mcp_freed_names', 'mcp_grants', 'mcp_marks', 'mcp_reads', 'mcp_request_steps', 'mcp_requests', 'mcp_tokens', 'mcp_web',
    'migration_history', 'net_trials', 'notification_deliveries', 'notifications', 'notify_action_calls', 'notify_device_prefs', 'notify_family_routes', 'notify_media', 'notify_rules', 'notify_subscriptions', 'notify_user_prefs',
    'plugin_legacy_imports', 'plugin_licenses', 'plugin_logs', 'plugin_media', 'plugin_media_areas', 'plugin_media_changes', 'plugin_media_gone', 'plugin_notice_acks', 'remote_listeners', 'remote_recordings',
    'remote_sessions', 'route_auth_totp_used', 'scan_findings', 'scan_hashes', 'sessions', 'tls_status', 'traffic_snapshots', 'vpn_dns', 'vpn_dns_log', 'vpn_dns_pauses', 'vpn_dns_peer_day', 'vpn_dns_stats_day',
    'waf_bans', 'waf_events'],
});

/** Number and the moment it was made: the same account, whatever it is called now. */
const personKey = (r, today) => { const n = today ? r.id : r.user_ref; return n && r.created_at ? `${n} ${r.created_at}` : null; };
const address = (r) => String(r.allowed_ips || '').split(',')[0].split('/')[0].trim();
/** The same kind of device, made in the same moment, with this */
const made = (r, x) => (r.created_at && x ? `${r.peer_type || 'regular'} ${r.created_at} ${x}` : null);
const ends = (x) => { const t = x ? Date.parse(/Z|[+-]\d\d:?\d\d$/.test(x) || !/\d:\d/.test(x) ? x : `${x.replace(' ', 'T')}Z`) : NaN; return Number.isNaN(t) ? Infinity : t; };
const sooner = (a, b) => (ends(a) <= ends(b) ? a || b || null : b);
const on = (x) => !(x === 0 || x === false || x === '0');
const list = (x) => (Array.isArray(x) ? x.filter((r) => r && typeof r === 'object') : []);
const lower = (x) => String(x || '').trim().toLowerCase();
/**
 * How each kind is known, the surest first: [today, fromFile] → key. Columns that are there only once are out of the way while the
 * rows of the file come in.
 */
// made: columns the restore makes itself, from names or for a file that does not have them
const KINDS = {
  peer_groups: { rows: (d) => list(d.peer_groups), keys: [(r) => r.name], free: (db, id) => db.prepare("UPDATE peer_groups SET name = 'restore:' || id WHERE id = ?").run(id) },
  peers: {
    rows: (d) => { const hash = new Map(list(d.gateway_meta).map((m) => [m.peer_name, m.api_token_hash])); return list(d.peers).map((p) => ({ ...p, _from: p, _hash: p.peer_type === 'gateway' ? hash.get(p.name) : null })); },
    today: (db) => db.prepare('SELECT p.*, gm.api_token_hash AS _hash FROM peers p LEFT JOIN gateway_meta gm ON gm.peer_id = p.id ORDER BY p.id').all(),
    keys: [(r) => r.public_key && `${r.peer_type || 'regular'} ${r.public_key}`, (r) => r.peer_type === 'gateway' && r._hash],
    // with other keys: made in the same moment, with the same name or the same address in the VPN; nobody else like that on either side
    moment: [(r) => made(r, lower(r.name)), (r) => made(r, address(r))],
    made: ['group_id', 'user_id', 'last_user_id'],
    free: (db, id) => db.prepare("UPDATE peers SET public_key = 'restore:' || id, hostname = NULL WHERE id = ?").run(id),
    // locked today: stays so, whatever the file says
    over: (was, row) => ({ public_key: was.public_key, private_key_encrypted: was.private_key_encrypted, preshared_key_encrypted: was.preshared_key_encrypted, keys_rotated_at: was.keys_rotated_at, keys_fetched_at: was.keys_fetched_at, expires_at: sooner(was.expires_at, row.expires_at),
      ...(!was.enabled && row.enabled ? { enabled: 0, off_reason: was.off_reason, license_disabled: was.license_disabled } : {}), ...(was.new_keys ? { new_keys: 1 } : {}) }),
  },
  users: {
    rows: (d) => list(d.users).filter((u) => u.username && u.password_hash),
    // a file from before the numbers were in it: nobody is surely the same
    keys: [(r, today) => personKey(r, today) && `${lower(r.username)} ${personKey(r, today)}`],
    made: ['role'], // never an administrator because a file does not say
    free: (db, id) => db.prepare("UPDATE users SET username = 'restore:' || id, webauthn_user_id = NULL WHERE id = ?").run(id),
    // the passkeys of today know the account by this
    over: (was, row) => ({ webauthn_user_id: was.webauthn_user_id, ...(!was.enabled && row.enabled ? { enabled: 0, disabled_reason: was.disabled_reason } : {}) }),
  },
  routes: {
    rows: (d) => list(d.routes), keys: [RULE_KINDS.route.sure],
    made: ['peer_id', 'target_peer_id', 'target_pool_id', 'original_peer_id', 'target_kind', 'backends', 'mirror_targets', 'bundle_id', 'acl_people', 'user_ids', 'route_type', 'circuit_breaker_status'],
    free: (db, id) => db.prepare('UPDATE routes SET domain = NULL, managed_by = NULL, external_ref = NULL WHERE id = ?').run(id),
  },
};

const appOnly = (scopes) => { let l; try { l = JSON.parse(scopes); } catch { l = []; } return (Array.isArray(l) ? l : []).filter((x) => x === 'client' || String(x).startsWith('client:')); };
/**
 * An access of today that stays, when its person is not surely the same afterwards. who: { sure, same(whose it is in the file),
 * named(who has her name there), device(has that one the device, or its access?), locked, open(user) → is that account on? } →
 * { user } | { nobody: [scopes] } | { ends: true }. Nobody's may only do what an app does, for nothing else holds it back; one of
 * somebody who is locked ends, for without her nobody would ask about the lock.
 */
function accessAfter(t, who) {
  if (t.user_id == null) return { user: null };
  const user = who.sure || who.same || (who.device && who.named) || null;
  // locked today, and the account of the file is not: it would open
  if (user) return who.locked && who.open(user) ? { ends: true } : { user };
  const app = t.peer_id && !who.locked ? appOnly(t.scopes) : [];
  return app.length ? { nobody: app } : { ends: true };
}
/** Whose this access is in the file → user name, or null: not there, or it is somebody there who is another account today */
function personInFile(t, inFile, users) {
  const x = inFile.find((y) => y.token_hash === t.token_hash && y.user_name);
  const f = x && users.file.find((u) => u.username === x.user_name);
  if (!f) return null;
  return users.today.some((u) => u.id !== t.user_id && (u.username === f.username || (personKey(u, true) && personKey(u, true) === personKey(f, false)))) ? null : f.username;
}
/** An access has one person for good: who has the same one in the file and today is the same → Map(user name in the file → number today) */
function byAccess(db, d) {
  const today = new Map(db.prepare('SELECT token_hash, user_id FROM api_tokens WHERE user_id IS NOT NULL').all().map((t) => [t.token_hash, t.user_id]));
  const out = new Map();
  const names = new Map(db.prepare('SELECT username, id FROM users').all().map((u) => [u.username, u.id]));
  for (const t of list(d.api_tokens)) { const id = t.user_name && today.get(t.token_hash); if (id && (names.get(t.user_name) || id) === id) out.set(t.user_name, out.has(t.user_name) && out.get(t.user_name) !== id ? null : id); }
  return out;
}
const lockedAccount = (today, f, links) => today.find((t) => !t.enabled && ((personKey(t, true) && personKey(t, true) === personKey(f, false)) || lower(t.username) === lower(f.username) || links.get(f.username) === t.id)) || null;
const once = (rows, keyOf) => { const m = new Map(); for (const r of rows) { const k = keyOf(r); if (k) m.set(k, m.has(k) ? null : r); } return m; };
/** → Map of the row in the file → the row of today that is the same */
function same(db, kind, data) {
  const K = KINDS[kind];
  const today = K.today ? K.today(db) : db.prepare(`SELECT * FROM ${kind} ORDER BY id`).all();
  const file = K.rows(data);
  const out = new Map();
  const taken = new Set();
  for (const key of K.keys) {
    const then = once(file, (r) => key(r, false));
    for (const [k, t] of once(today, (r) => key(r, true))) { const f = t && then.get(k); if (f && !out.has(f._from || f) && !taken.has(t.id)) { out.set(f._from || f, t); taken.add(t.id); } }
  }
  if (kind === 'peers') {
    const by = K.moment.map((key) => [key, once(file, key), once(today, key)]);
    const hits = new Map();
    for (const f of file.filter((x) => !out.has(x._from))) {
      const ts = new Set(by.map(([key, then, now]) => (key(f) && then.get(key(f)) === f ? now.get(key(f)) : null)).filter((t) => t && !taken.has(t.id)));
      // the name of one and the address of another: neither
      if (ts.size === 1) { const [t] = ts; hits.set(t, hits.has(t) ? null : f); }
    }
    for (const [t, f] of hits) if (f) { out.set(f._from, t); taken.add(t.id); }
    // the key of one gateway and the sign-in of another: neither
    const [key, hash] = K.keys.slice(0, 2).map((k) => once(today, (r) => k(r, true)));
    for (const f of file) { const [a, b] = [key.get(K.keys[0](f)), hash.get(K.keys[1](f))]; if (a && b && a.id !== b.id) out.delete(f._from); }
  }
  // a name twice: the file itself tells its devices apart by the name alone
  if (kind === 'peers') for (const f of [...out.keys()]) if (file.filter((x) => x.name === f.name).length > 1) out.delete(f);
  // and two accounts that differ in capitals only are not told apart by anybody
  if (kind === 'users') for (const f of [...out.keys()]) if (file.filter((x) => lower(x.username) === lower(f.username)).length > 1) out.delete(f);
  return { today, file: file.map((f) => f._from || f), same: out };
}

// What a gateway signs in with, and new keys that wait for it
const SIGN_IN = ['api_token_hash', 'push_token_encrypted', 'rekey_public_key', 'rekey_private_key_encrypted', 'rekey_preshared_key_encrypted', 'rekey_mode', 'rekey_requested_at', 'rekey_done_at', 'rekey_expired_at'];
// Settings that say how things are today, not how somebody wants them.
const TODAY = ['dhcp_nobody', 'dhcp_twice', 'home_choice', 'home_from_backup'];
/** Does it hand out the addresses at home right now? */
function assigns(id) { try { return require('./homeDhcp').settingsOf(id).stage === 'on'; } catch { return false; } }

/**
 * What a restore of this file does today:
 *   home       { keeps, bare, gone, assigns }  gateways: with the settings at home as today, without them, not in the file, … of those
 *              that hand out addresses right now
 *   locked     devices and accounts that are locked today and not in the file, and stay locked
 *   unlocked   … that are locked today and nobody of the file, while it has some that are nobody of today: perhaps one of them
 *   no_admin   nobody would be left who is an administrator, on, no account of the system, and can sign in: refused
 *   admins     accounts that are administrator in the file and not today
 *   opens      entries that are reached from the internet by the file, and not today
 *   bares      entries that are, and ask for less than today: no sign-in, no list, no certificate
 *   accesses   accesses without a device that do not exist today
 *   owners     devices that stay and belong to nobody or to somebody else afterwards, or whose access does
 *   releases   devices that stay and do not get back what they could reach by the file: not surely the same person's today
 *   factors    people whose second factor is on today and off afterwards
 *   ends       accesses of today that end: their person is locked, or is not in the file
 *   accounts   { passkeys, connected }  accounts that keep what they have today
 *   people     people of today who are not in the file, but own devices or are in a profile: the devices stay in it, without them
 */
function look(data) {
  const db = getDb();
  const d = data || {};
  const peers = same(db, 'peers', d);
  const gateways = { then: peers.file.filter((p) => p.peer_type === 'gateway'), now: peers.today.filter((p) => p.peer_type === 'gateway') };
  const kept = new Set([...peers.same.values()].map((t) => t.id));
  const gone = gateways.now.filter((g) => !kept.has(g.id));
  const users = same(db, 'users', d);
  const ids = [...users.same.values()].map((u) => u.id);
  const count = (table) => (ids.length ? db.prepare(`SELECT COUNT(DISTINCT user_id) AS n FROM ${table} WHERE user_id IN (${ids.map(() => '?').join(',')})`).get(...ids).n : 0);
  const nameOf = (t) => t.display_name || t.name || t.username;
  const routes = same(db, 'routes', d);
  // devices: surely the same, or who it could be
  const at = places(RULE_KINDS.peer, peers.today, peers.file, new Map([...peers.same].map(([f, t]) => [t.id, f])));
  const over = (t) => !t.enabled || ends(t.expires_at) <= Date.now();
  const shut = peers.today.filter(over);
  const shutIn = users.today.filter((t) => !t.enabled);
  const links = byAccess(db, d);
  const found = (t) => users.file.filter((f) => lockedAccount([t], f, links));
  const isNew = (f) => !users.today.some((t) => (personKey(t, true) && personKey(t, true) === personKey(f, false)) || lower(t.username) === lower(f.username) || links.get(f.username) === t.id);
  const locked = [...shut.filter((t) => at.to.has(t) && at.to.get(t).some((f) => on(f.enabled))), ...shutIn.filter((t) => found(t).some((f) => on(f.enabled)))].map(nameOf);
  const unlocked = [...(at.open.length ? shut.filter((t) => !at.to.has(t)) : []), ...(users.file.some(isNew) ? shutIn.filter((t) => !found(t).length) : [])].map(nameOf);
  const active = (f) => on(f.enabled) && !lockedAccount(users.today, f, links);
  const now = (f) => users.today.find((t) => personKey(t, true) && personKey(t, true) === personKey(f, false)) || users.today.find((t) => lower(t.username) === lower(f.username)) || null;
  const here = users.same.size > 0; // a file of this server: somebody who is missing today was deleted
  const admins = users.file.filter((f) => f.role === 'admin' && active(f) && (now(f) ? now(f).role !== 'admin' : here)).map(nameOf);
  const open = (x) => on(x.enabled) && !!x.external_enabled && x.external_enabled !== '0';
  const opens = routes.file.filter((f) => open(f) && (routes.same.has(f) ? !open(routes.same.get(f)) : routes.same.size > 0)).map(RULE_KINDS.route.label);
  // what an entry asks for, today and by the file
  const login = { today: new Set(db.prepare('SELECT route_id FROM route_auth').all().map((x) => x.route_id)), file: new Set(list(d.route_auth).map((x) => x.route_domain).filter(Boolean)) };
  const asks = (x, signIn) => ({ signIn: signIn || !!x.basic_auth_enabled, list: !!x.acl_enabled, certificate: !!x.mtls_enabled, addresses: !!x.ip_filter_enabled });
  const less = (f, t) => { const [a, b] = [asks(t, login.today.has(t.id)), asks(f, !!f.domain && login.file.has(f.domain))]; return Object.keys(a).some((k) => a[k] && !b[k]); };
  const bares = routes.file.filter((f) => open(f) && routes.same.has(f) && less(f, routes.same.get(f))).map(RULE_KINDS.route.label);
  // „!“ is no password. Without one only who is surely the same and keeps a passkey
  const passkey = db.prepare('SELECT 1 FROM admin_passkeys WHERE user_id = ?');
  const canSignIn = (f) => !String(f.password_hash).startsWith('!') || (users.same.has(f) && users.same.get(f).role === 'admin' && !!passkey.get(users.same.get(f).id));
  const numbers = withoutNumbers(d) ? namesOfNumbers(d, users.today, peers.same.size > 0) : null;
  const accountOf = (n) => (n == null ? null : users.file.find((f) => (numbers ? f.username === numbers.get(Number(n)) : f.user_ref === Number(n)))) || null;
  const samePerson = (f, t) => !!f && !!t && ((!!personKey(t, true) && personKey(t, true) === personKey(f, false)) || f.username === t.username);
  // a file from before devices had a person: hers as today
  const ownerOf = (f, t) => ('user_id' in f ? accountOf(f.user_id) : users.file.find((u) => samePerson(u, users.today.find((x) => x.id === t.user_id))) || null);
  const others = holders(db, d, peers, users);
  // … to be looked at: whoever has it afterwards is not surely whoever has it today. A file that does not know it leaves it as it is.
  const owners = others.filter((x) => x.named && ('user_id' in x.from || (x.today.user_id != null && !ownerOf(x.from, x.today)))).map((x) => x.from.name);
  // what the file would give back to them, and they do not have today
  const grants = require('./deviceGrants');
  const releases = others.filter(({ from, today }) => {
    const has = grants.routesOf(today.id);
    return routes.file.some((r) => grants.letsInByFile(r, from.name, address(from)) && !(routes.same.has(r) && has.has(routes.same.get(r).id)));
  }).map((x) => x.from.name);
  const inFile = list(d.api_tokens);
  const fileOf = new Map([...peers.same].map(([f, t]) => [t.id, f]));
  const ending = [];
  const nowHers = (t) => {
    const today = users.today.find((u) => u.id === t.user_id);
    const key = today && personKey(today, true);
    const f = fileOf.get(t.peer_id);
    const named = (today && users.file.find((u) => u.username === today.username)) || null;
    const same = personInFile(t, inFile, users);
    return accessAfter(t, { sure: (key && users.file.find((u) => personKey(u, false) === key)) || null, same: (same && users.file.find((u) => u.username === same)) || null, named,
      device: !!f && !!named && (ownerOf(f, peers.same.get(f)) === named || inFile.some((y) => y.peer_name === f.name && y.user_name === named.username)), locked: !today || !today.enabled, open: active });
  };
  if (list(d.users).length) for (const t of accessesToday(db, peers, d.api_tokens)) {
    const a = nowHers(t);
    if (a.ends) ending.push(t.name); else if (a.nobody) owners.push(fileOf.get(t.peer_id).name);
  }
  const factorStays = (t) => users.file.filter((f) => samePerson(f, t)).every((f) => ('totp_enabled' in f ? !!f.totp_enabled : users.same.get(f) === t));
  const factors = users.today.filter((t) => t.totp_enabled && !factorStays(t)).map(nameOf);
  const hashes = new Set(db.prepare('SELECT token_hash FROM api_tokens').all().map((t) => t.token_hash));
  const accesses = list(d.api_tokens).filter((t) => !t.peer_name && !hashes.has(t.token_hash)).map((t) => t.name || '–');
  return {
    unlocked: [...new Set(unlocked)], admins: [...new Set(admins)], opens: [...new Set(opens)], accesses, owners: [...new Set(owners)], ends: ending, factors, releases, bares, no_admin: list(d.users).length > 0 && !users.file.some((f) => f.role === 'admin' && !f.system_account && active(f) && canSignIn(f)),
    home: { keeps: gateways.then.filter((p) => peers.same.has(p)).map((p) => p.name), bare: gateways.then.filter((p) => !peers.same.has(p)).map((p) => p.name), gone: gone.map((g) => g.name), assigns: gone.filter((g) => assigns(g.id)).map((g) => g.name) },
    locked: [...new Set(locked)], accounts: { passkeys: count('admin_passkeys'), connected: count('cloud_connections') }, people: missing(db, users),
  };
}
/** Accesses of today that stay: of devices that stay, and without a device those that are in the file as well; all of them when the file is from before it knew accesses */
function accessesToday(db, peers, inFile) {
  const stay = new Set([...peers.same.values()].map((t) => t.id));
  const loose = new Set(list(inFile).filter((t) => !t.peer_name).map((t) => t.token_hash));
  return db.prepare('SELECT * FROM api_tokens').all().filter((t) => (t.peer_id ? stay.has(t.peer_id) : !Array.isArray(inFile) || loose.has(t.token_hash)));
}
/**
 * Who had a device then, by the file, and who has it today: surely the same person? Each device that stays and is not →
 * [{ from: its row in the file, today: its row, named: is it about a person at all }]. Such a device gets nothing back that it does
 * not have today (deviceGrants.js settled).
 */
function holders(db, d, peers, users) {
  const people = list(d.users).length > 0;
  const numbers = withoutNumbers(d) ? namesOfNumbers(d, users.today, peers.same.size > 0) : null;
  const inFile = (n) => (n == null || !people ? null : users.file.find((f) => (numbers ? f.username === numbers.get(Number(n)) : f.user_ref === Number(n))) || null);
  const isPerson = (u) => !!u && u.system_account == null;
  const same = (f, t) => (personKey(f, false) ? personKey(f, false) === personKey(t, true) : f.username === t.username && (!f.created_at || f.created_at === t.created_at));
  const out = [];
  for (const [f, t] of peers.same) {
    if (t.peer_type === 'gateway') continue;
    const now = (n) => users.today.find((u) => u.id === n) || null;
    const today = isPerson(now(t.user_id)) ? now(t.user_id) : now(t.last_user_id);
    let then = isPerson(inFile(f.user_id)) ? inFile(f.user_id) : inFile(f.last_user_id);
    let known = 'user_id' in f && people;
    if (!('user_id' in f)) {
      // from before devices had a person: whose access it had
      const names = new Set(list(d.api_tokens).filter((x) => x.peer_name === f.name && x.user_name).map((x) => x.user_name));
      then = names.size === 1 ? users.file.find((u) => u.username === [...names][0]) || null : null;
      known = !!then;
    }
    // never with anybody, then and today
    const nobody = known && !then && !isPerson(inFile(f.user_id)) && f.last_user_id === null && t.user_id == null && t.last_user_id == null;
    if (nobody || (then && today && same(then, today))) continue;
    out.push({ from: f, today: t, had: today ? today.id : t.last_user_id, named: (people && !!today) || !!then || (people && t.last_user_id != null) });
  }
  return out;
}
function missing(db, users) {
  if (!users.file.length) return [];
  const names = new Set(users.file.map((u) => u.username));
  const keys = new Set(users.file.map((u) => personKey(u, false)).filter(Boolean));
  const used = new Set(db.prepare('SELECT DISTINCT owner_user_id AS u FROM netwatch_devices WHERE owner_user_id IS NOT NULL').all().map((r) => r.u));
  for (const r of [...db.prepare('SELECT settings FROM gateway_dns').all(), ...db.prepare('SELECT settings FROM vpn_dns').all()]) { try { for (const p of JSON.parse(r.settings).profiles || []) for (const u of p.users || []) used.add(u); } catch { /* none */ } }
  return users.today.filter((u) => used.has(u.id) && !names.has(u.username) && !keys.has(personKey(u, true))).map((u) => u.display_name || u.username);
}
const withoutNumbers = (d) => list(d.users).length > 0 && !list(d.users).some((u) => Number.isSafeInteger(u.user_ref) && u.user_ref > 0);
/**
 * A file from before the numbers of its people were in it → Map(number → user name). The accesses of the devices tell: they have the
 * name, and the device the number. Else, when it is from this server (here), it is the account that has the number today, for none is
 * given twice. today: [{ id, username }]
 */
function namesOfNumbers(d, today, here) {
  const said = new Map();
  for (const p of list(d.peers)) {
    if (p.user_id == null) continue;
    const n = said.get(Number(p.user_id)) || new Set();
    for (const t of list(d.api_tokens)) if (t.peer_name === p.name && t.user_name) n.add(t.user_name);
    said.set(Number(p.user_id), n);
  }
  const out = new Map(here ? today.map((u) => [u.id, u.username]) : []);
  // several people on one device: whoever has the number today, if that is one of them
  for (const [n, names] of said) if (names.size === 1) out.set(n, [...names][0]); else if (names.size && !names.has(out.get(n))) out.delete(n);
  return out;
}

/** → (number in the file) → is it a device that keeps its row? */
function sameId(data) { const ids = new Set([...same(getDb(), 'peers', data || {}).same.values()].map((t) => t.id)); return (id) => ids.has(Number(id)); }

function keep(db, data) {
  const found = Object.fromEntries(Object.keys(KINDS).map((k) => [k, same(db, k, data)]));
  // without people in the file all of today's stay, untouched
  if (!found.users.file.length) found.users.same.clear();
  // gateways that go: devices in a filter profile stay in it on those of the home that stay, as when one is deleted
  const staying = new Set([...found.peers.same.values()].map((t) => t.id));
  require('./homeDns').keepDevices(db.prepare("SELECT id FROM peers WHERE peer_type = 'gateway'").all().map((p) => p.id).filter((id) => !staying.has(id)));
  const homes = require('./homeNetwork').gatewayHomes();
  const byRow = new Map();
  const was = new Map();
  const children = (table) => TABLES.goes.filter((t) => db.pragma(`foreign_key_list(${t})`).some((f) => f.table === table && f.on_delete === 'CASCADE'))
    .map((t) => [t, db.pragma(`foreign_key_list(${t})`).find((f) => f.table === table && f.on_delete === 'CASCADE').from]);
  const names = new Map(db.prepare('SELECT id, username, created_at, enabled FROM users').all().map((u) => [u.id, u]));
  const owners = db.prepare('SELECT id, owner_user_id AS user, presence FROM netwatch_devices WHERE owner_user_id IS NOT NULL').all();
  // what devices reach today that are not surely the same person's in the file
  const others = holders(db, data, found.peers, found.users).map((x) => ({ id: x.today.id, last: x.had, has: require('./deviceGrants').routesOf(x.today.id) }));
  const routesToday = db.prepare('SELECT * FROM routes').all();
  const consents = db.prepare('SELECT * FROM presence_consent').all();
  const users = db.prepare('SELECT t.token_hash AS hash, d.user_id AS user FROM device_users d JOIN api_tokens t ON t.id = d.token_id').all();
  const pauses = db.prepare('SELECT * FROM home_internet').all();
  const stays = new Set([...found.peers.same.values()].map((t) => t.id));
  const frozen = effective(db, found.peers.today.filter((t) => t.peer_type === 'gateway' && stays.has(t.id)).map((t) => t.id));
  const signIn = [...stays].map((id) => db.prepare('SELECT * FROM gateway_meta WHERE peer_id = ?').get(id)).filter(Boolean);
  const ended = (() => { try { return require('./homeDhcp').endsWith(found.peers.today.filter((t) => t.peer_type === 'gateway' && !stays.has(t.id)).map((t) => t.id)); } catch { return []; } })();
  const ofToday = TODAY.map((k) => db.prepare('SELECT * FROM settings WHERE key = ?').get(k)).filter(Boolean);
  const inFile = list(data.api_tokens);
  const links = byAccess(db, data);
  const tokens = accessesToday(db, found.peers, data.api_tokens);
  const stayNames = new Set([...found.peers.same.keys()].map((f) => f.name));
  for (const [table, s] of Object.entries(found)) {
    for (const [f, t] of s.same) { byRow.set(f, t.id); was.set(`${table} ${t.id}`, t); }
    const ids = [...s.same.values()].map((t) => t.id);
    if (!ids.length) continue;
    const marks = ids.map(() => '?').join(',');
    for (const [t, column] of children(table)) db.prepare(`DELETE FROM ${t} WHERE ${column} IN (${marks})`).run(...ids);
    for (const id of ids) KINDS[table].free(db, id);
  }
  // on the way in: whoever it is for signs in anew; the app fetches another key for the VPN service (docs/feature-service-key.md)
  for (const t of ['portal_tickets', 'route_app_tickets', 'client_service_keys']) db.prepare(`DELETE FROM ${t}`).run();
  // who is locked today or has fewer rights than in the file: what it can sign in with is not taken along
  for (const [f, t] of found.users.same) if (!t.enabled || (f.role === 'admin' && t.role !== 'admin')) for (const x of ['admin_passkeys', 'cloud_connections']) db.prepare(`DELETE FROM ${x} WHERE user_id = ?`).run(t.id);
  // a link that shares an entry is for what stands behind it
  for (const [f, t] of found.routes.same) if (String(f.target_ip) !== String(t.target_ip) || String(f.target_port) !== String(t.target_port)) db.prepare('DELETE FROM route_auth_share_links WHERE route_id = ?').run(t.id);
  // what the file brings for them comes in anew
  const fromFile = (t, column, table) => { const ids = [...found[table].same.values()].map((x) => x.id); if (ids.length) db.prepare(`DELETE FROM ${t} WHERE ${column} IN (${ids.map(() => '?').join(',')})`).run(...ids); };
  for (const [t, column] of [['route_peer_acl', 'route_id'], ['route_group_acl', 'route_id'], ['route_guard_acks', 'route_id'], ['route_auth', 'route_id']]) fromFile(t, column, 'routes');
  for (const [t, key] of [['user_avatars', 'user_avatars'], ['user_phones', 'user_phones'], ['user_emails', 'user_emails'], ['user_places', 'user_places']]) if (Array.isArray(data[key])) fromFile(t, 'user_id', 'users');

  return {
    sameId: (id) => stays.has(Number(id)),
    numbers: (byName) => new Map([...namesOfNumbers(data, [...names.values()], stays.size > 0)].filter(([, name]) => byName.has(name)).map(([n, name]) => [n, byName.get(name)])),
    clearTokens() { db.prepare(`DELETE FROM api_tokens WHERE id NOT IN (${tokens.map(() => '?').join(',')})`).run(...tokens.map((t) => t.id)); },
    hasToken: (t) => !!t && (t.peer_name ? stayNames.has(t.peer_name) : tokens.some((x) => x.token_hash === t.token_hash)),
    clear(table) {
      const ids = [...found[table].same.values()].map((t) => t.id);
      db.prepare(`DELETE FROM ${table} WHERE id NOT IN (${ids.map(() => '?').join(',')})`).run(...ids);
    },
    settle(table, f, id) {
      const mine = byRow.get(f);
      if (mine === undefined) return Number(id);
      const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
      db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
      const before = was.get(`${table} ${mine}`);
      const now = { ...row, ...(KINDS[table].over ? KINDS[table].over(before, row) : {}) };
      // a file from before a column says nothing about it: as today
      for (const c of Object.keys(row)) if (!(c in f) && before[c] !== undefined && !(KINDS[table].made || []).includes(c)) now[c] = before[c];
      const cols = Object.keys(now).filter((c) => c !== 'id');
      db.prepare(`UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((c) => now[c]), mine);
      return mine;
    },
    done({ userIdByName }) {
      const { person, sure } = personOf(db, names, userIdByName);
      const put = (t, r) => { const c = Object.keys(r); db.prepare(`INSERT OR IGNORE INTO ${t} (${c.join(', ')}) VALUES (${c.map(() => '?').join(', ')})`).run(...c.map((k) => r[k])); };
      people(db, owners, person, frozen);
      // a pause goes by the name as well, more time only to who is surely the same
      for (const x of pauses) { const u = x.kind === 'pause' ? person(x.user_id) : sure(x.user_id); if (u) put('home_internet', { ...x, user_id: u }); }
      const grants = require('./deviceGrants');
      const person_ = (id) => id != null && !!db.prepare('SELECT 1 FROM users WHERE id = ? AND system_account IS NULL').get(id);
      // a file from before devices had a person, or without people: hers as today
      for (const [f, t] of found.peers.same) if (!('user_id' in f) || !found.users.file.length) grants.fromFile(t.id, person(t.user_id), t.last_user_id == null ? null : person(t.last_user_id) || 0);
      // not surely the same person's as then: only what it reaches today, and with nobody it stays known with whom it was last
      const routeNow = places(RULE_KINDS.route, routesToday, db.prepare('SELECT * FROM routes').all());
      const still = (id) => { const r = routesToday.find((x) => x.id === id); return r && routeNow.sure.has(r) ? routeNow.to.get(r)[0].id : null; };
      for (const x of others) { const p = db.prepare('SELECT user_id FROM peers WHERE id = ?').get(x.id); if (x.last != null && p && !person_(p.user_id)) grants.fromFile(x.id, p.user_id, person(x.last) || 0); }
      grants.settled(others.map((x) => ({ id: x.id, allowed: new Set([...x.has].map(still).filter(Boolean)) })));
      // … and who does not share where she is does not by a file from before one could say so
      for (const t of found.users.today) if (t.location_sharing === 0 && found.users.file.some((f) => f.username === t.username && !('location_sharing' in f))) db.prepare('UPDATE users SET location_sharing = 0 WHERE username = ?').run(t.username);
      // who is locked today stays so
      for (const u of db.prepare('SELECT id, id AS user_ref, username, created_at FROM users WHERE enabled = 1').all()) { const t = found.users.file.length && lockedAccount(found.users.today, u, links); if (t) db.prepare('UPDATE users SET enabled = 0, disabled_reason = ? WHERE id = ?').run(t.disabled_reason, u.id); }
      // gone with its account: back for whoever it is surely, whose it is in the file, or who has the same name and there the device or its access
      const open = (id) => !!(db.prepare('SELECT enabled FROM users WHERE id = ?').get(id) || {}).enabled;
      for (const t of tokens) {
        const today = names.get(t.user_id);
        const named = today ? userIdByName.get(today.username) || null : null;
        const device = [...found.peers.same].find(([, x]) => x.id === t.peer_id);
        const owner = t.peer_id ? (db.prepare('SELECT user_id AS u FROM peers WHERE id = ?').get(t.peer_id) || {}).u : null;
        const a = accessAfter(t, { sure: t.user_id == null ? null : sure(t.user_id), same: userIdByName.get(personInFile(t, inFile, found.users)) || null, named,
          device: !!named && (named === owner || inFile.some((y) => device && y.peer_name === device[0].name && userIdByName.get(y.user_name) === named)), locked: !today || !today.enabled, open });
        if (a.ends) { db.prepare('DELETE FROM api_tokens WHERE id = ?').run(t.id); continue; }
        put('api_tokens', { ...t, user_id: a.user || null, scopes: a.nobody ? JSON.stringify(a.nobody) : t.scopes, set_up_by: t.set_up_by == null ? null : sure(t.set_up_by) });
      }
      if (found.users.file.length) strangers(db, [...names.keys()].filter((id) => sure(id) !== id));
      for (const x of consents) if (sure(x.user_id)) put('presence_consent', { ...x, user_id: sure(x.user_id) });
      // the accesses of the devices come from the file, with other numbers
      const token = db.prepare('SELECT id FROM api_tokens WHERE token_hash = ?');
      for (const x of users) { const t = token.get(x.hash); if (t && sure(x.user)) put('device_users', { token_id: t.id, user_id: sure(x.user) }); }
      for (const m of signIn) {
        // … and what a file from before a column does not say (the place goes by its name)
        const gateway = [...found.peers.same].find(([, x]) => x.id === m.peer_id);
        const told = gateway && list(data.gateway_meta).find((x) => x.peer_name === gateway[0].name);
        const cols = Object.keys(m).filter((c) => !['peer_id', 'location_id'].includes(c) && (SIGN_IN.includes(c) || (told && !(c in told))));
        const { location_id: _, ...rest } = m;
        if (!db.prepare(`UPDATE gateway_meta SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE peer_id = ?`).run(...cols.map((c) => m[c]), m.peer_id).changes) put('gateway_meta', rest);
      }
      for (const k of TODAY) db.prepare('DELETE FROM settings WHERE key = ?').run(k);
      for (const s of ofToday) put('settings', s);
      require('./homeChoice').parted(homes);
      if (ended.length) require('./homeDhcp').noteEnded(ended);
      const { to } = places(RULE_KINDS.peer, found.peers.today, db.prepare('SELECT * FROM peers').all());
      const device = (id) => { const t = found.peers.today.find((x) => x.id === id); return ((t && to.get(t)) || []).map((r) => r.id); };
      vpnProfiles(db, found.peers.today, device, person);
      // locked today, and only perhaps the same: locked as well
      for (const t of found.peers.today) if (!t.enabled && !was.has(`peers ${t.id}`)) for (const id of device(t.id)) db.prepare('UPDATE peers SET enabled = 0, off_reason = ? WHERE id = ? AND enabled = 1').run(t.off_reason, id);
      for (const t of found.peers.today) if (t.expires_at && !was.has(`peers ${t.id}`)) for (const id of device(t.id)) { const p = db.prepare('SELECT expires_at AS at FROM peers WHERE id = ?').get(id); db.prepare('UPDATE peers SET expires_at = ? WHERE id = ?').run(sooner(t.expires_at, p.at), id); }
      logger.info(Object.fromEntries(Object.entries(found).map(([k, s]) => [k, s.same.size])), 'backup restore: rows that stayed');
    },
  };
}

// Columns that name a person by number without a foreign key, in tables that stay as they are today. When that number is not surely
// the same person any more, the row goes (row), or it belongs to nobody (none). tests/backup_keep.test.js: none is missing.
const PEOPLE = Object.freeze({
  row: { admin_totp_used: ['user_id'], notify_subscriptions: ['user_id'], notify_user_prefs: ['user_id'], notification_deliveries: ['user_id'], notify_action_calls: ['user_id'], net_trials: ['user_id'] },
  none: { ai_requests: ['user_id'], api_tokens: ['issued_by'], assistant_orders: ['created_by'], assistant_plans: ['requested_by', 'decided_by', 'undo_by'], client_layouts: ['updated_by'], home_internet: ['actor_user_id'],
    log_problems: ['updated_by'], log_saved_views: ['created_by'], mcp_requests: ['owner_user_id', 'decided_by'], plugin_media: ['owner_user_id'], remote_recordings: ['user_id'], remote_sessions: ['user_id'],
    scan_findings: ['owner_user_id', 'resolved_by'], vpn_dns_pauses: ['by_user_id'] },
  // not null, a log: 0 is nobody
  zero: { mcp_actions: ['user_id'], mcp_grants: ['user_id'] },
});
function strangers(db, ids) {
  if (!ids.length) return;
  const marks = ids.map(() => '?').join(',');
  for (const [table, columns] of Object.entries(PEOPLE.row)) for (const c of columns) db.prepare(`DELETE FROM ${table} WHERE ${c} IN (${marks})`).run(...ids);
  for (const [how, to] of [['none', 'NULL'], ['zero', '0']]) for (const [table, columns] of Object.entries(PEOPLE[how])) for (const c of columns) db.prepare(`UPDATE ${table} SET ${c} = ${to} WHERE ${c} IN (${marks})`).run(...ids);
  // and in lists: who hears of something, and whose files a gateway holds ready
  const gone = new Set(ids);
  for (const r of db.prepare('SELECT event_id, recipients FROM notify_rules').all()) {
    let x;
    try { x = JSON.parse(r.recipients); } catch { continue; }
    if (x && Array.isArray(x.users) && x.users.some((u) => gone.has(Number(u)))) db.prepare('UPDATE notify_rules SET recipients = ? WHERE event_id = ?').run(JSON.stringify({ ...x, users: x.users.filter((u) => !gone.has(Number(u))) }), r.event_id);
  }
  for (const r of db.prepare('SELECT rowid AS id, user_ids FROM home_cache_blobs WHERE user_ids IS NOT NULL').all()) {
    let x;
    try { x = JSON.parse(r.user_ids); } catch { continue; }
    if (Array.isArray(x) && x.some((u) => gone.has(Number(u)))) db.prepare('DELETE FROM home_cache_blobs WHERE rowid = ?').run(r.id);
  }
}

/** Who an account of today is afterwards: by its number and the moment it was made (sure), else by its name. null: nobody */
function personOf(db, names, userIdByName) {
  const again = new Map(db.prepare('SELECT id, created_at FROM users').all().map((u) => [personKey(u, true), u.id]));
  const sure = (user) => { const u = names.get(user); return (u && again.get(personKey(u, true))) || null; };
  return { sure, person: (user) => { const u = names.get(user); return u ? sure(user) || userIdByName.get(u.username) || null : null; } };
}
/** Devices that are in a profile through their person → [{ gateway, user, device: its row, profile }] */
function effective(db, gateways) {
  const dns = require('./homeDns');
  const out = [];
  for (const g of gateways) {
    try {
      const rows = dns.devicesOf(g);
      const s = dns.get(g);
      for (const [mac, profile] of dns.assignment(g, s, rows)) for (const d of rows) if (d.mac === mac && d.owner_user_id != null && gateways.includes(d.peer_id)) out.push({ gateway: g, user: d.owner_user_id, device: d.id, profile });
    } catch (e) { logger.warn({ err: e.message, gateway: g }, 'backup restore: profiles of the DNS filter not known'); }
  }
  return out;
}
/** Nobody of that name any more: its devices belong to nobody, but they stay in the profile they were in. */
function people(db, owners, person, frozen) {
  const set = db.prepare('UPDATE netwatch_devices SET owner_user_id = ?, presence = ? WHERE id = ?');
  for (const d of owners) { const u = person(d.user); set.run(u, u ? d.presence : 0, d.id); }
  for (const r of db.prepare('SELECT peer_id, settings FROM gateway_dns').all()) {
    let s;
    try { s = JSON.parse(r.settings); } catch { continue; }
    if (!s || !Array.isArray(s.profiles)) continue;
    for (const p of s.profiles) if (p && Array.isArray(p.users)) p.users = [...new Set(p.users.map(person).filter(Boolean))].sort((a, b) => a - b);
    for (const x of frozen) { const p = x.gateway === r.peer_id && !person(x.user) && s.profiles.find((y) => y && y.id === x.profile); if (p) p.devices = [...new Set([...(p.devices || []), x.device])].sort((a, b) => a - b); }
    db.prepare('UPDATE gateway_dns SET settings = ? WHERE peer_id = ?').run(JSON.stringify(s), r.peer_id);
  }
}
/** The DNS protection of the VPN devices names devices, device groups and people by their number. */
function vpnProfiles(db, peers, device, person) {
  const r = db.prepare('SELECT settings FROM vpn_dns WHERE id = 1').get();
  let s;
  try { s = r && JSON.parse(r.settings); } catch { s = null; }
  const groups = new Set(db.prepare('SELECT id FROM peer_groups').all().map((g) => g.id));
  if (s && Array.isArray(s.profiles)) {
    for (const p of s.profiles) {
      if (!p) continue;
      // a person who is gone: her devices stay in it by themselves
      const left = Array.isArray(p.users) ? p.users.filter((u) => !person(u)) : [];
      const hers = peers.filter((t) => t.peer_type !== 'gateway' && left.includes(t.user_id)).map((t) => t.id);
      if (Array.isArray(p.peers) || hers.length) p.peers = [...new Set([...(p.peers || []), ...hers].flatMap(device))];
      if (Array.isArray(p.users)) p.users = [...new Set(p.users.map(person).filter(Boolean))];
      if (Array.isArray(p.peerGroups)) p.peerGroups = p.peerGroups.filter((id) => groups.has(id));
    }
    db.prepare('UPDATE vpn_dns SET settings = ? WHERE id = 1').run(JSON.stringify(s));
  }
  // a pause opens: only for who is surely the same
  for (const x of db.prepare("SELECT scope, target_id AS id FROM vpn_dns_pauses WHERE scope <> 'all'").all()) {
    const to = x.scope === 'user' ? person(x.id) : (device(x.id).includes(x.id) ? x.id : null);
    if (to !== x.id) db.prepare('DELETE FROM vpn_dns_pauses WHERE scope = ? AND target_id = ?').run(x.scope, x.id);
  }
}

function known(data) {
  const of = (kind) => new Map([...same(getDb(), kind, data || {}).same].map(([f, t]) => [t.id, f]));
  return { peer: of('peers'), route: of('routes') };
}

/** Columns of a row that stays which the restore makes itself: a file that does not have them says it another way */
const MADE = Object.fromEntries(Object.entries(KINDS).map(([k, v]) => [k, v.made || []]));

/** Gateways that keep their row → Map(name in the file → number) */
function stayingGateways(data) { return new Map([...same(getDb(), 'peers', data || {}).same].filter(([, t]) => t.peer_type === 'gateway').map(([f, t]) => [f.name, t.id])); }
/** People of the file who are surely somebody of today → Map(user name in the file → number) */
function samePeople(data) { return new Map([...same(getDb(), 'users', data || {}).same].map(([f, t]) => [f.username, t.id])); }

module.exports = { TODAY, stayingGateways, samePeople, look, sameId, keep, known, TABLES, PEOPLE, MADE };
