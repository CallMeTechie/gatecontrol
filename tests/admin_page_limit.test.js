'use strict';

// The pages of the administration have a budget of their own per account: polling tabs do not take them away, and whoever is
// not signed in still gets to the login.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { setup, teardown, getAgent } = require('./helpers/setup');

describe('pages of the administration', () => {
  let app;
  before(async () => { app = (await setup()).app; require('../config/default').auth.rateLimitApi = 2; }); // 20 for a session
  after(() => teardown());

  it('come although the API budget is used up; their own ends in a sentence, not in JSON', async () => {
    const agent = getAgent();
    let api;
    for (let i = 0; i < 40 && api !== 429; i++) api = (await agent.get('/api/v1/settings/profile')).status;
    assert.equal(api, 429);
    assert.equal((await agent.get('/dashboard')).status, 200);
    let page;
    for (let i = 0; i < 40 && page?.status !== 429; i++) page = await agent.get('/dashboard');
    assert.equal(page.status, 429);
    assert.match(page.headers['content-type'], /^text\/plain/);
    assert.match(page.text, /\s/);
    for (let i = 0; i < 30; i++) assert.equal((await supertest(app).get('/dashboard')).headers.location, '/login');
  });
});
