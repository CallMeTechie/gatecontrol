'use strict';

// The token of the checkout stays on the runner only where a job pushes with it: the release. Everywhere else it is gone right after the checkout,
// and no later step finds it in the git configuration.

const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const DIR = path.join(__dirname, '..', '.github', 'workflows');

it('every checkout but that of the release job says persist-credentials: false', () => {
  const keep = [];
  let all = 0;
  for (const file of fs.readdirSync(DIR).filter((f) => f.endsWith('.yml'))) {
    let job = null;
    const lines = fs.readFileSync(path.join(DIR, file), 'utf8').split('\n');
    lines.forEach((line, i) => {
      const m = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
      if (m) job = m[1];
      if (!/uses: actions\/checkout@/.test(line)) return;
      all++;
      const rest = lines.slice(i + 1);
      const end = rest.findIndex((l) => /^ {0,6}(- |\S)/.test(l));
      if (!/^ +persist-credentials: false$/m.test(rest.slice(0, end < 0 ? undefined : end).join('\n'))) keep.push(`${file} ${job}`);
    });
  }
  assert.ok(all > 10);
  assert.deepEqual(keep, ['release.yml release']);
});
