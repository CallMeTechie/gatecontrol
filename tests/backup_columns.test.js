'use strict';

// A backup from before a column was there goes in again (src/services/backup.js older): NULL is not allowed in many of
// them, so the default counts. One file as this server wrote it before peers.off_reason and peers.new_keys, and every column
// there is now or comes later, left out one after the other.

process.env.GC_ENCRYPTION_KEY = 'a'.repeat(64);

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setup, teardown } = require('./helpers/setup');
const { fill, WITHOUT } = require('./helpers/full-backup');

let db; let backup; let whole;
// a row that says nothing without it: a place used zero times, an access that may do nothing
// … nobody is an administrator without it (refused), and a port is none without its kind
const EMPTY = ['user_place_usage.count', 'api_tokens.scopes', 'users.role', 'routes.route_type'];
const copy = (x) => JSON.parse(JSON.stringify(x));
const columns = (t) => db.prepare(`PRAGMA table_info(${t})`).all();
const sizes = (b) => Object.fromEntries(Object.entries(b.data).filter(([, v]) => Array.isArray(v)).map(([k, v]) => [k, v.length]));

before(async () => {
  await setup();
  db = require('../src/db/connection').getDb();
  backup = require('../src/services/backup');
  require('../src/services/peers').rewriteWgConfig = async () => {};
  require('../src/services/routes').syncToCaddy = async () => {};
  fill(db);
  whole = copy(await backup.createBackup());
});
after(teardown);

describe('an older backup', () => {
  it('the file this server wrote before the access of a device had an end', async () => {
    const old = require('./fixtures/backup-before-device-access.json');
    assert.ok(old.data.peers.length && !old.data.peers.some((p) => 'new_keys' in p || 'off_reason' in p));
    db.prepare('DELETE FROM peers').run(); // from another server: what is there today has a say otherwise
    await backup.restoreBackup(copy(old));
    const got = db.prepare('SELECT name, enabled, off_reason, new_keys FROM peers ORDER BY name').all();
    assert.deepEqual(got, [{ name: 'altes-handy', enabled: 0, off_reason: null, new_keys: 0 }, { name: 'handy', enabled: 1, off_reason: null, new_keys: 0 }, { name: 'pi', enabled: 1, off_reason: null, new_keys: 0 }]);
    const now = sizes(await backup.createBackup());
    for (const [t, n] of Object.entries(sizes(old))) if (t !== 'settings') assert.equal(now[t], n, t);
  });

  it('what a device has to do before it is on again comes with it', async () => {
    const b = copy(whole);
    Object.assign(b.data.peers.find((p) => p.name === 'altes-handy'), { off_reason: 'access', new_keys: 1 });
    await backup.restoreBackup(b);
    assert.deepEqual(db.prepare("SELECT off_reason, new_keys FROM peers WHERE name = 'altes-handy'").get(), { off_reason: 'access', new_keys: 1 });
  });

  it('an account without a role is no administrator', async () => {
    const b = copy(whole);
    for (const u of b.data.users) delete u.role;
    b.data.users.push({ username: 'chefin', password_hash: 'x', role: 'admin' });
    await backup.restoreBackup(b);
    assert.deepEqual(db.prepare("SELECT DISTINCT role FROM users WHERE username <> 'chefin'").all(), [{ role: 'user' }]);
  });

  it('every column with a default may be missing: nothing is lost, and the default counts', async (t) => {
    const tables = Object.keys(whole.data).filter((k) => Array.isArray(whole.data[k]) && columns(k).length && !WITHOUT.includes(k));
    for (const k of tables) assert.ok(whole.data[k].length, `tests/helpers/full-backup.js puts nothing into ${k}`);
    const wrong = [];
    let n = 0;
    for (const k of tables) {
      for (const c of columns(k).filter((x) => x.notnull && x.dflt_value !== null && !EMPTY.includes(`${k}.${x.name}`) && whole.data[k].some((r) => x.name in r))) {
        n += 1;
        const b = copy(whole);
        for (const r of b.data[k]) delete r[c.name];
        db.prepare('DELETE FROM peers').run(); // another server
        try {
          await backup.restoreBackup(b);
          const [had, has] = [sizes(whole), sizes(await backup.createBackup())];
          const lost = Object.keys(had).filter((x) => x !== 'settings' && has[x] !== had[x]);
          if (lost.length) wrong.push(`${k}.${c.name}: ${lost.join(', ')} lost`);
        } catch (e) { wrong.push(`${k}.${c.name}: ${e.message}`); }
      }
    }
    t.diagnostic(`${n} columns`);
    assert.deepEqual(wrong, []);
  });
});
