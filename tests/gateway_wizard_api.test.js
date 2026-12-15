'use strict';

// Gateway assistant "Gateway hinzufügen" (docs/feature-gateway-wizard.md):
// creation through the existing POST /api/v1/peers with a platform, the
// gateway list ("wartet auf ersten Start"), the live status of step 4, the
// platform of an older gateway, the Synology package (ZIP content, rotated
// tokens) and "Im Smart Home einbinden" (internal route 127.0.0.1:8090 +
// access target of the Smart Home plugin, idempotent).

const crypto = require('node:crypto');
process.env.GC_ENCRYPTION_KEY = process.env.GC_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, teardown, getCsrf } = require('./helpers/setup');
const { unzip } = require('./helpers/unzip');

let agent, csrf, db, gateways, license;
const post = (url, body) => agent.post(url).set('X-CSRF-Token', csrf).send(body || {});

function binaryParser(res, cb) {
  const chunks = [];
  res.on('data', (c) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
}

before(async () => {
  ({ agent } = await setup());
  csrf = getCsrf();
  db = require('../src/db/connection').getDb();
  gateways = require('../src/services/gateways');
  license = require('../src/services/license');
  license._overrideForTest({ gateway_peers: 20, http_routes: -1, gateway_http_targets: -1 });
});
after(() => teardown());

describe('creation with a platform (existing endpoint)', () => {
  let groupId;
  it('POST /api/v1/peers { is_gateway, platform, group_id } stores both', async () => {
    groupId = Number(db.prepare("INSERT INTO peer_groups (name, color) VALUES ('Zuhause', '#00aa88')").run().lastInsertRowid);
    const r = await post('/api/v1/peers', { name: 'Pi Keller', is_gateway: true, platform: 'rpi', group_id: groupId }).expect(201);
    assert.equal(r.body.peer.peer_type, 'gateway');
    assert.match(r.body.gateway.envContent, /^GC_API_TOKEN=gc_gw_[0-9a-f]{64}$/m);
    const meta = db.prepare('SELECT platform, first_seen_at FROM gateway_meta WHERE peer_id = ?').get(r.body.peer.id);
    assert.deepEqual(meta, { platform: 'rpi', first_seen_at: null });
    assert.equal(db.prepare('SELECT group_id FROM peers WHERE id = ?').get(r.body.peer.id).group_id, groupId);
  });
  it('no platform = NULL (as before); unknown platform / group → 400', async () => {
    const r = await post('/api/v1/peers', { name: 'gw-legacy', is_gateway: true }).expect(201);
    assert.equal(db.prepare('SELECT platform FROM gateway_meta WHERE peer_id = ?').get(r.body.peer.id).platform, null);
    await post('/api/v1/peers', { name: 'gw-bad', is_gateway: true, platform: 'windows' }).expect(400);
    await post('/api/v1/peers', { name: 'gw-bad2', is_gateway: true, platform: 'linux', group_id: 99999 }).expect(400);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM peers WHERE name LIKE 'gw-bad%'").get().n, 0);
  });
  it('licence limit gateway_peers → 403 with the feature, nothing created', async () => {
    const n = db.prepare("SELECT COUNT(*) AS n FROM peers WHERE peer_type='gateway'").get().n;
    license._overrideForTest({ gateway_peers: n });
    const r = await post('/api/v1/peers', { name: 'gw-over', is_gateway: true, platform: 'linux' }).expect(403);
    assert.equal(r.body.feature, 'gateway_peers');
    license._overrideForTest({ gateway_peers: 20 });
  });
  it('without CSRF token → 403', async () => {
    await agent.post('/api/v1/peers').send({ name: 'gw-nocsrf', is_gateway: true, platform: 'rpi' }).expect(403);
  });
});

describe('list + live status', () => {
  let id;
  before(async () => {
    const r = await post('/api/v1/peers', { name: 'NAS Buero', is_gateway: true, platform: 'synology' }).expect(201);
    id = r.body.peer.id;
  });
  it('a gateway that never reported is "never_connected" with platform and created_at', async () => {
    const r = await agent.get('/api/v1/gateways').expect(200);
    const g = r.body.gateways.find((x) => x.peer_id === id);
    assert.equal(g.never_connected, true);
    assert.equal(g.platform, 'synology');
    assert.ok(g.created_at > 0);
  });
  it('setup-status before the first heartbeat: created, not connected', async () => {
    const r = await agent.get(`/api/v1/gateways/${id}/setup-status`).expect(200);
    const s = r.body.gateway;
    assert.equal(s.connected, false);
    assert.equal(s.platform, 'synology');
    assert.equal(s.hardware, null);
    assert.equal(s.hardware_supported, null);
    assert.equal(s.zigbee, null);
    assert.ok(!('envContent' in s) && !JSON.stringify(s).includes('gc_gw_'), 'no secrets');
  });
  it('first heartbeat (old gateway): first_seen_at set once, hardware step skipped', async () => {
    gateways.handleHeartbeat(id, { hostname: 'ds920', telemetry: { gateway_version: '1.16.11' } });
    const first = db.prepare('SELECT first_seen_at FROM gateway_meta WHERE peer_id = ?').get(id).first_seen_at;
    assert.ok(first > 0);
    await new Promise((r) => setTimeout(r, 5));
    gateways.handleHeartbeat(id, { hostname: 'ds920', telemetry: { gateway_version: '1.16.11' } });
    assert.equal(db.prepare('SELECT first_seen_at FROM gateway_meta WHERE peer_id = ?').get(id).first_seen_at, first, 'kept');
    const s = (await agent.get(`/api/v1/gateways/${id}/setup-status`).expect(200)).body.gateway;
    assert.equal(s.connected, true);
    assert.equal(s.first_seen_at, first);
    assert.equal(s.hardware_supported, false);
    assert.equal(s.hostname, 'ds920');
    const g = (await agent.get('/api/v1/gateways').expect(200)).body.gateways.find((x) => x.peer_id === id);
    assert.equal(g.never_connected, false);
  });
  it('Pi with telemetry hardware (1.17.0) and a RaspBee II', async () => {
    const pi = (await post('/api/v1/peers', { name: 'Pi Garten', is_gateway: true, platform: 'rpi' }).expect(201)).body.peer.id;
    gateways.handleHeartbeat(pi, { hostname: 'gc-pi-garten', telemetry: { gateway_version: '1.17.0', hardware: {
      model: 'Raspberry Pi 3 Model B Plus Rev 1.3', arch: 'arm64', cpu_cores: 4, mem_total: 948000000,
      storage: { total: 30e9, free: 22e9 }, platform: 'rpi-image', image_version: '1.17.0',
      radios: [{ kind: 'zigbee', type: 'raspbee2-conbee2', device: '/dev/ttyAMA0', firmware: '0x26780700', detected: true, enabled: true }],
    } } });
    const s = (await agent.get(`/api/v1/gateways/${pi}/setup-status`).expect(200)).body.gateway;
    assert.equal(s.hardware_supported, true);
    assert.equal(s.hardware.model, 'Raspberry Pi 3 Model B Plus Rev 1.3');
    assert.equal(s.hardware.cpu_cores, 4);
    assert.equal(s.hardware.storage_free, 22e9);
    assert.equal(s.zigbee.label, 'RaspBee II');
    assert.equal(s.deconz, null, 'no route yet');
  });
  it('unknown / non-gateway id → 404', async () => {
    await agent.get('/api/v1/gateways/999999/setup-status').expect(404);
  });
});

describe('platform of an older gateway', () => {
  it('PUT /api/v1/gateways/:id/platform validates and stores', async () => {
    const id = (await post('/api/v1/peers', { name: 'gw-old', is_gateway: true }).expect(201)).body.peer.id;
    await agent.put(`/api/v1/gateways/${id}/platform`).set('X-CSRF-Token', csrf).send({ platform: 'bsd' }).expect(400);
    await agent.put(`/api/v1/gateways/${id}/platform`).set('X-CSRF-Token', csrf).send({ platform: 'proxmox' }).expect(200);
    assert.equal(db.prepare('SELECT platform FROM gateway_meta WHERE peer_id = ?').get(id).platform, 'proxmox');
    await agent.put('/api/v1/gateways/999999/platform').set('X-CSRF-Token', csrf).send({ platform: 'rpi' }).expect(404);
  });
});

describe('Synology package', () => {
  it('POST …/setup-bundle → gatecontrol-gateway-nas.zip with fixed names and fresh tokens', async () => {
    const id = (await post('/api/v1/peers', { name: 'NAS Wohnzimmer', is_gateway: true, platform: 'synology' }).expect(201)).body.peer.id;
    const oldHash = db.prepare('SELECT api_token_hash FROM gateway_meta WHERE peer_id = ?').get(id).api_token_hash;
    const r = await post(`/api/v1/gateways/${id}/setup-bundle`).buffer(true).parse(binaryParser).expect(200);
    assert.equal(r.headers['content-type'], 'application/zip');
    assert.match(r.headers['content-disposition'], /filename="gatecontrol-gateway-nas\.zip"/);
    assert.match(r.headers['cache-control'], /no-store/);
    const entries = unzip(r.body);
    assert.deepEqual(entries.map((e) => e.name), ['docker-compose.yml', 'config/', 'config/gateway.env', 'gateway-state/', 'gateway-cache/', 'update.sh']);
    const byName = Object.fromEntries(entries.map((e) => [e.name, e]));
    const compose = byName['docker-compose.yml'].data.toString();
    assert.match(compose, /network_mode: host/);
    assert.match(compose, /\/dev\/net\/tun/);
    assert.match(compose, /\.\/gateway-state:\/state/);
    assert.equal(byName['update.sh'].data.toString(),
      fs.readFileSync(path.join(__dirname, '..', 'src/services/gatewaySetup/templates/update.sh'), 'utf8'));
    assert.equal(byName['update.sh'].mode & 0o777, 0o755);
    const env = byName['config/gateway.env'].data.toString();
    const token = /^GC_API_TOKEN=(gc_gw_[0-9a-f]{64})$/m.exec(env)[1];
    const meta = db.prepare('SELECT api_token_hash FROM gateway_meta WHERE peer_id = ?').get(id);
    assert.notEqual(meta.api_token_hash, oldHash, 'tokens rotated');
    assert.equal(meta.api_token_hash, 'sha256:' + crypto.createHash('sha256').update(token).digest('hex'));
  });
  it('without CSRF → 403; unknown gateway → 404', async () => {
    const id = db.prepare("SELECT peer_id FROM gateway_meta LIMIT 1").get().peer_id;
    await agent.post(`/api/v1/gateways/${id}/setup-bundle`).expect(403);
    await post('/api/v1/gateways/999999/setup-bundle').expect(404);
  });
});

describe('set-up through the setup page of the gateway (server address + setup code)', () => {
  let id;
  it('POST …/setup-package → the Synology package without access data, nothing rotated', async () => {
    id = (await post('/api/v1/peers', { name: 'NAS Keller', is_gateway: true, platform: 'synology' }).expect(201)).body.peer.id;
    const hash = db.prepare('SELECT api_token_hash FROM gateway_meta WHERE peer_id = ?').get(id).api_token_hash;
    const r = await post(`/api/v1/gateways/${id}/setup-package`).buffer(true).parse(binaryParser).expect(200);
    assert.equal(r.headers['content-type'], 'application/zip');
    assert.match(r.headers['content-disposition'], /filename="gatecontrol-gateway-nas\.zip"/);
    const entries = unzip(r.body);
    assert.deepEqual(entries.map((e) => e.name), ['docker-compose.yml', 'config/', 'gateway-state/', 'gateway-cache/', 'update.sh']);
    const all = entries.map((e) => (e.data ? e.data.toString() : '')).join('\n');
    assert.doesNotMatch(all, /gc_gw_[0-9a-f]{8}|GC_API_TOKEN=|WG_PRIVATE_KEY=/);
    assert.match(all, /\n {6}- \.\/config:\/config /, 'the gateway must be able to store its gateway.env');
    assert.equal(db.prepare('SELECT api_token_hash FROM gateway_meta WHERE peer_id = ?').get(id).api_token_hash, hash);
    await agent.post(`/api/v1/gateways/${id}/setup-package`).expect(403);
    await post('/api/v1/gateways/999999/setup-package').expect(404);
  });
  it('the pairing code comes with the server address in its own field; setup-status tells when it was redeemed', async () => {
    const r = await post(`/api/v1/peers/${id}/gateway-pairing-code`).expect(200);
    assert.match(r.body.code, /^[A-F0-9]{4}(-[A-F0-9]{4}){3}$/);
    assert.equal(r.body.token, `${r.body.code}@${r.body.server}`);
    assert.match(r.headers['cache-control'], /no-store/);
    let st = (await agent.get(`/api/v1/gateways/${id}/setup-status`).expect(200)).body.gateway;
    assert.deepEqual(st.pairing, { expires_at: r.body.expiresAt, consumed_at: null });
    // the gateway redeems it (public endpoint, as its setup page does)
    const paired = await agent.post('/api/v1/gateway/pair').send({ code: r.body.code }).expect(200);
    assert.match(paired.body.envContent, /^GC_API_TOKEN=gc_gw_/m);
    st = (await agent.get(`/api/v1/gateways/${id}/setup-status`).expect(200)).body.gateway;
    assert.ok(st.pairing.consumed_at > 0);
    assert.doesNotMatch(JSON.stringify(st), /gc_gw_|code_hash/);
  });
  it('POST …/renew-access ("Zugang erneuern"): code + server address, the running gateway gets invalid_token', async () => {
    const first = (await post(`/api/v1/peers/${id}/gateway-pairing-code`).expect(200)).body.code;
    const env = (await agent.post('/api/v1/gateway/pair').send({ code: first }).expect(200)).body.envContent;
    const token = /^GC_API_TOKEN=(gc_gw_[0-9a-f]{64})$/m.exec(env)[1];
    await agent.post('/api/v1/gateway/heartbeat').set('Authorization', `Bearer ${token}`).send({}).expect(200);
    const r = await post(`/api/v1/gateways/${id}/renew-access`).expect(200);
    assert.deepEqual(Object.keys(r.body).sort(), ['code', 'expiresAt', 'ok', 'server']);
    assert.match(r.body.code, /^[A-F0-9]{4}(-[A-F0-9]{4}){3}$/);
    assert.match(r.headers['cache-control'], /no-store/);
    const refused = await agent.post('/api/v1/gateway/heartbeat').set('Authorization', `Bearer ${token}`).send({}).expect(403);
    assert.deepEqual(refused.body, { error: 'invalid_token' });
    // the gateway redeems the new code on its setup page and is back
    const env2 = (await agent.post('/api/v1/gateway/pair').send({ code: r.body.code }).expect(200)).body.envContent;
    const token2 = /^GC_API_TOKEN=(gc_gw_[0-9a-f]{64})$/m.exec(env2)[1];
    await agent.post('/api/v1/gateway/heartbeat').set('Authorization', `Bearer ${token2}`).send({}).expect(200);
    await agent.post(`/api/v1/gateways/${id}/renew-access`).expect(403);
    await post('/api/v1/gateways/999999/renew-access').expect(404);
  });
  it('"Statusseite im Heimnetz": default on, in the config pull, switchable; greyed out without the capability', async () => {
    const features = require('../src/services/gatewayFeatures');
    assert.deepEqual(features.get(id).setupPage, { status: true });
    assert.deepEqual(features.configPayload(id).setup_page, { status: true });
    let o = (await agent.get(`/api/v1/gateways/${id}/features`).expect(200)).body.gateway;
    assert.equal(o.support.setupPage, false, 'an older gateway does not know the page');
    assert.deepEqual(o.features.setupPage, { status: true });
    const hash0 = gateways.computeConfigHash(id);
    o = (await agent.put(`/api/v1/gateways/${id}/features`).set('X-CSRF-Token', csrf).send({ setupPage: { status: false } }).expect(200)).body.gateway;
    assert.deepEqual(o.features.setupPage, { status: false });
    assert.deepEqual(features.configPayload(id).setup_page, { status: false });
    assert.notEqual(gateways.computeConfigHash(id), hash0, 'the gateway pulls the change');
    await agent.put(`/api/v1/gateways/${id}/features`).set('X-CSRF-Token', csrf).send({ setupPage: { status: 'no' } }).expect(400);
    await agent.put(`/api/v1/gateways/${id}/features`).set('X-CSRF-Token', csrf).send({ setupPage: { port: 80 } }).expect(400);
    assert.equal(features.support({ capabilities: ['netwatch', 'setup-page'] }).setupPage, true);
    assert.equal(features.support({ capabilities: ['netwatch'] }).setupPage, false);
    assert.equal(features.support({ gateway_version: '1.20.0' }).setupPage, false);
  });
});

describe('Raspberry Pi with a LAN port: the settings of step 2 travel with the pairing', () => {
  let id;
  const ED = 'ssh-ed25519 ' + Buffer.concat([
    Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), crypto.randomBytes(32),
  ]).toString('base64');
  const pairEnv = async () => {
    const code = (await post(`/api/v1/peers/${id}/gateway-pairing-code`).expect(200)).body.code;
    return (await agent.post('/api/v1/gateway/pair').send({ code }).expect(200)).body.envContent;
  };
  it('without settings the gateway.env of the pairing has no extra lines', async () => {
    id = (await post('/api/v1/peers', { name: 'Pi Flur', is_gateway: true, platform: 'rpi' }).expect(201)).body.peer.id;
    const env = await pairEnv();
    assert.doesNotMatch(env, /GC_HOSTNAME=|GC_PI_/);
  });
  it('PUT …/setup-extras stores name, time zone, SSH key (type + key only) and Zigbee off — the pairing hands them over', async () => {
    const r = await agent.put(`/api/v1/gateways/${id}/setup-extras`).set('X-CSRF-Token', csrf)
      .send({ hostname: 'GC-Flur', timezone: 'Europe/Vienna', ssh_key: ED + ' admin@laptop', zigbee: 'off' }).expect(200);
    assert.deepEqual(r.body.extras, { hostname: 'gc-flur', timezone: 'Europe/Vienna', ssh_key: true, zigbee: 'off' });
    const env = await pairEnv();
    assert.match(env, /^GC_HOSTNAME=gc-flur$/m);
    assert.match(env, /^GC_PI_TIMEZONE=Europe\/Vienna$/m);
    assert.match(env, /^GC_PI_ZIGBEE=off$/m);
    assert.ok(env.split('\n').includes('GC_PI_SSH_AUTHORIZED_KEY=' + ED), 'the comment stays behind');
    assert.doesNotMatch(env, /admin@laptop/);
    // the file way (rotate) carries the same lines
    const rot = await post(`/api/v1/peers/${id}/gateway-env/rotate`).expect(200);
    assert.match(rot.body.envContent, /^GC_PI_TIMEZONE=Europe\/Vienna$/m);
  });
  it('wrong values → 400 with the field, nothing stored; {} clears; zigbee auto adds nothing', async () => {
    for (const [body, field] of [[{ hostname: 'bad name!' }, 'hostname'], [{ timezone: 'Mars/Base' }, 'timezone'],
      [{ ssh_key: 'ssh-rsa AAAAB3' }, 'ssh_key'], [{ zigbee: 'on\nGC_API_TOKEN=x' }, 'zigbee'], [{ timezone: 'Europe/Berlin\nGC_X=1' }, 'timezone']]) {
      const r = await agent.put(`/api/v1/gateways/${id}/setup-extras`).set('X-CSRF-Token', csrf).send(body).expect(400);
      assert.equal(r.body.field, field);
    }
    assert.match(await pairEnv(), /^GC_HOSTNAME=gc-flur$/m, 'the stored settings stay');
    await agent.put(`/api/v1/gateways/${id}/setup-extras`).set('X-CSRF-Token', csrf).send({ zigbee: 'auto' }).expect(200);
    assert.equal(db.prepare('SELECT setup_extras FROM gateway_meta WHERE peer_id = ?').get(id).setup_extras, null);
    assert.doesNotMatch(await pairEnv(), /GC_HOSTNAME=|GC_PI_/);
    await agent.put(`/api/v1/gateways/${id}/setup-extras`).send({}).expect(403);
    await agent.put('/api/v1/gateways/999999/setup-extras').set('X-CSRF-Token', csrf).send({}).expect(404);
  });
  it('a row changed behind the server adds nothing it would not accept', () => {
    assert.deepEqual(gateways.setupExtrasLines('{"hostname":"x\\nGC_API_TOKEN=1","timezone":"Europe/Berlin"}'), []);
    assert.deepEqual(gateways.setupExtrasLines('not json'), []);
  });
});

describe('setup-info', () => {
  const DL = 'https://dl.activ8.dev/callmetechie/gatecontrol-gateway';
  it('Pi image of the latest release (name with version, size, link at the update source) or null', async () => {
    const rel = require('../src/services/gatewayRelease');
    rel._setCache('1.17.0', { name: 'gatecontrol-gateway-1.17.0-rpi-arm64.img.xz', size: 672137216,
      url: `${DL}/1.17.0/gatecontrol-gateway-1.17.0-rpi-arm64.img.xz` });
    let r = await agent.get('/api/v1/gateways/setup-info').expect(200);
    assert.equal(r.body.rpi_image.name, 'gatecontrol-gateway-1.17.0-rpi-arm64.img.xz');
    assert.equal(r.body.rpi_image.size, 672137216);
    // the fixed links of the update source — the page copies them, it never shows them
    assert.equal(r.body.imager_repo_url, `${DL}/latest/gatecontrol-rpi-imager.json`);
    assert.equal(r.body.install_script_url, `${DL}/latest/install-pve.sh`);
    assert.equal('releases_url' in r.body, false, 'no release page any more');
    assert.equal(r.body.smarthome.installed, false);
    // a foreign URL (also GitHub's release page of an older version) is never served
    for (const url of ['https://evil.example/gatecontrol-gateway-1.17.0-rpi-arm64.img.xz',
      'https://github.com/CallMeTechie/gatecontrol-gateway/releases/download/v1.17.0/gatecontrol-gateway-1.17.0-rpi-arm64.img.xz']) {
      rel._setCache('1.17.0', { name: 'gatecontrol-gateway-1.17.0-rpi-arm64.img.xz', size: 1, url });
      r = await agent.get('/api/v1/gateways/setup-info').expect(200);
      assert.equal(r.body.rpi_image, null, url);
    }
  });
  it('picks the Pi image from latest.json of the update source (with its sha256; not when it is not public)', () => {
    const rel = require('../src/services/gatewayRelease');
    const delivery = require('../src/services/delivery');
    const sha = 'ab'.repeat(32);
    const doc = { product: 'gatecontrol-gateway', version: '1.17.1', status: 'stable', files: [
      { platform: 'other', name: 'gatecontrol-rpi-imager.json', size: 900, checksum: null, public: true },
      { platform: 'raspberry-pi', name: 'gatecontrol-gateway-1.17.1-rpi-arm64.img.xz.info', size: 90, checksum: null, public: true },
      { platform: 'raspberry-pi', name: 'gatecontrol-gateway-1.17.1-rpi-arm64.img.xz', size: 600000000, checksum: `sha256:${sha}`, public: true },
    ] };
    const img = rel._rpiImageOf(delivery.toRelease('gatecontrol-gateway', doc));
    assert.deepEqual(img, { name: 'gatecontrol-gateway-1.17.1-rpi-arm64.img.xz', size: 600000000,
      url: `${DL}/1.17.1/gatecontrol-gateway-1.17.1-rpi-arm64.img.xz`, sha256: sha });
    doc.files[2].public = false;
    assert.equal(rel._rpiImageOf(delivery.toRelease('gatecontrol-gateway', doc)), null);
    assert.equal(rel._rpiImageOf({ assets: [] }), null);
  });
});

describe('"Im Smart Home einbinden"', () => {
  let id;
  const registry = () => require('../src/services/plugins/registry');
  const targets = () => require('../src/services/plugins/targets');
  // the plugin process (hook connectFromGateway, since 1.351.0) is stood in for: `hook` answers
  const runtime = require('../src/services/plugins/runtime');
  const realCall = runtime.call;
  const calls = [];
  let hook = () => ({ supported: true, ok: true, gateway: { id: 1, name: 'Pi Zigbee', created: true }, counts: { lights: 3, plugs: 1, sensors: 2 } });
  before(async () => {
    id = (await post('/api/v1/peers', { name: 'Pi Zigbee', is_gateway: true, platform: 'rpi' }).expect(201)).body.peer.id;
    runtime.call = async (pid, method, payload) => {
      if (method !== 'connectFromGateway') return realCall(pid, method, payload);
      calls.push({ pid, payload });
      return hook(payload);
    };
  });
  after(() => { runtime.call = realCall; });
  it('plugin not installed → 409 plugin_missing, no route created', async () => {
    const r = await post(`/api/v1/gateways/${id}/smarthome`).expect(409);
    assert.equal(r.body.code, 'plugin_missing');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM routes WHERE target_peer_id = ?').get(id).n, 0);
  });
  it('creates the internal route 127.0.0.1:8090 and assigns it to the target "gateway"', async () => {
    registry().upsert({
      manifest: { id: 'gatecontrol-smarthome', name: { de: 'Smart Home', en: 'Smart Home' }, version: '1.6.1', publisher: 'CallMeTechie',
        permissions: { network: { homeTargets: [{ id: 'gateway', label: 'Phoscon/deCONZ-Gateway', protocols: ['http'],
          proto: { http: true, tcp: [], udp: [] }, multiple: true }] } } },
      signature: 'trusted', enabled: true,
    });
    const r = await post(`/api/v1/gateways/${id}/smarthome`, { domain: 'phoscon-zigbee.gc.internal' }).expect(200);
    assert.equal(r.body.route.created, true);
    assert.equal(r.body.target.index, 0);
    assert.equal(r.body.target.assigned_now, true);
    assert.equal(r.body.plugin_url, '/plugins/gatecontrol-smarthome');
    // one click: the plugin connected its gateway with this gateway's name
    assert.deepEqual(r.body.smarthome, { state: 'connected', gateway: { id: 1, name: 'Pi Zigbee', created: true }, counts: { lights: 3, plugs: 1, sensors: 2 } });
    assert.deepEqual(calls.at(-1), { pid: 'gatecontrol-smarthome', payload: { target: 'gateway', index: 0, name: 'Pi Zigbee', unlocked: false } });
    const route = db.prepare('SELECT * FROM routes WHERE id = ?').get(r.body.route.id);
    assert.equal(route.domain, 'phoscon-zigbee.gc.internal');
    assert.equal(route.target_kind, 'gateway');
    assert.equal(route.target_peer_id, id);
    assert.equal(route.target_lan_host, '127.0.0.1');
    assert.equal(route.target_lan_port, 8090);
    assert.equal(route.external_enabled, 0, 'internal only');
    assert.deepEqual(targets().assignments('gatecontrol-smarthome').gateway, [{ kind: 'route', routeId: route.id }]);
    const act = db.prepare("SELECT COUNT(*) AS n FROM activity_log WHERE event_type = 'plugin_target_changed'").get().n;
    assert.ok(act >= 1, 'audit entry');
  });
  it('idempotent: a second click neither creates a route nor a second assignment', async () => {
    const before = db.prepare('SELECT COUNT(*) AS n FROM routes').get().n;
    const r = await post(`/api/v1/gateways/${id}/smarthome`, { domain: 'other.gc.internal' }).expect(200);
    assert.equal(r.body.route.created, false);
    assert.equal(r.body.target.assigned_now, false);
    assert.equal(r.body.target.index, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM routes').get().n, before);
    assert.equal(targets().assignments('gatecontrol-smarthome').gateway.length, 1);
  });
  it('setup-status shows the route, deCONZ reachability (from the heartbeat) and the assignment', async () => {
    const routeId = db.prepare("SELECT id FROM routes WHERE target_peer_id = ? AND target_lan_port = 8090").get(id).id;
    gateways.handleHeartbeat(id, { telemetry: { gateway_version: '1.17.0', hardware: { radios: [{ kind: 'zigbee', type: 'conbee3', device: '/dev/ttyACM0', detected: true, enabled: true }] } },
      route_reachability: [{ route_id: routeId, domain: 'phoscon-zigbee.gc.internal', reachable: true }] });
    const s = (await agent.get(`/api/v1/gateways/${id}/setup-status`).expect(200)).body.gateway;
    assert.equal(s.deconz.route_id, routeId);
    assert.equal(s.deconz.reachable, true);
    assert.equal(s.deconz.url, 'https://phoscon-zigbee.gc.internal/');
    assert.equal(s.zigbee.label, 'ConBee III');
    assert.deepEqual(s.smarthome, { installed: true, target_declared: true, assigned: true, index: 0, plugin_url: '/plugins/gatecontrol-smarthome' });
  });
  it('an existing route of another gateway is a separate assignment; a taken domain → 409', async () => {
    const other = (await post('/api/v1/peers', { name: 'Pi Zwei', is_gateway: true, platform: 'rpi' }).expect(201)).body.peer.id;
    const taken = await post(`/api/v1/gateways/${other}/smarthome`, { domain: 'phoscon-zigbee.gc.internal' }).expect(409);
    assert.equal(taken.body.code, 'domain_taken');
    const bad = await post(`/api/v1/gateways/${other}/smarthome`, { domain: 'not a domain' }).expect(400);
    assert.equal(bad.body.code, 'domain_invalid');
    const r = await post(`/api/v1/gateways/${other}/smarthome`).expect(200);
    assert.match(r.body.route.domain, /^phoscon-pi-zwei\.gc\.internal$/);
    assert.equal(r.body.target.index, 1);
  });
  it('without CSRF → 403', async () => {
    await agent.post(`/api/v1/gateways/${id}/smarthome`).send({}).expect(403);
  });
  it('an older plugin without the hook: route + assignment, then "Phoscon verbinden" in the plugin (state manual)', async () => {
    hook = () => ({ supported: false });
    const r = await post(`/api/v1/gateways/${id}/smarthome`).expect(200);
    assert.deepEqual(r.body.smarthome, { state: 'manual' });
  });
  it('the plugin’s answers become codes with clear messages (key, unreachable, not running, other)', async () => {
    hook = () => ({ supported: true, ok: false, code: 'DECONZ_LINK_BUTTON_NOT_PRESSED' });
    let r = await post(`/api/v1/gateways/${id}/smarthome`).expect(502);
    assert.equal(r.body.code, 'smarthome_key');
    assert.match(r.body.error, /App authentifizieren|Authenticate app/);
    hook = () => ({ supported: true, ok: false, code: 'DECONZ_HTTP_502' });
    r = await post(`/api/v1/gateways/${id}/smarthome`).expect(502);
    assert.equal(r.body.code, 'smarthome_unreachable');
    hook = () => ({ supported: true, ok: false, code: 'SOMETHING_ELSE' });
    r = await post(`/api/v1/gateways/${id}/smarthome`).expect(502);
    assert.equal(r.body.code, 'smarthome_failed');
    hook = () => { throw Object.assign(new Error('plugin is not running'), { code: 'ERR_NOT_RUNNING' }); };
    r = await post(`/api/v1/gateways/${id}/smarthome`).expect(409);
    assert.equal(r.body.code, 'plugin_not_running');
    assert.notEqual(r.body.error, 'gwiz.err.plugin_not_running');
    hook = () => ({ supported: true, ok: true, gateway: { id: 1, name: 'Pi Zigbee', created: false }, counts: {} });
  });
  it('a dead assignment (route #… deleted before 1.351.0) is left alone: the new gateway is appended, no 500', async () => {
    const gwId = (await post('/api/v1/peers', { name: 'Pi Neu', is_gateway: true, platform: 'rpi' }).expect(201)).body.peer.id;
    const list = targets().assignments('gatecontrol-smarthome').gateway;
    // what the installation had: an assignment of a route that is gone
    db.prepare("INSERT INTO plugin_targets (plugin_id, target_id, idx, assignment) VALUES ('gatecontrol-smarthome', 'gateway', ?, ?)")
      .run(list.length, JSON.stringify({ kind: 'route', routeId: 999105 }));
    const r = await post(`/api/v1/gateways/${gwId}/smarthome`).expect(200);
    assert.equal(r.body.target.index, list.length + 1, 'after the dead place');
    const now = targets().assignments('gatecontrol-smarthome').gateway;
    assert.deepEqual(now.slice(0, list.length), list, 'the others keep their index');
    assert.deepEqual(now[list.length], { kind: 'none', routeId: 999105 });
    assert.equal(calls.at(-1).payload.index, list.length + 1);
    assert.equal(calls.at(-1).payload.name, 'Pi Neu');
  });
  it('deleting the route later keeps the places of the other gateways', async () => {
    const before = targets().assignments('gatecontrol-smarthome').gateway;
    const first = before.findIndex((a) => a.kind === 'route');
    await require('../src/services/routes').remove(before[first].routeId);
    const now = targets().assignments('gatecontrol-smarthome').gateway;
    assert.equal(now.length, before.length);
    assert.deepEqual(now[first], { kind: 'none', routeId: before[first].routeId });
    for (let i = 0; i < now.length; i++) if (i !== first) assert.deepEqual(now[i], before[i]);
  });
  it('the assignment fails → the route created for it goes again (409 target_failed)', async () => {
    const gwId = (await post('/api/v1/peers', { name: 'Pi Drei', is_gateway: true, platform: 'rpi' }).expect(201)).body.peer.id;
    const t = targets();
    const realAssign = t.assign;
    t.assign = () => { throw new t.TargetError('unknown_route'); };
    try {
      const r = await post(`/api/v1/gateways/${gwId}/smarthome`).expect(409);
      assert.equal(r.body.code, 'target_failed');
    } finally { t.assign = realAssign; }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM routes WHERE target_peer_id = ?').get(gwId).n, 0, 'no route left behind');
  });
  it('a full list (one gateway only) and a switched-off plugin: refused before a route is created', async () => {
    const manifest = (multiple) => ({ id: 'gatecontrol-smarthome', name: { de: 'Smart Home', en: 'Smart Home' }, version: '1.6.1', publisher: 'CallMeTechie',
      permissions: { network: { homeTargets: [{ id: 'gateway', label: 'Phoscon/deCONZ-Gateway', protocols: ['http'], proto: { http: true, tcp: [], udp: [] }, multiple }] } } });
    const gwId = (await post('/api/v1/peers', { name: 'Pi Vier', is_gateway: true, platform: 'rpi' }).expect(201)).body.peer.id;
    registry().upsert({ manifest: manifest(false), signature: 'trusted', enabled: true });
    let r = await post(`/api/v1/gateways/${gwId}/smarthome`).expect(409);
    assert.equal(r.body.code, 'plugin_targets_full');
    registry().upsert({ manifest: manifest(true), signature: 'trusted', enabled: false });
    r = await post(`/api/v1/gateways/${gwId}/smarthome`).expect(409);
    assert.equal(r.body.code, 'plugin_disabled');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM routes WHERE target_peer_id = ?').get(gwId).n, 0);
    registry().upsert({ manifest: manifest(true), signature: 'trusted', enabled: true });
  });
});

describe('migration 126 gateway_meta_platform', () => {
  it('adds platform + first_seen_at and takes last_seen_at as the first contact of existing gateways', () => {
    const { runMigrations } = require('../src/db/migrations');
    const row = db.prepare("SELECT peer_id FROM gateway_meta LIMIT 1").get();
    db.prepare('UPDATE gateway_meta SET last_seen_at = 1700000000000 WHERE peer_id = ?').run(row.peer_id);
    db.exec('ALTER TABLE gateway_meta DROP COLUMN platform; ALTER TABLE gateway_meta DROP COLUMN first_seen_at;');
    db.prepare('DELETE FROM migration_history WHERE version = 126').run();
    runMigrations();
    const cols = db.prepare('PRAGMA table_info(gateway_meta)').all().map((c) => c.name);
    assert.ok(cols.includes('platform') && cols.includes('first_seen_at'));
    assert.equal(db.prepare('SELECT first_seen_at FROM gateway_meta WHERE peer_id = ?').get(row.peer_id).first_seen_at, 1700000000000);
    assert.equal(db.prepare('SELECT name FROM migration_history WHERE version = 126').get().name, 'gateway_meta_platform');
  });
});
