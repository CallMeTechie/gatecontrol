'use strict';

// Is the web server (Caddy) there? (docs/feature-webserver-start.md)
//
//   * alive()    for /health and for the watch: its administration answers, and a request through it reaches the app
//   * start()    the watch: gone for DOWN_MS → the administrators hear of it (webserver_down), and when it is back (webserver_up)
//
// scripts/caddy-start.sh starts Caddy again and again and leaves in its note which ports another program has (utils/listenPorts.js).

const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const settings = require('./settings');
const logger = require('../utils/logger');
const doors = require('../utils/doors');

const CHECK_MS = 20 * 1000;
const DOWN_MS = 60 * 1000;
const K_TOLD = 'webserver.down_told'; // since when (ISO), while the administrators know of it; survives a restart
const NOTE = path.join(process.env.GC_RUN_DIR || '/tmp', 'caddy-start');

function connects(at, timeoutMs) {
  return new Promise((resolve) => {
    const sock = net.connect(at);
    let settled = false;
    const done = (ok) => { if (!settled) { settled = true; sock.destroy(); resolve(ok); } };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
    sock.once('timeout', () => done(false));
  });
}
function throughCaddy(timeoutMs) {
  return new Promise((resolve) => {
    const req = http.get({ socketPath: doors.PROBE_SOCKET, path: '/', headers: { Host: 'localhost' }, signal: AbortSignal.timeout(timeoutMs) }, (res) => { res.resume(); resolve(res.statusCode === 204); });
    req.on('error', () => resolve(false));
  });
}
/**
 * update.sh waits for /health and goes back to the version before when it does not get well: a version nobody can open must not count as
 * well. NODE_ENV=test returns true by design: with network_mode host a test would otherwise ask the live Caddy of this computer.
 */
async function alive(timeoutMs = 500) {
  if (process.env.NODE_ENV === 'test') return true;
  const at = require('./caddyAdminClient').adminAt();
  if (!(await connects(at.socketPath ? { path: at.socketPath } : { host: at.host, port: at.port }, timeoutMs))) return false;
  return !at.socketPath || throughCaddy(2000);
}

// ─── The note of caddy-start.sh ───

const PORT_RE = /^\d{1,5}(\/udp)?$/;
/** What caddy-start.sh noted at its last try. → { tries, taken } */
function noted(file = NOTE) {
  try {
    const [tries, , ports = ''] = fs.readFileSync(file, 'utf8').trim().split(' ');
    return { tries: Number(tries) || 0, taken: ports.split(',').filter((p) => PORT_RE.test(p)).slice(0, 20) };
  } catch { return { tries: 0, taken: [] }; }
}
/** How to see on the server who has a port. */
const lookUp = (port) => `sudo ss -l${port.endsWith('/udp') ? 'u' : 't'}np 'sport = :${port.split('/')[0]}'`;

// ─── The watch ───

let timer = null;
let busy = false;
let since = null; // since when it does not answer
function tell(type, message, details, severity) {
  try { require('./activity').log(type, message, { source: 'system', severity, details }); } catch (err) { logger.warn({ err: err.message }, 'web server: not told'); }
}
async function look(now = Date.now(), is = alive) {
  if (busy) return;
  busy = true;
  try {
    const ok = await is();
    const told = settings.get(K_TOLD, '');
    if (ok) {
      since = null;
      if (told) { settings.set(K_TOLD, ''); tell('webserver_up', 'The web server of GateControl runs again', { since: told }, 'info'); }
      return;
    }
    if (since === null) { since = now; return; }
    if (told || now - since < DOWN_MS || require('./caddyConfig').isForeign()) return;
    const ports = noted().taken;
    settings.set(K_TOLD, new Date(since).toISOString());
    tell('webserver_down', ports.length
      ? `The web server of GateControl does not start: port ${ports.join(', ')} is taken by another program of this server. Which one it is, says on the server: ${lookUp(ports[0])}`
      : 'The web server of GateControl does not run. GateControl goes on trying to start it; the log of the container says why it does not.', { ports, ...(ports.length ? { command: lookUp(ports[0]) } : {}) }, 'error');
  } finally { busy = false; }
}
function start() {
  if (timer) return;
  timer = setInterval(() => { look().catch((err) => logger.warn({ err: err.message }, 'web server not looked at')); }, CHECK_MS);
  timer.unref();
}
function stop() { if (timer) clearInterval(timer); timer = null; since = null; }

module.exports = { alive, noted, lookUp, look, start, stop };
