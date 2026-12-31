'use strict';

// A device in the VPN (peers) and the access of its app (api_tokens) belong together (docs/feature-device-access.md):
// deleted, locked, switched off or ran out, an account disabled — it holds for both.
//
//   resting(token)            its device is switched off or ran out: the access rests (middleware/auth.js, only ALLOWED)
//   endWith(peerIds)          inside the transaction that deletes devices: their accesses end as well
//   revoke(tokenId, …)        an access ends and its device is switched off, unless another access is still on it
//   lock(tokenId, userId, …)  a person locks an own device: every access of theirs on it
//   shut(peer)                off, and never on again with its present keys (peers.new_keys, peers.js freshKeys)
//   back(peer)                set up again after that: new keys, on again
//   personOff / personOn      an account disabled, enabled: its devices, only what this switched off comes back
//   whenDeleted / offWithPerson   a person deleted: the same, for good — whoever gets such a device sets its app up anew
//   ofDisabledAccounts / offOfDisabled   devices still on while their account is disabled
//   withoutDevice()           accesses of apps whose device is gone, from before this
//   accessEnded()             devices an app used that has no access any more, from before this
//   deviceAt(ip)              the device a request comes from, in the VPN
//
// Gateways have an access of their own (gateway_meta), CON10ER has one without a device (installation_id).

const { getDb } = require('../db/connection');
const logger = require('../utils/logger');
const activity = require('./activity');
const settings = require('./settings');

const OFF_BY_ACCESS = 'access'; // peers.off_reason: switched off because its last access ended
const OFF_BY_ACCOUNT = 'account'; // … because the account of its person is disabled; null: by hand, or it ran out
const KNOWN = 'tokens.without_device_known';
const ENDED_KNOWN = 'peers.access_ended_known'; // „Ist in Ordnung“, or its old keys are void: done for good, whatever the log still knows
const ENDED_TOLD = 'peers.access_ended_told';
const RETRY_S = 300;
// How an app learns that the device is off, and that it is on again. 401 on /ping makes the Android app forget its setup.
const ALLOWED = [['GET', /^\/client\/ping$/], ['GET', /^\/client\/peer-info$/], ['POST', /^\/client\/heartbeat$/], ['GET', /^\/client\/policy$/], ['GET', /^\/client\/home-network$/], ['POST', /^\/client\/mcp\/token$/], ['GET', /^\/client\/push$/], ['GET', /^\/client\/update(\/|$)/]];

const marks = (list) => list.map(() => '?').join(',');
const over = (at) => !!at && !(new Date(at) > new Date());
const list = (json) => { try { const v = JSON.parse(json || '[]'); return Array.isArray(v) ? v.filter(Number.isSafeInteger) : []; } catch { return []; } };

function peerOff(peerId) {
  const p = peerId == null ? null : getDb().prepare('SELECT enabled, expires_at FROM peers WHERE id = ?').get(peerId);
  return !!p && (p.enabled !== 1 || over(p.expires_at));
}
/** token: a row of api_tokens, or as tokens.authenticate gives it. */
const resting = (token) => !!token && !token.installation_id && peerOff(token.peer_id);
/** path: below /api/v1, as the app asked for it */
const mayWhileResting = (method, path) => {
  const p = String(path || '').toLowerCase().replace(/^\/api\/v1/, '').replace(/\/+$/, '');
  return ALLOWED.some(([m, re]) => m === (method === 'HEAD' ? 'GET' : method) && re.test(p));
};
/** For a while, not for good: 401 or 403 would make apps drop what they keep (older ones their setup, files for offline, push). */
const refuse = (res, code = 'device_disabled') => res.set('Retry-After', String(RETRY_S)).status(503).json({ ok: false, error: code, code });
/** An app of a disabled account: the same, it goes on once the account is enabled. */
const isApp = (path) => /^\/api\/v1\/client(\/|$)/i.test(path);

const tokensOn = (peerIds) => (peerIds.length ? getDb().prepare(`SELECT id, user_id, peer_id FROM api_tokens WHERE installation_id IS NULL AND peer_id IN (${marks(peerIds)})`).all(...peerIds) : []);
const tokens = () => require('./tokens');
const peers = () => require('./peers');

/** Codes for the device that are not used yet, also one that is being redeemed this moment (clientEnrollment.js asks for revoked_at). */
const dropCodes = (peerIds) => {
  if (!peerIds.length) return;
  getDb().prepare(`UPDATE client_enrollment_codes SET revoked_at = ? WHERE token_id IS NULL AND consumed_at IS NOT NULL AND revoked_at IS NULL AND peer_id IN (${marks(peerIds)})`).run(Date.now(), ...peerIds);
  getDb().prepare(`DELETE FROM client_enrollment_codes WHERE consumed_at IS NULL AND peer_id IN (${marks(peerIds)})`).run(...peerIds);
};

/** → what they could reach, for deviceGrants.settle(): whoever gets the address of a deleted device does not get that */
function endWith(peerIds) {
  const ids = peerIds.map(Number);
  dropCodes(ids);
  for (const t of tokensOn(ids)) tokens().revoke(t.id, null, { source: 'system' });
  return require('./deviceGrants').drop(ids);
}

/** Off, and never on again with the keys it has. → was it on? */
async function shut(peerId, { by = null } = {}) {
  const p = getDb().prepare('SELECT id, enabled FROM peers WHERE id = ?').get(peerId);
  if (!p) return false;
  dropCodes([p.id]);
  // first of all, and also when it was off already: whatever happens next, nothing switches it on as it was
  getDb().prepare('UPDATE peers SET new_keys = 1, off_reason = CASE WHEN enabled = 1 THEN off_reason ELSE ? END WHERE id = ?').run(OFF_BY_ACCESS, p.id);
  if (p.enabled !== 1) return false;
  await peers().toggle(p.id, { by, reason: OFF_BY_ACCESS });
  return true;
}
/** The device goes off when no access is on it any more. → was it switched off? */
async function offIfAlone(peerId, { by = null } = {}) {
  const p = peerId == null ? null : getDb().prepare('SELECT id, peer_type FROM peers WHERE id = ?').get(peerId);
  return !p || p.peer_type === 'gateway' || tokensOn([p.id]).length ? false : shut(p.id, { by });
}

async function revoke(tokenId, ip, { by = null, source = 'admin' } = {}) {
  const t = getDb().prepare('SELECT peer_id FROM api_tokens WHERE id = ?').get(tokenId);
  tokens().revoke(tokenId, ip, { source });
  return { device_off: t ? await offIfAlone(t.peer_id, { by }) : false };
}

async function lock(tokenId, userId, ip) {
  const t = getDb().prepare('SELECT id, peer_id FROM api_tokens WHERE id = ? AND user_id = ?').get(tokenId, userId);
  if (!t) return null;
  const all = t.peer_id == null ? [t] : tokensOn([t.peer_id]).filter((x) => x.user_id === userId);
  for (const x of all) tokens().revoke(x.id, ip, { source: 'user' });
  return { device_off: await offIfAlone(t.peer_id, { by: userId }) };
}

/** Set up anew: with keys nobody else has. On again, when it was off only because its access had ended. → off by hand? */
async function back(peerId) {
  await peers().freshKeys([peerId]);
  const p = getDb().prepare('SELECT id, enabled, off_reason FROM peers WHERE id = ?').get(peerId);
  // locked again while the keys were made: the new access is gone as well
  if (!p || p.enabled === 1 || p.off_reason !== OFF_BY_ACCESS || !tokensOn([p.id]).length) return !!p && p.enabled !== 1;
  await peers().toggle(p.id);
  return false;
}

/** Asked again after a wait, before something is handed out: does the access still count? → null | 'ended' | 'account_disabled' */
function gone(tokenId) {
  const t = tokens().getById(tokenId);
  if (!t) return 'ended';
  return t.user_id && !require('./users').isEnabled(t.user_id) ? 'account_disabled' : null;
}

/** The devices of a person: theirs, and those one of their accesses is on — but not one another person uses as well. */
function devicesOf(userId) {
  return getDb().prepare(`SELECT p.id, p.enabled, p.expires_at FROM peers p WHERE p.peer_type <> 'gateway'
    AND (p.user_id = @u OR EXISTS (SELECT 1 FROM api_tokens t WHERE t.peer_id = p.id AND t.user_id = @u))
    AND NOT EXISTS (SELECT 1 FROM api_tokens t JOIN users o ON o.id = t.user_id WHERE t.peer_id = p.id AND t.user_id <> @u AND o.enabled = 1)
    AND NOT EXISTS (SELECT 1 FROM users o WHERE o.id = p.user_id AND o.id <> @u AND o.enabled = 1)`).all({ u: userId });
}
async function personOff(userId, { by = null } = {}) {
  const ids = devicesOf(userId).filter((p) => p.enabled === 1).map((p) => p.id);
  if (ids.length) await peers().batch('disable', ids, { by, reason: OFF_BY_ACCOUNT });
  return ids.length;
}
/**
 * What a disabled account switched off, also one of somebody who uses it together with this person. Not: switched by hand since,
 * ran out, or its access ended. → { on, left } — left: not on again, because the licence allows no more devices
 */
async function personOn(userId, { by = null } = {}) {
  let ids = getDb().prepare(`SELECT p.id, p.expires_at FROM peers p WHERE p.enabled = 0 AND p.off_reason = ? AND p.new_keys = 0
    AND (p.user_id = ? OR EXISTS (SELECT 1 FROM api_tokens t WHERE t.peer_id = p.id AND t.user_id = ?)) ORDER BY p.id`).all(OFF_BY_ACCOUNT, userId, userId).filter((p) => !over(p.expires_at)).map((p) => p.id);
  const limit = require('./license').getFeatureLimit('vpn_peers');
  const room = limit === -1 ? ids.length : Math.max(0, limit - getDb().prepare('SELECT COUNT(*) AS n FROM peers WHERE enabled = 1').get().n);
  const left = Math.max(0, ids.length - room);
  ids = ids.slice(0, room);
  if (ids.length) await peers().batch('enable', ids, { by });
  // what the licence had switched off and would have given back meanwhile
  await require('./license').enforceLimits({ restoreOnly: true });
  return { on: ids.length, left };
}

/** A web address that leads to the device, whatever way */
function addressesOf(peerId) {
  const p = getDb().prepare('SELECT allowed_ips FROM peers WHERE id = ?').get(peerId);
  const ip = p ? String(p.allowed_ips).split(',')[0].split('/')[0].trim() : null;
  const has = (json) => { try { const l = JSON.parse(json); return Array.isArray(l) && l.some((t) => t && (t.peer_id === peerId || t.ip === ip)); } catch { return false; } };
  return getDb().prepare('SELECT id, peer_id, target_ip, target_peer_id, backends FROM routes WHERE enabled = 1').all()
    .filter((r) => r.peer_id === peerId || r.target_peer_id === peerId || (ip && r.target_ip === ip) || has(r.backends)).length;
}
/** What becomes of the devices when a person is deleted: → { off, stay, gateways }, each [{ id, name, ip, addresses, claude }] */
function whenDeleted(userId) {
  const about = (id) => {
    const p = getDb().prepare('SELECT id, name, allowed_ips, enabled FROM peers WHERE id = ?').get(id);
    return { id: p.id, name: p.name, ip: String(p.allowed_ips || '').split('/')[0], on: p.enabled === 1, addresses: addressesOf(id), reaches: require('./deviceGrants').grantsOf(id), claude: !!getDb().prepare('SELECT 1 FROM mcp_accesses WHERE peer_id = ? AND revoked_at IS NULL').get(id) };
  };
  const off = devicesOf(userId).map((p) => p.id);
  const own = getDb().prepare('SELECT id, peer_type FROM peers WHERE user_id = ? ORDER BY name').all(userId);
  return {
    off: off.map(about).sort((a, b) => a.name.localeCompare(b.name)),
    stay: own.filter((p) => p.peer_type !== 'gateway' && !off.includes(p.id)).map((p) => about(p.id)),
    gateways: own.filter((p) => p.peer_type === 'gateway').map((p) => about(p.id)),
  };
}
/** Inside the transaction that deletes the person: off, and no access on them any more. → ids of the ended accesses */
function offWithPerson(userId, peerIds) {
  const gone = getDb().prepare(`SELECT id FROM api_tokens WHERE user_id = ?${peerIds.length ? ` OR (installation_id IS NULL AND peer_id IN (${marks(peerIds)}))` : ''}`).all(userId, ...peerIds).map((t) => t.id);
  if (gone.length) getDb().prepare(`DELETE FROM api_tokens WHERE id IN (${marks(gone)})`).run(...gone);
  if (peerIds.length) getDb().prepare(`UPDATE peers SET off_reason = CASE WHEN enabled = 1 OR off_reason = '${OFF_BY_ACCOUNT}' THEN '${OFF_BY_ACCESS}' ELSE off_reason END, enabled = 0, new_keys = 1, updated_at = datetime('now') WHERE id IN (${marks(peerIds)})`).run(...peerIds);
  dropCodes(peerIds);
  return gone;
}

/**
 * Inside the transaction that gives devices to a person: the accesses everybody else has on them end (also those of nobody, not
 * those of the household account), and a device without any is off, as in shut(). → { ended, after }: after() is everything
 * that is not in the database; whatever fails there, nobody has an access any more
 */
function endOthers(peerIds, userId) {
  const none = { ended: [], after: async () => {} };
  if (!peerIds.length) return none;
  const ended = getDb().prepare(`SELECT t.* FROM api_tokens t LEFT JOIN users u ON u.id = t.user_id WHERE t.installation_id IS NULL AND t.peer_id IN (${marks(peerIds)}) AND (t.user_id IS NULL OR t.user_id <> ?) AND u.system_account IS NULL`).all(...peerIds, userId);
  if (!ended.length) return none;
  const each = (what, fn) => { try { return fn(); } catch (err) { logger.warn({ err: err.message }, `accesses ended with the owner of a device: ${what}`); return null; } };
  const devices = each('devices of plugins', () => require('./plugins/devices').entriesFor({ tokenIds: ended.map((t) => t.id) }, 'revoked')) || [];
  getDb().prepare(`DELETE FROM api_tokens WHERE id IN (${marks(ended)})`).run(...ended.map((t) => t.id));
  const off = [...new Set(ended.map((t) => t.peer_id))].filter((id) => !tokensOn([id]).length);
  const on = off.filter((id) => getDb().prepare('SELECT 1 FROM peers WHERE id = ? AND enabled = 1').get(id));
  const left = peers().leaving(on);
  if (off.length) getDb().prepare(`UPDATE peers SET new_keys = 1, off_reason = '${OFF_BY_ACCESS}', enabled = 0, updated_at = datetime('now') WHERE id IN (${marks(off)})`).run(...off);
  dropCodes(off);
  return { ended, after: async () => {
    for (const t of ended) {
      each('push', () => require('./notify').onTokenRevoked(t.id));
      each('remote sessions', () => require('./remote/revoke').token(t.id));
      each('log', () => activity.log('token_deleted', `API token "${t.name}" revoked`, { source: 'admin', severity: 'warning', details: { tokenId: t.id, userId: t.user_id || null, peerId: t.peer_id } }));
    }
    if (devices.length) each('plugins', () => require('./plugins/devices').announce({ removed: devices }));
    await left().catch((err) => logger.warn({ err: err.message, peerIds: on }, 'devices are off, but the VPN did not take it over yet'));
  } };
}

/** Devices still on while the account of their person is disabled: from before this, or switched on by hand. Nothing ends by itself. */
function ofDisabledAccounts() {
  const out = new Map();
  for (const u of getDb().prepare('SELECT id, username, display_name FROM users WHERE enabled = 0 ORDER BY id').all()) {
    for (const p of devicesOf(u.id)) if (p.enabled === 1 && !over(p.expires_at) && !out.has(p.id)) out.set(p.id, { id: p.id, name: getDb().prepare('SELECT name FROM peers WHERE id = ?').get(p.id).name, user_id: u.id, user: u.display_name || u.username });
  }
  return [...out.values()];
}
/** Devices nothing switches on by itself: their person is disabled. → ids */
const waitingForPerson = () => [...new Set(getDb().prepare('SELECT id FROM users WHERE enabled = 0').all().flatMap((u) => devicesOf(u.id).map((p) => p.id)))];
/** One of them off; it comes back with the account. → false: it is none of them */
async function offOfDisabled(peerId, { by = null } = {}) {
  const d = ofDisabledAccounts().find((x) => x.id === peerId);
  if (!d) return false;
  await peers().batch('disable', [d.id], { by, reason: OFF_BY_ACCOUNT });
  return true;
}

/** Used by an app before, on no device now. Not: an access that waits for its first device, or one of a script. */
function withoutDevice() {
  const known = new Set(list(settings.get(KNOWN, '[]')));
  return getDb().prepare('SELECT * FROM api_tokens WHERE peer_id IS NULL AND installation_id IS NULL ORDER BY last_used_at IS NULL, last_used_at DESC, id').all()
    .filter((t) => { if (t.enrolled === 1) return true; const s = (() => { try { return JSON.parse(t.scopes); } catch { return []; } })(); return !!t.last_used_at && s.length > 0 && s.every((x) => /^client(:|$)/.test(x)); })
    .filter((t) => !known.has(t.id))
    .map((t) => ({ id: t.id, name: t.name, user_id: t.user_id, created_at: t.created_at, last_used_at: t.last_used_at }));
}
/** „Ist in Ordnung“: not in the list any more */
function keep(tokenId) {
  const known = list(settings.get(KNOWN, '[]')).filter((id) => getDb().prepare('SELECT 1 FROM api_tokens WHERE id = ?').get(id));
  settings.set(KNOWN, JSON.stringify([...new Set([...known, Number(tokenId)])]));
}
/**
 * Devices an app used, whose access was locked or revoked before that ended the VPN as well: still in it, or off with keys that
 * would let them in again. Known by the log, or by the version the app had reported. Never by itself: one may be used on
 * purpose with a file for WireGuard since then. → { devices: [{ id, name, user, on, ended_at }], plain }
 * plain: how many never had an app as far as GateControl knows — nothing special about them
 */
function accessEnded() {
  const known = new Set(list(settings.get(ENDED_KNOWN, '[]')));
  const last = (types) => new Map(getDb().prepare(`SELECT json_extract(details, '$.peerId') AS id, MAX(created_at) AS at FROM activity_log WHERE event_type IN (${marks(types)}) AND json_valid(details) AND json_extract(details, '$.peerId') IS NOT NULL GROUP BY 1`).all(...types).map((x) => [x.id, x.at]));
  const [ended, used] = [last(['token_deleted']), last(['client_enrollment_redeemed', 'client_registered'])];
  const rows = getDb().prepare(`SELECT p.id, p.name, p.enabled, p.expires_at, p.client_version, p.keys_rotated_at, COALESCE(NULLIF(u.display_name, ''), u.username) AS user FROM peers p LEFT JOIN users u ON u.id = p.user_id
    WHERE p.peer_type <> 'gateway' AND p.new_keys = 0 AND COALESCE(p.off_reason, '') NOT IN ('${OFF_BY_ACCOUNT}', 'directory')
    AND NOT EXISTS (SELECT 1 FROM api_tokens t WHERE t.peer_id = p.id) ORDER BY p.enabled DESC, p.name COLLATE NOCASE`).all();
  const app = (p) => ended.has(p.id) || used.has(p.id) || !!p.client_version;
  // new keys since: whoever had the old ones is out
  const renewed = (p) => ended.has(p.id) && p.keys_rotated_at && p.keys_rotated_at > ended.get(p.id);
  return {
    devices: rows.filter((p) => app(p) && !renewed(p) && !known.has(p.id)).map((p) => ({ id: p.id, name: p.name, user: p.user, on: p.enabled === 1 && !over(p.expires_at), ended_at: ended.get(p.id) || null })),
    plain: rows.filter((p) => !app(p) && p.enabled === 1).length,
  };
}
const isEnded = (peerId) => accessEnded().devices.some((d) => d.id === peerId);
/** One of them out, for good with its present keys. → false: it is none of them */
async function offOfEnded(peerId, { by = null } = {}) {
  if (!isEnded(peerId)) return false;
  await shut(peerId, { by });
  return true;
}
function keepEnded(peerId) {
  if (!isEnded(peerId)) return false;
  endedDone([peerId]);
  return true;
}
/** Not one of them any more. Also said by peers.js freshKeys and by a backup (names there, for the numbers are new). */
function endedDone(ids) {
  const known = list(settings.get(ENDED_KNOWN, '[]')).filter((id) => getDb().prepare('SELECT 1 FROM peers WHERE id = ?').get(id));
  settings.set(ENDED_KNOWN, JSON.stringify([...new Set([...known, ...ids])]));
}
const isEndedDone = (peerId) => list(settings.get(ENDED_KNOWN, '[]')).includes(peerId);
/** At the start and after a backup was put in: each of them is told once. Never throws. */
function reportEnded() {
  try {
    const now = accessEnded().devices.map((d) => d.id);
    const told = list(settings.get(ENDED_TOLD, '[]'));
    const fresh = now.filter((id) => !told.includes(id)).length;
    if (fresh) activity.log('devices_access_ended', `${fresh} device(s) whose app access has ended may still get into the VPN: see Users`, { source: 'system', severity: 'warning', details: { count: fresh } });
    if (JSON.stringify(now) !== JSON.stringify(told)) settings.set(ENDED_TOLD, JSON.stringify(now));
  } catch (err) { logger.warn({ err: err.message }, 'devices whose access ended not looked at'); }
}

/** At the start: said once in the log. Nothing is ended by this. Never throws. */
function report() {
  try {
    if (settings.get(KNOWN, null) !== null) return;
    settings.set(KNOWN, '[]');
    const n = withoutDevice().length;
    if (n) activity.log('tokens_without_device', `${n} access(es) of apps are on no device any more: see Users, "Accesses without a device"`, { source: 'system', severity: 'warning', details: { count: n } });
  } catch (err) { logger.warn({ err: err.message }, 'accesses without a device not looked at'); }
}

function deviceAt(ip) {
  const plain = String(ip || '').replace(/^::ffff:/i, '').toLowerCase();
  if (!plain) return null;
  const row = getDb().prepare("SELECT id FROM peers WHERE ',' || REPLACE(LOWER(allowed_ips), ' ', '') || ',' LIKE '%,' || ? || '/%' OR LOWER(allowed_ips) = ?").get(plain.replace(/[%_]/g, ''), plain);
  return row ? row.id : null;
}

module.exports = { resting, mayWhileResting, refuse, isApp, endWith, offIfAlone, shut, gone, revoke, lock, back, devicesOf, whenDeleted, offWithPerson, personOff, personOn, endOthers, ofDisabledAccounts, offOfDisabled, waitingForPerson, withoutDevice, keep, report, accessEnded, offOfEnded, keepEnded, endedDone, isEndedDone, reportEnded, deviceAt, KNOWN };
