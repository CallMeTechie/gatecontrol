'use strict';
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { setup, teardown } = require('./helpers/setup');

let db, backup, lib, rules, enc;
before(async () => {
  await setup();
  db = require('../src/db/connection').getDb();
  backup = require('../src/services/backup');
  lib = require('../src/services/backupRules');
  rules = require('../src/services/accessRules');
  enc = require('../src/utils/crypto').encrypt('x');
});
after(() => teardown());
beforeEach(() => { for (const t of ['routes', 'peers', 'access_rules']) db.prepare(`DELETE FROM ${t}`).run(); });

const row = (sql, ...a) => db.prepare(sql).get(...a);
const noon = new Date('2027-01-06T12:00:00');
const copy = async () => JSON.parse(JSON.stringify(await backup.createBackup()));
const device = (name, ip, more = {}) => Number(db.prepare('INSERT INTO peers (name, public_key, private_key_encrypted, preshared_key_encrypted, allowed_ips, enabled, hostname) VALUES (?, ?, ?, ?, ?, 1, ?)').run(name, more.key || `key-${name}`, enc, enc, `10.8.0.${ip}/32`, more.hostname || null).lastInsertRowid);
const entry = (domain, more = {}) => Number(db.prepare('INSERT INTO routes (domain, target_ip, target_port, enabled, route_type, l4_protocol, l4_listen_port, description) VALUES (?, ?, 80, 1, ?, ?, ?, ?)').run(domain, '10.0.0.2', more.port ? 'l4' : 'http', more.port ? more.proto || 'tcp' : null, more.port || null, more.description || null).lastInsertRowid);
const closed = (type, id, more = {}) => rules.createRule({ target_type: type, target_id: id, mode: 'allow', schedule: 'Mo 00:00-00:01', ...more });
const denied = (type, id) => rules.isDenied(type, id, noon);
const peer = (name) => row('SELECT id FROM peers WHERE name = ?', name).id;

describe('time rules and a restore', () => {
  it('go along to the new numbers, with everything in them', async () => {
    const d = device('tablet', 50);
    device('handy', 51);
    const ids = [entry('a.example.com'), entry(null, { port: '7000' }), entry(null, { port: '7000', proto: 'udp' })];
    closed('peer', d, { label: 'Nachts', valid_until: '2099-01-01' });
    closed('route', ids[0]);
    closed('route', ids[2]);
    db.prepare("UPDATE access_rules SET enabled = 0 WHERE target_id = ? AND target_type = 'route'").run(ids[2]);
    const file = await copy();
    assert.deepEqual(backup.getBackupSummary(file).rules_lost, []);
    assert.deepEqual((await backup.restoreBackup(file)).rules_lost, []);
    const [a, tcp, udp] = ["domain = 'a.example.com'", "l4_protocol = 'tcp'", "l4_protocol = 'udp'"].map((w) => row(`SELECT id FROM routes WHERE ${w}`).id);
    assert.deepEqual([denied('peer', peer('tablet')), denied('peer', peer('handy')), denied('route', a), rules.listRules('route', tcp).length, rules.listRules('route', udp)[0].enabled], [true, false, true, 0, 0]);
    const r = rules.listRules('peer', peer('tablet'))[0];
    assert.deepEqual([r.label, r.valid_until, r.mode, row('SELECT COUNT(*) AS n FROM access_rules').n], ['Nachts', '2099-01-01', 'allow', 3]);
  });

  it('a device with new keys since: by its name, then the name in the network, then the address in the VPN', async () => {
    for (const change of ["hostname = NULL, allowed_ips = '10.8.0.99/32'", "name = 'anders', allowed_ips = '10.8.0.99/32'", "name = 'anders', hostname = NULL"]) {
      db.prepare('DELETE FROM peers').run();
      db.prepare('DELETE FROM access_rules').run();
      const d = device('tablet', 50, { hostname: 'tab' });
      const file = await copy();
      db.prepare(`UPDATE peers SET public_key = 'neu', ${change} WHERE id = ?`).run(d);
      closed('peer', d);
      assert.deepEqual(lib.look(file.data), [], change);
      await backup.restoreBackup(file);
      assert.equal(denied('peer', peer('tablet')), true, change);
    }
  });

  it('a device that is surely another one does not get them', async () => {
    const d = device('tablet', 50);
    const other = device('handy', 51);
    const file = await copy();
    // today the tablet has the address the phone had, and a new key
    db.prepare("UPDATE peers SET allowed_ips = '10.8.0.52/32' WHERE id = ?").run(other);
    db.prepare("UPDATE peers SET public_key = 'neu', name = 'anders', allowed_ips = '10.8.0.51/32' WHERE id = ?").run(d);
    closed('peer', d);
    assert.deepEqual(lib.look(file.data), ['anders']);
    await backup.restoreBackup(file);
    assert.deepEqual([denied('peer', peer('handy')), row('SELECT COUNT(*) AS n FROM access_rules').n], [false, 0]);
  });

  it('one row takes the rules of one device only: no time of another opens it', async () => {
    const d = device('tablet', 50);
    const file = await copy();
    db.prepare("UPDATE peers SET public_key = 'neu', allowed_ips = '10.8.0.60/32' WHERE id = ?").run(d);
    closed('peer', d);
    const second = device('anderes', 50);
    closed('peer', second, { schedule: 'Mi 00:00-23:59' });
    await backup.restoreBackup(file);
    assert.deepEqual([denied('peer', peer('tablet')), rules.listRules('peer', peer('tablet')).length], [true, 1]);
  });

  it('two entries that look alike are not mixed, but named', async () => {
    const ids = [entry('a.example.com', { description: 'NAS' }), entry('b.example.com', { description: 'NAS' })];
    const file = await copy();
    db.prepare("UPDATE routes SET domain = 'neu-' || domain").run();
    closed('route', ids[0]);
    closed('route', ids[1], { schedule: 'Mi 00:00-23:59' });
    assert.deepEqual(lib.look(file.data), ['neu-a.example.com', 'neu-b.example.com']);
    assert.deepEqual((await backup.restoreBackup(file)).rules_lost, ['neu-a.example.com', 'neu-b.example.com']);
    assert.equal(row('SELECT COUNT(*) AS n FROM access_rules').n, 0);
  });

  it('a device made since goes with its rule; nobody in the file could be it', async () => {
    device('tablet', 50);
    const file = await copy();
    closed('peer', device('neues', 60));
    assert.deepEqual(lib.look(file.data), []);
    await backup.restoreBackup(file);
    assert.equal(row('SELECT COUNT(*) AS n FROM access_rules').n, 0);
  });

  it('a restore that fails leaves them as they were', async () => {
    const d = device('tablet', 50);
    const file = await copy();
    closed('peer', d);
    const was = db.prepare('SELECT * FROM access_rules').all();
    file.data.peers.push({ ...file.data.peers[0] });
    await assert.rejects(backup.restoreBackup(file));
    assert.deepEqual(db.prepare('SELECT * FROM access_rules').all(), was);
    assert.equal(denied('peer', d), true);
  });

  it('the page has the words for it', () => {
    for (const l of ['de', 'en']) for (const k of ['rules_lost', 'rules_done']) assert.match(require(`../src/i18n/${l}.json`)[`st.bk.${k}`], /\{\{names\}\}/);
  });
});
