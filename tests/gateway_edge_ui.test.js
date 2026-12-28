'use strict';

// Gateway detail › tabs "Edge-Plugins" and "MQTT" (public/js/gateway-edge.js +
// the pure helpers in public/js/gateway-edge-kit.js). The helpers mirror rules
// of the server — checked here against the server code itself — and the page
// delivers every text the tabs need. The browser behaviour (tabs in the address,
// all states, capabilities dialog with 409, password exactly once) is
// tests/e2e/scenarios/18-gateway-edge.js.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const K = require('../public/js/gateway-edge-kit.js');
const edgeManifest = require('../src/services/edge/manifest');
const de = require('../src/i18n/de.json');
const en = require('../src/i18n/en.json');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const EDGE_JS = read('public/js/gateway-edge.js');
const KIT_JS = read('public/js/gateway-edge-kit.js');
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/[^\n]*/g, '$1');

describe('gateway-edge-kit: address and states', () => {
  it('#gw/<id>[/edge|/mqtt] ↔ { id, tab }; anything else is not a detail address', () => {
    assert.deepEqual(K.parseHash('#gw/12'), { id: '12', tab: 'overview' });
    assert.deepEqual(K.parseHash('#gw/12/edge'), { id: '12', tab: 'edge' });
    assert.deepEqual(K.parseHash('#gw/12/mqtt'), { id: '12', tab: 'mqtt' });
    assert.deepEqual(K.parseHash('#gw/12/features'), { id: '12', tab: 'features' });
    assert.deepEqual(K.parseHash('#gw/12/nope'), { id: '12', tab: 'overview' });
    assert.equal(K.parseHash('#add'), null);
    assert.equal(K.parseHash('#setup/3'), null);
    assert.equal(K.hashFor(12, 'overview'), '#gw/12');
    assert.equal(K.hashFor(12, 'edge'), '#gw/12/edge');
    assert.equal(K.hashFor('a/b', 'mqtt'), '#gw/a%2Fb/mqtt');
    assert.deepEqual(K.parseHash(K.hashFor('a/b', 'mqtt')), { id: 'a/b', tab: 'mqtt' });
  });

  it('gateways.js keeps #add / #setup/<id> and routes the tabs', () => {
    const src = read('public/js/gateways.js');
    assert.match(src, /h\.match\(\/\^#gw\\\/\(\[\^\/\]\+\)\(\?:\\\/\(\[a-z\]\+\)\)\?\$\/\)/);
    assert.match(src, /var TAB_NAMES = \['features', 'net', 'inet', 'lte', 'dns', 'cache', 'radio', 'wlan', 'edge', 'mqtt'\];/);
    assert.match(src, /TAB_NAMES\.indexOf\(m\[2\]\) >= 0/);
    // the pool page #pool/<id> (gateway-pool-kit.js parsePoolHash)
    assert.match(src, /PK\.parsePoolHash\(h\)/);
    assert.match(src, /if \(h === '#add'\)/);
    assert.match(src, /h\.match\(\/\^#setup\\\/\(\\d\+\)\$\/\)/);
  });

  const settings = { edgeEnabled: true, allowUnsignedEdge: false };
  const p = (state, extra) => ({ id: 'x', name: 'X', verified: true, edge: { capabilities: [] }, assignment: state ? { state, enabled: true, approved: { capabilities: [] }, newCapabilities: [] } : null, ...extra });

  it('every state the server reports has a tone and a text (de + en)', () => {
    // the states of services/edge/index.js stateOf / state.js evaluate / hub.js STATES
    const server = ['running', 'starting', 'crashed', 'stopped', 'denied', 'update_pending', 'pending', 'offline', 'disabled', 'unsigned',
      'plugin_off', 'gateway_too_old', 'edge_off', 'no_edge'];
    for (const s of server) {
      const v = K.pluginState(p(s), settings);
      assert.equal(v.state, s);
      assert.ok(['green', 'blue', 'red', 'amber', 'grey'].includes(v.tone), s);
      assert.ok(de[v.key] && en[v.key], v.key);
    }
    const hub = /const STATES = new Set\(\[([^\]]+)\]\)/.exec(read('src/services/edge/hub.js'))[1];
    for (const s of hub.match(/'([a-z_]+)'/g).map((x) => x.slice(1, -1))) assert.ok(K.STATES.includes(s), s);
    const reasons = read('src/services/edge/state.js').match(/reason = '([a-z_]+)'/g).map((x) => x.split("'")[1]);
    for (const s of reasons) assert.ok(K.STATES.includes(s), s);
  });

  it('offline with a reason (services/edge/reason.js) shows the reason: tone, label and explanation (de + en)', () => {
    assert.deepEqual(K.REASONS, require('../src/services/edge/reason').REASONS);
    for (const r of K.REASONS) {
      const v = K.pluginState(p('offline', { assignment: { state: 'offline', reason: r, enabled: true, approved: { capabilities: [] }, newCapabilities: [] } }), settings);
      assert.equal(v.state, r);
      assert.ok(['red', 'amber', 'grey'].includes(v.tone), r);
      assert.ok(de['gwe.state.' + r] && en['gwe.state.' + r], r);
      assert.ok(de['gwe.state_d.' + r] && en['gwe.state_d.' + r], r);
    }
    // unknown or no reason (older server, older gateway): the plain offline
    assert.equal(K.pluginState(p('offline'), settings).state, 'offline');
    const odd = p('offline');
    odd.assignment.reason = 'something_new';
    assert.equal(K.pluginState(odd, settings).state, 'offline');
  });

  it('isolation chip: isolated (gateway >= 1.23.0), fence, compose outdated, older gateways', () => {
    assert.deepEqual(K.boundaryState(null), { key: 'gwe.edge.fence_unknown', tone: '', backend: null, composeOutdated: false });
    assert.equal(K.boundaryState({ isolation: { mode: 'isolated', active: true }, fence: { active: true, backend: 'isolated' } }).key, 'gwe.edge.isolated');
    assert.equal(K.boundaryState({ isolation: { mode: 'isolated', active: false }, fence: { active: false } }).key, 'gwe.edge.isolation_off');
    assert.deepEqual(K.boundaryState({ isolation: { mode: 'fence', active: true }, fence: { active: true, backend: 'nft' } }),
      { key: 'gwe.edge.fence_on', tone: 'ok', backend: 'nft', composeOutdated: false });
    assert.deepEqual(K.boundaryState({ isolation: { mode: 'fence', active: false }, fence: { active: false, backend: null } }),
      { key: 'gwe.edge.compose_outdated', tone: 'bad', backend: null, composeOutdated: true });
    // older gateway: only the fence
    assert.equal(K.boundaryState({ fence: { active: false } }).key, 'gwe.edge.fence_off');
    // an edge part with MQTT capability, switched on, broker off → hint with the button
    const mq = { edge: { capabilities: [{ key: 'mqtt:shellies/#', text: 'x' }] }, assignment: { enabled: true } };
    assert.equal(K.needsMqtt(mq, { mqttEnabled: false }), true);
    assert.equal(K.needsMqtt(mq, { mqttEnabled: true }), false);
    assert.equal(K.needsMqtt({ ...mq, assignment: { enabled: false } }, { mqttEnabled: false }), false);
    assert.equal(K.needsMqtt({ edge: { capabilities: [{ key: 'http:lan', text: 'x' }] }, assignment: { enabled: true } }, {}), false);
    // without an isolation report the edge container is older than gateway 1.23.0: update first, then compose
    assert.equal(K.boundaryState({ fence: { active: false } }).updateFirst, true);
    assert.equal(K.boundaryState({ isolation: { mode: 'isolated', active: true }, fence: { active: true } }).updateFirst, undefined);
    assert.equal(K.boundaryState({ fence: { active: true, backend: 'iptables' } }).backend, 'iptables');
    for (const k of ['gwe.edge.isolated', 'gwe.edge.isolation_off', 'gwe.edge.compose_outdated', 'gwe.edge.compose_outdated_text']) assert.ok(de[k] && en[k], k);
  });

  it('the guide for a reason: the user guide in the language of the page, edge_missing per platform', () => {
    const de = 'https://github.com/CallMeTechie/gatecontrol/blob/master/docs/handbuch/';
    const en = 'https://github.com/CallMeTechie/gatecontrol/blob/master/docs/guide/';
    assert.equal(K.reasonDoc('edge_missing', 'synology', 'de'), de + '06-gateway-aktualisieren.md#63-synology-compose-datei-erneuern');
    assert.equal(K.reasonDoc('edge_missing', 'synology', 'en'), en + '06-updating-a-gateway.md#63-synology-renewing-the-compose-file');
    assert.equal(K.reasonDoc('edge_missing', 'linux', 'de'), de + '06-gateway-aktualisieren.md#64-linuxdocker-compose-datei-erneuern');
    assert.equal(K.reasonDoc('edge_missing', 'proxmox', 'de'), de + '03-gateway-einrichten.md#35-proxmox');
    assert.equal(K.reasonDoc('edge_missing', 'rpi', 'en'), en + '04-edge-and-smart-home.md#edge-service-missing');
    assert.equal(K.reasonDoc('edge_missing', null, 'de'), de + '06-gateway-aktualisieren.md#62-warum-die-compose-datei-extra-dran-ist');
    assert.equal(K.reasonDoc('edge_fence', 'synology', 'de'), de + '04-edge-und-smart-home.md#netzgrenze-fehlt');
    assert.equal(K.reasonDoc('compose_outdated', 'synology', 'de'), de + '06-gateway-aktualisieren.md#63-synology-compose-datei-erneuern');
    assert.equal(K.reasonDoc('compose_outdated', 'rpi', 'en'), en + '04-edge-and-smart-home.md#compose-file-outdated');
    assert.equal(K.reasonDoc('compose_outdated', null, 'de'), de + '04-edge-und-smart-home.md#compose-datei-veraltet');
    assert.equal(K.reasonDoc('edge_not_running', 'rpi', 'en'), en + '04-edge-and-smart-home.md#edge-container-not-running');
    assert.equal(K.reasonDoc('edge_not_connected'), de + '04-edge-und-smart-home.md#edge-erreicht-gatecontrol-nicht');
    assert.equal(K.reasonDoc('gateway_offline', 'synology', 'en'), en + '04-edge-and-smart-home.md#gateway-offline');
    assert.equal(K.reasonDoc('offline'), null);
    // the topic itself (public/js/handbook.js) — gateway-edge.js opens it in the handbook inside the app
    assert.equal(K.reasonTopic('edge_missing', 'synology'), 'update.synology');
    assert.equal(K.reasonTopic('edge_missing', 'rpi'), 'edge.edge_missing');
    assert.equal(K.reasonTopic('edge_missing', null), 'update');
    assert.equal(K.reasonTopic('compose_outdated', 'linux'), 'update.linux');
    assert.equal(K.reasonTopic('edge_fence', 'synology'), 'edge.edge_fence');
    assert.equal(K.reasonTopic('offline'), null);
    assert.equal(K.reasonTopic('toString'), null);
    assert.equal(K.reasonDoc('toString'), null);
    for (const r of K.REASONS) assert.ok(K.reasonDoc(r, null, 'de') && K.reasonDoc(r, null, 'en'), r);
  });

  it('a gateway without Docker (Proxmox LXC): no edge container — a hint, the switches stay (de + en)', () => {
    const tel = (t) => ({ health: { telemetry: t } });
    // the gateway says so itself (telemetry.runtime, gateways that report it)
    assert.equal(K.nativeGateway({ platform: null, ...tel({ runtime: 'native', edge: null }) }), true);
    assert.equal(K.nativeGateway({ platform: 'linux', ...tel({ runtime: 'native' }) }), true);
    // an older gateway: the platform the assistant stored
    assert.equal(K.nativeGateway({ platform: 'proxmox', ...tel({ edge: null }) }), true);
    assert.equal(K.nativeGateway({ platform: 'proxmox' }), true);
    // Docker in a Proxmox VM, or anything that reports an edge service: not native
    assert.equal(K.nativeGateway({ platform: 'proxmox', ...tel({ runtime: 'container', edge: null }) }), false);
    assert.equal(K.nativeGateway({ platform: 'proxmox', ...tel({ edge: { deployed: true } }) }), false);
    assert.equal(K.nativeGateway({ platform: null, ...tel({ runtime: 'native', edge: { deployed: true } }) }), false);
    for (const p of ['rpi', 'synology', 'linux', null, undefined]) assert.equal(K.nativeGateway({ platform: p, ...tel({ edge: null }) }), false, String(p));
    assert.equal(K.nativeGateway(null), false);
    // the server side of the row "Edge-Plugins & MQTT" reads the same rule ({ platform, telemetry })
    assert.equal(K.nativeGateway({ platform: 'proxmox', telemetry: {} }), true);
    assert.equal(K.nativeGateway({ platform: null, telemetry: { runtime: 'native' } }), true);
    for (const k of ['gwe.native.title', 'gwe.native.text', 'gwe.state_d.edge_missing_native', 'gwn.feat.edge_native']) {
      assert.ok(de[k] && en[k], k);
      // the texts name what is missing and never ask for a compose file
      assert.doesNotMatch(de[k] + en[k], /Compose-Datei|compose file/i, k);
    }
    const src = stripComments(EDGE_JS);
    // the note in both tabs; the generic "compose file" text and the compose download are not offered there
    assert.match(src, /function nativeNote\(\)[\s\S]{0,260}'gwe\.native\.title'[\s\S]{0,120}guide\('gw\.proxmox'\)/);
    assert.match(src, /reason === 'edge_missing' && K\.nativeGateway\(g\)/);
    assert.match(src, /g\.platform !== 'rpi' && !native\) c\.body\.appendChild\(composeHelp\(g\)\)/);
    assert.match(src, /bigNote\('grey', 'power', t\('gwe\.off\.title'\), text, \[on\]\)\]\.concat\(K\.nativeGateway\(g\) \? \[nativeNote\(\)\] : \[\]\)/);
    // a hint, never a ban: the note disables nothing
    const i = src.indexOf('function nativeNote');
    assert.doesNotMatch(src.slice(i, i + 400), /disabled/);
    const NET_JS = read('public/js/gateway-net.js');
    assert.match(NET_JS, /if \(d\.edge\.native\) edgeExtra\.push\(h\('span', \{ class: 'gwn-hint', 'data-edge-native': '' \}/);
  });

  it('a plugin not set up here: edge off → edge_off, unsigned and not allowed → unsigned (blocked switch), else not_set_up', () => {
    assert.equal(K.pluginState(p(null), { edgeEnabled: false }).state, 'edge_off');
    assert.equal(K.pluginState(p(null, { verified: false }), settings).state, 'unsigned');
    assert.equal(K.pluginControl(p(null, { verified: false }), settings), 'blocked');
    assert.equal(K.pluginState(p(null, { verified: false }), { edgeEnabled: true, allowUnsignedEdge: true }).state, 'not_set_up');
    assert.equal(K.pluginState(p(null), settings).state, 'not_set_up');
    assert.equal(K.pluginControl(p(null), settings), 'switch');
    assert.equal(K.pluginControl(p('update_pending'), settings), 'review');
    // switched on before the gateway stopped allowing unsigned parts: it can still be switched off
    assert.equal(K.pluginControl(p('unsigned', { verified: false }), settings), 'switch');
  });

  it('summary: installed, running, needing attention, switched on', () => {
    const s = K.summary([p('running'), p('update_pending'), p('crashed'), p(null), p('disabled', { assignment: { state: 'disabled', enabled: false } })], settings);
    assert.deepEqual(s, { installed: 5, running: 1, attention: 2, enabled: 3 });
  });
});

describe('gateway-edge-kit: capabilities', () => {
  const caps = { mdns: { services: ['_shelly._tcp'] }, http: { lan: true }, tcp: { lan: true } };
  const described = edgeManifest.describe(caps, 'de');

  it('the dialog confirms exactly the server\'s current list (capabilityList)', () => {
    const plugin = { edge: { capabilities: described }, assignment: null };
    assert.deepEqual(K.capabilityKeys(plugin), edgeManifest.capabilityList(caps));
    assert.ok(K.capabilityRows(plugin).every((r) => r.mark === null), 'first approval: no marks');
    assert.ok(K.capabilityRows(plugin).every((r) => r.warning === false), 'no capability carries a warning at the moment');
    // a capability the server marks with `warning` is shown as such (generic, no special case)
    const warned = K.capabilityRows({ edge: { capabilities: [{ key: 'x.y', text: 'X', warning: true }] } });
    assert.equal(warned[0].warning, true);
  });

  it('after an update: new ones marked "neu", approved ones "bisher"', () => {
    const approved = ['mdns:_shelly._tcp'];
    const plugin = { edge: { capabilities: described },
      assignment: { approved: { capabilities: approved }, newCapabilities: described.filter((c) => !approved.includes(c.key)) } };
    const rows = K.capabilityRows(plugin);
    assert.deepEqual(rows.map((r) => [r.key, r.mark]), [['http.lan', 'new'], ['mdns:_shelly._tcp', 'prior'], ['tcp.lan', 'new']]);
  });
});

describe('gateway-edge-kit: RAM hint (a hint, never a ban)', () => {
  it('1 GB: about 4 plugins fit; more is "tight"; unknown RAM → no hint', () => {
    assert.deepEqual(K.memoryHint(1024 ** 3, 2), { memMb: 1024, plugins: 2, max: 4, tight: false });
    assert.equal(K.memoryHint(1024 ** 3, 5).tight, true);
    assert.equal(K.memoryHint(512 * 1024 ** 2, 0).max, 1);
    assert.equal(K.memoryHint(8 * 1024 ** 3, 10).tight, false);
    assert.equal(K.memoryHint(null, 1), null);
    assert.equal(K.ramLabel(1024), '1 GB');
    assert.equal(K.ramLabel(512), '512 MB');
  });
});

describe('gateway-edge-kit: MQTT accounts as the server takes them', () => {
  const mqtt = require('../src/services/edge/mqtt');

  it('user names: the same rule as services/edge/mqtt.js (incl. reserved names)', () => {
    for (const u of ['shelly-flur', 'a1', 'esp.test_2', 'x'.repeat(48), 'A', 'a', '-a', 'a b', 'x'.repeat(49), 'gc-edge', 'admin', 'root', '', 'Shelly']) {
      let server = true;
      try { mqtt.checkUser(u); } catch { server = false; }
      assert.equal(K.usernameProblem(u) === null, server, u);
    }
  });

  it('topic filters: the same rule as services/edge/manifest.js topicFilterOk', () => {
    for (const t of ['shellies/announce', 'a/+/b', 'a/#', '#', '+/a', '$SYS/x', 'a//b', 'a/#/b', 'a/b+', 'x'.repeat(129), 'tasmota/x/#', 'a\nb', 'a']) {
      assert.equal(K.topicOk(t), edgeManifest.topicFilterOk(t), JSON.stringify(t));
    }
  });

  it('device templates: vendor prefixes the server accepts; the body adds devices/<user>/# and extra topics', () => {
    for (const tp of K.TEMPLATES) {
      if (tp.vendorPrefix) assert.match(tp.vendorPrefix, /^[A-Za-z0-9_-]{1,32}$/);
      assert.ok(de['gwe.mqtt.tpl.' + tp.id] && en['gwe.mqtt.tpl_d.' + tp.id], tp.id);
    }
    assert.deepEqual(K.TEMPLATES.map((x) => x.id), ['shelly', 'tasmota', 'esphome', 'homeassistant', 'custom']);
    const body = K.accountBody('shelly', 'shelly-flur', 'Flur', [{ topic: 'shellies/announce', access: 'read' }]);
    assert.deepEqual(body, { username: 'shelly-flur', label: 'Flur', topics: [{ topic: 'devices/shelly-flur/#', access: 'readwrite' }, { topic: 'shellies/announce', access: 'read' }], vendorPrefix: 'shellies' });
    assert.equal(K.accountBody('custom', 'dev1', '', []).vendorPrefix, undefined);
    // what the dialog shows before creating = what the server will store (normaliseAcl + vendor topic)
    const acl = mqtt.normaliseAcl(body.topics);
    acl.push({ access: 'readwrite', topic: `${body.vendorPrefix}/${body.username}/#` });
    const planned = K.plannedTopics('shelly', 'shelly-flur', [{ topic: 'shellies/announce', access: 'read' }]);
    assert.deepEqual(planned.map((x) => x.topic).sort(), acl.map((x) => x.topic).sort());
    assert.equal(K.ACCOUNTS_MAX, mqtt.ACCOUNTS_PER_GATEWAY);
  });

  it('topic prefix for the device, broker address and status', () => {
    assert.equal(K.topicPrefix({ username: 'shelly-flur', acl: [{ topic: 'devices/shelly-flur/#' }, { topic: 'shellies/shelly-flur/#' }] }), 'shellies/shelly-flur');
    assert.equal(K.topicPrefix({ username: 'dev1', acl: [{ topic: 'devices/dev1/#' }] }), 'devices/dev1');
    assert.equal(K.brokerAddress('192.168.1.23', false), '192.168.1.23:1883');
    assert.equal(K.brokerAddress('192.168.1.23', true), '192.168.1.23:8883');
    assert.equal(K.brokerAddress(null), null);
    // the mDNS name: from the heartbeat (telemetry.mdns_name), else from a hardware profile — one label + .local only
    assert.equal(K.mdnsName(null, { mdns_name: 'Pi-Keller.local' }), 'pi-keller.local');
    assert.equal(K.mdnsName({ hardware: { mdns_name: 'pi-keller.local' } }, {}), 'pi-keller.local');
    assert.equal(K.mdnsName(null, { hardware: { mdns_name: 'nas.local' } }), 'nas.local');
    assert.equal(K.mdnsName({ hardware: { mdns_name: 'edge.local' } }, { mdns_name: 'host.local' }), 'host.local', 'the heartbeat is the freshest');
    assert.equal(K.mdnsName({ hardware: { mdns_name: 'ok.local' } }, { mdns_name: 'bad name.local' }), 'ok.local');
    for (const v of [null, '', 'pi-keller', 'pi.keller.local', '-x.local', 'x-.local', '<b>.local', 'a'.repeat(64) + '.local', 'pi-keller.local.', 'pi_keller.local', 42, {}]) {
      assert.equal(K.mdnsName(null, { mdns_name: v }), null, String(v));
    }
    assert.equal(K.mdnsName(null, null), null);
    assert.equal(K.mdnsName(undefined, undefined), null);
    // TLS on port 8883: the fingerprint as devices show it; an older gateway locks the switch (only while it is off)
    const fp = 'efcc6bcba293fa77e8c2a59f5e8c5dfb3d4673e5174905628a2e201e98e84853';
    assert.equal(K.fingerprintText(fp), 'EF:CC:6B:CB:A2:93:FA:77:E8:C2:A5:9F:5E:8C:5D:FB:3D:46:73:E5:17:49:05:62:8A:2E:20:1E:98:E8:48:53');
    for (const bad of [null, '', 'abc', fp + '00', 'zz'.repeat(32)]) assert.equal(K.fingerprintText(bad), null);
    const can = { mqttTlsSupported: true };
    const old = { mqttTlsSupported: false };
    assert.deepEqual(K.tlsView({ mqttTls: false }, null, can), { key: 'off', locked: false, fingerprint: null, cert: null, validTo: null, source: null, host: null });
    assert.deepEqual(K.tlsView({ mqttTls: false }, null, null), { key: 'off', locked: false, fingerprint: null, cert: null, validTo: null, source: null, host: null }, 'a gateway that never connected: nothing locked');
    assert.deepEqual(K.tlsView({ mqttTls: false }, { tls: 'off' }, old), { key: 'update_needed', locked: true, fingerprint: null, cert: null, validTo: null, source: null, host: null });
    assert.equal(K.tlsView({ mqttTls: true }, { tls: 'missing_cert' }, old).key, 'update_needed');
    assert.equal(K.tlsView({ mqttTls: true }, { tls: 'missing_cert' }, old).locked, false, 'switching it off again always works');
    assert.equal(K.tlsView({ mqttTls: true }, { tls: 'missing_cert' }, can).key, 'missing_cert');
    assert.equal(K.tlsView({ mqttTls: true }, null, can).key, 'pending');
    assert.equal(K.tlsView({ mqttTls: true }, { tls: 'off' }, can).key, 'pending');
    assert.deepEqual(K.tlsView({ mqttTls: true }, { tls: 'on', tlsSha256: fp, tlsCert: 'PEM', tlsValidTo: '2036-11-08T11:16:10.000Z' }, can),
      { key: 'on', locked: false, fingerprint: K.fingerprintText(fp), cert: 'PEM', validTo: '2036-11-08T11:16:10.000Z', source: 'self', host: null });
    assert.deepEqual(K.tlsView({ mqttTls: true }, { tls: 'on' }, can), { key: 'on', locked: false, fingerprint: null, cert: null, validTo: null, source: 'self', host: null }, 'an older status without the fingerprint');
    // the device certificate: no fingerprint to pin, the name instead
    assert.deepEqual(K.tlsView({ mqttTls: true }, { tls: 'on', tlsSource: 'vpn-cert', tlsSha256: fp, tlsHost: 'mqtt-gw-keller.geraete.vpn.example.test' }, can),
      { key: 'on', locked: false, fingerprint: null, cert: null, validTo: null, source: 'vpn-cert', host: 'mqtt-gw-keller.geraete.vpn.example.test' });
    for (const k of ['pending', 'update_needed', 'update_needed_d', 'k_fp', 'copy_fp', 'k_cert', 'cert_self', 'cert_self_until', 'copy_cert', 'fp_hint', 'text', 'cert_note', 'missing_cert_d']) {
      assert.ok(de['gwe.tls.' + k] && en['gwe.tls.' + k], 'gwe.tls.' + k);
    }
    assert.match(de['gwe.tls.text'], /Shelly.*Tasmota/);
    assert.match(de['gwe.tls.text'], /1883 bleibt/);
    assert.match(de['gwe.tls.update_needed'], /Gateway-Update nötig/);
    // "Gerätezertifikat verwenden": only with the capability mqtt-vpn-cert (or while on)
    const H = 'mqtt-gw-keller.geraete.vpn.example.test';
    const part = (o) => ({ enabled: false, supported: true, shared: true, host: H, problem: null, state: null, tunnel: null, minGateway: '1.44.0', ...o });
    assert.equal(K.vpnCertView(null, { mqttTls: true }), null);
    assert.equal(K.vpnCertView(part({ supported: false }), { mqttTls: true }), null, 'an older gateway: no new row');
    assert.deepEqual(K.vpnCertView(part({ supported: false, enabled: true }), { mqttTls: true }), { enabled: true, locked: false, hint: 'old', address: H + ':8883' }, 'switching it off again always works');
    assert.deepEqual(K.vpnCertView(part(), { mqttTls: true }), { enabled: false, locked: false, hint: null, address: null });
    assert.equal(K.vpnCertView(part({ shared: false }), { mqttTls: true }).hint, 'noshare');
    assert.equal(K.vpnCertView(part({ host: null, problem: 'name_taken' }), { mqttTls: true }).hint, 'name_taken');
    assert.equal(K.vpnCertView(part({ host: null, problem: 'weird' }), { mqttTls: true }).hint, 'no_name');
    assert.equal(K.vpnCertView(part({ enabled: true }), { mqttTls: false }).hint, 'needs_tls');
    assert.equal(K.vpnCertView(part({ enabled: true }), { mqttTls: true }).hint, 'pending');
    assert.equal(K.vpnCertView(part({ enabled: true, state: 'no_cert' }), { mqttTls: true }).hint, 'state_no_cert');
    assert.deepEqual(K.vpnCertView(part({ enabled: true, state: 'active', tunnel: 'listening' }), { mqttTls: true }), { enabled: true, locked: false, hint: null, address: H + ':8883' });
    assert.equal(K.vpnCertView(part({ enabled: true, state: 'active', tunnel: 'port_in_use' }), { mqttTls: true }).hint, 'tunnel_port_in_use');
    for (const k of ['switch', 'text', 'k_address', 'copy', 'dns', 'on_done', 'off_done', 'cert', 'cert_until', 'hint_old', 'hint_no_zone', 'hint_no_name', 'hint_too_long',
      'hint_name_taken', 'hint_noshare', 'hint_needs_tls', 'hint_state_no_name', 'hint_state_no_cert', 'hint_tunnel_no_address', 'hint_tunnel_port_in_use', 'hint_pending']) {
      assert.ok(de['gwe.tls.vpn.' + k] && en['gwe.tls.vpn.' + k], 'gwe.tls.vpn.' + k);
    }
    assert.match(de['gwe.tls.vpn.dns'], /DNS von GateControl/);
    assert.match(de['gwe.tls.vpn.dns'], /Router/);
    // "Zweiter Port für Geräte mit Fingerabdruck (8884)": only under the switched-on device certificate, only with
    // the capability mqtt-fingerprint-port (or while on); the fingerprint and PEM of the self-made certificate
    const fpPart = (o, vo) => part({ enabled: true, state: 'active', tunnel: 'listening', ...vo,
      fingerprintPort: { enabled: false, supported: true, port: 8884, state: null, tunnel: null, minGateway: '1.45.0', ...o } });
    const fpStatus = { tls: 'on', tlsSource: 'vpn-cert', tlsSha256: 'ab'.repeat(32), tlsHost: H,
      tlsFp: { port: 8884, sha256: fp, cert: 'PEM', validTo: '2036-11-08T11:16:10.000Z' } };
    assert.equal(K.fpPortView(part({ enabled: true }), fpStatus), null, 'an overview without the part (older server data)');
    assert.equal(K.fpPortView(fpPart({}, { enabled: false }), fpStatus), null, 'the device certificate off: no sub-switch');
    assert.equal(K.fpPortView(fpPart({ supported: false }), fpStatus), null, 'an older gateway (1.44.0): no sub-switch');
    assert.deepEqual(K.fpPortView(fpPart({ supported: false, enabled: true }), fpStatus).hint, 'old', 'switching it off again always works');
    assert.deepEqual(K.fpPortView(fpPart(), fpStatus), { enabled: false, port: 8884, hint: null, fingerprint: null, cert: null, validTo: null });
    assert.deepEqual(K.fpPortView(fpPart({ enabled: true, state: 'active', tunnel: 'listening' }), fpStatus),
      { enabled: true, port: 8884, hint: null, fingerprint: K.fingerprintText(fp), cert: 'PEM', validTo: '2036-11-08T11:16:10.000Z' });
    assert.equal(K.fpPortView(fpPart({ enabled: true, state: 'active', tunnel: 'port_in_use' }), fpStatus).hint, 'tunnel_port_in_use');
    assert.equal(K.fpPortView(fpPart({ enabled: true, state: 'active' }), { ...fpStatus, tlsFp: undefined }).hint, 'pending', 'reported active, the fingerprint not there yet');
    assert.equal(K.fpPortView(fpPart({ enabled: true, state: 'fallback' }), { tls: 'on', tlsSource: 'self', tlsSha256: fp }).hint, 'fallback');
    assert.equal(K.fpPortView(fpPart({ enabled: true, state: 'fallback' }), { tls: 'on', tlsSource: 'self', tlsSha256: fp }).fingerprint, null, 'no 8884 fingerprint while 8883 has the self-made one');
    assert.equal(K.fpPortView(fpPart({ enabled: true, state: 'no_cert' }), fpStatus).hint, 'no_cert');
    assert.equal(K.fpPortView(fpPart({ enabled: true, state: null }), fpStatus).hint, 'pending');
    assert.equal(K.fpPortView(fpPart({ enabled: true, state: 'broker_off' }), fpStatus).hint, null);
    for (const k of ['switch', 'text', 'k_port', 'self', 'hint', 'on_done', 'off_done', 'hint_old', 'hint_fallback', 'hint_no_cert', 'hint_tunnel_no_address',
      'hint_tunnel_port_in_use', 'hint_pending']) {
      assert.ok(de['gwe.tls.fpport.' + k] && en['gwe.tls.fpport.' + k], 'gwe.tls.fpport.' + k);
    }
    assert.equal(de['gwe.tls.fpport.switch'].replace('{{port}}', '8884'), 'Zweiter Port für Geräte mit Fingerabdruck (8884)');
    assert.equal(de['gwe.tls.fpport.hint'].replace('{{port}}', '8884'), 'Für Geräte, die nur einen festen Fingerabdruck prüfen können: dort nur den Port auf 8884 ändern.');
    assert.equal(K.brokerStatus({ mqttEnabled: false }).key, 'off');
    assert.equal(K.brokerStatus({ mqttEnabled: true, edgeEnabled: false }).key, 'waits_edge');
    assert.equal(K.brokerStatus({ mqttEnabled: true, edgeEnabled: true }, null, false).key, 'offline');
    assert.deepEqual(K.brokerStatus({ mqttEnabled: true, edgeEnabled: true }, null, false, 'edge_missing'), { key: 'offline', tone: 'amber', reason: 'edge_missing' });
    assert.equal(K.brokerStatus({ mqttEnabled: true, edgeEnabled: true }, null, false, 'whatever').reason, undefined);
    assert.equal(K.brokerStatus({ mqttEnabled: true, edgeEnabled: true }, null, true, 'edge_missing').key, 'pending');
    assert.equal(K.brokerStatus({ mqttEnabled: true, edgeEnabled: true }, null, true).key, 'pending');
    assert.equal(K.brokerStatus({ mqttEnabled: true, edgeEnabled: true }, { running: true }, true).key, 'running');
    assert.equal(K.brokerStatus({ mqttEnabled: true, edgeEnabled: true }, { running: false }, true).key, 'stopped');
    const st = { accounts: [{ user: 'a', connected: true }] };
    assert.equal(K.accountStatus({ username: 'a', locked: true }, st).key, 'locked');
    assert.equal(K.accountStatus({ username: 'a', locked: false }, st).key, 'connected');
    assert.equal(K.accountStatus({ username: 'b', locked: false }, st).key, 'idle');
    // clients connected before the gateway watched the broker: a not-connected account is "unknown", not "idle"
    assert.equal(K.accountStatus({ username: 'b', locked: false }, { running: true, untracked: 1, accounts: [] }).key, 'unknown');
    assert.equal(K.accountStatus({ username: 'a', locked: false }, { running: true, untracked: 1, accounts: [{ user: 'a', connected: true }] }).key, 'connected');
    assert.equal(K.accountStatus({ username: 'b', locked: false }, { running: false, untracked: 1, accounts: [] }).key, 'idle');
  });

  it('MQTT clients: the list under the broker status, older gateways, untracked clients', () => {
    const c = { id: 'tasmota_ABC123', user: 'konto1', ip: '192.168.1.50', since: '2026-11-05T10:00:00.000Z', protocol: '3.1.1', tls: false };
    assert.equal(K.clientsView(null), null);
    assert.equal(K.clientsView({ running: false, clients: 1, clientList: [c] }), null);
    assert.equal(K.clientsView({ running: true, clients: 0, clientList: [] }), null, 'nothing connected: no block');
    assert.equal(K.clientsView({ running: true, clients: 0 }), null, 'older gateway, nothing connected: no hint either');
    assert.deepEqual(K.clientsView({ running: true, clients: 2 }), { list: [], more: 0, untracked: 0, needsUpdate: true });
    assert.deepEqual(K.clientsView({ running: true, clients: 1, clientList: [c] }), { list: [c], more: 0, untracked: 0, needsUpdate: false });
    assert.deepEqual(K.clientsView({ running: true, clients: 3, untracked: 1, clientList: [c] }), { list: [c], more: 1, untracked: 1, needsUpdate: false });
    assert.deepEqual(K.clientsView({ running: true, clients: 2, untracked: 2, clientList: [] }), { list: [], more: 0, untracked: 2, needsUpdate: false });
    assert.equal(K.clientConnection(c, 'TLS', 'ohne TLS'), 'MQTT 3.1.1 · ohne TLS');
    assert.equal(K.clientConnection({ protocol: '5.0', tls: true }, 'TLS', 'ohne TLS'), 'MQTT 5.0 · TLS');
    assert.equal(K.clientConnection({ protocol: null, tls: null }, 'TLS', 'ohne TLS'), '');
    for (const k of ['acc.unknown', 'clients_list', 'cl.user', 'cl.since', 'cl.tls', 'cl.plain', 'clients_more', 'clients_untracked', 'clients_untracked_one', 'clients_update',
      'setup.tasmota', 'setup.copy_tasmota']) {
      assert.ok(de['gwe.mqtt.' + k] && en['gwe.mqtt.' + k], 'gwe.mqtt.' + k);
    }
    // the page never shows more than the gateway reported (no passwords anywhere in the block)
    const block = /function clientsBlock[\s\S]*?\n  }\n/.exec(EDGE_JS)[0];
    assert.doesNotMatch(block, /password/i);
  });

  it('Tasmota: the account row says what to enter (topic = account, full topic tasmota/%topic%/%prefix%/)', () => {
    const acc = { username: 'steckdose-flur', acl: [{ access: 'readwrite', topic: 'tasmota/steckdose-flur/#' }] };
    assert.deepEqual(K.deviceSetup(acc), { kind: 'tasmota', topic: 'steckdose-flur', fullTopic: 'tasmota/%topic%/%prefix%/',
      command: 'Backlog Topic steckdose-flur; FullTopic tasmota/%topic%/%prefix%/' });
    assert.equal(K.deviceSetup({ username: 'x', acl: [{ access: 'readwrite', topic: 'devices/x/#' }] }), null);
    assert.equal(K.deviceSetup({ username: 'x', acl: [{ access: 'readwrite', topic: 'tasmota/other/#' }] }), null);
    assert.equal(K.deviceSetup({ username: 'x' }), null);
    // the full topic lands below what the account may: tasmota/<account>/<prefix>/…
    const full = K.TASMOTA_FULL_TOPIC.replace('%topic%', acc.username).replace('%prefix%', 'tele') + 'STATE';
    assert.equal(full, 'tasmota/steckdose-flur/tele/STATE');
    // the template's hint says the same
    assert.ok(de['gwe.mqtt.tpl_d.tasmota'].includes(K.TASMOTA_FULL_TOPIC) && en['gwe.mqtt.tpl_d.tasmota'].includes(K.TASMOTA_FULL_TOPIC));
    // the handbook too (DE + EN)
    for (const f of ['docs/handbuch/04-edge-und-smart-home.md', 'docs/guide/04-edge-and-smart-home.md']) {
      assert.ok(read(f).includes('`' + K.TASMOTA_FULL_TOPIC + '`'), f);
    }
  });
});

describe('gateway-edge: "sendet auf gesperrte Topics" and "Korrigieren"', () => {
  it('a connected account that sends nothing on its topics is amber with a fix; texts de + en', () => {
    const st = { running: true, accounts: [{ user: 'steckdose1', connected: true, topics: 'silent' }, { user: 'flur', connected: true, topics: 'ok' }, { user: 'alt', connected: true }] };
    assert.deepEqual(K.accountStatus({ username: 'steckdose1', locked: false }, st), { key: 'silent', tone: 'amber', fix: true });
    assert.deepEqual(K.accountStatus({ username: 'flur', locked: false }, st), { key: 'connected', tone: 'green' });
    assert.deepEqual(K.accountStatus({ username: 'alt', locked: false }, st), { key: 'connected', tone: 'green' }, 'older gateway: no topic check');
    assert.equal(K.accountStatus({ username: 'steckdose1', locked: true }, st).key, 'locked');
    for (const k of ['acc.silent', 'fix.hint', 'fix.open', 'fix.open_for', 'fix.title', 'fix.intro', 'fix.user', 'fix.pw', 'fix.pw_hint', 'fix.ok', 'fix.done']) {
      assert.ok(de['gwe.mqtt.' + k] && en['gwe.mqtt.' + k], 'gwe.mqtt.' + k);
    }
    assert.equal(de['gwe.mqtt.acc.silent'], 'sendet auf gesperrte Topics');
    for (const c of ['not_connected', 'device_auth_required', 'device_auth_failed', 'device_unsupported', 'device_unsupported_topic', 'device_unreachable', 'device_error', 'gateway_offline', 'gateway_too_old', 'mqtt_off']) {
      assert.equal(K.errorKey(c, 409), 'gwe.err.' + c);
    }
  });

  it('the dialog sends the device password once and forgets it; the handbook explains it (DE + EN)', () => {
    const dlg = /function fixDialog[\s\S]*?\n  }\n/.exec(EDGE_JS)[0];
    assert.match(dlg, /type: 'password'/);
    assert.match(dlg, /autocomplete: 'off'/);
    assert.match(dlg, /dlg\.promise\.then\(\(\) => \{ pw\.value = ''; \}\)/);
    assert.doesNotMatch(dlg, /localStorage|sessionStorage/);
    assert.match(dlg, /'\/fix'/);
    assert.ok(read('docs/handbuch/04-edge-und-smart-home.md').includes('sendet auf gesperrte Topics'));
    assert.ok(read('docs/guide/04-edge-and-smart-home.md').includes('sends on blocked topics'));
  });
});

describe('gateway-edge: texts and errors', () => {
  it('every error code of the admin API has an understandable text (de + en)', () => {
    const api = read('src/routes/api/edge.js');
    const codes = new Set(['session_required', 'internal']);
    for (const m of /const STATUS = \{([\s\S]*?)\};/.exec(api)[1].matchAll(/([a-z_]+):\s*\d{3}/g)) codes.add(m[1]);
    for (const c of codes) {
      const key = K.errorKey(c, 400);
      if (c !== 'internal') assert.notEqual(key, 'gwe.err.internal', c);
      assert.ok(de[key] && en[key], key);
    }
    assert.equal(K.errorKey('whatever', 500), 'gwe.err.internal');
    assert.equal(K.errorKey(null, 403), 'gwe.err.forbidden');
  });

  it('every gwe.* key the two scripts use exists in de.json and en.json with the same placeholders', () => {
    const used = new Set();
    for (const m of (EDGE_JS + KIT_JS).matchAll(/'(gwe\.[A-Za-z0-9_.]*[A-Za-z0-9])'/g)) used.add(m[1]);
    const families = [...K.TABS.map((x) => 'gwe.tabs.' + x), ...K.ACCESS.map((x) => 'gwe.mqtt.access.' + x), ...K.LOG_FILTERS.map((f) => 'gwe.log.f.' + f.id),
      ...['off', 'waits_edge', 'offline', 'pending', 'running', 'stopped'].map((x) => 'gwe.mqtt.status.' + x),
      ...['locked', 'connected', 'idle'].map((x) => 'gwe.mqtt.acc.' + x), 'gwe.mqtt.new.src_template', 'gwe.mqtt.new.src_always',
      ...['denied', 'unsigned', 'plugin_off', 'offline', 'pending', 'not_set_up', 'disabled', 'stopped'].map((x) => 'gwe.state_d.' + x),
      ...K.REASONS.map((x) => 'gwe.state.' + x), ...K.REASONS.map((x) => 'gwe.state_d.' + x)];
    families.forEach((k) => used.add(k));
    const ph = (s) => (String(s).match(/\{\{\s*\w+\s*\}\}/g) || []).sort().join();
    for (const k of used) {
      assert.ok(k in de && k in en, k);
      assert.equal(ph(de[k]), ph(en[k]), k);
    }
    // the typed confirmation word is one the server accepts
    const { CONFIRM_WORDS } = require('../src/services/edge');
    assert.ok(CONFIRM_WORDS.has(de['gwe.uns.word']) && CONFIRM_WORDS.has(en['gwe.uns.word']));
  });

  it('„Zusätzliche Rechte (optional)“: per key, Bestätigen with a confirmation, Entziehen; only the admin routes of the server', () => {
    const src = stripComments(EDGE_JS);
    assert.match(src, /const opt = \(a && a\.optional\) \|\| \[\];/);
    assert.match(src, /if \(opt\.length\) main\.appendChild\(optionalBlock\(g, d, p, opt\)\)/);
    assert.match(src, /'\/optional\/' \+ \(approve \? 'approve' : 'revoke'\)\), \{ key: c\.key \}/);
    const i = src.indexOf("'gwe.opt.approve_title'");
    assert.ok(i > 0);
    assert.match(src.slice(Math.max(0, i - 120), i), /if \(approve && !await D\.confirm\(/);
    // the routes exist on the server, the keys of the view come from services/edge/index.js
    const routes = read('src/routes/api/edge.js');
    assert.match(routes, /for \(const op of \['approve', 'revoke'\]\)/);
    assert.match(routes, /\/gateways\/:id\/plugins\/:pluginId\/optional\/\$\{op\}/);
    assert.match(read('src/services/edge/index.js'), /\.\.\.x, approved: approved\.has\(x\.key\),\s*requestedAt:/);
    // the section uses the existing look (tags, small buttons) and has its own CSS block
    assert.match(read('public/css/app.css'), /\.gwe-opt\{/);
    assert.equal(de['gwe.opt.title'], 'Zusätzliche Rechte (optional)');
    assert.equal(en['gwe.opt.title'], 'Additional rights (optional)');
  });

  it('„Zusätzliche Rechte“: one switch „Alle bestätigen“ (with the same confirmation) next to the per-key buttons', () => {
    const src = stripComments(EDGE_JS);
    // only with more than one optional right, below the list; the per-key buttons stay
    assert.match(src, /opt\.length > 1 \? optionalAllRow\(g, d, p, opt\) : null/);
    assert.match(src, /'\/optional\/' \+ \(approve \? 'approve' : 'revoke'\)\), \{ key: c\.key \}/);
    // a switch of the page (st-switch), on when every right is confirmed
    assert.match(src, /const all = opt\.every\(\(c\) => c\.approved\);/);
    assert.match(src, /const sw = switchBtn\(all, label, 'opt-all:' \+ p\.id,/);
    // switching on asks first like one key does (D.confirm, no browser dialog); off revokes all without asking
    const i = src.indexOf("'gwe.opt.all_title'");
    assert.ok(i > 0);
    assert.match(src.slice(Math.max(0, i - 120), i), /if \(approve && !await D\.confirm\(/);
    assert.match(src, /'\/optional\/' \+ \(approve \? 'approve-all' : 'revoke-all'\)\)\)/);
    // the routes exist on the server
    const routes = read('src/routes/api/edge.js');
    assert.match(routes, /for \(const op of \['approve-all', 'revoke-all'\]\)/);
    assert.match(routes, /edge\.approveAllOptional\(gatewayId\(req\), id, opts\) : edge\.revokeAllOptional\(gatewayId\(req\), id, opts\)/);
    // the „Gateway zu alt“ note is untouched by it
    assert.match(src, /tooOld,\s*h\('ul', \{ class: 'gwe-opt-list'/);
    for (const k of ['all', 'all_label', 'all_count', 'all_title', 'all_msg', 'all_ok', 'all_approved_done', 'all_revoked_done']) {
      assert.ok(de['gwe.opt.' + k] && en['gwe.opt.' + k], k);
    }
    assert.equal(de['gwe.opt.all_label'], 'Alle bestätigen');
    assert.equal(en['gwe.opt.all_label'], 'Confirm all');
    for (const L of [de, en]) assert.match(L['gwe.opt.all_msg'], /\{\{plugin\}\}.*\{\{gateway\}\}.*\{\{caps\}\}/);
  });

  it('„Zusätzliche Rechte“ on a gateway without edge-optional-caps: „Gateway zu alt – bitte aktualisieren“ instead of a silent refusal', () => {
    const src = stripComments(EDGE_JS);
    assert.match(src, /const needOld = sup\.optionalCaps === false \|\| old\.length > 0;/);
    assert.match(src, /\} else if \(needOld\) \{\s*tooOld = note\('warn', \[h\('strong', \{ text: t\('gwe\.opt\.too_old'\) \}\), ' ', t\('gwe\.opt\.too_old_d', \{ min: minOld \|\| sup\.optionalCapsMinGateway/);
    // per key (tcp.lan / udp.* need edge-optional-lan): the rows the gateway is too old for, the highest version they need
    assert.match(src, /const old = opt\.filter\(\(c\) => c\.gatewaySupported === false\);/);
    assert.match(read('src/services/edge/index.js'), /gatewaySupported: optionalKeySupported\(x\.key, settings, hb\), minGateway: optionalMinGateway\(x\.key\)/);
    // only false (an older gateway) shows it — null (nothing known yet) and true do not
    assert.doesNotMatch(src, /!sup\.optionalCaps/);
    assert.match(read('src/services/edge/index.js'), /optionalCaps: optionalCapsSupported\(s, hb\), optionalCapsMinGateway: EDGE_OPTIONAL_MIN_GATEWAY/);
    assert.equal(de['gwe.opt.too_old'], 'Gateway zu alt – bitte aktualisieren');
    assert.equal(en['gwe.opt.too_old'], 'Gateway too old – please update');
    for (const L of [de, en]) assert.match(L['gwe.opt.too_old_d'], /\{\{min\}\}.*\{\{version\}\}/);
  });

  it('edge container outdated (gateway newer than its edge container): „Edge-Container veraltet“ with both versions instead of „Gateway zu alt“', () => {
    // the rule: only when the gateway itself is new enough for what is asked
    const sup = { edgeOutdated: true, heartbeatVersion: '1.49.0', gatewayVersion: '1.44.0' };
    assert.equal(K.edgeStale(sup, '1.49.0'), true);
    assert.equal(K.edgeStale(sup, '1.46.0'), true);
    assert.equal(K.edgeStale(sup, null), true);
    assert.equal(K.edgeStale(sup, '1.50.0'), false, 'the gateway itself is too old: update it first');
    assert.equal(K.edgeStale({ ...sup, edgeOutdated: false }, '1.49.0'), false);
    assert.equal(K.edgeStale({ edgeOutdated: true }, '1.49.0'), false);
    assert.equal(K.edgeStale(null, null), false);
    assert.equal(K.verNewer('1.50.0', '1.49.0'), true);
    assert.equal(K.verNewer('1.49.0', '1.49.0'), false);
    assert.equal(K.verNewer('1.9.0', '1.10.0'), false);
    // "Gateway zu alt … dieses hat": the gateway's own version, not the edge container's
    assert.equal(K.gatewayVersionOf(sup), '1.49.0');
    assert.equal(K.gatewayVersionOf({ gatewayVersion: '1.44.0' }), '1.44.0');
    assert.equal(K.gatewayVersionOf(null), null);
    const src = stripComments(EDGE_JS);
    // plugin row: the state stays gateway_too_old (the edge container refuses it), only tag and text name the cause
    assert.match(src, /const stale = st\.state === 'gateway_too_old' && edgeStale\(d, p\.edge\.minGateway\);/);
    assert.match(src, /tag\(st\.tone, t\(stale \? 'gwe\.edge\.update_first' : st\.key\), true\)/);
    assert.match(src, /t\('gwe\.state_d\.edge_outdated', \{ min: p\.edge\.minGateway \|\| '—', gateway: sup\.heartbeatVersion \|\| '—', edge: sup\.gatewayVersion \|\| '—' \}\)/);
    assert.match(src, /t\('gwe\.state_d\.gateway_too_old', \{ min: p\.edge\.minGateway \|\| '—', version: gwVersionOf\(d\.support \|\| \{\}\) \}\)/);
    // edge card: the way out once, while the channel is up; „Zusätzliche Rechte“: the same cause
    assert.match(src, /if \(conn\.online && !bound\.updateFirst && edgeStale\(d\)\) c\.body\.appendChild\(edgeOutdatedNote\(d\)\);/);
    assert.match(src, /t\('gwe\.edge\.outdated_text', \{ gateway: sup\.heartbeatVersion \|\| '—', edge: sup\.gatewayVersion \|\| '—' \}\), ' ', guide\('edge\.edge_outdated'\)/);
    assert.match(src, /const stale = edgeStale\(d, needOld \? \(minOld \|\| sup\.optionalCapsMinGateway\) : null\);/);
    assert.match(src, /t\('gwe\.opt\.edge_outdated_d', \{ gateway: sup\.heartbeatVersion \|\| '—', edge: sup\.gatewayVersion \|\| '—' \}\)/);
    // the server sends both versions
    assert.match(read('src/services/edge/index.js'), /gatewayVersion: version, heartbeatVersion, edgeOutdated: !!outdated,/);
    // the texts: the existing title, both versions, Container Manager + SSH, and the new update.sh from „Mehr“
    assert.equal(de['gwe.edge.update_first'], 'Edge-Container veraltet');
    assert.equal(en['gwe.edge.update_first'], 'Edge container outdated');
    assert.match(de['gwe.edge.outdated_text'], /^Gateway \{\{gateway\}\}, Edge-Container \{\{edge\}\} – Edge-Container neu erstellen\./);
    assert.match(en['gwe.edge.outdated_text'], /^Gateway \{\{gateway\}\}, edge container \{\{edge\}\} – recreate the edge container\./);
    for (const L of [de, en]) {
      assert.match(L['gwe.edge.outdated_text'], /Container Manager/);
      assert.match(L['gwe.edge.outdated_text'], /docker compose up -d --no-deps edge/);
      assert.match(L['gwe.edge.outdated_text'], new RegExp(L['gwp.menu.update_sh'].replace(/\./g, '\\.')));
      assert.match(L['gwe.state_d.edge_outdated'], /\{\{min\}\}.*\{\{gateway\}\}.*\{\{edge\}\}/);
    }
    // „Anleitung“ leads to the handbook section (de + en)
    const HB = require('../public/js/handbook.js');
    const topic = HB.TOPICS['edge.edge_outdated'];
    assert.ok(topic);
    assert.match(read('docs/handbuch/' + topic.de.split('#')[0]), /^### Edge-Container veraltet$/m);
    assert.match(read('docs/guide/' + topic.en.split('#')[0]), /^### Edge container outdated$/m);
  });

  it('„Mehr“ → „update.sh herunterladen“: the server copy of the gateway release, saved as update.sh, with the chmod hint', () => {
    const src = read('public/js/gateways.js');
    assert.match(src, /var ush = link\('update-sh', T\('gwp\.menu\.update_sh', 'update\.sh herunterladen'\), '\/api\/v1\/gateways\/' \+ encodeURIComponent\(g\.peer_id\) \+ '\/update-sh'\);/);
    assert.match(src, /ush\.setAttribute\('download', 'update\.sh'\);/);
    assert.match(read('src/routes/api/gateways.js'), /router\.get\('\/:id\/update-sh'[\s\S]{0,300}filename="update\.sh"[\s\S]{0,200}gatewaySetup\.readUpdateSh\(\)/);
    // the copy recreates the edge container after a good update (and pins it back on a rollback)
    const sh = require('../src/services/gatewaySetup').readUpdateSh();
    assert.match(sh, /dc up -d --no-deps "\$EDGE"/);
    assert.match(sh, /has_service "\$\{GC_GW_EDGE_SERVICE:-edge\}" dc/);
    // and it says why an update failed (chapter 6.1 of the handbook promises it from this release on)
    assert.match(sh, /^write_report\(\) \{/m);
    for (const L of [de, en]) {
      assert.ok(L['gwp.menu.update_sh']);
      assert.match(L['gwp.menu.update_sh_hint'], /chmod \+x update\.sh/);
    }
    assert.match(read('docs/handbuch/06-gateway-aktualisieren.md'), /„Mehr“ → „update\.sh herunterladen“/);
    assert.match(read('docs/guide/06-updating-a-gateway.md'), /“More” → “Download update\.sh”/);
  });

  it('no innerHTML, no browser dialogs, destructive confirmations in red', () => {
    const src = stripComments(EDGE_JS);
    assert.doesNotMatch(src, /innerHTML|insertAdjacentHTML|outerHTML/);
    assert.doesNotMatch(src, /(?<![.\w$])(confirm|alert|prompt)\s*\(/);
    for (const key of ['gwe.edge.off_msg', 'gwe.mqtt.delete_msg', 'gwe.mqtt.pw_msg']) {
      const i = src.indexOf(key);
      assert.ok(i > 0, key);
      assert.match(src.slice(Math.max(0, i - 200), i + 250), /danger: true/, key);
    }
    // switches as the project builds them
    assert.match(src, /class: 'st-switch gwe-switch', role: 'switch', 'aria-checked'/);
  });

  it('the password lives only in the dialog that shows it', () => {
    const src = stripComments(EDGE_JS);
    const i = src.indexOf('function passwordDialog');
    const body = src.slice(i, src.indexOf('// ─── Public', i));
    assert.match(body, /dlg\.promise\.then\(\(\) => \{ pwNode\.textContent = ''; secret = null; \}\)/);
    assert.doesNotMatch(src, /localStorage|sessionStorage/);
    assert.doesNotMatch(src, /setAttribute\([^)]*(password|secret)/i);
  });
});

describe('gateway page', () => {
  let agent;
  before(async () => {
    const { setup } = require('./helpers/setup');
    ({ agent } = await setup());
  });
  after(() => require('./helpers/setup').teardown());

  it('loads the edge scripts after the kit and before gateways.js; the island brings gwe.*', async () => {
    const html = (await agent.get('/gateways').expect(200)).text;
    const at = (s) => html.indexOf(s);
    assert.ok(at('/js/gateway-edge-kit.js') > 0 && at('/js/gateway-edge-kit.js') < at('/js/gateway-edge.js') && at('/js/gateway-edge.js') < at('/js/gateways.js?'));
    const m = /<script type="application\/json" id="gwiz-i18n" data-prefixes="([^"]+)"[^>]*>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(m, 'island');
    assert.ok(m[1].split(' ').includes('gwe.'));
    const island = JSON.parse(m[2]);
    assert.ok(island['gwe.tabs.edge'] && island['gwe.caps.read'] && island['gwe.mqtt.new.title'] && island['gwe.uns.word']);
    assert.ok(island['gwiz.add'] && island['common.cancel'], 'the assistant keeps its strings');
  });
});

describe('gateways.js: "Neu prüfen" shows its result and the newer version', () => {
  const src = stripComments(read('public/js/gateways.js'));
  const probeFn = src.slice(src.indexOf('function probe(id)'), src.indexOf('function emptyFleet('));

  it('both buttons go through probe(); busy while it runs, also across a redraw', () => {
    assert.match(src, /var rc = e\.target\.closest\('\.recheck'\); if \(rc\) \{ e\.stopPropagation\(\); probe\(rc\.dataset\.id\); return; \}/);
    assert.match(src, /var rc = e\.target\.closest\('\[data-act="recheck"\]'\); if \(rc\) \{ probe\(rc\.dataset\.id\); return; \}/);
    // a redraw (poll, SSE) while the check runs keeps the buttons busy
    assert.match(src, /if \(probing\[g\.peer_id\]\) setBusy\(rcBtn, true\);/);
    assert.match(src, /if \(probing\[g\.peer_id\]\) setBusy\(rc, true\);/);
    assert.match(probeFn, /if \(probing\[id\]\) return;/);
    assert.match(probeFn, /recheckButtons\(id\)\.forEach\(function \(b\) \{ setBusy\(b, true\); \}\)/);
    assert.match(probeFn, /recheckButtons\(id\)\.forEach\(function \(b\) \{ setBusy\(b, false\); \}\)/);
    // the head's button is locked like the dashboard's "Erneut prüfen"; the card's arrows dim (CSS)
    assert.match(src, /btn\.classList\.toggle\('db-up-busy', !!on\)/);
    assert.match(read('public/css/app.css'), /\.icon-action\.recheck\[aria-busy="true"\]\{opacity:\.55;cursor:progress\}/);
  });

  it('a toast says reachable / not reachable / failed; the list is read again, later once more while GitHub answers', () => {
    assert.match(probeFn, /T\('gateways\.recheck_failed'/);
    assert.match(probeFn, /T\('gateways\.recheck_ok'/);
    assert.match(probeFn, /T\('gateways\.recheck_unreachable'/);
    assert.match(probeFn, /res\.body\.update_check && res\.body\.update_check\.pending/);
    assert.match(probeFn, /return load\(true\);/);
    assert.match(probeFn, /if \(pending\) followRelease\(2\);/);
    assert.ok(!/console\.warn\('\[gateways\] probe failed', err\);\s*\}\);\s*\}/.test(probeFn), 'an error is not only logged');
  });

  it('the texts in German and English, delivered by the page', () => {
    const layout = read('templates/aurora/layout.njk');
    for (const k of ['gateways.recheck_ok', 'gateways.recheck_unreachable', 'gateways.recheck_failed']) {
      assert.ok(de[k] && en[k] && de[k] !== en[k], k);
      assert.ok(layout.includes(`'${k}': {{ t('${k}') | dump | safe }}`), k);
    }
  });
});
