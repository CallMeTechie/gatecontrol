'use strict';

// A network change is on trial, and a backup is put in (docs/feature-net-trial.md, docs/handbuch/07-faq.md): the trial ends with the old
// state, and neither the backup made before nor the copy of the database makes for good what was only tried out.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, teardown } = require('./helpers/setup');

const GOOD = [true, '192.168.9.1', '192.0.2.1'];
let conn, trials, dns, features, gateways, backup, settings, auto, copies;
let g = 0;

before(async () => {
  await setup();
  conn = require('../src/db/connection');
  require('../src/services/license')._overrideForTest({ api_tokens: true, gateway_peers: 40, vpn_peers: -1, http_routes: -1 });
  trials = require('../src/services/netTrial');
  dns = require('../src/services/homeDns');
  features = require('../src/services/gatewayFeatures');
  gateways = require('../src/services/gateways');
  backup = require('../src/services/backup');
  settings = require('../src/services/settings');
  auto = require('../src/services/autobackup');
  copies = require('../src/db/preMigrationBackup');
  gateways.notifyConfigChanged = async () => {};
  require('../src/services/peers').rewriteWgConfig = async () => {};
  require('../src/services/routes').syncToCaddy = async () => {};
});
after(() => teardown());

const db = () => conn.getDb();
const TRY = {
  gateway_dns: (gw) => dns.setGeneral(gw, { enabled: false }),
  gateway_uplink: (gw) => features.set(gw, { uplink: { router: '192.168.9.2' } }),
  vpn_dns: () => settings.set('custom_dns', '192.0.2.99'),
};
/** The server is stopped, the copy takes the place of its database, and it is started again. */
function putCopy(name) {
  const file = db().name;
  const copy = copies.snapshotPath(file, name);
  trials.stop();
  conn.closeDb();
  for (const x of ['-wal', '-shm']) fs.rmSync(file + x, { force: true });
  fs.copyFileSync(copy, file);
}

describe('a backup is put in while a change is on trial', () => {
  for (const place of Object.keys(TRY)) {
    for (const end of ['the time is over', 'some of it is left', 'the machine was started again']) {
      it(`${place}; with the copy of the database afterwards: ${end}`, async () => {
        for (const x of copies.listSnapshots(db().name)) copies.removeSnapshot(db().name, x.name);
        const userId = db().prepare('SELECT id FROM users LIMIT 1').get().id;
        const gw = (await gateways.createGateway({ name: `pi-${++g}` })).peer.id;
        db().prepare('UPDATE gateway_meta SET alive = 1, last_seen_at = 1, last_health = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: { capabilities: ['failover-uplink', 'dns'] } }), gw);
        dns.setGeneral(gw, { enabled: true });
        features.set(gw, { uplink: { enabled: true, router: '192.168.9.1' } });
        settings.set('custom_dns', '192.0.2.1');
        const state = () => [dns.get(gw).enabled, features.get(gw).uplink.router, settings.get('custom_dns', null)];
        const clock = trials._clock.now;
        let at = { wall: Date.now(), up: 5000000, boot: 'one' };
        const wait = (ms) => { at = { ...at, wall: at.wall + ms, up: at.up + ms }; };
        trials._clock.now = () => ({ ...at });
        try {
          const old = JSON.parse(JSON.stringify(await backup.createBackup()));
          await trials.run({ place, ...(place === 'vpn_dns' ? {} : { gateway: gw }), userId, change: async () => TRY[place](gw) });
          assert.notDeepEqual(state(), GOOD);

          const r = await backup.restoreBackup(old, { before: auto.runBeforeRestore });
          assert.deepEqual([state(), trials.running()], [GOOD, null]);
          wait(200000);
          await trials._look();
          assert.deepEqual(state(), GOOD, 'nothing comes afterwards');

          // the whole backup made before: only what was there before the trial
          const file = JSON.parse(fs.readFileSync(path.join(auto.BACKUP_DIR, r.backup), 'utf8'));
          assert.doesNotMatch(JSON.stringify(file.data), /192\.168\.9\.2(?!\d)|192\.0\.2\.99/);
          await backup.restoreBackup(file);
          assert.deepEqual(state(), GOOD);

          // the copy is the database as it was: with the trial, which goes on or ends
          putCopy(r.copy);
          assert.equal(db().prepare("SELECT COUNT(*) AS n FROM net_trials WHERE state = 'trial'").get().n, 1);
          if (end === 'some of it is left') wait(-190000);
          if (end === 'the machine was started again') at = { wall: at.wall, up: 1000, boot: 'two' };
          trials.beforeStart();
          await trials.start();
          if (end === 'some of it is left') { assert.equal(trials.running().place, place); wait(190000); await trials._look(); }
          assert.deepEqual([state(), trials.running()], [GOOD, null]);
          assert.equal(db().prepare('SELECT state FROM net_trials ORDER BY id DESC LIMIT 1').get().state, 'returned');
        } finally { trials.stop(); trials._clock.now = clock; }
      });
    }
  }
});
