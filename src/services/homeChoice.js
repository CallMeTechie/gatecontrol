'use strict';

// Two gateways come together in one home (services/homeNetwork.js), and both were set up before, differently: which DNS filter and
// which assignment of the devices holds at home? Until somebody says it, each gateway keeps its own: nothing is made alike between
// them. Without this the filter saved last would win, with the profiles, times and exceptions of the other one gone unasked.
//
//   agreed     pairs of gateways that were made alike, and when they were last (ids, at). Among them the last change goes to all, as
//              ever, also after the home fell apart for a while. Were both changed meanwhile, each for itself, or was one made alike
//              with somebody else in another home, it is asked again. A home where nothing differs, or only one of them was ever set
//              up, agrees by itself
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
  return { agreed: (Array.isArray(o.agreed) ? o.agreed : []).filter((x) => x && isIds(x.ids) && x.ids.length === 2 && Number.isFinite(x.at)), told: (Array.isArray(o.told) ? o.told : []).filter((x) => typeof x === 'string'),
    replaced: (Array.isArray(o.replaced) ? o.replaced : []).filter((x) => x && isIds(x.home) && x.by && Array.isArray(x.sides) && Number.isFinite(x.until)) };
}
function store(s) {
  const text = JSON.stringify({ agreed: s.agreed, told: s.told.slice(-20), replaced: s.replaced.slice(-MAX_KEPT) });
  if (text !== require('./settings').get(KEY, '')) require('./settings').set(KEY, text);
}
function homeOf(peerId) { try { return require('./homeNetwork').homeOf(Number(peerId)); } catch { return [Number(peerId)]; } }
const nameOf = (ids) => ids.map((id) => dns().gatewayName(id) || `#${id}`).join(', ');

// ─── What differs ───────────────────────────────────────────────────────

const pairOf = (agreed, a, b) => agreed.find((x) => x.ids.includes(a) && x.ids.includes(b)) || null;
/** The gateways of a home in groups that were made alike before. Apart for a while: whoever was changed for itself since is a side of its own. */
function groups(home, agreed) {
  const out = [];
  const fits = (a, b) => { const p = pairOf(agreed, a, b); return !!p && !bothChanged(a, b, p.at); };
  for (const id of home.slice().sort((a, b) => a - b)) { const to = out.find((g) => g.every((y) => fits(y, id))); if (to) to.push(id); else out.push([id]); }
  return out;
}
/** Were both changed since then, and differently? */
function bothChanged(a, b, at) {
  const [x, y] = [a, b].map((id) => db().prepare('SELECT 1 FROM gateway_dns WHERE peer_id = ? AND updated_at > ?').get(id, at));
  if (x && y && !sameFilter(dns().get(a), dns().get(b))) return true;
  return devicesOf([[a], [b]], at).length > 0;
}
/** The filter saved last in a group; null when none of them ever saved one. */
function filterOf(ids) {
  const r = db().prepare(`SELECT peer_id, updated_at FROM gateway_dns WHERE updated_at IS NOT NULL AND peer_id IN (${marks(ids)}) ORDER BY updated_at DESC, peer_id LIMIT 1`).get(...ids);
  return r ? { at: r.updated_at, settings: dns().get(r.peer_id) } : null;
}
/** Filters mean the same: profiles go by their name, for the number of a profile is made up by each gateway. */
const PIECES = ['lists', 'safeSearch', 'allow', 'deny', 'schedules'];
const sameRules = (a, b) => PIECES.every((k) => JSON.stringify(a[k]) === JSON.stringify(b[k]));
/** Who is in this profile for real: somebody in two of them belongs to the first → { users, macs } */
function membersOf(s, p) {
  const before = s.profiles.slice(1, s.profiles.indexOf(p));
  const macs = new Set(before.flatMap((x) => macsOf(x.devices)));
  return { users: p.users.filter((u) => !before.some((x) => x.users.includes(u))), macs: macsOf(p.devices).filter((m) => !macs.has(m)) };
}
const sameProfile = (s, a, t, b) => sameRules(a, b) && JSON.stringify(membersOf(s, a)) === JSON.stringify(membersOf(t, b));
const byName = (s, name) => s.profiles.slice(1).find((p) => p.name.toLowerCase() === name.toLowerCase()) || null;
const GENERAL = ['enabled', 'upstream', 'logQueries', 'vpnNames', 'allowAll'];
function sameFilter(a, b) {
  return GENERAL.every((k) => JSON.stringify(a[k]) === JSON.stringify(b[k])) && sameRules(a.profiles[0], b.profiles[0])
    && a.profiles.length === b.profiles.length && a.profiles.slice(1).every((p) => { const q = byName(b, p.name); return !!q && sameProfile(a, p, b, q); });
}
function macsOf(ids) {
  if (!ids.length) return [];
  return db().prepare(`SELECT DISTINCT mac FROM netwatch_devices WHERE id IN (${marks(ids)}) ORDER BY mac`).all(...ids).map((r) => r.mac);
}
/** Devices several groups decided about, with another person or with „Gast“ on one side only → [{ mac, rows: [row per group | null] }] */
function devicesOf(list, since = 0) {
  const rows = db().prepare(`SELECT * FROM netwatch_devices WHERE decided_at IS NOT NULL AND decided_at > ? AND peer_id IN (${marks(list.flat())}) ORDER BY decided_at DESC, id`).all(since, ...list.flat());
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
  // who decided last about each of them: that holds when the chosen side never did
  const last = devices.map((d) => d.rows.filter(Boolean).sort((a, b) => b.decided_at - a.decided_at)[0].id);
  const digest = crypto.createHash('sha256').update(JSON.stringify([last, sides.map((s) => [s.ids, s.filter && s.filter.settings, s.devices.map((r) => r && [r.mac, r.owner_user_id, r.guest])])])).digest('hex').slice(0, 24);
  return { home: home.slice().sort((a, b) => a - b), sides, filter, devices: devices.map((d) => d.mac), digest };
}
/** The open question of the home of this gateway, or null. Throws when it cannot be told: whoever writes must not go on then. */
function need(peerId) { const home = require('./homeNetwork').homeOf(Number(peerId)); return home.length < 2 ? null : look(home, stored().agreed); }
/** The same for whoever only looks. */
function open(peerId) {
  try { return need(peerId); } catch (e) { logger.warn({ err: e.message, peerId }, 'home choice not known'); return null; }
}
/** Gateways whose filter is made alike: the whole home, or while it is open which one holds only those of one side. */
function together(home) {
  const s = stored();
  const q = look(home, s.agreed);
  return q && q.filter ? groups(home, s.agreed) : [home];
}
/** Devices nobody decides about until the question is answered → Set of MAC */
const resting = (home) => { const q = look(home, stored().agreed); return new Set(q ? q.devices : []); };

/** What is kept, with other numbers of its devices (homeDns.js keepDevices()). fn(settings, home) → settings | null: as it is */
function renumber(fn) {
  const s = stored();
  for (const x of s.replaced) for (const y of x.sides) { const z = y.settings && fn(y.settings, x.home); if (z) y.settings = z; }
  store(s);
}

// ─── Agreed by themselves, and the notice ───────────────────────────────

const alikeAll = (agreed, ids) => ids.every((a, i) => ids.slice(i + 1).every((b) => pairOf(agreed, a, b)));
function agree(s, home) {
  const here = (id) => home.includes(id);
  // one that is away right now stays alike with these, from back then: only when it was with every one of them. Else one of these has
  // been made alike with a stranger to it, and what it has now is not from that home. From back then: the time of whoever was with it
  // first, for they all have now what that one brought along
  const kept = s.agreed.flatMap((x) => {
    const [a, b] = x.ids;
    if (here(a) === here(b)) return here(a) ? [] : [x];
    const with_ = home.map((id) => pairOf(s.agreed, id, here(a) ? b : a));
    return with_.every(Boolean) ? [{ ids: x.ids, at: Math.min(...with_.map((p) => p.at)) }] : [];
  });
  const now = Date.now();
  const ids = home.slice().sort((a, b) => a - b);
  s.agreed = [...kept, ...ids.flatMap((a, i) => ids.slice(i + 1).map((b) => ({ ids: [a, b], at: now })))];
}
/** The filter was just written to all of them (homeDns.js changed()). */
function alike(home) { if (home.length < 2) return; const s = stored(); if (!look(home, s.agreed)) { agree(s, home); store(s); } }
/** Every few minutes and when a pool changed (gatewayOps.js), after the gateways were made alike. */
function refresh() {
  const s = stored();
  const there = new Set(db().prepare("SELECT id FROM peers WHERE peer_type = 'gateway'").all().map((r) => r.id));
  s.agreed = s.agreed.filter((x) => x.ids.every((id) => there.has(id)));
  // one that is deleted, as when it is exchanged for another: what it had can still be brought back
  s.replaced = s.replaced.map((x) => ({ ...x, home: x.home.filter((id) => there.has(id)) })).filter((x) => x.until > Date.now() && x.home.length);
  const told = [];
  for (const home of require('./homeNetwork').gatewayHomes()) {
    if (home.length < 2) continue;
    const q = look(home, s.agreed);
    if (!q) { agree(s, home); continue; }
    const key = q.home.join(',');
    told.push(key);
    if (!s.told.includes(key)) tell(q);
  }
  // one that is not seen together for a moment is not said again
  s.told = [...new Set([...s.told.filter((k) => k.split(',').every((id) => there.has(Number(id))) && !alikeAll(s.agreed, k.split(',').map(Number))), ...told])];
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
/** What holds for the i-th device when this side is chosen. It never decided about it: the last one who did counts, and the list says so. */
const held = (q, side, i) => side.devices[i] || q.sides.map((x) => x.devices[i]).filter(Boolean).sort((a, b) => b.decided_at - a.decided_at)[0];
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
  q.devices.forEach((mac, i) => decide(q.home, keepDevice(held(q, win, i))));
  log('home_choice_made', `"${nameOf(win.ids)}" holds for all gateways of the home network`, q.home, actor);
}
function log(type, message, home, { ip, user } = {}) {
  try { require('./activity').log(type, message, { source: 'admin', ipAddress: ip, severity: 'info', details: { peer_id: home[0], home_peer_ids: home, ...(user ? { user } : {}) } }); } catch (e) { logger.debug({ err: e.message }, 'home choice not logged'); }
}
/** A change on trial goes back to what was before it: that would undo the choice at one of them, and then at all. */
function noTrial() {
  const t = require('./netTrial').running(); // there is only one at a time
  if (t && t.place === 'gateway_dns') throw new ChoiceError('choice_trial', 'a change of the DNS filter is on trial: end that first');
}
/** „Stand von … übernehmen“. digest: what the person saw; somebody changed one of them meanwhile → choice_changed. */
function choose(peerId, digest, actor = {}) {
  const q = need(peerId);
  noTrial();
  if (!q || q.digest !== digest) throw new ChoiceError('choice_changed', 'the gateways are set up differently now: look again');
  const win = q.sides.find((x) => x.ids.includes(Number(peerId)));
  if (q.filter && !win.filter) throw new ChoiceError('choice_changed', 'nothing was ever set up on this gateway');
  const filter = win.filter || q.sides.map((x) => x.filter).find(Boolean);
  db().transaction(() => { settle(q, peerId, actor); if (filter) dns().writeHome(q.home, filter.settings); })();
  return { home: q.home };
}
function replacedOf(peerId) {
  const x = stored().replaced.find((y) => y.home.includes(Number(peerId)) && y.until > Date.now());
  // without the ones that are deleted since
  return x ? { ...x, home: x.home.filter((id) => dns().gatewayName(id)) } : null;
}
/** „Zurückholen“: what a side had holds for all of them. What held until now is kept instead, for a week. */
function restore(peerId, sideId, at, actor = {}) {
  const r = replacedOf(peerId);
  const side = r && r.at === at && r.sides.find((x) => x.ids.includes(Number(sideId)));
  if (!side) throw new ChoiceError('not_found', 'nothing is kept any more');
  // not while they are apart, or one of them has something of its own: that would be gone, and kept nowhere
  const home = homeOf(peerId).slice().sort((a, b) => a - b);
  if (JSON.stringify(home) !== JSON.stringify(r.home) || need(peerId) || home.some((id) => !sameFilter(dns().get(id), dns().get(home[0])))) throw new ChoiceError('choice_changed', 'the home is not the same any more');
  noTrial();
  const now = Date.now();
  const rowsNow = db().prepare(`SELECT * FROM netwatch_devices WHERE peer_id = ? AND mac IN (${marks(side.devices.length ? side.devices : [0])})`);
  db().transaction(() => {
    const devices = side.devices.length ? rowsNow.all(r.home[0], ...side.devices.map((d) => d.mac)).map(keepDevice) : [];
    const s = stored();
    s.replaced = s.replaced.map((x) => (x.at !== r.at ? x : { home: r.home, at: now, until: now + KEEP_MS, by: { ids: side.ids, name: side.name },
      sides: [{ ...r.by, settings: side.settings ? dns().get(r.home[0]) : null, devices }, ...r.sides.filter((y) => y !== side)] }));
    store(s);
    for (const d of side.devices) decide(r.home, d);
    if (side.settings) dns().writeHome(r.home, side.settings);
    alike(r.home);
  })();
  log('home_choice_restored', `What "${side.name}" had holds for all gateways of the home network again`, r.home, actor);
  return { home: r.home };
}

// ─── A backup in place of what a home has today (backupHome.js) ─────────

/** Rows of the home for these devices, whoever decided last first → [row | null] */
const rowsOf = (home, macs) => macs.map((m) => db().prepare(`SELECT * FROM netwatch_devices WHERE mac = ? AND peer_id IN (${marks(home)}) ORDER BY decided_at IS NULL, decided_at DESC, id LIMIT 1`).get(m, ...home) || null);
/**
 * What changes in a home when other settings take the place of its own, as in losses(). to: { settings | null, devices: [{ mac, owner_user_id,
 * guest, name? }] }; more: names of people by number, for those who are nobody today
 */
function compare(home, to, more = new Map(), wide = home) {
  const macs = to.devices.map((d) => d.mac);
  const all = rowsOf(wide, macs); // wide: the whole home, when this is about some of its gateways
  const then = { ids: home, filter: to.settings && { settings: to.settings }, devices: to.devices };
  const out = new Map();
  for (const ids of sidesOf(home)) {
    const now = filterOf(ids);
    const here = { ids, filter: to.settings && { settings: now ? now.settings : dns().get(ids[0]) }, devices: rowsOf(ids, macs).map((x, i) => x || all[i] || { mac: macs[i], owner_user_id: null, guest: 0 }) };
    const q = { devices: macs, sides: [here, then] };
    const [names, dev] = lookup(q);
    for (const [id, n] of more) names.set(id, n);
    for (const d of to.devices) if (!dev.has(d.mac) && d.name) dev.set(d.mac, d.name);
    for (const x of losses(q, here, then, names, dev)) out.set(JSON.stringify(x), x);
  }
  return [...out.values()];
}
/** The sides a home has right now: one, or while it is open which holds, each of them → [[gateway]] */
function sidesOf(home) { const q = home.length > 1 ? look(home, stored().agreed) : null; return q ? q.sides.map((x) => x.ids) : [home.slice()]; }
/** They were never made alike, as far as anybody knows: if they differ, it is asked which holds. */
function undecided(home) { const s = stored(); s.agreed = s.agreed.filter((x) => !x.ids.every((id) => home.includes(id))); store(s); }
/** Gateways that came together by a restore and not by themselves: none follows the other unasked. before: the homes until then */
function parted(before) {
  const among = (homes, ids) => homes.some((h) => ids.every((id) => h.includes(id)));
  const now = require('./homeNetwork').gatewayHomes();
  const s = stored();
  const next = s.agreed.filter((x) => among(before, x.ids) || !among(now, x.ids));
  if (next.length !== s.agreed.length) { s.agreed = next; store(s); }
}
/** Other settings take their place in a moment: what the home has now is kept for a week. filter: that as well; by, was: how the page names the two. */
function keepNow(home, macs, { filter, by, was }) {
  const ids = home.slice().sort((a, b) => a - b);
  const s = stored();
  const now = Date.now();
  s.replaced = [...s.replaced.filter((x) => !x.home.some((id) => ids.includes(id))), { home: ids, at: now, until: now + KEEP_MS, by: { ids: [0], name: by },
    sides: sidesOf(ids).map((side, i, l) => { const f = filter ? filterOf(side) : null; return { ids: side, name: l.length > 1 ? `${was} (${nameOf(side)})` : was, settings: f && f.settings, devices: rowsOf(side, macs).map(keepDevice).filter(Boolean) }; }) }];
  agree(s, ids);
  store(s);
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
/** What is open with these rules and was not with those before → [{ key, … }] */
function opened(from, to) {
  const T = require('./mcp/catalog/changes/times');
  const time = (x) => ({ days: x.days, from: x.from, to: x.to });
  return [...less(from.lists, to.lists).map((list) => ({ key: 'list', list })), ...(from.safeSearch && !to.safeSearch ? [{ key: 'safe' }] : []), ...less(from.deny, to.deny).map((domain) => ({ key: 'deny', domain })),
    ...T.freed(from.schedules, to.schedules).map((x) => ({ key: x.what === 'all' ? 'free' : 'free_some', time: time(x), category: x.what })), ...T.freedSites(from.schedules, to.schedules).map((x) => ({ key: 'free_site', time: time(x), domain: x.site })),
    ...less(to.allow, from.allow).map((domain) => ({ key: 'opens', domain }))];
}
/** … and the exceptions that go: what was open there and is not any more. */
const rulesGone = (from, to) => [...opened(from, to), ...less(from.allow, to.allow).map((domain) => ({ key: 'allow', domain }))];
/** What changes at one side when the other takes its place: what it loses or what opens, in whole statements on the page. */
function losses(q, from, to, names, dev) {
  const out = [];
  const [a, b] = [from.filter && from.filter.settings, to.filter && to.filter.settings];
  if (a && b) {
    if (a.enabled !== b.enabled) out.push({ key: b.enabled ? 'on' : 'off' });
    if (JSON.stringify(a.upstream) !== JSON.stringify(b.upstream)) out.push({ key: 'provider', provider: b.upstream.provider, url: b.upstream.url, fallback: b.upstream.fallbackRouter });
    if (a.logQueries !== b.logQueries) out.push({ key: b.logQueries ? 'log_on' : 'log_off' });
    if (a.vpnNames !== b.vpnNames) out.push({ key: b.vpnNames ? 'names_on' : 'names_off' });
    out.push(...rulesGone(a.profiles[0], b.profiles[0]), ...less(a.allowAll, b.allowAll).map((domain) => ({ key: 'allow', domain })), ...less(b.allowAll, a.allowAll).map((domain) => ({ key: 'opens', domain })));
    for (const p of a.profiles.slice(1)) {
      const p2 = byName(b, p.name);
      out.push(...(p2 ? rulesGone(p, p2).map((x) => ({ ...x, profile: p.name })) : [{ key: 'profile', profile: p.name }]));
    }
    out.push(...moves(q, from, to, a, b, names, dev));
    for (const name of linkedGone(a, b)) out.push({ key: 'vpn', profile: name });
  }
  from.devices.forEach((r, i) => {
    const w = held(q, to, i);
    if (!r || !w || ((r.guest === 1) === (w.guest === 1) && r.owner_user_id === w.owner_user_id)) return;
    const device = dev.get(r.mac) || r.mac;
    if (w.guest === 1) out.push({ key: 'dev_guest', device });
    else if (r.guest === 1) out.push(w.owner_user_id == null ? { key: 'dev_no_guest', device } : { key: 'dev_guest_to', device, to: person(names, w.owner_user_id) });
    else out.push({ key: w.owner_user_id == null ? 'dev_nobody' : 'dev_owner', device, from: r.owner_user_id == null ? null : person(names, r.owner_user_id), to: w.owner_user_id == null ? null : person(names, w.owner_user_id) });
  });
  return out;
}
/**
 * Who gets the rules of another profile: everybody named in one, every device named in one, and the devices that get another person.
 * With what is open for them then that was not.
 */
function moves(q, from, to, a, b, names, dev) {
  const out = [];
  // said for everybody already
  const general = new Set(opened(a.profiles[0], b.profiles[0]).map((x) => JSON.stringify(x)));
  const in_ = (s, hit) => s.profiles.slice(1).find(hit) || s.profiles[0];
  const say = (who, p, p2) => {
    if (p === a.profiles[0] && p2 === b.profiles[0]) return;
    if (p !== a.profiles[0] && p2 !== b.profiles[0] && p.name.toLowerCase() === p2.name.toLowerCase()) return;
    out.push({ key: 'moves', who, from: p.name, to: p2.name }, ...opened(p, p2).filter((x) => !general.has(JSON.stringify(x))).map((x) => ({ ...x, who })));
  };
  const named = (s, k) => s.profiles.slice(1).flatMap((p) => p[k]);
  const ofUser = (s, u) => in_(s, (p) => p.users.includes(u));
  for (const u of new Set([...named(a, 'users'), ...named(b, 'users')])) say(person(names, u), ofUser(a, u), ofUser(b, u));
  const ofMac = (s, m, owner) => s.profiles.slice(1).find((p) => macsOf(p.devices).includes(m)) || (owner == null ? s.profiles[0] : ofUser(s, owner));
  const direct = new Set([...macsOf(named(a, 'devices')), ...macsOf(named(b, 'devices'))]);
  for (const m of new Set([...direct, ...q.devices])) {
    const i = q.devices.indexOf(m);
    const rows = db().prepare(`SELECT owner_user_id FROM netwatch_devices WHERE mac = ? AND peer_id IN (${marks(from.ids)}) ORDER BY decided_at IS NULL, decided_at DESC`).all(m, ...from.ids);
    const was = i >= 0 && from.devices[i] ? from.devices[i].owner_user_id : (rows[0] || {}).owner_user_id;
    const is = i >= 0 ? (held(q, to, i) || {}).owner_user_id : was;
    say(dev.get(m) || m, ofMac(a, m, was), ofMac(b, m, is));
  }
  return out;
}
/** Profiles the DNS filter of the VPN devices follows today and cannot any more. */
function linkedGone(a, b) {
  try {
    const linked = new Set(require('./vpnDns').get().profiles.filter((p) => p.home).map((p) => p.home.profile));
    return a.profiles.slice(1).filter((p) => linked.has(p.id) && !b.profiles.some((x) => x.id === p.id)).map((p) => p.name);
  } catch (e) { logger.debug({ err: e.message }, 'home choice: shared profiles not known'); return []; }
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
    const everywhere = (p) => all.every((x) => { const y = byName(x, p.name); return !!y && sameProfile(s, p, x, y); });
    out.profiles = s.profiles.slice(1).filter((p) => !everywhere(p)).map((p) => ({ name: p.name, ...Object.fromEntries(PIECES.map((k) => [k, p[k]])), members: [...membersOf(s, p).users.map((u) => person(names, u)), ...membersOf(s, p).macs.map((m) => dev.get(m) || m)] }));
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
    sides: q.sides.map((x) => ({ ...shown(q, x, names, dev), can: !q.filter || !!x.filter, changes: q.sides.filter((y) => y !== x).map((y) => ({ id: y.ids[0], name: nameOf(y.ids), list: losses(q, y, x, names, dev) })) })),
  };
}
/** What the others lose when this is saved on this gateway now: its filter as it is afterwards. */
function viewAfter(peerId, settings) {
  const q = open(peerId);
  const me = q.sides.find((x) => x.ids.includes(Number(peerId)));
  const after = { ...me, filter: { at: Date.now(), settings } };
  const [names, dev] = lookup({ ...q, sides: q.sides.map((x) => (x === me ? after : x)) });
  return { digest: q.digest, kind: titleOf(q), name: nameOf(me.ids), changes: q.sides.filter((x) => x !== me).map((x) => ({ id: x.ids[0], name: nameOf(x.ids), list: losses({ ...q, sides: q.sides.map((y) => (y === me ? after : y)) }, x, after, names, dev) })) };
}
function replacedView(peerId) {
  const r = replacedOf(peerId);
  if (!r || !r.sides.length) return null;
  const now = { ids: r.home, filter: { settings: dns().get(r.home[0]) }, devices: [] };
  // not while they are apart or differ again (restore() refuses)
  const can = (() => { try { return JSON.stringify(homeOf(peerId).slice().sort((a, b) => a - b)) === JSON.stringify(r.home) && !need(peerId); } catch { return false; } })();
  if (!can) return null;
  return { at: r.at, until: new Date(r.until).toISOString(), by: r.by.name, sides: r.sides.map((x) => {
    const macs = x.devices.map((d) => d.mac);
    const rows = macs.length ? db().prepare(`SELECT * FROM netwatch_devices WHERE peer_id = ? AND mac IN (${marks(macs)})`).all(r.home[0], ...macs) : [];
    const back = { ids: x.ids, filter: x.settings && { settings: x.settings }, devices: x.devices.map((d) => ({ mac: d.mac, owner_user_id: d.owner, guest: d.guest ? 1 : 0 })) };
    const here = { ...now, devices: macs.map((m) => rows.find((y) => y.mac === m) || null) };
    const both = { devices: macs, sides: [here, back] };
    const [names, dev] = lookup(both);
    return { id: x.ids[0], name: x.name, list: losses(both, here, back, names, dev) };
  }) };
}

module.exports = { ChoiceError, open, need, noTrial, alike, renumber, together, resting, refresh, settle, compare, keepNow, sidesOf, parted, undecided, choose, restore, view, viewAfter, replacedView, KEEP_MS };
