'use strict';

/**
 * One-scan app setup for the Android client.
 *
 * Before: the admin created a peer (QR = bare WireGuard config, VPN only),
 * then minted a 96-char API token under /users and the user typed it into
 * the app. The token was not bound to the peer, so peer-scoped endpoints
 * (traffic, peer-info, config/check) stayed dark.
 *
 * Now: the admin issues an enrollment code for a peer (or for a user, then
 * the peer is created on redeem). The app scans
 *   gatecontrol://enroll?url=<server>&code=XXXX-XXXX-XXXX-XXXX
 * and POSTs the code to /api/v1/client/enroll. The redeem mints an API token
 * that is already bound to the peer (and to the device fingerprint when
 * machine binding is active) and returns it together with the WG config.
 * The raw token never appears on screen.
 *
 * Storage mirrors gateway pairing codes: only the SHA-256 hash at rest,
 * single-active per peer, 10-minute TTL, consumed atomically.
 *
 * Two kinds of code:
 *   device  (createCode)      app setup for a peer or a new device; client
 *                             scopes only, token bound to the peer
 *   token   (createTokenCode) the token wizard: any scopes incl. full-access,
 *                             expiry, optional peer, split-tunnel preset —
 *                             for Windows clients, scripts and automation.
 *                             The raw token is only ever handed to whoever
 *                             redeems the code.
 */

const crypto = require('node:crypto');
const { getDb } = require('../db/connection');
const peers = require('./peers');
const tokens = require('./tokens');
const users = require('./users');
const activity = require('./activity');
const license = require('./license');
const logger = require('../utils/logger');
const { validatePeerName } = require('../utils/validate');

const CODE_TTL_MS = 10 * 60 * 1000;
// a code issued for a ticket of a plugin (gc.remote.enrollment, services/remote/enrollment.js) stays readable this long
const TICKET_KEEP_MS = 24 * 60 * 60 * 1000;
const FINGERPRINT_RE = /^[a-f0-9]{64}$/;

// Scopes the app can use. Admin scopes (peers, routes, settings, …) and
// full-access are deliberately not enrollable — a phone never needs them.
const ENROLLABLE_SCOPES = [
  'client', 'client:services', 'client:traffic', 'client:dns', 'client:rdp',
];
// Default rights of a new device when the caller names none: the app
// scopes — inside the role cap (services/users.js ROLE_SCOPES).
const DEFAULT_SCOPES = [
  'client', 'client:services', 'client:traffic', 'client:dns', 'client:rdp',
];

function defaultScopesFor() {
  return DEFAULT_SCOPES;
}
const TOKEN_NAME_PREFIX = 'App: ';
const REMOTE_PLUGIN = 'gatecontrol-remote';

function _generateCode() {
  const hex = crypto.randomBytes(8).toString('hex').toUpperCase();
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`;
}

function _hashCode(code) {
  return crypto.createHash('sha256').update(code).digest('hex');
}

/**
 * Accepts the code as typed by a human: lower case, spaces, missing dashes.
 * Returns the canonical XXXX-XXXX-XXXX-XXXX form or null.
 */
function normalizeCode(raw) {
  if (typeof raw !== 'string') return null;
  const hex = raw.toUpperCase().replace(/[^A-F0-9]/g, '');
  if (hex.length !== 16) return null;
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`;
}

/** Expired codes go; a code of a plugin's ticket stays readable for TICKET_KEEP_MS (its status: redeemed, expired, revoked). */
function purgeExpired(db, now = Date.now()) {
  db.prepare('DELETE FROM client_enrollment_codes WHERE expires_at <= ? AND (ticket IS NULL OR created_at <= ?)').run(now, now - TICKET_KEEP_MS);
}

function _error(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

/**
 * Resolve the scopes a token gets: enrollable subset, 'client' always
 * present (register/config/ping need it), capped by the owner's role.
 */
function resolveScopes(requested, userId) {
  const user = userId != null ? users.getById(userId) : null;
  if (userId != null && !user) throw _error('user_not_found');
  const base = Array.isArray(requested) && requested.length ? requested : defaultScopesFor(user ? user.role : 'admin');
  let scopes = [...new Set(['client', ...base])].filter((s) => ENROLLABLE_SCOPES.includes(s));
  if (user) {
    scopes = users.filterScopesForRole(scopes, user.role);
  }
  if (!scopes.includes('client')) throw _error('no_valid_scopes');
  return scopes;
}

function _bindingActive(tokenRow) {
  return tokens.isMachineBindingActive(tokenRow);
}

/**
 * Issue an enrollment code.
 *   peerId   existing peer the app takes over (keeps IP + config); or null
 *            together with userId → a new peer is created on redeem
 *   userId   owner; defaults to the peer's owner. Caps the scopes by role.
 *   scopes   optional subset of ENROLLABLE_SCOPES (default DEFAULT_SCOPES)
 *   machineBinding  bind the token to the device fingerprint on redeem
 *                   (effective when machine binding is licensed + enabled)
 *   ticket   internal (gc.remote.enrollment): { id, pluginId } — the plugin follows the code by it;
 *            logSource then names the plugin in the activity log
 *   actorId  who issues it; the owner themselves: an own device (services/newDeviceNotice.js)
 *   deviceRole  'household' (the TV pairing): the redeem mints a household device (services/household.js)
 * Returns { code, expiresAt, scopes, peerId, userId } — cleartext code once.
 */
function createCode({ peerId = null, userId, scopes, machineBinding = false,
  name = null, expiresAt = null, splitTunnelOverride = null, ticket = null, logSource = 'admin', deviceRole = null, actorId = null } = {}) {
  const db = getDb();
  let peer = null;
  if (peerId != null) {
    peer = peers.getById(Number(peerId));
    if (!peer) throw _error('peer_not_found');
    if (peer.peer_type && peer.peer_type !== 'regular') throw _error('peer_not_client');
  }

  const ownerId = userId !== undefined && userId !== null
    ? Number(userId)
    : (peer && peer.user_id != null ? Number(peer.user_id) : null);
  if (peer == null && ownerId == null) throw _error('target_required');
  // An existing peer that belongs to someone else is never handed to another
  // owner's device.
  if (peer && ownerId != null && peer.user_id != null && Number(peer.user_id) !== ownerId) throw _error('peer_owner_mismatch');
  if (ownerId != null) {
    const owner = users.getById(ownerId);
    if (owner && owner.enabled !== 1) throw _error('user_disabled');
  }
  const tokenName = name != null && String(name).trim() ? String(name).trim() : null;
  if (tokenName && tokenName.length > 100) throw _error('name_too_long');
  if (expiresAt) {
    const d = new Date(expiresAt);
    if (isNaN(d.getTime()) || d <= new Date()) throw _error('expiry_in_past');
  }

  const resolvedScopes = resolveScopes(scopes, ownerId);

  purgeExpired(db);
  if (peer) {
    // Single active code per peer — regenerate revokes the previous one.
    db.prepare('DELETE FROM client_enrollment_codes WHERE peer_id = ? AND consumed_at IS NULL').run(peer.id);
  }

  const code = _generateCode();
  const codeExpiresAt = Date.now() + CODE_TTL_MS;
  db.prepare(`
    INSERT INTO client_enrollment_codes (code_hash, peer_id, user_id, scopes, machine_binding, expires_at,
      token_name, token_expires_at, split_tunnel_override, issued_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(_hashCode(code), peer ? peer.id : null, ownerId, JSON.stringify(resolvedScopes),
    machineBinding ? 1 : 0, codeExpiresAt, tokenName, expiresAt || null,
    splitTunnelOverride ? JSON.stringify(splitTunnelOverride) : null, actorId || null);
  if (ticket) {
    db.prepare('UPDATE client_enrollment_codes SET ticket = ?, ticket_plugin = ? WHERE code_hash = ?').run(ticket.id, ticket.pluginId, _hashCode(code));
  }
  // the TV pairing (clientPairing.poll): the redeem mints a household device, set up by `userId`
  if (deviceRole === 'household') {
    db.prepare("UPDATE client_enrollment_codes SET device_role = 'household', set_up_by = ? WHERE code_hash = ?").run(ownerId, _hashCode(code));
  }

  try {
    activity.log('client_enrollment_created',
      peer ? `App setup code created for peer "${peer.name}"` : 'App setup code created for a new device',
      { source: logSource, severity: 'info', details: { peerId: peer ? peer.id : null, userId: ownerId, scopes: resolvedScopes, expiresAt: codeExpiresAt, ...(ticket ? { plugin: ticket.pluginId } : {}), ...(actorId ? { issuedBy: actorId } : {}) } });
  } catch (err) { logger.warn({ err: err.message }, 'activity log write failed (client_enrollment_created)'); }

  return { code, expiresAt: codeExpiresAt, scopes: resolvedScopes, peerId: peer ? peer.id : null, userId: ownerId, deviceOff: _staysOff(peer), drops: _drops(peer, ownerId) };
}

/**
 * Issue a code for a token as the wizard defines it (kind 'token').
 *   name, scopes (any valid scopes incl. full-access), userId (owner, caps
 *   scopes by role), peerId (optional binding), expiresAt (ISO, optional),
 *   machineBinding, splitTunnelOverride (validated preset object, optional).
 * Returns { code, expiresAt, scopes } — cleartext code once.
 */
function createTokenCode({ name, scopes, userId = null, peerId = null, expiresAt = null,
  machineBinding = false, splitTunnelOverride = null, actorId = null } = {}) {
  const db = getDb();
  if (!name || typeof name !== 'string' || !name.trim()) throw _error('name_required');
  if (name.trim().length > 100) throw _error('name_too_long');
  const ownerId = userId != null ? Number(userId) : null;
  const resolvedScopes = resolveTokenScopes(scopes, ownerId);
  if (ownerId != null && users.getById(ownerId).enabled !== 1) throw _error('user_disabled');
  if (peerId != null) {
    const peer = peers.getById(Number(peerId));
    if (!peer) throw _error('peer_not_found');
    if (ownerId != null && peer.user_id != null && Number(peer.user_id) !== ownerId) throw _error('peer_owner_mismatch');
  }
  if (expiresAt) {
    const d = new Date(expiresAt);
    if (isNaN(d.getTime()) || d <= new Date()) throw _error('expiry_in_past');
  }

  purgeExpired(db);
  const code = _generateCode();
  const codeExpiresAt = Date.now() + CODE_TTL_MS;
  db.prepare(`
    INSERT INTO client_enrollment_codes
      (code_hash, kind, peer_id, user_id, scopes, machine_binding, expires_at,
       token_name, token_expires_at, split_tunnel_override, issued_by)
    VALUES (?, 'token', ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(_hashCode(code), peerId != null ? Number(peerId) : null, ownerId,
    JSON.stringify(resolvedScopes), machineBinding ? 1 : 0, codeExpiresAt,
    name.trim(), expiresAt || null,
    splitTunnelOverride ? JSON.stringify(splitTunnelOverride) : null, actorId || null);

  try {
    activity.log('client_enrollment_created', `Setup code created for token "${name.trim()}"`,
      { source: 'admin', severity: 'info', details: { userId: ownerId, peerId, scopes: resolvedScopes, expiresAt: codeExpiresAt } });
  } catch (err) { logger.warn({ err: err.message }, 'activity log write failed (client_enrollment_created)'); }

  return { code, expiresAt: codeExpiresAt, scopes: resolvedScopes, deviceOff: _staysOff(peerId != null ? peers.getById(Number(peerId)) : null), drops: _drops(peerId != null ? peers.getById(Number(peerId)) : null, ownerId) };
}

/** Wizard scopes: any valid scope (full-access included), capped by the owner's role. */
function resolveTokenScopes(requested, userId) {
  if (!Array.isArray(requested) || !requested.length || tokens.validateScopes(requested)) {
    throw _error('no_valid_scopes');
  }
  let scopes = [...new Set(requested)];
  if (userId != null) {
    const user = users.getById(userId);
    if (!user) throw _error('user_not_found');
    scopes = users.filterScopesForRole(scopes, user.role);
  }
  if (!scopes.length) throw _error('no_valid_scopes');
  return scopes;
}

const SPELLED = { ä: 'ae', ö: 'oe', ü: 'ue', ß: 'ss', æ: 'ae', œ: 'oe', ø: 'o', ł: 'l', đ: 'd', ð: 'd', þ: 'th', ı: 'i' };

/** A name somebody chose („Jörgs Büro-PC“) as the name of a device in the VPN: Joergs_Buero-PC. '' when nothing readable is left. */
function _peerNameFrom(text) {
  const s = String(text || '').normalize('NFC')
    .replace(/[äöüßæœøłđðþı]/giu, (c) => {
      const l = SPELLED[c.toLowerCase()];
      return c === c.toLowerCase() ? l : l[0].toUpperCase() + l.slice(1);
    })
    .normalize('NFKD').replace(/\p{M}/gu, '')
    .replace(/[^\w.-]+/g, '_').replace(/^[^A-Za-z0-9]+/, '').substring(0, 50).replace(/_+$/, '');
  // „сервер 2“ would be „2“: then rather what the computer calls itself
  return /[A-Za-z]/.test(s) || !/\p{L}/u.test(String(text)) ? s : '';
}

function _uniquePeerName(hostname) {
  const db = getDb();
  const baseName = String(hostname || '').replace(/[^\w.\-]/g, '_').substring(0, 50) || 'device';
  if (validatePeerName(baseName)) throw _error('invalid_hostname');
  let name = baseName;
  for (let suffix = 2; db.prepare('SELECT 1 FROM peers WHERE name = ?').get(name); suffix++) {
    const tail = `-${suffix}`;
    name = `${baseName.substring(0, 63 - tail.length)}${tail}`;
  }
  return name;
}

/** The platform a client sent, as kept on the code: lower case, letters, digits, . _ - only, ≤ 20. */
function _platformOf(platform) {
  const p = String(platform || '').toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 20);
  return p || null;
}

/** GateControl TV (Fire TV): reports the platform android-tv. */
function _isTv(platform) {
  return String(platform || '').toLowerCase() === 'android-tv';
}

/** A device of the Android apps — the phone app and GateControl TV. */
function _isAndroid(platform) {
  const p = String(platform || '').toLowerCase();
  return p === 'android' || p === 'android-tv';
}

function _clientLabel(platform, clientVersion) {
  const p = String(platform || 'unknown').substring(0, 20);
  const label = _isTv(p) ? 'TV Client'
    : _isAndroid(p) ? 'Android Client'
      : /^win/i.test(p) ? 'Desktop Client'
        : p.toLowerCase() === 'linux' ? 'Linux Agent' : 'Client';
  return `${label} (${p}, v${String(clientVersion || '?').substring(0, 20)})`;
}

// Same hash the client routes use (routes/api/client/helpers.js hashConfig).
function _hashConfig(config) {
  return crypto.createHash('sha256').update(config).digest('hex');
}

/** Switched off by hand (or it ran out): setting the app up does not switch it on. Said where the code is shown. */
/** A device of nobody goes to the person of the code: the web addresses it no longer reaches then (deviceGrants.js). */
const _drops = (peer, userId) => (peer && peer.user_id == null && userId != null ? require('./deviceGrants').losing([Number(peer.id)], Number(userId)).flatMap((x) => x.addresses) : []);
const _staysOff = (peer) => !!peer && peer.enabled !== 1 && peer.off_reason !== 'access';

/**
 * Redeem a code. Throws Error with .code:
 *   invalid_or_expired  unknown, expired or already used (never says which)
 *   fingerprint_required  binding is active but no valid fingerprint sent
 *   user_disabled, limit_reached, invalid_hostname, peer_not_found
 * On success returns { kind, token, peerId, peerName, config, hash, scopes };
 * a 'token' code without a peer returns peerId/config null — the client then
 * registers with the token as before.
 */
async function redeemCode(rawCode, { hostname, platform, clientVersion, fingerprint } = {}, sourceIp = null) {
  const code = normalizeCode(rawCode);
  if (!code) throw _error('invalid_or_expired');
  const db = getDb();
  const codeHash = _hashCode(code);
  const now = Date.now();

  // Atomic mark-consumed: two devices racing on one code cannot both win.
  const update = db.prepare(`
    UPDATE client_enrollment_codes SET consumed_at = ?, consumed_from_ip = ?
    WHERE code_hash = ? AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ?
  `).run(now, sourceIp, codeHash, now);
  if (update.changes === 0) throw _error('invalid_or_expired');

  const row = db.prepare('SELECT * FROM client_enrollment_codes WHERE code_hash = ?').get(codeHash);

  // Any failure below hands the code back, so a transient error (peer limit,
  // bad fingerprint) does not force the admin to issue a new one.
  const release = () => {
    try {
      db.prepare('UPDATE client_enrollment_codes SET consumed_at = NULL, consumed_from_ip = NULL WHERE code_hash = ? AND token_id IS NULL')
        .run(codeHash);
    } catch (err) { logger.warn({ err: err.message }, 'enrollment: releasing setup code failed'); }
  };

  // since the code was made it may have been given to somebody else
  const ownerFits = (p) => { if (row.user_id != null && p.user_id != null && Number(p.user_id) !== Number(row.user_id)) throw _error('peer_owner_mismatch'); };
  // a device of nobody is that person's now: what it could reach because of somebody else goes, before the app gets in
  const toPerson = async (p) => {
    if (row.user_id == null || p.user_id != null || (p.peer_type && p.peer_type !== 'regular')) return;
    const grants = require('./deviceGrants');
    await grants.settle(grants.assign([p.id], Number(row.user_id)));
  };

  let createdPeerId = null;
  let createdTokenId = null;
  try {
    if (row.user_id != null) {
      const owner = users.getById(row.user_id);
      if (!owner) throw _error('user_not_found');
      if (!users.isEnabled(row.user_id)) throw _error('user_disabled');
    }
    const isTokenCode = row.kind === 'token';
    const scopes = isTokenCode
      ? resolveTokenScopes(JSON.parse(row.scopes), row.user_id)
      : resolveScopes(JSON.parse(row.scopes), row.user_id);

    const fp = typeof fingerprint === 'string' ? fingerprint.trim().toLowerCase() : '';
    const bindingWanted = _bindingActive({ machine_binding_enabled: row.machine_binding === 1 });
    if (bindingWanted && !FINGERPRINT_RE.test(fp)) throw _error('fingerprint_required');

    if (isTokenCode) {
      // Wizard token: minted exactly as the wizard defined it. No peer is
      // created here — without a peer the client registers afterwards.
      const boundPeer = row.peer_id != null ? peers.getById(row.peer_id) : null;
      if (row.peer_id != null && !boundPeer) throw _error('peer_not_found');
      if (boundPeer) ownerFits(boundPeer);
      const created = tokens.create({
        name: row.token_name,
        scopes,
        expiresAt: row.token_expires_at || null,
        machineBindingEnabled: row.machine_binding === 1,
        userId: row.user_id,
        peerId: row.peer_id,
        splitTunnelOverride: row.split_tunnel_override || null,
        issuedBy: row.issued_by,
      }, sourceIp);
      createdTokenId = created.token.id;
      const kept = db.prepare('UPDATE client_enrollment_codes SET token_id = ?, redeemed_peer_id = ?, redeemed_platform = ? WHERE code_hash = ? AND revoked_at IS NULL')
        .run(created.token.id, boundPeer ? boundPeer.id : null, _platformOf(platform), codeHash);
      if (!kept.changes) throw _error('invalid_or_expired');
      if (bindingWanted) tokens.bindMachineFingerprint(created.token.id, fp);
      if (boundPeer) await toPerson(boundPeer);
      if (boundPeer) await require('./deviceAccess').back(boundPeer.id);
      if (!tokens.getById(created.token.id)) throw _error('invalid_or_expired'); // locked again meanwhile
      const tokenConfig = boundPeer ? await peers.getClientConfig(boundPeer.id) : null;

      try {
        activity.log('client_enrollment_redeemed',
          `Setup code redeemed for token "${row.token_name}"${sourceIp ? ` from ${sourceIp}` : ''}`,
          { source: 'api', severity: 'info', details: { tokenId: created.token.id, peerId: row.peer_id, platform, clientVersion } });
      } catch (err) { logger.warn({ err: err.message }, 'activity log write failed (client_enrollment_redeemed)'); }
      logger.info({ tokenId: created.token.id }, 'Token setup code redeemed');
      if (boundPeer) require('./newDeviceNotice').arrived(boundPeer.id, { tokenId: created.token.id });

      return {
        kind: 'token',
        token: created.rawToken,
        peerId: boundPeer ? boundPeer.id : null,
        peerName: boundPeer ? boundPeer.name : null,
        config: tokenConfig,
        hash: tokenConfig ? _hashConfig(tokenConfig) : null,
        scopes,
      };
    }

    let peer;
    if (row.peer_id != null) {
      peer = peers.getById(row.peer_id);
      if (!peer) throw _error('peer_not_found');
      ownerFits(peer);
    } else {
      const count = db.prepare('SELECT COUNT(*) AS c FROM peers').get().c;
      if (!license.isWithinLimit('vpn_peers', count)) throw _error('limit_reached');
      // „Fernzugriff“ and „Rechner verbinden“ (services/linuxPairing.js): the name chosen or confirmed in GateControl counts, not
      // what the computer says when it redeems the code. A device in the VPN has only plain letters, so the name itself stays in
      // the access and, where it differs, in the description.
      const chosen = row.ticket_plugin === REMOTE_PLUGIN && row.token_name ? row.token_name : null;
      const peerName = _uniquePeerName(chosen ? _peerNameFrom(chosen) || _peerNameFrom(hostname) : hostname);
      const label = _clientLabel(platform, clientVersion);
      peer = await peers.create({
        name: peerName,
        description: chosen && chosen !== peerName ? `${label} · ${chosen}` : label,
        tags: _isTv(platform) ? 'tv-client' : _isAndroid(platform) ? 'mobile-client' : 'desktop-client',
        userId: row.user_id,
        actorId: row.issued_by,
      });
      createdPeerId = peer.id;
    }

    // while the device was made: the account may be disabled or gone by now
    if (row.user_id != null && !users.isEnabled(row.user_id)) throw _error(users.getById(row.user_id) ? 'user_disabled' : 'user_not_found');
    const created = tokens.create({
      name: (row.token_name || `${TOKEN_NAME_PREFIX}${peer.name}`).substring(0, 100),
      scopes,
      // An expiry chosen in the wizard that has passed while the code waited
      // is dropped rather than failing the redeem (the code itself is 10 min).
      expiresAt: row.token_expires_at && new Date(row.token_expires_at) > new Date() ? row.token_expires_at : null,
      machineBindingEnabled: row.machine_binding === 1,
      userId: row.user_id,
      peerId: peer.id,
      splitTunnelOverride: row.split_tunnel_override || null,
      issuedBy: row.issued_by,
    }, sourceIp);
    createdTokenId = created.token.id;
    db.prepare('UPDATE api_tokens SET enrolled = 1 WHERE id = ?').run(created.token.id);
    // withdrawn while the peer was being made (remote/enrollment.js revoke): everything goes back, nobody gets in
    const kept = db.prepare('UPDATE client_enrollment_codes SET token_id = ?, redeemed_peer_id = ?, redeemed_platform = ? WHERE code_hash = ? AND revoked_at IS NULL')
      .run(created.token.id, peer.id, _platformOf(platform), codeHash);
    if (!kept.changes) throw _error('invalid_or_expired');

    if (bindingWanted) tokens.bindMachineFingerprint(created.token.id, fp);
    await toPerson(peer);
    // locked before, set up again now
    await require('./deviceAccess').back(peer.id);
    if (!tokens.getById(created.token.id)) throw _error('invalid_or_expired'); // locked again meanwhile

    // Last step that can fail — before anything irreversible happens.
    const config = await peers.getClientConfig(peer.id);

    // A GateControl TV (paired as one, or reporting the TV platform) belongs to nobody: a household device of the
    // household account (services/household.js) — while the setting is on; set up by the person of the code.
    const household = require('./household');
    if ((row.device_role === 'household' || _isTv(platform)) && household.tvEnabled()) {
      household.convert(created.token.id, { reason: 'pairing', ip: sourceIp });
    }

    // A device re-enrolled for the same peer replaces its predecessor: the
    // old app token is revoked, hand-made tokens stay untouched. Runs after
    // the new token exists so a failure never leaves the peer without one.
    const previous = db.prepare('SELECT id FROM api_tokens WHERE peer_id = ? AND enrolled = 1 AND id != ?')
      .all(peer.id, created.token.id);
    for (const t of previous) {
      try { tokens.revoke(t.id, sourceIp); } catch (err) { logger.warn({ err: err.message, tokenId: t.id }, 'enrollment: revoking previous app token failed'); }
    }

    if (row.peer_id != null) {
      try {
        db.prepare("UPDATE peers SET description = ?, updated_at = datetime('now') WHERE id = ?")
          .run(_clientLabel(platform, clientVersion), peer.id);
      } catch (err) { logger.debug({ err: err.message, peerId: peer.id }, 'enrollment: updating peer description failed'); }
    }

    try {
      activity.log('client_enrollment_redeemed',
        `App set up for peer "${peer.name}"${sourceIp ? ` from ${sourceIp}` : ''}`,
        { source: 'api', severity: 'info', details: { peerId: peer.id, tokenId: created.token.id, platform, clientVersion, newPeer: createdPeerId != null } });
    } catch (err) { logger.warn({ err: err.message }, 'activity log write failed (client_enrollment_redeemed)'); }
    logger.info({ peerId: peer.id, tokenId: created.token.id }, 'Client enrollment redeemed');
    // the person hears that there is a device in their name now — not for one set up again
    require('./newDeviceNotice').arrived(peer.id, { tokenId: created.token.id });

    return {
      kind: 'device',
      token: created.rawToken,
      peerId: peer.id,
      peerName: peer.name,
      config,
      hash: _hashConfig(config),
      scopes,
    };
  } catch (err) {
    // Neither the token nor a peer minted by this redeem may outlive it.
    if (createdTokenId != null) {
      try {
        const gone = require('./plugins/devices').entriesFor({ tokenIds: [createdTokenId] }, 'revoked');
        db.prepare('DELETE FROM api_tokens WHERE id = ?').run(createdTokenId);
        // cancels the 'created' of the same batch (plugins' devicesChanged); later it is a removal
        require('./plugins/devices').announce({ removed: gone });
        db.prepare('UPDATE client_enrollment_codes SET token_id = NULL, redeemed_peer_id = NULL, redeemed_platform = NULL WHERE code_hash = ?').run(codeHash);
      } catch (cleanupErr) { logger.warn({ err: cleanupErr.message, tokenId: createdTokenId }, 'enrollment rollback: removing token failed'); }
    }
    if (createdPeerId != null) {
      try { await peers.remove(createdPeerId); } catch (cleanupErr) { logger.warn({ err: cleanupErr.message, peerId: createdPeerId }, 'enrollment rollback: removing peer failed'); }
    }
    release();
    throw err;
  }
}

module.exports = {
  createCode,
  createTokenCode,
  resolveTokenScopes,
  redeemCode,
  normalizeCode,
  resolveScopes,
  purgeExpired,
  hashCode: _hashCode,
  // the label and the platform a redeem keeps (tests, routes/api/client/pair.js)
  _clientLabel,
  _platformOf,
  defaultScopesFor,
  ENROLLABLE_SCOPES,
  DEFAULT_SCOPES,
  TOKEN_NAME_PREFIX,
  CODE_TTL_MS,
  TICKET_KEEP_MS,
};
