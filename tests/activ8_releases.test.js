'use strict';

// Releases of the apps from the delivery of ACTIV.8 (services/activ8Releases.js):
//   - the update check takes the newest version from <GC_RELEASES_URL>/<product>/<channel>/latest.json
//     and links the public file there — no GitHub, no token
//   - signed manifests (update-manifest.json + .sig) come from ACTIV.8 as well
//   - when ACTIV.8 cannot be asked, GitHub answers as before
//   - a GitHub token is never sent to ACTIV.8
//   - plugin catalogue: ACTIV.8 first, the release asset on GitHub second
// ACTIV.8 is simulated by a fake fetch, file downloads and GitHub by replacing https.get.

const crypto = require('node:crypto');
process.env.GC_ENCRYPTION_KEY = process.env.GC_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const supertest = require('supertest');
const { setup, teardown } = require('./helpers/setup');

const BASE = 'https://dl.example.test/callmetechie';
const PRO = `${BASE}/gatecontrol-client-pro`;
const PRO_REPO = 'CallMeTechie/GateControl-Pro-Client';
const GH_LATEST = `https://api.github.com/repos/${PRO_REPO}/releases/latest`;
const SHA = 'ab'.repeat(32);
const MANIFEST = JSON.stringify({ version: '1.200.0', fileName: 'GateControl.Pro.Client.Setup.1.200.0.exe', sha256: SHA });

function latestJson(version, { status = 'stable', files } = {}) {
  return {
    product: 'gatecontrol-client-pro', version, status, released_at: '2026-12-01T10:00:00.000Z', license_required: false,
    notes: `notes ${version}`,
    files: files || [
      { platform: 'windows', name: `GateControl.Pro.Client.Setup.${version}.exe`, size: 1234, checksum: `sha256:${SHA}`, url: `${PRO}/${version}/windows`, public: true },
      { platform: 'other', name: 'update-manifest.json', size: MANIFEST.length, checksum: null, url: `${PRO}/${version}/update-manifest.json`, public: true },
      { platform: 'other', name: 'update-manifest.json.sig', size: 64, checksum: null, url: `${PRO}/${version}/update-manifest.json.sig`, public: true },
    ],
  };
}

let app;
let config;
let activ8;
let updateRouter;
let catalog;
let fetched;     // URLs asked at ACTIV.8 (latest.json)
let a8Answer;    // (url) => { status, body } | throws
let routes;      // https.get: url → { status, body, headers }
let requests;    // https.get: { url, headers }
const realGet = https.get;

function fakeGet(url, opts, cb) {
  const target = String(url);
  requests.push({ url: target, headers: { ...(opts && opts.headers) } });
  const req = new EventEmitter();
  req.destroy = (err) => { if (err) req.emit('error', err); };
  req.once = req.once.bind(req);
  setImmediate(() => {
    const route = routes[target];
    if (!route) return req.emit('error', new Error(`unexpected request ${target}`));
    const res = new PassThrough();
    res.statusCode = route.status || 200;
    res.headers = route.headers || {};
    cb(res);
    res.end(route.body === undefined ? '' : route.body);
  });
  return req;
}

async function fakeFetch(url) {
  fetched.push(String(url));
  const a = a8Answer(String(url));
  return { status: a.status || 200, text: async () => (typeof a.body === 'string' ? a.body : JSON.stringify(a.body)) };
}

before(async () => {
  const ctx = await setup();
  app = ctx.app;
  config = require('../config/default');
  activ8 = require('../src/services/activ8Releases');
  updateRouter = require('../src/routes/api/client/update');
  catalog = require('../src/services/plugins/catalog');
});
after(() => teardown());

beforeEach(() => {
  updateRouter._resetCache();
  config.releases.url = BASE;
  activ8._setFetchForTest(fakeFetch);
  fetched = [];
  a8Answer = () => ({ body: latestJson('1.200.0') });
  routes = {
    // ACTIV.8 redirects files to GitHub's signed URL
    [`${PRO}/1.200.0/update-manifest.json`]: { status: 302, headers: { location: 'https://objects.githubusercontent.com/manifest?sig=1' } },
    [`${PRO}/1.200.0/update-manifest.json.sig`]: { status: 302, headers: { location: 'https://objects.githubusercontent.com/sig?sig=1' } },
    'https://objects.githubusercontent.com/manifest?sig=1': { body: MANIFEST },
    'https://objects.githubusercontent.com/sig?sig=1': { body: 'c2lnbmF0dXJl' },
  };
  requests = [];
  https.get = fakeGet;
  delete process.env.GC_CLIENT_GITHUB_TOKEN;
  delete process.env.GC_PLUGIN_CATALOG_URL;
});
afterEach(() => {
  https.get = realGet;
  activ8._setFetchForTest(null);
  config.releases.url = 'off';
  delete process.env.GC_CLIENT_GITHUB_TOKEN;
});

const check = (q) => supertest(app).get(`/api/v1/client/update/check?${q}`);

describe('ACTIV.8 releases: update check', () => {
  it('takes the newest version from ACTIV.8 and links its public file', async () => {
    const res = await check('version=1.199.0&platform=windows&client=pro');
    assert.equal(res.status, 200);
    assert.equal(res.body.available, true);
    assert.equal(res.body.version, '1.200.0');
    assert.equal(res.body.downloadUrl, `${PRO}/1.200.0/GateControl.Pro.Client.Setup.1.200.0.exe`);
    assert.equal(res.body.fileName, 'GateControl.Pro.Client.Setup.1.200.0.exe');
    assert.equal(res.body.fileSize, 1234);
    assert.equal(res.body.sha256, SHA);
    assert.equal(res.body.releaseNotes, 'notes 1.200.0');
    // the signed manifest is handed through unchanged
    assert.equal(res.body.manifest, MANIFEST);
    assert.equal(res.body.signature, 'c2lnbmF0dXJl');
    assert.deepEqual(fetched, [`${PRO}/stable/latest.json`]);
    assert.ok(!requests.some((r) => new URL(r.url).host === 'api.github.com'), 'GitHub is not asked');
  });

  it('never sends a GitHub token to ACTIV.8 and links the file directly', async () => {
    process.env.GC_CLIENT_GITHUB_TOKEN = 'ghp_secret';
    const res = await check('version=1.199.0&platform=windows&client=pro');
    assert.equal(res.body.downloadUrl, `${PRO}/1.200.0/GateControl.Pro.Client.Setup.1.200.0.exe`);
    assert.ok(requests.length > 0);
    assert.ok(requests.every((r) => !r.headers.Authorization), 'no Authorization header anywhere');

    const dl = await supertest(app).get('/api/v1/client/update/download?client=pro');
    assert.equal(dl.status, 302);
    assert.equal(dl.headers.location, `${PRO}/1.200.0/GateControl.Pro.Client.Setup.1.200.0.exe`);
  });

  it('falls back to GitHub when ACTIV.8 cannot be asked', async () => {
    a8Answer = () => { throw new Error('ECONNREFUSED'); };
    routes[GH_LATEST] = { body: JSON.stringify({
      id: 7, tag_name: 'v1.199.5', body: 'from github', assets: [{
        id: 1, name: 'GateControl.Pro.Client.Setup.1.199.5.exe', size: 10,
        url: 'https://api.github.com/repos/x/releases/assets/1',
        browser_download_url: `https://github.com/${PRO_REPO}/releases/download/v1.199.5/GateControl.Pro.Client.Setup.1.199.5.exe`,
      }],
    }) };
    const res = await check('version=1.199.0&platform=windows&client=pro');
    assert.equal(res.body.version, '1.199.5');
    assert.equal(res.body.releaseNotes, 'from github');
    assert.ok(requests.some((r) => r.url === GH_LATEST));
  });

  it('a server error or an invalid answer of ACTIV.8 also falls back', async () => {
    for (const answer of [{ status: 503, body: 'down' }, { body: 'not json' }, { body: { version: 'x' } }]) {
      updateRouter._resetCache();
      a8Answer = () => answer;
      const r = await activ8.fetchRelease('pro', 'stable');
      assert.equal(r.ok, false, JSON.stringify(answer));
    }
  });

  it('asks the beta channel for beta clients and is switched off by GC_RELEASES_URL=off', async () => {
    await activ8.fetchRelease('android', 'beta');
    assert.deepEqual(fetched, [`${BASE}/gatecontrol-android/beta/latest.json`]);
    config.releases.url = 'off';
    assert.deepEqual(await activ8.fetchRelease('android', 'beta'), { ok: false, reason: 'off' });
    assert.equal(fetched.length, 1);
  });
});

describe('ACTIV.8 releases: conversion', () => {
  it('keeps only files on the delivery host, links them by version and name', () => {
    const rel = activ8.toRelease(latestJson('2.0.0-rc.1', {
      status: 'beta',
      files: [
        { name: 'GateControl-Android-2.0.0-rc.1.apk', size: 5, url: `${BASE}/gatecontrol-android/2.0.0-rc.1/android`, checksum: `sha256:${SHA}` },
        { name: 'GateControl-TV-2.0.0-rc.1.apk', size: 6, url: `${BASE}/gatecontrol-android/2.0.0-rc.1/GateControl-TV-2.0.0-rc.1.apk` },
        { name: 'evil.apk', url: 'https://evil.example/evil.apk' },
        { name: '../x.apk', url: `${BASE}/gatecontrol-android/2.0.0-rc.1/x` },
      ],
    }), 'dl.example.test', `${BASE}/gatecontrol-android`);
    assert.equal(rel.tag_name, 'v2.0.0-rc.1');
    assert.equal(rel.prerelease, true);
    assert.deepEqual(rel.assets.map((a) => a.name), ['GateControl-Android-2.0.0-rc.1.apk', 'GateControl-TV-2.0.0-rc.1.apk']);
    assert.equal(rel.assets[0].browser_download_url, `${BASE}/gatecontrol-android/2.0.0-rc.1/GateControl-Android-2.0.0-rc.1.apk`);
    assert.equal(rel.assets[0].digest, `sha256:${SHA}`);
    assert.equal(rel.assets[0].url, null);
    assert.equal(rel.assets[1].digest, null);
  });

  it('the gateway image of an ACTIV.8 release is offered for the assistant', () => {
    const gw = require('../src/services/gatewayRelease');
    const rel = activ8.toRelease({
      version: '1.51.0', status: 'stable',
      files: [{ name: 'gatecontrol-gateway-1.51.0-rpi-arm64.img.xz', size: 900, url: `${BASE}/gatecontrol-gateway/1.51.0/raspberry-pi` }],
    }, 'dl.example.test', `${BASE}/gatecontrol-gateway`);
    assert.deepEqual(gw._rpiImageOf(rel), {
      name: 'gatecontrol-gateway-1.51.0-rpi-arm64.img.xz', size: 900,
      url: `${BASE}/gatecontrol-gateway/1.51.0/gatecontrol-gateway-1.51.0-rpi-arm64.img.xz`,
    });
  });
});

describe('ACTIV.8: plugin catalogue', () => {
  it('asks ACTIV.8 first and GitHub second, both allowed hosts', () => {
    assert.deepEqual(catalog.catalogUrls().map((u) => u.href), [`${BASE}/gatecontrol-plugins/catalog.json`, catalog.DEFAULT_URL]);
    assert.ok(catalog.allowedHosts().has('dl.example.test'));
    config.releases.url = 'off';
    assert.deepEqual(catalog.catalogUrls().map((u) => u.href), [catalog.DEFAULT_URL]);
  });

  it('an operator list replaces the defaults', () => {
    process.env.GC_PLUGIN_CATALOG_URL = 'https://plugins.example.org/c.json, https://mirror.example.org/c.json';
    try {
      assert.deepEqual(catalog.catalogUrls().map((u) => u.host), ['plugins.example.org', 'mirror.example.org']);
      process.env.GC_PLUGIN_CATALOG_URL = 'http://plugins.example.org/c.json';
      assert.throws(() => catalog.catalogUrls(), /https/);
    } finally {
      delete process.env.GC_PLUGIN_CATALOG_URL;
    }
  });
});
