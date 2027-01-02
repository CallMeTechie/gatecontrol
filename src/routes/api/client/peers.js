'use strict';

const { Router } = require('express');
const config = require('../../../../config/default');
const peers = require('../../../services/peers');
const tokens = require('../../../services/tokens');
const logger = require('../../../utils/logger');
const activity = require('../../../services/activity');
const { validatePeerName } = require('../../../utils/validate');
const { requireLimit, requireFeature } = require('../../../middleware/license');
const { hostnameReportLimiter } = require('../../../middleware/rateLimit');
const { getDb } = require('../../../db/connection');
const {
  clientLabel,
  requirePeerOwnership,
  verifyMachineBinding,
  isBindingActive,
  hashConfig,
  FINGERPRINT_RE,
} = require('./helpers');

const router = Router();

const peerCountFn = () => getDb().prepare('SELECT COUNT(*) as count FROM peers').get().count;

/**
 * POST /api/v1/client/register
 * Register a desktop client as a new peer
 * Body: { hostname, platform, clientVersion }
 * Returns: { ok, peerId, config, hash }
 */
router.post('/register', requireLimit('vpn_peers', peerCountFn), async (req, res) => {
  try {
    const { hostname, platform, clientVersion, peerId: existingPeerId } = req.body;

    if (!hostname || typeof hostname !== 'string') {
      return res.status(400).json({ ok: false, error: req.t ? req.t('error.client.hostname_required') : 'Hostname is required' });
    }

    // If token is already bound to a peer, only allow re-registration for that peer
    if (req.tokenAuth && req.tokenPeerId != null) {
      const boundPeer = peers.getById(req.tokenPeerId);
      if (!boundPeer) {
        return res.status(404).json({ ok: false, error: 'Bound peer no longer exists' });
      }

      // Bind machine fingerprint on re-registration if not yet bound
      if (isBindingActive(req)) {
        const token = tokens.getById(req.tokenId);
        if (!token.machine_fingerprint) {
          const fp = req.headers['x-machine-fingerprint'];
          if (!fp || !FINGERPRINT_RE.test(fp)) {
            return res.status(400).json({ ok: false, error: req.t ? req.t('error.client.fingerprint_invalid') : 'Valid machine fingerprint required for binding' });
          }
          tokens.bindMachineFingerprint(req.tokenId, fp);
        } else {
          if (!verifyMachineBinding(req, res)) return;
        }
      }

      // Update description with latest client version
      const db = getDb();
      try {
        db.prepare('UPDATE peers SET description = ? WHERE id = ?')
          .run(`${clientLabel(platform)} (${platform || 'unknown'}, v${clientVersion || '?'})`, boundPeer.id);
      } catch (err) { logger.debug({ err: err.message, peerId: boundPeer.id }, 'updating peer description failed'); }

      const peerConfig = await peers.getClientConfig(boundPeer.id);
      const hash = hashConfig(peerConfig);
      return res.json({ ok: true, peerId: boundPeer.id, peerName: boundPeer.name, config: peerConfig, hash });
    }

    const db = getDb();
    let peer = null;
    let isNew = false;

    // Adopting an existing peer (by id or hostname) is only safe for session
    // auth (admin UI — already authorized for every peer). An unbound API
    // token reaching this point must NOT be able to claim a foreign peer and
    // receive its private key: peer ids are sequential and peer names are
    // guessable. A token only ever obtains a peer via create-and-bind below;
    // re-registration of an already-owned peer goes through the bound
    // early-return path above. Admin onboarding that wants a token tied to a
    // specific peer issues a pre-bound token (tokens.create({ peerId })).
    if (!req.tokenAuth) {
      // 1. Check if client already has a registered peerId
      if (existingPeerId) {
        peer = peers.getById(Number(existingPeerId));
        if (peer) {
          logger.info({ peerId: peer.id, hostname }, 'Client reconnected with existing peer');
        }
      }

      // 2. Check if a peer with same hostname already exists
      if (!peer) {
        const baseName = hostname.replace(/[^\w.\-]/g, '_').substring(0, 50);
        const existing = db.prepare('SELECT * FROM peers WHERE name = ?').get(baseName);
        if (existing) {
          peer = existing;
          logger.info({ peerId: peer.id, hostname }, 'Client matched existing peer by hostname');
        }
      }
    }

    // 3. Create new peer only if none found
    if (!peer) {
      const baseName = hostname.replace(/[^\w.\-]/g, '_').substring(0, 50);
      const nameErr = validatePeerName(baseName);
      if (nameErr) {
        return res.status(400).json({ ok: false, error: req.t ? req.t('error.client.invalid_hostname') : 'Invalid hostname for peer name' });
      }

      // Since a token-authenticated client never adopts an existing peer
      // (see guard above), two distinct machines reporting the same hostname
      // must each get their own peer. Disambiguate the name on collision so
      // create() does not fail the unique-name constraint.
      let uniqueName = baseName;
      for (let suffix = 2; db.prepare('SELECT 1 FROM peers WHERE name = ?').get(uniqueName); suffix++) {
        const tail = `-${suffix}`;
        uniqueName = `${baseName.substring(0, 63 - tail.length)}${tail}`;
      }

      peer = await peers.create({
        name: uniqueName,
        description: `${clientLabel(platform)} (${platform || 'unknown'}, v${clientVersion || '?'})`,
        tags: platform === 'android-tv' ? 'tv-client' : platform === 'android' ? 'mobile-client' : 'desktop-client',
        actorId: req.tokenAuth ? (db.prepare('SELECT issued_by FROM api_tokens WHERE id = ?').get(req.tokenId) || {}).issued_by : null,
      });
      isNew = true;
      // while the device was made: the access may have ended, or its account been disabled
      const device = require('../../../services/deviceAccess');
      const gone = req.tokenAuth ? device.gone(req.tokenId) : null;
      if (gone) {
        await peers.remove(peer.id);
        return gone === 'ended' ? res.status(401).json({ ok: false, error: 'Unauthorized', code: 'unauthorized' }) : device.refuse(res, gone);
      }

      activity.log('client_registered', `${clientLabel(platform)} "${uniqueName}" registered`, {
        source: 'api',
        severity: 'info',
        details: { peerId: peer.id, hostname, platform, clientVersion },
      });

      logger.info({ peerId: peer.id, hostname, platform }, 'New desktop client registered');
    }

    // Bind token to peer (one-time)
    if (req.tokenAuth) {
      const bound = tokens.bindPeer(req.tokenId, peer.id);
      if (!bound) {
        if (isNew) await peers.remove(peer.id);
        return res.status(403).json({ ok: false, error: 'Token is already bound to a different peer', code: 'already_registered' });
      }
      logger.info({ tokenId: req.tokenId, peerId: peer.id }, 'Token bound to peer on registration');

      // Bind machine fingerprint if binding is active
      if (isBindingActive(req)) {
        const fingerprint = req.headers['x-machine-fingerprint'];
        if (!fingerprint || !FINGERPRINT_RE.test(fingerprint)) {
          return res.status(400).json({ ok: false, error: req.t ? req.t('error.client.fingerprint_invalid') : 'Valid machine fingerprint required for binding' });
        }
        tokens.bindMachineFingerprint(req.tokenId, fingerprint);
      }
    }

    // Update description with latest client version
    if (!isNew) {
      try {
        db.prepare('UPDATE peers SET description = ? WHERE id = ?')
          .run(`${clientLabel(platform)} (${platform || 'unknown'}, v${clientVersion || '?'})`, peer.id);
      } catch (err) { logger.debug({ err: err.message, peerId: peer.id }, 'updating peer description failed'); }
    }

    // a device in the name of the access's owner: the person hears of it once (services/newDeviceNotice.js)
    if (req.tokenAuth) require('../../../services/newDeviceNotice').arrived(peer.id, { tokenId: req.tokenId });

    // Generate client config
    const peerConfig = await peers.getClientConfig(peer.id);
    const hash = hashConfig(peerConfig);

    res.status(isNew ? 201 : 200).json({
      ok: true,
      peerId: peer.id,
      peerName: peer.name,
      config: peerConfig,
      hash,
    });
  } catch (err) {
    logger.error({ error: err.message }, 'Client registration failed');

    if (err.message.includes('No available')) {
      return res.status(409).json({ ok: false, error: req.t ? req.t(err.code === 'IPS_WAITING' ? 'error.peers.ips_waiting' : 'error.peers.no_ips') : 'No available IP addresses' });
    }
    if (err.message.includes('limit')) {
      return res.status(403).json({ ok: false, error: req.t ? req.t('error.license.limit_reached') : 'Peer limit reached' });
    }

    res.status(500).json({ ok: false, error: req.t ? req.t('error.client.register_failed') : 'Registration failed' });
  }
});

/**
 * Where the clients send lookups for peer hostnames (`<host>.<zone>`):
 * the dnsmasq bound to the VPN gateway. null when internal DNS is off, so
 * clients install no resolver rule for it.
 *
 *   domain  — the legacy zone (GC_DNS_DOMAIN, default gc.internal). Unchanged
 *             on purpose: Windows apps that only know this field create
 *             exactly ONE resolver rule (NRPT) from it, and the portal and
 *             internal routes live in this zone.
 *   domains — every zone the server answers itself, primary first. Additive;
 *             apps that know it create one rule per entry.
 *   primary — the zone the device names are shown with (services/vpnNames.js).
 */
function internalDns() {
  if (!config.dns.enabled) return null;
  const names = require('../../../services/vpnNames').current();
  return { domain: config.dns.domain, server: config.wireguard.gatewayIp, domains: names.zones, primary: names.primary };
}

/**
 * GET /api/v1/client/config
 * Fetch WireGuard config for a registered peer
 * Query: ?peerId=123
 */
router.get('/config', async (req, res) => {
  try {
    const peerId = requirePeerOwnership(req, res);
    if (peerId == null) return;
    if (!verifyMachineBinding(req, res)) return;

    const peer = peers.getById(peerId);
    if (!peer) {
      return res.status(404).json({ ok: false, error: req.t ? req.t('error.peers.not_found') : 'Peer not found' });
    }

    const config = await peers.getClientConfig(peer.id);
    const hash = hashConfig(config);
    // first load after "Schlüssel erneuern" (the admin's dialog shows it as a step)
    if (peer.keys_rotated_at) peers.markKeysFetched(peer.id);

    require('../../../services/netTrial').fetched(peer.id, 'config');
    res.json({ ok: true, config, hash, peerName: peer.name, internalDns: internalDns() });
  } catch (err) {
    logger.error({ error: err.message }, 'Failed to fetch client config');
    res.status(500).json({ ok: false, error: req.t ? req.t('error.peers.config') : 'Failed to get config' });
  }
});

/**
 * GET /api/v1/client/config/check
 * Check if config has changed (hash-based)
 * Query: ?peerId=123&hash=abc123
 */
router.get('/config/check', async (req, res) => {
  try {
    const peerId = requirePeerOwnership(req, res);
    if (peerId == null) return;
    if (!verifyMachineBinding(req, res)) return;

    const peer = peers.getById(peerId);
    if (!peer) {
      return res.status(404).json({ ok: false, error: req.t ? req.t('error.peers.not_found') : 'Peer not found' });
    }

    const config = await peers.getClientConfig(peer.id);
    const currentHash = hashConfig(config);
    const clientHash = req.query.hash;
    // the new one is in the answer, or it has it already
    require('../../../services/netTrial').fetched(peer.id, 'config');

    if (clientHash && clientHash === currentHash) {
      // internalDns also here: the zones of the device names can change
      // without the WireGuard config (and so its hash) changing.
      return res.json({ ok: true, updated: false, internalDns: internalDns() });
    }

    res.json({ ok: true, updated: true, config, hash: currentHash, internalDns: internalDns() });
  } catch (err) {
    logger.error({ error: err.message }, 'Failed to check client config');
    res.status(500).json({ ok: false, error: req.t ? req.t('error.peers.config') : 'Failed to check config' });
  }
});

/**
 * POST /api/v1/client/heartbeat
 * Receive heartbeat from desktop client
 * Body: { peerId, connected, rxBytes, txBytes, uptime, hostname }
 */
/**
 * POST /api/v1/client/peer/hostname
 * Agent reports its OS hostname for internal DNS resolution. Token-bound:
 * the target peer is taken from req.tokenPeerId (ignores any body-level
 * peerId to prevent hostname-hijacking across peers). License-gated and
 * rate-limited (3/min/token). Respects sticky admin source.
 */
router.post('/peer/hostname', hostnameReportLimiter, requireFeature('internal_dns'), (req, res) => {
  try {
    if (!req.tokenAuth) {
      return res.status(401).json({ ok: false, error: 'API token required', code: 'token_required' });
    }
    if (req.tokenPeerId == null) {
      return res.status(403).json({ ok: false, error: 'Token is not bound to a peer. Register first.', code: 'not_registered' });
    }
    if (!verifyMachineBinding(req, res)) return;

    const raw = req.body && req.body.hostname;
    if (typeof raw !== 'string' || !raw.trim()) {
      return res.status(400).json({ ok: false, error: req.t ? req.t('error.dns.hostname_required') : 'hostname is required' });
    }

    const result = peers.setHostname(req.tokenPeerId, raw, 'agent');
    // fqdn/fqdns: the assigned name in the primary zone / in every zone
    const fqdns = result.assigned ? require('../../../services/vpnNames').fqdnsOf(result.assigned) : [];
    res.json({ ok: true, assigned: result.assigned, changed: result.changed, fqdn: fqdns[0] || null, fqdns });
  } catch (err) {
    const msg = err.message || '';
    if (msg.includes('reserved')) {
      return res.status(400).json({ ok: false, error: req.t ? req.t('error.dns.hostname_reserved') : 'hostname is reserved' });
    }
    if (msg.includes('invalid characters') || msg.includes('empty') || msg.includes('too long') || msg.includes('disallowed byte')) {
      return res.status(400).json({ ok: false, error: req.t ? req.t('error.dns.hostname_invalid') : 'hostname is invalid' });
    }
    logger.error({ error: err.message, peerId: req.tokenPeerId }, 'Agent hostname report failed');
    res.status(500).json({ ok: false, error: 'Hostname report failed' });
  }
});


module.exports = router;
