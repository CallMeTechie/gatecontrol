'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { decide, bumpProblem, compare } = require('../scripts/release-state');

// Regression für Lauf 44103244201: Bump-Commit und Tag v1.297.0 waren gepusht,
// dann scheiterte der Image-Build. Der Neustart übersprang alles, weil er den
// Bump-Commit sah — Tag ohne Image und ohne GitHub-Release.
// Regression für Lauf 50376282662 (#655): Bump-Commit auf 1.359.2 gepusht, dann
// brach die Verbindung ab — kein Tag, kein Release (→ adopt).

const set = (...items) => (x) => items.includes(x);
const map = (o = {}) => (tag) => o[tag] || null;
const BUMP = (v) => `chore: bump version to ${v}`;
const ok = () => null;

test('compare', () => {
  assert.equal(compare('1.359.2', '1.359.1'), 1);
  assert.equal(compare('1.9.0', '1.10.0'), -1);
  assert.equal(compare('2.0.0', '2.0.0'), 0);
  assert.throws(() => compare('1.2', '1.2.0'));
});

test('normal run: no bump after the commit, tag free -> release', () => {
  const r = decide({
    after: [], computedTag: 'v1.297.1', headVersion: '1.297.0', baseVersion: '1.297.0',
    tagCommit: map({ 'v1.297.0': 'b' }), releaseExists: set('v1.297.0'), checkBump: ok,
  });
  assert.equal(r.mode, 'release');
  assert.equal(r.tag, 'v1.297.1');
  assert.equal(r.version, '1.297.1');
  assert.equal(r.latest, true);
});

test('normal run of a ci/chore commit with nothing open -> skip', () => {
  const r = decide({
    releasable: false, after: [], computedTag: 'v1.297.1', headVersion: '1.297.0', baseVersion: '1.297.0',
    tagCommit: map({ 'v1.297.0': 'b' }), releaseExists: set('v1.297.0'), checkBump: ok,
  });
  assert.equal(r.mode, 'skip');
});

test('re-run after failure behind the tag push -> resume the existing tag', () => {
  // HEAD is the bump commit; package.json there already says 1.297.0, so the
  // freshly computed tag would be v1.298.0 — must not be used.
  const r = decide({
    after: [{ sha: 'bmp', subject: BUMP('1.297.0') }], computedTag: 'v1.298.0', headVersion: '1.297.0',
    baseVersion: '1.297.0', tagCommit: map({ 'v1.297.0': 'bmp' }), releaseExists: set(), checkBump: ok,
  });
  assert.deepEqual([r.mode, r.tag, r.version, r.sha, r.latest], ['resume', 'v1.297.0', '1.297.0', 'bmp', true]);
});

test('re-run after a complete release -> skip', () => {
  const r = decide({
    after: [{ sha: 'bmp', subject: BUMP('1.297.0') }], computedTag: 'v1.298.0', headVersion: '1.297.0',
    baseVersion: '1.297.0', tagCommit: map({ 'v1.297.0': 'bmp' }), releaseExists: set('v1.297.0'), checkBump: ok,
  });
  assert.equal(r.mode, 'skip');
});

test('resume of an older tag while a newer version exists keeps :latest', () => {
  const r = decide({
    after: [{ sha: 'b0', subject: BUMP('1.297.0') }, { sha: 'x', subject: 'fix: x (#1)' }, { sha: 'b1', subject: BUMP('1.297.1') }],
    computedTag: 'v1.297.2', headVersion: '1.297.1', baseVersion: '1.297.1',
    tagCommit: map({ 'v1.297.0': 'b0', 'v1.297.1': 'b1' }), releaseExists: set('v1.297.1'), checkBump: ok,
  });
  assert.deepEqual([r.mode, r.tag, r.latest], ['resume', 'v1.297.0', false]);
});

test('released together with a later merge -> skip', () => {
  const r = decide({
    after: [{ sha: 'y', subject: 'feat: y (#2)' }, { sha: 'b', subject: BUMP('1.298.0') }],
    computedTag: 'v1.299.0', headVersion: '1.298.0', baseVersion: '1.298.0',
    tagCommit: map({ 'v1.298.0': 'b' }), releaseExists: set('v1.298.0'), checkBump: ok,
  });
  assert.deepEqual([r.mode, r.tag], ['skip', 'v1.298.0']);
});

test('re-run: bump pushed, tag missing -> adopt the bump commit (Lauf 50376282662)', () => {
  const r = decide({
    after: [{ sha: '8618c20', subject: BUMP('1.359.2') }], computedTag: 'v1.360.0', headVersion: '1.359.2',
    baseVersion: '1.359.1', tagCommit: map({ 'v1.359.1': '20a11d1' }), releaseExists: set('v1.359.1'), checkBump: ok,
  });
  assert.deepEqual([r.mode, r.tag, r.sha, r.latest], ['adopt', 'v1.359.2', '8618c20', true]);
});

test('re-run: bump pushed, tag missing, bump commit changes more -> skip', () => {
  const r = decide({
    after: [{ sha: 'bmp', subject: BUMP('1.297.0') }], computedTag: 'v1.298.0', headVersion: '1.297.0',
    baseVersion: '1.296.0', tagCommit: map(), releaseExists: set(),
    checkBump: () => 'Bump-Commit ändert auch src/x.js',
  });
  assert.equal(r.mode, 'skip');
  assert.match(r.reason, /src\/x\.js/);
});

test('open bump already overtaken by a newer release -> skip (gap stays)', () => {
  const r = decide({
    after: [{ sha: 'b1', subject: BUMP('1.359.2') }, { sha: 'f', subject: 'feat: b' }, { sha: 'b2', subject: BUMP('1.360.0') }],
    computedTag: 'v1.361.0', headVersion: '1.360.0', baseVersion: '1.360.0',
    tagCommit: map({ 'v1.360.0': 'b2' }), releaseExists: set('v1.360.0'), checkBump: ok,
  });
  assert.equal(r.mode, 'skip');
});

test('merge after an open bump (fix) -> pass 1 adopts the bump commit, pass 2 releases the merge', () => {
  // Merge dieses PRs: HEAD = Merge M, package.json 1.359.2, kein Tag/Release v1.359.2.
  const state = {
    tags: { 'v1.359.1': '20a11d1' }, releases: ['v1.359.1'],
  };
  const run = (headVersion, computedTag, sinceBase, baseVersion) => decide({
    releasable: true, after: [], computedTag, headVersion, baseVersion, sinceBase,
    tagCommit: map(state.tags), releaseExists: (t) => state.releases.includes(t), checkBump: ok,
  });
  const p1 = run('1.359.2', 'v1.359.3',
    [{ sha: 'M', subject: 'fix(ci): x (#656)' }, { sha: '8618c20', subject: BUMP('1.359.2') }], '1.359.1');
  assert.deepEqual([p1.mode, p1.tag, p1.sha, p1.latest], ['adopt', 'v1.359.2', '8618c20', true]);

  state.tags['v1.359.2'] = '8618c20';
  state.releases.push('v1.359.2');
  const p2 = run('1.359.2', 'v1.359.3', [{ sha: 'M', subject: 'fix(ci): x (#656)' }], '1.359.2');
  assert.deepEqual([p2.mode, p2.tag], ['release', 'v1.359.3']);
});

test('ci commit after an open bump -> adopt, then skip (no extra release)', () => {
  const sinceBase = [{ sha: 'C', subject: 'ci: y' }, { sha: '8618c20', subject: BUMP('1.359.2') }];
  const p1 = decide({
    releasable: false, after: [], computedTag: 'v1.359.3', headVersion: '1.359.2', baseVersion: '1.359.1', sinceBase,
    tagCommit: map({ 'v1.359.1': 'a' }), releaseExists: set('v1.359.1'), checkBump: ok,
  });
  assert.deepEqual([p1.mode, p1.sha], ['adopt', '8618c20']);
  const p2 = decide({
    releasable: false, after: [], computedTag: 'v1.359.3', headVersion: '1.359.2', baseVersion: '1.359.2',
    sinceBase: [sinceBase[0]], tagCommit: map({ 'v1.359.2': '8618c20' }), releaseExists: set('v1.359.2'), checkBump: ok,
  });
  assert.equal(p2.mode, 'skip');
});

test('master version tagged but without release -> resume that tag first', () => {
  const r = decide({
    after: [], computedTag: 'v1.359.3', headVersion: '1.359.2', baseVersion: '1.359.2', sinceBase: [],
    tagCommit: map({ 'v1.359.2': 't' }), releaseExists: set(), checkBump: ok,
  });
  assert.deepEqual([r.mode, r.tag, r.sha], ['resume', 'v1.359.2', 't']);
});

test('open version without a usable bump commit -> release beyond it (fix) or skip (ci)', () => {
  const base = {
    after: [], computedTag: 'v1.359.3', headVersion: '1.359.2', baseVersion: '1.359.1',
    sinceBase: [{ sha: 'h', subject: 'fix: z' }, { sha: 'b', subject: BUMP('1.359.2') }],
    tagCommit: map({ 'v1.359.1': 'a' }), releaseExists: set('v1.359.1'),
    checkBump: () => 'Bump-Commit ändert auch src/x.js',
  };
  assert.deepEqual([decide(base).mode, decide(base).tag], ['release', 'v1.359.3']);
  assert.equal(decide({ ...base, releasable: false }).mode, 'skip');
});

test('computed tag already exists -> skip', () => {
  const r = decide({
    after: [], computedTag: 'v1.297.0', headVersion: '1.296.0', baseVersion: '1.296.0',
    tagCommit: map({ 'v1.296.0': 'a', 'v1.297.0': 'x' }), releaseExists: set('v1.296.0'), checkBump: ok,
  });
  assert.equal(r.mode, 'skip');
});

test('bumpProblem: only the version may change', () => {
  const pkgOld = { name: 'gatecontrol', version: '1.359.1', dependencies: { a: '1' } };
  const pkgNew = { ...pkgOld, version: '1.359.2' };
  const lockOld = { name: 'gatecontrol', version: '1.359.1', packages: { '': { version: '1.359.1' }, 'node_modules/a': { version: '1.0.0' } } };
  const lockNew = { ...lockOld, version: '1.359.2', packages: { ...lockOld.packages, '': { version: '1.359.2' } } };
  const changelogDiff = '--- a/CHANGELOG.md\n+++ b/CHANGELOG.md\n@@ -2,0 +3,6 @@\n+## [1.359.2] — 2026-12-18\n+\n+### Fixes\n+- x (#655)';
  const good = {
    version: '1.359.2', parents: ['p'], files: ['CHANGELOG.md', 'package-lock.json', 'package.json'],
    pkgOld, pkgNew, lockOld, lockNew, changelogDiff,
  };
  assert.equal(bumpProblem(good), null);
  assert.equal(bumpProblem({ ...good, changelogDiff: '-## [Unreleased]\n+## [1.359.2] — 2026-12-18' }), null);
  assert.match(bumpProblem({ ...good, parents: ['a', 'b'] }), /Vorgänger/);
  assert.match(bumpProblem({ ...good, files: [...good.files, 'src/server.js'] }), /src\/server\.js/);
  assert.match(bumpProblem({ ...good, pkgNew: { ...pkgNew, version: '1.359.3' } }), /nennt 1\.359\.3/);
  assert.match(bumpProblem({ ...good, pkgOld: { ...pkgOld, version: '1.359.2' } }), /keine Erhöhung/);
  assert.match(bumpProblem({ ...good, pkgNew: { ...pkgNew, dependencies: { a: '2' } } }), /mehr als die Version/);
  assert.match(bumpProblem({ ...good, lockNew: { ...lockNew, packages: { ...lockNew.packages, 'node_modules/a': { version: '2.0.0' } } } }),
    /package-lock\.json ändert mehr/);
  assert.match(bumpProblem({ ...good, changelogDiff: `${changelogDiff}\n-## [1.359.1] — 2026-12-17` }), /entfernt/);
  assert.match(bumpProblem({ ...good, changelogDiff: '+## [1.359.3] — x' }), /kein Abschnitt/);
});

test('CLI against a real git repo: merge after an open bump -> adopt the bump commit', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-release-state-'));
  const dir = path.join(root, 'repo');
  fs.mkdirSync(dir);
  try {
    const g = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
    const write = (file, content) => fs.writeFileSync(path.join(dir, file), content);
    const commit = (msg) => {
      g('add', '-A');
      g('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false',
        'commit', '-q', '-m', msg);
      return g('rev-parse', 'HEAD');
    };
    const pkg = (v) => `${JSON.stringify({ name: 'gc', version: v }, null, 2)}\n`;
    const lock = (v) => `${JSON.stringify({ name: 'gc', version: v, lockfileVersion: 3, packages: { '': { version: v } } }, null, 2)}\n`;
    g('init', '-q');
    write('package.json', pkg('1.359.1'));
    write('package-lock.json', lock('1.359.1'));
    write('CHANGELOG.md', '# Changelog\n\n## [1.359.1] — 2026-12-17\n');
    commit(BUMP('1.359.1'));
    g('-c', 'tag.gpgsign=false', 'tag', 'v1.359.1');
    write('src.js', 'fix\n');
    commit('fix(mail): x (#655)');
    write('package.json', pkg('1.359.2'));
    write('package-lock.json', lock('1.359.2'));
    write('CHANGELOG.md', '# Changelog\n\n## [1.359.2] — 2026-12-18\n\n### Fixes\n- x (#655)\n\n---\n\n## [1.359.1] — 2026-12-17\n');
    const bumpSha = commit(BUMP('1.359.2'));
    write('ci.txt', 'ci\n');
    const merge = commit('fix(ci): adopt (#656)');

    // gh-Ersatz: Release nur für v1.359.1
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'gh'),
      '#!/bin/sh\ncase "$2" in *releases/tags/v1.359.1) exit 0;; esac\necho "gh: Not Found (HTTP 404)" >&2\nexit 1\n',
      { mode: 0o755 });
    const run = (sha, releasable = 'true') => {
      const out = path.join(root, `out-${sha}-${releasable}.txt`);
      execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'release-state.js'), 'v1.359.3'], {
        cwd: dir, encoding: 'utf8',
        env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, GITHUB_SHA: sha,
          GITHUB_REPOSITORY: 'o/r', GITHUB_OUTPUT: out, RELEASABLE: releasable },
      });
      return Object.fromEntries(fs.readFileSync(out, 'utf8').trim().split('\n').map((l) => l.split('=')));
    };
    const expected = { mode: 'adopt', tag: 'v1.359.2', version: '1.359.2', sha: bumpSha, latest: 'true' };
    assert.deepEqual(run(merge), expected);
    assert.deepEqual(run(merge, 'false'), expected);
    // Re-run des abgebrochenen Laufs (auslösender Commit vor dem Bump) -> ebenso
    assert.deepEqual(run(g('rev-parse', 'HEAD~2')), expected);

    // Bump-Commit, der mehr als die Version ändert -> nicht übernehmen
    g('reset', '-q', '--hard', 'HEAD~2');
    write('package.json', pkg('1.359.2'));
    write('src.js', 'fix\nmehr\n');
    commit(BUMP('1.359.2'));
    write('ci.txt', 'ci 2\n');
    const m2 = commit('ci: y');
    assert.equal(run(m2, 'false').mode, 'skip');
    assert.equal(run(m2, 'true').mode, 'release');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
