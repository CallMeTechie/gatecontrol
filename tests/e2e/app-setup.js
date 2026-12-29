#!/usr/bin/env node
'use strict';

// The real app with a made-up world around it, for the scenario
// 47-assistant-setup.js: the AI provider answers by a script (aiChatStub.js),
// the gateway says which ports answer, the web server takes every configuration
// and hands it back. The server side of the assistant is the real one, so card,
// plan and web address are what a person would get. Made-up data only. Steered
// with POST /__setup:
//
//   init       a gateway „Zuhause“ with 192.0.2.0/24 and the domain example.com
//   turns      what the model says next (see aiChatStub.js)
//   ports      the ports that answer        gatewayName    another name for the gateway
//   issued     the certificate of this name is there
//   stopped    the emergency stop, set or lifted
//   remote     the plugin „Fernzugriff“ is there

process.env.NODE_ENV = 'test';
const http = require('node:http');
const caddy = require('../../src/services/caddyConfig');
caddy.syncToCaddy = async () => {};
caddy.caddyApi = async () => JSON.parse(JSON.stringify(caddy.buildCaddyConfig()));
const gateways = require('../../src/services/gateways');
gateways.notifyConfigChanged = async () => {};
let ports = [];
gateways.probeGatewayTarget = async (_id, host, port) => { await new Promise((r) => { setTimeout(r, 60); }); return { probed_target: { host, port }, probe_result: ports.includes(port) }; };
Object.assign(require('../../src/services/assistant/plans/actions/common').TIMES, { certMs: 100, pollMs: 20 });
const stub = require('../helpers/aiChatStub').start().then((s) => { require('../../src/services/ai')._testBase.anthropic = `${s.base}/anthropic`; return s; });

const plugins = require('../../src/services/plugins');
let remote = false;
const real = { get: plugins.get, evaluate: plugins.evaluate };
plugins.get = (id) => (remote && id === 'gatecontrol-remote' ? { id, version: '1.10.0', manifest: {} } : real.get(id));
plugins.evaluate = (p) => (remote && p.id === 'gatecontrol-remote' ? { run: true, reason: null } : real.evaluate(p));

const db = () => require('../../src/db/connection').getDb();
async function control(b) {
  const s = await stub;
  if (b.init) {
    require('../../src/services/license')._overrideForTest({ vpn_peers: -1, http_routes: -1, l4_routes: -1, gateway_http_targets: -1, gateway_peers: -1 });
    const id = (await gateways.createGateway({ name: 'Zuhause' })).peer.id;
    db().prepare('UPDATE gateway_meta SET alive = 1, last_seen_at = ?, last_health = ? WHERE peer_id = ?').run(Date.now(), JSON.stringify({ telemetry: { lan_ip: '192.0.2.2', lan_subnets: [{ cidr: '192.0.2.0/24', primary: true }] } }), id);
    db().prepare("INSERT INTO domains (domain, status, gateway_kind, gateway_peer_id, default_external_enabled) VALUES ('example.com', 'verified', 'gateway', ?, 1)").run(id);
  }
  if (b.turns) s.script('anthropic', ...b.turns);
  if (b.remote !== undefined) remote = b.remote;
  if (b.ports) ports = b.ports;
  if (b.gatewayName) db().prepare("UPDATE peers SET name = ? WHERE peer_type = 'gateway'").run(b.gatewayName);
  if (b.issued) db().prepare("INSERT INTO tls_status (host, state) VALUES (?, 'issued') ON CONFLICT(host) DO UPDATE SET state = 'issued', last_error_code = NULL").run(b.issued);
  if (b.stopped !== undefined) require('../../src/services/assistant/plans/settings').setStopped(b.stopped ? { by: 'Alex Muster', at: Date.now() } : null);
  return { wire: s.wire(), calls: s.calls.length, routes: db().prepare('SELECT domain, external_enabled, target_lan_host, target_lan_port FROM routes ORDER BY id').all(), plans: db().prepare('SELECT id, state FROM assistant_plans ORDER BY created_at, rowid').all() };
}

const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (event, req, res) {
  if (event !== 'request' || req.url !== '/__setup') return emit.apply(this, arguments); // eslint-disable-line prefer-rest-params
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    let out;
    try { out = await control(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { out = { error: e.stack }; }
    res.writeHead(out.error ? 500 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out));
  });
  return true;
};

require('../../src/server.js');
