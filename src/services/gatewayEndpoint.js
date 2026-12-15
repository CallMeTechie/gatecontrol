'use strict';

/**
 * Where GateControl reaches a gateway (docs/feature-con10er-integration.md §6).
 *
 * Until the container gateways every gateway was a WireGuard peer and its
 * tunnel IP (peers.allowed_ips) was its address — for Caddy (HTTP to the
 * proxy port, TCP/UDP to the listen port) and for the management calls
 * (push, status, probe on the API port). gateway_meta.transport now says how:
 *
 *   tunnel  <tunnel_ip>:<proxy_port | api_port | listen_port>, plain (as before)
 *   direct  <endpoint_host>:<endpoint_port>, always the same port, mTLS with the
 *           client certificate of the gateway CA; the SNI picks the service:
 *           http.gw.internal | api.gw.internal | l4-<routeId>.gw.internal
 *   local   <local_address>:<proxy_port | api_port | listen_port>, plain — the
 *           gateway's address in the Docker network `con10er-gc` (heartbeat)
 *
 * gatewayEndpoint(peerId, purpose, opts) → { transport, scheme, host, port, tls } or null
 *   purpose  'http' (Caddy → proxy) | 'api' (management) | 'l4' (Caddy → TCP listener)
 *   opts     { routeId, listenPort } for 'l4'
 *   tls      null, or { server_name } — the client certificate and the CA come
 *            from gatewayCa (files for Caddy, PEM for node:https)
 * null: the gateway is unknown or has no usable address yet (direct without
 * endpoint, local without a reported address).
 */

const { getDb } = require('../db/connection');
const ipaddr = require('ipaddr.js');

const TRANSPORTS = ['tunnel', 'direct', 'local'];

function tunnelIp(allowedIps) {
  return (allowedIps || '').split('/')[0].split(',')[0].trim() || null;
}

/** A local address the server may dial in plain text: private IPv4 / ULA only. */
function isUsableLocalAddress(addr) {
  const s = String(addr || '').trim();
  if (!s || !ipaddr.isValid(s)) return false;
  try {
    const a = ipaddr.process(s);
    const range = a.range();
    return a.kind() === 'ipv4' ? range === 'private' : range === 'uniqueLocal';
  } catch { return false; }
}

function normTransport(t) {
  return TRANSPORTS.includes(t) ? t : 'tunnel';
}

/**
 * Pure: endpoint from a joined row
 *   { allowed_ips, transport, endpoint_host, endpoint_port, local_address, proxy_port, api_port }.
 */
function endpointOf(row, purpose = 'http', opts = {}) {
  if (!row) return null;
  const transport = normTransport(row.transport);
  const portFor = () => {
    if (purpose === 'api') return Number(row.api_port) || 9876;
    if (purpose === 'l4') return Number(opts.listenPort) || null;
    return Number(row.proxy_port) || 8080;
  };
  if (transport === 'direct') {
    const host = row.endpoint_host ? String(row.endpoint_host).trim() : '';
    const port = Number(row.endpoint_port);
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    const { serverName } = require('./gatewayCa');
    return { transport, scheme: 'https', host, port, tls: { server_name: serverName(purpose, opts.routeId) } };
  }
  if (transport === 'local') {
    if (!isUsableLocalAddress(row.local_address)) return null;
    const port = portFor();
    if (!port) return null;
    return { transport, scheme: 'http', host: String(row.local_address).trim().toLowerCase(), port, tls: null };
  }
  const host = tunnelIp(row.allowed_ips);
  const port = portFor();
  if (!host || !port) return null;
  return { transport, scheme: 'http', host, port, tls: null };
}

const ROW_SQL = `
  SELECT p.allowed_ips, gm.transport, gm.endpoint_host, gm.endpoint_port, gm.local_address,
         gm.proxy_port, gm.api_port
  FROM gateway_meta gm JOIN peers p ON p.id = gm.peer_id
  WHERE gm.peer_id = ?`;

function gatewayEndpoint(peerId, purpose = 'http', opts = {}) {
  const row = getDb().prepare(ROW_SQL).get(peerId);
  return endpointOf(row, purpose, opts);
}

/** "host:port", IPv6 in brackets (Caddy dial / URL authority). */
function dialOf(ep) {
  if (!ep) return null;
  const h = String(ep.host);
  return (h.includes(':') && !h.startsWith('[') ? '[' + h + ']' : h) + ':' + ep.port;
}

/**
 * TLS block for a Caddy upstream (reverse_proxy transport.tls, caddy-l4
 * upstream tls): client certificate of GateControl, the gateway CA as the
 * only root, SNI = the service name. null for plain transports.
 */
function caddyTls(ep) {
  if (!ep || !ep.tls) return null;
  const files = require('./gatewayCa').clientFiles();
  return {
    client_certificate_file: files.cert,
    client_certificate_key_file: files.key,
    root_ca_pem_files: [files.ca],
    server_name: ep.tls.server_name,
  };
}

/**
 * Options for node:http(s).request to the gateway's management API:
 * { mod, options } — mod is http or https, options carry host/port and for
 * direct the client certificate, the CA and servername.
 */
function requestOptions(ep, extra = {}) {
  if (!ep) return null;
  if (!ep.tls) return { mod: require('node:http'), options: { host: ep.host, port: ep.port, ...extra } };
  const creds = require('./gatewayCa').clientCredentials();
  return {
    mod: require('node:https'),
    options: {
      host: ep.host, port: ep.port, servername: ep.tls.server_name,
      cert: creds.cert, key: creds.key, ca: creds.ca,
      minVersion: 'TLSv1.3',
      ...extra,
    },
  };
}

module.exports = {
  TRANSPORTS, gatewayEndpoint, endpointOf, dialOf, caddyTls, requestOptions, isUsableLocalAddress, tunnelIp,
};
