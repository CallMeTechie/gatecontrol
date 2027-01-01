'use strict';

const { Router } = require('express');
const { csrfProtection } = require('../../middleware/csrf');
const { requireAdmin } = require('../../middleware/auth');
const { isToken, principal } = require('../../utils/principal');

const router = Router();

// CSRF protection on all state-changing API methods
// Skip CSRF for token-authenticated requests (stateless, no session)
router.use((req, res, next) => {
  if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method)) {
    if (isToken(req)) {
      return next(); // Token auth bypasses CSRF
    }
    // no browser, no session: nothing a foreign page could send (services/mcp/dispatch.js)
    if (principal(req).kind === 'claude') return next();
    return csrfProtection(req, res, next);
  }
  next();
});

// a change the web server does not have yet: its answer says so
router.use(require('../../middleware/webServerState').webServerState);

// Role gate: a session without the admin role only reaches its own
// profile/password/language/2FA endpoints and /ping (SELF_SERVICE_PATHS in
// middleware/auth.js). Token requests pass through — scopes decide.
router.use(requireAdmin);

// Lightweight authed probe — the SSE client fetches this after repeated
// reconnect failures: 200 = session alive, 401 = expired (client logs out).
router.get('/ping', (req, res) => res.json({ ok: true }));

router.use('/dashboard', require('./dashboard'));
router.use('/system', require('./system'));
router.use('/logs', require('./logs'));
router.use('/peers/:id/access-rules', require('./accessRules')('peer'));
// Support bundles of a peer (admin session only, docs/feature-support-bundle.md)
router.use('/peers/:id/support-bundles', require('./supportBundles'));
// …and the inbox over all devices (System › Support-Pakete)
router.use('/support-bundles', require('./supportBundlesAll'));
router.use('/peers', require('./peers'));
router.use('/peer-groups', require('./peerGroups'));
// phase 3a: features, network watch, internet quality of a gateway (admin session only, routes/api/gatewayNet.js)
router.use('/gateways', require('./gatewayNet'));
// phase 3b: DNS filter and home cache of a gateway (admin session only, routes/api/gatewayHome.js)
router.use('/gateways', require('./gatewayHome'));
// phase 3c, step 2: the tab "Funk" of a gateway (admin session only, routes/api/gatewayRadio.js)
router.use('/gateways', require('./gatewayRadio'));
// „WLAN-Wächter“ (Hausalarm): the tab of a gateway (admin session only, routes/api/gatewayWlan.js)
router.use('/gateways', require('./gatewayWlan'));
// „Notleitung“: the tab of a gateway (admin session only, routes/api/gatewayUplink.js)
router.use('/gateways', require('./gatewayUplink'));
// „Was dieses Gateway kann“: the self-test of a gateway and of all gateways (routes/api/gatewayPlatform.js)
router.use('/gateways', require('./gatewayPlatform'));
// „Fernwartung per SSH“: the switch, the terminal, the manual way per gateway (routes/api/gatewaySsh.js)
router.use('/gateways', require('./gatewaySsh').gwRouter);
// „Adressvergabe (DHCP)“: the card „DHCP“ of a gateway (admin session only, routes/api/gatewayDhcp.js)
router.use('/gateways', require('./gatewayDhcp'));
// „Haus-Failover“: the card „Haus-Failover“ of a gateway (admin session only, routes/api/gatewayHouse.js)
router.use('/gateways', require('./gatewayHouse'));
// „Aus der Sicherung“: what a backup would set up at a gateway (admin session only, routes/api/gatewayFromBackup.js)
router.use('/gateways', require('./gatewayFromBackup'));
// phase 3c, step 4: the cameras of a gateway (admin session only, routes/api/gatewayCameras.js)
router.use('/gateways', require('./gatewayCameras'));
router.use('/gateways', require('./gatewayLocations').gatewayRouter);
router.use('/gateways', require('./gateways'));
router.use('/gateway-pools', require('./gatewayPools'));
// Gateway-Standorte (docs/feature-gateway-locations.md)
router.use('/gateway-locations', require('./gatewayLocations'));
// „GateControl-SSH-Schlüssel“ (Einstellungen › Fernwartung): create, renew, revoke (routes/api/gatewaySsh.js)
router.use('/gateway-ssh', require('./gatewaySsh').keyRouter);
// edge parts of plugins on gateways + the gateways' MQTT brokers (session only, routes/api/edge.js)
router.use('/edge', require('./edge'));
router.use('/egress-routes', require('./egressRoutes'));
router.use('/tags', require('./tags'));
router.use('/routes/:id', require('../../services/routeHold').guard);
router.use('/routes/:id/auth', require('./routeAuth'));
router.use('/routes/:id/share-links', require('./shareLinks'));
router.use('/routes/:id/access-rules', require('./accessRules')('route'));
router.use('/routes', require('./routes'));
// Domain zones: /zones, /domains/:id/…, /hosts/:id/…, /host-templates
// (own top-level paths — no overlap with /settings/domains or /routes).
router.use(require('./domainZones'));
// TLS guard: /tls/status, /tls/preflight/:host, /tls/:host/retry
router.use('/tls', require('./tls'));
// Web Application Firewall: /waf/status, /waf/events, /waf/routes/:id/exclusions
router.use('/waf', require('./waf'));
// Security check + exposure (docs/feature-release-b.md §1/§10)
router.use('/security', require('./security'));
router.use('/settings', require('./settings'));
router.use('/smtp', require('./smtp'));
router.use('/wg', require('./wireguard'));
router.use('/caddy', require('./caddy'));
router.use('/webhooks', require('./webhooks'));
// Notification center: rules, devices, history, send, settings (admin session)
router.use('/notify', require('./notify'));
router.use('/users', require('./users'));
// Person groups (docs/groups.md): admin session only, like /users
router.use('/groups', require('./groups'));
// Directory sync (docs/groups.md "Verzeichnis-Abgleich und Anmeldung"): admin session only
router.use('/directories', require('./directories'));
// Storage targets (docs/storage-targets.md): admin session only
router.use('/storage-targets', require('./storageTargets'));
// Cloud accounts (docs/cloud-accounts.md): OAuth apps, connections, folders — admin session only
router.use('/cloud-accounts', require('./cloudAccounts'));
// "Wer darf zugreifen?": principals + preview for the route/RDP dialogs (admin session)
router.use('/access', require('./access'));
// Picker for groups and people of plugin frames (GC.pickPrincipals): admin session only
router.use('/principals', require('./principals'));
router.use('/enrollment', require('./enrollment'));
// A network change on trial: „Passt so“, „Jetzt zurückstellen“ (docs/feature-net-trial.md): admin session only
router.use('/net-trial', require('./netTrial'));
// A Linux computer shows a code, an administrator confirms it (docs/feature-linux-pairing.md): admin session only
router.use('/linux-pairing', require('./linuxPairing'));
router.use('/profile', require('./profile'));
// "Mein Bereich" (member self-service, session only, own account only)
router.use('/me', require('./me'));
router.use('/tokens', require('./tokens'));
router.use('/license', require('./license'));
router.use('/client', require('./client'));
router.use('/rdp', require('./rdp'));
// Plugin platform (docs/plugins.md): management + each plugin's own admin API
router.use('/plugins', require('./plugins'));
// Official plugin catalogue (gatecontrol-plugins releases): list, install/update
router.use('/plugin-catalog', require('./pluginCatalog'));
// AI service gc.ai (docs/plugins.md "AI requests"): providers, budget, plugins, log (admin session only)
router.use('/ai', require('./ai'));
// KI-Assistent (docs/feature-ki-assistent.md): questions, progress, history, settings (admin session only)
router.use('/assistant', require('./assistant'));
// Access for Claude Code (docs/feature-mcp.md): accesses, requests, emergency stop — for people only (admin session)
router.use('/mcp', require('./mcp'));
// Former built-in integrations, now first-party plugins (their API lives
// under /plugins/<id>/api): 410 with the plugin that provides the feature.
for (const [path, plugin] of [['/smarthome', 'gatecontrol-smarthome'], ['/midea', 'gatecontrol-midea'], ['/skoda', 'gatecontrol-skoda']]) {
  router.use(path, (req, res) => res.status(410).json({ ok: false, code: 'moved_to_plugin', plugin }));
}

module.exports = router;
