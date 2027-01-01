'use strict';

// Two gateways come together in one home (services/homeNetwork.js), and both were set up before, differently: which DNS filter and
// which assignment of the devices holds at home? Until somebody says it, each gateway keeps its own: nothing is made alike between
// them. Without this the filter saved last would win, with the profiles, times and exceptions of the other one gone unasked.
//
//   agreed     gateways that were made alike once (sets of ids). Among them the last change goes to all, as ever, also after the home
//              fell apart for a while. A home where nothing differs, or only one of them was ever set up, agrees by itself
//   question   open(peerId): what differs, per side. Answered by choose() on the page, by saving something in the filter of one of
//              them (homeDns.js changed()), never by Claude Code
//   replaced   what the others had, kept a week: restore() brings it back, for all of them

const crypto = require('node:crypto');
const { getDb } = require('../db/connection');
const logger = require('../utils/logger');

const KEY = 'home_choice';
const KEEP_MS = 7 * 24 * 3600 * 1000;
const MAX_KEPT = 10;

class ChoiceError extends Error { constructor(code, message, more) { super(message || code); this.code = code; Object.assign(this, more); } }

const db = () => getDb();
const dns = () => require('./homeDns');
const marks = (ids) => ids.map(() => '?').join(',');
const isIds = (x) => Array.isArray(x) && x.every((n) => Number.isSafeInteger(n) && n > 0);
function stored() {
  let v = null;
  try { v = JSON.parse(require('./settings').get(KEY, '') || '{}'); } catch { v = null; }
  const o = v && typeof v === 'object' ? v : {};
  return { agreed: (Array.isArray(o.agreed) ? o.agreed : []).filter((x) => isIds(x) && x.length > 1), told: (Array.isArray(o.told) ? o.told : []).filter((x) => typeof x === 'string'),
    replaced: (Array.isArray(o.replaced) ? o.replaced : []).filter((x) => x && isIds(x.home) && x.by && Array.isArray(x.sides) && Number.isFinite(x.until)) };
}
function store(s) {
  const text = JSON.stringify({ agreed: s.agreed, told: s.told.slice(-20), replaced: s.replaced.slice(-MAX_KEPT) });
  if (text !== require('./settings').get(KEY, '')) require('./settings').set(KEY, text);
}
function homeOf(peerId) { try { return require('./homeNetwork').homeOf(Number(peerId)); } catch { return [Number(peerId)]; } }
const nameOf = (ids) => ids.map((id) => dns().gatewayName(id) || `#${id}`).join(', ');

// ─── What differs ───────────────────────────────────────────────────────

/** The gateways of a home in groups that were made alike before. */
function groups(home, agreed) {
  const rest = new Set(home);
  const out = [];
  for (const set of agreed) {
    const g = set.filter((id) => rest.has(id));
    if (g.length < 2) continue;
    g.forEach((id) => rest.delete(id));
    out.push(g);
  }
  return [...out, ...[...rest].map((id) => [id])].map((g) => g.sort((a, b) => a - b)).sort((a, b) => a[0] - b[0]);
}
/** The filter saved last in a group; null when none of them ever saved one. */
function filterOf(ids) {
  const r = db().prepare(`SELECT peer_id, updated_at FROM gateway_dns WHERE updated_at IS NOT NULL AND peer_id IN (${marks(ids)}) ORDER BY updated_at DESC, peer_id LIMIT 1`).get(...ids);
  return r ? { at: r.updated_at, settings: dns().get(r.peer_id) } : null;
}
/** Filters mean the same: profiles go by their name, for the number of a profile is made up by each gateway. */
const PIECES = ['lists', 'safeSearch', 'allow', 'deny', 'schedules'];
const members = (p) => JSON.stringify([p.users, macsOf(p.devices)]);
const sameRules = (a, b) => PIECES.every((k) => JSON.stringify(a[k]) === JSON.stringify(b[k]));
const sameProfile = (a, b) => sameRules(a, b) && members(a) === members(b);
const byName = (s, name) => s.profiles.slice(1).find((p) => p.name.toLowerCase() === name.toLowerCase()) || null;
const GENERAL = ['enabled', 'upstream', 'logQueries', 'vpnNames', 'allowAll'];
function sameFilter(a, b) {
  return GENERAL.every((k) => JSON.stringify(a[k]) === JSON.stringify(b[k])) && sameRules(a.profiles[0], b.profiles[0])
    && a.profiles.length === b.profiles.length && a.profiles.slice(1).every((p, i) => p.name === b.profiles[i + 1].name && sameProfile(p, b.profiles[i + 1]));
}
function macsOf(ids) {
  if (!ids.length) return [];
  return db().prepare(`SELECT DISTINCT mac FROM netwatch_devices WHERE id IN (${marks(ids)}) ORDER BY mac`).all(...ids).map((r) => r.mac);
}
/** Devices several groups decided about, with another person or with „Gast“ on one side only → [{ mac, rows: [row per group | null] }] */
function devicesOf(list) {
  const rows = db().prepare(`SELECT * FROM netwatch_devices WHERE decided_at IS NOT NULL AND peer_id IN (${marks(list.flat())}) ORDER BY decided_at DESC, id`).all(...list.flat());
  const macs = new Map();
  for (const r of rows) {
    const i = list.findIndex((g) => g.includes(r.peer_id));
    if (!macs.has(r.mac)) macs.set(r.mac, list.map(() => null));
    if (!macs.get(r.mac)[i]) macs.get(r.mac)[i] = r;
  }
  return [...macs].filter(([, x]) => {
    const known = x.filter(Boolean);
    return new Set(known.map((r) => r.guest === 1)).size > 1 || new Set(known.map((r) => r.owner_user_id).filter((o) => o != null)).size > 1;
  }).map(([mac, sides]) => ({ mac, rows: sides })).sort((a, b) => (a.mac < b.mac ? -1 : 1));
}
/** What is open in a home → { home, sides: [{ ids, filter, devices }], filter, devices, digest } | null */
function look(home, agreed) {
  const list = groups(home, agreed);
  if (list.length < 2) return null;
  const filters = list.map(filterOf);
  const set = filters.filter(Boolean);
  const filter = set.some((f) => !sameFilter(f.settings, set[0].settings));
  const devices = devicesOf(list);
  if (!filter && !devices.length) return null;
  const sides = list.map((ids, i) => ({ ids, filter: filters[i], devices: devices.map((d) => d.rows[i]) }));
  const digest = crypto.createHash('sha256').update(JSON.stringify(sides.map((s) => [s.ids, s.filter && s.filter.settings, s.devices.map((r) => r && [r.mac, r.owner_user_id, r.guest])]))).digest('hex').slice(0, 24);
  return { home: home.slice().sort((a, b) => a - b), sides, filter, devices: devices.map((d) => d.mac), digest };
}
/** The open question of the home of this gateway, or null. Never throws: unknown means as ever. */
function open(peerId) {
  try { const home = homeOf(peerId); return home.length < 2 ? null : look(home, stored().agreed); } catch (e) { logger.warn({ err: e.message, peerId }, 'home choice not known'); return null; }
}
/** Gateways to be made alike: the whole home, or while a question is open only those that were alike before. */
function together(home) {
  const s = stored();
  return look(home, s.agreed) ? groups(home, s.agreed) : [home];
}
/** Devices nobody decides about until the question is answered → Set of MAC */
const resting = (home) => { const q = look(home, stored().agreed); return new Set(q ? q.devices : []); };

// ─── Agreed by themselves, and the notice ───────────────────────────────

function agree(s, home) { s.agreed = [...s.agreed.map((x) => x.filter((id) => !home.includes(id))).filter((x) => x.length > 1), home.slice().sort((a, b) => a - b)]; }
/** Every few minutes and when a pool changed (gatewayOps.js), after the gateways were made alike. */
function refresh() {
  const s = stored();
  const there = new Set(db().prepare("SELECT id FROM peers WHERE peer_type = 'gateway'").all().map((r) => r.id));
  s.agreed = s.agreed.map((x) => x.filter((id) => there.has(id))).filter((x) => x.length > 1);
  s.replaced = s.replaced.filter((x) => x.until > Date.now() && x.home.every((id) => there.has(id)));
  const told = [];
  for (const home of require('./homeNetwork').gatewayHomes()) {
    if (home.length < 2) continue;
    const q = look(home, s.agreed);
    if (!q) { if (groups(home, s.agreed).length > 1) agree(s, home); continue; }
    const key = q.home.join(',');
    told.push(key);
    if (!s.told.includes(key)) tell(q);
  }
  // one that is not seen together for a moment is not said again
  s.told = [...new Set([...s.told.filter((k) => k.split(',').every((id) => there.has(Number(id))) && !s.agreed.some((x) => k.split(',').every((id) => x.includes(Number(id))))), ...told])];
  store(s);
}
const titleOf = (q) => (q.filter && q.devices.length ? 'both' : q.filter ? 'filter' : 'devices');
function tell(q) {
  try {
    const T = require('./notify/text');
    const lang = T.serverLang();
    const names = q.sides.map((x) => nameOf(x.ids));
    const and = T.t(lang, 'gwh.and');
    require('./activity').log('home_choice', `Gateways of one home network are set up differently: ${names.join(', ')}`, {
      source: 'system', severity: 'warning',
      details: { peer_id: q.home[0], home: q.home[0], push: { title: T.t(lang, `gwh.choice.title_${titleOf(q)}`), body: T.t(lang, 'push.home_choice.body', { names: `${names.slice(0, -1).join(', ')} ${and} ${names.at(-1)}` }), facts: [] } },
    });
  } catch (e) { logger.warn({ err: e.message }, 'home choice: notice not written'); }
}

// ─── Answered ───────────────────────────────────────────────────────────

const keepDevice = (r) => r && { mac: r.mac, owner: r.owner_user_id, guest: r.guest === 1, status: r.status, presence: r.presence === 1, name: r.name };
/** What a person decided about a device, on every gateway of the home. Somebody who is gone meanwhile stays out. */
function decide(home, d) {
  const row = db().prepare(`SELECT id, peer_id FROM netwatch_devices WHERE mac = ? AND peer_id IN (${marks(home)}) ORDER BY id LIMIT 1`).get(d.mac, ...home);
  if (!row) return;
  const patch = d.guest ? { guest: true } : { guest: false, ownerUserId: d.owner, presence: d.presence, ...(d.status === 'watch' ? { status: 'watch' } : { status: 'known' }) };
  try { require('./netwatch').update(row.peer_id, row.id, patch); } catch (e) { logger.warn({ err: e.message, code: e.code }, 'home choice: device left as it is'); }
}
/** The side of this gateway holds from now on. The others are kept for a week. Does not write the filter: that does the caller. */
function settle(q, peerId, actor = {}) {
  const win = q.sides.find((x) => x.ids.includes(Number(peerId)));
  const s = stored();
  const now = Date.now();
  agree(s, q.home);
  s.replaced = [...s.replaced.filter((x) => !x.home.some((id) => q.home.includes(id))), { home: q.home, at: now, until: now + KEEP_MS, by: { ids: win.ids, name: nameOf(win.ids) },
    sides: q.sides.filter((x) => x !== win && (x.filter || x.devices.some(Boolean))).map((x) => ({ ids: x.ids, name: nameOf(x.ids), settings: x.filter && x.filter.settings, devices: x.devices.map(keepDevice).filter(Boolean) })) }];
  store(s);
  for (const r of win.devices) if (r) decide(q.home, keepDevice(r));
  log('home_choice_made', `"${nameOf(win.ids)}" holds for all gateways of the home network`, q.home, actor);
}
function log(type, message, home, { ip, user } = {}) {
  try { require('./activity').log(type, message, { source: 'admin', ipAddress: ip, severity: 'info', details: { peer_id: home[0], home_peer_ids: home, ...(user ? { user } : {}) } }); } catch (e) { logger.debug({ err: e.message }, 'home choice not logged'); }
}
/** „Stand von … übernehmen“. digest: what the person saw; somebody changed one of them meanwhile → choice_changed. */
function choose(peerId, digest, actor = {}) {
  const q = open(peerId);
  if (!q || q.digest !== digest) throw new ChoiceError('choice_changed', 'the gateways are set up differently now: look again');
  const win = q.sides.find((x) => x.ids.includes(Number(peerId)));
  if (q.filter && !win.filter) throw new ChoiceError('choice_changed', 'nothing was ever set up on this gateway');
  const filter = win.filter || q.sides.map((x) => x.filter).find(Boolean);
  db().transaction(() => { settle(q, peerId, actor); if (filter) dns().writeHome(q.home, filter.settings); })();
  return { home: q.home };
}
const replacedOf = (peerId) => stored().replaced.find((x) => x.home.includes(Number(peerId)) && x.until > Date.now()) || null;
/** „Zurückholen“: what a side had holds for all of them. What held until now is kept instead, for a week. */
function restore(peerId, sideId, at, actor = {}) {
  const r = replacedOf(peerId);
  const side = r && r.at === at && r.sides.find((x) => x.ids.includes(Number(sideId)));
  if (!side) throw new ChoiceError('not_found', 'nothing is kept any more');
  const now = Date.now();
  const held = db().prepare(`SELECT * FROM netwatch_devices WHERE peer_id = ? AND mac IN (${marks(side.devices.length ? side.devices : [0])})`);
  db().transaction(() => {
    const devices = side.devices.length ? held.all(r.home[0], ...side.devices.map((d) => d.mac)).map(keepDevice) : [];
    const s = stored();
    s.replaced = s.replaced.map((x) => (x.at !== r.at ? x : { home: r.home, at: now, until: now + KEEP_MS, by: { ids: side.ids, name: side.name },
      sides: [{ ...r.by, settings: side.settings ? dns().get(r.home[0]) : null, devices }, ...r.sides.filter((y) => y !== side)] }));
    store(s);
    for (const d of side.devices) decide(r.home, d);
    if (side.settings) dns().writeHome(r.home, side.settings);
  })();
  log('home_choice_restored', `What "${side.name}" had holds for all gateways of the home network again`, r.home, actor);
  return { home: r.home };
}

// ─── For the page ───────────────────────────────────────────────────────

function people(ids) { const l = [...new Set(ids)]; return new Map(l.length ? db().prepare(`SELECT id, username, display_name FROM users WHERE id IN (${marks(l)})`).all(...l).map((u) => [u.id, u.display_name || u.username]) : []); }
const person = (names, id) => names.get(id) || `#${id}`;
/** By the MAC: a name somebody gave it, on whichever gateway. */
function deviceNames(macs) {
  const out = new Map();
  if (macs.length) for (const d of db().prepare(`SELECT mac, name, hostname, vendor FROM netwatch_devices WHERE mac IN (${marks(macs)}) ORDER BY name IS NULL, id`).all(...macs)) if (!out.has(d.mac)) out.set(d.mac, d.name || d.hostname || d.vendor || d.mac);
  return out;
}
const less = (a, b) => a.filter((x) => !b.includes(x));
const timeKey = (x) => JSON.stringify([x.days, x.from, x.to, x.block, x.categories]);
/** What no longer holds when `to` takes the place of `from` (rules of one profile) → [{ key, … }] */
function rulesGone(from, to) {
  return [...less(from.lists, to.lists).map((list) => ({ key: 'list', list })), ...(from.safeSearch && !to.safeSearch ? [{ key: 'safe' }] : []), ...less(from.deny, to.deny).map((domain) => ({ key: 'deny', domain })),
    ...from.schedules.filter((x) => !to.schedules.some((y) => timeKey(y) === timeKey(x))).map((time) => ({ key: 'time', time })), ...less(from.allow, to.allow).map((domain) => ({ key: 'allow', domain })),
    ...less(to.allow, from.allow).map((domain) => ({ key: 'opens', domain }))];
}
/** What changes at one side when the other takes its place: what it loses or what opens, in whole statements on the page. */
function losses(from, to, names, dev) {
  const out = [];
  const [a, b] = [from.filter && from.filter.settings, to.filter && to.filter.settings];
  if (a && b) {
    if (a.enabled !== b.enabled) out.push({ key: b.enabled ? 'on' : 'off' });
    if (JSON.stringify(a.upstream) !== JSON.stringify(b.upstream)) out.push({ key: 'provider', provider: b.upstream.provider, url: b.upstream.url, fallback: b.upstream.fallbackRouter });
    if (a.logQueries !== b.logQueries) out.push({ key: b.logQueries ? 'log_on' : 'log_off' });
    if (a.vpnNames !== b.vpnNames) out.push({ key: b.vpnNames ? 'names_on' : 'names_off' });
    out.push(...rulesGone(a.profiles[0], b.profiles[0]), ...less(a.allowAll, b.allowAll).map((domain) => ({ key: 'allow', domain })), ...less(b.allowAll, a.allowAll).map((domain) => ({ key: 'opens', domain })));
    for (const p of a.profiles.slice(1)) {
      const q = byName(b, p.name);
      if (!q) { out.push({ key: 'profile', profile: p.name }); continue; }
      out.push(...rulesGone(p, q).map((x) => ({ ...x, profile: p.name })), ...less(p.users, q.users).map((u) => ({ key: 'member', member: person(names, u), profile: p.name })),
        ...less(macsOf(p.devices), macsOf(q.devices)).map((m) => ({ key: 'member', member: dev.get(m) || m, profile: p.name })));
    }
    for (const name of linkedGone(from.ids, a, b)) out.push({ key: 'vpn', profile: name });
  }
  from.devices.forEach((r, i) => {
    const w = to.devices[i];
    if (!r || !w || ((r.guest === 1) === (w.guest === 1) && r.owner_user_id === w.owner_user_id)) return;
    const device = dev.get(r.mac) || r.mac;
    if (w.guest === 1) out.push({ key: 'dev_guest', device });
    else if (r.guest === 1) out.push(w.owner_user_id == null ? { key: 'dev_no_guest', device } : { key: 'dev_guest_to', device, to: person(names, w.owner_user_id) });
    else out.push({ key: w.owner_user_id == null ? 'dev_nobody' : 'dev_owner', device, from: r.owner_user_id == null ? null : person(names, r.owner_user_id), to: w.owner_user_id == null ? null : person(names, w.owner_user_id) });
  });
  return out;
}
/** Profiles the DNS filter of the VPN devices follows today and cannot any more. */
function linkedGone(ids, a, b) {
  try { return a.profiles.filter((p) => !b.profiles.some((q) => q.id === p.id) && require('./vpnDns').homes().some((h) => h.gateways.some((g) => ids.includes(g.peerId)) && h.profiles.some((q) => q.id === p.id && q.linkedTo))).map((p) => p.name); } catch { return []; }
}
/** One side as the page shows it: only what is different. */
function shown(q, side, names, dev) {
  const all = q.sides.map((x) => x.filter && x.filter.settings).filter(Boolean);
  const differ = (f) => new Set(all.map((s) => JSON.stringify(f(s)))).size > 1;
  const s = side.filter && side.filter.settings;
  const out = { id: side.ids[0], name: nameOf(side.ids), at: side.filter ? new Date(side.filter.at).toISOString() : null, set: !!s };
  if (q.filter && s) {
    for (const k of GENERAL) if (differ((x) => x[k])) out[k] = s[k];
    if (differ((x) => PIECES.map((k) => x.profiles[0][k]))) out.standard = Object.fromEntries(PIECES.map((k) => [k, s.profiles[0][k]]));
    const alike = (p) => all.every((x) => { const y = byName(x, p.name); return !!y && sameProfile(p, y); });
    out.profiles = s.profiles.slice(1).filter((p) => !alike(p)).map((p) => ({ name: p.name, ...Object.fromEntries(PIECES.map((k) => [k, p[k]])), members: [...p.users.map((u) => person(names, u)), ...macsOf(p.devices).map((m) => dev.get(m) || m)] }));
  }
  if (q.devices.length) out.devices = side.devices.filter(Boolean).map((r) => ({ device: dev.get(r.mac) || r.mac, guest: r.guest === 1, owner: r.owner_user_id == null ? null : person(names, r.owner_user_id) }));
  return out;
}
function lookup(q) {
  const all = q.sides.map((x) => x.filter && x.filter.settings).filter(Boolean);
  const macs = [...q.devices, ...all.flatMap((s) => s.profiles.flatMap((p) => macsOf(p.devices)))];
  return [people([...all.flatMap((s) => s.profiles.flatMap((p) => p.users)), ...q.sides.flatMap((x) => x.devices).filter((r) => r && r.owner_user_id != null).map((r) => r.owner_user_id)]), deviceNames([...new Set(macs)])];
}
/** GET …/dns: the open question with both sides, and what each of them would lose. null: none */
function view(peerId) {
  const q = open(peerId);
  if (!q) return null;
  const [names, dev] = lookup(q);
  const all = q.sides.map((x) => x.filter && x.filter.settings).filter(Boolean);
  return {
    digest: q.digest, kind: titleOf(q), same: q.filter ? ['upstream', 'logQueries', 'vpnNames'].filter((k) => new Set(all.map((s) => JSON.stringify(s[k]))).size === 1) : [],
    sides: q.sides.map((x) => ({ ...shown(q, x, names, dev), can: !q.filter || !!x.filter, changes: q.sides.filter((y) => y !== x).map((y) => ({ id: y.ids[0], name: nameOf(y.ids), list: losses(y, x, names, dev) })) })),
  };
}
/** What the others lose when this is saved on this gateway now: its filter as it is afterwards. */
function viewAfter(peerId, settings) {
  const q = open(peerId);
  const me = q.sides.find((x) => x.ids.includes(Number(peerId)));
  const after = { ...me, filter: { at: Date.now(), settings } };
  const [names, dev] = lookup({ ...q, sides: q.sides.map((x) => (x === me ? after : x)) });
  return { digest: q.digest, kind: titleOf(q), name: nameOf(me.ids), changes: q.sides.filter((x) => x !== me).map((x) => ({ id: x.ids[0], name: nameOf(x.ids), list: losses(x, after, names, dev) })) };
}
function replacedView(peerId) {
  const r = replacedOf(peerId);
  if (!r || !r.sides.length) return null;
  const now = { ids: r.home, filter: { settings: dns().get(r.home[0]) }, devices: [] };
  return { at: r.at, until: new Date(r.until).toISOString(), by: r.by.name, sides: r.sides.map((x) => {
    const macs = x.devices.map((d) => d.mac);
    const rows = macs.length ? db().prepare(`SELECT * FROM netwatch_devices WHERE peer_id = ? AND mac IN (${marks(macs)})`).all(r.home[0], ...macs) : [];
    const back = { ids: x.ids, filter: x.settings && { settings: x.settings }, devices: x.devices.map((d) => ({ mac: d.mac, owner_user_id: d.owner, guest: d.guest ? 1 : 0 })) };
    const held = { ...now, devices: macs.map((m) => rows.find((y) => y.mac === m) || null) };
    const [names, dev] = lookup({ devices: macs, sides: [held, back] });
    return { id: x.ids[0], name: x.name, list: losses(held, back, names, dev) };
  }) };
}

module.exports = { ChoiceError, open, together, resting, refresh, settle, choose, restore, view, viewAfter, replacedView, KEEP_MS };
