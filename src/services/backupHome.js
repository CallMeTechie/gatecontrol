'use strict';

// Restoring a backup and what belongs to a gateway at home: the DNS filter with its profiles, the devices and whose they are, the
// address assignment, the backup line, cameras, printers … None of that is in a backup. A gateway that is there today and in the
// backup is the same one when its key or its sign-in is the same: then its row stays and is only written anew, so everything that
// hangs on it stays as it is today. Any other gateway comes back without it, and the page says so before (look()).
//
//   look(data)                       → { keeps: [name], bare: [name], gone: [name], assigns: [name] } for the preview
//   keep(db, data)                   before the devices are deleted → what the restore needs of it
//   kept.ids                         rows of `peers` that are not deleted
//   kept.settle(name, id)            the device `name` was inserted anew as `id` → the number it has from now on
//   kept.people(db, userIdByName)    the accounts are back: whose device it is, and who is in a profile

const { getDb } = require('../db/connection');
const logger = require('../utils/logger');

// What hangs on a gateway. tests/backup_home.test.js: every table of that kind is in one of the two lists.
const STAYS = ['gateway_features', 'gateway_dns', 'gateway_cache', 'netwatch_devices', 'gateway_pool_members', 'gateway_edge', 'edge_assignments', 'edge_logs', 'mqtt_accounts', 'print_devices', 'gateway_ble_sensors',
  'home_cameras', 'home_camera_gateways', 'gateway_zigbee_devices', 'gateway_transcode', 'dhcp_ha_certs', 'dhcp_leases', 'dhcp_events', 'uplink_events', 'wlan_incidents', 'wlan_events',
  'dns_reports', 'dns_stats_day', 'cache_stats_day', 'home_cache_have', 'inetq_samples', 'inetq_hourly', 'inetq_outages', 'inetq_speedtests', 'peer_traffic_snapshots'];
// … and goes with a restore as ever: comes from the backup itself, belongs to a person, or is a code that waits for somebody
const GOES = ['gateway_meta', 'route_peer_acl', 'gateway_pairing_codes', 'client_enrollment_codes', 'support_bundles', 'device_locations', 'peer_endpoints_seen', 'print_jobs', 'print_scans', 'print_ocr', 'mcp_agents'];

const list = (x) => (Array.isArray(x) ? x.filter((r) => r && typeof r === 'object') : []);
/** Gateways of today and of the backup that are the same → [{ id, name (today), as (in the backup) }]; the rest on both sides */
function match(data) {
  const db = getDb();
  const today = db.prepare(`SELECT p.id, p.name, p.public_key AS key, gm.api_token_hash AS hash FROM peers p LEFT JOIN gateway_meta gm ON gm.peer_id = p.id WHERE p.peer_type = 'gateway' ORDER BY p.id`).all();
  const hashes = new Map(list(data.gateway_meta).map((m) => [m.peer_name, m.api_token_hash]));
  const then = list(data.peers).filter((p) => p.peer_type === 'gateway').map((p) => ({ name: p.name, key: p.public_key, hash: hashes.get(p.name) || null }));
  const same = [];
  const left = new Set(then);
  for (const how of ['key', 'hash']) {
    for (const g of today) {
      if (same.some((x) => x.id === g.id)) continue;
      const hit = [...left].filter((x) => x[how] && x[how] === g[how]);
      // a name twice: the backup itself tells its devices apart by the name alone
      if (hit.length !== 1 || then.filter((x) => x.name === hit[0].name).length !== 1) continue;
      left.delete(hit[0]);
      same.push({ id: g.id, name: g.name, as: hit[0].name });
    }
  }
  return { same, bare: [...left].map((x) => x.name), gone: today.filter((g) => !same.some((x) => x.id === g.id)) };
}

/** Does it hand out the addresses at home right now? */
function assigns(id) { try { return require('./homeDhcp').settingsOf(id).stage === 'on'; } catch { return false; } }

function look(data) {
  const m = match(data || {});
  return { keeps: m.same.map((x) => x.as), bare: m.bare, gone: m.gone.map((g) => g.name), assigns: m.gone.filter((g) => assigns(g.id)).map((g) => g.name) };
}

function keep(db, data) {
  const { same } = match(data);
  const byName = new Map(same.map((x) => [x.as, x.id]));
  const ids = same.map((x) => x.id);
  const marks = ids.map(() => '?').join(',');
  const owners = ids.length ? db.prepare(`SELECT id, owner_user_id AS user, presence FROM netwatch_devices WHERE owner_user_id IS NOT NULL AND peer_id IN (${marks})`).all(...ids) : [];
  const names = new Map(db.prepare('SELECT id, username FROM users').all().map((u) => [u.id, u.username]));
  for (const t of ids.length ? GOES : []) db.prepare(`DELETE FROM ${t} WHERE peer_id IN (${marks})`).run(...ids);
  // out of the way of the devices that come back: a key and a name in the network are there only once
  for (const id of ids) db.prepare("UPDATE peers SET public_key = 'restore:' || id, hostname = NULL WHERE id = ?").run(id);
  return {
    ids,
    settle(name, id) {
      const mine = byName.get(name);
      if (mine === undefined) return id;
      const row = db.prepare('SELECT * FROM peers WHERE id = ?').get(id);
      db.prepare('DELETE FROM peers WHERE id = ?').run(id);
      const cols = Object.keys(row).filter((c) => c !== 'id');
      db.prepare(`UPDATE peers SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((c) => row[c]), mine);
      return mine;
    },
    /** The number of an account may mean somebody else now: by the name alone. Nobody of that name any more: nobody. */
    people(userIdByName) {
      const now = (user) => userIdByName.get(names.get(user)) || null;
      const set = db.prepare('UPDATE netwatch_devices SET owner_user_id = ?, presence = ? WHERE id = ?');
      for (const d of owners) { const u = now(d.user); set.run(u, u ? d.presence : 0, d.id); }
      for (const id of ids) {
        const r = db.prepare('SELECT settings FROM gateway_dns WHERE peer_id = ?').get(id);
        if (!r) continue;
        let s;
        try { s = JSON.parse(r.settings); } catch { continue; }
        if (!Array.isArray(s.profiles)) continue;
        for (const p of s.profiles) if (p && Array.isArray(p.users)) p.users = [...new Set(p.users.map(now).filter(Boolean))].sort((a, b) => a - b);
        db.prepare('UPDATE gateway_dns SET settings = ? WHERE peer_id = ?').run(JSON.stringify(s), id);
      }
      if (ids.length) logger.info({ gateways: ids.length }, 'backup restore: the settings of the home stay as they are');
    },
  };
}

module.exports = { look, keep, STAYS, GOES };
