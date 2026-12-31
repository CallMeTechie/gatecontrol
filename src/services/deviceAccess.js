'use strict';

// A device in the VPN (peers) and the access of its app (api_tokens) belong together (docs/feature-device-access.md):
// deleted, locked, switched off or ran out, an account disabled — it holds for both.
//
//   resting(token)            its device is switched off or ran out: the access rests (middleware/auth.js, only ALLOWED)
//   endWith(peerIds)          inside the transaction that deletes devices: their accesses end as well
//   revoke(tokenId, …)        an access ends and its device is switched off, unless another access is still on it
//   lock(tokenId, userId, …)  a person locks an own device: every access of theirs on it
//   back(peer)                set up again after that: on again
//   personOff / personOn      an account disabled, enabled: its devices, only what this switched off comes back
//   whenDeleted / offWithPerson   a person deleted: the same, for good — whoever gets such a device sets its app up anew
//   withoutDevice()           accesses of apps whose device is gone, from before this
//   deviceAt(ip)              the device a request comes from, in the VPN
//
// Gateways have an access of their own (gateway_meta), CON10ER has one without a device (installation_id).

const { getDb } = require('../db/connection');
const logger = require('../utils/logger');
const activity = require('./activity');
const settings = require('./settings');

const OFF_BY_ACCESS = 'access';
const KNOWN = 'tokens.without_device_known';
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

/** Codes not used yet that would let the device in again */
const dropCodes = (peerIds) => { if (peerIds.length) getDb().prepare(`DELETE FROM client_enrollment_codes WHERE consumed_at IS NULL AND peer_id IN (${marks(peerIds)})`).run(...peerIds); };

function endWith(peerIds) {
  const ids = peerIds.map(Number);
  dropCodes(ids);
  for (const t of tokensOn(ids)) tokens().revoke(t.id, null, { source: 'system' });
}

/** The device goes off when no access is on it any more. → was it switched off? */
async function offIfAlone(peerId, { by = null } = {}) {
  const p = peerId == null ? null : getDb().prepare('SELECT id, enabled, peer_type FROM peers WHERE id = ?').get(peerId);
  if (!p || p.peer_type === 'gateway' || tokensOn([p.id]).length) return false;
  dropCodes([p.id]);
  if (p.enabled !== 1) return false;
  await peers().toggle(p.id, { by });
  getDb().prepare('UPDATE peers SET off_reason = ? WHERE id = ? AND enabled = 0').run(OFF_BY_ACCESS, p.id);
  return true;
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

async function back(peerId) {
  const p = getDb().prepare('SELECT id, enabled, off_reason FROM peers WHERE id = ?').get(peerId);
  if (p && p.enabled !== 1 && p.off_reason === OFF_BY_ACCESS) await peers().toggle(p.id);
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
  const known = list((getDb().prepare('SELECT disabled_peer_ids AS j FROM users WHERE id = ?').get(userId) || {}).j);
  // written down first: whatever happens next, it is known what to switch on again
  getDb().prepare('UPDATE users SET disabled_peer_ids = ? WHERE id = ?').run(JSON.stringify([...new Set([...known, ...ids])]), userId);
  if (ids.length) await peers().batch('disable', ids, { by });
  return ids.length;
}
/** → { on, left } — left: not on again, because the licence allows no more devices */
async function personOn(userId, { by = null } = {}) {
  const known = list((getDb().prepare('SELECT disabled_peer_ids AS j FROM users WHERE id = ?').get(userId) || {}).j);
  let ids = devicesOf(userId).filter((p) => p.enabled !== 1 && !over(p.expires_at) && known.includes(p.id)).map((p) => p.id);
  const limit = require('./license').getFeatureLimit('vpn_peers');
  const room = limit === -1 ? ids.length : Math.max(0, limit - getDb().prepare('SELECT COUNT(*) AS n FROM peers WHERE enabled = 1').get().n);
  const left = Math.max(0, ids.length - room);
  ids = ids.slice(0, room);
  if (ids.length) await peers().batch('enable', ids, { by });
  getDb().prepare('UPDATE users SET disabled_peer_ids = NULL WHERE id = ?').run(userId);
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
    return { id: p.id, name: p.name, ip: String(p.allowed_ips || '').split('/')[0], on: p.enabled === 1, addresses: addressesOf(id), claude: !!getDb().prepare('SELECT 1 FROM mcp_accesses WHERE peer_id = ? AND revoked_at IS NULL').get(id) };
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
  if (peerIds.length) getDb().prepare(`UPDATE peers SET enabled = 0, off_reason = ?, updated_at = datetime('now') WHERE id IN (${marks(peerIds)})`).run(OFF_BY_ACCESS, ...peerIds);
  dropCodes(peerIds);
  return gone;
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

module.exports = { resting, mayWhileResting, refuse, isApp, endWith, offIfAlone, revoke, lock, back, devicesOf, whenDeleted, offWithPerson, personOff, personOn, withoutDevice, keep, report, deviceAt, KNOWN };
