'use strict';

// The settings of the home network in a backup: DNS filter, devices, address assignment (DHCP), house failover and backup line of every
// gateway. They name people, gateways and devices by number; the backup has user names, names and MAC addresses instead.
//
//   data.home = { version, homes: [[gateway]], gateways: [{ gateway, filter, devices, dhcp, house, uplink }] }
//                                 a part that was never set up is null, `on`: was it switched on then
//
// Never in it: passwords and keys (the one of the house failover is made anew), certificates, addresses handed out, who is online,
// measurements, pauses and more time. Of a change on trial the value before it. The address of a DNS provider of one's own may hold a
// personal key: encrypted.
//
//   exportHome(db)     → the above
//   savedFor(data)     → [name of a gateway] whose settings are in the file
//
// A restore does not use them yet: on the same server everything at home stays as it is today (backupKeep.js).

const VERSION = 1;

const list = (x) => (Array.isArray(x) ? x : []);
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));

function exportHome(db) {
  const names = new Map(db.prepare("SELECT id, name FROM peers WHERE peer_type = 'gateway'").all().map((p) => [p.id, p.name]));
  const people = new Map(db.prepare('SELECT id, username FROM users').all().map((u) => [u.id, u.username]));
  const rows = db.prepare('SELECT * FROM netwatch_devices ORDER BY id').all();
  const macs = new Map(rows.map((r) => [r.id, r.mac]));
  const named = (map, ids) => list(ids).map((id) => map.get(id)).filter(Boolean);
  const tried = require('./netTrial').gatewayBefore();
  const has = (table) => new Set(db.prepare(`SELECT peer_id FROM ${table}`).all().map((r) => r.peer_id));
  const [filters, features] = [has('gateway_dns'), has('gateway_features')];
  const before = (kind, id, settings) => ({ ...settings, ...(tried[`${kind}:${id}`] || {}) });

  const filter = (id) => {
    const s = before('dns', id, require('./homeDns').get(id));
    const { url, ...upstream } = s.upstream;
    return { on: s.enabled, logQueries: s.logQueries, upstream: { ...upstream, url_enc: url ? require('../utils/crypto').encrypt(url) : null }, allowAll: s.allowAll, vpnNames: s.vpnNames,
      profiles: s.profiles.map(({ users, devices, ...p }) => ({ ...p, people: named(people, users), macs: [...new Set(named(macs, devices))] })) };
  };
  // what somebody decided about a device; the rest the gateway sees by itself
  const devices = (id) => rows.filter((r) => r.peer_id === id && (r.decided_at != null || r.name || r.owner_user_id != null || r.guest === 1 || r.status === 'watch'))
    .map((r) => ({ mac: r.mac, name: r.name || null, person: people.get(r.owner_user_id) || null, guest: r.guest === 1, watch: r.status === 'watch', decided_at: r.decided_at || null }));
  const dhcp = (s) => {
    if (s.stage === 'off' && !s.rangeStart && !s.reservations.length) return null;
    const partner = (m) => (m && names.get(m.id)) || null;
    return { on: s.stage === 'on', subnet: s.net ? s.net.subnet : null, ...pick(s, ['rangeStart', 'rangeEnd', 'excludes', 'leaseKnownH', 'leaseNewH', 'dns', 'dnsServers', 'reservations']),
      standby: s.ha ? partner(s.ha.standby) : null, backup: s.ha ? partner(s.ha.backup) : null };
  };
  const house = (s) => (!s.vip ? null : { on: s.stage === 'on', balance: s.lb === 'on', members: named(names, s.members), ...pick(s, ['vip', 'vipB', 'devices', 'allowGuests', 'limitMb', 'dayLimitMb', 'rateKbit']) });
  const uplink = (s) => (!s.router ? null : { on: s.enabled, ...pick(s, ['router', 'prefix', 'address', 'addressAuto', 'testIntervalMin', 'limitMb']) });

  const gateways = [];
  for (const [id, gateway] of names) {
    const f = features.has(id) ? require('./gatewayFeatures').get(id) : null;
    const g = { gateway, filter: filters.has(id) ? filter(id) : null, devices: devices(id), dhcp: f && dhcp(f.dhcp), house: f && house(f.house), uplink: f && uplink(before('uplink', id, f.uplink)) };
    if (g.filter || g.devices.length || g.dhcp || g.house || g.uplink) gateways.push(g);
  }
  return { version: VERSION, homes: require('./homeNetwork').gatewayHomes().filter((h) => h.length > 1).map((h) => named(names, h)), gateways };
}

function savedFor(data) {
  const home = (data || {}).home;
  return home && typeof home === 'object' ? [...new Set(list(home.gateways).map((g) => g && g.gateway).filter((n) => typeof n === 'string' && n))] : [];
}

module.exports = { exportHome, savedFor, VERSION };
