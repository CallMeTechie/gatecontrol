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
//   mail       GateControl can send e-mails        bent   the web server lets everybody in beside the login
//   minute     a minute went by for the limit of looking at ports
//   stopped    the emergency stop, set or lifted
//   remote     the plugin „Fernzugriff“ is there, but offers no action
//   plugin     a real plugin is installed that offers one (fixtures/plugins/remote-demo), and GateControl has an https address
//   approver   true: another administrator approved the plan that waits, false: this one again
//   people     Mia (an adult) and Ben (a child of a family group), and GateControl has an https address
//   rules      the home has times for everybody, or none any more
//   childDevice  Ben has a VPN device
//   device     { name, own } Mia gets a device: her own, or one an administrator set up → its token and address
//   phone      an Android phone uses this code    connected   every device shook hands just now
//   claude     { init: a Linux computer with the agent and an administrator with a name → its number, token and address,
//                agent: its agent knows Claude Code, age: the passkeys are so many days old, reads: Claude Code looked something up yesterday }
//   answer     how the plugin answers (its /assistant)    redeem   a computer uses this code and comes into the VPN

process.env.NODE_ENV = 'test';
const { remotePackage } = require('../helpers/plugins'); // signs with a key this process trusts
const http = require('node:http');
const caddy = require('../../src/services/caddyConfig');
let silent = false; // the web server neither loads nor answers
caddy.syncToCaddy = async () => (silent ? false : undefined);
caddy.caddyApi = async () => { if (silent) throw new Error('silent'); return JSON.parse(JSON.stringify(caddy.buildCaddyConfig())); };
const gateways = require('../../src/services/gateways');
gateways.notifyConfigChanged = async () => {};
let ports = [];
gateways.probeGatewayTarget = async (_id, host, port) => { await new Promise((r) => { setTimeout(r, 60); }); return { probed_target: { host, port }, probe_result: ports.includes(port) }; };
Object.assign(require('../../src/services/assistant/plans/actions/common').TIMES, { certMs: 100, pollMs: 20 });
require('../../src/services/assistant/plans/actions/plugin').svc.ssh = async () => true;
require('../../src/services/assistant/plans/runner').times.lookMs = 100;
const stub = require('../helpers/aiChatStub').start().then((s) => { require('../../src/services/ai')._testBase.anthropic = `${s.base}/anthropic`; return s; });

const plugins = require('../../src/services/plugins');
let remote = false;
const real = { get: plugins.get, evaluate: plugins.evaluate };
plugins.get = (id) => (remote && id === 'gatecontrol-remote' ? { id, version: '1.10.0', manifest: {} } : real.get(id));
plugins.evaluate = (p) => (remote && p.id === 'gatecontrol-remote' ? { run: true, reason: null } : real.evaluate(p));

const db = () => require('../../src/db/connection').getDb();
const web = require('../helpers/webServer');
let bent = false; // the web server lets everybody through beside the login
require('../../src/services/assistant/plans/actions/loginGate').svc.request = async (q) => {
  const live = await caddy.caddyApi();
  if (bent) for (const s of Object.values(live.apps.http.servers)) s.routes.unshift({ match: [{ host: [q.name] }], handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: '10.8.0.2:8080' }] }] });
  return web.serve(live, q, web.fromDb(db()));
};
let alone; // the gateway before the second one came
let radio = null;
async function control(b) {
  const s = await stub;
  if (b.init) {
    require('../../src/services/license')._overrideForTest({ vpn_peers: -1, http_routes: -1, l4_routes: -1, gateway_http_targets: -1, gateway_peers: -1, route_auth: true });
    const id = (await gateways.createGateway({ name: 'Zuhause' })).peer.id;
    db().prepare('UPDATE gateway_meta SET alive = 1, last_seen_at = ?, last_health = ? WHERE peer_id = ?').run(Date.now(), JSON.stringify({ telemetry: { lan_ip: '192.0.2.2', lan_subnets: [{ cidr: '192.0.2.0/24', primary: true }] } }), id);
    db().prepare("INSERT INTO domains (domain, status, gateway_kind, gateway_peer_id, default_external_enabled) VALUES ('example.com', 'verified', 'gateway', ?, 1)").run(id);
  }
  if (b.turns) s.script('anthropic', ...b.turns);
  if (b.remote !== undefined) remote = b.remote;
  if (b.plugin) {
    require('../../config/default').app.baseUrl = 'https://gate.example.com';
    const staged = plugins.inspect(remotePackage(), 'de');
    await plugins.install(staged.token, { accept: true });
    for (let i = 0; i < 300 && require('../../src/services/plugins/runtime').info('gatecontrol-remote').state !== 'running'; i++) await new Promise((r) => { setTimeout(r, 20); });
  }
  if (b.answer) await plugins.request('gatecontrol-remote', { method: 'POST', path: '/assistant', body: { set: b.answer } });
  if (b.redeem) {
    await require('../../src/services/clientEnrollment').redeemCode(b.redeem, { hostname: 'webserver', platform: 'linux', clientVersion: '1.1.1' }, '192.0.2.40');
    db().prepare("UPDATE peers SET latest_handshake = ? WHERE peer_type <> 'gateway'").run(Math.floor(Date.now() / 1000) + 1);
  }
  if (b.approver !== undefined) {
    db().prepare("INSERT OR IGNORE INTO users (username, display_name, password_hash, role, enabled) VALUES ('alex', 'Alex Muster', 'x', 'admin', 1)").run();
    const u = db().prepare(`SELECT id, display_name AS name FROM users WHERE username ${b.approver ? '=' : '<>'} 'alex' AND role = 'admin' ORDER BY id LIMIT 1`).get();
    db().prepare("UPDATE assistant_plans SET decided_by = ?, decided_name = ? WHERE state = 'waiting_human'").run(u.id, u.name || 'Administrator');
  }
  if (b.people) {
    require('../../config/default').app.baseUrl = 'https://gate.example.com';
    const add = db().prepare("INSERT OR IGNORE INTO users (username, display_name, password_hash, role, enabled) VALUES (?, ?, 'x', 'user', 1)");
    for (const [u, n] of [['mia', 'Mia Muster'], ['ben', 'Ben Beispiel']]) add.run(u, n);
    const family = db().prepare("INSERT INTO groups (name, kind) VALUES ('Familie Muster', 'family')").run().lastInsertRowid;
    db().prepare("INSERT INTO group_members (group_id, user_id, role) SELECT ?, id, 'child' FROM users WHERE username = 'ben'").run(family);
    // there is no `wg` here: the configuration of an iPhone names the key of the server
    const keys = require('../../src/utils/crypto');
    const { privateKey, publicKey } = await keys.generateKeyPair();
    keys.derivePublicKey = async () => publicKey;
    const conf = require('../../config/default').wireguard.configPath;
    require('node:fs').mkdirSync(require('node:path').dirname(conf), { recursive: true });
    require('node:fs').writeFileSync(conf, `[Interface]\nPrivateKey = ${privateKey}\n`);
  }
  if (b.rules !== undefined) {
    const dns = require('../../src/services/homeDns');
    const g = db().prepare("SELECT id FROM peers WHERE peer_type = 'gateway'").get().id;
    dns.setGeneral(g, { enabled: true });
    dns.updateProfile(g, 'default', { schedules: b.rules ? [{ days: [1, 2, 3, 4, 5, 6, 7], from: '20:00', to: '07:00', block: 'all' }] : [] });
  }
  if (b.childDevice) db().prepare("INSERT INTO peers (name, public_key, allowed_ips, dns, enabled, peer_type, user_id) SELECT 'Bens-Tablet', 'k-ben', '10.8.0.77/32', '10.8.0.1', 1, 'regular', id FROM users WHERE username = 'ben'").run();
  let device;
  if (b.device) {
    const ce = require('../../src/services/clientEnrollment');
    const id = (u) => db().prepare(`SELECT id FROM users WHERE ${u ? 'username = ?' : "role = 'admin' AND ? IS NULL"} ORDER BY id LIMIT 1`).get(u).id;
    db().prepare("UPDATE users SET language = 'de' WHERE username = 'mia'").run();
    const { code } = ce.createCode({ userId: id('mia'), name: b.device.name, actorId: id(b.device.own ? 'mia' : null) });
    const r = await ce.redeemCode(code, { hostname: b.device.name.replace(/\W+/g, '-'), platform: 'android', clientVersion: '3.0.0' }, '192.0.2.77');
    device = { token: r.token, ip: db().prepare('SELECT allowed_ips FROM peers WHERE id = ?').get(r.peerId).allowed_ips.split('/')[0] };
  }
  if (b.phone) await require('../../src/services/clientEnrollment').redeemCode(b.phone, { hostname: 'Pixel 9', platform: 'android', clientVersion: '3.0.0' }, '192.0.2.77');
  if (b.connected) db().prepare("UPDATE peers SET latest_handshake = ? WHERE peer_type <> 'gateway'").run(Math.floor(Date.now() / 1000) + 1);
  if (b.expire) db().prepare('UPDATE client_enrollment_codes SET expires_at = ? WHERE consumed_at IS NULL').run(Date.now() - 1);
  let claude;
  let ids;
  if (b.claude && b.claude.init) {
    require('../../src/services/license')._overrideForTest({ vpn_peers: -1, http_routes: -1, api_tokens: true, route_auth: true });
    db().prepare("UPDATE users SET display_name = 'Kim Beispiel', email = 'kim@example.com', language = 'de' WHERE role = 'admin'").run();
    const add = db().prepare("INSERT INTO peers (name, public_key, allowed_ips, dns, enabled, peer_type, client_platform, client_version) VALUES (?, ?, ?, '10.8.0.1', 1, 'regular', ?, ?)");
    const id = Number(add.run('debian-werkstatt', 'k-werkstatt', '10.8.0.41/32', 'linux', '1.3.0').lastInsertRowid);
    add.run('telefon', 'k-telefon', '10.8.0.42/32', 'android', '3.0.0');
    require('../../src/services/wireguard').getStatus = async () => ({ peers: [{ publicKey: 'k-werkstatt', isOnline: true }] });
    const web = db().prepare('INSERT INTO routes (domain, target_ip, target_port, enabled, external_enabled, route_type, peer_id) VALUES (?, ?, ?, ?, ?, ?, ?)');
    web.run('vorschau.example.com', '10.8.0.41', 3000, 0, 1, 'http', id);
    web.run('intern.example.com', '10.8.0.41', 8080, 1, 0, 'http', id);
    const printer = Number(add.run('drucker-alt', 'k-drucker', '10.8.0.43/32', null, null).lastInsertRowid);
    db().prepare('UPDATE peers SET dns = NULL WHERE id = ?').run(printer);
    db().prepare("INSERT INTO routes (domain, target_ip, target_port, enabled, external_enabled, route_type, peer_id, mirror_enabled, mirror_targets) VALUES ('druck.example.com', '10.8.0.43', 631, 0, 1, 'http', ?, 1, ?)").run(printer, JSON.stringify([{ peer_id: id + 1, port: 9100 }]));
    db().prepare("INSERT OR IGNORE INTO domains (domain, status) VALUES ('example.com', 'verified')").run();
    const lost = Number(add.run('laptop-alt', 'k-laptop', '10.8.0.44/32', null, null).lastInsertRowid);
    db().prepare('UPDATE peers SET enabled = 0 WHERE id = ?').run(lost);
    db().prepare("INSERT INTO activity_log (event_type, message, details, source, severity, created_at) VALUES ('peer_disabled', 'x', ?, 'admin', 'info', datetime('now', '-9 days'))").run(JSON.stringify({ peerId: lost, userId: db().prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get().id }));
    const house = (await require('../../src/services/gateways').createGateway({ name: 'pi-keller' })).peer.id;
    db().prepare('UPDATE gateway_meta SET last_health = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: { capabilities: ['radio', 'netwatch', 'inetq', 'print', 'dns', 'failover-uplink'], radio: { stack: 'deconz' } } }), house);
    db().prepare("INSERT INTO netwatch_devices (peer_id, mac, hostname, status, first_seen, last_seen, created_at) VALUES (?, '02:00:00:00:00:41', 'android-7f3a', 'new', 1, 1, 1)").run(house);
    const publish = require('../../src/services/assistant/plans/actions/publish');
    publish.reachable = async () => {}; // no DNS here
    publish.guard = async (routeId) => { db().prepare('UPDATE routes SET external_enabled = 1 WHERE id = ?').run(routeId); };
    // (this app has no https address, and the line needs one)
    const agents = require('../../src/services/remote/agentScript');
    const line = agents.agent;
    agents.agent = () => { const c = require('../../config/default').app; const was = c.baseUrl; c.baseUrl = 'https://gate.example.com'; try { return line(); } finally { c.baseUrl = was; } };
    claude = { id, ip: '10.8.0.41', token: require('../../src/services/tokens').create({ name: 'agent', scopes: ['client'], peerId: id }).rawToken };
  }
  // is the computer the one GateControl runs on? 'yes', 'ask' (GateControl cannot see it), 'no'
  if (b.claude && b.claude.server) require('../../src/services/mcp/onServer')._setForTest({ interfaces: () => (b.claude.server === 'yes' ? { wg0: [{ address: '10.8.0.41', internal: false }] } : {}), sees: () => b.claude.server !== 'ask' });
  if (b.claude && b.claude.version) db().prepare("UPDATE peers SET client_version = ? WHERE name = 'debian-werkstatt'").run(b.claude.version); // not said yet what it can do
  if (b.claude && b.claude.agent) { // updated: the version that can do it
    const id = db().prepare("SELECT id FROM peers WHERE name = 'debian-werkstatt'").get().id;
    db().prepare("UPDATE peers SET client_version = '1.4.0' WHERE id = ?").run(id);
    require('../../src/services/mcp/agents').note(id, 'linux', 'mcp');
  }
  if (b.claude && b.claude.cloud) { // the door is open and Claude in the cloud has sent the browser here → the ticket
    const signIn = require('../../src/services/mcp/cloudSignIn');
    const key = db().prepare("SELECT p.id, p.user_id FROM admin_passkeys p JOIN users u ON u.id = p.user_id WHERE u.role = 'admin' ORDER BY p.id LIMIT 1").get();
    if (!signIn.door()) db().prepare("INSERT OR REPLACE INTO mcp_cloud (id, domain, on_at) VALUES (1, 'claude.example.com', 1)").run();
    const link = signIn.open(key.user_id, key.id);
    ids = { ticket: signIn.authorize({ response_type: 'code', client_id: signIn.CLIENT, redirect_uri: signIn.CALLBACK, code_challenge: require('crypto').createHash('sha256').update('v'.repeat(64)).digest('base64url'), code_challenge_method: 'S256', state: 'e2e', resource: `https://claude.example.com/mcp/${link.path}` }) };
  }
  if (b.claude && b.claude.cloudCode) { // Claude fetches its keys and looks something up
    const signIn = require('../../src/services/mcp/cloudSignIn');
    const r = signIn.token({ grant_type: 'authorization_code', client_id: signIn.CLIENT, redirect_uri: signIn.CALLBACK, code: b.claude.cloudCode, code_verifier: 'v'.repeat(64) });
    const a = db().prepare("SELECT id, cloud_path FROM mcp_accesses WHERE kind = 'cloud' AND enabled = 1").get();
    await require('../../src/services/mcp/protocol').handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'gc_status', arguments: {}, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } } }, { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'gc_status' }, { accessId: a.id, ip: null, lang: 'de' });
    require('../../src/services/mcp/store').used(a.id);
    ids = { works: !!signIn.accessOf(r.body.access_token, a.cloud_path) };
  }
  if (b.claude && b.claude.cloudAsk) {
    const a = db().prepare("SELECT id FROM mcp_accesses WHERE kind = 'cloud' AND enabled = 1").get();
    const id = db().prepare("SELECT id FROM routes WHERE domain = 'intern.example.com'").get().id;
    ids = { request: (await require('../../src/services/mcp').propose(a.id, { steps: [{ function: 'routes.note', params: { id, note: 'Nur für die Werkstatt' } }], reason: 'Du wolltest wissen, wofür die Adresse da ist.', request_key: 'cloud-e2e-0001' })).id };
  }
  if (b.claude && b.claude.mail) {
    for (const [k, v] of [['smtp_host', 'mail.example.com'], ['smtp_port', '587'], ['smtp_from', 'gc@example.com']]) require('../../src/services/settings').set(k, v);
  }
  // five times no within an hour is a pause: the pictures want to go on
  if (b.claude && b.claude.calm) db().prepare("DELETE FROM mcp_requests WHERE state = 'rejected'").run();
  if (b.claude && b.claude.entrance) {
    require('../../src/services/license')._overrideForTest({ vpn_peers: -1, http_routes: -1, l4_routes: -1, api_tokens: true, route_auth: true, access_windows: true, peer_acl: true, share_links: true });
    for (const [k, v] of [['smtp_host', 'mail.example.com'], ['smtp_port', '25'], ['smtp_from', 'gc@example.com']]) require('../../src/services/settings').set(k, v);
    const id = db().prepare("SELECT id FROM routes WHERE domain = 'vorschau.example.com'").get().id;
    // as it was afterwards: what comes later is taken back only when nobody changed it
    if (b.claude.entrance === 'link') { const made = require('../../src/services/shareLinks').createShareLink(id, { expiresInHours: 72, label: 'Vorschau für den Kunden' }); return { claude: { link: made.id } }; }
    if (b.claude.entrance === 'times') { const rules = require('../../src/services/accessRules'); rules.deleteForTarget('route', id); return { claude: { rule: rules.createRule({ target_type: 'route', target_id: id, mode: 'allow', schedule: 'Mo-Fr 08:00-18:00', label: 'Arbeitszeit' }).id } }; }
    if (b.claude.entrance === 'no_times') { require('../../src/services/accessRules').deleteForTarget('route', id); return {}; }
    // and exactly as it was again: update() writes more of the row than what it is given
    if (b.claude.entrance === 'list') { db().prepare('UPDATE routes SET acl_enabled = 1 WHERE id = ?').run(id); db().prepare("INSERT INTO route_peer_acl (route_id, peer_id) SELECT ?, id FROM peers WHERE name LIKE 'telefon%'").run(id); return {}; }
    if (b.claude.entrance === 'no_list') { db().prepare('UPDATE routes SET acl_enabled = 0 WHERE id = ?').run(id); db().prepare('DELETE FROM route_peer_acl WHERE route_id = ?').run(id); return {}; }
    if (b.claude.entrance === 'wanted') { require('../../src/services/routeGuard').acknowledge(id); return {}; }
    if (b.claude.entrance === 'off') db().prepare('DELETE FROM route_auth_share_links WHERE route_id = ?').run(id);
    if (b.claude.entrance === 'off') db().prepare('DELETE FROM route_auth WHERE route_id = ?').run(id);
    else db().prepare("INSERT OR IGNORE INTO route_auth (route_id, auth_type, email, session_max_age) VALUES (?, 'email_code', 'kim@example.com', 86400000)").run(id);
  }
  if (b.claude && b.claude.more) db().prepare("UPDATE mcp_accesses SET alone = '{}', brake_at = ?").run(Date.now());
  if (b.claude && b.claude.home) { // the person lets it read who is at home; a device there with a profile, the gateway away
    const store = require('../../src/services/mcp/store');
    for (const a of store.accesses()) store.setAccess(a.id, { enabled: true, areas: { ...JSON.parse(a.areas), personal: 'ask' } });
    for (const a of store.accesses()) { const grants = require('../../src/services/mcp/grants'); if (!grants.live(a.id, 'home')) grants.start(store.access(a.id), 'home', 60); }
    const house = db().prepare("SELECT id FROM peers WHERE name = 'pi-keller'").get().id;
    const dns = require('../../src/services/homeDns');
    dns.setGeneral(house, { enabled: true });
    const kid = db().prepare("INSERT INTO users (username, display_name, password_hash, role, enabled) VALUES ('mia', 'Mia Beispiel', 'x', 'user', 1)").run().lastInsertRowid;
    const game = db().prepare("INSERT INTO netwatch_devices (peer_id, mac, name, hostname, status, owner_user_id, first_seen, last_seen, created_at) VALUES (?, '02:00:00:00:00:52', 'Spielkonsole', 'konsole', 'known', ?, 1, 1, 1)").run(house, kid).lastInsertRowid;
    dns.createProfile(house, { name: 'Kinder', users: [Number(kid)], devices: [], lists: ['ads', 'adult'], schedules: [{ days: [1, 2, 3, 4, 5], from: '20:00', to: '07:00', block: 'all' }, { days: [6, 7], from: '22:00', to: '08:00', block: 'categories', categories: ['social', 'games'] }] });
    const box = Number(db().prepare("INSERT INTO peers (name, public_key, allowed_ips, enabled, peer_type, client_platform, user_id) VALUES ('tv-wohnzimmer', 'k-tv', '10.8.0.47/32', 1, 'regular', 'android-tv', ?)").run(kid).lastInsertRowid);
    const tv = db().prepare("INSERT INTO api_tokens (name, token_hash, scopes, user_id, peer_id) VALUES ('tv-wohnzimmer', 'h-tv', '[\"client\"]', ?, ?)").run(kid, box).lastInsertRowid;
    // one address released for the TV itself, one for its person
    const route = (domain, users) => db().prepare("INSERT INTO routes (domain, target_ip, target_port, enabled, external_enabled, route_type, https_enabled, acl_enabled, acl_people, user_ids) VALUES (?, '10.8.0.60', 80, 1, 0, 'http', 1, 1, 1, ?)").run(domain, users).lastInsertRowid;
    db().prepare('INSERT INTO route_peer_acl (route_id, peer_id) VALUES (?, ?)').run(route('filme.example.com', null), box);
    route('fotos.example.com', JSON.stringify([Number(kid)]));
    require('../../src/services/settings').set('household.tv', '0');
    require('../../src/services/homeInternet').pause(Number(kid), new Date(Date.now() + 3600000).toISOString());
    require('../../src/services/gatewayFeatures').set(house, { inetq: { enabled: false } });
    // it hands out the addresses at home, and two devices go through the gateways
    const row = db().prepare('SELECT settings FROM gateway_features WHERE peer_id = ?').get(house);
    db().prepare('UPDATE gateway_features SET settings = ? WHERE peer_id = ?').run(JSON.stringify({ ...JSON.parse(row.settings), dhcp: { stage: 'on', rangeStart: '192.168.1.100', rangeEnd: '192.168.1.199', gen: 1, net: { subnet: '192.168.1.0/24', router: '192.168.1.1', self: '192.168.1.23' } },
      house: { stage: 'off', vip: '192.168.1.10', members: [house], devices: [{ mac: '02:00:00:00:00:52', ip: '192.168.1.52', name: 'Spielkonsole', via: 'A' }] }, wlanguard: { enabled: true } }), house);
    db().prepare('UPDATE gateway_meta SET alive = 0 WHERE peer_id = ?').run(house);
    ids = { console: Number(game), tv: Number(tv) };
  }
  if (b.claude && b.claude.zigbee !== undefined) { // the gateway with its radio: 'deconz', 'zigbee2mqtt', or false as it was before
    const at = db().prepare("SELECT id FROM peers WHERE name = 'pi-keller'").get().id;
    const features = require('../../src/services/gatewayFeatures');
    if (!b.claude.zigbee) { db().prepare('UPDATE gateway_meta SET last_health = ?, alive = ?, last_seen_at = ? WHERE peer_id = ?').run(radio.last_health, radio.alive, radio.last_seen_at, at); require('../../src/services/gateways').mgmtCall = radio.call; return {}; }
    if (!radio) radio = { ...db().prepare('SELECT last_health, alive, last_seen_at FROM gateway_meta WHERE peer_id = ?').get(at), call: require('../../src/services/gateways').mgmtCall };
    const stack = b.claude.zigbee;
    const part = { stack, state: 'running', channel: 11, devices: 20, recent: [] };
    const tel = { gateway_version: '1.67.0', capabilities: ['radio', 'radio-stacks', 'radio-diag', 'radio-channel'], features: { radio: { enabled: true, stack, sticks: [], zigbee: part, zigbee2mqtt: part, ble: { enabled: false, state: 'off' }, thread: { sticks: 0, models: [], otbr: false } } } };
    db().prepare('UPDATE gateway_meta SET last_health = ?, alive = 1, last_seen_at = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: tel }), Date.now(), at);
    features.set(at, { radio: { stack }, wlanguard: { enabled: false } }, { user: 'system' }); // armed, the home alarm locks the channel
    const mac = (n) => `00:15:8d:00:0a:0b:0c:${String(n).padStart(2, '0')}`;
    const names = ['Rauchmelder Flur', 'Rauchmelder Schlafzimmer', 'Wassermelder Bad'];
    const devices = Array.from({ length: 20 }, (_, i) => ({ mac: mac(i + 10), name: i < 6 ? `Lampe ${i + 1}` : names[i - 6] || `Schalter ${i - 8}`, kind: i < 6 ? 'router' : 'end', power: i < 6 ? 'mains' : 'battery' }));
    require('../../src/services/gateways').mgmtCall = async (id, path) => (path === '/api/radio/zigbee/diag' ? { status: 200, body: { diag: { at: new Date().toISOString(), stack, score: 55, findings: [{ id: 'w', code: 'wifi_overlap', severity: 'warn', params: {} }], channel: { current: 11, best: 25 }, devices } } } : { status: 202, body: {} });
    if (stack === 'zigbee2mqtt') db().prepare("INSERT OR REPLACE INTO gateway_zigbee_devices (peer_id, ieee, name, model, vendor, kind, dev_type, power, supported, interview, available, seen_at, reported_at) VALUES (?, ?, 'Steckdose Keller', 'E1603', 'IKEA', 'plug', 'Router', 'Mains', 1, 'done', 1, ?, ?)").run(at, mac(1), Date.now(), Date.now());
    return { ids: { plug: mac(1) } };
  }
  if (b.claude && b.claude.pool) { // a second gateway that takes over, and a newer version of the software
    const first = db().prepare("SELECT id FROM peers WHERE name = 'pi-keller'").get().id;
    require('../../src/services/license')._overrideForTest({ vpn_peers: -1, http_routes: -1, l4_routes: -1, gateway_http_targets: -1, gateway_peers: -1, gateway_pools: true, gateway_pools_limit: -1, api_tokens: true, route_auth: true });
    const second = (await require('../../src/services/gateways').createGateway({ name: 'pi-garten' })).peer.id;
    const pool = require('../../src/services/gatewayPool');
    const id = Number(pool.createPool({ name: 'Zuhause', mode: 'failover', failback_cooldown_s: 180 }));
    [first, second].forEach((x, i) => pool.addMember(id, x, i + 1));
    db().prepare("INSERT INTO routes (domain, target_ip, target_port, target_kind, target_pool_id, target_lan_host, target_lan_port, enabled, route_type) VALUES ('bilder.example.com', '', 80, 'gateway', ?, '192.168.1.30', 80, 1, 'http')").run(id);
    alone = db().prepare('SELECT last_health, alive, last_seen_at, peer_id FROM gateway_meta WHERE peer_id = ?').get(first);
    for (const x of [first, second]) db().prepare('UPDATE gateway_meta SET last_health = ?, alive = 1, last_seen_at = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: { gateway_version: '1.30.0', state_dir_writable: true } }), Date.now(), x);
    require('../../src/services/gatewayRelease').getLatestVersion = () => '1.31.0';
    ids = { pool: id, second };
  }
  if (b.claude && b.claude.pool === false) { // … and as it was before
    db().prepare("DELETE FROM routes WHERE domain = 'bilder.example.com'").run();
    db().prepare('DELETE FROM gateway_pools').run();
    db().prepare("DELETE FROM peers WHERE name = 'pi-garten'").run();
    db().prepare('UPDATE gateway_meta SET last_health = ?, alive = ?, last_seen_at = ? WHERE peer_id = ?').run(...Object.values(alone));
  }
  if (b.claude && b.claude.backup) { // 'fresh': at the storage target and checked there; 'old': neither
    require('../../src/services/license')._overrideForTest({ vpn_peers: -1, http_routes: -1, l4_routes: -1, gateway_http_targets: -1, gateway_peers: -1, api_tokens: true, route_auth: true, scheduled_backups: true });
    const auto = require('../../src/services/autobackup');
    const offsite = require('../../src/services/offsite');
    const fresh = b.claude.backup === 'fresh';
    for (const f of auto.listBackupFiles()) auto.deleteBackupFile(f.filename);
    const made = await auto.runBackup({ offsite: false });
    const when = new Date(Date.now() - (fresh ? 9 * 3600000 : 23 * 86400000));
    require('node:fs').utimesSync(require('node:path').join(auto.BACKUP_DIR, made), when, when);
    require('../../src/services/settings').set('autobackup_retention', '1');
    const archive = offsite.remoteNameFor(made);
    db().prepare('DELETE FROM backup_targets').run();
    db().prepare("INSERT INTO backup_targets (id, name, type, config_enc, enabled, keep, created_at, last_run_at, last_status, last_verify_status, last_verify_detail) VALUES (1, 'NAS im Keller', 'smb', 'x', ?, 7, '2026-01-01', ?, 'ok', 'ok', ?)").run(fresh ? 1 : 0, new Date().toISOString(), fresh ? JSON.stringify({ file: archive }) : null);
    offsite.getOffsiteSettings = () => ({ passphrase_set: true, include_key: true });
    offsite.listRemoteFiles = async () => [{ name: archive, size: 48 * 1048576 }];
    offsite.verifyTarget = async () => ({ file: archive, size: 48 * 1048576, gc_version: '1.406.0', include_key: true, counts: { peers: 14, routes: 23, users: 4, settings: 9 }, plugins_incomplete: [], warnings: [] });
    offsite.uploadAfterBackup = async () => ({});
    require('../../src/services/autoUpdate').getStatus = () => ({ status: 'active', mode: 'auto', window: { enabled: true }, running_version: '1.406.0' });
    require('../../src/services/releaseWatch').latestVersion = () => '1.407.0';
  }
  if (b.claude && b.claude.hears) { // a device of the person that gets notifications
    const a = require('../../src/services/mcp/store').accesses()[0];
    const made = require('../../src/services/tokens').create({ name: 'handy', scopes: ['client'], peerId: null });
    const t = made.id || db().prepare('SELECT MAX(id) AS id FROM api_tokens').get().id;
    db().prepare('UPDATE api_tokens SET user_id = ? WHERE id = ?').run(a.owner_user_id, t);
    db().prepare("INSERT OR REPLACE INTO notify_device_prefs (token_id, enabled, topics) VALUES (?, 1, '[]')").run(t);
  }
  if (b.claude && b.claude.clear) db().prepare("DELETE FROM mcp_requests WHERE state IN ('open', 'rejected')").run();
  if (b.claude && b.claude.lacks !== undefined) { // the next backups lack something, or nothing
    const auto = require('../../src/services/autobackup');
    auto._real = auto._real || auto.filesWithInfo;
    auto.filesWithInfo = b.claude.lacks ? () => auto._real().map((f) => ({ ...f, incomplete: [{ id: 'gatecontrol-mail', name: 'Mail', parts: [{ part: 'database', reason: 'too_large' }] }, { id: 'gatecontrol-foto', name: 'Fotos', parts: [{ part: 'media', reason: 'too_large' }] }] })) : auto._real;
  }
  if (b.claude && b.claude.calls) require('../../src/middleware/rateLimit').mcpLimiter.resetKey('mcp:10.8.0.41');
  if (b.claude && b.claude.timeUp) { db().prepare('UPDATE mcp_grants SET ends_at = ? WHERE ended_at IS NULL').run(Date.now()); require('../../src/services/mcp/grants').tick(); }
  if (b.claude && b.claude.ended) { db().prepare('UPDATE mcp_web SET ends_at = 1 WHERE ends_at IS NOT NULL').run(); await require('../../src/services/mcp/web').sweep(); }
  if (b.claude && b.claude.moved) db().prepare("UPDATE peers SET description = 'von Kim' WHERE name LIKE 'telefon%'").run();
  if (b.claude && b.claude.trial) {
    const trials = require('../../src/services/netTrial');
    const phone = db().prepare("SELECT id FROM peers WHERE name LIKE 'telefon%'").get().id;
    db().prepare("UPDATE peers SET client_platform = 'android', dns = NULL WHERE id = ?").run(phone);
    if (b.claude.trial === 'fetched') trials.fetched(phone, 'config');
    if (b.claude.trial === 'gateway') { const house = db().prepare("SELECT id FROM peers WHERE name = 'pi-keller'").get().id; db().prepare('UPDATE gateway_meta SET alive = 1, last_seen_at = ? WHERE peer_id = ?').run(Date.now(), house); trials.gatewayHas(house); }
    if (b.claude.trial === 'line') { const house = db().prepare("SELECT id FROM peers WHERE name = 'pi-keller'").get().id; db().prepare("INSERT INTO uplink_events (peer_id, uid, kind, at, created_at) VALUES (?, 'e2e-line', 'failover', ?, ?)").run(house, Date.now(), Date.now()); trials.gatewayHas(house); db().prepare('UPDATE net_trials SET up = up - 200000, started_at = started_at - 200000').run(); await trials._look(); }
    if (b.claude.trial === 'line_over') db().prepare("DELETE FROM uplink_events WHERE uid = 'e2e-line'").run();
    if (b.claude.trial === 'over') { db().prepare('UPDATE net_trials SET up = up - 200000, started_at = started_at - 200000').run(); await trials._look(); }
    if (b.claude.trial === 'allowed') { require('../../src/services/license')._overrideForTest({ vpn_peers: -1, http_routes: -1, api_tokens: true, route_auth: true, custom_dns: true }); const store = require('../../src/services/mcp/store'); for (const a of store.accesses()) store.setAccess(a.id, { enabled: true, areas: { ...JSON.parse(a.areas), server: 'ask' } }); }
  }
  if (b.claude && b.claude.ids) {
    const web = (d) => db().prepare('SELECT id, enabled FROM routes WHERE domain = ?').get(d);
    ids = { web: db().prepare("SELECT COUNT(*) AS n FROM routes WHERE domain LIKE '%.werkstatt.example.com' AND claude_ref IS NOT NULL").get().n, open: web('vorschau.example.com').id, on: web('vorschau.example.com').enabled, inner: web('intern.example.com').id, print: web('druck.example.com').id, phone: db().prepare("SELECT id FROM peers WHERE name LIKE 'telefon%'").get().id, lost: db().prepare("SELECT id FROM peers WHERE name = 'laptop-alt'").get().id, gateway: db().prepare("SELECT id FROM peers WHERE name = 'pi-keller'").get().id, inhouse: db().prepare("SELECT id FROM netwatch_devices WHERE hostname = 'android-7f3a'").get().id, printer: db().prepare("SELECT id FROM peers WHERE name LIKE 'drucker%'").get().id };
  }
  if (b.claude && b.claude.age) db().prepare("UPDATE admin_passkeys SET created_at = datetime('now', ?)").run(`-${b.claude.age} days`);
  if (b.claude && b.claude.reads) {
    const add = db().prepare('INSERT OR REPLACE INTO mcp_reads (access_id, hour, function, n, first_at) SELECT id, ?, ?, ?, ? FROM mcp_accesses ORDER BY id LIMIT 1');
    const now = Math.floor(Date.now() / 3600000);
    for (const [ago, fn, n] of [[24, 'status.problems', 2], [24, 'backups.targets', 1], [25, 'peers.list', 4], [25, 'routes.list', 3], [25, 'logs.errors', 1]]) add.run(now - ago, fn, n, (now - ago) * 3600000 + 17 * 60000);
  }
  if (b.mail !== undefined) for (const [k, v] of [['smtp_host', 'mail.example.com'], ['smtp_port', '587'], ['smtp_from', 'gc@example.com']]) require('../../src/services/settings').set(k, b.mail ? v : '');
  if (b.bent !== undefined) bent = b.bent;
  if (b.silent !== undefined) silent = b.silent;
  if (b.minute) require('../../src/services/assistant/setup')._resetForTest();
  if (b.ports) ports = b.ports;
  if (b.gatewayName) db().prepare("UPDATE peers SET name = ? WHERE peer_type = 'gateway'").run(b.gatewayName);
  if (b.issued) db().prepare("INSERT INTO tls_status (host, state) VALUES (?, 'issued') ON CONFLICT(host) DO UPDATE SET state = 'issued', last_error_code = NULL").run(b.issued);
  if (b.stopped !== undefined) require('../../src/services/assistant/plans/settings').setStopped(b.stopped ? { by: 'Alex Muster', at: Date.now() } : null);
  return { device, claude, ids, access: db().prepare("SELECT COUNT(*) AS n FROM peers WHERE peer_type <> 'gateway' AND enabled = 1").get().n, wire: s.wire(), calls: s.calls.length, routes: db().prepare('SELECT domain, external_enabled, target_lan_host, target_lan_port FROM routes ORDER BY id').all(), plans: db().prepare('SELECT id, state FROM assistant_plans ORDER BY created_at, rowid').all() };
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
