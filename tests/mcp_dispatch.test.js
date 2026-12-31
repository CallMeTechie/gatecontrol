'use strict';

// services/mcp/dispatch.js: Claude Code gets to the real handler with the rights of its person and to nothing else, and
// what is locked is locked a second time in the handlers — asked here past the catalogue.

const { endpointsOf } = require('./helpers/routerMounts'); // before the routers
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, teardown } = require('./helpers/setup');

let db, dispatch, who, member, app;
before(async () => {
  ({ app } = await setup());
  db = require('../src/db/connection').getDb();
  dispatch = require('../src/services/mcp/dispatch');
  who = { accessId: 1, userId: db.prepare("SELECT id FROM users WHERE role = 'admin'").get().id };
  member = Number(db.prepare("INSERT INTO users (username, password_hash, role, enabled, self_service_enabled) VALUES ('mitglied', '!', 'user', 1, 1)").run().lastInsertRowid);
});
after(() => teardown());

describe('the dispatcher', () => {
  it('reaches the real endpoint without session, token or network', async () => {
    const r = await dispatch.call('GET /peers', { query: { limit: 5 } }, who);
    assert.deepEqual([r.status, r.body.ok, r.body.limit], [200, true, 5]);
    assert.equal((await dispatch.call('GET /users', {}, who)).body.current_user_id, who.userId);
    assert.equal((await dispatch.call('GET /peers/:id', { params: { id: 99999 } }, who)).status, 404);
  });

  it('has the rights its person has now, not more', async () => {
    for (const userId of [member, 999999, null]) for (const route of ['GET /peers', 'GET /users', 'GET /settings/backup/targets']) assert.ok([401, 403].includes((await dispatch.call(route, {}, { accessId: 1, userId })).status), `${userId} ${route}`);
    db.prepare("UPDATE users SET enabled = 0 WHERE id = ?").run(who.userId);
    try { assert.equal((await dispatch.call('GET /peers', {}, who)).status, 403); } finally { db.prepare('UPDATE users SET enabled = 1 WHERE id = ?').run(who.userId); }
  });

  it('a value never becomes a path', async () => {
    assert.equal(dispatch.urlOf('GET /peers/:id/keys', { id: 'a b?x=1#y%2f' }), '/api/v1/peers/a%20b%3Fx%3D1%23y%252f/keys');
    for (const id of ['../users', 'a/b', '..', '.', '', 'a\\b', 'a\u0000', null, undefined, {}, ['x'], 'x'.repeat(201)]) assert.throws(() => dispatch.urlOf('GET /peers/:id', { id }), { code: 'params' }, String(id));
  });

  it('what is locked is refused by the handlers too, and nobody it is but Claude', async () => {
    const { exceptionOf } = require('../src/services/mcp/catalog/exceptions');
    const { endpoints } = require('./fixtures/api-access.json');
    // the routers themselves too: the fixture may be behind
    const locked = [...new Set([...Object.keys(endpoints), ...endpointsOf(require('../src/routes/api'))])].filter((e) => (exceptionOf(e) || {}).locked);
    assert.ok(locked.length > 120, `${locked.length}`);
    assert.ok(locked.some((e) => e.includes('/linux-pairing/')));
    for (const e of locked) {
      const params = Object.fromEntries([...e.matchAll(/:(\w+)/g)].map((m) => [m[1], '1']));
      const r = await dispatch.call(e, { params, body: {} }, who);
      assert.ok([401, 403].includes(r.status), `${e} → ${r.status} ${JSON.stringify(r.body)}`);
    }
  });

  it('an outside request cannot say it is Claude', async () => {
    const supertest = require('supertest');
    const r = await supertest(app).get('/api/v1/peers').set('X-Principal', 'claude').set('kind', 'claude').query({ kind: 'claude', userId: 1 });
    assert.equal(r.status, 401);
    const uses = [];
    (function walk(dir) {
      for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
        if (f.isDirectory()) walk(path.join(dir, f.name));
        else if (f.name.endsWith('.js') && fs.readFileSync(path.join(dir, f.name), 'utf8').includes('actAsClaude')) uses.push(path.relative(path.join(__dirname, '..', 'src'), path.join(dir, f.name)));
      }
    }(path.join(__dirname, '..', 'src')));
    assert.deepEqual(uses.sort(), ['services/mcp/dispatch.js', 'utils/principal.js']);
  });

  it('an endless answer ends', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { Router } = require('express');
    const api = require('../src/routes/api');
    api.use('/probe-endless', new Router().get('/', (req, res) => { res.write('data: 1\n\n'); }));
    let through = 0;
    await dispatch.call('GET /peers', {}, who, () => { through += 1; });
    assert.equal(through, 1);
    const p = dispatch.call('GET /probe-endless', {}, who, () => { through += 1; });
    const seen = assert.rejects(p, { code: 'timeout' });
    await new Promise((ok) => { setImmediate(() => setImmediate(ok)); });
    t.mock.timers.tick(dispatch.TIMEOUT_MS + 1);
    await seen;
    assert.equal(through, 1, 'nobody waits any more, but it is not through');
  });
});
