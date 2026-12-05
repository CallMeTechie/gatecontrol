'use strict';

// Licence server addresses as ordered lists (GC_LICENSE_SERVER,
// GC_LICENSE_SERVER_V2, GC_LICENSE_JWKS_URL — preparation for a second
// address of the licence server):
//   - the next address only after a network error, timeout or 5xx — never
//     after 403 license_invalid, 404, 422 or 429
//   - a single address behaves exactly as before
//   - JWKS cached by kid, not by address; unknown kid → at most hourly refetch
//   - the issuer stays 'callmetechie.de', whatever host the addresses name
//   - a jwks_url inside a token or an offline activation file is never a
//     trust anchor (never fetched)
//   - tokens in the format of the new licence server (header/claims/JWKS as
//     it emits them) verify unchanged
// The licence server is mocked at the fetch level; all hosts are *.test.

require('./helpers/test-env');

const { describe, it, before, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');

const { runMigrations } = require('../src/db/migrations');
const config = require('../config/default');
const settings = require('../src/services/settings');
const license = require('../src/services/license');
const v2 = require('../src/services/licenseV2');

const A = 'https://lic-a.test';
const B = 'https://lic-b.test';
const EVIL = 'https://evil.test';
const V1_SECRET = 'v1-shared-secret-every-customer-sees';

function keypair(kid) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const { x } = publicKey.export({ format: 'jwk' });
  return { kid, privateKey, jwk: { kty: 'OKP', crv: 'Ed25519', kid, use: 'sig', alg: 'EdDSA', x } };
}

const KEY_A = keypair('key-a');
const KEY_B = keypair('key-b');
const KEY_EVIL = keypair('key-evil');

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

function signEd(payload, key = KEY_A, header = {}) {
  const h = b64({ typ: 'JWT', alg: 'EdDSA', kid: key.kid, ...header });
  const p = b64(payload);
  return `${h}.${p}.${crypto.sign(null, Buffer.from(h + '.' + p), key.privateKey).toString('base64url')}`;
}

const now = () => Math.floor(Date.now() / 1000);
let FP;

function appClaims(over = {}) {
  return {
    iss: 'callmetechie.de', sub: 'lic:1', pid: 1, kind: 'app', plan: 'pro-monthly',
    features: { vpn_peers: -1, webhooks: true }, fp: FP, iat: now(), exp: now() + 7 * 86400,
    lat: 0, upd: 0, ...over,
  };
}

function okV2() {
  return {
    status: 200,
    body: {
      valid: true,
      license: { product: 'gatecontrol', plan: 'pro-monthly', features: {}, expires_at: null, max_activations: 2, active_activations: 1 },
      token: signEd(appClaims()), plugins: [],
    },
  };
}

// ── fetch mock: route by exact URL; a handler returns { status, body, headers } or 'network' / 'timeout' ──
let routes = {};
let calls = [];
const realFetch = global.fetch;
global.fetch = async (url, opts = {}) => {
  const u = String(url);
  calls.push(u);
  const h = routes[u];
  if (!h) return new Response('{}', { status: 404 });
  const r = h(opts.body ? JSON.parse(opts.body) : null);
  if (r === 'network') throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
  if (r === 'timeout') throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  return new Response(JSON.stringify(r.body ?? {}), { status: r.status, headers: { 'Content-Type': 'application/json', ...(r.headers || {}) } });
};

// URLs are compared parsed (origin / pathname), never as substrings
const parsed = (u) => { try { return new URL(u); } catch { return null; } };
const urlsCalled = (pathSuffix) => calls.filter((u) => { const p = parsed(u); return !!p && p.pathname.endsWith(pathSuffix); });
const isEvil = (u) => { const p = parsed(u); return !!p && p.origin === new URL(EVIL).origin; };

before(() => { runMigrations(); FP = license._getHardwareFingerprint(); });
after(() => { global.fetch = realFetch; license.stopLicenseRefresh(); });
// Every request here is answered by the mock without I/O, so the whole file
// would run without the event loop ever turning: the test reports would pile
// up unwritten and --test-force-exit would end the child before they reach
// the runner. One turn of the loop per test lets them out.
afterEach(() => new Promise((resolve) => setImmediate(resolve)));

beforeEach(() => {
  license._resetV2ForTest();
  license._applyLicenseForTest(null);
  config.license.key = 'GATE-AAAA-BBBB-CCCC';
  config.license.signingKey = '';
  config.license.pubkeys = '';
  config.license.server = `${A}/api/licenses/validate,${B}/api/licenses/validate`;
  config.license.serverV2 = `${A}/api/v2/licenses,${B}/api/v2/licenses`;
  config.license.jwksUrl = `${A}/api/licenses/keys,${B}/api/licenses/keys`;
  routes = {
    [`${A}/api/licenses/keys`]: () => ({ status: 200, body: { keys: [KEY_A.jwk] } }),
    [`${B}/api/licenses/keys`]: () => ({ status: 200, body: { keys: [KEY_A.jwk] } }),
  };
  calls = [];
});

describe('urlList', () => {
  it('a single address is a list of one, unchanged', () => {
    assert.deepEqual(v2.urlList('https://callmetechie.de/api/v2/licenses'), ['https://callmetechie.de/api/v2/licenses']);
  });
  it('splits on commas, trims, drops blanks, keeps the order', () => {
    assert.deepEqual(v2.urlList(` ${B}/x , ,${A}/x,`), [`${B}/x`, `${A}/x`]);
  });
});

// ── Defaults: ACTIV.8 only (config/licenseDefaults.js) ──
const licenseDefaults = require('../config/licenseDefaults');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const ACTIV8 = {
  v1: 'https://activ8.dev/api/licenses/validate',
  v2: 'https://activ8.dev/api/v2/licenses',
  jwks: 'https://activ8.dev/v/callmetechie/keys',
  eol: 'https://activ8.dev/v/callmetechie/eol/gatecontrol',
};
// the former default addresses on the website — no fallback any more
const WEBSITE = {
  v1: 'https://callmetechie.de/api/licenses/validate',
  v2: 'https://callmetechie.de/api/v2/licenses',
  jwks: 'https://callmetechie.de/api/licenses/keys',
  eol: 'https://callmetechie.de/api/eol/gatecontrol',
};
const EOL_ASSET = 'https://github.com/CallMeTechie/gatecontrol/releases/download/eol/eol.json';
const NEW_DEFAULTS = {
  GC_LICENSE_SERVER: ACTIV8.v1,
  GC_LICENSE_SERVER_V2: ACTIV8.v2,
  GC_LICENSE_JWKS_URL: ACTIV8.jwks,
  GC_LICENSE_EOL_URL: `${ACTIV8.eol},${EOL_ASSET}`,
};
// what config/default.js shipped before ACTIV.8 (and .env.example showed as example)
const FORMER_DEFAULTS = {
  GC_LICENSE_SERVER: WEBSITE.v1,
  GC_LICENSE_SERVER_V2: WEBSITE.v2,
  GC_LICENSE_JWKS_URL: WEBSITE.jwks,
  GC_LICENSE_EOL_URL: `${WEBSITE.eol},${EOL_ASSET}`,
};
// what the previous release shipped and .env.example showed: ACTIV.8 first, the website behind it
const FALLBACK_DEFAULTS = {
  GC_LICENSE_SERVER: `${ACTIV8.v1},${WEBSITE.v1}`,
  GC_LICENSE_SERVER_V2: `${ACTIV8.v2},${WEBSITE.v2}`,
  GC_LICENSE_JWKS_URL: `${ACTIV8.jwks},${WEBSITE.jwks}`,
  GC_LICENSE_EOL_URL: `${ACTIV8.eol},${WEBSITE.eol},${EOL_ASSET}`,
};

/** config.license of a fresh process with exactly these GC_LICENSE_* in the environment. */
function configWith(envVars) {
  const env = { ...process.env, NODE_ENV: 'test' };
  for (const k of Object.keys(env)) if (k.startsWith('GC_LICENSE_')) delete env[k];
  Object.assign(env, envVars);
  const out = execFileSync(process.execPath, ['-e',
    "const c = require('./config/default'); process.stdout.write(JSON.stringify(c.license))"],
  { cwd: path.join(__dirname, '..'), env, encoding: 'utf8' });
  return JSON.parse(out);
}

const isWebsite = (u) => ['callmetechie.de', 'www.callmetechie.de'].includes(new URL(u).hostname);

describe('defaults: ACTIV.8 only, the website is no fallback', () => {
  it('without configuration every address list names ACTIV.8 only (EOL: plus the release asset)', () => {
    const c = configWith({});
    assert.equal(c.server, NEW_DEFAULTS.GC_LICENSE_SERVER);
    assert.equal(c.serverV2, NEW_DEFAULTS.GC_LICENSE_SERVER_V2);
    assert.equal(c.jwksUrl, NEW_DEFAULTS.GC_LICENSE_JWKS_URL);
    assert.equal(c.eolUrl, NEW_DEFAULTS.GC_LICENSE_EOL_URL);
    assert.deepEqual(c.replaced, []);
    assert.deepEqual(licenseDefaults.DEFAULTS, NEW_DEFAULTS);
    for (const list of Object.values(NEW_DEFAULTS)) {
      assert.deepEqual(v2.urlList(list).filter(isWebsite), [], list);
    }
  });

  it('an empty variable (KEY= in .env) means the default list', () => {
    const c = configWith({ GC_LICENSE_SERVER_V2: '', GC_LICENSE_JWKS_URL: '  ' });
    assert.equal(c.serverV2, NEW_DEFAULTS.GC_LICENSE_SERVER_V2);
    assert.equal(c.jwksUrl, NEW_DEFAULTS.GC_LICENSE_JWKS_URL);
  });

  it('the former website default set in the environment is replaced — the same lists as a fresh install', () => {
    const c = configWith(FORMER_DEFAULTS);
    assert.equal(c.server, NEW_DEFAULTS.GC_LICENSE_SERVER);
    assert.equal(c.serverV2, NEW_DEFAULTS.GC_LICENSE_SERVER_V2);
    assert.equal(c.jwksUrl, NEW_DEFAULTS.GC_LICENSE_JWKS_URL);
    assert.equal(c.eolUrl, NEW_DEFAULTS.GC_LICENSE_EOL_URL);
    assert.deepEqual(c.replaced.sort(), Object.keys(FORMER_DEFAULTS).sort());
  });

  it('the previous fallback lists (ACTIV.8, then the website) lose the website entry, no duplicate', () => {
    const c = configWith(FALLBACK_DEFAULTS);
    assert.equal(c.server, NEW_DEFAULTS.GC_LICENSE_SERVER);
    assert.equal(c.serverV2, NEW_DEFAULTS.GC_LICENSE_SERVER_V2);
    assert.equal(c.jwksUrl, NEW_DEFAULTS.GC_LICENSE_JWKS_URL);
    assert.equal(c.eolUrl, NEW_DEFAULTS.GC_LICENSE_EOL_URL);
    assert.deepEqual(c.replaced.sort(), Object.keys(FALLBACK_DEFAULTS).sort());
  });

  it('the website before ACTIV.8 → the website entry is dropped, ACTIV.8 keeps its spelling', () => {
    const r = (v) => licenseDefaults.resolve('GC_LICENSE_SERVER', v);
    assert.deepEqual(r(`${WEBSITE.v1},${ACTIV8.v1}`), { value: ACTIV8.v1, replaced: true });
    assert.deepEqual(r(`${WEBSITE.v1},${ACTIV8.v1}/`), { value: `${ACTIV8.v1}/`, replaced: true });
    assert.deepEqual(r(`${WEBSITE.v1}, https://www.callmetechie.de/api/licenses/validate/`), { value: ACTIV8.v1, replaced: true });
  });

  it('spelling of the former address: trailing slash and www count, http / other path / query / port do not', () => {
    const r = (v) => licenseDefaults.resolve('GC_LICENSE_SERVER_V2', v);
    assert.deepEqual(r(`${WEBSITE.v2}/`), { value: ACTIV8.v2, replaced: true });
    assert.deepEqual(r(' https://www.callmetechie.de/api/v2/licenses '), { value: ACTIV8.v2, replaced: true });
    for (const v of ['http://callmetechie.de/api/v2/licenses', 'https://callmetechie.de/api/v2/other',
      'https://callmetechie.de/api/v2/licenses?x=1', 'https://callmetechie.de:8443/api/v2/licenses',
      'https://lic.callmetechie.de.example/api/v2/licenses']) {
      assert.deepEqual(r(v), { value: v, replaced: false }, v);
    }
  });

  it('own entries are kept with their order; ACTIV.8 takes the place of the website entry', () => {
    assert.deepEqual(licenseDefaults.resolve('GC_LICENSE_SERVER_V2', `${A}/api/v2/licenses,${WEBSITE.v2},${B}/api/v2/licenses`),
      { value: `${A}/api/v2/licenses,${ACTIV8.v2},${B}/api/v2/licenses`, replaced: true });
    assert.deepEqual(licenseDefaults.resolve('GC_LICENSE_JWKS_URL', `${WEBSITE.jwks},${WEBSITE.jwks}`),
      { value: ACTIV8.jwks, replaced: true });
    // the legacy JWKS path on activ8.dev is an own entry: kept, the canonical address replaces the website
    const legacy = 'https://activ8.dev/api/licenses/keys';
    assert.deepEqual(licenseDefaults.resolve('GC_LICENSE_JWKS_URL', `${WEBSITE.jwks},${legacy}`),
      { value: `${ACTIV8.jwks},${legacy}`, replaced: true });
  });

  it('a list without the former address (own licence server, mirror, ACTIV.8) stays exactly as configured', () => {
    const own = `${A}/api/v2/licenses, ${B}/api/v2/licenses`;
    assert.deepEqual(licenseDefaults.resolve('GC_LICENSE_SERVER_V2', own), { value: own, replaced: false });
    for (const v of [ACTIV8.v2, `${ACTIV8.v2},${ACTIV8.v2}`, `${A}/api/v2/licenses,${ACTIV8.v2}`]) {
      assert.deepEqual(licenseDefaults.resolve('GC_LICENSE_SERVER_V2', v), { value: v, replaced: false }, v);
    }
    const c = configWith({ GC_LICENSE_SERVER_V2: own, GC_LICENSE_JWKS_URL: `${A}/keys` });
    assert.equal(c.serverV2, own);
    assert.equal(c.jwksUrl, `${A}/keys`);
    assert.deepEqual(c.replaced, []);
  });

  it('each variable maps the former address of its own purpose only', () => {
    // the website's JWKS address in GC_LICENSE_SERVER_V2 is no former v2 address → unchanged
    assert.deepEqual(licenseDefaults.resolve('GC_LICENSE_SERVER_V2', WEBSITE.jwks), { value: WEBSITE.jwks, replaced: false });
    assert.equal(licenseDefaults.resolve('GC_LICENSE_EOL_URL', WEBSITE.eol).value, ACTIV8.eol);
    assert.throws(() => licenseDefaults.resolve('GC_LICENSE_KEY', 'x'));
  });

  it('every default is https and the issuer stays the string callmetechie.de', () => {
    for (const list of Object.values(NEW_DEFAULTS)) {
      for (const u of v2.urlList(list)) assert.equal(new URL(u).protocol, 'https:', u);
    }
    assert.equal(v2.ISSUER, 'callmetechie.de');
  });
});

describe('the default lists in use', () => {
  const vNew = `${ACTIV8.v2}/validate`;
  const vOld = `${WEBSITE.v2}/validate`;
  const args = () => ({ licenseKey: 'GATE-AAAA-BBBB-CCCC', fingerprint: FP, pluginKeys: [], productSlug: 'gatecontrol' });

  beforeEach(() => {
    config.license.server = NEW_DEFAULTS.GC_LICENSE_SERVER;
    config.license.serverV2 = NEW_DEFAULTS.GC_LICENSE_SERVER_V2;
    config.license.jwksUrl = NEW_DEFAULTS.GC_LICENSE_JWKS_URL;
    config.license.eolUrl = NEW_DEFAULTS.GC_LICENSE_EOL_URL;
    routes = {
      // no EOL published: ACTIV.8 answers 404 ({"released":false}), the release asset is asked as well
      [ACTIV8.eol]: () => ({ status: 404, body: { released: false } }),
      [EOL_ASSET]: () => ({ status: 404 }),
      [ACTIV8.jwks]: () => ({ status: 200, body: { keys: [KEY_A.jwk] } }),
      // would answer — but must never be asked
      [WEBSITE.jwks]: () => ({ status: 200, body: { keys: [KEY_A.jwk] } }),
      [vOld]: () => okV2(),
    };
  });

  it('ACTIV.8 answers → the website is never asked', async () => {
    routes[vNew] = () => okV2();
    const info = await license.validateLicense();
    assert.notEqual(info.plan, 'community');
    assert.deepEqual(urlsCalled('/validate'), [vNew]);
    assert.deepEqual(urlsCalled('/keys'), [ACTIV8.jwks]);
    assert.deepEqual(calls.filter(isWebsite), []);
  });

  it('ACTIV.8 unreachable → no fallback to the website, the result is unreachable', async () => {
    routes[vNew] = () => 'network';
    routes[ACTIV8.jwks] = () => 'timeout';
    const r = await v2.validate(args());
    assert.equal(r.status, 'transient');
    assert.deepEqual(urlsCalled('/validate'), [vNew]);
    assert.deepEqual(calls.filter(isWebsite), []);
  });

  it('403 license_invalid from ACTIV.8 is final', async () => {
    routes[vNew] = () => ({ status: 403, body: { valid: false, error: 'license_invalid' } });
    const r = await v2.validate(args());
    assert.equal(r.status, 'invalid');
    assert.deepEqual(urlsCalled('/validate'), [vNew]);
  });

  it('a key cached earlier (any address) verifies with the ACTIV.8 list without a refetch (same kid)', async () => {
    settings.set('license.v2.jwks', JSON.stringify({ keys: [KEY_A.jwk], fetched_at: Date.now() }));
    assert.equal((await v2.verifyToken(signEd(appClaims()), { fingerprint: FP, kind: 'app' })).ok, true);
    assert.deepEqual(calls, []);
  });

  it('an offline file whose jwks_url names ACTIV.8 is no trust anchor: only the configured list is asked', async () => {
    config.license.jwksUrl = `${A}/api/licenses/keys`;
    routes[`${A}/api/licenses/keys`] = () => ({ status: 200, body: { keys: [KEY_A.jwk] } });
    routes[ACTIV8.jwks] = () => ({ status: 200, body: { keys: [KEY_EVIL.jwk] } });
    const token = (key) => signEd(appClaims({ offline: true, jwks_url: ACTIV8.jwks }), key, { jku: ACTIV8.jwks });
    assert.deepEqual(await v2.verifyToken(token(KEY_EVIL), { fingerprint: FP, kind: 'app' }), { ok: false, reason: 'kid' });
    assert.equal((await v2.verifyToken(token(KEY_A), { fingerprint: FP, kind: 'app' })).ok, true);
    assert.equal(calls.filter((u) => u === ACTIV8.jwks).length, 0);
  });

  it('an offline file whose jwks_url names the website is no trust anchor either', async () => {
    config.license.jwksUrl = `${A}/api/licenses/keys`;
    routes[`${A}/api/licenses/keys`] = () => ({ status: 200, body: { keys: [KEY_A.jwk] } });
    routes[WEBSITE.jwks] = () => ({ status: 200, body: { keys: [KEY_EVIL.jwk] } });
    const t = signEd(appClaims({ offline: true, jwks_url: WEBSITE.jwks }), KEY_EVIL, { jku: WEBSITE.jwks });
    assert.deepEqual(await v2.verifyToken(t, { fingerprint: FP, kind: 'app' }), { ok: false, reason: 'kid' });
    assert.deepEqual(calls.filter(isWebsite), []);
  });
});

describe('v2 validate: fallback to the next address', () => {
  const vA = `${A}/api/v2/licenses/validate`;
  const vB = `${B}/api/v2/licenses/validate`;
  const args = () => ({ licenseKey: 'GATE-AAAA-BBBB-CCCC', fingerprint: FP, pluginKeys: [], productSlug: 'gatecontrol' });

  for (const [label, first] of [
    ['network error', () => 'network'],
    ['timeout', () => 'timeout'],
    ['500', () => ({ status: 500 })],
    ['502', () => ({ status: 502 })],
    ['503', () => ({ status: 503, body: { error: 'unavailable' } })],
  ]) {
    it(`${label} on the first address → the second is asked`, async () => {
      routes[vA] = first;
      routes[vB] = () => okV2();
      const r = await v2.validate(args());
      assert.equal(r.status, 'ok');
      assert.deepEqual(urlsCalled('/validate'), [vA, vB]);
    });
  }

  for (const [label, first, expect] of [
    ['403 license_invalid', () => ({ status: 403, body: { valid: false, error: 'license_invalid', message: 'nope' } }), 'invalid'],
    ['422', () => ({ status: 422, body: { error: 'validation' } }), 'transient'],
    ['429', () => ({ status: 429, body: {}, headers: { 'Retry-After': '120' } }), 'transient'],
    ['404', () => ({ status: 404, body: {} }), 'unavailable'],
    ['malformed 200', () => ({ status: 200, body: { valid: true } }), 'transient'],
  ]) {
    it(`${label} on the first address is final — the second is never asked`, async () => {
      routes[vA] = first;
      routes[vB] = () => okV2();
      const r = await v2.validate(args());
      assert.equal(r.status, expect);
      assert.deepEqual(urlsCalled('/validate'), [vA]);
      if (label === '429') assert.equal(r.retryAfterMs, 120000);
    });
  }

  it('every address down → the answer of the last one', async () => {
    routes[vA] = () => 'network';
    routes[vB] = () => ({ status: 502 });
    const r = await v2.validate(args());
    assert.deepEqual(r, { status: 'transient', reason: 'HTTP 502', http: 502, retryAfterMs: null });
    assert.deepEqual(urlsCalled('/validate'), [vA, vB]);
  });

  it('a single address behaves as before (one request, its answer)', async () => {
    config.license.serverV2 = `${A}/api/v2/licenses/`;
    routes[vA] = () => ({ status: 500 });
    const r = await v2.validate(args());
    assert.equal(r.status, 'transient');
    assert.equal(r.http, 500);
    assert.deepEqual(calls, [vA]);
  });

  it('a 403 on the first address drops the licence in the full flow, the second is never asked', async () => {
    routes[vA] = () => ({ status: 403, body: { valid: false, error: 'license_invalid' } });
    routes[vB] = () => okV2();
    const info = await license.validateLicense();
    assert.equal(info.plan, 'community');
    assert.equal(calls.filter((u) => u === vB).length, 0);
  });
});

describe('v2 deactivate: fallback to the next address', () => {
  const dA = `${A}/api/v2/licenses/deactivate`;
  const dB = `${B}/api/v2/licenses/deactivate`;

  it('network error / 5xx → next address', async () => {
    for (const first of [() => 'network', () => ({ status: 500 })]) {
      calls = [];
      routes[dA] = first;
      routes[dB] = () => ({ status: 200, body: { success: true } });
      assert.deepEqual(await v2.deactivate({ licenseKey: 'K', fingerprint: FP }), { ok: true, status: 200 });
      assert.deepEqual(calls, [dA, dB]);
    }
  });

  it('403 / 422 / 429 are final', async () => {
    for (const status of [403, 422, 429]) {
      calls = [];
      routes[dA] = () => ({ status, body: { success: false } });
      routes[dB] = () => ({ status: 200, body: { success: true } });
      assert.deepEqual(await v2.deactivate({ licenseKey: 'K', fingerprint: FP }), { ok: false, status });
      assert.deepEqual(calls, [dA]);
    }
  });

  it('every address down → not confirmed, never throws', async () => {
    routes[dA] = () => 'network';
    routes[dB] = () => 'timeout';
    assert.deepEqual(await v2.deactivate({ licenseKey: 'K', fingerprint: FP }), { ok: false, status: null });
  });
});

describe('v1 validate: fallback to the next address', () => {
  const v1A = `${A}/api/licenses/validate`;
  const v1B = `${B}/api/licenses/validate`;
  const v1Ok = (body) => ({
    status: 200,
    body: {
      valid: true,
      license: { plan: 'pro', features: { webhooks: true }, expires_at: null, active_activations: 1, max_activations: 2 },
      token: jwt.sign({ plan: 'pro', features: { webhooks: true }, fp: body.hardware_fingerprint, lat: 0 }, V1_SECRET, { algorithm: 'HS256', expiresIn: '7d' }),
    },
  });

  beforeEach(() => {
    config.license.signingKey = V1_SECRET;
    require('fs').rmSync(config.license.tokenPath, { force: true });
    // v2 not deployed → the legacy v1 path
    routes[`${A}/api/v2/licenses/validate`] = () => ({ status: 404, body: {} });
  });

  it('network error / 5xx on the first address → the second is asked', async () => {
    for (const first of [() => 'network', () => ({ status: 500, body: {} })]) {
      license._resetV2ForTest();
      require('fs').rmSync(config.license.tokenPath, { force: true });
      calls = [];
      routes[v1A] = first;
      routes[v1B] = v1Ok;
      const info = await license.validateLicense();
      assert.equal(info.plan, 'pro');
      assert.equal(info.verification, 'legacy');
      assert.deepEqual(calls.filter((u) => u === v1A || u === v1B), [v1A, v1B]);
    }
  });

  it('403 / 429 on the first address are final', async () => {
    for (const status of [403, 429]) {
      license._resetV2ForTest();
      require('fs').rmSync(config.license.tokenPath, { force: true });
      calls = [];
      routes[v1A] = () => ({ status, body: { error: 'license_invalid' } });
      routes[v1B] = v1Ok;
      const info = await license.validateLicense();
      assert.equal(info.plan, 'community');
      assert.equal(calls.filter((u) => u === v1B).length, 0, `no fallback on ${status}`);
    }
  });
});

describe('v1 token: only a verified token is written to disk', () => {
  const v1A = `${A}/api/licenses/validate`;
  const fs = require('fs');
  const answer = (token) => () => ({
    status: 200,
    body: {
      valid: true,
      license: { plan: 'pro', features: { webhooks: true }, expires_at: null, active_activations: 1, max_activations: 2 },
      token,
    },
  });
  const sign = (claims, secret = V1_SECRET, opts = {}) => jwt.sign({ plan: 'pro', features: { webhooks: true }, lat: 0, ...claims }, secret, { algorithm: 'HS256', expiresIn: '7d', ...opts });

  beforeEach(() => {
    config.license.server = v1A;
    config.license.signingKey = V1_SECRET;
    fs.rmSync(config.license.tokenPath, { force: true });
    routes[`${A}/api/v2/licenses/validate`] = () => ({ status: 404, body: {} });
  });

  it('a token that verifies for this install is stored (unchanged behaviour)', async () => {
    const token = sign({ fp: FP });
    routes[v1A] = answer(token);
    const info = await license.validateLicense();
    assert.equal(info.plan, 'pro');
    // the verified claims, signed again with the same key: equivalent to the token received
    const stored = fs.readFileSync(config.license.tokenPath, 'utf8');
    assert.deepEqual(jwt.verify(stored, V1_SECRET, { algorithms: ['HS256'] }), jwt.verify(token, V1_SECRET, { algorithms: ['HS256'] }));
    assert.equal(jwt.decode(stored, { complete: true }).header.alg, 'HS256');
    // and a restart uses it as the cached token, without asking the licence server
    license._resetV2ForTest();
    calls = [];
    assert.equal((await license.validateLicense()).plan, 'pro');
    assert.equal(calls.filter((u) => u === v1A).length, 0);
  });

  for (const [label, token] of [
    ['signed with another key', () => sign({ fp: FP }, 'forged-secret')],
    ['bound to another install', () => sign({ fp: 'f'.repeat(64) })],
    ['alg none', () => jwt.sign({ plan: 'pro', fp: FP }, null, { algorithm: 'none' })],
    ['expired', () => sign({ fp: FP }, V1_SECRET, { expiresIn: -10 })],
    ['not a token', () => 'not-a-jwt'],
    ['missing', () => undefined],
  ]) {
    it(`a token ${label} is not written`, async () => {
      routes[v1A] = answer(token());
      await license.validateLicense();
      assert.equal(fs.existsSync(config.license.tokenPath), false);
    });
  }
});

describe('JWKS: addresses, cache by kid', () => {
  const kA = `${A}/api/licenses/keys`;
  const kB = `${B}/api/licenses/keys`;

  it('network error / 5xx on the first JWKS address → the second', async () => {
    for (const first of [() => 'network', () => ({ status: 503 })]) {
      license._resetV2ForTest();
      calls = [];
      routes[kA] = first;
      routes[kB] = () => ({ status: 200, body: { keys: [KEY_A.jwk] } });
      const r = await v2.verifyToken(signEd(appClaims()), { fingerprint: FP, kind: 'app' });
      assert.equal(r.ok, true);
      assert.deepEqual(calls, [kA, kB]);
    }
  });

  it('a 4xx of the first JWKS address is final', async () => {
    routes[kA] = () => ({ status: 404 });
    routes[kB] = () => ({ status: 200, body: { keys: [KEY_A.jwk] } });
    const r = await v2.verifyToken(signEd(appClaims()), { fingerprint: FP, kind: 'app' });
    assert.deepEqual(r, { ok: false, reason: 'kid' });
    assert.deepEqual(calls, [kA]);
  });

  it('keys are cached by kid, not by address: another address list needs no refetch', async () => {
    assert.equal((await v2.verifyToken(signEd(appClaims()), { fingerprint: FP, kind: 'app' })).ok, true);
    assert.equal(calls.length, 1);
    // the addresses change (e.g. a new first entry) — the known kid still verifies from the cache
    config.license.jwksUrl = `${EVIL}/keys,${A}/api/licenses/keys`;
    calls = [];
    assert.equal((await v2.verifyToken(signEd(appClaims()), { fingerprint: FP, kind: 'app' })).ok, true);
    assert.deepEqual(calls, []);
  });

  it('unknown kid → one refetch (all addresses count as one), then not again within the hour', async () => {
    settings.set('license.v2.jwks', JSON.stringify({ keys: [KEY_A.jwk], fetched_at: Date.now() - 2 * 3600 * 1000 }));
    routes[kA] = () => 'network';
    routes[kB] = () => ({ status: 200, body: { keys: [KEY_A.jwk, KEY_B.jwk] } });
    assert.equal((await v2.verifyToken(signEd(appClaims(), KEY_B), { fingerprint: FP, kind: 'app' })).ok, true);
    assert.deepEqual(calls, [kA, kB]);
    calls = [];
    const r = await v2.verifyToken(signEd(appClaims(), KEY_EVIL), { fingerprint: FP, kind: 'app' });
    assert.deepEqual(r, { ok: false, reason: 'kid' });
    assert.deepEqual(calls, []);
    // both keys stay usable
    assert.equal((await v2.verifyToken(signEd(appClaims(), KEY_A), { fingerprint: FP, kind: 'app' })).ok, true);
  });
});

describe('issuer is fixed', () => {
  it('ISSUER is callmetechie.de', () => {
    assert.equal(v2.ISSUER, 'callmetechie.de');
  });

  it('is not derived from the host of the configured addresses', async () => {
    config.license.serverV2 = 'https://other-license-host.test/api/v2/licenses';
    config.license.jwksUrl = 'https://other-license-host.test/keys';
    routes['https://other-license-host.test/keys'] = () => ({ status: 200, body: { keys: [KEY_A.jwk] } });
    const opts = { fingerprint: FP, kind: 'app' };
    assert.equal((await v2.verifyToken(signEd(appClaims()), opts)).ok, true);
    assert.deepEqual(await v2.verifyToken(signEd(appClaims({ iss: 'other-license-host.test' })), opts), { ok: false, reason: 'iss' });
    assert.deepEqual(await v2.verifyToken(signEd(appClaims({ iss: 'https://other-license-host.test' })), opts), { ok: false, reason: 'iss' });
  });
});

describe('a jwks_url inside a token or an offline activation file is no trust anchor', () => {
  it('jku / jwks_url in the token header or payload is never fetched', async () => {
    routes[`${EVIL}/keys`] = () => ({ status: 200, body: { keys: [KEY_EVIL.jwk] } });
    const token = signEd(appClaims({ jwks_url: `${EVIL}/keys` }), KEY_EVIL, { jku: `${EVIL}/keys`, jwks_url: `${EVIL}/keys` });
    const r = await v2.verifyToken(token, { fingerprint: FP, kind: 'app' });
    assert.deepEqual(r, { ok: false, reason: 'kid' });
    assert.equal(calls.filter(isEvil).length, 0);
  });

  it('the token of an offline activation file verifies only against the cached / configured keys', async () => {
    routes[`${EVIL}/keys`] = () => ({ status: 200, body: { keys: [KEY_EVIL.jwk] } });
    const doc = (key) => ({
      format: 'license-activation', version: 1, product: 'gatecontrol', installation_id: FP,
      kid: key.kid, jwks_url: `${EVIL}/keys`,
      token: signEd(appClaims({ offline: true, exp: now() + 10 * 365 * 86400 }), key),
    });
    // signed by a key only the file's jwks_url knows → rejected, that address never asked
    const forged = doc(KEY_EVIL);
    assert.deepEqual(await v2.verifyToken(forged.token, { fingerprint: FP, kind: 'app' }), { ok: false, reason: 'kid' });
    // signed by the licence server's key → accepted from the configured JWKS, the jwks_url is ignored
    const genuine = doc(KEY_A);
    assert.equal((await v2.verifyToken(genuine.token, { fingerprint: FP, kind: 'app' })).ok, true);
    assert.equal(calls.filter(isEvil).length, 0);
    // with pinned keys the network is not asked at all
    license._resetV2ForTest();
    calls = [];
    config.license.pubkeys = JSON.stringify({ keys: [KEY_A.jwk] });
    assert.equal((await v2.verifyToken(genuine.token, { fingerprint: FP, kind: 'app' })).ok, true);
    assert.deepEqual(await v2.verifyToken(forged.token, { fingerprint: FP, kind: 'app' }), { ok: false, reason: 'kid' });
    assert.deepEqual(calls, []);
  });
});

describe('compatibility: tokens in the format of the new licence server', () => {
  // Fixture built here (no code of that repo imported): the header is
  // {"typ":"JWT","alg":"EdDSA","kid":…} with "/" escaped as "\/" (PHP
  // json_encode compatible), kid "YYYYMMDD-<8 hex>", JWKS entries with
  // use "sig" and alg "EdDSA", claims iss/sub/pid/kind/plan(/features) + fp,
  // iat, exp, lat, upd, maj; offline activation tokens add offline: true.
  const KID = '20261202-0a1b2c3d';
  const KEY = keypair(KID);
  const seg = (v) => Buffer.from(JSON.stringify(v).replace(/\//g, '\\/')).toString('base64url');
  function signLikeServer(payload) {
    const input = `${seg({ typ: 'JWT', alg: 'EdDSA', kid: KID })}.${seg(payload)}`;
    return `${input}.${crypto.sign(null, Buffer.from(input), KEY.privateKey).toString('base64url')}`;
  }
  const base = () => ({ iss: 'callmetechie.de', sub: '42', pid: 'gatecontrol', kind: 'app', plan: 'lifetime' });
  const times = (over = {}) => ({ fp: FP, iat: now(), exp: now() + 7 * 86400, lat: 0, upd: now() + 365 * 86400, maj: 1, ...over });

  beforeEach(() => {
    routes[`${A}/api/licenses/keys`] = () => ({ status: 200, body: { keys: [KEY.jwk] } });
  });

  it('app token (features with a slash in a value) verifies', async () => {
    const t = signLikeServer({ ...base(), features: { webhooks: true, max_peers: -1, note: 'a/b' }, ...times() });
    const r = await v2.verifyToken(t, { fingerprint: FP, kind: 'app' });
    assert.equal(r.ok, true);
    assert.equal(r.payload.features.note, 'a/b');
    assert.equal(r.payload.maj, 1);
  });

  it('plugin token (no features, tier and seats) verifies', async () => {
    const t = signLikeServer({ ...base(), pid: 'gatecontrol-drive', kind: 'plugin', plan: 'drive-family', tier: 'family', seats: 5, ...times() });
    const r = await v2.verifyToken(t, { fingerprint: FP, kind: 'plugin' });
    assert.equal(r.ok, true);
    assert.equal(r.payload.seats, 5);
  });

  it('offline activation token verifies; wrong fp / kind / issuer do not', async () => {
    const t = signLikeServer({ ...base(), features: { webhooks: true }, offline: true, ...times({ exp: now() + 100 * 365 * 86400 }) });
    assert.equal((await v2.verifyToken(t, { fingerprint: FP, kind: 'app' })).ok, true);
    assert.deepEqual(await v2.verifyToken(t, { fingerprint: 'x'.repeat(64), kind: 'app' }), { ok: false, reason: 'fp' });
    assert.deepEqual(await v2.verifyToken(t, { fingerprint: FP, kind: 'plugin' }), { ok: false, reason: 'kind' });
    const other = signLikeServer({ ...base(), iss: 'license.example.test', features: {}, ...times() });
    assert.deepEqual(await v2.verifyToken(other, { fingerprint: FP, kind: 'app' }), { ok: false, reason: 'iss' });
  });
});
