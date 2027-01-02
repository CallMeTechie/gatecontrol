'use strict';

const config = require('../config/default');
const { validateConfig } = require('../config/validate');
const logger = require('./utils/logger');
const { runMigrations } = require('./db/migrations');
const { seedAdminUser } = require('./db/seed');
const { createApp } = require('./app');
const { startCollector, stopCollector } = require('./services/traffic');
const { startPoller, stopPoller } = require('./services/peerStatus');
const { startSessionCleanup, stopSessionCleanup } = require('./services/routeAuth');
const { startMonitor, stopMonitor } = require('./services/monitor');
const { cleanupStaleSessions: cleanupStaleRdpSessions } = require('./services/rdpSessions');
const { startScheduler: startAutoBackup, stopScheduler: stopAutoBackup } = require('./services/autobackup');
const activity = require('./services/activity');
const { validateLicense, startLicenseRefresh, stopLicenseRefresh } = require('./services/license');
const { withRetry } = require('./utils/taskRetry');
const loopStall = require('./utils/loopStall');
const { withTask, task } = loopStall;

let server;

async function start() {
  // Validate configuration
  validateConfig();

  logger.info({ name: config.app.name, version: require('../package.json').version }, 'Starting application');

  // A blocked main thread shows in the log with its length — from the first
  // step on, the start steps marked (boot.*): a long start names its step.
  // Until the plugins were started (+ a grace time) a stall is the normal
  // start — debug, not a warning (loopStall.bootDone() below).
  loopStall.start({ booting: true });

  // Initialize database
  withTask('boot.migrations', () => runMigrations());
  // Leftovers of the removed Pi-hole integration (settings with credentials,
  // token scopes) — also when a backup from before the removal was restored.
  require('./services/piholeRemoval').atStart();
  // WireGuard PresharedKey for peers that have none (services/presharedKeys.js) — only those whose app
  // reloads its config; gateways and downloaded configs are left alone (warning). Before wg0.conf is
  // written (boot.wireguard below), also after a backup without keys was restored. Best-effort.
  try { require('./services/presharedKeys').atStart(); } catch (err) { logger.warn({ err: err.message }, 'PresharedKey backfill at start failed'); }
  await withTask('boot.seed', () => seedAdminUser());
  // Fernseher als Haushaltsgeräte (services/household.js): TVs that are still devices of a person become
  // household devices (setting on, default) — also after a backup from before was restored. Best-effort.
  try { require('./services/household').atStart(); } catch (err) { logger.warn({ err: err.message }, 'household: converting TVs at start failed'); }

  // Owner-only modes for sensitive files that older versions left
  // world-readable on the host bind mount (DB copies, JSON backups,
  // runtime.json). New files are created 0600 already. Best-effort.
  try {
    const { restrictSensitiveDataFiles } = require('./utils/fileModes');
    const changed = restrictSensitiveDataFiles({
      dbPath: config.app.dbPath,
      backupDir: require('./services/autobackup').BACKUP_DIR,
      caddyDataDir: config.caddy.dataDir,
    });
    if (changed.length) logger.info({ files: changed }, 'Restricted sensitive data files to owner-only permissions');
  } catch (err) {
    logger.warn({ err: err.message }, 'Restricting data file permissions failed (non-fatal)');
  }

  // One-shot: promote every existing peer-CSV tag into the tags registry
  // so the Tags admin card shows them all as registered (no "nicht
  // registriert" badge). Idempotent, runs every startup.
  try {
    const tagsSvc = require('./services/tags');
    const added = tagsSvc.backfillFromPeers();
    if (added > 0) logger.info({ added }, 'Tags registry backfilled from peer CSVs');
  } catch (err) {
    logger.warn({ err: err.message }, 'Tags backfill failed (non-fatal)');
  }

  // Project the configured auto-update mode onto the /data volume so the host
  // update.sh sees the current mode even after a fresh/restored data dir.
  try { require('./services/autoUpdate').syncConfigFileOnBoot(); }
  catch (err) { logger.warn({ err: err.message }, 'auto-update config sync skipped'); }

  // Which installation this is, from the first start on, so that it is in every backup (never throws)
  require('./services/installation').clientId();

  // Validate license (never throws — falls back to Community mode internally)
  const licenseInfo = await withTask('boot.license', () => validateLicense());
  logger.info(`License: ${licenseInfo.plan} plan`);

  // Create and start Express app
  const app = withTask('boot.app', () => createApp());

  server = require('./utils/doors').listen(app, config.app, () => withTask('boot.listen', () => {
    logger.info({
      host: config.app.host,
      port: config.app.port,
      url: config.app.baseUrl,
    }, 'Server listening');

    // Warm the gateway-release version cache so the gateways UI shows the
    // latest-available version immediately (avoids the cold-start "version
    // check unavailable" banner).
    try { require('./services/gatewayRelease').init(); } catch (_e) { /* best-effort */ }
    // …and, a little later, the newest release of GateControl and of the apps
    // in use for the "Updates" card of the dashboard (once; no timer after that).
    try { require('./services/releaseWatch').init(() => require('./services/dashboardUpdates').wantedKeys()); } catch (_e) { /* best-effort */ }

    // Attach the guacamole-lite WS tunnel for browser RDP/VNC/SSH. Needs the
    // real http.Server (only created here, not in app.js). Best-effort: a
    // tunnel attach failure must never block server boot.
    try {
      const { attachGuacTunnel } = require('./tunnel/guacTunnel');
      attachGuacTunnel(server);
      // tunnels of gc.remote sessions of the last run are gone (their tickets lived in memory)
      require('./services/remote/sessions').closeLeftovers();
    } catch (err) {
      logger.warn({ err: err.message }, 'guac tunnel attach skipped');
    }
    // The SSH terminal of gc.remote (stage 3, /api/v1/remote/ssh-tunnel) and its recordings drive
    try {
      require('./tunnel/termTunnel').attachTermTunnel(server);
      require('./services/remote/recordings').startTimers();
      // „Schlüssel wechseln“ over every registered line of the GateControl SSH key (services/gatewaySsh/rotation.js)
      require('./services/gatewaySsh/rotation').start();
    } catch (err) {
      logger.warn({ err: err.message }, 'remote terminal attach skipped');
    }
    // The screen relay of gc.remote (stage 5, /api/v1/remote/screen-relay, gc-screen.v1)
    try {
      require('./tunnel/screenTunnel').attachScreenTunnel(server);
    } catch (err) {
      logger.warn({ err: err.message }, 'remote screen relay attach skipped');
    }

    // Edge channel of the gateways (WebSocket /api/v1/gateway/edge/ws, services/edge/hub.js):
    // edge parts of plugins and the local MQTT broker on home gateways.
    try {
      require('./services/edge/hub').attach(server);
    } catch (err) {
      logger.warn({ err: err.message }, 'edge channel attach skipped');
    }

    // Sync WireGuard config from DB on startup (ensures peers survive manual config edits)
    setTimeout(() => withTask('boot.wireguard', async () => {
      try {
        const { rewriteWgConfig } = require('./services/peers');
        await rewriteWgConfig();
        logger.info('WireGuard config synced from database on startup');
      } catch (err) {
        logger.warn({ error: err.message }, 'Could not sync WireGuard config on startup');
      }
    }), 2000);

    // A sync that did not get through before the server ended (services/caddySync.js)
    try { require('./services/caddySync').resume(); } catch (err) { logger.warn({ err: err.message }, 'caddy sync: not resumed'); }

    // Sync routes to Caddy on startup — but only if entrypoint.sh did
    // NOT already boot Caddy with the pre-generated JSON. When the JSON
    // is pre-loaded, Caddy's running config already equals what
    // buildCaddyConfig() would produce, and a redundant /load would
    // reintroduce the very TLS-alert-80 race this change is meant to fix.
    if (process.env.GC_CADDY_CONFIG_PRELOADED === '1') {
      logger.info('Caddy booted from pre-generated JSON — skipping initial /load sync');
    } else {
      setTimeout(() => withTask('boot.caddy', async () => {
        try {
          const { syncToCaddy, getAll: getAllRoutes } = require('./services/routes');
          const routes = getAllRoutes();
          if (routes.length > 0) {
            await syncToCaddy();
            logger.info({ routeCount: routes.length }, 'Routes synced to Caddy on startup');
          }
        } catch (err) {
          logger.warn({ error: err.message }, 'Could not sync routes to Caddy on startup (will retry on next change)');
        }
      }), config.intervals.caddySyncDelay);
    }

    // Domain registry — seed base domains from routes and run a best-effort
    // verify pass on boot. Non-blocking: errors are swallowed. Never marks
    // rows 'failed'; only sets the server-IP warning setting if all domains
    // mismatched (≥2). Re-runs only pending rows, so it is idempotent.
    setTimeout(() => withTask('boot.domains', async () => {
      try {
        const { runDomainSeedAndVerify } = require('./services/domainBoot');
        const r = await runDomainSeedAndVerify();
        logger.info({ seeded: r.seeded, verified: r.verified, serverIpWarning: r.flagged }, 'Domain registry seed+verify done');
      } catch (err) {
        logger.warn({ error: err.message }, 'Domain registry boot pass skipped');
      }
      // TLS guard: certificate inventory after the domain pass, then every 6 h.
      // Best-effort — must never break boot.
      try { require('./services/tlsGuard').startInventory(); }
      catch (err) { logger.warn({ err: err.message }, 'TLS inventory not started'); }
    }), 8000); // after network/route sync settles; backoff not required (re-runs verify pending on next boot)

    // TLS guard: tls.log watcher (attempt cap, per-host certificate state) and
    // the ACME e-mail check. Best-effort.
    try { require('./services/tlsGuard').start(); }
    catch (err) { logger.warn({ err: err.message }, 'TLS guard start failed'); }
    // Is the web server there? After a minute without it the administrators hear of it
    try { require('./services/webServer').start(); }
    catch (err) { logger.warn({ err: err.message }, 'web server not watched'); }
    // Notices about certificates: every 5 minutes, once per disturbance
    try { require('./services/certAlerts').start(); }
    catch (err) { logger.warn({ err: err.message }, 'certificate notices not started'); }

    // WAF: audit-log watcher (waf-audit.log → waf_events, own rotation) and the
    // engine probe (caddy list-modules). Best-effort.
    try { require('./services/waf').start(); }
    catch (err) { logger.warn({ err: err.message }, 'WAF start failed'); }

    // Layer-4 connection guard: reads the layer4 connection log and bans a
    // source IP that exceeds an entry's rate (docs/feature-next-package.md
    // §S1.3). No-op while no entry has a limit. Best-effort.
    try { require('./services/localServices').start(); } // only GateControl itself reaches guacd and the virus scanner
    catch (err) { logger.warn({ err: err.message }, 'local services not protected'); }
    try { require('./services/l4ConnGuard').start(); }
    catch (err) { logger.warn({ err: err.message }, 'layer4 connection guard start failed'); }

    // IP block over every entry point (services/ipBlock.js): block file for
    // Caddy, expiry sweep, access-log tail (404 scans, 429), daily block lists.
    try { require('./services/ipBlock').start(); }
    catch (err) { logger.warn({ err: err.message }, 'ip block start failed'); }

    // Virus scan (services/scan): later checks, nightly rescan, signature
    // state, quarantine expiry.
    try { require('./services/scan').start(); }
    catch (err) { logger.warn({ err: err.message }, 'virus scan start failed'); }

    // Start background tasks
    startCollector(config.intervals.trafficCollector);
    startPoller(config.intervals.peerPoller);
    startSessionCleanup();  // Route auth session cleanup every 15 min
    startMonitor();         // Uptime monitoring checks
    startAutoBackup();      // Automatic backup scheduler (+ off-site upload hook)
    // Update / rollback e-mails (docs/feature-release-b.md §6). Best-effort.
    try { require('./services/updateNotify').start(); }
    catch (err) { logger.warn({ err: err.message }, 'update notifications not started'); }
    startLicenseRefresh();
    // (no RDP health loop any more: the devices of „Fernzugriff“ are probed by the plugin through gc.remote.probe)

    // (utils/loopStall.js runs since the start of start())

    // Logs & Monitoring: how fast the data disk writes (services/diskHealth.js, a hint when slow). Best-effort.
    try { require('./services/diskHealth').start({ dir: require('node:path').dirname(config.app.dbPath) }); }
    catch (err) { logger.warn({ err: err.message }, 'disk write probe not started'); }

    // Logs & Monitoring: resolved problems that occur again (notify_on_return). Best-effort.
    try { require('./services/logProblems').start(); }
    catch (err) { logger.warn({ err: err.message }, 'log problem check not started'); }

    // Plugins (docs/plugins.md): start every plugin that may run. Best-effort.
    let pluginsStarted = null;
    try { pluginsStarted = require('./services/plugins').start(); }
    catch (err) { logger.warn({ err: err.message }, 'plugins not started'); }
    // the start is over once the plugins run: later stalls are warnings again (after a grace time)
    Promise.resolve(pluginsStarted).catch(() => {}).finally(() => loopStall.bootDone());

    // Messenger bridges (docs/feature-messenger-bridges.md, preview): while they are switched on, listen for the
    // events of the internal homeserver. Nothing happens when they are off. Best-effort.
    try { require('./services/bridges').start().catch((err) => logger.warn({ err: err.message }, 'bridges: listener not started')); }
    catch (err) { logger.warn({ err: err.message }, 'bridges: listener not started'); }     // RDP health check monitor

    // AI service (docs/plugins.md "AI requests"): log retention. Best-effort.
    try { require('./services/ai').start(); }
    catch (err) { logger.warn({ err: err.message }, 'ai service not started'); }
    // KI-Assistent (docs/feature-ki-assistent.md): close runs of the server before, history retention. Best-effort.
    try { require('./services/assistant').start(); }
    catch (err) { logger.warn({ err: err.message }, 'assistant not started'); }
    // Access for Claude Code (docs/feature-mcp.md): look at what was running when the server went down. Best-effort.
    try { require('./services/mcp').start(); }
    catch (err) { logger.warn({ err: err.message }, 'mcp not started'); }

    // DNS entries nobody made: gone where that changes nothing (services/peerDns.js). Never throws.
    require('./services/peerDns').settle();

    // Accesses of apps without a device: said once. Never throws.
    require('./services/deviceAccess').report();
    require('./services/deviceAccess').reportEnded();
    // what the running interface still holds of devices that are off
    require('./services/peers').settleWg().catch((err) => logger.warn({ err: err.message }, 'WireGuard not settled at the start'));

    // Redirects for blocked addresses that are not used: said in the log. Never throws.
    require('./services/unusedRedirects').report();

    // Web addresses nobody reaches, for their access list is empty: said to the administrators once. Never throws.
    require('./services/emptyLists').report();

    // A network change on trial goes on, or is put back now (services/netTrial.js). Never throws.
    require('./services/netTrial').start();

    // DNS protection of the VPN devices (services/vpnDns.js): claims the DNS
    // chain again when it was on. Does nothing without a plugin that holds
    // permissions.vpnDns.
    try { require('./services/vpnDns').start(); }
    catch (err) { logger.warn({ err: err.message }, 'vpn dns start failed'); }

    // DNS chain (services/dnsChain.js): one refresh at every start. Without
    // the DNS protection it puts dnsmasq on the default upstreams — a no-op
    // when the conf already says so; it is what takes the chain of the former
    // Pi-hole integration out of a dnsmasq.conf that entrypoint.sh did not
    // write anew. With the protection on, the watch asks the filter service
    // first. Best-effort: a missing dnsmasq.conf must never block server boot.
    try { const chain = require('./services/dnsChain'); chain.refresh(); chain.start(); }
    catch (err) { logger.warn({ err: err.message }, 'dns chain start failed'); }

    // Internal DNS — rebuild the addn-hosts file on boot so route domains
    // resolve to the gateway immediately. Without this, the file only gets
    // its route A-records on the next peer/route mutation, leaving internal
    // resolution stale after every restart (innen-immer temporarily dead).
    // Best-effort: rebuildNow() checks config.dns.enabled itself and a DNS
    // failure must never block server boot.
    try { require('./services/dns').rebuildNow(); }
    catch (err) { logger.warn({ err: err.message }, 'initial DNS hosts-file rebuild failed'); }

    // Namen im VPN (services/vpnNames.js): entrypoint.sh has just written
    // dnsmasq.conf with the legacy zone (GC_DNS_DOMAIN) only — add the zone
    // chosen in the settings. No rewrite and no dnsmasq restart when the conf
    // already says so (server process restarted next to a running dnsmasq).
    try { require('./services/vpnNames').applyDnsmasq(); }
    catch (err) { logger.warn({ err: err.message }, 'vpn names: dnsmasq.conf not written at start'); }

    // Caddy reconciler — periodic detection-only check that the live
    // Caddy config matches the DB state via @id marker comparison.
    // Auto-repair is off by default; enable with GC_CADDY_AUTO_RECONCILE=1
    // only for unattended production deployments.
    const caddyReconciler = require('./services/caddyReconciler');
    const caddyConfigSvc = require('./services/caddyConfig');
    caddyReconciler.startReconciler({
      listDbRouteIds: () => {
        const { getDb } = require('./db/connection');
        const rows = getDb()
          .prepare("SELECT id FROM routes WHERE enabled = 1 AND (route_type IS NULL OR route_type = 'http')")
          .all();
        return new Set(rows.map(r => `gc_route_${r.id}`));
      },
      getCaddyConfig: () => caddyConfigSvc.caddyApi('/config/'),
      syncToCaddy: () => caddyConfigSvc.syncToCaddy(),
      autoRepair: process.env.GC_CADDY_AUTO_RECONCILE === '1',
      logger,
    });

    // Gateway probe poller — catches silently-dead gateways that
    // stopped heartbeating and recovers gateways before the next
    // real heartbeat arrives. See src/services/gatewayProbe.js.
    const gatewayProbe = require('./services/gatewayProbe');
    const gatewaysSvc = require('./services/gateways');
    gatewayProbe.startProbe({
      listGateways: () => {
        const { getDb } = require('./db/connection');
        // Where the gateway's API answers along its transport
        // (services/gatewayEndpoint.js): tunnel IP, local address or the direct
        // endpoint — a TCP connect is the probe in every case.
        const { endpointOf } = require('./services/gatewayEndpoint');
        return getDb().prepare(`
          SELECT gm.peer_id, gm.api_port, gm.last_seen_at, p.allowed_ips,
                 gm.transport, gm.endpoint_host, gm.endpoint_port, gm.local_address
          FROM gateway_meta gm
          JOIN peers p ON p.id = gm.peer_id
          WHERE p.enabled = 1 AND p.peer_type = 'gateway'
        `).all().map((r) => {
          const ep = endpointOf(r, 'api');
          return { peer_id: r.peer_id, last_seen_at: r.last_seen_at, ip: ep ? ep.host : null, api_port: ep ? ep.port : null };
        });
      },
      recordProbeResult: gatewaysSvc.recordProbeResult,
      logger,
    });

    // Gateway health watchdog — evaluates pool-member gateways every 30s
    // for stale heartbeats and drives the threshold-based state machine.
    const gatewayHealth = require('./services/gatewayHealth');
    gatewayHealth.startWatchdog();
    // Live state of the gateways (display only, services/gatewayLiveState.js):
    // a 10 s tick pushes changes (offline at the threshold, end of an
    // expected restart, end of the failback wait) to open pages over SSE.
    require('./services/gatewayLiveState').startTicker();

    // Scheduled access-windows reconciler — 60s tick that diffs the deny-set
    // and live-disconnects newly-denied peers + re-syncs Caddy/WG. start()'s
    // own initial reconcile() treats the entire boot deny-set as transitions
    // (so boot-time denies are enforced, not silent) and issues removePeer +
    // a WG rewrite independently; _wgRewriteChain serializes it against the
    // deferred boot rewrite, so it is intentionally NOT gated on the 2s WG
    // setTimeout. Best-effort: a failure here must not block boot.
    require('./services/accessReconciler').start().catch((err) => {
      logger.warn({ err: err.message }, 'access reconciler initial run skipped');
    });

    // Boot reconcile: transitions only fire on state CHANGES. If a peer
    // was already offline when the container started, no alive_to_down
    // ever fires, so its routes would stay stuck on the dead peer forever.
    // This catches that — and the symmetric case where a peer recovered
    // while the server was down. Best-effort, idempotent.
    gatewayHealth.reconcileFailoverState().catch((err) => {
      require('./utils/logger').warn({ err: err.message }, 'boot failover reconcile skipped');
    });


    // Peer expiry check (every 60 seconds)
    const { checkExpiredPeers } = require('./services/peers');
    const retryPeerExpiry = withRetry('peer-expiry', checkExpiredPeers);
    setInterval(task('peers.expiry', retryPeerExpiry), 60 * 1000);

    // "Schlüssel erneuern" of a gateway: keys not fetched within 15 min are dropped, the old key stays
    setInterval(task('gateways.rekey-expiry', async () => require('./services/gateways').expireRekeys()), 60 * 1000);

    // Remember the endpoints of active WireGuard peers so the next container
    // start reconnects them at once (scripts/wg-restore-endpoints.sh).
    require('./services/wgEndpoints').start();

    // RDP stale session cleanup (every 2 minutes)
    const retryRdpCleanup = withRetry('rdp-session-cleanup', async () => cleanupStaleRdpSessions());
    setInterval(task('rdp.cleanup', retryRdpCleanup), 120000);

    // Periodic cleanup (every 6 hours)
    const retryCleanup = withRetry('periodic-cleanup', async () => {
      const settingsSvc = require('./services/settings');
      const trafficDays = parseInt(settingsSvc.get('data.retention_traffic_days', '30'), 10) || 30;
      const activityDays = parseInt(settingsSvc.get('data.retention_activity_days', '30'), 10) || 30;
      const { cleanup: cleanTraffic } = require('./services/traffic');
      cleanTraffic(trafficDays);
      activity.cleanup(activityDays);
      const { cleanup: cleanLoginAttempts } = require('./services/lockout');
      cleanLoginAttempts(1);
      // WAF events: data.retention_waf_days (default 14) + row cap.
      require('./services/waf').cleanup();
      // Support bundles: newest N per peer, max age, orphaned files.
      require('./services/supportBundles').cleanup();
      // Shared device locations: RETENTION_DAYS (the newest 20 per device are trimmed on insert).
      require('./services/deviceLocations').purgeExpired();
    });
    setInterval(task('cleanup.periodic', retryCleanup), 6 * 60 * 60 * 1000);

    // „WLAN-Wächter“ (Hausalarm, services/wlanGuard.js): an all-clear waiting for the radio to stay quiet,
    // the figures of a running alarm (at most every 60 s); the log keeps 90 days / 1000 rows per gateway.
    setInterval(task('wlanguard.tick', async () => require('./services/wlanGuard').tick()), 60 * 1000);
    setInterval(task('wlanguard.prune', async () => require('./services/wlanGuard').prune()), 6 * 60 * 60 * 1000);
    // „Notleitung“ (services/uplinkFailover.js): the log keeps 90 days / 1000 rows per gateway
    setInterval(task('uplink.prune', async () => require('./services/uplinkFailover').prune()), 6 * 60 * 60 * 1000);
    // „Adressvergabe (DHCP)“ (services/homeDhcp.js): the DHCP gateway unreachable > 5 min → notice; log 90 days
    setInterval(task('dhcp.tick', async () => require('./services/homeDhcp').tick()), 60 * 1000);
    // „Haus-Failover“: the fallback ends once every selected device renewed its lease (services/homeFailover.js)
    setInterval(task('house.tick', async () => require('./services/homeFailover').tick()), 60 * 1000);
    setInterval(task('dhcp.prune', async () => require('./services/homeDhcp').prune()), 6 * 60 * 60 * 1000);

    // Kiosk devices (docs/feature-kiosk-devices.md): expired pairing codes go
    // at once, expired devices are logged (kiosk_expired), revoked/expired
    // devices are deleted after 30 days. Hourly, and once at start.
    const retryKioskCleanup = withRetry('kiosk-cleanup', async () => require('./services/kiosk').cleanup());
    setInterval(task('kiosk.cleanup', retryKioskCleanup), 60 * 60 * 1000);
    setTimeout(task('kiosk.cleanup', retryKioskCleanup), 90 * 1000).unref();

    // Person groups (docs/groups.md): projects whose end date has passed are
    // archived (access ends, data stays); ended invitation links are purged.
    // Hourly, and once at start.
    const retryGroupsArchive = withRetry('groups-archive', async () => require('./services/groups').archiveExpired());
    setInterval(task('groups.archive', retryGroupsArchive), 60 * 60 * 1000);
    setTimeout(task('groups.archive', retryGroupsArchive), 100 * 1000).unref();

    // Directory sync (docs/groups.md "Verzeichnis-Abgleich und Anmeldung"):
    // every minute the directories whose interval (5–1440 min, default 15)
    // has passed are synchronised (a full sync each time, so at least every
    // 24 h). A directory that cannot be read changes nothing.
    const retryDirectorySync = withRetry('directory-sync', async () => require('./services/directory/sync').runDue());
    setInterval(task('directory.sync', retryDirectorySync), 60 * 1000);

    // Zugriff per Gruppe (docs/groups.md): routes with the device ACL allow
    // the devices of released persons and group members — membership, device
    // and account changes rebuild the Caddy config, at most once per 5 s.
    try { require('./services/groupAccess').startCaddySync(); }
    catch (err) { logger.warn({ err: err.message }, 'group access: Caddy sync not started'); }

    // Periodic alert checks (every hour): backup reminder, CPU / RAM / disk
    // thresholds, de-duplicated (services/alertChecks.js).
    const retryAlertChecks = withRetry('alert-checks', () => require('./services/alertChecks').run());
    setInterval(task('alerts.check', retryAlertChecks), 60 * 60 * 1000); // Every hour

    // Notification center: hourly clean-up (queue expiry, history, queue cap)
    // plus a short ticker for delayed messages and e-mail fallbacks.
    try { require('./services/notify').start(); }
    catch (err) { logger.warn({ err: err.message }, 'notification center not started'); }

    // Gateways phase 3a: due notices about new devices, retention of the
    // internet quality values (services/gatewayOps.js).
    try { require('./services/gatewayOps').start(); }
    catch (err) { logger.warn({ err: err.message }, 'gateway network jobs not started'); }

    // ─── Bot blocker counter (every 60s) ──────────────
    // Liest access.log inkrementell und asynchron (services/botBlockerCounter).
    require('./services/botBlockerCounter').start();

    // Log startup
    activity.log('system_start', `${config.app.name} started`, {
      source: 'system',
      severity: 'info',
    });
  }));
  // Media uploads up to 2 GB (docs/plugins.md "Media", since 1.193.0) may take
  // longer than Node's 5-minute requestTimeout: the server allows the upload
  // deadline, middleware/requestDeadline.js keeps 5 minutes for every other body.
  server.requestTimeout = require('./middleware/requestDeadline').UPLOAD_DEADLINE_MS;
  // Idle keep-alive connections: Node closes them later than Caddy (2 min) —
  // see services/caddyAppUpstream.js (ECONNRESET / "socket hang up" when both
  // meet). headersTimeout (60 s) is unchanged: it only runs while a request's
  // headers arrive, not while a connection is idle.
  server.keepAliveTimeout = require('./services/caddyAppUpstream').APP_KEEP_ALIVE_MS;
}

start().catch((err) => {
  logger.fatal({ err }, 'Failed to start server');
  process.exit(1);
});

// Process-level error handlers. Without these, an unhandled rejection
// silently terminates Node (>=15 default) and leaves no log entry.
const { registerProcessErrorHandlers, createShutdownHandler } = require('./lifecycle');
registerProcessErrorHandlers(logger);

// Graceful shutdown via extracted lifecycle helper:
//   - drains in-flight HTTP requests (server.close)
//   - nudges idle keepalive/HTTP2 connections (closeIdleConnections)
//   - force-closes everything at deadline (closeAllConnections)
//   - idempotent: a second SIGTERM is logged and ignored
const shutdown = createShutdownHandler({
  getServer: () => server,
  stoppers: [
    () => stopCollector(),
    () => stopPoller(),
    () => stopSessionCleanup(),
    () => stopMonitor(),
    () => stopAutoBackup(),
    () => require('./utils/loopStall').stop(),
    () => require('./services/logProblems').stop(),
    () => require('./services/webServer').stop(),
    () => require('./services/assistant').stop(),
    () => require('./services/mcp').halt(),
    () => require('./services/netTrial').stop(),
    () => { require('./services/diskHealth').stop().catch(() => {}); },
    () => stopLicenseRefresh(),
    () => require('./services/gatewaySsh/rotation').stop(),
    () => require('./services/gatewayProbe').stopProbe(),
    () => require('./services/gatewayLiveState').stopTicker(),
    () => require('./services/gatewayHealth').stopWatchdog(),
    () => require('./services/caddyReconciler').stopReconciler(),
    () => require('./services/caddySync').stop(),
    () => require('./services/accessReconciler').stop(),
    () => require('./services/groupAccess').stopCaddySync(),
    () => require('./services/tlsGuard').stop(),
    () => require('./services/certAlerts').stop(),
    () => require('./services/botBlockerCounter').stop(),
    () => require('./services/waf').stop(),
    () => require('./services/l4ConnGuard').stop(),
    () => require('./services/localServices').stop(),
    () => require('./services/ipBlock').stop(),
    () => require('./services/scan').stop(),
    () => require('./services/updateNotify').stop(),
    () => require('./services/notify').stop(),
    () => require('./services/gatewayOps').stop(),
    () => require('./services/vpnDns').stop(),
    () => require('./services/edge/hub').closeAll(),
    () => { require('./services/plugins').stop().catch(() => {}); },
  ],
  closeDb: () => { require('./db/connection').closeDb(); },
  timeoutMs: config.intervals.shutdownTimeout,
  logger,
});

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
