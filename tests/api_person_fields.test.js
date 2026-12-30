'use strict';

// Endpoints that let a token in, but tell it less than a signed-in administrator — what tests/api_access.test.js cannot
// see, because both get in: the names of children, the support bundles of a device, the person behind a security check.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { setup, teardown } = require('./helpers/setup');

let app, agent, csrf, token;
before(async () => {
  ({ app, agent, csrfToken: csrf } = await setup());
  const raw = require('../src/services/tokens').create({ name: 'all', scopes: ['full-access'] }).rawToken;
  token = (path) => supertest(app).get(path).set('Authorization', `Bearer ${raw}`);
  await agent.post('/api/v1/peers').set('X-CSRF-Token', csrf).send({ name: 'laptop' }).expect(201);
});
after(() => teardown());

/** What a service was asked with, by both kinds of callers. */
async function askedBoth(t, service, method, path) {
  const seen = [];
  t.mock.method(service, method, async (opts) => { seen.push(opts); return {}; });
  await agent.get(path).expect(200);
  await token(path).expect(200);
  return seen;
}

describe('a token is told less than the signed-in administrator', () => {
  it('support bundles in the list of devices', async () => {
    const mine = (await agent.get('/api/v1/peers').expect(200)).body.peers;
    const its = (await token('/api/v1/peers').expect(200)).body.peers;
    assert.equal(mine[0].support_bundles_total, 0);
    assert.equal(its.length, mine.length);
    assert.ok(!('support_bundles_total' in its[0]) && !('support_bundles_unviewed' in its[0]));
  });

  it('names of children in the problems of the dashboard', async (t) => {
    const [mine, its] = await askedBoth(t, require('../src/services/dashboardProblems'), 'list', '/api/v1/dashboard/problems');
    assert.equal(mine.people, true);
    assert.equal(its.people, false);
  });

  it('names and the person in the security check', async (t) => {
    const [mine, its] = await askedBoth(t, require('../src/services/securityCheck'), 'runCheck', '/api/v1/security/check');
    assert.equal(mine.people, true);
    assert.ok(mine.userId > 0);
    assert.deepEqual(its, { userId: null, people: false });
  });

  it('the person in the security summary', async (t) => {
    const [mine, its] = await askedBoth(t, require('../src/services/dashboardSecurity'), 'summary', '/api/v1/dashboard/security-summary');
    assert.ok(mine.userId > 0);
    assert.equal(its.userId, null);
  });
});

describe('requireAdminSession on its own (no requireAuth before it)', () => {
  const { requireAdminSession } = require('../src/middleware/auth');
  const run = (req) => {
    const out = { status: 200, next: false };
    const res = { status(s) { out.status = s; return this; }, json(b) { out.body = b; return this; } };
    requireAdminSession(req, res, () => { out.next = true; });
    return out;
  };
  it('refuses nobody with 401 and a token with 403', () => {
    assert.equal(run({}).status, 401);
    assert.equal(run({ session: {} }).status, 401);
    assert.equal(run({ tokenAuth: true, session: { userId: 1 } }).status, 403);
    assert.equal(run({ session: { userId: 999999 } }).status, 403);
    assert.ok(run({ session: { userId: 1 } }).next);
  });
});
