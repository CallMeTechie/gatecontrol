'use strict';

// Every browser scenario runs in the CI: .github/workflows/test.yml names them one by one, and one that is forgotten there would never run.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const DIR = path.join(__dirname, 'e2e', 'scenarios');
// only asked for their names here, never run
const ctx = new Proxy({ BASE: 'http://127.0.0.1', FIXTURES: {} }, { get: (t, k) => (k in t ? t[k] : () => {}) });
const named = fs.readdirSync(DIR).filter((f) => f.endsWith('.js')).sort().flatMap((f) => Object.keys(require(path.join(DIR, f))(ctx)).map((name) => ({ name, file: f })));
const listed = /inputs\.browser_scenarios \|\| '([^']+)'/.exec(fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'test.yml'), 'utf8'))[1].split(/\s+/);

describe('browser scenarios in the CI', () => {
  it('each one is in the list of test.yml', () => {
    assert.ok(named.length > 50);
    assert.deepEqual(named.filter((s) => !listed.includes(s.name)).map((s) => `${s.name} (${s.file})`), []);
  });
  it('the list names none that is not there, and none twice', () => {
    assert.deepEqual(listed.filter((n) => !named.some((s) => s.name === n)), []);
    assert.deepEqual(listed.filter((n, i) => listed.indexOf(n) !== i), []);
  });
});
