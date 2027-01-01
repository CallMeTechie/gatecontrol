'use strict';

const fs = require('node:fs');
const { getDb } = require('../db/connection');
const config = require('../../config/default');
const { generateKeyPair, generatePresharedKey, encrypt, decrypt } = require('../utils/crypto');
const { getNextAvailableIp } = require('../utils/ip');
const { validatePeerName, validateDescription, sanitize } = require('../utils/validate');
const wireguard = require('./wireguard');
const activity = require('./activity');
const logger = require('../utils/logger');
const dns = require('./dns');

/**
 * Get all peers with live status from WireGuard
 */
async function getAll({ limit = 250, offset = 0, type = null } = {}) {
  const db = getDb();
  // type 'client': everything but gateways (the Peers page), 'gateway': only gateways.
  const where = type === 'client' ? "WHERE peer_type != 'gateway'" : type === 'gateway' ? "WHERE peer_type = 'gateway'" : '';
  const peers = db.prepare(`SELECT * FROM peers ${where} ORDER BY created_at ASC LIMIT ? OFFSET ?`).all(limit, offset);

  // Merge with live WG status
  const wgStatus = await wireguard.getStatus();
  const wgPeers = new Map();
  for (const p of wgStatus.peers) {
    wgPeers.set(p.publicKey, p);
  }

  return peers.map(peer => {
    const wgPeer = wgPeers.get(peer.public_key);
    return {
      ...peer,
      isOnline: wgPeer ? wgPeer.isOnline : false,
      latestHandshake: wgPeer ? wgPeer.latestHandshake : peer.latest_handshake,
      transferRx: wgPeer ? wgPeer.transferRx : peer.transfer_rx,
      transferTx: wgPeer ? wgPeer.transferTx : peer.transfer_tx,
      endpoint: wgPeer ? wgPeer.endpoint : peer.endpoint,
    };
  });
}

/**
 * Get a single peer by ID
 */
function getById(id) {
  const db = getDb();
  return db.prepare('SELECT * FROM peers WHERE id = ?').get(id);
}

/**
 * Create a new peer
 */
async function create(data) {
  const nameErr = validatePeerName(data.name);
  if (nameErr) throw new Error(nameErr);

  const descErr = validateDescription(data.description);
  if (descErr) throw new Error(descErr);

  const db = getDb();

  // Generate keys (async, before transaction)
  const { privateKey, publicKey } = await generateKeyPair();
  const presharedKey = await generatePresharedKey();

  // null: whatever the server says (services/peerDns.js). Only a gateway gets it written down: it finds the names of this server through it.
  const peerDns = data.dns || (data.peerType === 'gateway' ? config.wireguard.dns.join(',') : null);
  const keepalive = data.persistentKeepalive || config.wireguard.persistentKeepalive;

  // Wrap IP allocation + INSERT in a transaction to prevent race conditions
  const insertPeer = db.transaction(() => {
    // Check for duplicate name
    const existing = db.prepare('SELECT id FROM peers WHERE name = ?').get(sanitize(data.name));
    if (existing) throw new Error('A peer with this name already exists');

    // Allocate IP inside transaction to prevent two peers getting the same IP
    const ip = getNextAvailableIp();
    if (!ip) throw new Error('No available IP addresses in subnet');

    const allowedIps = `${ip}/32`;

    const result = db.prepare(`
      INSERT INTO peers (name, description, public_key, private_key_encrypted, preshared_key_encrypted,
                         allowed_ips, dns, persistent_keepalive, enabled, tags, expires_at, group_id, peer_type, user_id, last_user_id, announce_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, @owner, (SELECT id FROM users WHERE id = @owner AND system_account IS NULL), ?)
    `).run(
      sanitize(data.name),
      sanitize(data.description) || null,
      publicKey,
      encrypt(privateKey),
      encrypt(presharedKey),
      allowedIps,
      peerDns,
      keepalive,
      sanitize(data.tags) || '',
      data.expiresAt || null,
      data.groupId || null,
      data.peerType || 'regular',
      // the person hears of it when the device is there (services/newDeviceNotice.js)
      (data.peerType || 'regular') === 'regular' ? Number(data.actorId) || 0 : null,
      { owner: data.userId != null ? Number(data.userId) : null }
    );

    return { peerId: result.lastInsertRowid, ip, allowedIps };
  });

  const { peerId, ip, allowedIps } = insertPeer();

  // Update WireGuard config and sync
  await rewriteWgConfig();

  // Promote newly-typed tag tokens into the registry so the Tags admin
  // card shows them as first-class entries rather than "nicht registriert".
  try {
    if (data.tags) require('./tags').ensureRegistered(data.tags);
  } catch (err) { logger.debug({ err: err.message }, 'tags.ensureRegistered (create)'); }

  // Log activity
  activity.log('peer_created', `Peer "${sanitize(data.name)}" created (${allowedIps})`, {
    source: 'admin',
    severity: 'success',
    details: { peerId, ip, publicKey: publicKey.substring(0, 8) + '...' },
  });

  logger.info({ peerId, name: data.name, ip }, 'Peer created');

  dns.scheduleRebuild();

  return {
    id: peerId,
    name: sanitize(data.name),
    publicKey,
    privateKey,
    presharedKey,
    allowedIps,
    ip,
    ip_address: ip,
    peer_type: data.peerType || 'regular',
    expires_at: data.expiresAt || null,
    user_id: data.userId != null ? Number(data.userId) : null,
  };
}

/**
 * Update a peer
 */
/**
 * Control events on the devices' push streams (services/notify/control.js).
 * fn(control) — best-effort, never throws, never fails the peer action.
 */
function pushControl(fn) {
  try { fn(require('./notify/control')); } catch (err) {
    logger.debug({ err: err.message }, 'push control event not sent');
  }
}

/**
 * „Fernwartung per SSH“ of a gateway (services/gatewaySsh/gateway.js peerChanged): deleted → its sessions end, its
 * pinned host key goes; disabled / renamed → the plugin „Fernzugriff“ hears it. Never throws.
 */
function gatewaySshPeerChanged(before, after) {
  try { if (before && before.peer_type === 'gateway') require('./gatewaySsh/gateway').peerChanged(before, after); } catch (err) { logger.debug({ err: err.message }, 'gateway ssh peer change not handled'); }
}

/** Before peers are disabled or deleted → end(cause): their open remote sessions (services/remote/revoke.js). */
function remoteSessionsOf(ids) { return require('./remote/revoke').peers(ids); }

const ipOf = (p) => String(p.allowed_ips || '').split(',')[0].split('/')[0].trim();

/** Fields of a peer row that end up in its client config (getClientConfig). */
const CONFIG_FIELDS = ['private_key_encrypted', 'preshared_key_encrypted', 'allowed_ips', 'dns', 'persistent_keepalive'];

/** Control events for a peer row that changed from `before` to `after`. */
function announcePeerChange(before, after) {
  if (!before || !after) return;
  pushControl((control) => {
    if ((before.enabled ? 1 : 0) !== (after.enabled ? 1 : 0)) control.peerState([after.id], !!after.enabled);
    if (CONFIG_FIELDS.some((f) => (before[f] == null ? null : before[f]) !== (after[f] == null ? null : after[f]))) {
      control.configChanged({ peerIds: [after.id] });
    }
    if ((before.group_id == null ? null : before.group_id) !== (after.group_id == null ? null : after.group_id)) {
      control.policyChanged({ peerIds: [after.id] });
    }
  });
}

async function update(id, data, { by = null, keepUnknown = false, endAccesses = false } = {}) {
  const db = getDb();
  if (data.enabled) await freshKeys([Number(id)]);
  let peer = db.prepare('SELECT * FROM peers WHERE id = ?').get(id);
  if (!peer) throw new Error('Peer not found');

  if (data.name !== undefined) {
    const nameErr = validatePeerName(data.name);
    if (nameErr) throw new Error(nameErr);

    const dup = db.prepare('SELECT id FROM peers WHERE name = ? AND id != ?').get(sanitize(data.name), id);
    if (dup) throw new Error('A peer with this name already exists');
  }

  if (data.description !== undefined) {
    const descErr = validateDescription(data.description);
    if (descErr) throw new Error(descErr);
  }

  // Validate dns — must be comma-separated valid IPs, no newlines
  if (data.dns !== undefined && data.dns) {
    if (/[\r\n]/.test(data.dns)) {
      throw new Error('DNS must not contain newline characters');
    }
    const dnsEntries = data.dns.split(',').map(s => s.trim());
    for (const entry of dnsEntries) {
      if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(entry)) {
        throw new Error('Invalid DNS server IP: ' + entry);
      }
    }
  }

  // Validate persistentKeepalive — must be integer 0-65535, no newlines
  if (data.persistentKeepalive !== undefined && data.persistentKeepalive !== null) {
    if (typeof data.persistentKeepalive === 'string' && /[\r\n]/.test(data.persistentKeepalive)) {
      throw new Error('PersistentKeepalive must not contain newline characters');
    }
    const pk = parseInt(data.persistentKeepalive, 10);
    if (isNaN(pk) || pk < 0 || pk > 65535) {
      throw new Error('PersistentKeepalive must be 0-65535');
    }
    data.persistentKeepalive = pk;
  }

  // Handle expires_at: explicit null clears expiry, undefined means no change
  const expiresAtValue = data.expiresAt !== undefined
    ? (data.expiresAt || null)
    : undefined;

  // Handle group_id: explicit null clears group, undefined means no change
  const groupIdValue = data.groupId !== undefined ? (data.groupId || null) : undefined;

  // Handle user_id: explicit null clears owner, undefined means no change
  const userIdValue = data.userId !== undefined ? (data.userId == null ? null : Number(data.userId)) : undefined;

  // to another person: without what it could reach before, and that before it may be on
  const given = userIdValue === undefined ? { lost: [], ended: 0, after: async () => true } : require('./deviceGrants').give([peer.id], userIdValue, { keepUnknown, endAccesses });
  const { lost } = given;
  // on only with keys of its own: its access may have ended again while they were made
  const save = db.prepare(`
    UPDATE peers SET
      name = COALESCE(?, name),
      description = COALESCE(?, description),
      dns = CASE WHEN ? = 1 THEN ? ELSE dns END,
      persistent_keepalive = COALESCE(?, persistent_keepalive),
      off_reason = CASE WHEN ? IS NULL THEN off_reason ELSE NULL END,
      enabled = COALESCE(?, enabled),
      tags = COALESCE(?, tags),
      expires_at = CASE WHEN ? = 1 THEN ? ELSE expires_at END,
      group_id = CASE WHEN ? = 1 THEN ? ELSE group_id END,
      user_id = CASE WHEN ? = 1 THEN ? ELSE user_id END,
      updated_at = datetime('now')
    WHERE id = ? AND (? = 0 OR enabled = 1 OR new_keys = 0)
  `);
  try { while (!save.run(
    data.name !== undefined ? sanitize(data.name) : null,
    data.description !== undefined ? sanitize(data.description) : null,
    data.dns === undefined ? 0 : 1, // emptied: as the server says
    data.dns || (peer.peer_type === 'gateway' ? config.wireguard.dns.join(',') : null),
    data.persistentKeepalive || null,
    data.enabled !== undefined ? (data.enabled ? 1 : 0) : null,
    data.enabled !== undefined ? (data.enabled ? 1 : 0) : null,
    data.tags !== undefined ? sanitize(data.tags) : null,
    expiresAtValue !== undefined ? 1 : 0,
    expiresAtValue !== undefined ? expiresAtValue : null,
    groupIdValue !== undefined ? 1 : 0,
    groupIdValue !== undefined ? groupIdValue : null,
    userIdValue !== undefined ? 1 : 0,
    userIdValue !== undefined ? userIdValue : null,
    id, data.enabled ? 1 : 0
  ).changes) {
    await freshKeys([Number(id)]);
    peer = db.prepare('SELECT * FROM peers WHERE id = ?').get(id);
    if (!peer) throw new Error('Peer not found');
  } } catch (err) { await given.after({ by }); throw err; }

  // Before the WireGuard rewrite: a disabled device still hears it through the tunnel.
  const settled = await given.after({ by });
  const updated = db.prepare('SELECT * FROM peers WHERE id = ?').get(id);
  announcePeerChange(peer, updated);
  gatewaySshPeerChanged(peer, updated);
  if (peer.enabled && !updated.enabled) remoteSessionsOf([id])();

  await rewriteWgConfig();

  // See peers.create: promote typed tag tokens into the registry.
  try {
    if (data.tags !== undefined && data.tags) require('./tags').ensureRegistered(data.tags);
  } catch (err) { logger.debug({ err: err.message }, 'tags.ensureRegistered (update)'); }

  activity.log('peer_updated', `Peer "${peer.name}" updated`, {
    source: 'admin',
    severity: 'info',
    details: { peerId: id, ...(peer.enabled === updated.enabled ? {} : { enabled: updated.enabled === 1 }), ...(by === null ? {} : { userId: by }) },
  });

  dns.scheduleRebuild();

  return lost.length || given.ended ? { ...getById(id), grants_removed: lost.length ? lost[0].addresses : [], accesses_ended: given.ended, web_pending: !settled } : getById(id);
}

/**
 * Delete a peer
 */
async function remove(id) {
  const db = getDb();
  const peer = db.prepare('SELECT * FROM peers WHERE id = ?').get(id);
  if (!peer) throw new Error('Peer not found');

  // Block deleting a gateway that is the failover HOME of currently
  // pivoted loopback routes. original_peer_id has FK ON DELETE SET NULL, so
  // deleting here would silently null the home anchor and make the loopback
  // resolution mis-forward to the sibling's own localhost. The admin must
  // restore (bring the home back) or permanently relocate first.
  {
    const n = db.prepare(
      "SELECT COUNT(*) AS n FROM routes WHERE original_peer_id = ? AND target_kind = 'gateway'"
    ).get(id).n;
    if (n > 0) {
      throw new Error(`gateway_is_failover_home: ${n} route(s) are currently failed over to this gateway as their home; restore or permanently relocate them first`);
    }
  }

  const publicKey = peer.public_key;
  const endRemote = remoteSessionsOf([id]);
  const addresses = peer.peer_type === 'gateway' ? require('./homeDhcp').endsWith([id]) : [];
  // Delete the peer row and its access rules atomically.
  let lost = [];
  let filters = []; // gateways whose DNS filter got other numbers of devices
  db.transaction(() => {
    lost = require('./deviceAccess').endWith([id]);
    if (peer.peer_type === 'gateway') filters = require('./homeDns').keepDevices([id]);
    db.prepare('DELETE FROM peers WHERE id = ?').run(id);
    require('./caddySync').release([ipOf(peer)]);
    require('./accessRules').deleteForTarget('peer', id);
  })();
  gatewaySshPeerChanged(peer, null);
  endRemote('device_deleted');
  require('./homeDhcp').noteEnded(addresses);
  for (const g of filters) require('./gatewayFeatures').notifyGateway(g);

  // Unlink routes pointing to this peer
  db.prepare('UPDATE routes SET peer_id = NULL WHERE peer_id = ?').run(id);
  // target_peer_id has no FK (SQLite ALTER TABLE ADD COLUMN drops the
  // REFERENCES clause), so manually disable and unlink gateway-routed
  // targets that pointed at this peer. Leaving them enabled would
  // produce broken Caddy config (empty upstream) after sync.
  db.prepare("UPDATE routes SET target_peer_id = NULL, enabled = 0 WHERE target_peer_id = ? AND target_kind = 'gateway'").run(id);
  // Same situation for rdp_routes.gateway_peer_id: FK declared via ALTER
  // TABLE is silently ignored by older SQLite, so a deleted gateway peer
  // would leave dangling rdp_routes pointing at a non-existent id. Null
  // out the pointer and flip access_mode back to internal so the UI
  // shows a clear "not configured" state instead of a broken gateway.
  try {
    db.prepare("UPDATE rdp_routes SET gateway_peer_id = NULL, access_mode = 'internal' WHERE gateway_peer_id = ?").run(id);
  } catch (err) { logger.warn({ err: err.message, peerId: id }, 'peer delete: clearing rdp_routes gateway link failed'); }
  // Drop state-machine cache for this gateway so a later peer reusing
  // the id (unlikely but possible) doesn't start with stale transitions.
  try {
    const gw = require('./gateways');
    if (gw && gw._smCache && typeof gw._smCache.delete === 'function') gw._smCache.delete(id);
    if (gw && gw._offlinePage && typeof gw._offlinePage.delete === 'function') gw._offlinePage.delete(id);
  } catch { /* cache cleanup only; a missing/unloaded gateways module has nothing cached */ }

  await rewriteWgConfig();

  // Explicitly remove from running interface (syncconf doesn't remove peers)
  if (publicKey) {
    await takeOut([publicKey]);
  }

  // Push the disabled-route state to Caddy so requests to those domains
  // stop being proxied to a now-non-existent gateway. Late-require to
  // avoid the routes ↔ peers circular import.
  // Tried on until it works: its access lists let in the address of this device.
  if (lost.length) await require('./deviceGrants').settle(lost);
  else await require('./caddySync').syncUntilDone('peers_deleted');
  require('./emptyLists').report();

  activity.log('peer_deleted', `Peer "${peer.name}" deleted`, {
    source: 'admin',
    severity: 'warning',
    details: { peerId: id, name: peer.name, hostname: peer.hostname || null, ip: peer.allowed_ips },
  });

  logger.info({ peerId: id, name: peer.name }, 'Peer deleted');

  dns.scheduleRebuild();
}

/**
 * Toggle peer enabled/disabled
 */
/** by: the person who did it (id), when it was one: whoever switches it on again is told */
async function toggle(id, { by = null, reason = null } = {}) {
  const db = getDb();
  let peer = db.prepare('SELECT * FROM peers WHERE id = ?').get(id);
  if (!peer) throw new Error('Peer not found');

  const newState = peer.enabled ? 0 : 1;
  // on only with keys of its own: its access may have ended again while they were made
  const save = db.prepare('UPDATE peers SET enabled = ?, off_reason = ?, updated_at = datetime(\'now\') WHERE id = ? AND (? = 0 OR new_keys = 0)');
  while (!save.run(newState, newState ? null : reason, id, newState).changes) {
    await freshKeys([peer.id]);
    peer = db.prepare('SELECT * FROM peers WHERE id = ?').get(id);
    if (!peer) throw new Error('Peer not found');
  }
  gatewaySshPeerChanged(peer, { ...peer, enabled: newState });
  if (!newState) remoteSessionsOf([id])();

  // Before the WireGuard rewrite / removePeer: the device still hears it through the tunnel.
  pushControl((control) => control.peerState([peer.id], !!newState));

  await rewriteWgConfig();

  // wg syncconf does not remove peers that were deleted from the config —
  // it only adds/updates. Explicitly remove the peer from the running
  // interface so the client is disconnected immediately.
  if (!newState && peer.public_key) {
    await takeOut([peer.public_key]);
  }

  activity.log(
    newState ? 'peer_enabled' : 'peer_disabled',
    `Peer "${peer.name}" ${newState ? 'enabled' : 'disabled'}`,
    { source: 'admin', severity: 'info', details: { peerId: id, ...(by === null ? {} : { userId: by }) } }
  );

  dns.scheduleRebuild();

  return { ...peer, enabled: newState };
}

/**
 * Set or clear the internal DNS hostname for a peer.
 *
 * Policy:
 *  - source='admin': always wins. Overwrites any prior hostname.
 *  - source='agent': only writes if the peer currently has no hostname
 *    OR the existing hostname_source is 'agent' or 'stale'. Sticky-admin
 *    means agent auto-reports don't clobber an admin-curated value.
 *  - On a collision (another device, a route or the portal under the same
 *    name): source='agent' auto-appends -2, -3, … inside a transaction so
 *    concurrent agents can't both claim the same suffix; source='admin'
 *    throws dns.HostnameUnavailableError with a suggestion.
 *  - Logs an activity event on change (old → new) for incident response.
 *  - Triggers a debounced DNS rebuild.
 *
 * @param {number} peerId
 * @param {string|null} rawHostname Null clears the hostname
 * @param {'admin'|'agent'} source
 * @returns {{ peer:object, assigned:string|null, changed:boolean }}
 */
function setHostname(peerId, rawHostname, source) {
  if (source !== 'admin' && source !== 'agent') {
    throw new Error('invalid hostname source');
  }

  const db = getDb();
  const peer = db.prepare('SELECT * FROM peers WHERE id = ?').get(peerId);
  if (!peer) throw new Error('Peer not found');

  const previous = peer.hostname || null;
  const previousSource = peer.hostname_source || null;

  // Explicit clear
  if (rawHostname === null || rawHostname === '') {
    if (source === 'agent' && previousSource === 'admin') {
      return { peer, assigned: previous, changed: false };
    }
    db.prepare(`
      UPDATE peers SET hostname = NULL, hostname_source = NULL,
        hostname_reported_at = NULL, updated_at = datetime('now')
      WHERE id = ?
    `).run(peerId);
    if (previous) {
      activity.log('peer_hostname_changed',
        `Peer "${peer.name}" hostname cleared (was "${previous}")`,
        { source: source === 'admin' ? 'admin' : 'api', severity: 'info',
          details: { peerId, previous, assigned: null, source } });
    }
    dns.scheduleRebuild();
    return { peer: { ...peer, hostname: null }, assigned: null, changed: !!previous };
  }

  // Sticky-admin: agent cannot overwrite an admin value.
  if (source === 'agent' && previousSource === 'admin') {
    logger.debug({ peerId, previous, attempt: rawHostname },
      'Hostname report ignored: sticky admin source');
    return { peer, assigned: previous, changed: false };
  }

  const normalized = dns.normalizeHostname(rawHostname);
  dns.strictHostnameAssert(normalized);

  // No-op if unchanged
  if (previous && previous.toLowerCase() === normalized) {
    return { peer, assigned: previous, changed: false };
  }

  // A name the admin gives is never changed silently: a taken one is refused
  // with a suggestion (dns.HostnameUnavailableError). A name the device
  // reports itself gets -2, -3, … appended as before.
  const assigned = dns.reserveUniqueHostname(normalized, peerId, (finalHostname) => {
    db.prepare(`
      UPDATE peers SET hostname = ?, hostname_source = ?,
        hostname_reported_at = datetime('now'), updated_at = datetime('now')
      WHERE id = ?
    `).run(finalHostname, source, peerId);
  }, { onClash: source === 'admin' ? 'reject' : 'suffix' });

  // The device reports a taken name on every heartbeat and gets the same
  // suffix again: nothing changed, nothing to log or rebuild.
  if (previous && previous.toLowerCase() === assigned && previousSource === source) {
    return { peer, assigned: previous, changed: false };
  }

  activity.log('peer_hostname_changed',
    `Peer "${peer.name}" hostname "${previous || '∅'}" → "${assigned}"`,
    { source: source === 'admin' ? 'admin' : 'api', severity: 'info',
      details: { peerId, previous, assigned, source } });

  dns.scheduleRebuild();

  return { peer: { ...peer, hostname: assigned, hostname_source: source },
    assigned, changed: true };
}

/**
 * Mark all agent-reported hostnames as 'stale' after a backup restore.
 * Returns the number of rows affected. Called from services/backup.js.
 */
function markHostnamesStale() {
  const db = getDb();
  const result = db.prepare(`
    UPDATE peers
    SET hostname_source = 'stale', hostname_reported_at = NULL
    WHERE hostname_source IN ('agent', 'stale') AND hostname IS NOT NULL
  `).run();
  if (result.changes > 0) {
    logger.info({ changes: result.changes }, 'Post-restore: marked agent hostnames as stale');
    dns.scheduleRebuild();
  }
  return result.changes;
}

/**
 * Generate client WireGuard config for a peer
 */
async function getClientConfig(id) {
  const db = getDb();
  const peer = db.prepare('SELECT * FROM peers WHERE id = ?').get(id);
  if (!peer) throw new Error('Peer not found');

  const privateKey = peer.private_key_encrypted ? decrypt(peer.private_key_encrypted) : '<PRIVATE_KEY>';
  const presharedKey = peer.preshared_key_encrypted ? decrypt(peer.preshared_key_encrypted) : null;

  // Derive server public key from server private key in wg config
  let serverPublicKey = '<SERVER_PUBLIC_KEY>';
  try {
    const wgConf = fs.readFileSync(config.wireguard.configPath, 'utf-8');
    const privKeyMatch = wgConf.match(/PrivateKey\s*=\s*(.+)/);
    if (privKeyMatch) {
      const { derivePublicKey } = require('../utils/crypto');
      serverPublicKey = await derivePublicKey(privKeyMatch[1].trim());
    }
  } catch (err) { logger.debug({ err: err.message }, 'could not derive server public key; config keeps the placeholder'); }

  const ip = peer.allowed_ips.split('/')[0];
  const dns = require('./peerDns').of(peer);

  let conf = `[Interface]
PrivateKey = ${privateKey}
Address = ${ip}/32
DNS = ${dns}
`;

  if (config.wireguard.mtu) {
    conf += `MTU = ${config.wireguard.mtu}\n`;
  }

  conf += `
[Peer]
PublicKey = ${serverPublicKey}
`;

  if (presharedKey) {
    conf += `PresharedKey = ${presharedKey}\n`;
  }

  conf += `Endpoint = ${config.wireguard.host}:${config.wireguard.port}
AllowedIPs = ${config.wireguard.allowedIps}
PersistentKeepalive = ${peer.persistent_keepalive || 25}
`;

  return conf;
}

/**
 * Serialize rewriteWgConfig() so two concurrent peer mutations can't race
 * each other between the SELECT, writeFile, and wg syncconf — a late
 * second writer could otherwise clobber the first's state or install a
 * DB-inconsistent wg0.conf. Callers chain onto the in-flight promise.
 */
let _wgRewriteChain = Promise.resolve();

/**
 * opts.strict: throw when wg0.conf cannot be written or `wg syncconf` fails
 * instead of only logging it — "Schlüssel erneuern" (rotateKeys) puts the old
 * keys back then. Without it, as always: errors are logged, never thrown.
 */
async function rewriteWgConfig(opts = {}) {
  const run = () => _rewriteWgConfigInner(opts);
  const task = _wgRewriteChain.then(run, run);
  _wgRewriteChain = task.catch(() => {});
  return task;
}

// ─── What the running interface did not take over yet ────────────────────────
// `wg syncconf` or `wg … remove` failed while the interface is up: the database says who may be in, the interface not yet.
// Said to whoever changed it (vpnPending), and tried again until it holds.
const RETRY_WG_MS = 30000;
const strayKeys = new Set();
let wgBehind = false;
let wgRetry = null;

const vpnPending = () => wgBehind || strayKeys.size > 0;
function retryWg() {
  if (wgRetry || !vpnPending()) return;
  wgRetry = setTimeout(() => { wgRetry = null; settleWg().catch((err) => logger.warn({ err: err.message }, 'the running WireGuard interface is still behind')); }, module.exports._retryWgMs || RETRY_WG_MS);
  if (wgRetry.unref) wgRetry.unref();
}
/** Keys out of the running interface: `wg syncconf` only adds and changes. */
async function takeOut(keys) {
  for (const key of keys.filter(Boolean)) {
    let out = false;
    try { out = (await wireguard.removePeer(key)) !== null; } catch (err) { logger.warn({ err: err.message }, 'removing peer from running WireGuard interface failed'); }
    if (out) strayKeys.delete(key); else strayKeys.add(key);
  }
  // no interface, nobody in it
  if (vpnPending() && !(await wireguard.isInterfaceUp().catch(() => false))) { strayKeys.clear(); wgBehind = false; }
  retryWg();
}
/** Once more: the whole config, and what has to be out. At the start as well, for devices switched off before. */
async function settleWg() {
  const allowed = new Set(getDb().prepare('SELECT public_key FROM peers WHERE enabled = 1').all().map((p) => p.public_key));
  for (const k of [...strayKeys]) if (allowed.has(k)) strayKeys.delete(k);
  await rewriteWgConfig();
  const off = new Set(getDb().prepare('SELECT public_key FROM peers WHERE enabled = 0').all().map((p) => p.public_key));
  const inside = await wireguard.getStatus().then((s) => ((s && s.peers) || []).map((p) => p.publicKey), () => []);
  await takeOut([...new Set([...strayKeys, ...inside.filter((k) => off.has(k))])]);
  return !vpnPending();
}

/**
 * New keys for devices whose access ended (deviceAccess.js): whoever still has the old config does not get in with it when the
 * device is on again. Only while they are off, so the interface does not hear of it. → how many
 */
async function freshKeys(ids) {
  let n = 0;
  for (const p of ids.length ? getDb().prepare(`SELECT * FROM peers WHERE enabled = 0 AND new_keys = 1 AND id IN (${ids.map(() => '?').join(',')})`).all(...ids) : []) {
    const k = await newKeys();
    const now = getDb().prepare("SELECT datetime('now') AS t").get().t;
    const done = getDb().transaction(() => {
      // somebody else was faster: those keys may be on the device already
      if (!getDb().prepare('UPDATE peers SET new_keys = 0 WHERE id = ? AND enabled = 0 AND new_keys = 1').run(p.id).changes) return false;
      getDb().prepare(SET_KEYS).run(k.publicKey, encrypt(k.privateKey), encrypt(k.presharedKey), now, null, p.id);
      return true;
    })();
    if (!done) continue;
    require('./deviceAccess').endedDone([p.id]);
    activity.log('peer_keys_rotated', `Keys of peer "${p.name}" renewed: its access had ended`, { source: 'system', severity: 'info', details: { peerId: p.id, publicKey: keyPrefix(k.publicKey), previousPublicKey: keyPrefix(p.public_key) } });
    await takeOut([p.public_key]);
    n += 1;
  }
  return n;
}

async function _rewriteWgConfigInner({ strict = false } = {}) {
  const now = new Date();
  const db = getDb();
  // A gateway with the transport `direct` or `local` (container gateways of
  // CON10ER, services/gatewayEndpoint.js) is no WireGuard peer: its tunnel IP
  // stays reserved, but wg0.conf does not carry it.
  const peers = db.prepare(`SELECT p.* FROM peers p LEFT JOIN gateway_meta gm ON gm.peer_id = p.id
    WHERE p.enabled = 1 AND (gm.transport IS NULL OR gm.transport = 'tunnel')`).all()
    .filter(p => !require('./accessRules').isDenied('peer', p.id, now));

  try {
    // Read existing config to preserve Interface section
    let existingConf = '';
    try {
      existingConf = fs.readFileSync(config.wireguard.configPath, 'utf-8');
    } catch {
      logger.warn('No existing WG config found, cannot rewrite');
      return;
    }

    // Extract Interface section by splitting on [Peer] or # Peer: markers
    // Use split instead of lazy regex to correctly capture the full Interface body
    // even when no [Peer] blocks exist
    const peerSplit = existingConf.split(/\n(?=\[Peer\]|\#\s*Peer:)/);
    const ifaceSection = peerSplit[0];
    if (!ifaceSection || !ifaceSection.includes('[Interface]')) {
      logger.error('Could not parse Interface section from WG config');
      return;
    }

    let newConf = ifaceSection.trimEnd() + '\n';

    // Add peers
    for (const peer of peers) {
      newConf += `\n# Peer: ${peer.name}\n`;
      newConf += `[Peer]\n`;
      newConf += `PublicKey = ${peer.public_key}\n`;

      if (peer.preshared_key_encrypted) {
        const psk = decrypt(peer.preshared_key_encrypted);
        newConf += `PresharedKey = ${psk}\n`;
      }

      newConf += `AllowedIPs = ${peer.allowed_ips}\n`;

      if (peer.persistent_keepalive) {
        newConf += `PersistentKeepalive = ${peer.persistent_keepalive}\n`;
      }
    }

    // Atomic write: write to temp file, then rename (rename is atomic on POSIX).
    // Resolve symlinks first — entrypoint.sh creates /etc/wireguard/wg0.conf as
    // a symlink to /data/wireguard/wg0.conf so the WG config persists across
    // container restarts. fs.renameSync() replaces the symlink target with a
    // regular file at the link path, leaving /data/wireguard/wg0.conf empty
    // forever — every restart then boots WG with 0 peers until this code runs
    // again. Resolving realpath first means we replace the persistent file
    // and keep the symlink intact.
    let realPath;
    try {
      realPath = fs.realpathSync(config.wireguard.configPath);
    } catch {
      realPath = config.wireguard.configPath;
    }
    const tmpPath = realPath + '.tmp';
    fs.writeFileSync(tmpPath, newConf, { mode: 0o600 });
    fs.renameSync(tmpPath, realPath);
    logger.info({ peerCount: peers.length, path: realPath }, 'WireGuard config rewritten');

    // Sync with running interface
    const synced = await wireguard.syncConfig();
    wgBehind = synced === null;
    if (strict && synced === null) throw new Error('wg syncconf failed');
  } catch (err) {
    logger.error({ error: err.message }, 'Failed to rewrite WG config');
    wgBehind = true;
    if (strict) throw err;
  }
}

/**
 * Check for expired peers and disable them.
 * Called periodically from the background task in server.js.
 */
async function checkExpiredPeers() {
  const db = getDb();
  const now = new Date().toISOString();
  const expired = db.prepare(
    `SELECT * FROM peers WHERE expires_at IS NOT NULL AND expires_at < ? AND enabled = 1`
  ).all(now);

  if (expired.length === 0) return;

  let needSync = false;
  for (const peer of expired) {
    db.prepare('UPDATE peers SET enabled = 0, updated_at = datetime(\'now\') WHERE id = ?').run(peer.id);

    activity.log('peer_expired', `Peer "${peer.name}" expired and was disabled`, {
      source: 'system',
      severity: 'warning',
      details: { peerId: peer.id, expiresAt: peer.expires_at },
    });

    logger.info({ peerId: peer.id, name: peer.name, expiresAt: peer.expires_at }, 'Peer expired and disabled');
    needSync = true;
  }

  if (needSync) {
    pushControl((control) => control.peerState(expired.map((p) => p.id), false));
    remoteSessionsOf(expired.map((p) => p.id))('device_expired');
    await rewriteWgConfig();
    await takeOut(expired.map((p) => p.public_key));
  }
}

/**
 * Devices that a transaction of somebody else switches off (users.remove). Call it before; what it gives, after: their
 * remote sessions end, they hear it, and they leave the running interface.
 */
function leaving(ids) {
  const endRemote = remoteSessionsOf(ids);
  const keys = ids.length ? getDb().prepare(`SELECT public_key FROM peers WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids).map((p) => p.public_key).filter(Boolean) : [];
  return async () => {
    if (!ids.length) return;
    pushControl((control) => control.peerState(ids, false));
    endRemote('device_disabled');
    await rewriteWgConfig();
    await takeOut(keys);
    dns.scheduleRebuild();
  };
}

/**
 * Batch enable, disable, or delete peers.
 * Returns the count of affected peers.
 */
async function batch(action, ids, { by = null, reason = null } = {}) {
  if (!['enable', 'disable', 'delete'].includes(action)) {
    throw new Error('Invalid batch action');
  }
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new Error('No IDs provided');
  }

  let addresses = [];
  let filters = []; // gateways whose DNS filter got other numbers of devices
  const db = getDb();

  // Validate all IDs exist
  const placeholders = ids.map(() => '?').join(',');
  const existing = db.prepare(`SELECT id, name, hostname FROM peers WHERE id IN (${placeholders})`).all(...ids);
  if (existing.length !== ids.length) {
    const found = new Set(existing.map(p => p.id));
    const missing = ids.filter(id => !found.has(id));
    throw new Error(`Peers not found: ${missing.join(', ')}`);
  }

  const names = existing.map(p => p.name);
  const gatewaysBefore = db.prepare(`SELECT id, name, enabled, peer_type FROM peers WHERE peer_type = 'gateway' AND id IN (${placeholders})`).all(...ids);
  // Collect public keys before deletion for explicit removal from running interface
  const pubKeys = (action === 'disable' || action === 'delete')
    ? db.prepare(`SELECT public_key FROM peers WHERE id IN (${placeholders})`).all(...ids).map(p => p.public_key).filter(Boolean)
    : [];

  const endRemote = action === 'enable' ? null : remoteSessionsOf(ids);
  let lost = [];
  if (action === 'enable') {
    // each only with keys of its own: an access may have ended again while they were made
    const waiting = db.prepare(`SELECT 1 FROM peers WHERE enabled = 0 AND new_keys = 1 AND id IN (${placeholders})`);
    do {
      await freshKeys(ids);
      db.prepare(`UPDATE peers SET enabled = 1, off_reason = NULL, updated_at = datetime('now') WHERE id IN (${placeholders}) AND new_keys = 0`).run(...ids);
    } while (waiting.get(...ids));
  } else if (action === 'disable') {
    db.prepare(`UPDATE peers SET off_reason = CASE WHEN enabled = 1 THEN ? ELSE off_reason END, enabled = 0, updated_at = datetime('now') WHERE id IN (${placeholders})`).run(reason, ...ids);
  } else if (action === 'delete') {
    // Block deleting any gateway that is the failover HOME of currently
    // pivoted loopback routes (FK ON DELETE SET NULL would silently null
    // the home anchor — see remove()). Guard before the transaction.
    const homeBlocked = db.prepare(
      `SELECT COUNT(*) AS n FROM routes WHERE target_kind = 'gateway' AND original_peer_id IN (${placeholders})`
    ).get(...ids).n;
    if (homeBlocked > 0) {
      throw new Error(`gateway_is_failover_home: ${homeBlocked} route(s) are currently failed over to one of these gateways as their home; restore or permanently relocate them first`);
    }
    addresses = require('./homeDhcp').endsWith(ids);
    // Delete rows + their access rules atomically (one transaction).
    db.transaction(() => {
      lost = require('./deviceAccess').endWith(ids);
      filters = require('./homeDns').keepDevices(ids);
      require('./caddySync').release(db.prepare(`SELECT allowed_ips FROM peers WHERE id IN (${placeholders})`).all(...ids).map(ipOf));
      db.prepare(`DELETE FROM peers WHERE id IN (${placeholders})`).run(...ids);
      db.prepare(`UPDATE routes SET peer_id = NULL WHERE peer_id IN (${placeholders})`).run(...ids);
      db.prepare(`DELETE FROM access_rules WHERE target_type = 'peer' AND target_id IN (${placeholders})`).run(...ids);
    })();
  }

  if (action === 'enable' || action === 'disable') {
    pushControl((control) => control.peerState(existing.map((p) => p.id), action === 'enable'));
  }
  require('./homeDhcp').noteEnded(addresses);
  for (const g of filters) require('./gatewayFeatures').notifyGateway(g);
  for (const g of gatewaysBefore) gatewaySshPeerChanged(g, action === 'delete' ? null : { ...g, enabled: action === 'enable' ? 1 : 0 });
  if (endRemote) endRemote(action === 'delete' ? 'device_deleted' : 'device_disabled');

  await rewriteWgConfig();

  // Explicitly remove peers from running interface (syncconf doesn't remove)
  await takeOut(pubKeys);

  if (action === 'delete') {
    // whoever gets one of their addresses in the VPN next is in no list
    if (lost.length) await require('./deviceGrants').settle(lost, { by });
    else await require('./caddySync').syncUntilDone('peers_deleted');
  }
  const actionPast = action === 'enable' ? 'enabled' : action === 'disable' ? 'disabled' : 'deleted';
  activity.log(
    `batch_peers_${actionPast}`,
    `Batch ${actionPast} ${ids.length} peer(s): ${names.join(', ')}`,
    {
      source: 'admin',
      severity: action === 'delete' ? 'warning' : 'info',
      details: { peerIds: ids, action, ...(action === 'delete' ? { hostnames: existing.filter((p) => p.hostname).map((p) => ({ peerId: p.id, name: p.name, hostname: p.hostname })) } : {}), ...(by === null ? {} : { userId: by }) },
    }
  );

  logger.info({ action, peerIds: ids, count: ids.length }, `Batch ${actionPast} peers`);

  return ids.length;
}

function existingPeers(ids) {
  const db = getDb();
  const placeholders = ids.map(() => '?').join(',');
  const rows = db.prepare(`SELECT id, name, tags FROM peers WHERE id IN (${placeholders})`).all(...ids);
  if (rows.length !== new Set(ids).size) {
    const found = new Set(rows.map((p) => p.id));
    throw new Error(`Peers not found: ${ids.filter((id) => !found.has(id)).join(', ')}`);
  }
  return rows;
}

/**
 * Batch: put every peer into one group (null = no group). Groups only carry
 * the client policy and the sorting — no WireGuard rewrite needed.
 */
function batchGroup(ids, groupId) {
  const db = getDb();
  if (groupId != null && (!Number.isInteger(groupId) || !db.prepare('SELECT id FROM peer_groups WHERE id = ?').get(groupId))) {
    throw new Error('group not found');
  }
  const rows = existingPeers(ids);
  const placeholders = ids.map(() => '?').join(',');
  db.prepare(`UPDATE peers SET group_id = ?, updated_at = datetime('now') WHERE id IN (${placeholders})`).run(groupId, ...ids);
  activity.log('batch_peers_group', `Batch group of ${ids.length} peer(s): ${rows.map((p) => p.name).join(', ')}`, {
    source: 'admin', severity: 'info', details: { peerIds: ids, groupId },
  });
  return ids.length;
}

/**
 * Batch: add one tag to every peer (kept once, case-insensitive). The tag
 * follows the rules of the tag registry (services/tags.js).
 */
function batchAddTag(ids, rawTag) {
  const tagsSvc = require('./tags');
  const tag = tagsSvc.validTagName(rawTag);
  const rows = existingPeers(ids);
  const db = getDb();
  const upd = db.prepare("UPDATE peers SET tags = ?, updated_at = datetime('now') WHERE id = ?");
  let changed = 0;
  db.transaction(() => {
    for (const p of rows) {
      const tokens = tagsSvc.splitCsv(p.tags);
      if (tokens.some((t) => t.toLowerCase() === tag.toLowerCase())) continue;
      tokens.push(tag);
      upd.run(tokens.join(', '), p.id);
      changed++;
    }
  })();
  tagsSvc.ensureRegistered(tag);
  activity.log('batch_peers_tag', `Batch tag "${tag}" on ${ids.length} peer(s): ${rows.map((p) => p.name).join(', ')}`, {
    source: 'admin', severity: 'info', details: { peerIds: ids, tag },
  });
  return changed;
}

// ─── "Schlüssel erneuern" (docs/feature-key-rotation.md) ──────────────────
// A new key pair AND a new PresharedKey, always both. Who gets them how depends
// on the kind of peer (services/presharedKeys.js kindOf):
//   'app'      switched at once; the app hears config_changed and loads the new config
//   'manual'   switched at once; the admin hands out the new config (.conf / QR) —
//              only with an explicit confirmation (the tunnel breaks until then)
//   'gateway'  never here: services/gateways.js (startRekey / renewAccess)

/** An Error with a code the routes turn into an answer. */
function rotateError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

/** A fresh key pair + PSK, or rotateError('keygen_failed'). Nothing is changed yet. */
async function newKeys() {
  try {
    // through the module (not the names taken at load), so a test can make it fail
    const cryptoUtils = require('../utils/crypto');
    const { privateKey, publicKey } = await cryptoUtils.generateKeyPair();
    const presharedKey = await cryptoUtils.generatePresharedKey();
    if (!privateKey || !publicKey || !presharedKey) throw new Error('empty key');
    return { privateKey, publicKey, presharedKey };
  } catch (err) {
    logger.error({ err: err.message }, 'Generating WireGuard keys failed');
    throw rotateError('keygen_failed', 'WireGuard keys could not be generated');
  }
}

/** The first characters of a public key for logs and the audit trail — never the whole key. */
function keyPrefix(publicKey) { return publicKey ? String(publicKey).substring(0, 8) + '...' : null; }

/**
 * Traffic of the old keys up to now, before they leave the interface
 * (services/traffic.js counts per public key). Best effort.
 */
async function flushTraffic() {
  try { await require('./traffic').takeSnapshot(); } catch (err) {
    logger.debug({ err: err.message }, 'traffic snapshot before key rotation failed');
  }
}

const SET_KEYS = `UPDATE peers SET public_key = ?, private_key_encrypted = ?, preshared_key_encrypted = ?,
  keys_rotated_at = ?, keys_fetched_at = ?, updated_at = datetime('now') WHERE id = ?`;

/**
 * Put new keys on peer rows in one transaction, write wg0.conf (strict) and take
 * the old public keys off the running interface. If wg0.conf or `wg syncconf`
 * fails, every row gets its old keys back (rotateError 'wg_write_failed').
 * items: [{ before: <peer row>, keys: { privateKey, publicKey, presharedKey } }]
 */
async function applyKeys(items) {
  const db = getDb();
  const set = db.prepare(SET_KEYS);
  const now = db.prepare("SELECT datetime('now') AS t").get().t;
  db.transaction(() => {
    for (const it of items) {
      set.run(it.keys.publicKey, encrypt(it.keys.privateKey), encrypt(it.keys.presharedKey), now, null, it.before.id);
    }
  })();
  // Before the WireGuard rewrite (like update): an app still hears config_changed through the tunnel.
  for (const it of items) announcePeerChange(it.before, getById(it.before.id));
  try {
    await module.exports.rewriteWgConfig({ strict: true });
  } catch (err) {
    db.transaction(() => {
      for (const it of items) {
        const b = it.before;
        set.run(b.public_key, b.private_key_encrypted, b.preshared_key_encrypted, b.keys_rotated_at || null, b.keys_fetched_at || null, b.id);
      }
    })();
    // an app that already loaded the new config loads the old one again
    pushControl((control) => control.configChanged({ peerIds: items.map((it) => it.before.id) }));
    await module.exports.rewriteWgConfig();
    logger.error({ err: err.message, peerIds: items.map((it) => it.before.id) }, 'Key rotation rolled back: WireGuard config could not be written');
    throw rotateError('wg_write_failed', 'WireGuard config could not be written - keys restored');
  }
  // wg syncconf does not remove peers: the old keys must go explicitly
  await takeOut(items.filter((it) => it.before.public_key !== it.keys.publicKey).map((it) => it.before.public_key));
  return now;
}

/**
 * "Schlüssel erneuern" for one peer (not a gateway).
 * opts.confirmManual: required for a peer without an app (its tunnel breaks until
 * the admin hands out the new config) — rotateError('confirm_required') otherwise.
 * → { id, name, kind, public_key, keys_rotated_at }
 */
async function rotateKeys(id, { confirmManual = false } = {}) {
  const before = getById(id);
  if (!before) throw rotateError('not_found', 'Peer not found');
  const kind = require('./presharedKeys').kindOf(before);
  if (kind === 'gateway') throw rotateError('gateway', 'A gateway gets new keys through its own rekey');
  if (kind === 'manual' && !confirmManual) throw rotateError('confirm_required', 'Peer without an app: confirmation required');
  const keys = await newKeys();
  await flushTraffic();
  const at = await applyKeys([{ before, keys }]);
  activity.log('peer_keys_rotated', `Keys of peer "${before.name}" renewed (key pair and PresharedKey)`, {
    source: 'admin',
    severity: 'warning',
    details: { peerId: before.id, kind, publicKey: keyPrefix(keys.publicKey), previousPublicKey: keyPrefix(before.public_key) },
  });
  logger.info({ peerId: before.id, kind }, 'Peer keys rotated');
  return { id: before.id, name: before.name, kind, public_key: keys.publicKey, keys_rotated_at: at };
}

/**
 * "Schlüssel erneuern" for several peers: only peers with an app; peers without
 * one and gateways are skipped (they have their own single action).
 * → { rotated: [{ id, name }], skipped: [{ id, name, reason: 'manual' | 'gateway' }],
 *     failed: [{ id, name, reason: 'keygen_failed' | 'wg_write_failed' }] }
 */
async function batchRotateKeys(ids) {
  if (!Array.isArray(ids) || ids.length === 0) throw new Error('No IDs provided');
  existingPeers(ids);
  const db = getDb();
  const placeholders = ids.map(() => '?').join(',');
  const rows = db.prepare(`SELECT * FROM peers WHERE id IN (${placeholders}) ORDER BY name COLLATE NOCASE`).all(...ids);
  const kinds = require('./presharedKeys').kindsOf(rows);
  const result = { rotated: [], skipped: [], failed: [] };
  const items = [];
  for (const p of rows) {
    const kind = kinds.get(p.id);
    if (kind !== 'app') { result.skipped.push({ id: p.id, name: p.name, reason: kind }); continue; }
    try {
      items.push({ before: p, keys: await newKeys() });
    } catch (err) {
      result.failed.push({ id: p.id, name: p.name, reason: err.code || 'keygen_failed' });
    }
  }
  if (items.length) {
    await flushTraffic();
    try {
      await applyKeys(items);
      for (const it of items) result.rotated.push({ id: it.before.id, name: it.before.name });
    } catch (err) {
      for (const it of items) result.failed.push({ id: it.before.id, name: it.before.name, reason: err.code || 'wg_write_failed' });
    }
  }
  if (result.rotated.length) {
    activity.log('batch_peers_keys_rotated', `Keys of ${result.rotated.length} peer(s) renewed: ${result.rotated.map((p) => p.name).join(', ')}`, {
      source: 'admin',
      severity: 'warning',
      details: {
        peerIds: result.rotated.map((p) => p.id),
        publicKeys: items.filter((it) => result.rotated.some((r) => r.id === it.before.id)).map((it) => ({ peerId: it.before.id, publicKey: keyPrefix(it.keys.publicKey) })),
        skipped: result.skipped.map((p) => ({ peerId: p.id, reason: p.reason })),
        failed: result.failed.map((p) => ({ peerId: p.id, reason: p.reason })),
      },
    });
  }
  logger.info({ rotated: result.rotated.length, skipped: result.skipped.length, failed: result.failed.length }, 'Batch key rotation');
  return result;
}

/**
 * Key state of a peer for the dialogs ("WireGuard-Schlüssel", the wait for the
 * first handshake): no secret, only the public key and times.
 * handshake_at: epoch ms of the latest handshake of the CURRENT key (live from wg),
 * handshake_after_rotation: one since keys_rotated_at (the new key works).
 */
async function keyState(id) {
  const peer = getById(id);
  if (!peer) return null;
  let live = null;
  try {
    const st = await wireguard.getStatus();
    live = (st.peers || []).find((x) => x.publicKey === peer.public_key) || null;
  } catch (err) { logger.debug({ err: err.message }, 'wg status for key state unavailable'); }
  const handshakeMs = live && live.latestHandshake ? live.latestHandshake * 1000 : 0;
  const rotatedMs = peer.keys_rotated_at ? Date.parse(String(peer.keys_rotated_at).replace(' ', 'T') + 'Z') : 0;
  return {
    peer_id: peer.id,
    name: peer.name,
    kind: require('./presharedKeys').kindOf(peer),
    enabled: !!peer.enabled,
    public_key: peer.public_key,
    has_preshared_key: !!peer.preshared_key_encrypted,
    keys_created_at: peer.keys_rotated_at || peer.created_at || null,
    keys_rotated_at: peer.keys_rotated_at || null,
    keys_fetched_at: peer.keys_fetched_at || null,
    online: !!(live && live.isOnline),
    handshake_at: handshakeMs || null,
    handshake_after_rotation: !!(rotatedMs && handshakeMs && handshakeMs >= rotatedMs),
  };
}

/**
 * The app of a peer loaded its config (GET /api/v1/client/config): marks the
 * first load after a key rotation (step "App hat die neue Konfiguration geladen").
 */
function markKeysFetched(id) {
  try {
    getDb().prepare(`UPDATE peers SET keys_fetched_at = datetime('now')
      WHERE id = ? AND keys_rotated_at IS NOT NULL AND (keys_fetched_at IS NULL OR keys_fetched_at < keys_rotated_at)`).run(id);
  } catch (err) { logger.debug({ err: err.message, peerId: id }, 'marking the config load after a key rotation failed'); }
}

/**
 * Get all peer IDs owned by a user
 */
function peersOfOwner(userId) {
  if (userId == null) return [];
  return getDb().prepare('SELECT id FROM peers WHERE user_id = ?').all(userId).map(r => r.id);
}

module.exports = {
  getAll,
  freshKeys,
  settleWg,
  vpnPending,
  leaving,
  batchGroup,
  batchAddTag,
  getById,
  create,
  update,
  remove,
  toggle,
  getClientConfig,
  rewriteWgConfig,
  checkExpiredPeers,
  batch,
  setHostname,
  markHostnamesStale,
  peersOfOwner,
  rotateKeys,
  batchRotateKeys,
  keyState,
  markKeysFetched,
  applyKeys,
  newKeys,
  keyPrefix,
  flushTraffic,
};
