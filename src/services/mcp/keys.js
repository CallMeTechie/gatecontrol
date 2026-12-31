'use strict';

// The key the agent of a computer holds for Claude Code (docs/feature-mcp.md „Agent und Server“): 15 minutes, only for
// /mcp, only from the address the computer has in the VPN at that moment. It is no API token: requireAuth knows only
// `gc_`, so nothing else of GateControl takes it. Stored as a hash.

const crypto = require('node:crypto');
const { getDb } = require('../../db/connection');
const store = require('./store');
const accesses = require('./accesses');
const { McpError } = require('./errors');

const TTL_MS = 15 * 60000;
const PER_ACCESS = 20;
const KEY_RE = /^gcm_[0-9a-f]{64}$/;
const ACCOUNT_RE = /^[a-z_][a-z0-9_-]{0,31}$/;

/** For the agent of computer `peerId` on behalf of `account` there. → { token, expiresAt, accessId } */
function issue(peerId, account, ip, now = Date.now()) {
  if (typeof account !== 'string' || !ACCOUNT_RE.test(account) || account === 'root') throw new McpError('invalid', { field: 'account' });
  if (!accesses.sameComputer(ip, accesses.peer(peerId))) throw new McpError('not_vpn');
  require('./requests').tidy(now); // an access that lost what it stands on goes off here, too
  const a = store.accessFor(peerId, account);
  const why = accesses.problemOf(a);
  if (why) throw new McpError({ stopped: 'stopped', license: 'license_required' }[why] || 'no_access');
  const token = `gcm_${crypto.randomBytes(32).toString('hex')}`;
  getDb().transaction(() => {
    getDb().prepare('DELETE FROM mcp_tokens WHERE expires_at <= ?').run(now);
    // two agents at once are fine, a flood of keys is not
    getDb().prepare('DELETE FROM mcp_tokens WHERE access_id = ? AND hash NOT IN (SELECT hash FROM mcp_tokens WHERE access_id = ? ORDER BY expires_at DESC LIMIT ?)').run(a.id, a.id, PER_ACCESS - 1);
    getDb().prepare('INSERT INTO mcp_tokens (hash, access_id, expires_at) VALUES (?, ?, ?)').run(store.sha(token), a.id, now + TTL_MS);
  })();
  return { token, expiresAt: new Date(now + TTL_MS).toISOString(), accessId: a.id };
}

/** → the access behind a key, or null: unknown, too old, from another address than the computer has now. */
function accessOf(token, ip, now = Date.now()) {
  if (typeof token !== 'string' || !KEY_RE.test(token)) return null;
  const k = getDb().prepare('SELECT access_id FROM mcp_tokens WHERE hash = ? AND expires_at > ?').get(store.sha(token), now);
  const a = k && store.access(k.access_id);
  return a && accesses.sameComputer(ip, accesses.peer(a.peer_id)) ? a : null;
}

module.exports = { issue, accessOf, TTL_MS };
