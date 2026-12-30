'use strict';

// The brakes of the KI-Assistent (stop everything, stop, end, reject, take back) work although the general budget of
// the address is used up, e.g. by dashboards that stay open (middleware/rateLimit.js).

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setup, teardown, getCsrf } = require('./helpers/setup');

const P = '/api/v1/assistant/plans';
let agent;
const post = (u, b) => agent.post(u).set('X-CSRF-Token', getCsrf()).send(b || {});

describe('the budget of the assistant', () => {
  before(async () => {
    ({ agent } = await setup());
    require('../config/default').auth.rateLimitApi = 3; // signed in: 30 per 15 minutes
  });
  after(teardown);

  it('the general budget is used up: nothing else goes, the brakes and the plans do', async () => {
    let status = 200;
    for (let i = 0; i < 60 && status !== 429; i++) status = (await agent.get('/api/v1/dashboard/stats')).status;
    assert.equal(status, 429, 'the general budget ends');
    for (const what of ['undo', 'finish', 'reject', 'stop']) assert.equal((await post(`${P}/plan_000000000000000000000000/${what}`)).status, 404, what);
    assert.equal((await agent.get(`${P}/settings`)).status, 200, 'what the button stands in');
    assert.equal((await post(`${P}/stop-all`)).status, 200);
    assert.equal((await agent.get('/api/v1/dashboard/stats')).status, 429);
  });

  it('the plans have a limit of their own, and even then the brakes work', async () => {
    let status = 200;
    for (let i = 0; i < 60 && status !== 429; i++) status = (await agent.get(`${P}/settings`)).status;
    assert.equal(status, 429);
    assert.equal((await post(`${P}/stop-all`)).status, 200);
  });

  it('the brakes are not without a limit', async () => {
    let status = 200;
    for (let i = 0; i < 300 && status !== 429; i++) status = (await post(`${P}/stop-all`)).status;
    assert.equal(status, 429);
  });
});
