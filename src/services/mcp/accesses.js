'use strict';

// An access for Claude Code: one person, one computer, one account on it (docs/feature-mcp.md „Zugang“). Whether it
// works right now is asked anew for every call and before every step (problemOf), never remembered.

const { getDb } = require('../../db/connection');
const store = require('./store');
const stage = require('./stage');
const cloud = require('./cloud');
const { McpError } = require('./errors');

const ACCOUNT_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const STOPPED = 'mcp.stopped';

function stopped() {
  const raw = require('../settings').get(STOPPED, '');
  if (!raw) return null;
  const v = store.parse(raw) || {}; // a damaged row counts as stopped
  return { by: typeof v.by === 'string' ? v.by : null, at: Number.isFinite(v.at) ? v.at : null };
}
const setStopped = (v) => require('../settings').set(STOPPED, v ? JSON.stringify(v) : '');
function licensed() { try { return require('../license').hasFeature('api_tokens'); } catch { return false; } }

/** The account, null unless it is an active administrator now. */
function admin(userId) {
  if (!Number.isSafeInteger(userId)) return null;
  const u = getDb().prepare("SELECT id, username, display_name FROM users WHERE id = ? AND enabled = 1 AND role = 'admin'").get(userId);
  return u ? { id: u.id, username: u.username, name: u.display_name || u.username } : null;
}
const peer = (id) => (Number.isSafeInteger(id) ? getDb().prepare('SELECT id, name, enabled, user_id, allowed_ips, public_key, expires_at FROM peers WHERE id = ?').get(id) || null : null);
/** The addresses of a computer in the VPN. */
const addresses = (p) => String((p && p.allowed_ips) || '').split(',').map((a) => a.trim().split('/')[0]).filter(Boolean);
const hasDevice = (peerId) => !!getDb().prepare("SELECT 1 FROM api_tokens WHERE peer_id = ? AND COALESCE(device_role, 'personal') <> 'household' LIMIT 1").get(peerId);

/**
 * What an access stands on: how its person signs in, and which computer it is (address, person, key, device tokens),
 * with a count of changes that never goes back (mcp_marks, triggers). Kept as a sum when the person
 * confirms and compared at every call, so no place that changes one of these has to think of the access.
 */
const rev = (kind, ref) => (getDb().prepare('SELECT rev FROM mcp_marks WHERE kind = ? AND ref = ?').get(kind, ref) || { rev: 0 }).rev;
function personBasis(userId) {
  const u = getDb().prepare('SELECT role, email, password_hash, totp_enabled, totp_confirmed_at, totp_secret_enc FROM users WHERE id = ?').get(userId);
  const keys = getDb().prepare('SELECT id, created_at FROM admin_passkeys WHERE user_id = ? ORDER BY id').all(userId);
  return u ? store.sha(store.canonical(['person', userId, u, keys, rev('user', userId)])) : '';
}
function computerBasis(p) {
  if (!p) return '';
  const devices = getDb().prepare('SELECT id, user_id, device_role FROM api_tokens WHERE peer_id = ? ORDER BY id').all(p.id);
  return store.sha(store.canonical(['computer', p.id, p.user_id, addresses(p), p.public_key, devices, rev('peer', p.id)]));
}

/**
 * Whoever has the password and an open session can set up a factor of their own and wait until it counts (24 hours,
 * services/reauth.js). For the access that is not enough: a factor decides here once it is a week old, or when it is the
 * oldest there is and none went in that week (a person who has just begun). The person hears of a new factor at once
 * (services/loginFactors.js). → null, or from when on (ms)
 */
const FACTOR_AGE_MS = 7 * 86400000;
function tooNew(userId, since, now = Date.now()) {
  const from = since + FACTOR_AGE_MS;
  if (now >= from) return null;
  const lost = (getDb().prepare("SELECT factor_lost_at FROM mcp_marks WHERE kind = 'user' AND ref = ?").get(userId) || {}).factor_lost_at;
  const first = require('../reauth').factorTimes(userId)[0];
  return first === since && !(lost && now - lost < FACTOR_AGE_MS) ? null : from;
}

/** Linux computers whose agent has a token of its own and spoke to this server. */
const computers = () => getDb().prepare("SELECT id, name FROM peers WHERE client_platform = 'linux' AND enabled = 1 AND COALESCE(peer_type, 'client') <> 'gateway' ORDER BY name COLLATE NOCASE, id").all().filter((p) => hasDevice(p.id));

/** Why a computer cannot be managed by this person, null when it can. */
function peerProblem(p, ownerId) {
  if (!p || p.enabled !== 1) return 'computer';
  // the device is switched off by a timer, up to a minute later
  if (p.expires_at && String(p.expires_at) < new Date().toISOString()) return 'computer';
  if (p.user_id != null && p.user_id !== ownerId) return 'computer';
  return hasDevice(p.id) ? null : 'computer';
}

/** Claude in the cloud: no computer of this person, so nothing may depend on where it comes from (docs/feature-mcp-cloud.md). */
const isCloud = (a) => !!a && a.kind === 'cloud';
const CLOUD_MS = 30 * 86400000;
/** Only after the person confirmed with exactly this passkey. It takes the place of the one before, whose requests go with it. → id */
function addCloud(userId, { passkeyId, areas = {}, sees = [] }, now = Date.now()) {
  if (!admin(userId)) throw new McpError('not_yours');
  if (stopped()) throw new McpError('stopped'); // „Wieder erlauben“ would bring it to life
  if (!licensed()) throw new McpError('license');
  if (!getDb().prepare('SELECT 1 FROM admin_passkeys WHERE id = ? AND user_id = ?').get(passkeyId, userId)) throw new McpError('invalid', { field: 'passkey' });
  const before = store.accesses().filter((a) => isCloud(a) && a.owner_user_id === userId);
  const id = store.addCloud({ ownerId: userId, personBasis: personBasis(userId), passkeyId, expiresAt: now + CLOUD_MS, areas: cloudPlan(stage.cloudAreas({}, []), areas, cloud.check(sees)), sees: cloud.check(sees) }, now);
  for (const a of before) require('./requests').cancel('off', a.id);
  return id;
}
/** The sections it may look things up in; for a computer „read“ of its areas says it. */
const seesOf = (a) => (isCloud(a) ? cloud.read(a.sees) : []);
/** Areas somebody sent for such an access: what it cannot have is refused, not quietly left out. What goes with a section it may not see any more goes. */
function cloudPlan(base, given, sees) {
  if (!given || typeof given !== 'object' || Array.isArray(given)) throw new McpError('invalid', { field: 'areas' });
  const next = { ...stage.cloudAreas(base, sees), ...given };
  if (given.web === 'off' && given.outward === undefined) next.outward = 'off';
  if (store.canonical(stage.cloudAreas(next, sees)) !== store.canonical(next)) throw new McpError('invalid', { field: 'areas' });
  return next;
}

/** Why this access does nothing right now, null when it works. */
function problemOf(a, now = Date.now()) {
  if (!a || a.revoked_at || a.enabled !== 1) return 'off';
  if (stopped()) return 'stopped';
  if (!licensed()) return 'license';
  if (!admin(a.owner_user_id)) return 'owner';
  // an end that is later than it can have been made is none
  if (isCloud(a)) return !(a.expires_at > now && a.expires_at <= a.created_at + CLOUD_MS) ? 'over' : personBasis(a.owner_user_id) !== a.person_basis ? 'identity' : null;
  const p = peer(a.peer_id);
  const why = peerProblem(p, a.owner_user_id);
  if (why) return why;
  if (personBasis(a.owner_user_id) !== a.person_basis) return 'identity';
  return computerBasis(p) === a.computer_basis ? null : 'moved';
}

/** Areas set to „alone“ in which Claude can do more than when the person confirmed it: it asks there again. */
function renewed(a) { return Object.keys(added(a)); }
/** … and which functions those are. → { area: [id] } */
function added(a) {
  const areas = stage.readAreas(a.areas);
  const known = store.parse(a.alone) || {};
  return Object.fromEntries(Object.keys(areas).filter((x) => x !== 'read' && areas[x] === 'alone')
    .map((x) => [x, require('./functions').loosened(x).filter((f) => !(Array.isArray(known[x]) && known[x].includes(f))).map((f) => f.split('@')[0])]).filter(([, l]) => l.length));
}
/** The areas of an access as they count. */
const areasOf = (a) => (isCloud(a) ? stage.readCloud(a.areas, seesOf(a)) : { ...stage.readAreas(a.areas), ...Object.fromEntries(renewed(a).map((x) => [x, 'ask'])) });

/** Deciding from the computer Claude works on would let Claude decide: a browser there is not enough of a person. */
function sameComputer(ip, p) {
  const plain = String(ip || '').replace(/^::ffff:/i, '');
  return addresses(p).includes(plain);
}

/** Does somebody decide here from a computer on which Claude works? Then it could be Claude: nothing for the whole server from there. */
const onItsComputer = (ip) => store.accesses().some((a) => sameComputer(ip, peer(a.peer_id)));

/** Why nobody may decide about this access from there, null when they may. access: as stored, or { peer_id, on_server } of one being made */
function wrongPlace(ip, access) {
  const p = access ? peer(access.peer_id) : null;
  if (sameComputer(ip, p)) return 'same_computer';
  const onServer = require('./onServer');
  return p && (access.on_server === 1 || onServer.holds(access)) && !onServer.otherDevice(ip, p.id) ? 'over_vpn' : null;
}
/**
 * Whatever gives Claude in the cloud more (switching it on, a new connection, more to see or to do; longer is a new connection): while Claude
 * Code works on the server itself, this is for another device in the VPN. → as serverAt(), null when it is fine.
 * Ending, taking away and rejecting never ask for this.
 */
const cloudFrom = (ip) => serverAt(ip);
/**
 * Is this the wrong place for what concerns the whole server, because Claude Code works on it, or did until a day ago? → { until: ISO | null }
 * (null: as long as it does), null when it is fine.
 */
function serverAt(ip, now = Date.now()) {
  const onServer = require('./onServer');
  if (store.accesses().some((a) => !isCloud(a) && onServer.holds(a) && onServer.alive(a) && wrongPlace(ip, a))) return { until: null };
  const wrong = onServer.ended(now).filter((x) => sameComputer(ip, peer(x.peerId)) || !onServer.otherDevice(ip, x.peerId));
  return wrong.length ? { until: new Date(Math.max(...wrong.map((x) => x.until))).toISOString() } : null;
}
const KEYS = { create: ['peerId', 'account', 'areas', 'onServer'], change: ['enabled', 'areas', 'webDomain', 'sees'] };
/**
 * What the page asks for, checked and complete: exactly this is confirmed and then stored.
 * id null: a new access. → { id, peerId, account, enabled, areas, asks, was }  asks: needs a confirmation
 */
function plan(id, body, userId) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const known = KEYS[id === null ? 'create' : 'change'];
  for (const k of Object.keys(b)) if (!known.includes(k) && !['confirmation', '_csrf'].includes(k)) throw new McpError('invalid', { field: k });
  if (id === null) {
    if (!licensed()) throw new McpError('license');
    if (typeof b.account !== 'string' || !ACCOUNT_RE.test(b.account) || b.account === 'root') throw new McpError('invalid', { field: 'account' });
    if (peerProblem(peer(b.peerId), userId)) throw new McpError('invalid', { field: 'peerId' });
    if (store.accessFor(b.peerId, b.account)) throw new McpError('exists');
    if (b.onServer !== undefined && typeof b.onServer !== 'boolean') throw new McpError('invalid', { field: 'onServer' });
    // GateControl cannot see it, so the person has to say it: no answer is not a no
    if (b.onServer === undefined && require('./onServer').about(peer(b.peerId)) === 'ask') throw new McpError('on_server_unknown');
    return { id, onServer: b.onServer === true || require('./onServer').is(peer(b.peerId)), peerId: b.peerId, account: b.account, enabled: true, areas: stage.mergeAreas(stage.defaults(), b.areas === undefined ? {} : b.areas), asks: true, was: null };
  }
  const a = store.access(id);
  if (!a || a.revoked_at) throw new McpError('not_found');
  const was = { enabled: a.enabled === 1, areas: areasOf(a), webDomain: a.web_domain || null };
  // off is off: it begins anew with the sign-in of Claude, never with a switch
  if (!isCloud(a) && b.sees !== undefined) throw new McpError('invalid', { field: 'sees' });
  const sees = !isCloud(a) ? {} : { sees: b.sees === undefined ? seesOf(a) : cloud.check(b.sees) };
  if (isCloud(a)) was.sees = seesOf(a);
  if (isCloud(a) && b.webDomain !== undefined) throw new McpError('invalid', { field: 'webDomain' });
  if (isCloud(a) && b.enabled === true && !was.enabled) throw new McpError('invalid', { field: 'enabled' });
  if (b.enabled !== undefined && typeof b.enabled !== 'boolean') throw new McpError('invalid', { field: 'enabled' });
  const next = { enabled: b.enabled === undefined ? was.enabled : b.enabled, areas: isCloud(a) ? cloudPlan(was.areas, b.areas === undefined ? {} : b.areas, sees.sees) : b.areas === undefined ? was.areas : stage.mergeAreas(was.areas, b.areas), webDomain: b.webDomain === undefined ? was.webDomain : require('./web').domainFor(b.webDomain) };
  const asks = (next.enabled && !was.enabled) || stage.looser(was.areas, next.areas) || (next.webDomain !== was.webDomain && next.webDomain !== null);
  const more = isCloud(a) && sees.sees.some((s) => !was.sees.includes(s));
  // it lost what it stands on and is about to go off: loosening it must not give it a new basis
  if (isCloud(a) && (asks || more) && problemOf(a)) throw new McpError('no_access');
  // others may only make it stricter
  if ((asks || more) && a.owner_user_id !== userId) throw new McpError('not_yours');
  return { id, peerId: a.peer_id, account: a.account, ...next, ...sees, asks: asks || more, was };
}
/** What the confirmation is bound to: also what it was before, so that nothing changed in between slips in. */
const purposeOf = (p) => `mcp:access:${store.sha(store.canonical({ id: p.id, peerId: p.peerId, account: p.account, enabled: p.enabled, areas: p.areas, webDomain: p.webDomain || null, was: p.was, ...(p.onServer ? { onServer: true } : {}), ...(p.sees ? { sees: p.sees } : {}) }))}`;

function save(p, userId, now = Date.now()) {
  if (p.id !== null) {
    if (!store.setAccess(p.id, p)) throw new McpError('not_found');
    // what was laid by of an answer may hold what is not allowed any more
    if (p.sees) { store.setSees(p.id, p.sees); require('./parts').drop(p.id); }
    if (p.asks) store.setBasis(p.id, personBasis(userId), computerBasis(peer(p.peerId)));
    return p.id;
  }
  try { return store.addAccess({ ...p, ownerId: userId, personBasis: personBasis(userId), computerBasis: computerBasis(peer(p.peerId)) }, now); } catch (e) { if (/UNIQUE/.test(e.message)) throw new McpError('exists'); throw e; }
}

function view(a, userId) {
  const p = peer(a.peer_id);
  const owner = a.owner_user_id == null ? null : getDb().prepare('SELECT username, display_name FROM users WHERE id = ?').get(a.owner_user_id);
  return {
    id: a.id, kind: isCloud(a) ? 'cloud' : 'computer', ...(isCloud(a) ? { expiresAt: Number.isFinite(new Date(a.expires_at).getTime()) ? new Date(a.expires_at).toISOString() : null, sees: seesOf(a) } : {}), peerId: a.peer_id, computer: p ? p.name : null, account: a.account, enabled: a.enabled === 1, problem: problemOf(a), areas: areasOf(a), renewed: renewed(a), added: added(a), webDomain: a.web_domain || null, onServer: a.on_server === 1, addresses: require('./web').openFor(a.id).map(({ address, endsAt }) => ({ address, endsAt })), braked: a.brake_at ? new Date(a.brake_at).toISOString() : null, ...require('./grants').view(a.id),
    owner: owner ? { name: owner.display_name || owner.username, self: a.owner_user_id === userId } : null,
    createdAt: new Date(a.created_at).toISOString(), lastUsedAt: a.last_used_at ? new Date(a.last_used_at).toISOString() : null,
  };
}

module.exports = { isCloud, addCloud, seesOf, CLOUD_MS, _personBasis: personBasis, _computerBasis: computerBasis, stopped, setStopped, licensed, admin, peer, computers, problemOf, tooNew, areasOf, renewed, sameComputer, wrongPlace, serverAt, cloudFrom, onItsComputer, plan, purposeOf, save, view };
