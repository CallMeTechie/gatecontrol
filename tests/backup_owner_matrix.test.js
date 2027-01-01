'use strict';

/*
 * What a device of today may reach after a backup was put in: the releases of the file come back only when the device is surely the
 * same person's as then. Each kind of file against each thing that may have happened since.
 */

const { describe, it, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const { setup, teardown } = require('./helpers/setup');

let db, peers, backup, grants;
const row = (sql, ...a) => db.prepare(sql).get(...a);
const run = (sql, ...a) => db.prepare(sql).run(...a);

before(async () => {
  await setup();
  db = require('../src/db/connection').getDb();
  peers = require('../src/services/peers');
  backup = require('../src/services/backup');
  grants = require('../src/services/deviceGrants');
  mock.method(peers, 'rewriteWgConfig', async () => {});
});
after(teardown);

let n = 0;
const person = (username) => Number(run(`INSERT INTO users (username, display_name, password_hash, role, enabled) VALUES (?, ?, '!', 'user', 1)`, username, username).lastInsertRowid);
/** The entries a device reaches, by address */
const reaches = (id) => [...grants.routesOf(id)].map((x) => row('SELECT domain FROM routes WHERE id = ?', x).domain).sort();
const give = (id, to) => grants.assign([id], to);

// what the file knows
const files = {
  'with numbers': () => {},
  'from before numbers': (d) => { for (const u of d.users) { delete u.user_ref; delete u.created_at; } },
  'from before devices had a person': (d) => { for (const p of d.peers) { delete p.user_id; delete p.last_user_id; } },
  'without people': (d) => { delete d.users; },
};
// what happened since → does the device keep or get its releases?
const since = {
  'nothing': [async () => {}, true],
  'somebody else': [async (x) => give(x.device, x.ben), false],
  'somebody new': [async (x) => give(x.device, person(`uwe${n}`)), false],
  'somebody new, then nobody': [async (x) => { give(x.device, person(`uwe${n}`)); give(x.device, null); }, false],
  'somebody new who is gone again': [async (x) => { const u = person(`uwe${n}`); give(x.device, u); run('DELETE FROM users WHERE id = ?', u); }, false],
  'nobody': [async (x) => give(x.device, null), true],
};

for (const [kind, change] of Object.entries(files)) {
  describe(`a file ${kind}`, () => {
    for (const [what, [happens, stays]] of Object.entries(since)) {
      it(what, async () => {
        n += 1;
        const eva = person(`eva${n}`);
        const ben = person(`ben${n}`);
        const device = (await peers.create({ name: `phone${n}` })).id;
        give(device, eva);
        const ip = row('SELECT allowed_ips FROM peers WHERE id = ?', device).allowed_ips.split('/')[0];
        const route = (domain, acl, filter) => run(`INSERT INTO routes (domain, target_ip, target_port, acl_enabled, ip_filter_enabled, ip_filter_mode, ip_filter_rules) VALUES (?, '192.168.1.5', 80, ?, ?, 'whitelist', ?)`, domain, acl, filter ? 1 : 0, filter).lastInsertRowid;
        const a = route(`a${n}.example.com`, 1, null);
        run('INSERT INTO route_peer_acl (route_id, peer_id) VALUES (?, ?)', a, device);
        route(`b${n}.example.com`, 0, JSON.stringify([{ type: 'ip', value: ip }, { type: 'ip', value: '192.0.2.9' }]));
        const both = [`a${n}.example.com`, `b${n}.example.com`];
        assert.deepEqual(reaches(device), both);

        const file = JSON.parse(JSON.stringify(await backup.createBackup()));
        change(file.data);
        await happens({ device, ben });
        const today = reaches(device);
        const said = backup.getBackupSummary(file);
        await backup.restoreBackup(file);
        const id = row('SELECT id FROM peers WHERE name = ?', `phone${n}`).id;
        assert.deepEqual(reaches(id), stays ? both : today);
        if (!stays) assert.deepEqual(today, [], 'the change itself takes them');
        assert.equal(said.releases.includes(`phone${n}`), !stays, 'said before');
      });
    }
  });
}
