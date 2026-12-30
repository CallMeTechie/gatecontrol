'use strict';

// Who gets into which endpoint of /api/v1: an administrator, a member, a token of every scope, nobody — compared with
// tests/fixtures/api-access.json (docs/feature-mcp.md, „Wer ruft an“). How it is measured: tests/helpers/apiAccess.js.
//
// A new endpoint is not in the file yet: no error, it is only listed by the update below. An endpoint that lets in or
// refuses somebody else than before is one: if that is wanted, write the file anew and look at the difference:
//
//   GC_UPDATE_API_ACCESS=1 node --test --test-force-exit tests/api_access.test.js

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const access = require('./helpers/apiAccess'); // before anything of src/

const FILE = path.join(__dirname, 'fixtures', 'api-access.json');

/** letters → words, so that two measurements with other letters can be compared */
function spell(m, endpoint) {
  return Object.fromEntries(m.callers.map((c, i) => [c, m.outcomes[m.endpoints[endpoint][i]]]));
}

describe('access to the endpoints of /api/v1', () => {
  let world, now;
  before(async () => { world = await access.open(); now = await access.measure(world); });
  after(() => world.close());

  it('is the same as recorded', () => {
    if (process.env.GC_UPDATE_API_ACCESS === '1') fs.writeFileSync(FILE, JSON.stringify(now, null, 1) + '\n');
    const was = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    assert.deepEqual(now.callers, was.callers, 'callers (a new token scope?): write the file anew');
    const changed = {};
    for (const e of Object.keys(was.endpoints)) {
      if (!now.endpoints[e]) continue; // the endpoint is gone
      const a = spell(was, e);
      const b = spell(now, e);
      const diff = now.callers.filter((c) => a[c] !== b[c]).map((c) => `${c}: ${a[c]} → ${b[c]}`);
      if (diff.length) changed[e] = diff;
    }
    assert.deepEqual(changed, {});
  });

  it('measures what is there: nobody gets in, a member only to the own area', () => {
    const all = Object.keys(now.endpoints);
    assert.ok(all.length > 700, `${all.length} endpoints`);
    for (const e of all) {
      const s = spell(now, e);
      assert.equal(s.nobody, '401 Unauthorized', e);
      if (s['session:member'] === 'in') assert.match(e, /^\w+ \/(?:ping|me|profile|settings\/(?:profile|password|language))(?:\/|$)/);
    }
    const refused = all.filter((e) => spell(now, e)['session:admin'] === 'in' && spell(now, e)['token:full-access'] !== 'in');
    assert.ok(refused.length > 400, `${refused.length} endpoints for a browser session only`);
  });
});
