'use strict';

// Files GateControl does not know in the folder of an area on a storage target (src/services/plugins/mediaFound.js): the administrator is
// asked, until then they do not appear and nothing is written there.

const crypto = require('node:crypto');
process.env.GC_ENCRYPTION_KEY = process.env.GC_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const supertest = require('supertest');
const { helloPackage, HELLO } = require('./helpers/plugins');
const { setup, teardown, getCsrf } = require('./helpers/setup');
const H = require('./helpers/notify');

let app, agent, csrf, runtime, plugins, areas, found, targets, dev, tmp, disk, tid;
const API = '/api/v1/plugins';
const PID = 'hello-found';
const manifest = JSON.parse(fs.readFileSync(path.join(HELLO, 'plugin.json'), 'utf8'));
const clone = (v) => JSON.parse(JSON.stringify(v));

const gc = async (fn, ...args) => (await agent.post(`${API}/${PID}/api/gc`).set('X-CSRF-Token', csrf).send({ fn, args })).body;
const put = (area, body) => agent.put(`${API}/${PID}/media/areas/${area}`).set('X-CSRF-Token', csrf).send(body);
const decide = (area, body) => agent.post(`${API}/${PID}/media/areas/${area}/found`).set('X-CSRF-Token', csrf).send(body);
const view = async (area) => (await agent.get(`${API}/${PID}/media/areas`).expect(200)).body.areas.find((a) => a.area === area);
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
const settle = async (area) => { for (let i = 0; i < 4; i++) { await found.run(); await areas.tick(); await areas.scanArea(PID, area); } };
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
  found = require('../src/services/plugins/mediaFound');
  targets = require('../src/services/storageTargets');
  dev = H.makeDevice(H.makeUser('found-anna'), { name: 'found-anna-phone' });
  const pack = helloPackage({ overrides: { id: PID, name: { de: 'Hallo', en: 'Hello' }, permissions: { ...clone(manifest.permissions), app: true }, media: { maxBytes: 1e8, types: ['*/*'], quotaDefault: '2TB', areas: true } } });
  const r = await agent.post(API + '/inspect').set('X-CSRF-Token', csrf).set('Content-Type', 'application/octet-stream').send(pack).expect(200);
  await agent.post(API + '/install').set('X-CSRF-Token', csrf).send({ token: r.body.token, accept: true }).expect(200);
  assert.equal(await runtime.waitRunning(PID), true);
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-found-'));
  disk = path.join(tmp, 'platte');
  fs.mkdirSync(disk);
  tid = targets.create('local', { label: 'NAS im Keller', path: disk }).id;
});
after(async () => { areas._setDriverForTest(null); await plugins.stop(); teardown(); fs.rmSync(tmp, { recursive: true, force: true }); });

describe('the place of an area is changed on the page', () => {
  it('nothing there: as before', async () => {
    const a = await fresh('leer');
    const id = await file(a, 'a.txt');
    const r = await put(a, { targetId: tid }).expect(200);
    assert.deepEqual([r.body.area.found, r.body.area.aside], [null, []]);
    await settle(a);
    assert.equal(row(id).target_id, tid);
    assert.equal(areas.rowOf(PID, a).look, 0);
    // to the server and back: its own files cause no question
    await put(a, { targetId: null }).expect(200);
    await put(a, { targetId: tid }).expect(200);
  });

  it('files there: asked with how many, how large, how new — never a name — and nothing has changed', async () => {
    const a = await fresh('fragen');
    write('fragen/Privat/Steuer.pdf', 'xyz', 3 * YEAR);
    write('fragen/b.txt', '12345', YEAR);
    write('fragen/leer.txt', '');
    const was = there();
    const r = await put(a, { targetId: tid }).expect(409);
    assert.equal(r.body.code, 'found');
    assert.deepEqual([r.body.found.count, r.body.found.bytes, r.body.found.more, r.body.found.changed], [2, 8, false, false]);
    assert.ok(Math.abs(Date.parse(r.body.found.newest) - (Date.now() - YEAR)) < 60000);
    assert.ok(!/Steuer|Privat|b\.txt/.test(r.text));
    assert.equal((await view(a)).target.id, null);
    // only with a decision about exactly this
    await put(a, { targetId: tid, found: { what: 'egal', token: r.body.found.token } }).expect(409);
    write('fragen/c.txt', 'neu dazu', YEAR / 2);
    const again = await put(a, { targetId: tid, found: { what: 'take', token: r.body.found.token } }).expect(409);
    assert.deepEqual([again.body.found.count, again.body.found.changed], [3, true]);
    assert.equal((await view(a)).target.id, null);
    assert.deepEqual(there().filter((f) => f !== 'fragen/c.txt'), was);
  });

  it('taken in: they appear; one with the name of a file of the area becomes a conflict copy, both are there', async () => {
    const a = 'fragen';
    const id = await file(a, 'b.txt', 'vom Server');
    const { token } = (await put(a, { targetId: tid }).expect(409)).body.found;
    await put(a, { targetId: tid, found: { what: 'take', token } }).expect(200);
    await settle(a);
    const p = paths(a);
    assert.equal(p.length, 4, p.join());
    assert.ok(p.includes('Privat/Steuer.pdf') && p.includes('c.txt') && p.includes('b.txt') && p.some((x) => /^b \(Konflikt .*\)\.txt$/.test(x)), p.join());
    assert.equal(row(id).target_id, tid);
    assert.equal(fs.readFileSync(at('fragen', 'b.txt'), 'utf8'), 'vom Server');
    assert.ok(!areas.rowOf(PID, a).moving);
  });

  it('put aside: the folder has another name, nothing is gone or written over, and the name is still there later', async () => {
    const a = await fresh('weg');
    write('weg/alt/1.txt', 'eins');
    write('weg/2.txt', 'zwei');
    write(`weg (${day})/schon.txt`, 'früher');
    const id = await file(a, '2.txt', 'neu');
    const { token } = (await put(a, { targetId: tid }).expect(409)).body.found;
    const r = await put(a, { targetId: tid, found: { what: 'aside', token } }).expect(200);
    const name = `${PID}/weg (${day} 2)`;
    assert.deepEqual(r.body.area.aside.map((x) => x.name), [name]);
    await settle(a);
    assert.equal(fs.readFileSync(at(`weg (${day})`, 'schon.txt'), 'utf8'), 'früher');
    assert.equal(fs.readFileSync(at(`weg (${day} 2)`, '2.txt'), 'utf8'), 'zwei');
    assert.equal(fs.readFileSync(at(`weg (${day} 2)`, 'alt', '1.txt'), 'utf8'), 'eins');
    assert.equal(fs.readFileSync(at('weg', '2.txt'), 'utf8'), 'neu');
    assert.deepEqual([paths(a), row(id).target_id], [['2.txt'], tid]);
    assert.deepEqual((await view(a)).aside.map((x) => x.name), [name]);
  });

  it('it fails: everything stays, the place as well', async () => {
    const a = await fresh('fehler');
    write('fehler/1.txt', 'eins');
    const { token } = (await put(a, { targetId: tid }).expect(409)).body.found;
    const r = await withDriver(() => ({ moveFolder: async () => { throw new targets.StorageError('denied', 'read only'); } }), () => put(a, { targetId: tid, found: { what: 'aside', token } }));
    assert.deepEqual([r.status, r.body.code], [502, 'denied']);
    const v = await view(a);
    assert.deepEqual([v.target.id, v.moving, v.aside], [null, null, []]);
    assert.ok(there().includes('fehler/1.txt'));
  });

  it('too many to count: „more than“, and the decision counts', async () => {
    const a = await fresh('viele');
    await withDriver(() => ({ list: async (p, o) => { assert.ok(o.max && o.within); return Object.assign([{ key: `${PID}/viele/1.txt`, size: 5, mtime: Date.now() - YEAR }], { more: true }); } }), async () => {
      const f = (await put(a, { targetId: tid }).expect(409)).body.found;
      assert.equal(f.more, true);
      await put(a, { targetId: tid, found: { what: 'take', token: f.token } }).expect(200);
    });
  });

  it('blocks nobody can read, and an area that is at the target already: no question', async () => {
    const a = await fresh('bloecke');
    write('bloecke/1.txt', 'eins');
    await put(a, { targetId: tid, form: 'blocks' }).expect(200);
    // readable now: what lies there would appear
    assert.equal((await put(a, { form: 'files' }).expect(409)).body.code, 'found');
    const old = await fresh('vorher');
    H.db().prepare("UPDATE plugin_media_areas SET target_id = ?, form = 'files' WHERE plugin = ? AND area = ?").run(tid, PID, old); // from before the update
    write('vorher/von-der-NAS.txt', 'eins');
    await settle(old);
    assert.deepEqual(paths(old), ['von-der-NAS.txt']);
    assert.equal((await view(old)).found, null);
  });
});

describe('an area waits', () => {
  /** Changed while the target does not answer; then it does. */
  async function later(a) {
    await fresh(a);
    await withDriver(() => ({ list: async () => { throw new targets.StorageError('unreachable', 'down'); } }), () => put(a, { targetId: tid }).expect(200));
  }

  it('found only later: nothing appears, nothing is written there, new files stay here, and the log says so once', async () => {
    await later('spaeter');
    write('spaeter/fremd.txt', 'fremd');
    const was = there();
    const id = await file('spaeter', 'neu.txt');
    await settle('spaeter');
    assert.deepEqual(there(), was);
    assert.deepEqual([paths('spaeter'), row(id).target_id, row(id).local], [['neu.txt'], null, 1]);
    const v = await view('spaeter');
    assert.deepEqual([v.found.count, v.found.bytes, v.found.error], [1, 5, null]);
    assert.equal(H.db().prepare("SELECT COUNT(*) AS n FROM activity_log WHERE event_type = 'plugin_media_area_found'").get().n, 1);
    // the plugin hears nothing of it
    assert.equal('found' in (await gc('media.areas.info', 'spaeter')).result, false);
  });

  it('decided about what was shown only; then taken in', async () => {
    const { token } = (await view('spaeter')).found;
    await decide('spaeter', { what: 'take', token: 'x' }).expect(409);
    await decide('spaeter', { what: 'weg', token }).expect(400);
    write('spaeter/fremd2.txt', 'noch einer');
    const r = await decide('spaeter', { what: 'take', token }).expect(200);
    assert.deepEqual([r.body.area.found.count, r.body.area.found.changed], [2, true], 'others now: asked again');
    await decide('spaeter', { what: 'take', token: r.body.area.found.token }).expect(200);
    await settle('spaeter');
    assert.deepEqual(paths('spaeter'), ['fremd.txt', 'fremd2.txt', 'neu.txt']);
    assert.ok(there().includes('spaeter/neu.txt'));
    await decide('spaeter', { what: 'take', token }).expect(404);
  });

  it('an older backup on a server set up anew: what came after it is asked about and put aside one by one, its own files stay', async () => {
    const a = await fresh('alt');
    const id = await file(a, 'bekannt.txt');
    await put(a, { targetId: tid }).expect(200);
    await settle(a);
    const saved = await areas.exportAreas(PID);
    write('alt/Ordner/danach.txt', 'danach');
    H.db().prepare('DELETE FROM plugin_media WHERE plugin = ? AND area = ?').run(PID, a);
    areas.importAreas(PID, { areas: saved.areas.filter((x) => x.area === a), files: saved.files.filter((x) => x.area === a) });
    await settle(a);
    const f = (await view(a)).found;
    assert.equal(f.count, 1);
    assert.deepEqual(paths(a), ['bekannt.txt']);
    const r = (await decide(a, { what: 'aside', token: f.token }).expect(200)).body.area;
    assert.deepEqual([r.found, r.aside.map((x) => x.name)], [null, [`${PID}/alt (${day})`]]);
    await settle(a);
    assert.equal(fs.readFileSync(at(`alt (${day})`, 'Ordner', 'danach.txt'), 'utf8'), 'danach');
    assert.ok(fs.existsSync(at('alt', 'bekannt.txt')));
    assert.deepEqual([paths(a), row(id).target_id], [['bekannt.txt'], tid]);
  });

  it('putting aside fails on the way: what is left is shown again; the next time it goes on', async () => {
    const a = await fresh('halb');
    await file(a, 'bekannt.txt');
    await put(a, { targetId: tid }).expect(200);
    await settle(a);
    for (const x of ['1', '2', '3']) write(`halb/${x}.txt`, x);
    H.db().prepare('UPDATE plugin_media_areas SET look = 1 WHERE plugin = ? AND area = ?').run(PID, a);
    await found.run();
    const f = (await view(a)).found;
    let n = 0;
    const left = await withDriver((real) => ({ move: async (x, y) => { if (++n > 1) throw new targets.StorageError('denied', 'no'); return real.move(x, y); } }),
      async () => (await decide(a, { what: 'aside', token: f.token }).expect(200)).body.area.found);
    assert.deepEqual([left.error, left.count], ['denied', 2]);
    await decide(a, { what: 'aside', token: left.token }).expect(200);
    const all = there().filter((x) => x.startsWith('halb'));
    assert.equal(all.length, 4, all.join());
    assert.deepEqual(all.filter((x) => x.startsWith('halb/')), ['halb/bekannt.txt']);
  });

  it('the folder may not be renamed, or the connection ends on the way: nothing has changed, the area still waits', async () => {
    await later('fest');
    write('fest/a/1.txt', 'eins');
    const id = await file('fest', 'neu.txt');
    await found.run();
    const was = there();
    const f = (await view('fest')).found;
    const no = await withDriver(() => ({ moveFolder: async () => { throw new targets.StorageError('denied', 'read only'); } }), async () => (await decide('fest', { what: 'aside', token: f.token }).expect(200)).body.area);
    assert.deepEqual([no.found.error, no.found.count, no.aside], ['denied', 1, []]);
    // ended: it is tried again, until then it waits as well
    const gone = await withDriver(() => ({ moveFolder: async () => { throw new targets.StorageError('unreachable', 'reset'); } }), async () => (await decide('fest', { what: 'aside', token: no.found.token }).expect(200)).body.area);
    assert.deepEqual([gone.deciding, gone.aside], [true, []]);
    await areas.tick();
    assert.deepEqual([there(), paths('fest'), row(id).target_id], [was, ['neu.txt'], null]);
    await settle('fest');
    assert.equal(fs.readFileSync(at(`fest (${day})`, 'a', '1.txt'), 'utf8'), 'eins');
    assert.deepEqual([row(id).target_id, paths('fest')], [tid, ['neu.txt']]);
  });

  it('the question stays with the place: changed to another target and back, or that target removed, it is asked again', async () => {
    const dir = (x) => { const d = path.join(tmp, x); fs.mkdirSync(d); return targets.create('local', { label: x, path: d }).id; };
    const t2 = dir('umweg');
    const t3 = dir('umweg-weg');
    for (const [a, way] of [['umweg-hin', t2], ['umweg-raus', t3]]) {
      await later(a);
      write(`${a}/Privat/Steuer.pdf`, 'geheim');
      await file(a, 'neu.txt');
      await found.run();
      assert.equal((await view(a)).found.count, 1);
      const q = H.db().prepare('SELECT moving, moving_to, target_id FROM plugin_media_areas WHERE area = ?');
      // the area stands at the target it waits for
      H.db().prepare('UPDATE plugin_media_areas SET target_id = ?, moving = 0, moving_to = NULL WHERE area = ?').run(tid, a);
      await put(a, { targetId: way }).expect(200);
      assert.deepEqual(q.get(a), { moving: 1, moving_to: way, target_id: tid });
      if (way === t2) {
        const r = await put(a, { targetId: tid }).expect(409);
        assert.deepEqual([r.body.code, r.body.found.count], ['found', 1]);
      } else {
        fs.rmSync(path.join(tmp, 'umweg-weg'), { recursive: true });
        await areas.removeForGood(t3, { name: 'umweg-weg', filesGone: true });
      }
      await settle(a);
      assert.ok(!paths(a).includes('Privat/Steuer.pdf'), a);
    }
    assert.equal((await view('umweg-raus')).found.count, 1);
  });

  it('an area in blocks was never asked: readable by way of another target and back, or that target removed, it is', async () => {
    const dir = (x) => { const d = path.join(tmp, x); fs.mkdirSync(d); return targets.create('local', { label: x, path: d }).id; };
    for (const [a, back] of [['block-hin', { targetId: tid, form: 'files' }], ['block-ohne', { targetId: tid }], ['block-raus', null]]) {
      await fresh(a);
      await file(a, 'mein.txt');
      await put(a, { targetId: tid, form: 'blocks' }).expect(200);
      await settle(a);
      write(`${a}/Privat/Steuer.pdf`, 'geheim');
      const way = dir(`weg-${a}`);
      await put(a, { targetId: way, form: 'files' }).expect(200);
      if (back) assert.equal((await put(a, back).expect(409)).body.code, 'found');
      else {
        fs.rmSync(path.join(tmp, `weg-${a}`), { recursive: true });
        await areas.removeForGood(way, { name: `weg-${a}`, filesGone: true });
      }
      await settle(a);
      assert.deepEqual(paths(a), ['mein.txt'], a);
    }
    await found.run();
    assert.equal((await view('block-raus')).found.count, 1);
  });

  it('a count that ends early with nothing found is no „nothing there“: nothing goes there before it is known', async () => {
    const a = await fresh('langsam');
    write('langsam/alt.txt', 'alt');
    const id = await file(a, 'eigen.txt');
    const real = (await targets.driverOf(targets.rowOf(tid)));
    await withDriver(() => ({ list: async (p, o = {}) => (o.within ? Object.assign([], { more: true }) : real.list(p)) }), async () => { await put(a, { targetId: tid }).expect(200); });
    assert.equal(areas.rowOf(PID, a).look, found.LOOK.FIRST);
    await areas.tick();
    assert.deepEqual([there().filter((x) => x.startsWith('langsam/')), row(id).target_id], [['langsam/alt.txt'], null]);
    await found.run();
    assert.equal((await view(a)).found.count, 1);
  });

  it('a file of ours never gets out of the way for itself; only what was taken over does, and only until the first scan', async () => {
    const a = await fresh('selbst');
    const id = await file(a, 'bild.txt', 'mein Bild');
    await put(a, { targetId: tid }).expect(200);
    await settle(a);
    // the same folder by another way, and it cannot be found out that it is the same one
    const link = path.join(tmp, 'selbst-link');
    fs.symlinkSync(disk, link);
    write('selbst/fremd.txt', 'fremd');
    const t = targets.create('local', { label: 'Zweiter Weg', path: link }).id;
    areas._blindForTest(true);
    try {
      const q = (await put(a, { targetId: t }).expect(409)).body.found;
      await put(a, { targetId: t, found: { what: 'take', token: q.token } }).expect(200);
      assert.equal(areas.rowOf(PID, a).look, found.LOOK.TAKEN);
      await settle(a);
    } finally { areas._blindForTest(false); }
    assert.deepEqual(there().filter((x) => x.startsWith('selbst/')), ['selbst/bild.txt', 'selbst/fremd.txt']);
    areas._resetHealthForTest();
    await settle(a); await settle(a);
    assert.deepEqual([paths(a), row(id).target_id, areas.rowOf(PID, a).look], [['bild.txt', 'fremd.txt'], t, 0]);
  });

  it('a disk that shows up only after the change: the first scan asks instead of taking everything in', async () => {
    const a = await fresh('platte');
    await put(a, { targetId: tid }).expect(200);
    await settle(a); // looked at while the folder was still empty
    write('platte/war-schon-da.txt', 'alt');
    assert.equal(await areas.scanArea(PID, a), null);
    assert.equal((await view(a)).found.count, 1);
    assert.deepEqual(paths(a), []);
    // afterwards what people put there is taken in as always
    await decide(a, { what: 'aside', token: (await view(a)).found.token }).expect(200);
    await settle(a);
    H.db().prepare('UPDATE plugin_media_areas SET look_at = ? WHERE plugin = ? AND area = ?').run(new Date(Date.now() - 600000).toISOString(), PID, a); // decided ten minutes ago
    write('platte/neu.txt', 'neu', 2 * 60000);
    await settle(a);
    assert.deepEqual(paths(a), ['neu.txt']);
    write('platte/altes-foto.txt', 'alt');
    await settle(a);
    assert.equal(paths(a).length, 2, 'it is known to be the right place now');
  });

  it('the disk of a folder is missing: it waits until it is there; a NAS whose folder nobody has made yet is empty', async () => {
    const a = await fresh('weg2');
    write('weg2/1.txt', 'x');
    fs.renameSync(disk, `${disk}.off`);
    try { await put(a, { targetId: tid }).expect(200); await found.run(); assert.equal(areas.rowOf(PID, a).look, 1); } finally { fs.rmSync(disk, { recursive: true, force: true }); fs.renameSync(`${disk}.off`, disk); }
    await found.run();
    assert.equal((await view(a)).found.count, 1);
    const b = await fresh('neuenas');
    await withDriver(() => ({ kind: 'smb', list: async () => { throw new targets.StorageError('not_found', 'no folder'); } }), () => put(b, { targetId: tid }).expect(200));
    assert.equal(areas.rowOf(PID, b).look, 2);
  });

  it('another place instead: nothing waits any more', async () => {
    await later('doch');
    write('doch/1.txt', 'x');
    await found.run();
    assert.ok((await view('doch')).found);
    await put('doch', { targetId: null }).expect(200);
    const v = await view('doch');
    assert.deepEqual([v.found, v.deciding, v.target.id], [null, false, null]);
    assert.ok(there().includes('doch/1.txt'));
  });
});
