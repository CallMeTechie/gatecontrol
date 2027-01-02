'use strict';

// Is what an area keeps at its storage target really there (src/services/plugins/mediaCheck.js)?

const crypto = require('node:crypto');
process.env.GC_ENCRYPTION_KEY = process.env.GC_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const supertest = require('supertest');
const { helloPackage, HELLO } = require('./helpers/plugins');
const { setup, teardown, getCsrf } = require('./helpers/setup');
const H = require('./helpers/notify');

let app, agent, csrf, runtime, plugins, areas, targets, dev, tmp, disk, tid;
const API = '/api/v1/plugins';
const PID = 'hello-check';
const manifest = JSON.parse(fs.readFileSync(path.join(HELLO, 'plugin.json'), 'utf8'));
const clone = (v) => JSON.parse(JSON.stringify(v));

const gc = async (fn, ...args) => (await agent.post(`${API}/${PID}/api/gc`).set('X-CSRF-Token', csrf).send({ fn, args })).body;
const put = (area, body) => agent.put(`${API}/${PID}/media/areas/${area}`).set('X-CSRF-Token', csrf).send(body);
const at = (...p) => path.join(disk, PID, ...p);
const YEAR = 365 * 86400000;
function write(rel, text, age = YEAR) {
  const f = at(...rel.split('/'));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
  const t = new Date(Date.now() - age);
  fs.utimesSync(f, t, t);
}
const there = () => {
  const out = [];
  const walk = (d, rel) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) walk(path.join(d, e.name), `${rel}${e.name}/`); else out.push(rel + e.name); } };
  if (fs.existsSync(at())) walk(at(), '');
  return out.sort();
};
async function file(area, p, text = `hier ${p}`) {
  const id = (await supertest(app).put(`/api/v1/client/plugins/${PID}/media`).set('X-API-Token', dev.raw).set('Content-Type', 'application/octet-stream').send(Buffer.from(text)).expect(200)).body.mediaId;
  const r = await gc('media.claim', id, { area, path: p });
  assert.equal(r.ok, true, JSON.stringify(r));
  return id;
}
const row = (id) => H.db().prepare('SELECT * FROM plugin_media WHERE id = ?').get(id);
const paths = (area) => H.db().prepare('SELECT path FROM plugin_media WHERE plugin = ? AND area = ? ORDER BY path').all(PID, area).map((x) => x.path);
/** The worker, until nothing is left to do. */
const settle = async (area) => { for (let i = 0; i < 4; i++) { await areas.tick(); await areas.scanArea(PID, area); } };
const fresh = async (area) => { await gc('media.areas.ensure', area, { label: 'Werkstatt' }); return area; };
const day = new Date().toISOString().slice(0, 10);
/** With a driver that is the real one but for `other`. */
async function withDriver(other, fn) {
  const real = await targets.driverOf(targets.rowOf(tid));
  areas._setDriverForTest(async () => ({ ...real, ...other(real) }));
  try { return await fn(); } finally { areas._setDriverForTest(null); areas._resetHealthForTest(); }
}

before(async () => {
  ({ app, agent } = await setup());
  csrf = getCsrf();
  runtime = require('../src/services/plugins/runtime');
  plugins = require('../src/services/plugins');
  areas = require('../src/services/plugins/mediaAreas');
  targets = require('../src/services/storageTargets');
  dev = H.makeDevice(H.makeUser('check-anna'), { name: 'check-anna-phone' });
  const pack = helloPackage({ overrides: { id: PID, name: { de: 'Hallo', en: 'Hello' }, permissions: { ...clone(manifest.permissions), app: true }, media: { maxBytes: 1e8, types: ['*/*'], quotaDefault: '2TB', areas: true } } });
  const r = await agent.post(API + '/inspect').set('X-CSRF-Token', csrf).set('Content-Type', 'application/octet-stream').send(pack).expect(200);
  await agent.post(API + '/install').set('X-CSRF-Token', csrf).send({ token: r.body.token, accept: true }).expect(200);
  assert.equal(await runtime.waitRunning(PID), true);
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-check-'));
  disk = path.join(tmp, 'platte');
  fs.mkdirSync(disk);
  tid = targets.create('local', { label: 'NAS im Keller', path: disk }).id;
});
after(async () => { areas._setDriverForTest(null); await plugins.stop(); teardown(); fs.rmSync(tmp, { recursive: true, force: true }); });


const key = (id) => row(id).remote_key;
const remote = (id) => path.join(disk, key(id));
const here = (id) => require('../src/services/plugins/media').fileOf(PID, id);
const check = (a, body = {}) => agent.post(`${API}/${PID}/media/areas/${a}/check`).set('X-CSRF-Token', csrf).send(body);
const missing = async (a) => (await agent.get(`${API}/${PID}/media/areas/${a}/missing`).expect(200)).body;
const logged = () => H.db().prepare("SELECT COUNT(*) AS n FROM activity_log WHERE event_type = 'storage_files_missing'").get().n;
const nowhere = (id) => { fs.rmSync(here(id)); H.db().prepare('UPDATE plugin_media SET local = 0 WHERE id = ?').run(id); };
async function area(a, count = 4) {
  await fresh(a);
  const ids = [];
  for (let i = 0; i < count; i++) ids.push(await file(a, `bild ${i}.txt`, `inhalt ${i}`));
  await put(a, { targetId: tid, form: 'blocks' }).expect(200);
  await areas.tick();
  return ids;
}
beforeEach(() => { areas._setDriverForTest(null); areas._resetHealthForTest(); });

describe('is everything at the target', () => {
  it('everything is there: nothing changes, nobody is told', async () => {
    const ids = await area('gut');
    const was = H.db().prepare('SELECT * FROM plugin_media').all();
    const r = (await check('gut').expect(200)).body;
    assert.deepEqual([r.result.files, r.result.missing, r.area.check.lost], [4, 0, 0]);
    assert.deepEqual(H.db().prepare('SELECT * FROM plugin_media').all(), was);
    assert.equal(logged(), 0);
    assert.ok(ids.every((i) => fs.existsSync(remote(i))));
  });
  it('missing there, still here: it goes there again; nowhere: its name, and the entry stays; nothing is deleted', async () => {
    const ids = await area('teils');
    const [back, gone, cut] = ids;
    const at = remote(back);
    fs.rmSync(at);
    fs.rmSync(remote(gone)); nowhere(gone);
    fs.writeFileSync(remote(cut), 'kurz');
    const entries = paths('teils');
    const r = (await check('teils').expect(200)).body;
    assert.deepEqual([r.result.missing, r.result.sent, r.result.lost, r.area.check.lost], [3, 2, 1, 1]);
    await areas.tick();
    for (const i of [back, cut]) { assert.equal(row(i).target_id, tid); assert.equal(fs.statSync(remote(i)).size, fs.statSync(here(i)).size); }
    assert.deepEqual(paths('teils'), entries);
    assert.deepEqual(await missing('teils'), { ok: true, files: [], count: 1, more: 0, others: 1, nobody: 0, sealed: false }, 'somebody else\'s: no name');
    assert.equal(logged(), 1);
    await check('teils').expect(200);
    assert.equal(logged(), 1, 'told once');
    // somebody put it back from a backup
    fs.copyFileSync(here(back), remote(gone)); H.db().prepare('UPDATE plugin_media SET remote_size = ? WHERE id = ?').run(fs.statSync(here(back)).size, gone);
    assert.equal((await check('teils').expect(200)).body.area.check.lost, 0);
  });
  it('not one file of the target is there: it may be the wrong disk, so nothing goes there before the administrator says so', async () => {
    const other = path.join(tmp, 'leer');
    fs.mkdirSync(other);
    const t = targets.create('local', { label: 'Andere', path: other }).id;
    const a = await fresh('leer');
    const ids = [await file(a, 'eins.txt'), await file(a, 'zwei.txt')];
    await put(a, { targetId: t, form: 'blocks' }).expect(200);
    await areas.tick();
    fs.rmSync(other, { recursive: true }); fs.mkdirSync(other);
    nowhere(ids[1]);
    const r = (await check(a).expect(200)).body;
    await areas.tick();
    assert.deepEqual([r.area.check.none, r.area.check.here, r.area.check.lost, r.result.sent, fs.readdirSync(other).length], [true, 1, 1, 0, 0]);
    assert.equal(row(ids[0]).target_id, t);
    const s = (await check(a, { send: true }).expect(200)).body;
    await areas.tick();
    assert.deepEqual([s.area.check.none, s.result.sent, fs.existsSync(path.join(other, key(ids[0]))), (await missing(a)).count], [false, 1, true, 1]);
  });
  it('a target that does not answer, or only half: nothing is said and nothing changes', async () => {
    const ids = await area('stumm');
    const real = await targets.driverOf(targets.rowOf(tid));
    const was = H.db().prepare('SELECT * FROM plugin_media').all();
    const silent = async () => { throw new targets.StorageError('unreachable', 'silent'); };
    for (const d of [{ ...real, list: silent }, { ...real, list: async () => [], head: silent }]) {
      areas._resetHealthForTest(); areas._setDriverForTest(async () => d);
      assert.equal((await check('stumm').expect(409)).body.code, 'not_now');
      assert.deepEqual(H.db().prepare('SELECT * FROM plugin_media').all(), was);
    }
    // a list that is behind: each file it does not name is asked for itself
    areas._resetHealthForTest(); areas._setDriverForTest(async () => ({ ...real, list: async () => [] }));
    assert.equal((await check('stumm').expect(200)).body.result.missing, 0);
    // without a list (cloud storage)
    areas._setDriverForTest(async () => ({ ...real, list: undefined }));
    assert.deepEqual([(await check('stumm').expect(200)).body.result.files, ids.length], [4, 4]);
  });
  it('names only for whoever owns the file: the administrator their own, everybody in their portal; nobody of a sealed area; never in a notice, the log or to Claude', async () => {
    const C = require('../src/services/plugins/mediaCheck');
    const admin = H.db().prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get().id;
    const anna = H.db().prepare('SELECT owner_user_id AS id FROM plugin_media WHERE owner_user_id IS NOT NULL LIMIT 1').get().id;
    const told = [];
    const hub = require('../src/services/notify/hub');
    const real = hub.emitFilesMissing;
    hub.emitFilesMissing = (x) => { told.push(x); return real(x); };
    try {
      for (const a of ['namen', 'versiegelt']) {
        const ids = await area(a, 3);
        if (a === 'versiegelt') H.db().prepare("UPDATE plugin_media_areas SET sealed = 1 WHERE area = 'versiegelt'").run();
        H.db().prepare('UPDATE plugin_media SET owner_user_id = ? WHERE id = ?').run(admin, ids[0]);
        H.db().prepare('UPDATE plugin_media SET owner_user_id = NULL WHERE id = ?').run(ids[2]);
        for (const i of ids) { fs.rmSync(remote(i)); nowhere(i); }
        await check(a).expect(200);
      }
    } finally { hub.emitFilesMissing = real; }
    assert.deepEqual([(await missing('namen')).files.map((f) => f.path), (await missing('namen')).others, (await missing('namen')).nobody], [['bild 0.txt'], 1, 1]);
    assert.deepEqual(await missing('versiegelt'), { ok: true, files: [], count: 3, more: 0, others: 3, nobody: 0, sealed: true });
    // (of earlier tests as well; of the sealed area nothing)
    assert.equal(C.ownLost(anna).files.filter((f) => f.path === 'bild 1.txt').length, 1);
    assert.ok(!JSON.stringify(C.ownLost(anna)).includes('bild 0'));
    assert.deepEqual(told.map((x) => [x.userId, x.count]).sort(), [[admin, 1], [anna, 1]].sort());
    assert.equal((await agent.get('/api/v1/me/profile/missing-files').expect(200)).body.files.every((f) => f.path === 'bild 0.txt'), true);
    const out = [H.db().prepare("SELECT message, details FROM activity_log WHERE event_type = 'storage_files_missing'").all(), H.db().prepare("SELECT title, body, data FROM notifications WHERE event_type = 'storage_files_missing'").all(),
      (await agent.get(`${API}/${PID}/media/areas`).expect(200)).body];
    assert.ok(out[1].length > 0);
    assert.ok(!/bild \d/.test(JSON.stringify(out)), 'no name');
    // Claude: what it may look up says nothing, the names are not callable
    const X = require('../src/services/mcp/catalog/exceptions');
    assert.equal(X.exceptionOf('GET /plugins/:id/media/areas/:area/missing').why, 'names');
    const { shape } = require('../src/services/mcp/shape');
    const e = require('../src/services/mcp/catalog').all().get('plugins.storage_areas');
    assert.ok(!/bild \d/.test(JSON.stringify(shape(out[2], e.out).value)));
  });
  it('while files are missing, before the first look, or with the wrong disk: no copy leaves this server, however full it is', async () => {
    const C = require('../src/services/plugins/mediaCheck');
    const ids = await area('halten');
    const big = await file('halten', 'gross.bin');
    await areas.tick();
    const full = (on) => H.db().prepare("UPDATE plugin_media SET bytes = ?, missing_since = '2026-01-01' WHERE id = ?").run(on ? 900000000000000 : 1, big);
    const local = () => ids.map((i) => row(i).local);
    H.db().prepare('UPDATE plugin_media SET accessed_at = ?').run('2000-01-01T00:00:00.000Z');
    const bytes = row(big).bytes;
    full(true); await areas.evict();
    assert.deepEqual(local(), [1, 1, 1, 1], 'nobody has looked yet');
    // one is nowhere
    H.db().prepare('UPDATE plugin_media SET bytes = ? WHERE id = ?').run(bytes, big);
    fs.rmSync(remote(ids[0])); nowhere(ids[0]);
    await check('halten').expect(200);
    full(true); await areas.evict();
    assert.deepEqual(local(), [0, 1, 1, 1], 'one is missing');
    assert.equal((await check('halten', { known: true }).expect(200)).body.area.check.known, true);
    const log = H.db().prepare("SELECT details, created_at FROM activity_log WHERE event_type = 'plugin_media_area_missing_known' ORDER BY id DESC LIMIT 1").get();
    const d = JSON.parse(log.details);
    assert.deepEqual([d.area, d.count, Number.isInteger(d.userId), !!log.created_at], ['halten', 1, true, true]);
    await areas.evict();
    assert.deepEqual(local(), [0, 0, 0, 0], 'known: the others may go, they are at the target');
    H.db().prepare('UPDATE plugin_media SET bytes = ? WHERE id = ?').run(bytes, big);
    // one more is missing: that is news
    fs.rmSync(remote(ids[1]));
    await check('halten').expect(200);
    assert.ok(C.keeps().has(`${PID}/halten`));
    assert.ok(!C.keeps().has(`${PID}/gut`));
    await check('gut', { known: true }).expect(409);
  });
  it('one file that may not be read counts as not known and its copy stays; a folder that cannot be listed: each file is asked; nothing readable: later, and the page says why', async () => {
    const C = require('../src/services/plugins/mediaCheck');
    const ids = await area('rechte');
    const bad = key(ids[1]);
    const denied = () => { throw new targets.StorageError('denied', 'no'); };
    let lists = 0;
    await withDriver((real) => ({ list: async () => { lists++; return denied(); }, head: async (k) => (k === bad ? denied() : real.head(k)) }), async () => {
      const r = (await check('rechte').expect(200)).body.result;
      assert.deepEqual([r.files, r.missing, r.unclear], [4, 0, 1]);
      assert.ok(!C.keeps().has(`${PID}/rechte`));
      assert.equal(areas.info(PID, 'rechte', { admin: true }).check.unclear, 1);
    });
    H.db().prepare("UPDATE plugin_media_areas SET checked_at = '2000-01-01T00:00:00.000Z' WHERE area = 'rechte'").run();
    lists = 0;
    await withDriver(() => ({ list: async () => { lists++; return denied(); }, head: async () => denied() }), async () => {
      for (let i = 0; i < 5; i++) await C.run();
      assert.ok(lists >= 1);
      const before = lists;
      await C.run();
      assert.equal(lists, before, 'not again at once');
      assert.equal(areas.info(PID, 'rechte', { admin: true }).check.error, 'unreadable');
      const again = () => JSON.parse(areas.rowOf(PID, 'rechte').check_retry);
      const wait = Date.parse(again().next) - Date.now();
      await check('rechte').expect(409);
      assert.ok(Date.parse(again().next) - Date.now() > wait * 1.5, 'longer each time');
    });
    await C.run(Date.now() + 3 * 3600000);
    assert.deepEqual([areas.rowOf(PID, 'rechte').check_retry, areas.info(PID, 'rechte', { admin: true }).check.error], [null, null]);
  });
  it('a disk that is not mounted, with a new file in its empty folder, or that comes back during the look: nobody is told, nothing goes there', async () => {
    const C = require('../src/services/plugins/mediaCheck');
    const hub = require('../src/services/notify/hub');
    const real0 = hub.emitFilesMissing;
    let told = 0;
    hub.emitFilesMissing = () => { told++; };
    const second = path.join(tmp, 'weg');
    fs.mkdirSync(second);
    const own = targets.create('local', { label: 'Weg', path: second }).id;
    const ids = [];
    await fresh('weg');
    for (let i = 0; i < 6; i++) ids.push(await file('weg', `bild ${i}.txt`));
    await put('weg', { targetId: own, form: 'blocks' }).expect(200);
    await areas.tick();
    await new Promise((r) => { setTimeout(r, 20); });
    assert.equal((await C.check(PID, 'weg')).missing, 0);
    nowhere(ids[0]); nowhere(ids[1]);
    fs.renameSync(second, `${second}.echt`);
    fs.mkdirSync(second);
    await new Promise((r) => { setTimeout(r, 20); });
    const added = await file('weg', 'neu.txt');
    await areas.tick();
    assert.equal(row(added).target_id, own);
    const r = await C.check(PID, 'weg');
    assert.deepEqual([r.none, r.missing, r.files, r.sent], [true, 6, 7, 0]);
    assert.ok(ids.every((i) => row(i).target_id === own && !row(i).lost_at));
    // it is mounted while the second look is under way
    let heads = 0;
    const real = await targets.driverOf(targets.rowOf(own));
    areas._setDriverForTest(async () => ({ ...real, head: async (k) => { if (++heads === 4) { fs.rmSync(second, { recursive: true }); fs.renameSync(`${second}.echt`, second); } return real.head(k); } }));
    assert.equal(await C.check(PID, 'weg'), null);
    areas._setDriverForTest(null);
    assert.equal(JSON.parse(areas.rowOf(PID, 'weg').check_retry).error, 'moved_mount');
    const last = await C.check(PID, 'weg');
    hub.emitFilesMissing = real0;
    assert.equal(told, 0, 'nobody heard of it');
    assert.deepEqual([last.none, last.missing, last.sent], [false, 1, 1], 'only the file that went into the empty folder goes again');
  });
  it('„Ist mir bekannt“ is about these files: others that are missing later are news; a file with its second name is not missing', async () => {
    const C = require('../src/services/plugins/mediaCheck');
    const ids = await area('andere', 6);
    await check('andere').expect(200);
    for (const i of ids.slice(0, 2)) { fs.renameSync(remote(i), `${remote(i)}.x`); nowhere(i); }
    await check('andere').expect(200);
    assert.equal((await check('andere', { known: true }).expect(200)).body.area.check.known, true);
    assert.ok(!C.keeps().has(`${PID}/andere`));
    for (const i of ids.slice(0, 2)) fs.renameSync(`${remote(i)}.x`, remote(i));
    for (const i of ids.slice(2, 4)) { fs.rmSync(remote(i)); nowhere(i); }
    const before = logged();
    assert.equal((await C.check(PID, 'andere')).lost, 2);
    assert.deepEqual([logged() - before, C.keeps().has(`${PID}/andere`), areas.info(PID, 'andere', { admin: true }).check.known], [1, true, false]);
    // noted for another target at the same place
    const t2 = targets.create('local', { label: 'Zweiter Name', path: disk }).id;
    const p = `${PID}/andere/.gcdrive/gone-${'b'.repeat(24)}`;
    const k = key(ids[4]);
    nowhere(ids[4]);
    fs.mkdirSync(path.dirname(path.join(disk, p)), { recursive: true });
    fs.renameSync(path.join(disk, k), path.join(disk, p));
    H.db().prepare("INSERT INTO plugin_media_gone (target_id, remote_key, parked, next_at) VALUES (?, ?, ?, '2099-01-01')").run(t2, k, p);
    await C.check(PID, 'andere');
    assert.equal(row(ids[4]).lost_at, null);
    fs.renameSync(path.join(disk, p), path.join(disk, k));
    H.db().prepare('DELETE FROM plugin_media_gone WHERE target_id = ?').run(t2);
  });
  it('by itself: each area once after the update, then once a week; readable areas have their own scan', async () => {
    const C = require('../src/services/plugins/mediaCheck');
    const a = await fresh('lesbar');
    await file(a, 'x.txt');
    await put(a, { targetId: tid, form: 'files' }).expect(200);
    await areas.tick();
    H.db().prepare('UPDATE plugin_media_areas SET checked_at = NULL').run();
    await C.run();
    const when = () => Object.fromEntries(H.db().prepare('SELECT area, checked_at FROM plugin_media_areas WHERE plugin = ?').all(PID).map((x) => [x.area, x.checked_at]));
    const first = when();
    assert.ok(first.gut && !first.lesbar);
    await C.run();
    assert.deepEqual(when(), first);
    await C.run(Date.now() + 8 * 86400000);
    assert.notEqual(when().gut, first.gut);
  });
});
