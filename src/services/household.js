'use strict';

/**
 * Household devices (docs/feature-household-devices.md): a GateControl TV
 * belongs to nobody. Its device token and its VPN peer belong to the
 * household account; the core hands such a device only what a plugin
 * declares for household devices (plugin.json `app.household`), whatever the
 * device asks for — a direct API call gets the same 403 as the app.
 *
 *   household account   users.system_account = 'household': role 'user', no
 *                       password, no web login, no app sign-in, no portal
 *                       owner, never in the people lists of plugins; made
 *                       once (ensureAccount). Disabling it in the database
 *                       stops every household device (like any account).
 *   device role         api_tokens.device_role 'personal' | 'household';
 *                       set_up_by: who paired it (display, log — never a
 *                       right); device_role_pinned: an administrator chose it
 *   setting             household.tv ('1' default): GateControl TVs become
 *                       household devices — at the start (atStart), when a
 *                       personal TV token shows up (adoptOnRequest) and when a
 *                       TV is paired (clientEnrollment, clientPairing). Off:
 *                       new TVs stay devices of the person who pairs them
 *                       (the way out for someone living alone); the
 *                       administrator turns single TVs back (makePersonal).
 *   scopes              client (+ client:dns when the token had it) — never
 *                       client:services, client:traffic, client:rdp
 *
 * What a household device may use at all (clientPathAllowed): the VPN, its
 * policy and diagnosis, the notification stream of the device, quick actions
 * / tiles / plugins (each filtered by app.household). Profile, portal link,
 * remote access, RDP, location, services: 403 household_not_allowed.
 */

const { getDb } = require('../db/connection');
const settings = require('./settings');
const activity = require('./activity');
const logger = require('../utils/logger');

const KIND = 'household';
const SETTING_TV = 'household.tv';
const SCOPES = ['client', 'client:dns'];
const TV_PLATFORM = 'android-tv';
const NOT_ALLOWED = Object.freeze({ ok: false, code: 'household_not_allowed', error: 'household_not_allowed' });

function db() { return getDb(); }

function isTv(v) { return String(v || '').trim().toLowerCase() === TV_PLATFORM; }

// ─── Setting ───────────────────────────────────────────────────────────

/** GateControl TVs as household devices (default on). */
function tvEnabled() { return settings.get(SETTING_TV, '1') !== '0'; }

function setTvEnabled(on, { actorId = null, ip = null } = {}) {
  const before = tvEnabled();
  settings.set(SETTING_TV, on ? '1' : '0');
  if (before !== !!on) {
    activity.log('household_tv_setting', on ? 'GateControl TVs are household devices' : 'GateControl TVs are personal devices of the person who pairs them',
      { source: 'admin', ipAddress: ip, severity: 'warning', details: { enabled: !!on, actorId } });
  }
  return { enabled: tvEnabled(), converted: on && !before ? convertAll({ reason: 'setting', actorId, ip }) : 0 };
}

// ─── The household account ─────────────────────────────────────────────

function accountRow() {
  return db().prepare('SELECT * FROM users WHERE system_account = ? ORDER BY id LIMIT 1').get(KIND) || null;
}

/** The household account's id, or null when there is none (yet). */
function accountId() {
  const r = accountRow();
  return r ? r.id : null;
}

/** Is `userId` a system account (the household account)? */
function isAccount(userId) {
  if (userId == null) return false;
  const r = db().prepare('SELECT system_account FROM users WHERE id = ?').get(userId);
  return !!(r && r.system_account);
}

/** The household account — made the first time it is needed. → id */
function ensureAccount() {
  const have = accountRow();
  if (have) return have.id;
  const lang = require('./users').defaultLanguage();
  const name = lang === 'en' ? 'Household' : 'Haushalt';
  let username = 'household';
  for (let i = 2; db().prepare('SELECT 1 FROM users WHERE username = ?').get(username); i++) username = `household-${i}`;
  const id = Number(db().prepare(`INSERT INTO users (username, password_hash, display_name, role, language, enabled,
      self_service_enabled, self_enroll_enabled, location_sharing, system_account)
    VALUES (?, '!', ?, 'user', ?, 1, 0, 0, 0, ?)`).run(username, name, lang, KIND).lastInsertRowid);
  activity.log('household_account_created', `Household account "${name}" created`, { source: 'system', severity: 'info', details: { userId: id } });
  return id;
}

// ─── Device role ───────────────────────────────────────────────────────

function tokenRow(tokenId) {
  return db().prepare('SELECT * FROM api_tokens WHERE id = ?').get(tokenId) || null;
}

/** Is this token row (api_tokens or tokens.formatToken) a household device? */
function isHouseholdToken(t) {
  return !!t && t.device_role === KIND;
}

function scopesOf(raw) {
  try { const v = typeof raw === 'string' ? JSON.parse(raw) : raw; return Array.isArray(v) ? v : []; } catch { return []; }
}

function nameOf(userId) {
  if (userId == null) return null;
  const u = db().prepare('SELECT username, display_name FROM users WHERE id = ?').get(userId);
  return u ? (u.display_name || u.username) : null;
}

/**
 * The token ids of the GateControl TVs that are still personal devices:
 * a live app token (scope client, not expired, not pinned by an
 * administrator) whose device said it is a TV — its peer, its push stream or
 * the setup code it was enrolled with.
 */
function personalTvTokenIds() {
  const nowIso = new Date().toISOString();
  const rows = db().prepare(`SELECT t.id, t.scopes, t.expires_at FROM api_tokens t
      LEFT JOIN peers p ON p.id = t.peer_id
      LEFT JOIN notify_device_prefs dp ON dp.token_id = t.id
    WHERE t.device_role <> ? AND t.device_role_pinned = 0 AND t.user_id IS NOT NULL
      AND (lower(COALESCE(p.client_product, '')) = ? OR lower(COALESCE(p.client_platform, '')) = ?
        OR lower(COALESCE(dp.platform, '')) = ? OR lower(COALESCE(dp.client_type, '')) = ?
        OR EXISTS (SELECT 1 FROM client_enrollment_codes c WHERE c.token_id = t.id AND lower(COALESCE(c.redeemed_platform, '')) = ?))
    ORDER BY t.id`).all(KIND, TV_PLATFORM, TV_PLATFORM, TV_PLATFORM, TV_PLATFORM, TV_PLATFORM);
  return rows.filter((r) => (!r.expires_at || r.expires_at > nowIso) && scopesOf(r.scopes).includes('client')).map((r) => r.id);
}

function deviceHooks() { return require('./plugins/devices'); }

/** Push deliveries, open stream: nothing of the person stays on the device. */
function forgetDeliveries(tokenId) {
  try { db().prepare('DELETE FROM notification_deliveries WHERE token_id = ?').run(tokenId); } catch (err) { logger.debug({ err: err.message }, 'household: deliveries not removed'); }
  try { require('./notify/stream').closeToken(tokenId, 'household'); } catch { /* no stream */ }
}

/**
 * Make a token a household device: owner and peer owner → the household
 * account, set_up_by → the former owner, scopes → client (+ client:dns),
 * its queued pushes go, its open push stream closes (the app reconnects as
 * the household device). reason: 'start' | 'request' | 'pairing' | 'setting'
 * | 'admin'. `pin` (an administrator's choice) keeps the role from then on.
 * Returns true when something changed.
 */
function convert(tokenId, { reason = 'start', actorId = null, ip = null, pin = false } = {}) {
  const t = tokenRow(tokenId);
  if (!t) return false;
  if (isHouseholdToken(t)) {
    if (pin && t.device_role_pinned !== 1) db().prepare('UPDATE api_tokens SET device_role_pinned = 1 WHERE id = ?').run(t.id);
    return false;
  }
  const hh = ensureAccount();
  const formerOwner = t.user_id;
  const scopes = SCOPES.filter((s) => s === 'client' || scopesOf(t.scopes).includes(s));
  const before = formerOwner != null && formerOwner !== hh ? deviceHooks().entriesFor({ tokenIds: [t.id] }, 'owner_changed') : [];
  db().transaction(() => {
    db().prepare(`UPDATE api_tokens SET device_role = ?, set_up_by = COALESCE(?, set_up_by), user_id = ?, scopes = ?, device_role_pinned = ?,
        device_usage = 'single' WHERE id = ?`)
      .run(KIND, formerOwner === hh ? null : formerOwner, hh, JSON.stringify(scopes), pin ? 1 : 0, t.id);
    if (t.peer_id != null) require('./deviceGrants').assign([t.peer_id], hh);
    db().prepare('DELETE FROM device_users WHERE token_id = ?').run(t.id);
  })();
  require('./remote/revoke').token(t.id, 'token_changed'); // what the one before had open remotely
  forgetDeliveries(t.id);
  try { deviceHooks().announce({ removed: before, added: deviceHooks().entriesFor({ tokenIds: [t.id] }, 'owner_changed') }); } catch { /* best-effort */ }
  const who = nameOf(formerOwner);
  // token_updated: the access lists of routes restricted to people follow (groupAccess.DEVICE_EVENTS)
  activity.log('token_updated', `Device "${t.name}"${who ? ` of "${who}"` : ''} is now a household device`, {
    source: actorId != null ? 'admin' : 'system', ipAddress: ip, severity: 'warning',
    details: { tokenId: t.id, userId: hh, previousUserId: formerOwner, actorId, changes: ['household'], reason },
  });
  if (formerOwner != null && formerOwner !== hh && reason !== 'pairing') tellOwner(formerOwner, t.name);
  try { require('./notify/control').policyChanged({ tokenIds: [t.id] }); } catch { /* best-effort */ }
  return true;
}

/** Every personal TV → household device. → count */
function convertAll({ reason = 'start', actorId = null, ip = null } = {}) {
  let n = 0;
  for (const id of personalTvTokenIds()) {
    try { if (convert(id, { reason, actorId, ip })) n++; } catch (err) { logger.warn({ err: err.message, tokenId: id }, 'household: converting a TV failed'); }
  }
  return n;
}

/**
 * An administrator gives a household device back to the person who paired
 * it (or to `userId`): personal again, the app scopes of that person's role,
 * pinned — the automatic conversion never takes it again.
 * Throws Error with .code not_found | not_household | no_owner | owner_disabled.
 */
function makePersonal(tokenId, { userId = null, actorId = null, ip = null } = {}) {
  const t = tokenRow(tokenId);
  if (!t) throw Object.assign(new Error('not_found'), { code: 'not_found' });
  if (!isHouseholdToken(t)) throw Object.assign(new Error('not_household'), { code: 'not_household' });
  const ownerId = userId != null ? Number(userId) : t.set_up_by;
  const users = require('./users');
  const owner = ownerId != null ? users.getById(ownerId) : null;
  if (!owner || owner.system_account) throw Object.assign(new Error('no_owner'), { code: 'no_owner' });
  if (owner.enabled !== 1) throw Object.assign(new Error('owner_disabled'), { code: 'owner_disabled' });
  const scopes = users.filterScopesForRole(require('./clientEnrollment').DEFAULT_SCOPES, owner.role);
  const before = deviceHooks().entriesFor({ tokenIds: [t.id] }, 'owner_changed');
  let lost = [];
  db().transaction(() => {
    db().prepare("UPDATE api_tokens SET device_role = 'personal', user_id = ?, scopes = ?, device_role_pinned = 1 WHERE id = ?")
      .run(owner.id, JSON.stringify(scopes), t.id);
    if (t.peer_id != null) lost = require('./deviceGrants').assign([t.peer_id], owner.id);
  })();
  require('./remote/revoke').token(t.id, 'token_changed'); // what the one before had open remotely
  require('./deviceGrants').settle(lost, { by: actorId }).catch((err) => logger.warn({ err: err.message }, 'household: grants of a device not settled'));
  forgetDeliveries(t.id);
  try { deviceHooks().announce({ removed: before, added: deviceHooks().entriesFor({ tokenIds: [t.id] }, 'owner_changed') }); } catch { /* best-effort */ }
  activity.log('token_updated', `Household device "${t.name}" is now a personal device of "${owner.display_name || owner.username}"`, {
    source: 'admin', ipAddress: ip, severity: 'warning',
    details: { tokenId: t.id, userId: owner.id, previousUserId: t.user_id, actorId, changes: ['personal'] },
  });
  try { require('./notify/control').policyChanged({ tokenIds: [t.id] }); } catch { /* best-effort */ }
  return listItem(tokenRow(t.id));
}

/** An administrator makes a personal TV (or any app token) a household device again — pinned. */
function makeHousehold(tokenId, { actorId = null, ip = null } = {}) {
  const t = tokenRow(tokenId);
  if (!t) throw Object.assign(new Error('not_found'), { code: 'not_found' });
  if (!scopesOf(t.scopes).includes('client')) throw Object.assign(new Error('not_app'), { code: 'not_app' });
  convert(t.id, { reason: 'admin', actorId, ip, pin: true });
  return listItem(tokenRow(t.id));
}

/** The former owner gets one message on their own devices (never on the TV). */
function tellOwner(userId, deviceName) {
  try {
    const text = require('./notify/text');
    const hub = require('./notify/hub');
    const lang = text.userLang(userId);
    hub.publish({
      eventId: 'household', eventType: null, topic: 'admin_notice', source: 'system', priority: 'normal',
      title: text.t(lang, 'push.household.title'), body: text.t(lang, 'push.household.body', { name: deviceName }),
      data: { route: 'inbox' }, collapseKey: null, target: { type: 'users', ids: [userId] },
    }, { rule: null, route: { users: [userId] } });
  } catch (err) { logger.debug({ err: err.message }, 'household: owner not told'); }
}

// ─── Requests ──────────────────────────────────────────────────────────

/**
 * Express middleware after requireAuth on every /api/v1/client mount (client
 * router, plugins, push stream): a personal app token that sends the
 * platform of GateControl TV becomes a household device right away (setting
 * on, not pinned) — and this request already goes on as that household
 * device (owner, scopes and role read back from the database, never from
 * the request).
 */
function adoptOnRequest(req, res, next) {
  if (req.tokenAuth && req.tokenDeviceRole !== KIND && isTv(req.headers && req.headers['x-client-platform']) && tvEnabled()) {
    const t = tokenRow(req.tokenId);
    if (t && t.device_role !== KIND && t.device_role_pinned !== 1 && t.user_id != null && scopesOf(t.scopes).includes('client')) {
      try { convert(t.id, { reason: 'request', ip: req.ip }); } catch (err) { logger.warn({ err: err.message, tokenId: t.id }, 'household: converting a TV on request failed'); }
    }
    const now = tokenRow(req.tokenId);
    if (now && now.device_role === KIND) {
      req.tokenDeviceRole = KIND;
      req.tokenUserId = now.user_id;
      req.tokenScopes = scopesOf(now.scopes);
    }
  }
  return next();
}

// Paths below /api/v1/client a household device may use at all (method-agnostic; the
// routes check the rest). Everything else answers 403 household_not_allowed.
const CLIENT_ALLOWED = [
  /^\/ping$/, /^\/permissions$/, /^\/register$/, /^\/config(?:\/check)?$/, /^\/peer\/hostname$/, /^\/heartbeat$/,
  /^\/status$/, /^\/peer-info$/, /^\/policy$/, /^\/service-key$/, /^\/split-tunnel$/, /^\/dns-check$/, /^\/home-network$/,
  /^\/speedtest(?:\/(?:download|upload))?$/, /^\/support-bundle$/,
  /^\/push(?:\/(?:ack|inbox|prefs|test))?$/,
  /^\/actions(?:\/[^/]+\/[^/]+)?$/, /^\/tiles$/, /^\/layout$/,
  /^\/plugins(?:\/.*)?$/,
  // the personal sign-in on this TV (services/householdSignin.js; the phone's approval is refused to a household device there)
  /^\/household\/(?:signin\/(?:start|poll|pin)|people|session)$/,
  // public anyway (no token): updates, setup codes, pairing, sign-in
  /^\/update(?:\/.*)?$/, /^\/enroll$/,
];

function clientPathAllowed(p) {
  const s = String(p || '').toLowerCase().replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
  return CLIENT_ALLOWED.some((rx) => rx.test(s));
}

/**
 * Express middleware on /api/v1/client: a household token reaches only the
 * paths of CLIENT_ALLOWED. `req.path` is the part below /api/v1/client.
 */
function guardClient(req, res, next) {
  if (!req.tokenAuth || req.tokenDeviceRole !== KIND) return next();
  if (clientPathAllowed(req.path)) return next();
  res.set('Cache-Control', 'no-store');
  return res.status(403).json(NOT_ALLOWED);
}

/**
 * The viewer the plugins get from a household device:
 * { id: <household account>, name: <device>, role: 'user', portal: true,
 *   loggedIn: false, app: true, kiosk: true, household: true }.
 * kiosk: true — the plugins that refuse kiosk devices (Mail, Messenger,
 * Notizen, Drive, Tresor …) refuse it without knowing household devices.
 */
function viewerFor(req, user) {
  const t = tokenRow(req.tokenId);
  return {
    user: { id: user.id, name: (t && t.name) || user.display_name || user.username, role: 'user', portal: true, loggedIn: false, app: true, kiosk: true, household: true },
    language: user.language,
  };
}

// ─── Plugin contract (plugin.json app.household) ───────────────────────

/** app.household of a plugin (manifest.js, normalized), or null: nothing on household devices. */
function declOf(p) {
  const a = p && p.manifest && p.manifest.app;
  return a && a.household && typeof a.household === 'object' ? a.household : null;
}

const SEGMENT_RE = /^[A-Za-z0-9._:~@-]{1,200}$/;

/** Does `method path` match one of the declared [method, pattern] entries? path: '/a/b' as the plugin sees it. */
function apiAllowed(decl, method, path) {
  if (!decl || !Array.isArray(decl.api) || !decl.api.length) return false;
  const m = String(method || '').toUpperCase() === 'HEAD' ? 'GET' : String(method || '').toUpperCase();
  const segs = String(path || '').split('/').filter((s) => s !== '');
  if (!segs.length || segs.some((s) => !SEGMENT_RE.test(s))) return false;
  return decl.api.some(([dm, pattern]) => {
    if (dm !== m) return false;
    const ps = pattern.split('/');
    for (let i = 0; i < ps.length; i++) {
      if (ps[i] === '**') return i === ps.length - 1 && segs.length > i;
      if (i >= segs.length) return false;
      if (ps[i] !== '*' && ps[i] !== segs[i]) return false;
    }
    return segs.length === ps.length;
  });
}

function topicDecl(topic) {
  const m = /^plugin:([a-z0-9]+(?:-[a-z0-9]+)*):([a-z][a-z0-9_-]{0,31})$/.exec(String(topic || ''));
  if (!m) return null;
  let p;
  try { p = require('./plugins/registry').get(m[1]); } catch { return null; }
  const d = declOf(p);
  return d ? { d, id: m[2] } : null;
}

/**
 * May a push of topic `topic` ('plugin:<id>:<topicId>' or a core topic) reach household devices at all?
 * app.household.push or .pushDevices; of the core topics admin_notice (to everybody or to the device).
 */
function topicAllowed(topic) {
  if (String(topic || '') === 'admin_notice') return true;
  const x = topicDecl(topic);
  return !!x && ((Array.isArray(x.d.push) && x.d.push.includes(x.id)) || (Array.isArray(x.d.pushDevices) && x.d.pushDevices.includes(x.id)));
}

/** Does a push of this plugin topic to people also go to every household device (app.household.push)? */
function topicForEveryDevice(topic) {
  const x = topicDecl(topic);
  return !!x && Array.isArray(x.d.push) && x.d.push.includes(x.id);
}

/** Household devices with a push queue: [{ token_id, user_id, peer_id, name, enabled, topics }]. */
function pushDevices() {
  return db().prepare(`SELECT t.id AS token_id, t.user_id, t.peer_id, t.name, dp.enabled, dp.topics
    FROM api_tokens t JOIN notify_device_prefs dp ON dp.token_id = t.id WHERE t.device_role = ?`).all(KIND);
}

function householdTokenIds() {
  return new Set(db().prepare('SELECT id FROM api_tokens WHERE device_role = ?').all(KIND).map((r) => r.id));
}

// ─── Administration ────────────────────────────────────────────────────

function listItem(t) {
  if (!t) return null;
  const peer = t.peer_id != null ? db().prepare('SELECT name, client_product, client_platform FROM peers WHERE id = ?').get(t.peer_id) : null;
  return {
    id: t.id, name: t.name, role: t.device_role === KIND ? KIND : 'personal', pinned: t.device_role_pinned === 1,
    setUpBy: t.set_up_by != null ? { id: t.set_up_by, name: nameOf(t.set_up_by) } : null,
    owner: t.user_id != null && !isAccount(t.user_id) ? { id: t.user_id, name: nameOf(t.user_id) } : null,
    peer: peer ? peer.name : null, tv: !!(peer && (isTv(peer.client_product) || isTv(peer.client_platform))) || t.device_role === KIND,
    lastUsedAt: t.last_used_at || null,
  };
}

/** The settings card: the switch, the household devices and the personal TVs. */
function view() {
  const rows = db().prepare('SELECT * FROM api_tokens WHERE device_role = ? ORDER BY name COLLATE NOCASE, id').all(KIND);
  const tvs = personalTvTokenIds();
  const pinned = db().prepare("SELECT * FROM api_tokens WHERE device_role = 'personal' AND device_role_pinned = 1 ORDER BY id").all();
  const personal = [...new Set([...tvs, ...pinned.map((r) => r.id)])].map((id) => listItem(tokenRow(id))).filter(Boolean);
  return { enabled: tvEnabled(), devices: rows.map(listItem), personal };
}

/** At every start: the TVs that are still personal become household devices (setting on). → count */
function atStart() {
  if (!tvEnabled()) return 0;
  const n = convertAll({ reason: 'start' });
  if (n) logger.info({ count: n }, 'household: TVs converted to household devices');
  return n;
}

module.exports = {
  KIND, SCOPES, SETTING_TV, NOT_ALLOWED,
  tvEnabled, setTvEnabled,
  accountId, ensureAccount, isAccount,
  isHouseholdToken, personalTvTokenIds, convert, convertAll, makePersonal, makeHousehold,
  adoptOnRequest, clientPathAllowed, guardClient, viewerFor,
  declOf, apiAllowed, topicAllowed, topicForEveryDevice, pushDevices, householdTokenIds,
  view, atStart, isTv,
};
