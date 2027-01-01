'use strict';

// A person, and an access of hers: what became of both since the backup, and what has to be true after it is in again. Every pair is
// decided here (services/backupKeep.js accessAfter). Nobody ever gets in who is out today, and no access has more rights than today.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setup, teardown } = require('./helpers/setup');

const PERSON = {
  same: {},
  locked: { now: (db, id) => off(db, id) },
  missing: { file: gone },
  renamed: { now: (db, id) => name(db, id) },
  'no number': { file: unnumbered },
  'locked, missing': { now: (db, id) => off(db, id), file: gone },
  'locked, renamed': { now: (db, id) => { off(db, id); name(db, id); } },
  'locked, no number': { now: (db, id) => off(db, id), file: unnumbered },
  'renamed, no number': { now: (db, id) => name(db, id), file: unnumbered },
  'locked, renamed, no number': { now: (db, id) => { off(db, id); name(db, id); }, file: unnumbered },
  'made anew': { now: (db, id) => { db.prepare("UPDATE users SET created_at = '2020-01-01 00:00:00' WHERE id = ?").run(id); } },
};
const ACCESS = {
  device: {},
  'device off': { now: (db, p) => db.prepare("UPDATE peers SET enabled = 0, off_reason = 'admin' WHERE id = ?").run(p) },
  'new keys and access': { now: (db, p) => { db.prepare("UPDATE peers SET public_key = 'neu' WHERE id = ?").run(p); db.prepare("UPDATE api_tokens SET token_hash = 'neu' WHERE peer_id = ?").run(p); } },
  'no device': { loose: true },
};
// hers: with the same rights · app: nobody's, only what an app does · ends: gone, and named
const WANT = {
  //                              device  off     new     no device   her account is on
  same:                         ['hers', 'hers', 'hers', 'hers', true],
  locked:                       ['hers', 'hers', 'hers', 'hers', false],
  missing:                      ['app', 'app', 'app', 'ends', null],
  renamed:                      ['hers', 'hers', 'hers', 'hers', true],
  'no number':                  ['hers', 'hers', 'hers', 'hers', true],
  'locked, missing':            ['ends', 'ends', 'ends', 'ends', null],
  'locked, renamed':            ['hers', 'hers', 'hers', 'hers', false],
  'locked, no number':          ['hers', 'hers', 'hers', 'hers', false],
  'renamed, no number':         ['hers', 'hers', 'app', 'hers', true],
  // with a new access nothing says any more who it is: the account comes back on, and is named; the access ends
  'locked, renamed, no number': ['hers', 'hers', 'ends', 'hers', false],
  'made anew':                  ['hers', 'hers', 'hers', 'hers', true],
};

function off(db, id) { db.prepare("UPDATE users SET enabled = 0, disabled_reason = 'admin' WHERE id = ?").run(id); }
function name(db, id) { db.prepare("UPDATE users SET username = 'heute-anders' WHERE id = ?").run(id); }
function gone(b) { b.data.users = b.data.users.filter((u) => u.username !== 'kim'); }
function unnumbered(b) { for (const u of b.data.users) delete u.user_ref; }

let db, backup;
before(async () => {
  await setup();
  db = require('../src/db/connection').getDb();
  backup = require('../src/services/backup');
  require('../src/services/peers').rewriteWgConfig = async () => {};
  require('../src/services/routes').syncToCaddy = async () => {};
});
after(() => teardown());

describe('a person and her access', () => {
  for (const [person, p] of Object.entries(PERSON)) {
    for (const [i, [access, a]] of Object.entries(ACCESS).entries()) {
      it(`${person} × ${access}: ${WANT[person][i]}`, async () => {
        for (const t of ['peers', 'api_tokens']) db.prepare(`DELETE FROM ${t}`).run();
        db.prepare("DELETE FROM users WHERE username <> 'admin'").run();
        const enc = require('../src/utils/crypto').encrypt('x');
        const kim = (await require('../src/services/users').create({ username: 'kim', password: 'TestPass123!x', role: 'user' })).id;
        const phone = Number(db.prepare("INSERT INTO peers (name, public_key, private_key_encrypted, preshared_key_encrypted, allowed_ips, enabled, user_id, last_user_id) VALUES ('handy', 'h', ?, ?, '10.8.0.20/32', 1, ?, ?)").run(enc, enc, kim, kim).lastInsertRowid);
        const scopes = a.loose ? '["full-access"]' : '["client","full-access"]';
        db.prepare('INSERT INTO api_tokens (name, token_hash, scopes, user_id, peer_id) VALUES (?, ?, ?, ?, ?)').run('App', 'hash', scopes, kim, a.loose ? null : phone);
        const file = JSON.parse(JSON.stringify(await backup.createBackup()));
        file.data.api_tokens[0].scopes = '["full-access","backup"]'; // more then than today
        if (a.now) a.now(db, phone);
        if (p.now) p.now(db, kim);
        if (p.file) p.file(file);

        const said = backup.getBackupSummary(file);
        const result = await backup.restoreBackup(JSON.parse(JSON.stringify(file)));
        assert.deepEqual([result.owners, result.ends, result.locked], [said.owners, said.ends, said.locked], 'the result says what the preview said');

        const t = db.prepare('SELECT t.*, u.username AS person, u.enabled AS person_on FROM api_tokens t LEFT JOIN users u ON u.id = t.user_id').all();
        const [want, on] = [WANT[person][i], WANT[person][4]];
        if (want === 'ends') assert.deepEqual([t.length, said.ends], [0, ['App']]);
        else {
          assert.deepEqual([t.length, t[0].person, t[0].scopes], want === 'hers' ? [1, 'kim', scopes] : [1, null, '["client"]']);
          assert.deepEqual(said.ends, []);
          if (want === 'app') assert.deepEqual(said.owners, ['handy']);
        }
        const k = db.prepare("SELECT enabled FROM users WHERE username = 'kim'").get();
        const lockedToday = person.includes('locked');
        if (on === null) assert.equal(k, undefined);
        else if (person === 'locked, renamed, no number' && access === 'new keys and access') assert.deepEqual([k.enabled, said.unlocked], [1, ['heute-anders']]);
        else assert.equal(!!k.enabled, on);
        // whoever is out today stays out
        if (lockedToday && t[0]) assert.equal(t[0].person_on, 0);
        if (access === 'device off') assert.equal(db.prepare("SELECT enabled FROM peers WHERE name = 'handy'").get().enabled, 0);
        if (access === 'new keys and access') assert.equal(db.prepare("SELECT public_key FROM peers WHERE name = 'handy'").get().public_key, 'neu');
      });
    }
  }
});
