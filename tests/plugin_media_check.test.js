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
    assert.deepEqual((await missing('teils')).files.map((f) => f.path), ['bild 1.txt']);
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
    assert.deepEqual([s.area.check.none, s.result.sent, fs.existsSync(path.join(other, key(ids[0]))), (await missing(a)).files.length], [false, 1, true, 1]);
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
