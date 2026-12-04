'use strict';

// services/delivery.js — updates and downloads from ACTIV.8 only: the base
// (GC_RELEASES_URL, mirrors on 5xx/no answer only), latest.json → a release,
// the reasons of a failure, redirects only to the delivery and storage hosts,
// GC_CLIENT_GITHUB_TOKEN ignored (one line in the log). The network is a
// stubbed https.get.

require('./helpers/test-env');

const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

const delivery = require('../src/services/delivery');
const logger = require('../src/utils/logger');

const DL = 'https://dl.activ8.dev/callmetechie';
let routes;
let asked;
const realGet = https.get;

function fakeGet(url, opts, cb) {
  const target = String(url);
  asked.push({ url: target, headers: { ...(opts && opts.headers) } });
  const req = new EventEmitter();
  req.destroy = (err) => { if (err) req.emit('error', err); };
  setImmediate(() => {
    const r = routes[target];
    if (!r) return req.emit('error', new Error(`unexpected request ${target}`));
    const res = new PassThrough();
    res.statusCode = r.status || 200;
    res.headers = r.headers || {};
    cb(res);
    res.end(r.body === undefined ? '' : r.body);
  });
  return req;
}

const LATEST = {
  product: 'gatecontrol-android', version: '1.174.2', status: 'stable', released_at: '2026-12-03T21:41:01.000Z', license_required: true,
  notes: '## What\'s Changed\n* x', files: [
    { platform: 'android', name: 'GateControl-Android-1.174.2.apk', size: 71660458, checksum: 'sha256:' + 'CF'.repeat(32), url: `${DL}/gatecontrol-android/1.174.2/GateControl-Android-1.174.2.apk`, public: false },
    { platform: 'android', name: 'GateControl-TV-1.174.2.apk', size: 16428735, checksum: null, url: `${DL}/gatecontrol-android/1.174.2/android`, public: true },
    { platform: 'other', name: '../evil', size: 1, checksum: null, public: true },
  ],
};

beforeEach(() => {
  routes = {};
  asked = [];
  https.get = fakeGet;
  delete process.env.GC_RELEASES_URL;
  delete process.env.GC_CLIENT_GITHUB_TOKEN;
  delivery._resetForTest();
});
afterEach(() => {
  https.get = realGet;
  delete process.env.GC_RELEASES_URL;
  delete process.env.GC_CLIENT_GITHUB_TOKEN;
});

describe('delivery: configuration', () => {
  it('the default base is ACTIV.8; GC_RELEASES_URL is a list of https URLs, anything else is ignored', () => {
    assert.deepEqual(delivery.bases(), [DL]);
    process.env.GC_RELEASES_URL = ' https://mirror.example/callmetechie/ , http://plain.example/x, https://u:p@x.example/y, not a url, https://activ8.dev/dl/callmetechie';
    assert.deepEqual(delivery.bases(), ['https://mirror.example/callmetechie', 'https://activ8.dev/dl/callmetechie']);
    process.env.GC_RELEASES_URL = 'ftp://nope';
    assert.deepEqual(delivery.bases(), [DL], 'never empty');
    // "off" meant "GitHub only" until 1.334.2: there is no GitHub way any more → the default
    process.env.GC_RELEASES_URL = 'off';
    assert.deepEqual(delivery.bases(), [DL]);
  });

  it('product slugs: the vendor\'s names (community: GateControl-Community-Client), GC_RELEASES_PRODUCT_* from the config', () => {
    assert.deepEqual({ ...delivery.PRODUCTS }, { server: 'gatecontrol', gateway: 'gatecontrol-gateway', android: 'gatecontrol-android',
      pro: 'gatecontrol-client-pro', community: 'GateControl-Community-Client', plugins: 'gatecontrol-plugins' });
  });

  it('links: latest.json per channel, files by name (never a platform link, which can be ambiguous)', () => {
    assert.equal(delivery.latestUrl('gatecontrol', 'beta'), `${DL}/gatecontrol/beta/latest.json`);
    assert.equal(delivery.latestUrl('gatecontrol', 'anything'), `${DL}/gatecontrol/stable/latest.json`);
    assert.equal(delivery.fileUrl('gatecontrol', '1.2.3', 'update.sh'), `${DL}/gatecontrol/1.2.3/update.sh`);
    assert.equal(delivery.latestFileUrl('gatecontrol-gateway', 'install-pve.sh'), `${DL}/gatecontrol-gateway/latest/install-pve.sh`);
    assert.equal(delivery.fileUrl('x', '1.0.0', 'a b#c.apk'), `${DL}/x/1.0.0/a%20b%23c.apk`);
  });

  it('GC_CLIENT_GITHUB_TOKEN is ignored: one line in the log while it is set, never a crash', () => {
    const warn = mock.method(logger, 'warn', () => {});
    try {
      assert.equal(delivery.noteLegacyToken(), false, 'not set: nothing');
      process.env.GC_CLIENT_GITHUB_TOKEN = 'ghp_x';
      assert.equal(delivery.noteLegacyToken(), true);
      assert.equal(delivery.noteLegacyToken(), false, 'once');
      assert.equal(warn.mock.callCount(), 1);
      assert.match(warn.mock.calls[0].arguments[0], /GC_CLIENT_GITHUB_TOKEN is no longer used/);
      assert.doesNotMatch(JSON.stringify(warn.mock.calls[0].arguments), /ghp_x/, 'never the value');
    } finally { warn.mock.restore(); }
  });
});

describe('delivery: latest.json', () => {
  it('→ a release: tag, notes, files by name with checksum and public flag; odd names dropped', () => {
    const r = delivery.toRelease('gatecontrol-android', LATEST);
    assert.equal(r.tag_name, 'v1.174.2');
    assert.equal(r.prerelease, false);
    assert.equal(r.body, LATEST.notes);
    assert.equal(r.license_required, true);
    assert.deepEqual(r.assets.map((a) => a.name), ['GateControl-Android-1.174.2.apk', 'GateControl-TV-1.174.2.apk']);
    assert.equal(r.assets[0].digest, 'sha256:' + 'cf'.repeat(32));
    assert.equal(r.assets[0].public, false);
    assert.equal(r.assets[1].digest, null);
    // by name, not the platform link of the answer (two APKs share "android")
    assert.equal(r.assets[1].browser_download_url, `${DL}/gatecontrol-android/1.174.2/GateControl-TV-1.174.2.apk`);
    assert.equal(r.assets[1].updated_at, '2026-12-03T21:41:01.000Z');
    assert.equal(delivery.toRelease('x', { version: 'nightly' }), null);
    assert.equal(delivery.toRelease('x', null), null);
    assert.equal(delivery.toRelease('x', { ...LATEST, status: 'beta' }).prerelease, true);
  });

  it('answers ok with the release; names the failure otherwise', async () => {
    const url = `${DL}/gatecontrol-android/stable/latest.json`;
    routes[url] = { body: JSON.stringify(LATEST), headers: { etag: '"e"' } };
    let r = await delivery.latest('gatecontrol-android', 'stable');
    assert.equal(r.ok, true);
    assert.equal(r.data.tag_name, 'v1.174.2');
    assert.equal(r.etag, '"e"');
    assert.equal(asked[0].headers.Authorization, undefined);
    routes[url] = { status: 304 };
    r = await delivery.latest('gatecontrol-android', 'stable', { etag: '"e"' });
    assert.deepEqual([r.ok, r.status, r.data], [true, 304, null]);
    assert.equal(asked[asked.length - 1].headers['If-None-Match'], '"e"');
    for (const [status, reason] of [[404, 'not_published'], [429, 'rate_limited'], [401, 'http_401'], [503, 'http_503']]) {
      routes[url] = { status };
      r = await delivery.latest('gatecontrol-android', 'stable');
      assert.deepEqual([r.ok, r.reason], [false, reason], String(status));
    }
    routes[url] = { body: '<html>' };
    assert.equal((await delivery.latest('gatecontrol-android', 'stable')).reason, 'invalid');
    routes[url] = { body: JSON.stringify({ product: 'gatecontrol-android', version: null, files: [] }) };
    r = await delivery.latest('gatecontrol-android', 'stable');
    assert.deepEqual([r.ok, r.data], [true, null], 'nothing released yet is no error');
    delete routes[url];
    assert.equal((await delivery.latest('gatecontrol-android', 'stable')).reason, 'unreachable');
  });

  it('a mirror is asked only on a 5xx or no answer, never on a 404', async () => {
    process.env.GC_RELEASES_URL = `${DL},https://mirror.example/callmetechie`;
    const second = 'https://mirror.example/callmetechie/gatecontrol/stable/latest.json';
    routes[`${DL}/gatecontrol/stable/latest.json`] = { status: 502 };
    routes[second] = { body: JSON.stringify({ version: '1.2.3', files: [] }) };
    assert.equal((await delivery.latest('gatecontrol', 'stable')).data.tag_name, 'v1.2.3');
    routes[`${DL}/gatecontrol/stable/latest.json`] = { status: 404 };
    asked = [];
    assert.equal((await delivery.latest('gatecontrol', 'stable')).reason, 'not_published');
    assert.ok(!asked.some((a) => a.url === second));
  });
});

describe('delivery: get', () => {
  it('follows the redirect to the release storage, keeps X-Activ8-SHA256; refuses other hosts and http', async () => {
    const f = `${DL}/gatecontrol-client-pro/1.131.0/update-manifest.json`;
    routes[f] = { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/a?sig=1', 'x-activ8-sha256': 'AB'.repeat(32) } };
    routes['https://release-assets.githubusercontent.com/a?sig=1'] = { body: '{"x":1}' };
    const r = await delivery.get(f);
    assert.equal(r.status, 200);
    assert.equal(r.body.toString(), '{"x":1}');
    assert.equal(r.sha256, 'ab'.repeat(32));
    for (const location of ['https://evil.example/a', 'http://release-assets.githubusercontent.com/a']) {
      routes[f] = { status: 302, headers: { location } };
      asked = [];
      const x = await delivery.get(f);
      assert.deepEqual([x.status, x.error], [0, 'redirect not allowed'], location);
      assert.equal(asked.length, 1, 'the foreign host is never asked');
    }
    assert.equal((await delivery.get('https://evil.example/x')).error, 'host not allowed');
    assert.equal((await delivery.get('https://api.github.com/repos/x/releases/latest')).error, 'host not allowed', 'never the GitHub API');
  });

  it('a body over the cap is 413', async () => {
    routes[`${DL}/gatecontrol/stable/latest.json`] = { body: 'x'.repeat(2000) };
    const r = await delivery.get(`${DL}/gatecontrol/stable/latest.json`, { maxBytes: 1000 });
    assert.equal(r.status, 413);
  });
});
