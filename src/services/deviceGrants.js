'use strict';

// What a device in the VPN may reach because of itself, not because of its person (docs/feature-device-access.md
// „Freigaben eines Geräts“): entries in the access list of a web address, and an IP filter that names exactly its address.
// They were meant for whoever used it then. Another person does not get them with the device, and whoever gets the address of a
// deleted device neither. What only restricts (times, a filter that shuts out) stays.
//
//   assign(ids, userId)   every way to give a device to a person or to nobody → what it lost
//   withToken(token, …)   the access of an app goes to somebody else: the device with it, when nobody else uses it
//   losing(ids, userId)   the same, only looked up, to ask before
//   fromFile(id, user, last)   a backup goes in: whose it is by the file; its entries are not there yet
//   settled([{ id, allowed }]) … and now they are: of these devices only what they have today (backupKeep.js holders)
//   drop(ids)             for good: inside the transaction of whoever deletes devices or their person
//   grantsOf(id)          → names of web addresses
//
// peers.last_user_id is the person it was with last. „Nobody“ and the household account change nothing: with the same person
// it is as before. 0: it was with somebody before that was written down, nobody knows with whom; then what it may reach goes as
// well, unless the person who decides says that it stays. null: it never was with anybody, its first person gets it as it is.
// A gateway belongs to a place, not to a person: it keeps what it has.
// A list that becomes empty that way lets nobody in (groupAccess.aclRanges).

const { getDb } = require('../db/connection');
const activity = require('./activity');

const parse = (json) => { try { const v = JSON.parse(json || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };
const ipOf = (p) => String(p.allowed_ips || '').split(',')[0].split('/')[0].trim();
const names = (rows) => [...new Set(rows.map((r) => r.domain || r.label || `#${r.id}`))].sort();

/** Is it a list of who gets in, the way it is really judged (ipFilter.js, l4.js)? One of who does not is never touched. */
const letsIn = (r) => (r.route_type === 'l4' ? !['blacklist', 'deny'].includes(r.ip_filter_mode) : r.ip_filter_mode === 'whitelist');
/** Filters that let in exactly these addresses. A wider range was not meant for one device. → rest: what stays; nothing: nobody gets in */
function filtersFor(...ips) {
  // however it is written there (blanks, /032, ::ffff:)
  const { toRange } = require('./l4');
  const own = new Set(ips.filter(Boolean).map(toRange));
  const mine = (r) => r && ['ip', 'cidr'].includes(r.type) && own.has(toRange(r.value));
  return getDb().prepare("SELECT id, domain, label, route_type, enabled, ip_filter_enabled, ip_filter_mode, ip_filter_rules FROM routes WHERE ip_filter_rules IS NOT NULL AND ip_filter_rules <> ''").all()
    .filter(letsIn).map((r) => ({ ...r, all: parse(r.ip_filter_rules) })).filter((r) => r.all.some(mine)).map((r) => ({ ...r, rest: r.all.filter((x) => !mine(x)) }));
}
/** Without these devices nobody gets in there any more, for the filter is empty then. → names */
const shutBy = (ids) => names(filtersFor(...ids.map(peer).filter(Boolean).map(ipOf)).filter((r) => r.enabled === 1 && r.ip_filter_enabled === 1 && !r.rest.length));
const listsWith = (id) => getDb().prepare('SELECT r.id, r.domain, r.label FROM routes r JOIN route_peer_acl a ON a.route_id = r.id WHERE a.peer_id = ?').all(id);
const peer = (id) => getDb().prepare('SELECT id, name, allowed_ips, peer_type, user_id, last_user_id FROM peers WHERE id = ?').get(id);
function grantsOf(id) { const p = peer(id); return p ? names([...listsWith(p.id), ...filtersFor(ipOf(p))]) : []; }

// What devices lost lately, for a change of a web address that is taken back afterwards (rowsUndo.js). In a table of this
// connection only: such a change does not outlive the process, and what a transaction did not finish is not in it.
let count = 0;
const lately = () => { const db = getDb(); db.exec('CREATE TEMP TABLE IF NOT EXISTS lately_lost (n INTEGER, id INTEGER, ip TEXT)'); return db; };
const mark = () => count;
/** Everything lost since mark() also goes out of these web addresses. */
function again(since, routeIds) {
  for (const { id, ip } of lately().prepare('SELECT id, ip FROM temp.lately_lost WHERE n > ?').all(since)) {
    for (const r of routeIds) getDb().prepare('DELETE FROM route_peer_acl WHERE peer_id = ? AND route_id = ?').run(id, r);
    for (const r of filtersFor(ip).filter((x) => routeIds.includes(x.id))) getDb().prepare('UPDATE routes SET ip_filter_rules = ? WHERE id = ?').run(JSON.stringify(r.rest), r.id);
  }
}

function drop(ids) {
  const out = [];
  for (const id of ids) {
    const p = peer(id);
    if (!p) continue;
    lately().prepare('INSERT INTO temp.lately_lost (n, id, ip) VALUES (?, ?, ?)').run(++count, p.id, ipOf(p));
    getDb().prepare('DELETE FROM temp.lately_lost WHERE n <= ?').run(count - 1000);
    const [lists, filters] = [listsWith(p.id), filtersFor(ipOf(p))];
    if (!lists.length && !filters.length) continue;
    getDb().prepare('DELETE FROM route_peer_acl WHERE peer_id = ?').run(p.id);
    // stays on, also when nothing is left in it: nobody gets in then
    for (const r of filters) getDb().prepare('UPDATE routes SET ip_filter_rules = ? WHERE id = ?').run(JSON.stringify(r.rest), r.id);
    out.push({ id: p.id, name: p.name, addresses: names([...lists, ...filters]) });
  }
  return out;
}

const isPerson = (userId) => userId != null && !!getDb().prepare('SELECT 1 FROM users WHERE id = ? AND system_account IS NULL').get(userId);
const former = (p) => (isPerson(p.user_id) ? p.user_id : p.last_user_id);
const changes = (p, userId) => p.peer_type !== 'gateway' && isPerson(userId) && former(p) != null && former(p) !== userId;

function losing(ids, userId) {
  return ids.map(peer).filter((p) => p && changes(p, userId)).map((p) => ({ id: p.id, name: p.name, addresses: grantsOf(p.id), ...(former(p) === 0 ? { unknown: true } : {}) })).filter((x) => x.addresses.length);
}

/** keepUnknown: what a device may reach whose last person nobody knows stays, as somebody decided. */
function assign(ids, userId, { keepUnknown = false } = {}) {
  const set = getDb().prepare("UPDATE peers SET user_id = ?, last_user_id = ?, updated_at = datetime('now') WHERE id = ?");
  return getDb().transaction(() => {
    const rows = ids.map(peer).filter(Boolean);
    const lost = drop(rows.filter((p) => changes(p, userId) && !(keepUnknown && former(p) === 0)).map((p) => p.id));
    for (const p of rows) set.run(userId, isPerson(userId) ? userId : former(p), p.id);
    return lost;
  })();
}

const fromFile = (id, userId, last) => { getDb().prepare('UPDATE peers SET user_id = ?, last_user_id = ? WHERE id = ?').run(userId, last, id); };
/** Web addresses a device may reach because of itself → Set of their numbers */
function routesOf(id) { const p = peer(id); return new Set(p ? [...listsWith(p.id), ...filtersFor(ipOf(p))].map((r) => r.id) : []); }
/**
 * A device has the entries of the file now. They were meant for whoever had it then; when that is not surely who had it until today,
 * whoever has it in the hand gets none that it does not have today: allowed, numbers of entries.
 */
function settled(list) {
  for (const { id, allowed } of list) {
    const p = peer(id);
    if (!p) continue;
    for (const r of listsWith(p.id)) if (!allowed.has(r.id)) getDb().prepare('DELETE FROM route_peer_acl WHERE peer_id = ? AND route_id = ?').run(p.id, r.id);
    for (const r of filtersFor(ipOf(p))) if (!allowed.has(r.id)) getDb().prepare('UPDATE routes SET ip_filter_rules = ? WHERE id = ?').run(JSON.stringify(r.rest), r.id);
  }
}
/** Does this row of a backup, no entry yet, let in a device by its name or address? */
function letsInByFile(r, name, address) {
  if (Array.isArray(r.acl_peer_names) && r.acl_peer_names.includes(name)) return true;
  const { toRange } = require('./l4');
  return letsIn(r) && parse(r.ip_filter_rules).some((x) => x && ['ip', 'cidr'].includes(x.type) && toRange(x.value) === toRange(address));
}

/** Are there web addresses released for this person, and does their list let in the devices of people? Whoever uses such a device gets in there. */
function hasOwn(userId) {
  const access = require('./groupAccess');
  const ids = (json) => parse(json).map(Number).filter((x) => x > 0);
  return isPerson(userId) && getDb().prepare("SELECT id, user_ids FROM routes WHERE enabled = 1 AND acl_enabled = 1 AND acl_people = 1 AND route_type <> 'l4'").all()
    .some((r) => access.effectiveUsers({ persons: ids(r.user_ids), groups: access.routeGroupIds(r.id) }).has(userId));
}
/** Accesses of apps that other people have on these devices → [{ id, peer, user | null }]. They go on when the device goes to userId. */
function accessesOfOthers(ids, userId) {
  return ids.flatMap((id) => getDb().prepare(`SELECT t.id, t.peer_id AS peer, COALESCE(NULLIF(u.display_name, ''), u.username) AS user FROM api_tokens t LEFT JOIN users u ON u.id = t.user_id
    WHERE t.peer_id = ? AND t.installation_id IS NULL AND (t.user_id IS NULL OR t.user_id <> ?) AND u.system_account IS NULL ORDER BY t.id`).all(id, userId));
}
/** Devices that really go to this person. A gateway has an access of its own. */
const going = (ids, userId) => (isPerson(userId) ? ids.map(peer).filter((p) => p && p.peer_type !== 'gateway' && p.user_id !== userId).map((p) => p.id) : []);
/**
 * Devices to a person or to nobody, in one go: whose they are, what they no longer reach and, when wanted, the end of the accesses
 * everybody else has on them. → { lost, ended, after }: after() tells the VPN and the web server → does the web server have it?
 */
function give(ids, userId, { keepUnknown = false, endAccesses = false } = {}) {
  const r = getDb().transaction(() => {
    const to = endAccesses ? going(ids, userId) : [];
    const lost = assign(ids, userId, { keepUnknown });
    return { lost, ...require('./deviceAccess').endOthers(to, userId) };
  })();
  return { lost: r.lost, ended: r.ended.length, after: async (o) => { await r.after(); return settle(r.lost, o); } };
}
/** Accesses that stay on a device whatever is ended: of userId, and of the household account (a device for everybody at home). */
const staying = (id, userId) => getDb().prepare('SELECT u.system_account IS NOT NULL AS household FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.peer_id = ? AND t.installation_id IS NULL AND (t.user_id = ? OR u.system_account IS NOT NULL)').all(id, userId);
/**
 * What the question names before a device goes to a person → { losing, accesses, own, household, anew }
 * household: names of the devices everybody at home goes on using · anew: without the others' accesses it has none left and is set up anew
 */
function look(ids, userId) {
  const to = going(ids, userId);
  return { losing: losing(to, userId), accesses: accessesOfOthers(to, userId), own: to.length > 0 && hasOwn(userId),
    household: userId ? to.filter((id) => staying(id, userId).some((t) => t.household)).map((id) => getDb().prepare('SELECT name FROM peers WHERE id = ?').get(id).name) : [], anew: to.some((id) => accessesOfOthers([id], userId).length > 0 && !staying(id, userId).length) };
}

/** The device of an access that goes to userId → null (none, or it is theirs) | { id, name, shared }: somebody else uses it as well */
function deviceOf(token, userId) {
  // the same person sent along is no change
  const p = token && token.peer_id != null && !token.installation_id && token.user_id !== userId && isPerson(userId) ? peer(token.peer_id) : null;
  if (!p || p.peer_type === 'gateway' || p.user_id === userId) return null;
  const others = getDb().prepare('SELECT 1 FROM api_tokens WHERE peer_id = ? AND id <> ? AND installation_id IS NULL AND (user_id IS NULL OR user_id <> ?)').get(p.id, token.id, userId);
  return { id: p.id, name: p.name, shared: !!others || (isPerson(p.user_id) && p.user_id !== token.user_id) };
}
/** Inside the transaction that gives the access to userId. device: does it go along? Has to be said when it is shared. → what it lost */
function withToken(token, userId, { device, keepUnknown = false } = {}) {
  const d = deviceOf(token, userId);
  if (!d || device === false) return [];
  if (d.shared && device !== true) throw Object.assign(new Error('the device is used by somebody else as well'), { code: 'DEVICE_SHARED' });
  return assign([d.id], userId, { keepUnknown });
}

/** After it: the web server takes it over, and the log says it. → does it hold already? */
async function settle(lost, { by = null } = {}) {
  if (!lost.length) return true;
  for (const x of lost) activity.log('peer_grants_removed', `Device "${x.name}" may no longer reach: ${x.addresses.join(', ')}`, { source: by === null ? 'system' : 'admin', severity: 'warning', details: { peerId: x.id, addresses: x.addresses, ...(by === null ? {} : { userId: by }) } });
  require('./emptyLists').report();
  // stored either way, and tried on until the web server has it
  return require('./caddySync').syncUntilDone('device_grants');
}

module.exports = { fromFile, settled, routesOf, letsInByFile, mark, again, assign, give, deviceOf, withToken, losing, look, drop, grantsOf, shutBy, settle };
