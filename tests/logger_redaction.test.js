'use strict';

// Headers that carry a secret never stand in the server log (utils/logger.js), wherever an object with headers is logged.

const { it } = require('node:test');
const assert = require('node:assert/strict');
const { Writable } = require('node:stream');
const pino = require('pino');
require('./helpers/test-env');
const { REDACT_PATHS } = require('../src/utils/logger');

it('every header a token of GateControl comes in is blacked out, at every place headers stand', () => {
  const lines = [];
  const log = pino({ redact: { paths: REDACT_PATHS, censor: '[REDACTED]' } }, new Writable({ write(c, _e, done) { lines.push(c.toString()); done(); } }));
  const headers = { authorization: 'Bearer gc_geheim', 'x-api-token': 'gc_geheim', 'x-api-key': 'gc_geheim', cookie: 'sid=gc_geheim', 'x-gc-remote-ref': 'gc_geheim', 'user-agent': 'GateControl' };
  log.info({ headers: { ...headers } }, 'a');
  log.info({ req: { method: 'GET', headers: { ...headers } } }, 'b');
  log.info({ upstream: { headers: { ...headers } } }, 'c');
  log.error({ err: Object.assign(new Error('x'), { headers: { ...headers } }) }, 'd');
  assert.equal(lines.length, 4);
  for (const l of lines) { assert.ok(!l.includes('geheim'), l); assert.ok(l.includes('GateControl'), 'the others stay'); }
});
