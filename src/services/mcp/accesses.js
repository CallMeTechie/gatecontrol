'use strict';

// An access for Claude Code: one person, one computer, one account on it (docs/feature-mcp.md „Zugang“). Whether it
// works right now is asked anew for every call and before every step (problemOf), never remembered.

const { getDb } = require('../../db/connection');
const store = require('./store');
const stage = require('./stage');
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
const peer = (id) => (Number.isSafeInteger(id) ? getDb().prepare('SELECT id, name, enabled, user_id, allowed_ips FROM peers WHERE id = ?').get(id) || null : null);
/** The addresses of a computer in the VPN. */
const addresses = (p) => String((p && p.allowed_ips) || '').split(',').map((a) => a.trim().split('/')[0]).filter(Boolean);
const hasDevice = (peerId) => !!getDb().prepare("SELECT 1 FROM api_tokens WHERE peer_id = ? AND COALESCE(device_role, 'personal') <> 'household' LIMIT 1").get(peerId);

/** Why a computer cannot be managed by this person, null when it can. */
function peerProblem(p, ownerId) {
  if (!p || p.enabled !== 1) return 'computer';
  if (p.user_id != null && p.user_id !== ownerId) return 'computer';
  return hasDevice(p.id) ? null : 'computer';
}

/** Why this access does nothing right now, null when it works. */
function problemOf(a) {
  if (!a || a.revoked_at || a.enabled !== 1) return 'off';
  if (stopped()) return 'stopped';
  if (!licensed()) return 'license';
  if (!admin(a.owner_user_id)) return 'owner';
  return peerProblem(peer(a.peer_id), a.owner_user_id);
}

/** The areas of an access as they count. */
const areasOf = (a) => stage.readAreas(a.areas);

/** Deciding from the computer Claude works on would let Claude decide: a browser there is not enough of a person. */
function sameComputer(ip, p) {
  const plain = String(ip || '').replace(/^::ffff:/i, '');
  return addresses(p).includes(plain);
}

const KEYS = { create: ['peerId', 'account', 'areas'], change: ['enabled', 'areas'] };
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
    return { id, peerId: b.peerId, account: b.account, enabled: true, areas: stage.mergeAreas(stage.defaults(), b.areas === undefined ? {} : b.areas), asks: true, was: null };
  }
  const a = store.access(id);
  if (!a || a.revoked_at) throw new McpError('not_found');
  const was = { enabled: a.enabled === 1, areas: areasOf(a) };
  if (b.enabled !== undefined && typeof b.enabled !== 'boolean') throw new McpError('invalid', { field: 'enabled' });
  const next = { enabled: b.enabled === undefined ? was.enabled : b.enabled, areas: b.areas === undefined ? was.areas : stage.mergeAreas(was.areas, b.areas) };
  const asks = (next.enabled && !was.enabled) || stage.looser(was.areas, next.areas);
  // others may only make it stricter
  if (asks && a.owner_user_id !== userId) throw new McpError('not_yours');
  return { id, peerId: a.peer_id, account: a.account, ...next, asks, was };
}
/** What the confirmation is bound to: also what it was before, so that nothing changed in between slips in. */
const purposeOf = (p) => `mcp:access:${store.sha(store.canonical({ id: p.id, peerId: p.peerId, account: p.account, enabled: p.enabled, areas: p.areas, was: p.was }))}`;

function save(p, userId, now = Date.now()) {
  if (p.id !== null) { if (!store.setAccess(p.id, p)) throw new McpError('not_found'); return p.id; }
  try { return store.addAccess({ ...p, ownerId: userId }, now); } catch (e) { if (/UNIQUE/.test(e.message)) throw new McpError('exists'); throw e; }
}

function view(a, userId) {
  const p = peer(a.peer_id);
  const owner = a.owner_user_id == null ? null : getDb().prepare('SELECT username, display_name FROM users WHERE id = ?').get(a.owner_user_id);
  return {
    id: a.id, peerId: a.peer_id, computer: p ? p.name : null, account: a.account, enabled: a.enabled === 1, problem: problemOf(a), areas: areasOf(a),
    owner: owner ? { name: owner.display_name || owner.username, self: a.owner_user_id === userId } : null,
    createdAt: new Date(a.created_at).toISOString(), lastUsedAt: a.last_used_at ? new Date(a.last_used_at).toISOString() : null,
  };
}

module.exports = { stopped, setStopped, licensed, admin, peer, problemOf, areasOf, sameComputer, plan, purposeOf, save, view };
