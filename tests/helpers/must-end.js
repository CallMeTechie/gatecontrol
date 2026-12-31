'use strict';

// Preloaded into every test file (helpers/test-env.js). A file has to end by itself: `--test-force-exit` ended it before its
// last results had reached the runner, so tests were missing in the report, sometimes the one that failed
// (docs/testing-local.md „Jede Datei endet von selbst“). Something left open is named here and fails the file, instead of
// hanging until the time limit of the runner.

const { after } = require('node:test');
const { writeSync } = require('node:fs');

// after the last test, all `after` hooks of the file included
const WAIT_MS = Number(process.env.GC_TEST_END_MS) || 30000;

after(() => {
  setTimeout(() => {
    const open = {};
    for (const r of process.getActiveResourcesInfo()) open[r] = (open[r] || 0) + 1;
    const list = Object.entries(open).map(([r, n]) => `${n}x ${r}`).join(', ');
    writeSync(2, `\n${process.argv[1]}: still running ${WAIT_MS / 1000} s after its last test. Left open: ${list || 'unknown'}.\nClose it in an after() hook (server, timer, child process).\n`);
    process.exit(1);
  }, WAIT_MS).unref(); // this timer keeps nobody
});
