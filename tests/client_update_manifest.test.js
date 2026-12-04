'use strict';

// Signed update manifests for the Windows clients: /api/v1/client/update/check
// passes update-manifest.json and its .sig through byte for byte, picks the
// installer named in the manifest and leaves Android and unsigned releases as
// before. The update source (ACTIV.8: latest.json + files by name, a redirect
// to the release storage) is simulated by replacing https.get.

require('./helpers/test-env');
process.env.GC_BASE_URL = process.env.GC_BASE_URL || 'http://localhost:3000';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const express = require('express');
const supertest = require('supertest');

const updateRouter = require('../src/routes/api/client/update');

const app = express();
app.use('/api/v1/client/update', updateRouter);

// Exact bytes incl. key order/whitespace — must survive untouched.
const MANIFEST = '{"schema":1,"product":"pro","version":"1.22.0","fileName":"GateControl.Pro.Client.Setup.1.22.0.exe","sha256":"' + 'ab'.repeat(32) + '","size":1234}';
const SIGNATURE = 'c2lnbmF0dXJlLWJ5dGVz' + 'A'.repeat(64) + '==';

const DL = 'https://dl.activ8.dev/callmetechie';
/** The host name of a URL (exact compare, never a substring), or null. */
const hostOf = (u) => { try { return new URL(u).hostname; } catch { return null; } };

/** A latest.json of ACTIV.8 (`files` as published: name, size, checksum, public). */
function release(extraFiles = [], { withSigned = true, tag = 'v1.22.0', product = 'gatecontrol-client-pro' } = {}) {
  const files = [
    { platform: 'windows', name: 'GateControl.Pro.Client.Setup.1.21.9.exe', size: 11, checksum: null, public: true },
    { platform: 'windows', name: 'GateControl.Pro.Client.Setup.1.22.0.exe', size: 1234, checksum: null, public: true },
    ...extraFiles,
  ];
  if (withSigned) {
    files.push(
      { platform: 'other', name: 'update-manifest.json', size: MANIFEST.length, checksum: null, public: true },
      { platform: 'other', name: 'update-manifest.json.sig', size: SIGNATURE.length, checksum: null, public: true },
    );
  }
  return { product, version: tag.replace(/^v/, ''), status: 'stable', released_at: '2026-12-01T10:00:00.000Z', license_required: false, notes: 'notes',
    files: files.map((f) => ({ platform_label: f.platform, url: `${DL}/${product}/${tag.replace(/^v/, '')}/${f.platform}`, ...f })) };
}

/** The link the server builds for a file: always by name. */
const fileUrl = (rel, name) => `${DL}/${rel.product}/${rel.version}/${encodeURIComponent(name)}`;

let routes;     // url -> { status, body, headers }
let requests;   // [{ url, headers }]
const realGet = https.get;

function fakeGet(url, opts, cb) {
  const target = String(url);
  requests.push({ url: target, headers: { ...(opts && opts.headers) } });
  const req = new EventEmitter();
  req.destroy = (err) => { if (err) req.emit('error', err); };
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

function latestJson(rel, channel = 'stable') {
  routes[`${DL}/${rel.product}/${channel}/latest.json`] = { body: JSON.stringify(rel) };
}

beforeEach(() => {
  updateRouter._resetCache();
  delete process.env.GC_CLIENT_GITHUB_TOKEN;
  routes = {};
  requests = [];
  https.get = fakeGet;
});

afterEach(() => {
  https.get = realGet;
  delete process.env.GC_CLIENT_GITHUB_TOKEN;
});

const check = (q = 'version=1.21.1&platform=windows&client=pro') =>
  supertest(app).get(`/api/v1/client/update/check?${q}`);

describe('update check: signed manifests', () => {
  it('passes manifest and signature through unchanged and picks the named installer', async () => {
    const rel = release();
    latestJson(rel);
    // the update source redirects a file to the release storage
    routes[fileUrl(rel, 'update-manifest.json')] = { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/m', 'x-activ8-sha256': 'ab'.repeat(32) } };
    routes['https://release-assets.githubusercontent.com/m'] = { body: MANIFEST };
    routes[fileUrl(rel, 'update-manifest.json.sig')] = { body: SIGNATURE };

    const res = await check();
    assert.equal(res.status, 200);
    assert.equal(res.body.available, true);
    assert.equal(res.body.version, '1.22.0');
    assert.equal(res.body.manifest, MANIFEST);
    assert.equal(res.body.signature, SIGNATURE);
    assert.equal(res.body.fileName, 'GateControl.Pro.Client.Setup.1.22.0.exe');
    assert.equal(res.body.fileSize, 1234);
    assert.equal(res.body.downloadUrl, fileUrl(rel, 'GateControl.Pro.Client.Setup.1.22.0.exe'));
    // never credentials, never GitHub's API
    assert.ok(requests.every(r => !r.headers.Authorization));
    assert.ok(requests.every(r => hostOf(r.url) !== 'api.github.com'));

    // cached with the release: a second check fetches nothing new
    const before = requests.length;
    const again = await check();
    assert.equal(again.body.manifest, MANIFEST);
    assert.equal(requests.length, before);
  });

  it('GC_CLIENT_GITHUB_TOKEN is ignored: no Authorization header, no proxy route as downloadUrl', async () => {
    process.env.GC_CLIENT_GITHUB_TOKEN = 'ghp_test';
    const rel = release();
    latestJson(rel);
    routes[fileUrl(rel, 'update-manifest.json')] = { body: MANIFEST };
    routes[fileUrl(rel, 'update-manifest.json.sig')] = { body: SIGNATURE };

    const res = await check();
    assert.equal(res.body.manifest, MANIFEST);
    assert.equal(res.body.downloadUrl, fileUrl(rel, 'GateControl.Pro.Client.Setup.1.22.0.exe'));
    assert.ok(requests.every(r => !r.headers.Authorization));
  });

  it('a manifest that is not public at the update source is not fetched (it would answer 401)', async () => {
    const rel = release();
    rel.files.find((f) => f.name === 'update-manifest.json').public = false;
    latestJson(rel);
    routes[fileUrl(rel, 'update-manifest.json.sig')] = { body: SIGNATURE };
    const res = await check();
    assert.equal(res.body.available, true);
    assert.equal(res.body.manifest, undefined);
    assert.ok(!requests.some(r => r.url === fileUrl(rel, 'update-manifest.json')));
  });

  it('a redirect to a foreign host is never followed', async () => {
    const rel = release();
    latestJson(rel);
    routes[fileUrl(rel, 'update-manifest.json')] = { status: 302, headers: { location: 'https://evil.example/m' } };
    routes[fileUrl(rel, 'update-manifest.json.sig')] = { body: SIGNATURE };
    const res = await check();
    assert.equal(res.body.manifest, undefined);
    assert.ok(!requests.some(r => hostOf(r.url) === 'evil.example'));
  });

  it('omits manifest fields for releases without signed assets (old releases)', async () => {
    latestJson(release([], { withSigned: false }));
    const res = await check();
    assert.equal(res.body.available, true);
    assert.equal(res.body.manifest, undefined);
    assert.equal(res.body.signature, undefined);
    // old heuristic: first Setup exe
    assert.equal(res.body.fileName, 'GateControl.Pro.Client.Setup.1.21.9.exe');
  });

  it('omits manifest fields when an asset exceeds the size limit or fails', async () => {
    const rel = release();
    latestJson(rel);
    routes[fileUrl(rel, 'update-manifest.json')] = { body: 'x'.repeat(17 * 1024) };
    routes[fileUrl(rel, 'update-manifest.json.sig')] = { status: 404, body: 'nope' };
    const res = await check();
    assert.equal(res.body.available, true);
    assert.equal(res.body.manifest, undefined);
    assert.equal(res.body.signature, undefined);
  });

  it('does not touch manifests for GateControl TV', async () => {
    const rel = release([{ platform: 'android', name: 'GateControl-TV-1.22.0.apk', size: 50, checksum: null, public: true }], { product: 'gatecontrol-android' });
    latestJson(rel);
    const res = await check('version=1.0.0&client=android-tv');
    assert.equal(res.body.available, true);
    assert.equal(res.body.fileName, 'GateControl-TV-1.22.0.apk');
    assert.equal(res.body.manifest, undefined);
    assert.ok(!requests.some(r => r.url.endsWith('/update-manifest.json')));
  });

  it('names the published SHA-256 of the installer (TV: the app checks its own download)', async () => {
    const sha = 'AB'.repeat(32);
    latestJson(release([{ platform: 'android', name: 'GateControl-TV-1.22.0.apk', size: 50, checksum: `sha256:${sha}`, public: true }], { product: 'gatecontrol-android' }));
    const res = await check('version=1.0.0&client=android-tv');
    assert.equal(res.body.sha256, sha.toLowerCase());
    // without a checksum (no .sha256 in the release) or with a malformed one: no field
    updateRouter._resetCache();
    latestJson(release([{ platform: 'android', name: 'GateControl-TV-1.22.0.apk', size: 50, checksum: 'md5:abc', public: true }], { product: 'gatecontrol-android' }));
    const old = await check('version=1.0.0&client=android-tv');
    assert.equal(old.body.available, true);
    assert.equal(old.body.sha256, undefined);
  });

  it('the phone app (Google Play only): its version from the update source, never the (not public) APK', async () => {
    latestJson(release([{ platform: 'android', name: 'GateControl-Android-1.22.0.apk', size: 50, checksum: 'sha256:' + 'ab'.repeat(32), public: false }], { product: 'gatecontrol-android' }));
    const res = await check('version=1.0.0&platform=android');
    assert.deepEqual([res.body.ok, res.body.available, res.body.reason, res.body.store, res.body.updateViaStore, res.body.version], [true, false, 'store', 'google_play', true, '1.22.0']);
    assert.equal(res.body.downloadUrl, undefined);
    assert.equal(res.body.sha256, undefined);
    assert.ok(!requests.some(r => r.url.endsWith('.apk')), 'no APK asked');
    // the update source not reachable: still "store", no error
    updateRouter._resetCache();
    routes = {};
    const off = await check('version=1.0.0&platform=android');
    assert.deepEqual([off.status, off.body.available, off.body.reason, off.body.updateViaStore, off.body.version], [200, false, 'store', false, undefined]);
  });

  it('an installer that is not public at the update source: no update, reason not_public', async () => {
    latestJson(release([{ platform: 'android', name: 'GateControl-TV-1.22.0.apk', size: 50, checksum: null, public: false }], { product: 'gatecontrol-android' }));
    const res = await check('version=1.0.0&client=android-tv');
    assert.equal(res.body.available, false);
    assert.equal(res.body.reason, 'not_public');
  });

  it('nothing published (404) or the source not reachable: no update, with the reason', async () => {
    routes[`${DL}/GateControl-Community-Client/stable/latest.json`] = { status: 404, body: '{"error":"not_found"}' };
    const r404 = await check('version=1.15.0&platform=windows&client=community');
    assert.equal(r404.status, 200);
    assert.equal(r404.body.available, false);
    assert.equal(r404.body.reason, 'not_published');
    routes[`${DL}/gatecontrol-client-pro/stable/latest.json`] = { status: 503, body: 'down' };
    const r503 = await check();
    assert.equal(r503.body.available, false);
    assert.equal(r503.body.reason, 'source_unreachable');
  });

  it('/download redirects to the installer at the update source', async () => {
    const rel = release();
    latestJson(rel);
    routes[fileUrl(rel, 'update-manifest.json')] = { body: MANIFEST };
    routes[fileUrl(rel, 'update-manifest.json.sig')] = { body: SIGNATURE };
    const res = await supertest(app).get('/api/v1/client/update/download?client=pro');
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, fileUrl(rel, 'GateControl.Pro.Client.Setup.1.22.0.exe'));
  });

  it('reports no update when already current', async () => {
    latestJson(release());
    const res = await check('version=1.22.0&platform=windows&client=pro');
    // channel/minVersion/mandatory are additive (old clients ignore them)
    assert.deepEqual(res.body, { ok: true, available: false, channel: 'stable', minVersion: null, mandatory: false });
  });
});
