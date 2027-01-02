'use strict';

const { APP_SOCKET, PROBE_SOCKET, SENDER, PORTAL_PEER, CLOUD } = require('../utils/doors');

/**
 * Upstream block for every reverse_proxy that targets the local Node app
 * (management UI, portal, route-auth pages, forward-auth subrequest).
 *
 * On a container (re)start — every update — Caddy is listening a few seconds
 * before Node is. Requests in that window used to fail at once with
 * "dial tcp 127.0.0.1:3000: connect: connection refused" → 502. With a
 * try_duration Caddy keeps re-dialing the app for up to APP_TRY_DURATION and
 * the request simply waits.
 *
 * Safe for every method: Caddy always retries when the CONNECTION failed
 * (nothing was sent yet). Once connected, retries are limited to GET (no
 * retry_match set), so a POST is never sent twice.
 */

const APP_TRY_DURATION = '10s';

/**
 * How long the Node app keeps an idle keep-alive connection open
 * (server.keepAliveTimeout, set in server.js).
 *
 * Node's default is 5 s (+ keepAliveTimeoutBuffer 1 s). Caddy keeps idle
 * connections to an upstream for 2 minutes (reverse_proxy http transport,
 * keep_alive idle_timeout, default 2m), Playwright's request context
 * (page.request in the browser tests) without any limit. When Node closes an
 * idle connection in the very moment the client sends the next request on
 * it — likely when the server's event loop is busy and its idle timer fires
 * before it reads the waiting request — the client gets ECONNRESET /
 * "socket hang up"; Caddy retries that only for GET, a POST ends in 502.
 * The side that closes idle connections has to be the client: Node waits
 * longer than Caddy's 2 minutes.
 */
const APP_KEEP_ALIVE_MS = 130 * 1000;
const CADDY_UPSTREAM_IDLE_MS = 120 * 1000;
const APP_TRY_INTERVAL = '250ms';

/**
 * Where the app is: its socket (utils/doors.js). Never its port as a second choice: while the app starts, another program on this server
 * could have that.
 */
function appUpstream(port = 3000, socket = APP_SOCKET) {
  return {
    upstreams: [{ dial: socket ? `unix/${socket}` : `127.0.0.1:${port}` }],
    load_balancing: { try_duration: APP_TRY_DURATION, try_interval: APP_TRY_INTERVAL },
  };
}

const REMOTE = '{http.request.remote.host}';
/**
 * The reverse_proxy to the app, the only way there. It says who is connected to Caddy — set, so that nothing a client sent is left — and
 * under which name the page was asked for (Caddy itself would take both from a proxy it trusts, and it trusts every private address).
 * portal: the page that may name the device (caddyConfig.js, portal); every other one takes such a header away, and every one
 * what only the check before a route says (caddyAuthSubroute.js). more: further fields.
 * Caddy deletes after it has set: one header is never in both.
 */
function appProxy(more = {}, { portal = false, set = {}, port } = {}) {
  return {
    handler: 'reverse_proxy',
    ...appUpstream(port),
    ...more,
    headers: {
      request: {
        set: { ...set, 'X-Forwarded-Host': ['{http.request.hostport}'], [SENDER]: [REMOTE], ...(portal ? { [PORTAL_PEER]: [REMOTE] } : {}) },
        delete: [...(portal ? [] : [PORTAL_PEER]), ...[CLOUD, 'X-Route-Domain', 'X-Forwarded-Method', 'X-Forwarded-Uri'].filter((h) => !(h in set))],
      },
    },
  };
}

/** A server of its own at a socket: GateControl asks itself through Caddy (routes/index.js /health), the way every page goes. */
const probeServer = () => (PROBE_SOCKET ? {
  listen: [`unix/${PROBE_SOCKET}|0600`],
  automatic_https: { disable: true },
  routes: [{ handle: [appProxy({ rewrite: { method: 'GET', uri: '/health/app' } })], terminal: true }],
} : null);

module.exports = { appProxy, probeServer, appUpstream, APP_TRY_DURATION, APP_TRY_INTERVAL, APP_KEEP_ALIVE_MS, CADDY_UPSTREAM_IDLE_MS };
