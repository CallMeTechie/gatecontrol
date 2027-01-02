'use strict';

// "Diese Seite eine Stunde erlauben" at home without the VPN (docs/feature-vpn-dns-filter.md "At home without the VPN"):
// the same as vpnDnsPages.js for a device of a home network, whose DNS filter is the one of the gateway.
//
//   the device   nobody is believed about it: for somebody's own it takes the proof of the gateway (homeProof.js) AND that
//                the network watch says it is theirs (owner_user_id, an administrator's word). Without both nothing opens,
//                whoever asks.
//   requests     "Um Zuordnung bitten": a person asks that the device they are on is taken as theirs. An administrator
//                decides; preview() says what would change, and answer() only takes what was shown (`digest`).
//   grants       one row per MAC and domain for a home network; homeDns.configPayload sends them to every gateway of it
//                (features.dns.grants). Ends early when the device belongs to somebody else.
//
// Who may open for whom is the plugin's decision, as in the VPN. Fixed here, whatever it decides, are the rules of
// vpnDnsPages.js: no public ending, dangerous only for an administrator on their own device, "always blocked" only for an
// administrator, the number of pages and the longest time.

const crypto = require('node:crypto');
const { getDb } = require('../db/connection');
const logger = require('../utils/logger');

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const CAPABILITY = 'dns-grants';
const ASKS = Object.freeze({ perDay: 3, open: 50, days: 14 });
const STRONGER = ['paused', 'schedule', 'schedule_category'];

const db = () => getDb();
const pages = () => require('./vpnDnsPages');
const vpn = () => require('./vpnDns');
const dns = () => require('./homeDns');
const proof = () => require('./homeProof');
const iso = (ms) => new Date(ms).toISOString();
const marks = (l) => l.map(() => '?').join(',');
const fail = (code, message) => new (vpn().VpnDnsError)(code, message);
const on = () => pages().on(vpn().get());
const homeOf = (peerId) => require('./homeNetwork').homeOf(peerId).map(Number);

// ─── The device ───────────────────────────────────────────────────────

const LABEL = (r) => r.name || r.hostname || r.vendor || null;
/** Every row of this MAC in a home network, the gateway's own first. */
function rowsOf(peerId, mac) {
  const home = homeOf(peerId);
  return db().prepare(`SELECT * FROM netwatch_devices WHERE mac = ? AND peer_id IN (${marks(home)}) ORDER BY peer_id <> ?, id`).all(mac, ...home, Number(peerId));
}
/** Whose it is: one person, when every gateway of the home says the same. They can differ while homeChoice.js asks. */
function ownerOf(rows) {
  const all = new Set(rows.map((r) => r.owner_user_id));
  return rows.length && all.size === 1 ? rows[0].owner_user_id : null;
}
const person = (id) => (id == null ? null : db().prepare('SELECT id, role, username, display_name FROM users WHERE id = ? AND enabled = 1').get(id) || null);
const nameOf = (u) => u.display_name || u.username;
/**
 * May this person do something for the device of another one at all? An administrator, or a parent for a child of the same
 * family (gc.groups, kind 'family') — the plugin may ask for more, never for less.
 */
function mayFor(actor, owner) {
  if (actor.role === 'admin') return true;
  if (owner.role === 'admin') return false;
  return !!db().prepare(`SELECT 1 FROM group_members p JOIN group_members c ON c.group_id = p.group_id JOIN groups g ON g.id = p.group_id
    WHERE p.user_id = ? AND p.role = 'parent' AND c.user_id = ? AND c.role = 'child' AND g.kind = 'family' AND g.archived_at IS NULL LIMIT 1`).get(actor.id, owner.id);
}

/** A device of a home network by the number of one of its rows → { id, peerId, mac, name, user, rows } or null. */
function deviceById(id) {
  const r = Number.isSafeInteger(id) ? db().prepare('SELECT * FROM netwatch_devices WHERE id = ?').get(id) : null;
  return r ? deviceOf(r.peer_id, r.mac) : null;
}
function deviceOf(peerId, mac) {
  const rows = rowsOf(peerId, mac);
  if (!rows.length) return null;
  const u = person(ownerOf(rows));
  return { id: Math.min(...rows.map((r) => r.id)), peerId: Number(peerId), mac, name: LABEL(rows[0]), user: u ? { id: u.id, name: nameOf(u), role: u.role } : null, guest: rows.some((r) => r.guest === 1), rows };
}
/** A gateway of this home whose DNS filter runs and knows single pages, the one of the device first; null: none. */
function filterOf(peerId) {
  const home = homeOf(peerId);
  const f = require('./gatewayFeatures');
  const fits = (id) => {
    const g = f.gatewayPeer(id);
    const tel = g ? f.telemetryOf(g) : {};
    return !!g && dns().get(id).enabled && Array.isArray(tel.capabilities) && tel.capabilities.includes(CAPABILITY);
  };
  return [Number(peerId), ...home.filter((x) => x !== Number(peerId))].find(fits) ?? null;
}
/** Every gateway of the home with the filter on has to know it: else the device would be let through by one and not by the other. */
const oldGateway = (peerId) => homeOf(peerId).some((id) => {
  const f = require('./gatewayFeatures');
  const g = f.gatewayPeer(id);
  const caps = g ? f.telemetryOf(g).capabilities : null;
  return !!g && dns().get(id).enabled && !(Array.isArray(caps) && caps.includes(CAPABILITY));
});

/**
 * Where the app of this request stands (ctx of requestRefs.js) → { state, device? }
 *   off            switched off, or no plugin offers it
 *   away           not at home, in the VPN, or a browser
 *   gateway_old    a gateway of this home needs an update
 *   filter_off     the home network has no DNS filter
 *   prove          nothing known yet: the app proves which device it is on (begin)
 *   behind_router  another router is in between
 *   unassigned     the device is not this person's — whose it is, or whether it is anybody's, is not said
 *   requested      … and they have asked for it
 *   ready          it is theirs: { id, name }
 */
async function where(ctx) {
  if (!on().allow) return { state: 'off' };
  const at = await proof().gatewayOf(ctx);
  if (at === null) return { state: 'away' };
  if (!proof().supports(at) || oldGateway(at)) return { state: 'gateway_old' };
  if (filterOf(at) === null) return { state: 'filter_off' };
  const p = proof().current(ctx);
  if (!p || (p.peerId !== undefined && !homeOf(at).includes(p.peerId))) return { state: 'prove' };
  if (p.behindRouter) return { state: 'behind_router' };
  const d = deviceOf(p.peerId, p.mac);
  if (d && d.user && d.user.id === ctx.userId) return { state: 'ready', device: { id: d.id, name: d.name } };
  return { state: openRequest(ctx.userId, p.peerId, p.mac) ? 'requested' : 'unassigned' };
}

/** The own device of this request, proven and assigned — else null. */
async function own(ctx) {
  const w = await where(ctx);
  return w.state === 'ready' ? deviceById(w.device.id) : null;
}

async function begin(ctx) {
  if (!on().allow) throw fail('ERR_PAGES_OFF', 'opening single pages is switched off');
  try { return await proof().begin(ctx); } catch (e) {
    const code = { away: 'ERR_NOT_HOME', gateway_old: 'ERR_GATEWAY_OLD', too_many: 'ERR_LIMIT', unavailable: 'ERR_UNAVAILABLE' }[e && e.code];
    if (code) throw fail(code, `home proof: ${e.code}`);
    throw e;
  }
}

// ─── Grants ───────────────────────────────────────────────────────────

/** The running ones whose device still belongs to the same person. */
function rows(now = Date.now()) {
  let list;
  try { list = db().prepare('SELECT * FROM home_page_grants WHERE until_at > ? ORDER BY id').all(now); } catch { return []; }
  return list.filter((r) => { const d = deviceOf(r.peer_id, r.mac); return !!d && !!d.user && d.user.id === r.user_id; });
}
function view(r) {
  const d = deviceOf(r.peer_id, r.mac);
  return {
    id: r.id, homeDevice: d ? d.id : null, device: d ? d.name : null, userId: r.user_id, domain: r.domain, since: iso(r.from_at), until: iso(r.until_at),
    danger: r.over_danger === 1, by: r.by_user_id ? { userId: r.by_user_id, name: r.by_name } : null,
  };
}
function list(who = {}, now = Date.now()) {
  if (!on().allow) return [];
  return rows(now).map(view).filter((g) => (who.homeDevice == null || g.homeDevice === who.homeDevice) && (who.userId == null || g.userId === who.userId));
}

/** `features.dns` of a gateway: { grants, danger, recent } — nothing at all while the feature is off. */
function configFor(peerId, now = Date.now()) {
  const o = on();
  if (!o.allow) return {};
  const home = homeOf(peerId);
  const grants = rows(now).filter((r) => home.includes(r.peer_id))
    .map((r) => ({ macs: [r.mac], pattern: r.domain, from: iso(r.from_at), until: iso(r.until_at), overDeny: r.over_deny === 1, overDanger: r.over_danger === 1 }));
  return { grants, danger: pages().DANGER.slice(), recent: o.recent };
}

/** How the filter of the home would decide → { action, reason, list, danger: true | false | null, denied } */
async function ask(domain, d) {
  const g = filterOf(d.peerId);
  if (g === null) throw fail('ERR_NOT_FILTERING', 'no DNS filter in this home network');
  if (oldGateway(d.peerId)) throw fail('ERR_GATEWAY_OLD', 'a gateway of this home network needs an update');
  const r = await require('./gateways').mgmtCall(g, '/api/dns/test', { domain, mac: d.mac }, 4000);
  const b = r && r.status === 200 && r.body && typeof r.body === 'object' ? r.body : null;
  if (!b) throw fail('ERR_UNAVAILABLE', 'the gateway could not check the domain');
  const text = (v) => (typeof v === 'string' && /^[a-z0-9_-]{1,32}$/.test(v) ? v : null);
  return { action: b.action === 'block' ? 'block' : 'allow', reason: text(b.reason), list: text(b.list), danger: typeof b.danger === 'boolean' ? b.danger : null, denied: denied(domain, d) };
}
/** On "Immer gesperrt" of the profile the device follows? */
function denied(domain, d) {
  const s = dns().get(d.peerId);
  const pid = dns().assignment(d.peerId, s, dns().devicesOf(d.peerId)).get(d.mac);
  const p = s.profiles.find((x) => x.id === pid) || s.profiles[0];
  return p.deny.some((x) => (x.startsWith('*.') ? domain.endsWith(x.slice(1)) : domain === x || domain.endsWith(`.${x}`)));
}

function needOn() { if (!on().allow) throw fail('ERR_PAGES_OFF', 'opening single pages is switched off'); }
/**
 * The device a call is about, as it is now. ctx.request: the request of the acting person. Their own device: only the
 * one they are proven to be on. Somebody else's: by its number, for an administrator or a parent (mayFor).
 */
async function target(id, actor, request) {
  const mine = await own(request || null);
  if (mine && mine.id === id && mine.user.id === actor.id) return mine;
  const d = deviceById(id);
  // one answer for all of it: nobody learns whether there is such a device, or whose it is
  if (!d || !d.user || d.user.id === actor.id || !mayFor(actor, d.user)) throw fail('ERR_NOT_FOUND', 'unknown device');
  return d;
}

/** { homeDevice } | nothing: the own device of the request → { domain, action, reason, list, danger, denied, device } */
async function check(raw, { homeDevice, actor, request }) {
  const domain = pages().domainOf(raw);
  needOn();
  const d = await target(homeDevice, actor, request);
  return { domain, ...(await ask(domain, d)), device: { id: d.id, name: d.name } };
}

async function grant(t, { actor, pluginId = null, request = null, automated = false }) {
  const domain = pages().domainOf(t.domain);
  needOn();
  const first = await target(t.homeDevice, actor, request);
  // whom it was meant for (a child's question answered later): not whoever has the device by now
  if (t.userId !== undefined && first.user.id !== t.userId) throw fail('ERR_NOT_FOUND', 'unknown device');
  const q = await ask(domain, first);
  // everything from here on in one go: what was looked up while the gateway was asked may be different by now
  needOn();
  const who = person(actor.id);
  if (!who) throw fail('ERR_FORBIDDEN', 'this person may no longer do that');
  const d = deviceById(first.id);
  if (!d || !d.user || d.mac !== first.mac || d.user.id !== first.user.id) throw fail('ERR_NOT_FOUND', 'unknown device');
  const mine = d.user.id === who.id;
  if (!mine && !mayFor(who, d.user)) throw fail('ERR_NOT_FOUND', 'unknown device');
  const at = Date.now();
  const until = pages().untilOf(t, at);
  const admin = who.role === 'admin';
  if (q.danger === null) throw fail('ERR_UNAVAILABLE', 'the list of dangerous pages is not loaded yet');
  if (q.danger) {
    if (!admin || !mine || t.danger !== true) throw fail('ERR_PAGE_DANGER', 'reported as dangerous');
    if (until - at > pages().LIMITS.dangerMinutes * MINUTE) throw fail('ERR_INVALID', `a dangerous page: at most ${pages().LIMITS.dangerMinutes} minutes`);
  }
  if (denied(domain, d) && !admin) throw fail('ERR_PAGE_DENIED', 'always blocked by an administrator');
  sweep(at);
  const home = homeOf(d.peerId);
  const r = db().transaction(() => {
    const same = db().prepare(`SELECT id, domain FROM home_page_grants WHERE mac = ? AND peer_id IN (${marks(home)})`).all(d.mac, ...home);
    for (const x of same) if (x.domain === domain) db().prepare('DELETE FROM home_page_grants WHERE id = ?').run(x.id);
    if (same.filter((x) => x.domain !== domain).length >= pages().LIMITS.perDevice) throw fail('ERR_PAGE_LIMIT', `at most ${pages().LIMITS.perDevice} pages per device at a time`);
    const id = db().prepare(`INSERT INTO home_page_grants (peer_id, mac, user_id, domain, from_at, until_at, over_deny, over_danger, by_user_id, by_name, plugin_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(d.peerId, d.mac, d.user.id, domain, at, until, denied(domain, d) ? 1 : 0, q.danger ? 1 : 0, who.id, nameOf(who), pluginId).lastInsertRowid;
    return db().prepare('SELECT * FROM home_page_grants WHERE id = ?').get(id);
  })();
  log('home_page_allowed', `DNS filter at home: ${q.danger ? `the page ${domain}, reported as dangerous,` : 'a single page'} opened for a device of ${d.user.name} until ${iso(until)}`,
    { user_id: d.user.id, until: iso(until), ...(q.danger ? { domain, danger: true } : {}) }, { actor: { id: who.id, name: nameOf(who) }, pluginId, automated }, q.danger ? 'warning' : 'info');
  push(d.peerId);
  return { ...view(r), stronger: q.action === 'block' && STRONGER.includes(q.reason) ? q.reason : null };
}

/** { id } → how many ended: the own ones, and those an administrator or a parent may open. 0 for everything else. */
function end(t, { actor, pluginId = null, automated = false }) {
  const r = Number.isSafeInteger(t.id) ? rows().find((x) => x.id === t.id) : null;
  if (!r) return 0;
  const u = person(r.user_id);
  if (!u || (u.id !== actor.id && !mayFor(actor, u))) return 0;
  db().prepare('DELETE FROM home_page_grants WHERE id = ?').run(r.id);
  log('home_page_ended', `DNS filter at home: a single page is blocked again for a device of ${u ? nameOf(u) : '—'}`, { user_id: r.user_id }, { actor, pluginId, automated });
  push(r.peer_id);
  return 1;
}

/** What the lists just blocked on the own device — only for the person proven to be on it, and only since it is theirs. */
async function recent({ actor, request }) {
  if (!on().recent) throw fail('ERR_PAGES_OFF', 'recently blocked names are switched off');
  const d = await own(request);
  if (!d || d.user.id !== actor.id) throw fail('ERR_FORBIDDEN', 'only the person of the device');
  const since = Math.max(0, ...d.rows.map((r) => r.decided_at || 0));
  const g = filterOf(d.peerId);
  const all = await Promise.all((g === null ? [] : homeOf(d.peerId).filter((id) => dns().get(id).enabled)).map((id) => require('./gateways').mgmtCall(id, '/api/dns/recent', { mac: d.mac }, 4000)));
  const good = all.filter((r) => r && r.status === 200 && r.body && Array.isArray(r.body.entries));
  if (!good.length) throw fail('ERR_UNAVAILABLE', 'the gateway does not know it');
  const now = Date.now();
  const out = new Map();
  for (const e of good.flatMap((r) => r.body.entries).slice(0, 200)) {
    const name = e && typeof e.name === 'string' ? dns().normPattern(e.name) : null;
    // the gateway remembers a device, not a person: nothing from before an administrator last said whose it is
    if (!name || name.startsWith('*.') || !(e.agoMs >= 0) || now - e.agoMs <= since) continue;
    const ago = Math.round(e.agoMs / 1000);
    if (!out.has(name) || out.get(name).agoSeconds > ago) out.set(name, { domain: name, agoSeconds: ago, list: typeof e.list === 'string' && /^[a-z0-9_-]{1,32}$/.test(e.list) ? e.list : null, danger: typeof e.danger === 'boolean' ? e.danger : null });
  }
  // answered for the person it was theirs when asked: still so?
  const again = deviceById(d.id);
  if (!again || !again.user || again.user.id !== actor.id) throw fail('ERR_FORBIDDEN', 'only the person of the device');
  return [...out.values()].sort((a, b) => a.agoSeconds - b.agoSeconds).slice(0, 30);
}

// ─── „Um Zuordnung bitten“ ────────────────────────────────────────────

function openRequest(userId, peerId, mac) {
  const home = homeOf(peerId);
  try { return db().prepare(`SELECT * FROM home_device_requests WHERE user_id = ? AND mac = ? AND state = 'open' AND peer_id IN (${marks(home)})`).get(userId, mac, ...home) || null; } catch { return null; }
}

/** The person of the request asks for the device they are proven to be on. → { id, fresh } */
async function request({ actor, request: ctx }) {
  needOn();
  const w = await where(ctx);
  if (!['unassigned', 'requested'].includes(w.state)) throw fail('ERR_INVALID', `nothing to ask for: ${w.state}`);
  const p = proof().current(ctx);
  if (!p || p.behindRouter || ctx.userId !== actor.id) throw fail('ERR_NOT_HOME', 'not proven');
  const now = Date.now();
  return db().transaction(() => {
    const open = openRequest(actor.id, p.peerId, p.mac);
    if (open) return { id: open.id, fresh: false };
    const mine = db().prepare('SELECT mac, state, decided_at FROM home_device_requests WHERE user_id = ? AND created_at > ?').all(actor.id, now - DAY);
    if (mine.some((r) => r.mac === p.mac && r.state === 'denied')) throw fail('ERR_LIMIT', 'declined today');
    if (mine.length >= ASKS.perDay || db().prepare("SELECT COUNT(*) AS n FROM home_device_requests WHERE state = 'open'").get().n >= ASKS.open) throw fail('ERR_LIMIT', `at most ${ASKS.perDay} a day`);
    const id = Number(db().prepare("INSERT INTO home_device_requests (peer_id, mac, user_id, state, created_at) VALUES (?, ?, ?, 'open', ?)").run(p.peerId, p.mac, actor.id, now).lastInsertRowid);
    return { id, fresh: true };
  })();
}
/** Taken back by the person who asked. It stays as asked: three a day, also for whoever takes each one back. */
async function withdraw({ actor, request: ctx }) {
  const p = proof().current(ctx);
  const open = p && !p.behindRouter ? openRequest(actor.id, p.peerId, p.mac) : null;
  if (!open) return 0;
  return db().prepare("UPDATE home_device_requests SET state = 'withdrawn', decided_at = ?, decided_by = ? WHERE id = ? AND state = 'open'").run(Date.now(), actor.id, open.id).changes;
}

// A router or a repeater stands for everything behind it. Only a hint: the name is what the device says, the maker comes from its MAC
const ROUTER_RE = /router|repeater|fritz|speedport|mesh|extender|powerline|access.?point|(?:^|[^a-z])ap(?:[^a-z]|$)|\bavm\b|tp-?link|netgear|ubiquiti|unifi|mikrotik|d-?link|zyxel|tenda|linksys|devolo|aruba|eero|\borbi\b|\bdeco\b/i;
const rules = (p) => ({ id: p.id, name: p.name, lists: p.lists, safeSearch: p.safeSearch, schedules: p.schedules, allow: p.allow, deny: p.deny });
/**
 * What an administrator sees before deciding, from the rules that hold right now: what the gateway has seen, what the
 * device only says about itself, whose it is, and which profile and times would follow. `digest` stands for all of it.
 */
function preview(r, isMinor) {
  const u = person(r.user_id);
  const dev = deviceOf(r.peer_id, r.mac);
  if (!u) return null;
  const at = homeOf(r.peer_id);
  const s = dns().get(r.peer_id);
  const devs = dns().devicesOf(r.peer_id);
  const profile = (list) => { const pid = dns().assignment(r.peer_id, s, list).get(r.mac); return s.profiles.find((x) => x.id === pid) || s.profiles[0]; };
  const before = profile(devs);
  // the same rule the gateways get, with the device in the hands of this person
  const known = devs.some((d) => d.mac === r.mac);
  const after = profile([...devs.map((d) => (d.mac === r.mac ? { ...d, owner_user_id: u.id } : d)), ...(known ? [] : [{ id: -1, peer_id: r.peer_id, mac: r.mac, owner_user_id: u.id }])]);
  const was = dev && dev.user ? dev.user : null;
  const kind = (id) => (isMinor(id) ? 'child' : 'adult');
  const freed = require('./mcp/catalog/changes/times').freed(before.schedules, after.schedules);
  const shown = {
    id: r.id, at: iso(r.created_at), person: { id: u.id, name: nameOf(u), kind: kind(u.id) },
    seen: { home: dns().gatewayName(r.peer_id), mac: r.mac, since: dev ? iso(Math.min(...dev.rows.map((x) => x.first_seen))) : null, owner: was ? { id: was.id, name: was.name, kind: kind(was.id) } : null, guest: !!(dev && dev.guest) },
    claimed: { name: dev ? dev.rows[0].hostname : null, vendor: dev ? dev.rows[0].vendor : null },
    // given to a person, a router or repeater means every device behind it: always said, louder when it looks like one
    maybeRouter: !!dev && dev.rows.some((x) => ROUTER_RE.test(`${x.hostname || ''} ${x.vendor || ''} ${x.name || ''}`)),
    filter: { on: s.enabled, before: rules(before), after: rules(after), same: before.id === after.id },
    // times that hold now and would not any more: { days, from, to, what: 'all' | category }
    freed: s.enabled ? freed : [],
    running: rows().filter((g) => g.mac === r.mac && at.includes(g.peer_id)).length,
  };
  const { at: _at, ...decides } = shown;
  return { ...shown, digest: crypto.createHash('sha256').update(JSON.stringify(decides)).digest('hex') };
}
/** The open ones, oldest first — only for an administrator (the caller checks). isMinor(userId): is that person a child? */
function requests(isMinor) {
  try { return db().prepare("SELECT * FROM home_device_requests WHERE state = 'open' ORDER BY created_at LIMIT 50").all().map((r) => preview(r, isMinor)).filter(Boolean); } catch (e) { logger.debug({ err: e.message }, 'home device requests not read'); return []; }
}

/** An administrator decides: { id, allow, digest } — digest: of what they were shown. */
function answer(t, { actor, pluginId = null }, isMinor) {
  if (actor.role !== 'admin') throw fail('ERR_NOT_ADMIN', 'only an administrator');
  const r = Number.isSafeInteger(t.id) ? db().prepare("SELECT * FROM home_device_requests WHERE id = ? AND state = 'open'").get(t.id) : null;
  if (!r) throw fail('ERR_NOT_FOUND', 'unknown or already answered');
  const now = Date.now();
  const done = (state) => db().prepare('UPDATE home_device_requests SET state = ?, decided_at = ?, decided_by = ? WHERE id = ?').run(state, now, actor.id, r.id);
  const u = person(r.user_id);
  if (t.allow !== true) {
    done('denied');
    log('home_device_declined', `"${u ? nameOf(u) : '—'}" does not get the device asked for`, { user_id: r.user_id }, { actor, pluginId });
    return { allowed: false, userId: r.user_id };
  }
  const p = preview(r, isMinor);
  if (!p) throw fail('ERR_NOT_FOUND', 'unknown or disabled person');
  if (p.digest !== t.digest) throw fail('ERR_CHANGED', 'something changed since it was shown');
  const d = deviceOf(r.peer_id, r.mac);
  if (!d) throw fail('ERR_NOT_FOUND', 'the gateway does not know this device any more');
  db().transaction(() => {
    // what runs on it was given to somebody else
    db().prepare(`DELETE FROM home_page_grants WHERE mac = ? AND peer_id IN (${marks(homeOf(r.peer_id))})`).run(r.mac, ...homeOf(r.peer_id));
    require('./netwatch').update(d.rows[0].peer_id, d.rows[0].id, { ownerUserId: r.user_id }, { user: actor.name });
    done('allowed');
    // whoever else asked for the same device asks again, when it is still theirs to ask
    db().prepare(`DELETE FROM home_device_requests WHERE mac = ? AND state = 'open' AND peer_id IN (${marks(homeOf(r.peer_id))})`).run(r.mac, ...homeOf(r.peer_id));
  })();
  log('home_device_assigned', `A device in the home network now belongs to "${p.person.name}"${p.seen.owner ? ` (before: "${p.seen.owner.name}")` : ''}`, { user_id: r.user_id }, { actor, pluginId });
  push(r.peer_id);
  return { allowed: true, userId: r.user_id };
}

// ─── Around it ────────────────────────────────────────────────────────

/** What ran out, or whose device changed hands, and old requests. → how many grants */
function sweep(now = Date.now()) {
  let all;
  try { all = db().prepare('SELECT id, peer_id FROM home_page_grants').all(); } catch { return 0; }
  const live = new Set(rows(now).map((r) => r.id));
  const gone = all.filter((r) => !live.has(r.id));
  for (const r of gone) db().prepare('DELETE FROM home_page_grants WHERE id = ?').run(r.id);
  for (const id of new Set(gone.map((r) => r.peer_id))) push(id);
  db().prepare('DELETE FROM home_device_requests WHERE created_at < ?').run(now - ASKS.days * DAY);
  return gone.length;
}
/** Switched off: what runs ends. */
function endAll() {
  try {
    const at = db().prepare('SELECT DISTINCT peer_id FROM home_page_grants').all().map((r) => r.peer_id);
    db().prepare('DELETE FROM home_page_grants').run();
    for (const id of at) push(id);
  } catch (e) { logger.debug({ err: e.message }, 'home pages not ended'); }
}
function push(peerId) { for (const id of homeOf(peerId)) require('./gatewayFeatures').notifyGateway(id); }
function log(type, message, details, ctx, severity = 'info') {
  try { vpn().audit(type, message, details, ctx, severity); } catch (e) { logger.warn({ err: e.message }, 'home pages: not logged'); }
}

module.exports = { where, begin, own, check, grant, end, list, recent, request, withdraw, requests, answer, configFor, sweep, endAll, ASKS };
