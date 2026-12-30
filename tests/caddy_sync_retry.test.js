'use strict';

// The web server did not take what is stored (services/caddySync.js): tried on until it does, after restoring a backup and after a restart.

const { describe, it, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { setup, teardown } = require('./helpers/setup');

let sync;
let caddy;
let backup;
let settings;
let answers;
let calls = 0;
const later = async (fn, what) => { for (let i = 0; i < 300; i++) { if (fn()) return; await new Promise((r) => { setTimeout(r, 10); }); } throw new Error(`never: ${what}`); };
const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });

before(async () => {
  await setup();
  sync = require('../src/services/caddySync');
  caddy = require('../src/services/caddyConfig');
  backup = require('../src/services/backup');
  settings = require('../src/services/settings');
  // null: cannot be read (false, no error); an error: did not load
  caddy.syncToCaddy = async () => { calls += 1; const a = answers.length > 1 ? answers.shift() : answers[0]; if (a instanceof Error) throw a; return a; };
});
beforeEach(() => { calls = 0; answers = [true]; sync._resetForTest({ firstMs: 10, maxMs: 30 }); });
after(() => { sync._resetForTest(); teardown(); });

describe('the web server gets what is stored', () => {
  it('the first time it works: once, and nothing is left to do', async () => {
    assert.equal(await sync.syncUntilDone('test'), true);
    await pause(60);
    assert.deepEqual([calls, sync.isPending()], [1, false]);
  });

  it('silent, then refusing, then there: tried on until it works, and then no more', async () => {
    answers = [false, new Error('refused'), false, true];
    assert.equal(await sync.syncUntilDone('test'), false);
    assert.equal(sync.isPending(), true);
    await later(() => !sync.isPending(), 'done');
    await pause(80);
    assert.equal(calls, 4);
  });

  it('asked for twice: one after the other, not two at a time', async () => {
    answers = [false];
    await sync.syncUntilDone('a');
    await sync.syncUntilDone('b');
    calls = 0;
    await pause(100);
    assert.ok(calls >= 2 && calls <= 11, String(calls));
    answers = [true];
    await later(() => !sync.isPending(), 'done');
    const n = calls;
    await pause(80);
    assert.equal(calls, n);
  });

  it('the web server of another instance: not tried again', async () => {
    const mine = caddy.isForeign;
    caddy.isForeign = () => true;
    try {
      answers = [false];
      assert.equal(await sync.syncUntilDone('test'), false);
      await pause(60);
      assert.deepEqual([calls, sync.isPending()], [1, false]);
    } finally { caddy.isForeign = mine; }
  });

  it('the server ends before: it goes on after the start', async () => {
    answers = [false];
    await sync.syncUntilDone('test');
    sync.stop();
    calls = 0;
    await pause(60);
    assert.deepEqual([calls, sync.isPending()], [0, true]);
    answers = [true];
    sync.resume();
    await later(() => !sync.isPending(), 'done');
    calls = 0;
    sync.resume();
    await pause(40);
    assert.equal(calls, 0, 'nothing to do, nothing done');
  });

  it('restoring a backup while the web server is silent: made up for', async () => {
    const data = await backup.createBackup();
    answers = [false];
    await backup.restoreBackup(data);
    assert.equal(sync.isPending(), true);
    answers = [true];
    await later(() => !sync.isPending(), 'done');
    assert.equal(settings.get('caddy_sync_pending', ''), '');
  });
});
