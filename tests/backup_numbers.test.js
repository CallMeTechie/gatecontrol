'use strict';

// After a backup of another server new people and groups get numbers that server never gave out (src/services/backupNumbers.js).

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setup, teardown } = require('./helpers/setup');

const KEY = 'plugins.install_secret';
let db, backup, numbers;
let n = 0;
const person = () => Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES (?, 'x', 'user')").run(`person${++n}`).lastInsertRowid);
const group = () => Number(db.prepare("INSERT INTO groups (name, kind) VALUES (?, 'team')").run(`Gruppe ${++n}`).lastInsertRowid);
const copy = async () => JSON.parse(JSON.stringify(await backup.createBackup()));
const now = () => Math.floor((Date.now() - Date.UTC(2020, 0, 1)) / 1000);
const without = (file) => ({ ...file, data: { ...file.data, settings: file.data.settings.filter((s) => s.key !== KEY) } });
/** Another server: its own secret, its people made another day, its counters. */
const anew = () => {
  db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(require('node:crypto').randomBytes(32).toString('hex'), KEY);
  db.prepare("UPDATE users SET created_at = '2031-01-01 00:00:00'").run();
  db.prepare("DELETE FROM sqlite_sequence WHERE name IN ('users', 'groups')").run();
};

before(async () => {
  await setup();
  db = require('../src/db/connection').getDb();
  backup = require('../src/services/backup');
  numbers = require('../src/services/backupNumbers');
  require('../src/services/peers').rewriteWgConfig = async () => {};
  require('../src/services/routes').syncToCaddy = async () => {};
});
after(() => teardown());

describe('numbers after a restore', () => {
  for (const [what, prepare] of [['a backup that says which server it is from', (f) => f], ['one from before it did', without]]) {
    it(`of this server: they go on from where they were (${what})`, async () => {
      const first = person();
      group();
      const file = prepare(await copy());
      const [later, laterGroup] = [person(), group()];
      await backup.restoreBackup(file);
      const [p, g] = [person(), group()];
      assert.ok(p > later && p < later + 50 && g > laterGroup && g < laterGroup + 50, `${later} ${p} ${laterGroup} ${g}`);
      assert.ok(db.prepare('SELECT 1 FROM users WHERE id = ?').get(first));
    });
  }

  for (const [what, prepare] of [['a backup that says which server it is from', (f) => f], ['one from before it did', without]]) {
    it(`of another server: new ones are far above, those of the file keep theirs (${what})`, async () => {
      const [p, g] = [person(), group()];
      const file = prepare(await copy());
      anew();
      await backup.restoreBackup(file);
      assert.deepEqual([db.prepare('SELECT COUNT(*) AS n FROM users WHERE id = ?').get(p).n, db.prepare('SELECT COUNT(*) AS n FROM groups WHERE id = ?').get(g).n], [1, 1]);
      const at = now();
      const [np, ng] = [person(), group()];
      for (const x of [np, ng]) assert.ok(x > at - 60 && x <= at + 50 && x < 2 ** 31, String(x));
      assert.equal(person(), np + 1);
      // put in once more: this is that server now
      await backup.restoreBackup(await copy());
      assert.ok(person() <= np + 20);
    });
  }

  it('of another server: another secret, or without one nobody who is here today', () => {
    const today = [{ id: 1, created_at: 'a' }, { id: 2, created_at: 'b' }];
    for (const [own, file, people, is] of [['x', 'x', [], false], ['x', 'y', [{ user_ref: 1, created_at: 'a' }], true], [null, 'y', [], true],
      ['x', null, [{ user_ref: 2, created_at: 'b' }], false], ['x', null, [{ user_ref: 2, created_at: 'a' }, null], true], ['x', null, null, true]]) {
      assert.equal(numbers.elsewhere({ own, file, today, people }), is, JSON.stringify([own, file, people]));
    }
  });

  it('a counter that is there never goes back, and no clock makes it longer than 31 bits', () => {
    const seq = () => db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'users'").get().seq;
    const was = seq();
    numbers.goOn(db, Date.UTC(1990, 0, 1));
    assert.equal(seq(), was);
    numbers.goOn(db, Date.UTC(2300, 0, 1));
    assert.equal(seq(), 2000000000);
  });
});
