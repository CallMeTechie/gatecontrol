'use strict';

// Why an access is refused, as a fixed `code` beside the text (docs/feature-device-access.md, „Ablehnungen“): the apps stop for good only on
// codes they know. Status and `error` stay what they were — installed apps read those. Nobody without a valid token learns more than
// „unauthorized“: unknown, run out and revoked look the same.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const supertest = require('supertest');
const { setup, teardown } = require('./helpers/setup');

let app, db, tokens;
const ask = (path, token, h = {}) => supertest(app).get(path).set({ ...(token ? { 'X-API-Token': token } : {}), ...h });
function token({ scopes = ['client'], user = null, peer = null, expires = null } = {}) {
  const raw = 'gc_' + crypto.randomBytes(48).toString('hex');
  db.prepare('INSERT INTO api_tokens (name, token_hash, scopes, user_id, peer_id, expires_at) VALUES (?, ?, ?, ?, ?, ?)').run('t', tokens.hashToken(raw), JSON.stringify(scopes), user, peer, expires);
  return raw;
}
const is = (r, status, error, code) => { assert.equal(r.status, status); assert.deepEqual(r.body, { ok: false, error, code }); };

before(async () => {
  ({ app } = await setup());
  db = require('../src/db/connection').getDb();
  tokens = require('../src/services/tokens');
});
after(() => teardown());

test('without a valid token the answer is always the same', async () => {
  const off = db.prepare("INSERT INTO users (username, password_hash, role, enabled) VALUES ('aus', 'x', 'user', 0)").run().lastInsertRowid;
  const old = token({ expires: '2020-01-01T00:00:00Z', user: off });
  for (const p of ['/api/v1/peers', '/api/v1/client/permissions']) for (const t of [null, 'gc_unbekannt', old]) is(await ask(p, t), 401, 'Unauthorized', 'unauthorized');
  // only the token itself leads to the state of the account; an app keeps its own answer (services/deviceAccess.js)
  const valid = token({ user: off, scopes: ['full-access'] });
  is(await ask('/api/v1/peers', valid), 403, 'User account is disabled', 'account_disabled');
  const r = await ask('/api/v1/client/permissions', valid);
  assert.equal(r.status, 503);
  assert.equal(r.body.code, 'account_disabled');
});

test('a token that may not: scope, peer', async () => {
  const t = token();
  is(await ask('/api/v1/peers', t), 403, 'Token does not have permission for this resource', 'scope_required');
  is(await ask('/api/v1/client/config?peerId=1', t), 403, 'Token is not bound to a peer. Register first.', 'not_registered');
  const peer = db.prepare("INSERT INTO peers (name, public_key, allowed_ips, enabled) VALUES ('p', 'pk-p', '10.8.0.77/32', 1)").run().lastInsertRowid;
  is(await ask('/api/v1/client/config?peerId=99999', token({ peer })), 403, 'Token is not authorized for this peer', 'wrong_peer');
});

test('the binding to a machine', () => {
  const { verifyMachineBinding } = require('../src/routes/api/client/helpers');
  const was = tokens.machineBindingState;
  tokens.machineBindingState = () => ({ licensed: true, mode: 'global' });
  try {
    const id = db.prepare('SELECT id FROM api_tokens WHERE token_hash = ?').get(tokens.hashToken(token())).id;
    const got = (fp) => {
      const out = {};
      verifyMachineBinding({ tokenAuth: true, tokenId: id, headers: fp ? { 'x-machine-fingerprint': fp } : {} }, { status(s) { out.status = s; return this; }, json(b) { Object.assign(out, b); } });
      return [out.status, out.error, out.code];
    };
    assert.deepEqual(got(null), [403, 'Machine fingerprint required', 'fingerprint_required']);
    got('a'.repeat(64));
    assert.deepEqual(got('kurz'), [400, 'Invalid machine fingerprint format', 'fingerprint_invalid']);
    assert.deepEqual(got('b'.repeat(64)), [403, 'Token is bound to a different machine', 'binding']);
  } finally { tokens.machineBindingState = was; }
});

test('the admin part', () => {
  const auth = require('../src/middleware/auth');
  const got = (fn, req) => { const out = {}; fn(req, { status(s) { out.status = s; return this; }, json(b) { Object.assign(out, b); } }, () => { out.next = true; }); return [out.status, out.error, out.code]; };
  assert.deepEqual(got(auth.requireAdminSession, { tokenAuth: true, tokenId: 1 }), [403, 'Session authentication required', 'session_required']);
  assert.deepEqual(got(auth.requireAdminSession, {}), [401, 'Unauthorized', 'unauthorized']);
  assert.deepEqual(got(auth.requireAdmin, { path: '/peers', session: { userId: 99999 } }), [403, 'Admin role required', 'admin_required']);
});

test('a page without a text for a code says the general one, never the key', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const nodes = {};
  const node = (id) => (nodes[id] ||= { on: {}, classList: { toggle() {} }, addEventListener(t, f) { this.on[t] = f; }, querySelector: () => null, value: '', textContent: '', hidden: true });
  const document = { getElementById: node, addEventListener() {} };
  const window = { GC: { t: { 'gwp.ssh.err.generic': 'Das hat nicht geklappt.', 'gwp.ssh.err.no_key': 'Kein Schlüssel.' } } };
  let code;
  const fetch = async () => ({ ok: false, json: async () => ({ ok: false, error: 'Unauthorized', code }) });
  node('gwiz-i18n').textContent = '{}';
  new Function('document', 'window', 'fetch', fs.readFileSync(path.join(__dirname, '../public/js/gateway-ssh-choice.js'), 'utf8'))(document, window, fetch);
  for (const [c, text] of [['unauthorized', 'Das hat nicht geklappt.'], [undefined, 'Das hat nicht geklappt.'], ['no_key', 'Kein Schlüssel.']]) {
    code = c;
    nodes['gwz-sshc-generate'].on.click();
    await new Promise((r) => { setTimeout(r, 20); });
    assert.equal(nodes['gwz-sshc-err'].textContent, text);
  }
});
