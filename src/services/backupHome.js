'use strict';

// Restoring a backup and what belongs to a gateway at home: the DNS filter with its profiles, the devices and whose they are, the
// address assignment, the backup line, cameras, printers … None of that is in a backup. A gateway that is there today and in the
// backup is the same one when its key or its sign-in is the same: then its row stays and is only written anew, so everything that
// hangs on it stays as it is today, and so do its keys and its sign-in: that is what the device has. One that is locked today stays
// locked. Any other gateway comes back without it, and the page says so before (look()).
//
//   look(data)                       → { keeps, bare, gone, assigns, locked: [name], people: [name] } for the preview; people: who owns
//                                      a device or is in a profile today, and is not in the backup
//   keep(db, data)                   before the devices are deleted → what the restore needs of it
//   kept.ids                         rows of `peers` that are not deleted
//   kept.settle(peer, id)            the device `peer` of the backup was inserted anew as `id` → the number it has from now on
//   kept.done({ userIdByName })      everything is back: whose device it is, who is in a profile, sign-in, what runs out

const { getDb } = require('../db/connection');
const logger = require('../utils/logger');

// What hangs on a gateway. tests/backup_home.test.js: every table of that kind is in one of the two lists.
const STAYS = ['gateway_features', 'gateway_dns', 'gateway_cache', 'netwatch_devices', 'gateway_pool_members', 'gateway_edge', 'edge_assignments', 'edge_logs', 'mqtt_accounts', 'print_devices', 'gateway_ble_sensors',
  'home_cameras', 'home_camera_gateways', 'gateway_zigbee_devices', 'gateway_transcode', 'dhcp_ha_certs', 'dhcp_leases', 'dhcp_events', 'uplink_events', 'wlan_incidents', 'wlan_events',
  'dns_reports', 'dns_stats_day', 'cache_stats_day', 'home_cache_have', 'inetq_samples', 'inetq_hourly', 'inetq_outages', 'inetq_speedtests', 'peer_traffic_snapshots'];
// … and goes with a restore as ever: comes from the backup itself, belongs to a person, or is a code that waits for somebody
const GOES = ['gateway_meta', 'route_peer_acl', 'gateway_pairing_codes', 'client_enrollment_codes', 'support_bundles', 'device_locations', 'peer_endpoints_seen', 'print_jobs', 'print_scans', 'print_ocr', 'mcp_agents'];

const list = (x) => (Array.isArray(x) ? x.filter((r) => r && typeof r === 'object') : []);
// Settings that say how things are today, not how somebody wants them.
const TODAY = ['dhcp_nobody', 'dhcp_twice', 'home_choice'];
// What a gateway signs in with, and new keys that wait for it
const SIGN_IN = ['api_token_hash', 'push_token_encrypted', 'rekey_public_key', 'rekey_private_key_encrypted', 'rekey_preshared_key_encrypted', 'rekey_mode', 'rekey_requested_at', 'rekey_done_at', 'rekey_expired_at'];
const KEYS = ['public_key', 'private_key_encrypted', 'preshared_key_encrypted'];

/** Gateways of today and of the backup that are the same → [{ id, name (today), as (in the backup), from: its row there }]; the rest on both sides */
function match(data) {
  const db = getDb();
  const today = db.prepare(`SELECT p.id, p.name, p.public_key AS key, p.enabled, gm.api_token_hash AS hash FROM peers p LEFT JOIN gateway_meta gm ON gm.peer_id = p.id WHERE p.peer_type = 'gateway' ORDER BY p.id`).all();
  const hashes = new Map(list(data.gateway_meta).map((m) => [m.peer_name, m.api_token_hash]));
  const then = list(data.peers).filter((p) => p.peer_type === 'gateway').map((p) => ({ name: p.name, key: p.public_key, hash: hashes.get(p.name) || null, from: p }));
  const same = [];
  const left = new Set(then);
  // a name twice: the backup itself tells its devices apart by the name alone
  const named = (x) => list(data.peers).filter((p) => p.name === x.name).length;
  // the key of one and the sign-in of another: neither
  const is = (x, how) => today.find((g) => x[how] && x[how] === g[how]);
  const torn = (x) => { const [a, b] = [is(x, 'key'), is(x, 'hash')]; return !!a && !!b && a !== b; };
  for (const how of ['key', 'hash']) {
    for (const g of today) {
      if (same.some((x) => x.id === g.id)) continue;
      const hit = [...left].filter((x) => x[how] && x[how] === g[how]);
      if (hit.length !== 1 || named(hit[0]) !== 1 || torn(hit[0])) continue;
      left.delete(hit[0]);
      same.push({ id: g.id, name: g.name, as: hit[0].name, from: hit[0].from, locked: !g.enabled && !!hit[0].from.enabled });
    }
  }
  return { same, bare: [...left].map((x) => x.name), gone: today.filter((g) => !same.some((x) => x.id === g.id)) };
}

/** Does it hand out the addresses at home right now? */
function assigns(id) { try { return require('./homeDhcp').settingsOf(id).stage === 'on'; } catch { return false; } }

function look(data) {
  const m = match(data || {});
  return { keeps: m.same.map((x) => x.as), bare: m.bare, gone: m.gone.map((g) => g.name), assigns: m.gone.filter((g) => assigns(g.id)).map((g) => g.name),
    locked: m.same.filter((x) => x.locked).map((x) => x.as), people: missing(data || {}, m.same.map((x) => x.id)) };
}

/** Number and moment it was made: the same account, whatever it is called now */
const accountKey = (id, at) => (id && at ? `${id} ${at}` : null);
/** People of today who own a device or are in a profile of these gateways, and whom the backup does not have */
function missing(data, ids) {
  const then = list(data.users);
  if (!then.length || !ids.length) return [];
  const db = getDb();
  const marks = ids.map(() => '?').join(',');
  const used = new Set(db.prepare(`SELECT DISTINCT owner_user_id AS u FROM netwatch_devices WHERE owner_user_id IS NOT NULL AND peer_id IN (${marks})`).all(...ids).map((r) => r.u));
  for (const r of db.prepare(`SELECT settings FROM gateway_dns WHERE peer_id IN (${marks})`).all(...ids)) { try { for (const p of JSON.parse(r.settings).profiles || []) for (const u of p.users || []) used.add(u); } catch { /* none */ } }
  const names = new Set(then.map((u) => u.username));
  const keys = new Set(then.map((u) => accountKey(u.user_ref, u.created_at)));
  return db.prepare('SELECT id, username, display_name, created_at FROM users ORDER BY id').all().filter((u) => used.has(u.id) && !names.has(u.username) && !keys.has(accountKey(u.id, u.created_at))).map((u) => u.display_name || u.username);
}
/** Devices that are in a profile through their person → [{ gateway, user, device, profile }] */
function through(ids) {
  const dns = require('./homeDns');
  const out = [];
  for (const g of ids) {
    try {
      const rows = dns.devicesOf(g);
      const of = dns.assignment(g, dns.get(g), rows);
      for (const d of rows) if (d.owner_user_id != null && of.has(d.mac) && ids.includes(d.peer_id)) out.push({ gateway: g, user: d.owner_user_id, device: d.id, profile: of.get(d.mac) });
    } catch (e) { logger.warn({ err: e.message, gateway: g }, 'backup restore: the profiles of the DNS filter are not known'); }
  }
  return out;
}

function keep(db, data) {
  const { same, gone } = match(data);
  const byRow = new Map(same.map((x) => [x.from, x.id]));
  const ids = same.map((x) => x.id);
  const marks = ids.map(() => '?').join(',');
  const owners = ids.length ? db.prepare(`SELECT id, owner_user_id AS user, presence FROM netwatch_devices WHERE owner_user_id IS NOT NULL AND peer_id IN (${marks})`).all(...ids) : [];
  const names = new Map(db.prepare('SELECT id, username, created_at FROM users').all().map((u) => [u.id, u]));
  const was = new Map(ids.map((id) => [id, { peer: db.prepare('SELECT * FROM peers WHERE id = ?').get(id), meta: db.prepare('SELECT * FROM gateway_meta WHERE peer_id = ?').get(id) }]));
  const inProfile = through(ids);
  const pauses = db.prepare('SELECT * FROM home_internet').all();
  const consents = db.prepare('SELECT * FROM presence_consent').all();
  const ended = require('./homeDhcp').endsWith(gone.map((g) => g.id));
  const ofToday = TODAY.map((k) => db.prepare('SELECT * FROM settings WHERE key = ?').get(k)).filter(Boolean);
  const put = (t, r) => { const c = Object.keys(r); db.prepare(`INSERT OR IGNORE INTO ${t} (${c.join(', ')}) VALUES (${c.map(() => '?').join(', ')})`).run(...c.map((k) => r[k])); };
  for (const t of ids.length ? GOES : []) db.prepare(`DELETE FROM ${t} WHERE peer_id IN (${marks})`).run(...ids);
  // out of the way of the devices that come back: a key and a name in the network are there only once
  for (const id of ids) db.prepare("UPDATE peers SET public_key = 'restore:' || id, hostname = NULL WHERE id = ?").run(id);
  return {
    ids,
    settle(peer, id) {
      const mine = byRow.get(peer);
      if (mine === undefined) return id;
      const row = db.prepare('SELECT * FROM peers WHERE id = ?').get(id);
      db.prepare('DELETE FROM peers WHERE id = ?').run(id);
      const before = was.get(mine).peer;
      for (const k of KEYS) row[k] = before[k];
      if (!before.enabled && row.enabled) Object.assign(row, { enabled: 0, off_reason: before.off_reason, license_disabled: before.license_disabled });
      const cols = Object.keys(row).filter((c) => c !== 'id');
      db.prepare(`UPDATE peers SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((c) => row[c]), mine);
      return mine;
    },
    done({ userIdByName }) {
      for (const [id, { meta }] of was) {
        if (!meta) continue;
        const cols = SIGN_IN.filter((c) => c in meta);
        const { location_id: _, ...rest } = meta;
        if (!db.prepare(`UPDATE gateway_meta SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE peer_id = ?`).run(...cols.map((c) => meta[c]), id).changes) put('gateway_meta', rest);
      }
      for (const k of TODAY) db.prepare('DELETE FROM settings WHERE key = ?').run(k);
      for (const s of ofToday) put('settings', s);
      if (ended.length) require('./homeDhcp').noteEnded(ended);
      // An account by its name, else by its number and the moment it was made. Nobody any more: its devices belong to nobody, but
      // they stay in the profile they were in.
      const again = new Map(db.prepare('SELECT id, created_at FROM users').all().map((u) => [accountKey(u.id, u.created_at), u.id]));
      const sure = (user) => { const u = names.get(user); return (u && again.get(accountKey(u.id, u.created_at))) || null; };
      const now = (user) => { const u = names.get(user); return u ? userIdByName.get(u.username) || sure(user) : null; };
      for (const x of pauses) if (now(x.user_id)) put('home_internet', { ...x, user_id: now(x.user_id) });
      for (const x of consents) if (sure(x.user_id)) put('presence_consent', { ...x, user_id: sure(x.user_id) });
      const set = db.prepare('UPDATE netwatch_devices SET owner_user_id = ?, presence = ? WHERE id = ?');
      for (const d of owners) { const u = now(d.user); set.run(u, u ? d.presence : 0, d.id); }
      for (const id of ids) {
        const r = db.prepare('SELECT settings FROM gateway_dns WHERE peer_id = ?').get(id);
        if (!r) continue;
        let s;
        try { s = JSON.parse(r.settings); } catch { continue; }
        if (!Array.isArray(s.profiles)) continue;
        for (const x of inProfile) { const p = x.gateway === id && !now(x.user) && s.profiles.find((y) => y && y.id === x.profile); if (p) p.devices = [...new Set([...(p.devices || []), x.device])].sort((a, b) => a - b); }
        for (const p of s.profiles) if (p && Array.isArray(p.users)) p.users = [...new Set(p.users.map(now).filter(Boolean))].sort((a, b) => a - b);
        db.prepare('UPDATE gateway_dns SET settings = ? WHERE peer_id = ?').run(JSON.stringify(s), id);
      }
      if (ids.length) logger.info({ gateways: ids.length }, 'backup restore: the settings of the home stay as they are');
    },
  };
}

module.exports = { look, keep, STAYS, GOES };
