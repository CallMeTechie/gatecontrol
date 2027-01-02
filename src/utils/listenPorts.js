'use strict';

// Which ports of a Caddy configuration another program of this server has, while Caddy does not run (scripts/caddy-start.sh). Only read from
// the kernel's lists, never tried: a port that is opened for a try could be missing to a Caddy that starts at this moment. Which program it
// is cannot be seen from inside the container.

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

/** „tcp/10.8.0.1:443“, „:8000-8010“, „[::]:80“, „udp/:53“ → { net, host ('' = all), from, to }; null for a socket or what cannot be read */
function parseListen(s) {
  const m = /^(?:([a-z0-9+]+)\/)?(?:\[([^\]]*)\]|([^:/]*)):(\d{1,5})(?:-(\d{1,5}))?$/.exec(String(s));
  if (!m) return null;
  const kind = m[1] || 'tcp';
  if (!/^(tcp|udp)[46]?$/.test(kind)) return null;
  const host = (m[2] !== undefined ? m[2] : m[3]).split('%')[0];
  return { net: kind.slice(0, 3), host: ['0.0.0.0', '::'].includes(host) ? '' : host, from: Number(m[4]), to: Number(m[5] || m[4]) };
}
/** Everything a Caddy configuration listens on: the web addresses and the ports that are passed on (layer 4). */
function listensOf(config) {
  const out = [];
  const apps = (config && config.apps) || {};
  for (const app of [apps.http, apps.layer4]) {
    for (const server of Object.values((app && app.servers) || {})) for (const l of Array.isArray(server && server.listen) ? server.listen : []) { const p = parseListen(l); if (p) out.push(p); }
  }
  return out;
}

/** An address as /proc/net/tcp writes it: words of four bytes in the order of the machine. */
function addressOf(hex) {
  const b = Buffer.from(hex, 'hex');
  for (let i = 0; i + 4 <= b.length; i += 4) b.subarray(i, i + 4).reverse();
  if (b.length === 4) return [...b].join('.');
  if (b.subarray(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff) return [...b.subarray(12)].join('.');
  return new net.SocketAddress({ address: Array.from({ length: 8 }, (_, i) => b.readUInt16BE(i * 2).toString(16)).join(':'), family: 'ipv6' }).address;
}
/** What is open on this server: [{ net, host, port }] of IPv4 and IPv6. */
function open(dir = '/proc/net') {
  const out = [];
  for (const f of ['tcp', 'tcp6', 'udp', 'udp6']) {
    let text = '';
    try { text = fs.readFileSync(path.join(dir, f), 'utf8'); } catch { continue; }
    for (const line of text.split('\n').slice(1)) {
      const [, local, , state] = line.trim().split(/\s+/);
      const m = /^([0-9A-F]+):([0-9A-F]{4})$/.exec(local || '');
      if (!m || (f.startsWith('tcp') && state !== '0A')) continue;
      const host = addressOf(m[1]);
      out.push({ net: f.slice(0, 3), host: ['0.0.0.0', '::'].includes(host) ? '' : host, port: parseInt(m[2], 16) });
    }
  }
  return out;
}
const sameHost = (a, b) => {
  if (a === '' || b === '' || a === b) return true;
  return net.isIPv6(a) && net.isIPv6(b) && new net.SocketAddress({ address: a, family: 'ipv6' }).address === new net.SocketAddress({ address: b, family: 'ipv6' }).address;
};
/** → ['443', '53/udp'], the ports of this configuration that are open already while Caddy does not run */
function taken(config, now = open()) {
  const hit = new Set();
  for (const l of listensOf(config)) for (const o of now) if (o.net === l.net && o.port >= l.from && o.port <= l.to && sameHost(l.host, o.host)) hit.add(o.net === 'udp' ? `${o.port}/udp` : String(o.port));
  return [...hit].sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
}

module.exports = { parseListen, listensOf, open, taken };
