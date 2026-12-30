'use strict';

// src/utils/principal.js: who is calling, and that it says exactly what the guards said before it existed.

require('./helpers/test-env');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { principal, personId, isToken } = require('../src/utils/principal');

const API = path.join(__dirname, '..', 'src', 'routes', 'api');

describe('principal', () => {
  it('knows a person, a token and nobody', () => {
    assert.deepEqual(principal({ session: { userId: 3 } }), { kind: 'person', userId: 3 });
    assert.deepEqual(principal({ tokenAuth: true, tokenId: 7, tokenUserId: 3, tokenPeerId: null, tokenScopes: ['peers'] }),
      { kind: 'token', tokenId: 7, userId: 3, peerId: null, scopes: ['peers'] });
    assert.deepEqual(principal({ tokenAuth: true }), { kind: 'token', tokenId: null, userId: null, peerId: null, scopes: null });
    for (const req of [{}, { session: null }, { session: {} }, { session: { portalUserId: 3 } }, { tokenAuth: false }]) {
      assert.deepEqual(principal(req), { kind: 'none' });
    }
  });

  it('takes nothing a caller can write into the request', () => {
    const said = { tokenAuth: true, kind: 'person', userId: 1 };
    assert.deepEqual(principal({ headers: { ...said }, body: { ...said }, query: { ...said }, cookies: { ...said } }), { kind: 'none' });
  });

  it('cannot be changed by whoever got it', () => {
    for (const req of [{}, { session: { userId: 3 } }, { tokenAuth: true }]) assert.ok(Object.isFrozen(principal(req)));
  });

  it('answers like the checks it replaced, for every combination', () => {
    const sessions = [undefined, null, {}, { userId: undefined }, { userId: null }, { userId: 0 }, { userId: 5 }, { portalUserId: 5 }];
    for (const tokenAuth of [undefined, false, true]) {
      for (const session of sessions) {
        const req = { tokenAuth, session };
        const before = !!(req.tokenAuth || !req.session || !req.session.userId);
        assert.equal(personId(req) === null, before, JSON.stringify(req));
        assert.equal(isToken(req), !!req.tokenAuth, JSON.stringify(req));
        if (!before) assert.equal(personId(req), session.userId);
      }
    }
  });

  // tests/api_access.test.js measures the endpoints; this keeps new ones from asking req.tokenAuth on their own again
  it('is the only place the admin API asks', () => {
    const own = {
      'integrationsCon10er.js': 1, // sets it: the token check of CON10ER
      'plugins.js': 1,             // originOf: which token, for the plugin
      'rdp.js': 1,                 // „app tokens only“
    };
    const found = {};
    (function walk(dir) {
      for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, f.name);
        if (f.isDirectory()) { if (file !== path.join(API, 'client')) walk(file); continue; } // client/: the API of the apps, tokens are its callers
        if (!f.name.endsWith('.js') || file === path.join(API, 'client.js')) continue;
        const code = fs.readFileSync(file, 'utf8').replace(/^\s*(?:\/\/|\*|\/\*).*$/gm, '');
        const n = (code.match(/\btokenAuth\b/g) || []).length + (code.match(/!req\.session\b/g) || []).length;
        if (n) found[path.relative(API, file)] = n;
      }
    }(API));
    assert.deepEqual(found, own);
  });
});
