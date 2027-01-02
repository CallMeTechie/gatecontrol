'use strict';

const { Router } = require('express');
const system = require('../../services/system');
const dns = require('../../services/dns');
const dnsChain = require('../../services/dnsChain');
const autoUpdate = require('../../services/autoUpdate');
const systemSetup = require('../../services/systemSetup');
const { requireFeature } = require('../../middleware/license');
const { personId } = require('../../utils/principal');

const router = Router();

/**
 * GET /api/system/resources
 * Returns CPU, RAM, uptime, disk usage
 */
router.get('/resources', async (req, res) => {
  try {
    const resources = await system.getResources();
    res.json({ ok: true, ...resources });
  } catch (err) {
    res.status(500).json({ ok: false, error: req.t('error.system.resources') });
  }
});

/**
 * GET /api/system/dns/protection
 * The dashboard notice of the DNS protection of the VPN devices
 * (services/vpnDns.js): `notice` is null without a plugin that uses it, else
 * { state, plugin, kind: 'fallback' | 'paused' | null, since, until, openEnd, by }.
 */
router.get('/dns/protection', (req, res) => {
  try {
    res.json({ ok: true, notice: require('../../services/vpnDns').notice() });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'DNS protection status unavailable' });
  }
});

/**
 * POST /api/system/dns/protection/resume
 * "Wieder einschalten" of the dashboard notice: ends the suspension for all
 * VPN devices. The signed-in administrator is the actor (activity log).
 */
router.post('/dns/protection/resume', (req, res) => {
  const vpnDns = require('../../services/vpnDns');
  try {
    const u = req.session && req.session.userId ? require('../../services/users').getById(req.session.userId) : null;
    if (!u) return res.status(403).json({ ok: false, error: 'login_required' });
    vpnDns.resume({ scope: 'all' }, { actor: { id: u.id, name: u.display_name || u.username, role: u.role } });
    return res.json({ ok: true, notice: vpnDns.notice() });
  } catch (err) {
    return res.status(err && err.code === 'ERR_FORBIDDEN' ? 403 : 500).json({ ok: false, error: 'DNS protection not resumed' });
  }
});

/** 400 … 503 for what services/vpnDnsPages.js refuses; only its code goes out. */
function pageError(res, err) {
  const code = err && typeof err.code === 'string' && err.code.startsWith('ERR_') ? err.code : null;
  const status = { ERR_NOT_FOUND: 404, ERR_FORBIDDEN: 403, ERR_UNAVAILABLE: 503, ERR_INVALID: 400, ERR_PAGE_SUFFIX: 400 }[code] || (code ? 409 : 500);
  return res.status(status).json({ ok: false, code: code || 'ERR_FAILED', error: 'DNS page not changed' });
}

/**
 * POST /api/system/dns/pages { peerId, domain }
 * "Diese Seite eine Stunde erlauben" for a device of the calling administrator: one hour, never a dangerous page, never
 * one on "Immer gesperrt" (services/vpnDnsPages.js grantOwn).
 */
router.post('/dns/pages', async (req, res) => {
  const userId = require('../../utils/principal').actorId(req);
  if (!userId) return res.status(403).json({ ok: false, error: 'login_required', code: 'session_required' });
  try {
    const { peerId, domain } = req.body || {};
    const page = await require('../../services/vpnDnsPages').grantOwn(userId, { peerId, domain });
    return res.json({ ok: true, page: { id: page.id, until: page.until, stronger: page.stronger } });
  } catch (err) { return pageError(res, err); }
});

/** DELETE /api/system/dns/pages/:id — ends it before its hour is over; only on a device of the calling administrator. */
router.delete('/dns/pages/:id', (req, res) => {
  const userId = require('../../utils/principal').actorId(req);
  if (!userId) return res.status(403).json({ ok: false, error: 'login_required', code: 'session_required' });
  try {
    return res.json({ ok: true, ended: require('../../services/vpnDnsPages').endOwn(userId, Number(req.params.id)) });
  } catch (err) { return pageError(res, err); }
});

/**
 * GET /api/system/dns/status
 * Returns internal DNS status: zones, peer counts by hostname source, hosts
 * file metadata, feature flag. (The admin UI reads
 * /api/v1/settings/vpn-names/status — Einstellungen › VPN & Netzwerk.)
 * `chain`: who owns dnsmasq's upstreams right now (services/dnsChain.js).
 */
router.get('/dns/status', requireFeature('internal_dns'), (req, res) => {
  try {
    const status = dns.getStatus();
    res.json({ ok: true, ...status, chain: dnsChain.status() });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'DNS status unavailable' });
  }
});

// ── Auto-Update ──────────────────────────────────────────────
router.get('/auto-update', (req, res) => {
  try { res.json({ ok: true, ...autoUpdate.getStatus() }); }
  catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// Body: any of { mode: 'auto'|'manual', window: {enabled,start,end,tz},
// notify_email: bool } (docs/feature-release-b.md §6). Validated up front,
// then applied; the answer is the full status (incl. window, notify_email).
router.put('/auto-update', (req, res) => {
  const { mode, window: win, notify_email: notifyEmail } = req.body || {};
  if (mode === undefined && win === undefined && notifyEmail === undefined) {
    return res.status(400).json({ ok: false, error: 'invalid mode', code: 'INVALID_MODE' });
  }
  if (mode !== undefined && mode !== 'auto' && mode !== 'manual') {
    return res.status(400).json({ ok: false, error: 'invalid mode', code: 'INVALID_MODE' });
  }
  if (win !== undefined) {
    const err = autoUpdate.validateWindow(win);
    if (err) return res.status(400).json({ ok: false, error: err, code: 'INVALID_WINDOW' });
  }
  if (notifyEmail !== undefined && typeof notifyEmail !== 'boolean') {
    return res.status(400).json({ ok: false, error: 'notify_email must be a boolean', code: 'INVALID_NOTIFY_EMAIL' });
  }
  try {
    if (win !== undefined) autoUpdate.setWindow(win);
    if (mode !== undefined) autoUpdate.setMode(mode);
    if (notifyEmail !== undefined) autoUpdate.setNotifyEmail(notifyEmail);
    res.json({ ok: true, ...autoUpdate.getStatus() });
  } catch (err) {
    if (err.code === 'INVALID_WINDOW') return res.status(400).json({ ok: false, error: err.message, code: err.code });
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.post('/auto-update/trigger', (req, res) => {
  try {
    const result = autoUpdate.requestUpdate();
    if (result.reason === 'not_manual_mode') {
      return res.status(409).json({ ok: false, error: 'not_manual_mode' });
    }
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── What's new (docs/feature-release-b.md §6) ────────────────
// Structured CHANGELOG sections newer than the user's last dismissed version
// (users.last_seen_version), newest first, ≤ 5. ?all=1 → the latest 5
// releases regardless (for an explicit "What's new" page). No HTML.
router.get('/whats-new', (req, res) => {
  try {
    const changelog = require('../../services/changelog');
    const { getDb } = require('../../db/connection');
    const uid = personId(req);
    const row = uid ? getDb().prepare('SELECT last_seen_version FROM users WHERE id = ?').get(uid) : null;
    const all = req.query.all === '1' || req.query.all === 'true';
    const r = changelog.whatsNew({ current: pkgVersion(), lastSeen: row ? row.last_seen_version : null, all });
    res.json({ ok: true, ...r });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'whats-new unavailable', code: 'WHATS_NEW_FAILED' });
  }
});

// The dashboard notice "Die Pi-hole-Anbindung wurde entfernt"
// (services/piholeRemoval.js): an administrator closes it, for everybody.
router.post('/notices/pihole-removed/dismiss', (req, res) => {
  if (!personId(req)) return res.status(403).json({ ok: false, error: 'session required', code: 'SESSION_REQUIRED' });
  try {
    require('../../services/piholeRemoval').dismiss();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'notice not closed', code: 'NOTICE_DISMISS_FAILED' });
  }
});

// The dashboard notice "Regeln von zu Hause gelten nicht im VPN" (services/childProtection.js): hidden as it is now, for everybody.
router.post('/notices/child-vpn/dismiss', (req, res) => {
  const uid = personId(req);
  if (!uid) return res.status(403).json({ ok: false, error: 'session required', code: 'SESSION_REQUIRED' });
  try {
    const { id, sig } = req.body || {};
    if (typeof id !== 'string' || typeof sig !== 'string') return res.status(400).json({ ok: false, error: 'id and sig required', code: 'INVALID' });
    if (!require('../../services/childProtection').dismiss(id, sig, { ip: req.ip, userId: uid })) return res.status(409).json({ ok: false, error: 'notice changed', code: 'NOTICE_CHANGED' });
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'notice not closed', code: 'NOTICE_DISMISS_FAILED' });
  }
});

// The gateway that handed out the addresses at home was deleted (services/homeDhcp.js nobody()): „Erledigt“.
router.post('/notices/dhcp-nobody/dismiss', (req, res) => {
  if (!personId(req)) return res.status(403).json({ ok: false, error: 'session required', code: 'SESSION_REQUIRED' });
  if (!require('../../services/homeDhcp').nobodyDone(req.body && req.body.id, { userId: personId(req), ip: req.ip })) return res.status(404).json({ ok: false, error: 'no such notice', code: 'NOT_FOUND' });
  return res.json({ ok: true });
});

// A list of allowed devices the update switched off, for it had kept nobody out (services/emptyLists.js): „Ist so gewollt“.
router.post('/notices/route-list-off/dismiss', (req, res) => {
  if (!personId(req)) return res.status(403).json({ ok: false, error: 'session required', code: 'SESSION_REQUIRED' });
  if (!require('../../services/emptyLists').meant(Number(req.body && req.body.id), personId(req))) return res.status(404).json({ ok: false, error: 'no such notice', code: 'NOT_FOUND' });
  return res.json({ ok: true });
});

router.post('/whats-new/seen', (req, res) => {
  const uid = personId(req);
  if (!uid) return res.status(403).json({ ok: false, error: 'session required', code: 'SESSION_REQUIRED' });
  const changelog = require('../../services/changelog');
  const current = pkgVersion();
  const version = req.body && req.body.version !== undefined ? req.body.version : current;
  if (!changelog.isVersion(version) || changelog.compareVersions(version, current) > 0) {
    return res.status(400).json({ ok: false, error: 'invalid version', code: 'INVALID_VERSION' });
  }
  try {
    require('../../db/connection').getDb().prepare('UPDATE users SET last_seen_version = ? WHERE id = ?').run(version, uid);
    res.json({ ok: true, last_seen_version: version });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'could not save', code: 'WHATS_NEW_FAILED' });
  }
});

function pkgVersion() { return require('../../../package.json').version; }

router.get('/update-sh', (req, res) => {
  try {
    const content = systemSetup.readUpdateSh();
    res.set('Content-Type', 'text/plain; charset=utf-8');
    res.set('Content-Disposition', 'attachment; filename="update.sh"');
    res.send(content);
  } catch (err) {
    res.status(500).json({ ok: false, error: 'update.sh unavailable' });
  }
});

module.exports = router;
