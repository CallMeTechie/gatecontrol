'use strict';

// Missing WireGuard PresharedKeys (post-quantum hardening, README "Security"). Every peer created by GateControl gets a PSK
// (services/peers.js create), but peers.preshared_key_encrypted is nullable: a peer
// restored from a backup without one — or from a very old version — has none, and the
// config, wg0.conf and gateway.env then leave it out silently.
//
// A PSK must be on BOTH sides of the tunnel. A new one on the server breaks the tunnel
// of every device that does not fetch its config again, so only peers whose device
// picks up the new config by itself get one here:
//
//   filled        a regular peer with an app bound to it (api_tokens.peer_id, scope
//                 `client`, not expired): Android, Windows, TV. The apps check their
//                 config hash (GET /api/v1/client/config/check, push hello.state /
//                 config_changed) and load the new config with the PSK.
//   skipped       'gateway'  — a Home Gateway gets its WireGuard keys only once, in the
//                              gateway.env of the pairing; the config poll carries routes,
//                              no keys. A server-side PSK would cut the gateway off.
//                 'manual'   — no app bound: the config was downloaded (.conf / QR) into a
//                              third-party WireGuard client that never reloads it.
//   Skipped peers are logged as a warning and marked in the peer list (has_preshared_key
//   false, hint "ohne PresharedKey"); they get new keys with "Schlüssel erneuern"
//   (services/peers.js rotateKeys, services/gateways.js startRekey — docs/feature-key-rotation.md).
//
// Idempotent: only rows without a PSK are touched, a second run finds nothing. Runs at
// every start (atStart, before the first write of wg0.conf) and after a backup restore
// (services/backup.js), so a restored old backup is covered too.

const crypto = require('node:crypto');
const { getDb } = require('../db/connection');
const { encrypt } = require('../utils/crypto');
const logger = require('../utils/logger');

const MISSING = "(preshared_key_encrypted IS NULL OR preshared_key_encrypted = '')";

/**
 * A WireGuard preshared key: 32 random bytes, base64 — what `wg genpsk` prints.
 * Synchronous (no child process), so it fits the start and the restore without
 * waiting on `wg`.
 */
function newPresharedKey() {
  return crypto.randomBytes(32).toString('base64');
}

function hasClientScope(scopes) {
  try {
    const list = JSON.parse(scopes || '[]');
    return Array.isArray(list) && list.includes('client');
  } catch {
    return false;
  }
}

function tokenUsable(t, now) {
  if (!hasClientScope(t.scopes)) return false;
  if (!t.expires_at) return true;
  const exp = Date.parse(t.expires_at);
  return Number.isNaN(exp) || exp > now;
}

/**
 * What kind of peer this is for anything that changes its keys (the backfill
 * here, "Schlüssel erneuern" in services/peers.js and services/gateways.js):
 *   'gateway'  a Home Gateway — keys reach it only with a pairing or its own rekey
 *   'app'      a regular peer with a GateControl app bound to it (api_tokens.peer_id,
 *              scope `client`, not expired) — the app loads a changed config by itself
 *   'manual'   no app bound: a downloaded .conf / QR in a third-party WireGuard client
 * `peer` needs { id, peer_type }.
 */
function kindOf(peer, db = getDb(), now = Date.now()) {
  if (!peer) return null;
  if (peer.peer_type === 'gateway') return 'gateway';
  const tokens = db.prepare('SELECT scopes, expires_at FROM api_tokens WHERE peer_id = ?').all(peer.id);
  return tokens.some((t) => tokenUsable(t, now)) ? 'app' : 'manual';
}

/** kindOf for many peers at once (the peer list): Map peerId → 'gateway' | 'app' | 'manual'. */
function kindsOf(peers, db = getDb(), now = Date.now()) {
  const withApp = new Set();
  for (const t of db.prepare('SELECT peer_id, scopes, expires_at FROM api_tokens WHERE peer_id IS NOT NULL').all()) {
    if (tokenUsable(t, now)) withApp.add(t.peer_id);
  }
  const out = new Map();
  for (const p of peers || []) {
    out.set(p.id, p.peer_type === 'gateway' ? 'gateway' : (withApp.has(p.id) ? 'app' : 'manual'));
  }
  return out;
}

const ACTION_OF_KIND = { app: 'fill', gateway: 'gateway', manual: 'manual' };

/**
 * Peers without a PSK, each with the reason it gets one or not.
 * → [{ id, name, peer_type, action: 'fill' | 'gateway' | 'manual' }]
 */
function plan(db = getDb(), now = Date.now()) {
  const rows = db.prepare(`SELECT id, name, peer_type FROM peers WHERE ${MISSING} ORDER BY id`).all();
  if (!rows.length) return [];
  const kinds = kindsOf(rows, db, now);
  return rows.map((p) => ({ id: p.id, name: p.name, peer_type: p.peer_type, action: ACTION_OF_KIND[kinds.get(p.id)] }));
}

/**
 * Give every peer whose device reloads its config by itself a new PSK.
 * → { filled: [id], gateways: [{ id, name }], manual: [{ id, name }] }
 * Does not rewrite wg0.conf and sends no push — the caller does (atStart: the
 * start rewrites wg0.conf; restore: rewriteWgConfig + config_changed for all).
 */
function backfill({ db = getDb(), now = Date.now() } = {}) {
  const result = { filled: [], gateways: [], manual: [] };
  const todo = plan(db, now);
  if (!todo.length) return result;
  const update = db.prepare(`UPDATE peers SET preshared_key_encrypted = ?, updated_at = datetime('now') WHERE id = ? AND ${MISSING}`);
  db.transaction(() => {
    for (const p of todo) {
      if (p.action === 'fill') {
        if (update.run(encrypt(newPresharedKey()), p.id).changes) result.filled.push(p.id);
      } else if (p.action === 'gateway') {
        result.gateways.push({ id: p.id, name: p.name });
      } else {
        result.manual.push({ id: p.id, name: p.name });
      }
    }
  })();
  report(result);
  return result;
}

function report(result) {
  if (result.filled.length) {
    logger.info({ count: result.filled.length, peerIds: result.filled }, 'WireGuard PresharedKey added to peers with an app (the apps load the new config)');
  }
  if (result.gateways.length) {
    logger.warn({ gateways: result.gateways }, 'Gateways without WireGuard PresharedKey — left as they are (the key only reaches a gateway with its pairing); re-create the gateway to get one');
  }
  if (result.manual.length) {
    logger.warn({ peers: result.manual }, 'Peers without WireGuard PresharedKey and without an app — left as they are (a downloaded config is not reloaded); re-create the peer and hand out the new config to get one');
  }
}

/** Tell the open app streams of the filled peers to load their config again. */
function announce(peerIds) {
  if (!peerIds || !peerIds.length) return;
  try { require('./notify/control').configChanged({ peerIds }); } catch (err) {
    logger.debug({ err: err.message }, 'config_changed push after PresharedKey backfill not sent');
  }
}

/** Start step (src/server.js): after the migrations, before wg0.conf is written. */
function atStart() {
  const result = backfill();
  announce(result.filled);
  return result;
}

module.exports = { newPresharedKey, kindOf, kindsOf, plan, backfill, atStart, announce };
