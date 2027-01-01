'use strict';

// A world for the access for Claude Code (docs/feature-mcp.md): people with passkeys that count, two computers in the
// VPN, and functions of its own in the catalogue that write down what they did.

const supertest = require('supertest');
const argon2 = require('argon2');
const { setup, teardown } = require('./setup');
const { SoftAuthenticator } = require('./softWebauthn');

const PASSWORD = 'OtherPass123!';
const B = '/api/v1/mcp';

async function world() {
  const { app } = await setup();
  const db = require('../../src/db/connection').getDb();
  const mcp = require('../../src/services/mcp');
  const store = require('../../src/services/mcp/store');
  const requests = require('../../src/services/mcp/requests');
  const functions = require('../../src/services/mcp/functions');
  const { McpError } = require('../../src/services/mcp/errors');
  const tokens = require('../../src/services/tokens');

  const peer = (name, ip, owner = null) => {
    const id = Number(db.prepare('INSERT INTO peers (name, public_key, allowed_ips, enabled, user_id) VALUES (?, ?, ?, 1, ?)').run(name, `pk-${name}`, `${ip}/32`, owner).lastInsertRowid);
    tokens.create({ name: `agent ${name}`, scopes: ['client'], peerId: id });
    return id;
  };

  /** A signed-in person. from: the address the browser comes from. */
  async function person(username, { role = 'admin', passkey = true } = {}) {
    const id = Number(db.prepare('INSERT INTO users (username, display_name, password_hash, role, self_service_enabled) VALUES (?, ?, ?, ?, 1)')
      .run(username, `Name ${username}`, await argon2.hash(PASSWORD, require('../../src/utils/argon2Options')), role).lastInsertRowid);
    const a = supertest.agent(app);
    const csrf0 = (await a.get('/login')).text.match(/name="_csrf"\s+value="([^"]+)"/)[1];
    await a.post('/login').type('form').send({ username, password: PASSWORD, _csrf: csrf0 }).expect(302);
    const csrf = (await a.get('/profile')).text.match(/csrfToken:\s*'([^']+)'/)[1];
    const send = (method) => (path, body = {}, from = '203.0.113.9') => a[method](path).set('X-CSRF-Token', csrf).set('X-Forwarded-For', from).send(body);
    const who = { id, username, key: new SoftAuthenticator(), post: send('post'), raw: (path, buf) => a.post(path).set('X-CSRF-Token', csrf).set('Content-Type', 'application/octet-stream').send(buf), put: send('put'), patch: send('patch'), del: send('delete'), get: (path, from = '203.0.113.9') => a.get(path).set('X-Forwarded-For', from) };
    if (passkey) {
      const o = (await who.post('/api/v1/profile/passkeys/register/options', { confirm: { password: PASSWORD } }).expect(200)).body.data;
      const { response } = who.key.create(o);
      await who.post('/api/v1/profile/passkeys/register', { name: 'Handy', response, confirm: { password: PASSWORD } }).expect(200);
      db.prepare("UPDATE admin_passkeys SET created_at = datetime('now', '-8 days') WHERE user_id = ?").run(id);
    }
    /** begin + do: the request `method path` with a passkey for what `confirmPath` began with the same body */
    who.confirmed = async (method, path, confirmPath, body, from) => {
      const c = (await who.post(confirmPath, body, from).expect(200)).body;
      return who[method](path, { ...body, confirmation: { passkey: who.key.get(c.passkeyOptions) } }, from);
    };
    return who;
  }

  // ─── Functions ───
  const place = { a: 1, b: 1 };
  const done = [];
  const hooks = {};
  const fn = (id, extra = {}) => ({
    id, effect: 'change', area: 'devices', always: false,
    prepare: async (p) => {
      if (hooks.prepare) await hooks.prepare(p);
      if (!p || !Object.hasOwn(place, p.at) || Object.keys(p).some((k) => !['at', 'to'].includes(k))) throw new McpError('params', { field: 'at' });
      return { params: { at: p.at, to: p.to }, target: `place:${p.at}`, before: { is: place[p.at] }, texts: { title: { key: 'x', params: { at: p.at } }, lines: [], warnings: [] } };
    },
    apply: async (p) => { if (hooks.apply) await hooks.apply(p); place[p.at] = p.to; done.push([id, p.at, p.to]); return { ok: 1 }; },
    ...extra,
  });
  functions._setForTest([fn('set'), fn('vpn', { effect: 'vpn_own' }), fn('open', { effect: 'outward' }), fn('people', { effect: 'identity' }), fn('mail', { effect: 'personal' }),
    fn('own_limits', { locked: true }), fn('secret', { secret: true }), fn('fixed', { always: undefined })]);

  let keys = 0;
  const w = {
    app, db, mcp, store, requests, functions, place, done, hooks, B, peer, person, teardown,
    async access(who, peerId, account = 'demo', areas) {
      const body = { peerId, account, ...(areas ? { areas } : {}) };
      return (await (await who.confirmed('post', `${B}/accesses`, `${B}/accesses/confirm`, body))).body.access;
    },
    propose: (access, steps, extra = {}) => mcp.propose(access.id, { steps: steps.map(([f, at, to]) => ({ function: f, params: { at, to } })), request_key: `key-${String(++keys).padStart(8, '0')}`, ...extra }),
    approve: (who, r, from) => who.confirmed('post', `${B}/requests/${r.id}/approve`, `${B}/requests/${r.id}/confirm`, { digest: r.digest }, from),
    async rest(id) { await requests._idle(); return store.request(id); },
    reset() { place.a = 1; place.b = 1; done.length = 0; for (const k of Object.keys(hooks)) delete hooks[k]; db.prepare('DELETE FROM mcp_requests').run(); },
  };
  return w;
}

module.exports = { world, PASSWORD };
