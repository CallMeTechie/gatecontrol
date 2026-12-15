'use strict';

// „Im Smart Home einbinden“ von der Statusseite des Gateways im Heimnetz:
//   - der Config-Pull bietet es an (features.setup_page.smarthome) – nur mit Capability, Plugin, deCONZ, noch nicht eingebunden
//   - der Link /gateways#gw/<id>/radio/smarthome übersteht die Anmeldung (returnTo), nur für Administratoren
//   - der Reiter „Funk“ fragt nur nach (gateway-radio-kit deeplinkStep), er bindet nie ungefragt ein

const crypto = require('node:crypto');
process.env.GC_ENCRYPTION_KEY = process.env.GC_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const supertest = require('supertest');
const { setup, teardown, getCsrf } = require('./helpers/setup');

let app, agent, csrf, db;
const post = (url, body) => agent.post(url).set('X-CSRF-Token', csrf).send(body || {});

before(async () => {
  ({ app, agent } = await setup());
  csrf = getCsrf();
  db = require('../src/db/connection').getDb();
  require('../src/services/license')._overrideForTest({ gateway_peers: 20, http_routes: -1, gateway_http_targets: -1 });
});
after(() => teardown());

const MANIFEST = { id: 'gatecontrol-smarthome', name: { de: 'Smart Home', en: 'Smart Home' }, version: '1.6.1', publisher: 'CallMeTechie',
  permissions: { network: { homeTargets: [{ id: 'gateway', label: 'Phoscon/deCONZ-Gateway', protocols: ['http'], proto: { http: true, tcp: [], udp: [] }, multiple: true }] } } };

describe('config pull: features.setup_page.smarthome', () => {
  let id;
  const features = () => require('../src/services/gatewayFeatures');
  const caps = (list) => db.prepare('UPDATE gateway_meta SET last_health = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: { capabilities: list } }), id);
  const runtime = require('../src/services/plugins/runtime');
  const realCall = runtime.call;

  before(async () => {
    id = (await post('/api/v1/peers', { name: 'Pi Funk', is_gateway: true, platform: 'rpi' }).expect(201)).body.peer.id;
    runtime.call = async (pid, method, payload) => (method === 'connectFromGateway' ? { supported: true, ok: true, gateway: { id: 1, name: 'Pi Funk', created: true }, counts: {} } : realCall(pid, method, payload));
  });
  after(() => { runtime.call = realCall; });

  it('not offered without the plugin, nor to a gateway without the capability', () => {
    caps(['setup-page', 'setup-page-smarthome']);
    assert.deepEqual(features().configPayload(id).setup_page, { status: true });
    require('../src/services/plugins/registry').upsert({ manifest: MANIFEST, signature: 'trusted', enabled: true });
    caps(['setup-page']);
    assert.deepEqual(features().configPayload(id).setup_page, { status: true }, 'older gateway: hash unchanged');
  });

  it('offered with the plugin, deCONZ and the capability; the hash changes only for this gateway', async () => {
    const gateways = require('../src/services/gateways');
    const before = gateways.computeConfigHash(id);
    caps(['setup-page', 'setup-page-smarthome']);
    assert.deepEqual(features().configPayload(id).setup_page, { status: true, smarthome: true });
    assert.notEqual(gateways.computeConfigHash(id), before);
  });

  it('not with zigbee2mqtt or Zigbee switched off, nor with the status page off', () => {
    const wiz = require('../src/services/gatewayWizard');
    assert.equal(wiz.smarthomeOffer(id, { zigbee: null, stack: 'deconz' }), true);
    assert.equal(wiz.smarthomeOffer(id, { zigbee: null, stack: 'zigbee2mqtt' }), false);
    assert.equal(wiz.smarthomeOffer(id, { zigbee: false, stack: 'deconz' }), false);
    assert.equal(wiz.smarthomeOffer(id, null), false);
    assert.equal(wiz.smarthomeOffer(999999, { zigbee: null, stack: 'deconz' }), false);
  });

  it('gone once the gateway is in Smart Home', async () => {
    await post(`/api/v1/gateways/${id}/smarthome`, { domain: 'phoscon-funk.gc.internal' }).expect(200);
    assert.deepEqual(features().configPayload(id).setup_page, { status: true });
  });

  it('a disabled plugin is not offered', async () => {
    const other = (await post('/api/v1/peers', { name: 'Pi Zwei', is_gateway: true, platform: 'rpi' }).expect(201)).body.peer.id;
    db.prepare('UPDATE gateway_meta SET last_health = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: { capabilities: ['setup-page-smarthome'] } }), other);
    assert.equal(features().configPayload(other).setup_page.smarthome, true);
    require('../src/services/plugins/registry').upsert({ manifest: MANIFEST, signature: 'trusted', enabled: false });
    assert.equal(features().configPayload(other).setup_page.smarthome, undefined);
    require('../src/services/plugins/registry').upsert({ manifest: MANIFEST, signature: 'trusted', enabled: true });
  });
});

describe('login keeps the link of the status page', () => {
  const { safeGatewayLink } = require('../src/middleware/auth');
  const { postLoginTarget } = require('../src/routes/auth');

  it('only exactly /gateways#gw/<number>/radio/smarthome', () => {
    assert.equal(safeGatewayLink('/gateways#gw/42/radio/smarthome'), '/gateways#gw/42/radio/smarthome');
    for (const bad of ['/gateways#gw/42/radio', '/gateways#gw/42/radio/smarthome/x', '/gateways#gw/0/radio/smarthome', '/gateways#gw/abc/radio/smarthome',
      '//evil.example.com/gateways#gw/42/radio/smarthome', '/gateways?x=1#gw/42/radio/smarthome', '/gateways#gw/42/radio/smarthome\n', '/peers', '', null, 42]) {
      assert.equal(safeGatewayLink(bad), null, String(bad));
    }
  });

  it('administrators return there, everybody else to their home page', () => {
    assert.equal(postLoginTarget('/gateways#gw/7/radio/smarthome', { role: 'admin' }), '/gateways#gw/7/radio/smarthome');
    assert.equal(postLoginTarget('/gateways#gw/7/radio/smarthome', { role: 'user' }), '/profile');
    assert.equal(postLoginTarget('/portal', { role: 'user' }), '/portal');
    assert.equal(postLoginTarget('/gateways#gw/7/radio', { role: 'admin' }), '/dashboard');
  });

  async function login(returnTo) {
    const a = supertest.agent(app);
    const page = await a.get('/login');
    const m = page.text.match(/name="_csrf"\s+value="([^"]+)"/);
    const body = { username: 'admin', password: 'TestPass123!', _csrf: m ? m[1] : '' };
    if (returnTo !== undefined) body.returnTo = returnTo;
    return { page, res: await a.post('/login').type('form').send(body) };
  }

  it('the login page carries the fragment into the form; the POST returns to the gateway', async () => {
    const { page, res } = await login('/gateways#gw/42/radio/smarthome');
    assert.match(page.text, /<input type="hidden" name="returnTo" id="au-return-to" value="">/);
    assert.match(page.text, /radio\\\/smarthome\$\/\.exec\(window\.location\.hash/);
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/gateways#gw/42/radio/smarthome');
  });

  it('anything else after the hash is not followed', async () => {
    const { res } = await login('/gateways#gw/42/radio/smarthome?then=//evil.example.com');
    assert.equal(res.headers.location, '/dashboard');
  });
});

describe('tab "Funk": the link only asks', () => {
  const K = require('../public/js/gateway-radio-kit');
  const d = (over = {}) => ({ smarthome: { installed: true, assigned: false }, settings: { stack: 'deconz' }, radio: { zigbee: { state: 'running' } }, ...over });

  it('deeplinkStep: confirm only when it can work, never straight to the action', () => {
    assert.equal(K.deeplinkStep(d()), 'confirm');
    assert.equal(K.deeplinkStep(d({ smarthome: { installed: false } })), 'install');
    assert.equal(K.deeplinkStep(d({ settings: { stack: 'zigbee2mqtt' } })), 'z2m');
    assert.equal(K.deeplinkStep(d({ smarthome: { installed: true, assigned: true } })), 'already');
    assert.equal(K.deeplinkStep(d({ radio: { zigbee: { state: 'starting' } } })), 'not_running');
    assert.equal(K.deeplinkStep(null), 'install');
  });

  it('the page routes the hash to the tab, keeps only #gw/<id>/radio, and asks with a confirmation', () => {
    const js = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', 'js', f), 'utf8');
    const gw = js('gateways.js');
    assert.match(gw, /\^#gw\\\/\(\[\^\/\]\+\)\\\/radio\\\/smarthome\$/);
    assert.match(gw, /GCGatewayRadio\.request\(sid, 'smarthome'\)/);
    assert.match(gw, /history\.replaceState\(null, '', location\.pathname \+ location\.search \+ '#gw\/' \+ encodeURIComponent\(sid\) \+ '\/radio'\)/);
    const radio = js('gateway-radio.js');
    assert.match(radio, /D\.confirm\(\{ title: t\('gwr\.connect_smarthome'\), message: t\('gwr\.deeplink\.confirm'/);
    // the POST only after the confirmation
    const run = radio.slice(radio.indexOf('function runPending'), radio.indexOf('window.GCGatewayRadio ='));
    assert.ok(run.indexOf("if (!ok) return null;") < run.indexOf("U.api('POST'"), 'POST after the confirmation');
    for (const lang of ['de', 'en']) {
      const t = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src', 'i18n', `${lang}.json`), 'utf8'));
      for (const k of ['confirm', 'detail', 'already', 'install', 'z2m', 'not_running']) assert.ok(t[`gwr.deeplink.${k}`], `${lang} gwr.deeplink.${k}`);
    }
  });
});
