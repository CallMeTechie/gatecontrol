'use strict';

// Aggregator router for /api/settings/* — splits 19 domain prefixes
// across six cluster modules. The token-auth-forbidden guard (was a
// sole-ownership middleware in the legacy 863-LOC settings.js) lives
// here so it covers every sub-cluster regardless of mounting order.

const { Router } = require('express');
const { isToken } = require('../../../utils/principal');

const router = Router();

// A token with `settings` scope must not be able to perform admin-only
// system-level actions: downloading or restoring the full DB, wiping the
// activity log, changing account-lockout/DNS/machine-binding policy,
// unlocking accounts, or running autobackup. These are session-only.
const TOKEN_FORBIDDEN = [
  /^\/backup\b/,
  /^\/restore(\/preview)?$/,
  /^\/clear-logs$/,
  /^\/security$/,
  /^\/lockout(\/|$)/,
  /^\/dns(\/|$)/,
  /^\/machine-binding$/,
  /^\/split-tunnel$/,
  /^\/autobackup(\/|$)/,
  /^\/ip2location(\/test)?$/,
  /^\/metrics$/,
  /^\/password$/,
  /^\/profile$/,
  /^\/route-block-default$/,
  /^\/domains(\/|$)/,
  // TLS-steuernd: die ACME-Kontaktadresse entscheidet, unter welchem
  // Let's-Encrypt-Konto ALLE öffentlichen Zertifikate ausgestellt werden,
  // und jedes Schreiben löst ein Caddy /load aus. Session-only, wie /dns.
  /^\/acme-email$/,
  // Update-Kanal und Mindestversion der Clients: nur eine Admin-Session darf
  // festlegen, welche Builds Clients angeboten bekommen.
  /^\/client-updates$/,
  // Client-Richtlinien (Kill-Switch, Auto-Connect, Einstellungs-Sperre …):
  // nur eine Admin-Session darf sie festlegen.
  /^\/client-policy(\/|$)/,
  // Wo die Anordnung der App-Tabs gilt (pro Gerät / Konto / global): nur eine
  // Admin-Session darf das festlegen.
  /^\/client-layout$/,
  // Fernseher als Haushaltsgeräte (services/household.js): who owns a TV — admin session only.
  /^\/household(\/|$)/,
  // Start page of the settings: backup, licence and update state in one
  // answer — for the admin's browser, not for scripts.
  /^\/overview$/,
  // Einstellungen › Sicherheit: who is blocked, which routes are open and
  // how VPN keys are watched — admin session only.
  /^\/ip-block(\/|$)/,
  /^\/route-guard(\/|$)/,
  /^\/scan(\/|$)/,
  // Namen im VPN: rewrites dnsmasq.conf and restarts dnsmasq — admin session only.
  /^\/vpn-names(\/|$)/,
  // Zertifikat für die Namen: DNS provider credentials, ACME requests — admin session only.
  /^\/vpn-cert(\/|$)/,
];
router.use((req, res, next) => {
  if (!isToken(req)) return next();
  // Express läuft mit strict:false/caseSensitive:false — `/security/` und
  // `/SECURITY` erreichen dieselbe Route. Vor dem Abgleich normalisieren,
  // sonst umgeht jede Schreibweise die Liste.
  const p = req.path.toLowerCase().replace(/\/+$/, '') || '/';
  if (TOKEN_FORBIDDEN.some(rx => rx.test(p))) {
    return res.status(403).json({ ok: false, error: 'Forbidden for token auth' });
  }
  next();
});

router.use('/', require('./user'));
router.use('/', require('./appearance'));
router.use('/', require('./security'));
router.use('/', require('./backup'));
router.use('/', require('./network'));
router.use('/', require('./observability'));
router.use('/', require('./gateway'));
router.use('/', require('./portal'));
// Namen im VPN: zone of the device names + their state (services/vpnNames.js)
router.use('/', require('./vpnNames'));
// Zertifikat für die Namen: wildcard of the VPN zone via DNS-01 (services/vpnCert.js)
router.use('/', require('./vpnCert'));
router.use('/', require('./domains'));
// WAF: own IPs, trusted bypass, scanner ban (docs/feature-release-b.md §3)
router.use('/', require('./waf'));
// Client updates: default channel, minimum versions, version overview
router.use('/', require('./clientUpdates'));
// Client policies: global defaults + per-group overrides
router.use('/', require('./clientPolicy'));
// Order of the apps' Start / Familie tabs: per device, per account or global
router.use('/', require('./clientLayout'));
// GateControl TVs as household devices: the switch and the way back for a single TV
router.use('/', require('./household'));
// Start page of the settings: tiles, attention rows, state per section
router.use('/', require('./overview'));
// Sicherheit: IP-Sperre and Routenschutz (services/ipBlock.js, routeGuard.js, vpnGuard.js)
router.use('/', require('./securityGuards'));
// Sicherheit: Virenscan (services/scan)
router.use('/', require('./scan'));

module.exports = router;
// places of this router no API token gets to (tests/settings_public_allowlist.test.js)
module.exports.TOKEN_FORBIDDEN = TOKEN_FORBIDDEN;
