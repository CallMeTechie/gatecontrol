'use strict';

// routes/api/settings/backup.js has a guard of its own (requireAdminSession). For an API token the list in
// settings/index.js answers first, so nothing noticed when the guard itself was gone: here it stands alone.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { rateLimit } = require('express-rate-limit');
const supertest = require('supertest');
const { setup, teardown } = require('./helpers/setup');

let ask, admin, member;
before(async () => {
  await setup();
  const db = require('../src/db/connection').getDb();
  admin = db.prepare("SELECT id FROM users WHERE role = 'admin'").get().id;
  member = Number(db.prepare("INSERT INTO users (username, password_hash, role, enabled) VALUES ('mitglied', '!', 'user', 1)").run().lastInsertRowid);
  const router = require('../src/routes/api/settings/backup');
  ask = (caller) => {
    const app = express();
    app.use(rateLimit({ windowMs: 60_000, limit: 1000 }));
    app.use((req, res, next) => { Object.assign(req, { t: (k) => k }, caller); next(); });
    app.use(router);
    return supertest(app).get('/backup/pre-migration');
  };
});
after(() => teardown());

describe('requireAdminSession of the backups, without anything before it', () => {
  it('refuses nobody, a token (also beside a session) and a caller that is neither', async () => {
    for (const caller of [{}, { session: {} }, { tokenAuth: true, tokenScopes: ['full-access'] }, { tokenAuth: true, session: { userId: admin } }]) {
      const r = await ask(caller);
      assert.deepEqual([r.status, r.body.code], [403, 'SESSION_REQUIRED'], JSON.stringify(caller));
    }
  });
  it('refuses a member and an account that is gone, lets an administrator in', async () => {
    for (const userId of [member, 999999]) assert.deepEqual([(await ask({ session: { userId } })).body.code], ['ADMIN_REQUIRED']);
    assert.equal((await ask({ session: { userId: admin } })).status, 200);
  });
});
