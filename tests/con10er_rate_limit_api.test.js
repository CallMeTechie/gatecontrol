'use strict';

// Rate limits of the CON10ER integration API (contract §11): per installation
// after authentication, per IP and strict for requests without a valid token.

const crypto = require('node:crypto');
process.env.GC_ENCRYPTION_KEY = process.env.GC_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');
process.env.GC_SECRET = process.env.GC_SECRET || crypto.randomBytes(32).toString('hex');

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { setup, teardown, getAgent } = require('./helpers/setup');

const BASE = '/api/v1/integrations/con10er';
const INST_A = '11111111-2222-4333-8444-555555555555';
const INST_B = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
let http, cfg, tokA, tokA2, tokB;

before(async () => {
  await setup();
  http = supertest(getAgent().app);
  cfg = require('../config/default').auth;
  const tokens = require('../src/services/tokens');
  const mk = (n) => tokens.create({ name: n, scopes: ['integration'] }, '127.0.0.1').rawToken;
  tokA = mk('a'); tokA2 = mk('a2'); tokB = mk('b');
  for (const [t, id] of [[tokA, INST_A], [tokA2, INST_A], [tokB, INST_B]]) {
    const r = await http.post(BASE + '/register').set('Authorization', 'Bearer ' + t).send({ installation_id: id });
    assert.equal(r.status, 200);
  }
});
after(teardown);

const get = (tok, inst, ip) => {
  let r = http.get(BASE + '/gateways').set('X-Forwarded-For', ip || '198.51.100.1');
  if (tok) r = r.set('Authorization', 'Bearer ' + tok);
  if (inst) r = r.set('X-Con10er-Installation', inst);
  return r;
};

test('one budget per installation, whichever token or address calls; 429 in the contract format', async () => {
  cfg.rateLimitIntegration = 5;
  for (let i = 0; i < 3; i++) assert.equal((await get(tokA, INST_A, '198.51.100.' + (i + 10))).status, 200);
  for (let i = 0; i < 2; i++) assert.equal((await get(tokA2, INST_A, '203.0.113.' + (i + 10))).status, 200);
  // two tokens, five addresses, one installation: the budget of 5 is used up now
  const r = await get(tokA, INST_A, '198.51.100.99');
  assert.equal(r.status, 429);
  assert.deepEqual(r.body, { ok: false, error: { code: 'rate_limited', message: 'Too many requests — try again later' } });
  // another installation has its own budget
  assert.equal((await get(tokB, INST_B, '198.51.100.99')).status, 200);
  cfg.rateLimitIntegration = 600;
});

test('requests without a valid token count per IP and strictly', async () => {
  cfg.rateLimitIntegrationAuth = 3;
  const ip = '192.0.2.77';
  for (let i = 0; i < 3; i++) assert.equal((await get('gc_' + 'f'.repeat(96), null, ip)).status, 401);
  const blocked = await get('gc_' + 'e'.repeat(96), null, ip);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.error.code, 'rate_limited');
  // successful requests from another address never count against it
  for (let i = 0; i < 5; i++) assert.equal((await get(tokB, INST_B, '192.0.2.78')).status, 200);
  assert.equal((await get(null, null, '192.0.2.78')).status, 401);
  cfg.rateLimitIntegrationAuth = 20;
});
