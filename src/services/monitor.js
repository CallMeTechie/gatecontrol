'use strict';

const net = require('node:net');
const https = require('node:https');
const http = require('node:http');
const { getDb } = require('../db/connection');
const config = require('../../config/default');
const settings = require('./settings');
const activity = require('./activity');
const circuitBreaker = require('./circuitBreaker');
const logger = require('../utils/logger');
const eventBus = require('./eventBus');
const { requestCaddySync } = require('./caddySync');

let pollerInterval = null;

/**
 * Get monitoring settings. The mail switch is the route_state row of the
 * notification events, the recipient the one of all notification mails
 * (services/notifications.js).
 */
function getSettings() {
  const notifications = require('./notifications');
  return {
    interval: parseInt(settings.get('monitoring.interval', '60'), 10) || 60,
    emailAlerts: notifications.eventEmailOn('route_state'),
    alertEmail: notifications.recipient(),
  };
}

/**
 * HTTP(S) health check — returns { up: boolean, responseTime: number }
 */
async function checkHttp(targetIp, targetPort, useHttps) {
  const start = Date.now();

  return new Promise((resolve) => {
    const mod = useHttps ? https : http;
    const options = {
      hostname: targetIp,
      port: targetPort,
      path: '/',
      method: 'GET',
      timeout: config.timeouts.monitorHttp,
      headers: { 'User-Agent': 'GateControl-Monitor/1.0' },
      // Accept self-signed certificates for backend HTTPS
      ...(useHttps ? { rejectUnauthorized: false } : {}),
    };

    const req = mod.request(options, (res) => {
      const responseTime = Date.now() - start;
      const up = res.statusCode >= 200 && res.statusCode < 400;
      res.resume(); // Consume response to free memory
      resolve({ up, responseTime });
    });

    req.on('timeout', () => {
      req.destroy();
      resolve({ up: false, responseTime: Date.now() - start });
    });

    req.on('error', () => {
      resolve({ up: false, responseTime: Date.now() - start });
    });

    req.end();
  });
}

/**
 * TCP connect check — returns { up: boolean, responseTime: number }
 */
function checkTcp(targetIp, targetPort) {
  return new Promise((resolve) => {
    const start = Date.now();
    const socket = new net.Socket();
    socket.setTimeout(config.timeouts.monitorTcp);

    socket.on('connect', () => {
      const responseTime = Date.now() - start;
      socket.destroy();
      resolve({ up: true, responseTime });
    });

    socket.on('timeout', () => {
      socket.destroy();
      resolve({ up: false, responseTime: Date.now() - start });
    });

    socket.on('error', () => {
      socket.destroy();
      resolve({ up: false, responseTime: Date.now() - start });
    });

    socket.connect(targetPort, targetIp);
  });
}

/** What a gateway itself found at a route with its last sign of life: true | false | null (it says nothing about it). */
function reportedBy(peerId, routeId) {
  const row = getDb().prepare('SELECT alive, last_health FROM gateway_meta WHERE peer_id = ?').get(peerId);
  if (!row || row.alive !== 1) return null;
  let list = null;
  try { list = JSON.parse(row.last_health || 'null').route_reachability; } catch { list = null; }
  const it = Array.isArray(list) ? list.find((x) => x && Number(x.route_id) === routeId) : null;
  return it && typeof it.reachable === 'boolean' ? it.reachable : null;
}

/**
 * Behind a gateway only the gateway can look: target_ip of such a route is a placeholder (127.0.0.1), and what answers there is
 * this server itself. → { up, responseTime } or null: nobody could look. That is no outage of the service; a gateway that is
 * gone has its own message.
 */
async function checkBehindGateway(route) {
  // a TCP connection says nothing about UDP
  if (route.route_type === 'l4' && route.l4_protocol === 'udp') return null;
  const port = route.target_lan_port || route.target_port;
  if (!route.target_lan_host || !port) return null;
  const peers = require('./gatewayWake').wakeCandidates({ peerId: route.target_peer_id, poolId: route.target_pool_id });
  for (const peerId of peers) {
    const start = Date.now();
    let r = null;
    try { r = await require('./gateways').probeGatewayTarget(peerId, route.target_lan_host, port); } catch { r = null; }
    // rejected: outside of the networks it looks into, the gateway's own services among them. Not looked is not down
    if (r && r.probed_target && !r.rejected) return { up: !!r.probe_result, responseTime: Number.isFinite(r.probe_latency_ms) ? r.probe_latency_ms : Date.now() - start };
    const said = reportedBy(peerId, route.id);
    if (said !== null) return { up: said };
  }
  return null;
}

/**
 * Check a single route and update its status
 */
async function checkRoute(route) {
  const db = getDb();
  let result;

  // Determine target IP (peer WG IP or direct target_ip)
  const behindGateway = route.target_kind === 'gateway';
  let targetIp = behindGateway ? route.target_lan_host : route.target_ip;
  const targetPort = behindGateway ? route.target_lan_port || route.target_port : route.target_port;
  if (!behindGateway && route.peer_id) {
    const peer = db.prepare('SELECT allowed_ips FROM peers WHERE id = ?').get(route.peer_id);
    if (peer) targetIp = peer.allowed_ips.split('/')[0];
  }

  if (!targetIp || !targetPort) {
    return null;
  }

  if (behindGateway) {
    result = await checkBehindGateway(route);
    if (!result) return null;
  } else if (route.route_type === 'l4') {
    result = await checkTcp(targetIp, targetPort);
  } else {
    result = await checkHttp(targetIp, targetPort, !!route.backend_https);
  }
  const took = result.responseTime == null ? '' : ` (${result.responseTime}ms)`;

  const newStatus = result.up ? 'up' : 'down';
  const oldStatus = route.monitoring_status;
  const statusChanged = oldStatus && oldStatus !== newStatus;
  const now = new Date().toISOString();

  // Update route monitoring fields
  const updateFields = {
    monitoring_status: newStatus,
    monitoring_last_check: now,
    monitoring_response_time: result.responseTime ?? null,
  };
  if (statusChanged) {
    updateFields.monitoring_last_change = now;
  }

  db.prepare(`
    UPDATE routes SET
      monitoring_status = ?,
      monitoring_last_check = ?,
      monitoring_response_time = ?,
      monitoring_last_change = COALESCE(?, monitoring_last_change)
    WHERE id = ?
  `).run(
    updateFields.monitoring_status,
    updateFields.monitoring_last_check,
    updateFields.monitoring_response_time,
    statusChanged ? updateFields.monitoring_last_change : null,
    route.id
  );

  // Handle status change
  if (statusChanged) {
    const severity = newStatus === 'down' ? 'error' : 'success';
    const eventType = newStatus === 'down' ? 'route_down' : 'route_up';
    const message = newStatus === 'down'
      ? `Route "${route.domain}" is DOWN${took}`
      : `Route "${route.domain}" recovered${took}`;

    // activity.log fires the webhooks (and only those subscribed to this
    // type); a second webhook.notify here delivered every change twice.
    activity.log(eventType, message, {
      source: 'monitor',
      severity,
      details: { routeId: route.id, domain: route.domain, status: newStatus, responseTime: result.responseTime, previousStatus: oldStatus },
    });

    eventBus.publish('monitor', { routeId: route.id, domain: route.domain, status: newStatus });

    // Email alert (own mail with target + response time; the generic activity
    // mail skips route_down/route_up — services/notifications.js).
    const notifications = require('./notifications');
    const alertEmail = notifications.wantsEmail(eventType) ? notifications.recipient() : '';
    // Rule with e-mail fallback (notification center): sent later, only when
    // no app confirmed the push in time.
    const monitoring = { domain: route.domain, status: newStatus, responseTime: result.responseTime, target: `${targetIp}:${targetPort}` };
    if (alertEmail && require('./notify').claimMail(eventType, { subject: `[GateControl] ${message}`, text: message, monitoring })) {
      // deferred
    } else if (alertEmail) {
      try {
        const { sendMonitoringAlert } = require('./email');
        await sendMonitoringAlert({
          to: alertEmail,
          domain: route.domain,
          status: newStatus,
          responseTime: result.responseTime,
          target: `${targetIp}:${targetPort}`,
        });
      } catch (err) {
        logger.warn({ err: err.message, domain: route.domain }, 'Failed to send monitoring email alert');
      }
    }

    logger.info({ routeId: route.id, domain: route.domain, status: newStatus, responseTime: result.responseTime }, 'Route status changed');

    // Auto-WoL: gateway routes with wol_enabled trigger a magic packet on down
    // „nur bei Bedarf“: it is off on purpose, nobody wakes it for being off
    if (oldStatus === 'up' && newStatus === 'down' && !route.on_demand) {
      try { handleRouteDownDetected(route.id); } catch (err) {
        logger.warn({ err: err.message, routeId: route.id }, 'handleRouteDownDetected failed');
      }
    }
  }

  // Circuit breaker integration
  const cbResult = circuitBreaker.checkAndUpdate(route.id, result.up);
  if (cbResult && cbResult.statusChanged) {
    const cbStatus = cbResult.newStatus;
    eventBus.publish('monitor', { routeId: route.id, domain: route.domain, circuit: cbStatus });
    if (cbStatus === 'open') {
      activity.log('circuit_breaker_open', `Circuit breaker opened for "${route.domain}" — returning 503`, {
        source: 'monitor',
        severity: 'warning',
        details: { routeId: route.id, domain: route.domain, cbStatus },
      });
      requestCaddySync().catch(err => logger.warn({ err: err.message, routeId: route.id }, 'Failed to sync Caddy after circuit breaker open'));
    } else if (cbStatus === 'closed') {
      activity.log('circuit_breaker_closed', `Circuit breaker closed for "${route.domain}" — normal operation restored`, {
        source: 'monitor',
        severity: 'success',
        details: { routeId: route.id, domain: route.domain, cbStatus },
      });
      requestCaddySync().catch(err => logger.warn({ err: err.message, routeId: route.id }, 'Failed to sync Caddy after circuit breaker close'));
    }
  }

  return { ...result, status: newStatus, changed: statusChanged };
}

/**
 * Check a single route by ID (manual check)
 */
async function checkRouteById(routeId) {
  const db = getDb();
  const route = db.prepare('SELECT * FROM routes WHERE id = ?').get(routeId);
  if (!route) throw new Error('Route not found');
  return checkRoute(route);
}

/**
 * Run all monitoring checks
 */
async function runChecks() {
  try {
    // Check circuit breaker timeouts (open -> half-open transitions)
    circuitBreaker.checkTimeouts();

    const db = getDb();
    const routes = db.prepare('SELECT * FROM routes WHERE monitoring_enabled = 1 AND enabled = 1').all();

    if (routes.length === 0) return;

    // Half-open circuits will transition to closed/open inside checkRoute,
    // which schedules a coalesced Caddy sync via requestCaddySync() — a
    // pre-emptive sync here is redundant and just multiplies reloads.

    // Run checks in parallel (max 10 concurrent)
    const batchSize = 10;
    for (let i = 0; i < routes.length; i += batchSize) {
      const batch = routes.slice(i, i + batchSize);
      await Promise.all(batch.map(r => checkRoute(r)));
    }
  } catch (err) {
    logger.error({ error: err.message }, 'Monitoring check cycle failed');
  }
}

/**
 * Start the monitoring poller
 */
function startMonitor() {
  if (pollerInterval) return;
  const cfg = getSettings();
  const intervalMs = cfg.interval * 1000;
  logger.info({ intervalMs }, 'Starting uptime monitor');
  // Initial check after 10s (let services start)
  setTimeout(runChecks, 10000);
  pollerInterval = setInterval(require('../utils/loopStall').task('monitor.checks', runChecks), intervalMs);
}

/**
 * Stop the monitoring poller
 */
function stopMonitor() {
  if (pollerInterval) {
    clearInterval(pollerInterval);
    pollerInterval = null;
    logger.info('Uptime monitor stopped');
  }
}

/**
 * Get monitoring summary for dashboard
 */
function getSummary() {
  const db = getDb();
  const total = db.prepare('SELECT COUNT(*) as cnt FROM routes WHERE monitoring_enabled = 1 AND enabled = 1').get().cnt;
  const up = db.prepare("SELECT COUNT(*) as cnt FROM routes WHERE monitoring_enabled = 1 AND enabled = 1 AND monitoring_status = 'up'").get().cnt;
  const down = db.prepare("SELECT COUNT(*) as cnt FROM routes WHERE monitoring_enabled = 1 AND enabled = 1 AND monitoring_status = 'down'").get().cnt;
  return { total, up, down };
}

/**
 * Handle a monitor status change where a route went from "up" → "down".
 * For gateway-typed routes with wol_enabled, triggers Wake-on-LAN via the gateway.
 */
function handleRouteDownDetected(routeId) {
  const db = getDb();
  const route = db.prepare(`
    SELECT id, target_peer_id, target_pool_id, target_lan_host, target_lan_port, wol_enabled, wol_mac, target_kind
    FROM routes WHERE id=?
  `).get(routeId);
  if (!route) return;
  // the gateway it is pinned to, or a live member of its pool (gatewayWake) — never the server's own broadcast
  if (!route.wol_enabled || !route.wol_mac || (!route.target_peer_id && !route.target_pool_id)) return;
  if (route.target_kind !== 'gateway') return;

  require('./gatewayWake').wakeTarget({
    peerId: route.target_peer_id || null,
    poolId: route.target_peer_id ? null : route.target_pool_id,
    mac: route.wol_mac,
    lanHost: route.target_lan_host,
    lanPort: route.target_lan_port,
    timeoutMs: 60000,
  }).catch((err) => { logger.debug({ err: err.message, routeId: route.id }, 'WoL request via gateway failed'); });
}

module.exports = {
  getSettings,
  checkRoute,
  checkRouteById,
  checkTcp,
  runChecks,
  startMonitor,
  stopMonitor,
  getSummary,
  handleRouteDownDetected,
};
