'use strict';

// A file from before a column was there says nothing about it: a device, person, entry, device group or gateway that is the same today
// keeps the value of today (services/backupKeep.js settle). Every column of these tables, each left out of the file.

process.env.GC_ENCRYPTION_KEY = 'a'.repeat(64);

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setup, teardown } = require('./helpers/setup');
const { fill } = require('./helpers/full-backup');

let db, backup, keep, enc;
const copy = async () => JSON.parse(JSON.stringify(await backup.createBackup()));
// who it is, and what no file is without
const IDENTITY = {
  users: ['id', 'username', 'password_hash', 'created_at', 'webauthn_user_id'],
  peers: ['id', 'name', 'public_key', 'allowed_ips', 'peer_type', 'created_at'],
  routes: ['id', 'domain', 'target_ip', 'target_port', 'l4_protocol', 'l4_listen_port', 'created_at'],
  peer_groups: ['id', 'name'],
  gateway_meta: ['peer_id', 'location_id'],
};
const WHO = { users: "username = 'kim'", peers: "name = 'handy'", routes: "domain = 'app.example.com'", peer_groups: "name = 'Team'", gateway_meta: 'peer_id = (SELECT id FROM peers WHERE name = \'pi\')' };
const columns = (t) => db.pragma(`table_info(${t})`).filter((c) => !IDENTITY[t].includes(c.name) && !(keep.MADE[t] || []).includes(c.name));
const row = (t) => db.prepare(`SELECT * FROM ${t} WHERE ${WHO[t]}`).get();

before(async () => {
  await setup();
  db = require('../src/db/connection').getDb();
  backup = require('../src/services/backup');
  keep = require('../src/services/backupKeep');
  enc = require('../src/utils/crypto').encrypt;
  require('../src/services/peers').rewriteWgConfig = async () => {};
  require('../src/services/routes').syncToCaddy = async () => {};
  fill(db);
});
after(() => teardown());

/** Another value than it has, as the column takes it: tried out in a savepoint. undefined: there is none */
function other(t, c) {
  const was = row(t)[c.name];
  const sql = db.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get(t).sql;
  const of = new RegExp(`\\b${c.name}\\b[^,]*?IN\\s*\\(([^)]*)\\)`, 'i').exec(sql);
  const list = /user_id$/.test(c.name) ? [db.prepare("SELECT id FROM users WHERE username = 'alex'").get().id] : of ? of[1].split(',').map((x) => x.trim().replace(/^'|'$/g, '')) : /INT|REAL/i.test(c.type) ? [1, 0, 2] : /_enc|encrypted/.test(c.name) ? [enc('geheim')] : /_at$|_until$|expires|handshake/.test(c.name) ? ['2035-12-02 10:00:00'] : ['{"a":1}'];
  for (const v of list) {
    if (String(v) === String(was)) continue;
    try { db.prepare(`UPDATE ${t} SET ${c.name} = ? WHERE ${WHO[t]}`).run(v); return row(t)[c.name]; } catch { /* the next one */ }
  }
  return undefined;
}

describe('a file from before a column', () => {
  for (const t of Object.keys(IDENTITY)) {
    it(`${t}: every column stays as it is today`, async (d) => {
      const file = await copy();
      const want = {};
      // the account has to stay one that may restore it
      const cols = columns(t).filter((c) => !(t === 'users' && ['role', 'enabled', 'system_account'].includes(c.name)));
      for (const c of cols) { const v = other(t, c); if (v !== undefined) want[c.name] = v; }
      for (const r of file.data[t]) for (const c of cols) delete r[c.name];
      d.diagnostic(`${Object.keys(want).length} of ${cols.length} columns`);
      assert.ok(Object.keys(want).length >= cols.length - 2, `no other value for ${cols.map((c) => c.name).filter((c) => !(c in want))}`);
      assert.deepEqual(backup.validateBackup(file), []);
      await backup.restoreBackup(file);
      const now = row(t);
      assert.deepEqual(Object.fromEntries(Object.keys(want).map((k) => [k, now[k]])), want);
    });
  }

  it('on and off of a person, a device and an entry as well', async () => {
    for (const t of ['peers', 'routes', 'users']) {
      const file = await copy();
      for (const r of file.data[t]) delete r.enabled;
      const who = t === 'users' ? "username = 'alex'" : WHO[t];
      const was = db.prepare(`SELECT enabled FROM ${t} WHERE ${who}`).get().enabled;
      db.prepare(`UPDATE ${t} SET enabled = 0 WHERE ${who}`).run();
      await backup.restoreBackup(file);
      assert.equal(db.prepare(`SELECT enabled FROM ${t} WHERE ${who}`).get().enabled, 0, t);
      db.prepare(`UPDATE ${t} SET enabled = ? WHERE ${who}`).run(was);
    }
  });
});
