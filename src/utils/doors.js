'use strict';

// The ways a request gets into GateControl, and who is at the other end.
//
//   * The web server (Caddy) talks to the app over a socket in a folder only root can enter (GC_RUN_DIR, made by entrypoint.sh, inside the
//     container). It says with every request who is connected to it (X-GC-Sender, services/caddyAppUpstream.js).
//   * The port on this server (GC_PORT) is open to every account on it: for monitoring and for a tunnel somebody runs here. What a request
//     says about itself there is its own word.
//
// req.ip stays what it was: for logs and limits, also behind a proxy of one's own. Whoever gives something because of an address takes
// sender(req) — or place(req), where a public address may be taken at its word. Without GC_RUN_DIR (development, tests) both are req.ip.

const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');

const RUN_DIR = process.env.GC_RUN_DIR || '';
const inRun = (name) => (RUN_DIR ? path.join(RUN_DIR, name) : null);
const APP_SOCKET = inRun('app.sock');
const ADMIN_SOCKET = inRun('caddy.sock');
const PROBE_SOCKET = inRun('probe.sock');

const SENDER = 'X-GC-Sender';
const PORTAL_PEER = 'X-GC-Portal-Peer-IP';
// this request came in under the name of its own for Claude in the cloud, on one of its few paths (services/mcp/cloudDoor.js)
const CLOUD = 'X-GC-Cloud';
// what only the web server says
const ITS_WORDS = [SENDER, PORTAL_PEER, CLOUD, 'X-GC-Tls-Group', 'X-Forwarded-Host', 'X-Forwarded-Method', 'X-Forwarded-Uri', 'X-Route-Domain'].map((h) => h.toLowerCase());

const plain = (ip) => String(ip || '').replace(/^::ffff:(?=\d+\.)/i, '');
const isLoopback = (ip) => /^127\./.test(ip) || ip === '::1';

/** For every connection of the web server's socket: it has no address of its own, for express it is the trusted neighbour it was. */
function fromCaddy(sock) {
  sock.gcDoor = 'caddy';
  Object.defineProperty(sock, 'remoteAddress', { value: '127.0.0.1', configurable: true });
}

/** Take away what only the web server may say. */
function strip(req) {
  if (req.socket.gcDoor !== 'port') return;
  for (const h of ITS_WORDS) delete req.headers[h];
}

/**
 * app behind both ways. → the http.Server at the socket (or at the port, without GC_RUN_DIR); ready() once it is there. The port hands
 * its connections to the same server, so that everything attached to it (WebSockets) works on both.
 */
function listen(app, { host, port }, ready) {
  if (!APP_SOCKET) return app.listen(port, host, ready);
  const server = http.createServer((req, res) => { strip(req); app(req, res); });
  server.on('upgrade', strip); // the first one
  server.prependListener('connection', (sock) => { if (!sock.gcDoor) fromCaddy(sock); });
  // (both as an http.Server has it)
  const open = net.createServer({ allowHalfOpen: true, noDelay: true }, (sock) => { sock.gcDoor = 'port'; server.emit('connection', sock); });
  fs.rmSync(APP_SOCKET, { force: true }); // of a run that broke off
  server.listen(APP_SOCKET, () => {
    fs.chmodSync(APP_SOCKET, 0o600);
    open.listen(port, host, ready);
  });
  // without the port the app goes on: nothing of GateControl itself needs it
  open.on('error', (err) => { require('./logger').error({ err: err.message, host, port }, 'the port on this server could not be opened — the web server reaches the app all the same'); if (ready) { const r = ready; ready = null; r(); } });
  const close = server.close.bind(server);
  server.close = (cb) => { open.close(); return close(cb); };
  return server;
}

/** The address that is really connected to the web server; null: nobody can say (over the port of this server). */
function sender(req) {
  const s = req.socket || {};
  if (s.gcDoor === 'port') return null;
  if (s.gcDoor === 'caddy') { const ip = plain(req.headers[SENDER.toLowerCase()]); return net.isIP(ip) ? ip : null; }
  if (s.gcSender !== undefined) return s.gcSender; // a request GateControl makes for somebody itself (services/mcp/dispatch.js)
  return plain(req.ip || s.remoteAddress) || null;
}

let isVpn = null;
/**
 * Where a request comes from, for what depends on a network: the sender. Behind a tunnel or proxy on this server it is the address that
 * one names — a public one only: none there can pass for a device of the VPN or of a home network.
 */
function place(req) {
  const s = sender(req);
  if (s && !isLoopback(s)) return s;
  const said = plain(claimed(req));
  if (!said || isLoopback(said)) return s;
  isVpn ||= require('./fromVpn');
  const a = require('ipaddr.js').process(said);
  return a.range() === 'unicast' && !isVpn(said) ? said : s;
}

/** As req.ip (trust proxy 'loopback', app.js), also for requests express does not see (WebSockets). */
function claimed(req) {
  if (req.ip) return req.ip;
  const list = [...String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean), (req.socket && req.socket.remoteAddress) || ''];
  while (list.length > 1 && isLoopback(plain(list[list.length - 1]))) list.pop();
  return list.pop() || null;
}

/** Somebody on this very server, without a proxy in between that speaks for somebody else. */
function fromHere(req) { return isLoopback(plain(claimed(req))) && (sender(req) === null || isLoopback(sender(req))); }

module.exports = { RUN_DIR, APP_SOCKET, ADMIN_SOCKET, PROBE_SOCKET, SENDER, PORTAL_PEER, CLOUD, listen, sender, place, claimed, fromHere, isLoopback, _strip: strip, atPort: (req) => !!req.socket && req.socket.gcDoor === 'port' };
