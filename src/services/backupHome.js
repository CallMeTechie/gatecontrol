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
//   look(data)         → { homes: [{ key, names, filter, devices, … }], fresh: [name], joins: [name], on: [name] }   what there is to choose
//   choose(data, [{ key, digest }]) → what apply() needs, from before the restore; throws { code: 'home_changed' } when it is not what was shown
//   apply(data, chosen, at)   after the restore is through, as a step of its own
//
// A restore switches nothing on or off at home. On gateways that are the same all stays as it is today, unless a person chose the
// backup for that home: then profiles of the filter and devices are as in the file, and what was there is kept for a week (homeChoice.js).
// One that is new gets them from the file, with the filter off. Address assignment, house failover and backup line are only put down for
// a person to decide at the gateway (homeFromBackup.js).

const logger = require('../utils/logger');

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

// ─── Put in ─────────────────────────────────────────────────────────────

const MAC_RE = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/;
const MAX_DEVICES = 2000;
const MAX = { gateways: 200, homes: 200, profiles: 16, schedules: 12, patterns: 200, members: 256 }; // more than these GateControl never writes
const db = () => require('../db/connection').getDb();
const dns = () => require('./homeDns');
const lower = (x) => (typeof x === 'string' ? x.trim().toLowerCase() : '');
const words = (x, n) => list(x).filter((y) => typeof y === 'string').slice(0, n);
const text = (x, n) => (typeof x === 'string' && x.trim() ? x.trim().slice(0, n) : null);

/** What the file has of each gateway, by name; two of one name are nobody's. */
function saved(data) {
  const home = (data || {}).home;
  const out = new Map();
  if (!home || typeof home !== 'object' || home.version !== VERSION) return out;
  for (const g of list(home.gateways).slice(0, MAX.gateways)) if (g && typeof g === 'object' && typeof g.gateway === 'string') out.set(g.gateway, out.has(g.gateway) ? null : g);
  for (const [k, v] of out) if (!v || !(filterIn(v) || list(v.devices).length || PARTS.some((p) => v[p] && typeof v[p] === 'object'))) out.delete(k);
  return out;
}
/** What is decided at the gateway */
const PARTS = ['dhcp', 'house', 'uplink'];
function filterIn(g) {
  const f = g.filter;
  if (!f || typeof f !== 'object' || Array.isArray(f)) return null;
  return { ...f, allowAll: words(f.allowAll, MAX.patterns), profiles: list(f.profiles).filter((p) => p && typeof p === 'object').slice(0, MAX.profiles)
    .map((p) => ({ ...p, schedules: list(p.schedules).filter((x) => x && typeof x.from === 'string' && typeof x.to === 'string').slice(0, MAX.schedules), allow: words(p.allow, MAX.patterns), deny: words(p.deny, MAX.patterns), people: words(p.people, MAX.members), macs: words(p.macs, MAX.members).map(lower).filter((m) => MAC_RE.test(m)) })) };
}
/** What was decided about devices, on whichever of these gateways last */
function devicesIn(entries) {
  const out = new Map();
  for (const d of entries.flatMap((g) => list(g.devices)).slice(0, MAX_DEVICES)) {
    const mac = d && typeof d === 'object' ? lower(d.mac) : '';
    if (!MAC_RE.test(mac)) continue;
    const at = Number.isSafeInteger(d.decided_at) ? d.decided_at : 0;
    if (!out.has(mac) || out.get(mac).at < at) out.set(mac, { mac, at, name: text(d.name, 60), person: d.guest === true ? null : text(d.person, 200), guest: d.guest === true, watch: d.watch === true });
  }
  return [...out.values()];
}
/** The address of a DNS provider of one's own | null; undefined: sealed with another key */
function urlOf(f) {
  const sealed = ((f || {}).upstream || {}).url_enc;
  if (!sealed) return null;
  if (typeof sealed !== 'string') return undefined;
  try { return require('../utils/crypto').decrypt(sealed); } catch { return undefined; }
}
/** The same filter on two gateways of the file, however the address was sealed */
const plain = (f) => JSON.stringify({ ...f, on: null, upstream: { ...(f.upstream || {}), url_enc: urlOf(f) || null } });
/**
 * A filter of the file as settings of today. user(name), device(mac) → number | null. home: of today — on or off is as
 * there, and so is the provider when its address cannot be read
 */
function settingsFrom(f, { user, device, home }) {
  const now = dns().get(home[0]);
  const url = urlOf(f);
  const up = f.upstream && typeof f.upstream === 'object' ? f.upstream : {};
  const ids = (l, of) => [...new Set(list(l).map(of).filter((x) => x != null))];
  return dns().normalize({ enabled: now.enabled, logQueries: f.logQueries, vpnNames: f.vpnNames, allowAll: f.allowAll,
    upstream: url === undefined ? now.upstream : { provider: up.provider, url, fallbackRouter: up.fallbackRouter },
    profiles: list(f.profiles).filter((p) => p && typeof p === 'object').map(({ people, macs, ...p }) => ({ ...p, users: ids(people, user), devices: ids(macs, (m) => device(lower(m))) })) });
}
/** Homes of today with gateways that are the same in the file, and what it has of them. staying: Map(name in the file → number) */
function homesOf(data, staying) {
  const parts = saved(data);
  const names = new Map([...staying].map(([name, id]) => [Number(id), name]));
  return require('./homeNetwork').gatewayHomes().map((home) => {
    const entries = home.filter((id) => parts.has(names.get(id))).map((id) => parts.get(names.get(id)));
    const own = new Map(home.filter((id) => parts.has(names.get(id)) && filterIn(parts.get(names.get(id)))).map((id) => [id, filterIn(parts.get(names.get(id)))]));
    const filters = [...own.values()];
    // they were set up differently then, and nobody had said which one held: each gets its own, and it is asked again
    const unclear = filters.some((f) => plain(f) !== plain(filters[0]));
    const now = home.map((id) => dns().gatewayName(id) || '–');
    return { home: home.slice(), rest: home.filter((id) => parts.has(names.get(id))).map((id) => [id, parts.get(names.get(id))]), names: now, key: now.slice().sort().join('\n'), filter: unclear ? null : filters[0] || null, own, unclear, devices: devicesIn(entries) };
  }).filter((h) => h.filter || h.unclear || h.devices.length || h.rest.some(([, g]) => PARTS.some((p) => g[p])));
}
/**
 * Which gateways get which filter of the file → [[gateways], filter | null]. One for the whole home; each its own when they were set up
 * differently then; and one by one while it is on for some of them only, because on or off stays as it is.
 */
function ways(h) {
  if (h.unclear) return [...h.own].filter(([id]) => h.home.includes(id)).map(([id, f]) => [[id], f]);
  return h.filter && new Set(h.home.map((id) => dns().get(id).enabled)).size > 1 ? h.home.map((id) => [[id], h.filter]) : [[h.home, h.filter]];
}
const rowOf = (home, mac) => db().prepare(`SELECT * FROM netwatch_devices WHERE mac = ? AND peer_id IN (${home.map(() => '?').join(',')}) ORDER BY decided_at IS NULL, decided_at DESC, id LIMIT 1`).get(mac, ...home) || null;
const rowsAt = (home, mac) => db().prepare(`SELECT * FROM netwatch_devices WHERE mac = ? AND peer_id IN (${home.map(() => '?').join(',')}) ORDER BY peer_id`).all(mac, ...home);
const idOf = (home) => (mac) => (rowOf(home, mac) || {}).id || null;
const differs = (row, d, owner) => !row || (row.guest === 1) !== d.guest || (row.owner_user_id || null) !== (owner || null) || (!!d.name && row.name !== d.name) || (!d.guest && (row.status === 'watch') !== d.watch);
/** On any of these gateways, or seen on none of them */
const anyDiffers = (home, d, owner) => { const l = rowsAt(home, d.mac); return !l.length || l.some((r) => differs(r, d, owner)); };

function look(data) {
  const parts = saved(data);
  if (!parts.size) return { homes: [], fresh: [], joins: [], on: [] };
  const staying = require('./backupKeep').stayingGateways(data);
  // somebody of the file who is nobody of today gets a number of their own here, only to name them
  const sure = require('./backupKeep').samePeople(data);
  const there = new Map(list(data.users).filter((u) => u && typeof u.username === 'string').map((u) => [u.username, u]));
  const today = new Map(db().prepare('SELECT username, id, enabled FROM users WHERE system_account IS NULL').all().map((u) => [u.username, u]));
  const locked = new Set([...today.values()].filter((u) => !u.enabled).map((u) => u.id));
  const more = new Map();
  const numbers = new Map();
  const user = (name) => {
    // a file without people leaves those of today
    if (!there.size) return (today.get(name) || {}).id || null;
    if (!name || !there.has(name)) return null;
    if (sure.has(name)) return sure.get(name);
    if (!numbers.has(name)) { numbers.set(name, -1 - numbers.size); more.set(numbers.get(name), name); }
    return numbers.get(name);
  };
  // whose device it can be afterwards: somebody locked or gone gets none, and it stays as it is (putDevice())
  const owns = (d) => { const id = user(d.person); return !d.person || (id !== null && !locked.has(id) && !locked.has((today.get(d.person) || {}).id) && (there.get(d.person) || {}).enabled !== 0); };
  const homes = homesOf(data, staying).map((h) => {
    const sides = require('./homeChoice').sidesOf(h.home);
    const now = sides.map((ids) => dns().get(ids[0]));
    const devices = h.devices.filter(owns);
    const from = (f, ids) => settingsFrom(f, { user: (n) => { const id = user(n); return id > 0 ? id : null; }, device: idOf(h.home), home: ids });
    const each = ways(h).map(([ids, f]) => [ids, f && from(f, ids)]);
    const decided = devices.map((d) => ({ mac: d.mac, name: d.name, guest: d.guest ? 1 : 0, owner_user_id: user(d.person) }));
    const changes = [...new Map(each.flatMap(([ids, to]) => require('./homeChoice').compare(ids, { settings: to, devices: decided }, more, h.home)).map((x) => [JSON.stringify(x), x])).values()];
    const rows = devices.map((d) => [d, rowsAt(h.home, d.mac)]);
    const had = new Set(now.flatMap((s) => s.profiles.slice(1)).map((p) => p.name.toLowerCase()));
    const ofDevices = (x) => x.key.startsWith('dev_');
    const rest = [...new Set(h.rest.flatMap(([id, g]) => require('./homeFromBackup').open(id, g)))];
    const shown = { key: h.key, names: h.names, rest, unclear: h.unclear, url_lost: [...h.own.values()].some((f) => urlOf(f) === undefined), filter: changes.filter((x) => !ofDevices(x)), devices: changes.filter(ofDevices),
      profiles: [...new Set(each.flatMap(([, to]) => (to ? to.profiles.slice(1).map((p) => p.name) : [])))].filter((n) => !had.has(n.toLowerCase())),
      renamed: rows.filter(([d, l]) => d.name && l.some((r) => r.name !== d.name)).length, added: rows.filter(([, l]) => !l.length).length,
      same: !rest.length && each.every(([ids, to]) => !to || ids.every((id) => JSON.stringify(to) === JSON.stringify(dns().get(id)))) && devices.every((d) => !anyDiffers(h.home, d, user(d.person))) };
    // what is shown, what the file has, and what it is compared with: all have to be the same when it is put in
    return { ...shown, digest: digestOf([shown, [...h.own], h.devices, h.rest, now, rows.map(([d, l]) => [d, [...new Set(l.map((r) => JSON.stringify([r.owner_user_id, r.guest, r.name, r.status])))]])]) };
  });
  const gateways = new Set(list(data.peers).filter((p) => p && p.peer_type === 'gateway').map((p) => p.name));
  const added = [...parts.keys()].filter((name) => gateways.has(name) && !staying.has(name));
  // at home with one that is there today: then it gets the filter and the devices of that one
  const joins = added.filter((name) => list(data.home.homes).slice(0, MAX.homes).some((h) => list(h).includes(name) && h.slice(0, MAX.gateways).some((n) => staying.has(n))));
  const fresh = added.filter((name) => !joins.includes(name));
  // on: the filter was switched on there, and is not by itself
  return { homes, fresh, joins, on: fresh.filter((name) => (filterIn(parts.get(name)) || {}).on === true) };
}

const digestOf = (x) => require('node:crypto').createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0, 24);

/** What a person decided about a device, as in the file. → false: it stays as it is */
function putDevice(home, d, owner) { // home: the gateways it was chosen for, and no others
  const netwatch = require('./netwatch');
  // whose it was cannot be said any more
  if (d.person && !owner) return false;
  if (!anyDiffers(home, d, owner)) return true;
  const row = rowOf(home, d.mac);
  const now = Date.now();
  if (!row) {
    netwatch.takeOver({ mac: d.mac, vendor: null, hostname: null, random_mac: 0, first_seen: now, last_seen: now, status: d.watch ? 'watch' : 'known', name: d.name, owner_user_id: owner, presence: 0, guest: d.guest ? 1 : 0, decided_at: d.at || null, notified_at: now }, home[0]);
    return true;
  }
  const counts = !!owner && row.owner_user_id === owner && row.presence === 1;
  const name = d.name ? { name: d.name } : {};
  try { netwatch.update(row.peer_id, row.id, d.guest ? { ...name, guest: true } : { ...name, guest: false, ownerUserId: owner, status: d.watch ? 'watch' : 'known', presence: counts }, { within: home }); return true; } catch (e) {
    logger.warn({ err: e.message, code: e.code }, 'backup restore: a device at home stays as it is');
    return false;
  }
}
/** The homes a person chose the backup for, as they are now: names and groups may change with the restore. */
function choose(data, picks) {
  const staying = require('./backupKeep').stayingGateways(data);
  if (!picks.length) return { staying, homes: [] };
  const shown = new Map(look(data).homes.map((h) => [h.key, h.digest]));
  const homes = homesOf(data, staying);
  const chosen = picks.map((p) => (p && shown.has(p.key) && shown.get(p.key) === p.digest ? homes.find((h) => h.key === p.key) : null));
  if (chosen.includes(null)) throw Object.assign(new Error('the home network is not the one of the preview any more'), { code: 'home_changed' });
  return { staying, homes: [...new Set(chosen)] };
}
/** → { homes: [gateway], fresh: [gateway], left: [device], decide: [gateway] with something to decide there, joined: [gateway] that got what holds in its home } */
function apply(data, { staying, homes }, at) {
  const users = new Map(db().prepare('SELECT username, id, enabled FROM users WHERE system_account IS NULL').all().map((u) => [u.username, u]));
  // somebody who is locked stays in the profile, and gets no device
  const user = (name) => (users.get(name) || {}).id || null;
  const owner = (name) => ((users.get(name) || {}).enabled ? users.get(name).id : null);
  const out = { homes: [], fresh: [], left: [], decide: [], joined: [] };
  const later = (id, g) => { const P = require('./homeFromBackup'); if (!P.open(id, g).length) return; P.note(id, at, g); out.decide.push(dns().gatewayName(id)); };
  const put = (home, filter, devices, ids = home) => {
    for (const d of devices) if (!putDevice(home, d, owner(d.person))) out.left.push(d.name || d.mac);
    // a device that is only named in a profile, and was not seen here yet: its row is what the profile goes by
    for (const mac of new Set(filter ? filter.profiles.flatMap((p) => p.macs) : [])) if (!rowOf(home, mac)) putDevice(home, { mac, at: 0, name: null, person: null, guest: false, watch: false }, null);
    return filter && settingsFrom(filter, { user, device: idOf(home), home: ids });
  };
  const T = require('./notify/text');
  const lang = T.serverLang();
  const day = typeof at === 'string' && at.length < 40 && Number.isFinite(Date.parse(at)) ? new Date(at).toLocaleDateString(lang === 'de' ? 'de-DE' : 'en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' }) : '–';
  for (const x of homes) {
    // only the gateways it was chosen for, also when the groups of the file bring others to them: then it is asked which filter holds
    const h = { ...x, home: x.home.filter((id) => dns().gatewayName(id)) };
    if (!h.home.length) continue;
    db().transaction(() => {
      require('./homeChoice').keepNow(h.home, h.devices.map((d) => d.mac), { filter: h.own.size > 0, by: T.t(lang, 'st.bk.hm.by', { date: day }), was: T.t(lang, 'st.bk.hm.was') });
      const list = ways(h);
      for (const [n, [ids, f]] of list.entries()) { const to = put(h.home, f, n ? [] : h.devices, ids); if (to) dns().writeHome(ids, to); }
      // not one filter for all of them: it is asked which of them holds
      if (h.unclear || list.length > 1) require('./homeChoice').undecided(h.home);
      // what an earlier backup put down there is out of date with this one
      for (const id of h.home) require('./homeFromBackup').forget(id);
      for (const [id, g] of h.rest) later(id, g);
    })();
    out.homes.push(...h.names);
  }
  const old = new Set([...staying.values()].map(Number));
  for (const [name, g] of saved(data)) {
    const rows = staying.has(name) ? [] : db().prepare("SELECT id FROM peers WHERE name = ? AND peer_type = 'gateway'").all(name);
    if (rows.length !== 1) continue;
    // in a home with one of today it gets the filter and the devices that hold there
    const there = require('./homeNetwork').homeOf(rows[0].id).filter((id) => old.has(id));
    const joins = there.length > 0;
    db().transaction(() => {
      if (!joins) { const s = put([rows[0].id], filterIn(g), devicesIn([g])); if (s) dns().writeHome([rows[0].id], { ...s, enabled: false }); }
      // (more than one side there: then it is asked which of them holds)
      else if (require('./homeChoice').sidesOf(there).length === 1) dns().writeHome([rows[0].id], dns().get(there[0]));
      later(rows[0].id, g);
    })();
    (joins ? out.joined : out.fresh).push(name);
  }
  return out;
}

module.exports = { exportHome, look, choose, apply, VERSION };
