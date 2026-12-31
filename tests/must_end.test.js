'use strict';

// Every result of every test file reaches the report (docs/testing-local.md „Jede Datei endet von selbst“): nothing cuts a
// file off any more, and one that leaves something open fails and says what.

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const { scripts } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-must-end-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

/** One file with the switches of `npm test`. */
function run(name, source, env = {}) {
  const file = path.join(dir, `${name}.test.js`);
  fs.writeFileSync(file, source);
  const args = scripts.test.split(' ').slice(1, -1);
  const e = { ...process.env, ...env };
  delete e.NODE_TEST_CONTEXT; // this one is a runner of its own
  delete e.NODE_V8_COVERAGE;
  const r = spawnSync(process.execPath, [...args, '--test-reporter=tap', file], { cwd: ROOT, env: e, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 120000 });
  return { status: r.status, out: r.stdout + r.stderr, file };
}

describe('the test run', () => {
  it('cuts no file off, and every file has a time limit', () => {
    const flows = path.join(ROOT, '.github', 'workflows');
    const lines = [scripts.test, scripts['test:file'], ...fs.readdirSync(flows).flatMap((f) => fs.readFileSync(path.join(flows, f), 'utf8').split('\n'))].filter((l) => /node .*--test(?:\s|$)/.test(l));
    assert.ok(lines.length >= 5, `${lines.length}`);
    for (const l of lines) {
      assert.doesNotMatch(l, /--test-force-exit/, l);
      assert.match(l, /--test-timeout=\d+/, l);
    }
  });

  it('reports every test of a file that says a lot, the last one by its name when it fails', () => {
    const r = run('many', "const { it } = require('node:test'); for (let i = 0; i < 3000; i++) it(`n${i} ${'x'.repeat(300)}`, () => { if (i === 2999) throw new Error('the last one'); });");
    assert.equal(r.status, 1);
    assert.match(r.out, /^# tests 3000$/m);
    assert.match(r.out, /^not ok 3000 - n2999 /m);
    assert.match(r.out, /the last one/);
  });

  it('fails a file that leaves something open, and names it', () => {
    const r = run('open', "const { it } = require('node:test'); it('opens a server', (t, done) => { require('node:http').createServer().listen(0, '127.0.0.1', done); });", { GC_TEST_END_MS: '500' });
    assert.equal(r.status, 1);
    assert.match(r.out, /open\.test\.js: still running 0\.5 s after its last test\. Left open: .*TCP/);
  });

  it('lets a file end that closes what it opened', () => {
    const r = run('closed', "const { it, after } = require('node:test'); let s; after(() => s.close()); it('opens a server', (t, done) => { s = require('node:http').createServer().listen(0, '127.0.0.1', done); });", { GC_TEST_END_MS: '500' });
    assert.equal(r.status, 0, r.out);
  });
});
