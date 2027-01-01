'use strict';

// The key of the VPN service on a Windows PC (docs/feature-service-key.md). It belongs to the access of the app on that
// device (api_tokens) and may less: the configuration of its own VPN, the client policy, is the device on, is there an
// update (PATHS). Whatever ends or stops the access — deleted, ran out, device off, account disabled, scope taken away —
// holds for the key as well, because every request is checked against the access. Stored as a hash, in no backup.
//
//   issue(tokenId, ip)       → the key, once. The one in use goes on until the new one is used for the first time
//   find(raw)                → { id, tokenId } | null
//   used(key, ip)            it got in: the first time, it replaces the one before
//   boundElsewhere(token, fingerprint)   machine binding, compared only — binding is for the app
//   allowed(method, path)    only these, exactly as written
//   revoke(tokenId, ip)      both of a device (administrator) → how many
//
// No API token: extractToken and tokens.authenticate know only `gc_`, so nothing else of GateControl takes this key.

const crypto = require('node:crypto');
const { getDb } = require('../db/connection');
const activity = require('./activity');

const KEY_RE = /^gcs_[0-9a-f]{64}$/;
const FINGERPRINT_RE = /^[0-9a-f]{64}$/;
const UNUSED_MS = 24 * 3600000; // a new one nobody used
const USED_EVERY_MS = 60000; // last_used_at, as with the access itself
const HEADER = 'x-api-token';
const UPDATE_CHECK = '/api/v1/client/update/check';
const PATHS = Object.freeze(['/api/v1/client/config', '/api/v1/client/config/check', '/api/v1/client/policy', '/api/v1/client/peer-info', UPDATE_CHECK]);

const sha = (raw) => crypto.createHash('sha256').update(raw).digest('hex');
const log = (what, message, tokenId, ip) => activity.log(`token_service_key_${what}`, message, { source: 'api', ipAddress: ip, severity: 'info', details: { tokenId } });
const nameOf = (tokenId) => (getDb().prepare('SELECT name FROM api_tokens WHERE id = ?').get(tokenId) || {}).name;

/** The key of a request, or null: only from its own header. */
function of(req) {
  const raw = req.headers && req.headers[HEADER];
  return typeof raw === 'string' && raw.startsWith('gcs_') ? raw : null;
}

const allowed = (method, path) => method === 'GET' && PATHS.includes(path);

function issue(tokenId, ip, now = Date.now()) {
  const key = `gcs_${crypto.randomBytes(32).toString('hex')}`;
  getDb().transaction(() => {
    getDb().prepare('DELETE FROM client_service_keys WHERE token_id = ? AND first_used_at IS NULL').run(tokenId);
    getDb().prepare('INSERT INTO client_service_keys (token_id, key_hash, created_at) VALUES (?, ?, ?)').run(tokenId, sha(key), now);
  })();
  log('issued', `Key for the VPN service of "${nameOf(tokenId)}" issued`, tokenId, ip);
  return key;
}

function find(raw, now = Date.now()) {
  if (typeof raw !== 'string' || !KEY_RE.test(raw)) return null;
  const k = getDb().prepare('SELECT id, token_id, created_at, first_used_at, last_used_at FROM client_service_keys WHERE key_hash = ?').get(sha(raw));
  if (!k || (k.first_used_at === null && now - k.created_at >= UNUSED_MS)) return null;
  return { id: k.id, tokenId: k.token_id, firstUsedAt: k.first_used_at, lastUsedAt: k.last_used_at };
}

function used(key, ip, now = Date.now()) {
  if (key.firstUsedAt !== null) {
    if (now - key.lastUsedAt >= USED_EVERY_MS || now < key.lastUsedAt) getDb().prepare('UPDATE client_service_keys SET last_used_at = ? WHERE id = ?').run(now, key.id);
    return;
  }
  const replaced = getDb().transaction(() => {
    getDb().prepare('UPDATE client_service_keys SET first_used_at = ?, last_used_at = ? WHERE id = ?').run(now, now, key.id);
    return getDb().prepare('DELETE FROM client_service_keys WHERE token_id = ? AND id <> ?').run(key.tokenId, key.id).changes;
  })();
  const name = nameOf(key.tokenId);
  if (replaced) log('replaced', `Key for the VPN service of "${name}" replaced by a new one`, key.tokenId, ip);
  else log('used', `Key for the VPN service of "${name}" used for the first time`, key.tokenId, ip);
}

/** Is the access bound to a PC, and is this another one (or is it not known yet which)? */
function boundElsewhere(token, fingerprint) {
  if (!require('./tokens').isMachineBindingActive(token)) return false;
  return !token.machine_fingerprint || typeof fingerprint !== 'string' || !FINGERPRINT_RE.test(fingerprint) || fingerprint !== token.machine_fingerprint;
}

/**
 * The access behind a key, for `path` → { key, token, scopes } | { refused }:
 * unauthorized (unknown, or the access ran out) · account_disabled · device_disabled · scope · binding
 */
function check(raw, method, path, fingerprint) {
  const key = find(raw);
  const token = key && require('./tokens').getById(key.tokenId);
  if (!token || (token.expires_at && !(new Date(token.expires_at) > new Date()))) return { refused: 'unauthorized' };
  const users = require('./users');
  if (token.user_id && !users.isEnabled(token.user_id)) return { refused: 'account_disabled' };
  if (!allowed(method, path)) return { refused: 'scope' };
  const device = require('./deviceAccess');
  if (token.peer_id == null) return { refused: 'scope' };
  if (device.resting(token) && !device.mayWhileResting(method, path)) return { refused: 'device_disabled' };
  const user = token.user_id ? users.getById(token.user_id) : null;
  const scopes = user ? users.filterScopesForRole(token.scopes, user.role) : token.scopes;
  if (!require('./tokens').checkScope(scopes, path, method)) return { refused: 'scope' };
  if (boundElsewhere(token, fingerprint)) return { refused: 'binding' };
  return { key, token, scopes };
}

function revoke(tokenId, ip) {
  const n = getDb().prepare('DELETE FROM client_service_keys WHERE token_id = ?').run(tokenId).changes;
  activity.log('token_service_key_revoked', `Key for the VPN service of "${nameOf(tokenId)}" revoked`, { source: 'admin', ipAddress: ip, severity: 'warning', details: { tokenId, keys: n } });
  return n;
}

module.exports = { of, allowed, issue, find, used, check, revoke, boundElsewhere, PATHS, UPDATE_CHECK, UNUSED_MS };
