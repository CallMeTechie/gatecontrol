'use strict';

// An area of media files changes between storage targets that may be one and the same place (docs/storage-targets.md "Two targets, one place").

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
const PID = 'hello-place';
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
  dev = H.makeDevice(H.makeUser('place-anna'), { name: 'place-anna-phone' });
  const pack = helloPackage({ overrides: { id: PID, name: { de: 'Hallo', en: 'Hello' }, permissions: { ...clone(manifest.permissions), app: true }, media: { maxBytes: 1e8, types: ['*/*'], quotaDefault: '2TB', areas: true } } });
  const r = await agent.post(API + '/inspect').set('X-CSRF-Token', csrf).set('Content-Type', 'application/octet-stream').send(pack).expect(200);
  await agent.post(API + '/install').set('X-CSRF-Token', csrf).send({ token: r.body.token, accept: true }).expect(200);
  assert.equal(await runtime.waitRunning(PID), true);
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-place-'));
  disk = path.join(tmp, 'platte');
  fs.mkdirSync(disk);
  tid = targets.create('local', { label: 'NAS im Keller', path: disk }).id;
});
after(async () => { areas._setDriverForTest(null); await plugins.stop(); teardown(); fs.rmSync(tmp, { recursive: true, force: true }); });

let n = 0;
/** The same folder by another way: a second target whose path is a link to it. */
function second() {
  const link = path.join(tmp, `weg-${++n}`);
  fs.symlinkSync(disk, link);
  return targets.create('local', { label: `Weg ${n}`, path: link }).id;
}
const due = () => H.db().prepare("UPDATE plugin_media_gone SET next_at = '2000-01-01'").run();
const waiting = () => H.db().prepare('SELECT COUNT(*) AS n FROM plugin_media_gone').get().n;
const work = async (area) => { for (let i = 0; i < 5; i++) { await areas.tick(); due(); await areas.scanArea(PID, area); } };
/** Nothing of what is at its target is here any more, and the cache on this server has room for only `room` bytes. */
const ROOM = 100;
async function full(fn) {
  await gc('media.areas.ensure', 'fuell');
  const big = await file('fuell', `gross-${++n}.bin`, 'x');
  await put('fuell', { targetId: tid, form: 'blocks' }).expect(200);
  await areas.tick();
  H.db().prepare("UPDATE plugin_media SET bytes = 900000000000000, missing_since = '2026-01-01' WHERE id = ?").run(big);
  try {
    H.db().prepare("UPDATE plugin_media SET accessed_at = '2000-01-01T00:00:00.000Z'").run();
    await require('../src/services/plugins/mediaCheck').run(); // before that no copy leaves
    for (let i = 0; i < 3; i++) await areas.tick();
    H.db().prepare('UPDATE plugin_media SET bytes = ? WHERE id = ?').run(areas.cacheLimit() - ROOM, big);
    return await fn();
  } finally { H.db().prepare('DELETE FROM plugin_media WHERE id = ?').run(big); }
}
const everywhere = (id) => { const r = row(id); return { here: fs.existsSync(require('../src/services/plugins/media').fileOf(PID, id)), there: !!r.remote_key && fs.existsSync(path.join(disk, r.remote_key)), target: r.target_id }; };
const key = (id) => row(id).remote_key;
beforeEach(() => { areas._blindForTest(false); areas._setDriverForTest(null); areas._resetHealthForTest(); });

describe('two targets that are one place', () => {
  for (const [form, next] of [['blocks', 'blocks'], ['files', 'files'], ['files', 'blocks'], ['blocks', 'files']]) {
    it(`${form} to ${next}: every file stays, with room on this server and without`, async () => {
      for (const tight of [false, true]) {
        const a = await fresh(`${form}-${next}-${tight ? 'voll' : 'frei'}`);
        const ids = [await file(a, 'bild.txt', 'mein Bild'), await file(a, 'b.txt', 'mein zweites')];
        await put(a, { targetId: tid, form }).expect(200);
        await work(a);
        const t = second();
        const go = async () => { await put(a, { targetId: t, form: next }).expect(200); await work(a); await work(a); };
        if (tight) await full(async () => { assert.deepEqual(ids.map((i) => row(i).local), [0, 0], 'only at the target'); await go(); }); else await go();
        for (const i of ids) { const e = everywhere(i); assert.deepEqual([e.there, e.target], [true, t], `${a} ${JSON.stringify(row(i))}`); }
        assert.equal(areas.rowOf(PID, a).moving, 0);
        assert.deepEqual(paths(a), ['b.txt', 'bild.txt']);
        assert.equal(waiting(), 0);
        assert.deepEqual(there().filter((x) => x.includes('check-')), [], 'nothing of the check stays');
      }
    });
  }

  it('a move that had begun before: an old copy that is the file is not deleted, and nothing before that is known', async () => {
    const a = await fresh('altlauf');
    const id = await file(a, 'bild.txt');
    await put(a, { targetId: tid, form: 'blocks' }).expect(200);
    await work(a);
    const t = second();
    // as it was left behind: noted at the other target, the deletion still to come
    H.db().prepare('UPDATE plugin_media SET target_id = ? WHERE id = ?').run(t, id);
    H.db().prepare('UPDATE plugin_media_areas SET target_id = ? WHERE plugin = ? AND area = ?').run(t, PID, a);
    areas.gone(tid, row(id).remote_key);
    const real = { [tid]: await targets.driverOf(targets.rowOf(tid)), [t]: await targets.driverOf(targets.rowOf(t)) };
    const silent = async () => { throw new targets.StorageError('unreachable', 'silent'); };
    areas._setDriverForTest(async (x) => (x === t ? { ...real[t], head: silent, put: silent } : real[x]));
    await areas.tick();
    assert.deepEqual([everywhere(id).there, waiting()], [true, 1], 'it waits');
    areas._setDriverForTest(null); areas._resetHealthForTest(); due();
    await areas.tick();
    assert.deepEqual([everywhere(id).there, waiting()], [true, 0]);
  });

  it('one of them does not show at once what the other has written', async () => {
    const t = second();
    const real = { [tid]: await targets.driverOf(targets.rowOf(tid)), [t]: await targets.driverOf(targets.rowOf(t)) };
    const own = new Set();
    const slow = { ...real[t], put: async (k, s) => { own.add(k); return real[t].put(k, s); }, head: async (k) => (own.has(k) ? real[t].head(k) : null) };
    for (const [x, y] of [[tid, t], [t, tid]]) {
      areas._resetHealthForTest(); areas._setDriverForTest(async (i) => (i === t ? slow : real[i]));
      assert.equal(await areas.samePlace(x, y, { plugin: PID, area: 'irgendwo' }), true);
    }
  });

  it('the way it came by is removed for good: the files stay', async () => {
    const a = await fresh('entfernt');
    const first = second();
    const way = path.join(tmp, `weg-${n}`);
    const id = await file(a, 'bild.txt');
    await put(a, { targetId: first, form: 'blocks' }).expect(200);
    await work(a);
    const t = second();
    await put(a, { targetId: t, form: 'blocks' }).expect(200);
    await work(a);
    fs.rmSync(way);
    await areas.removeForGood(first, { name: targets.rowOf(first).label, filesGone: true });
    await areas.runRemovals();
    await work(a);
    assert.deepEqual([everywhere(id).there, row(id).target_id], [true, t]);
  });
});

describe('not sure is no', () => {
  /** One file of an area in blocks, noted at `t`, its deletion at `tid` due. */
  async function left(a, t) {
    await fresh(a);
    const id = await file(a, 'bild.txt');
    await put(a, { targetId: tid, form: 'blocks' }).expect(200);
    await work(a);
    H.db().prepare('UPDATE plugin_media SET target_id = ? WHERE id = ?').run(t, id);
    H.db().prepare('UPDATE plugin_media_areas SET target_id = ? WHERE plugin = ? AND area = ?').run(t, PID, a);
    areas.gone(tid, key(id));
    return id;
  }
  it('a folder that was not mounted at first: nothing is taken for granted from one file to the next', async () => {
    const way = path.join(tmp, 'spaeter');
    fs.mkdirSync(way);
    const t = targets.create('local', { label: 'Später', path: way }).id;
    assert.equal(await areas.samePlace(tid, t, { plugin: PID, area: 'spaet' }), false);
    const id = await left('spaet', tid);
    H.db().prepare('UPDATE plugin_media_gone SET target_id = ?').run(t);
    fs.rmSync(way, { recursive: true });
    fs.symlinkSync(disk, way); // mounted by now, and the same one
    due();
    await areas.tick();
    assert.deepEqual([everywhere(id).there, waiting()], [true, 0]);
  });
  it('a run that broke off between: the file gets its name back', async () => {
    const t = second();
    const id = await left('abbruch', t);
    const real = { [tid]: await targets.driverOf(targets.rowOf(tid)), [t]: await targets.driverOf(targets.rowOf(t)) };
    let moves = 0;
    areas._blindForTest(true);
    areas._setDriverForTest(async (x) => (x === tid ? { ...real[tid], move: async (a, b) => { if (++moves > 1) throw new targets.StorageError('unreachable', 'gone'); return real[tid].move(a, b); } } : real[x]));
    await areas.tick();
    assert.deepEqual([everywhere(id).there, waiting()], [false, 1], 'it has the other name');
    areas._setDriverForTest(null); areas._resetHealthForTest(); due();
    await areas.tick();
    assert.deepEqual([everywhere(id).there, waiting()], [true, 0]);
    assert.deepEqual(there().filter((x) => x.includes('gone-')), []);
  });
  it('cloud storage, where nothing can be renamed: the same settings, and what a look right before says', async () => {
    const t = second();
    const id = await left('wolke', t);
    const real = { [tid]: await targets.driverOf(targets.rowOf(tid)), [t]: await targets.driverOf(targets.rowOf(t)) };
    areas._setDriverForTest(async (x) => ({ ...real[x], move: undefined }));
    await areas.tick();
    assert.deepEqual([everywhere(id).there, waiting()], [true, 0]);
    const a = targets.create('local', { label: 'Eins', path: disk }).id;
    assert.deepEqual([targets.samePoint(a, tid), targets.samePoint(t, tid)], [true, false]);
  });
  it('a big move through a small cache: never more here at once than it has room for', async () => {
    const other = path.join(tmp, 'grosser');
    fs.mkdirSync(other);
    const t = targets.create('local', { label: 'Große', path: other }).id;
    const a = await fresh('viele');
    const ids = [];
    for (let i = 0; i < 60; i++) ids.push(await file(a, `f${i}.txt`));
    await put(a, { targetId: tid, form: 'blocks' }).expect(200);
    await work(a);
    await full(async () => {
      await put(a, { targetId: t, form: 'blocks' }).expect(200);
      const real = await targets.driverOf(targets.rowOf(t));
      let most = 0;
      const here = () => ids.reduce((sum, i) => sum + (row(i).local ? row(i).bytes : 0), 0);
      areas._setDriverForTest(async (x) => (x === t ? { ...real, put: async (...a) => { most = Math.max(most, here()); return real.put(...a); } } : targets.driverOf(targets.rowOf(x))));
      for (let i = 0; i < 3; i++) await areas.tick();
      assert.equal(ids.filter((i) => row(i).target_id === t).length, 60);
      assert.ok(most <= ROOM && here() <= ROOM, `${most} bytes at once`);
      areas._setDriverForTest(null);
    });
    for (let i = 0; i < 3; i++) { due(); await areas.tick(); }
    assert.deepEqual([waiting(), ids.filter((i) => fs.existsSync(path.join(other, key(i)))).length, ids.filter((i) => fs.existsSync(path.join(disk, key(i)))).length], [0, 60, 0]);
  });
  it('no room: the move waits, loses nothing, and does not hold up new files', async () => {
    const other = path.join(tmp, 'kein-platz');
    fs.mkdirSync(other);
    const t = targets.create('local', { label: 'Kein Platz', path: other }).id;
    const a = await fresh('wartet');
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push(await file(a, `f${i}.txt`, 'x'.repeat(ROOM + 1)));
    await put(a, { targetId: tid, form: 'blocks' }).expect(200);
    await work(a);
    await full(async () => {
      await put(a, { targetId: t, form: 'blocks' }).expect(200);
      const fresh1 = await file(a, 'neu.txt', 'neu');
      for (let i = 0; i < 3; i++) { await areas.tick(); due(); }
      assert.equal(areas.info(PID, a, { admin: true }).error, 'no_room');
      assert.deepEqual([ids.map((i) => [row(i).target_id, row(i).local, everywhere(i).there]), row(fresh1).target_id], [ids.map(() => [tid, 0, true]), t]);
    });
    await work(a);
    assert.deepEqual(ids.map((i) => row(i).target_id), [t, t, t], 'there is room again');
  });
  it('a driver that cannot tell a size, or whether the file is there, deletes nothing', async () => {
    const t = second();
    const id = await left('unklar', t);
    const real = { [tid]: await targets.driverOf(targets.rowOf(tid)), [t]: await targets.driverOf(targets.rowOf(t)) };
    const size = (v) => ({ ...real[t], head: async (k) => { const h = await real[t].head(k); return h && { ...h, size: v }; } });
    const broken = { ...real[t], head: async () => { throw new targets.StorageError('failed', 'EIO'); } };
    for (const d of [size(null), size(NaN), size(undefined), broken]) {
      areas._resetHealthForTest(); areas._setDriverForTest(async (x) => (x === t ? d : real[x])); due();
      await areas.tick();
      assert.deepEqual([everywhere(id).there, waiting()], [true, 1]);
    }
    areas._setDriverForTest(null); H.db().prepare('DELETE FROM plugin_media_gone').run();
  });
  it('a folder of this server that cannot be read is not „not there“', async (c) => {
    const d = await targets.driverOf(targets.rowOf(tid));
    c.mock.method(fs.promises, 'stat', async () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); });
    await assert.rejects(d.head('x/y'));
  });
});

describe('it breaks off somewhere between', () => {
  // every call to a target is a place where the server may end, before it is done and after it
  for (const [one, blind] of [[true, false], [true, true], [false, false]]) {
    it(`${one ? 'one place' : 'two places'}${blind ? ', and the first look is wrong' : ''}: after the next start the file is there, whole, and nothing has another name`, async () => {
      const bytes = fs.readFileSync;
      areas._blindForTest(blind);
      const other = path.join(tmp, `ende-${++n}`);
      if (one) fs.symlinkSync(disk, other); else fs.mkdirSync(other);
      const t = targets.create('local', { label: `Ende ${n}`, path: other }).id;
      for (let stop = 1; stop < 60; stop++) {
        for (const done of [false, true]) {
          const a = await fresh(`ende-${one ? 'ein' : 'zwei'}${blind ? '-blind' : ''}-${stop}-${done ? 'nach' : 'vor'}`);
          const id = await file(a, 'bild.txt');
          await put(a, { targetId: tid, form: 'blocks' }).expect(200);
          await areas.tick();
          const was = bytes(at(...key(id).split('/').slice(1)));
          // moved, the old copy still to go, and nothing here any more
          if (!one) { const to = path.join(other, key(id)); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.writeFileSync(to, was); }
          H.db().prepare('UPDATE plugin_media SET target_id = ?, local = 0 WHERE id = ?').run(t, id);
          H.db().prepare('UPDATE plugin_media_areas SET target_id = ? WHERE plugin = ? AND area = ?').run(t, PID, a);
          fs.rmSync(require('../src/services/plugins/media').fileOf(PID, id));
          areas._resetHealthForTest();
          areas.gone(tid, key(id));
          let calls = 0;
          const dead = () => new targets.StorageError('failed', 'the server ended');
          const ends = (d) => Object.fromEntries(Object.entries(d).map(([k, f]) => [k, typeof f !== 'function' ? f : async (...x) => {
            if (++calls > stop || (calls === stop && !done)) throw dead();
            const r = await f(...x);
            if (calls === stop) throw dead();
            return r;
          }]));
          areas._setDriverForTest(async (x) => ends(await targets.driverOf(targets.rowOf(x))));
          await areas.tick();
          const through = calls < stop;
          areas._setDriverForTest(null); areas._resetHealthForTest();
          for (let i = 0; i < 3; i++) { due(); await areas.tick(); }
          const where = path.join(other, key(id));
          assert.ok(fs.existsSync(where) && bytes(where).equals(was), `${a}: gone`);
          assert.deepEqual([waiting(), there().filter((x) => x.startsWith(`${a}/`) && x.includes('gone-'))], [0, []], a);
          assert.equal(fs.existsSync(at(...key(id).split('/').slice(1))), one, `${a}: the old copy`);
          if (through) return;
        }
      }
      assert.fail('never came to its end');
    });
  }
  it('the server ends right after the new name, and at the next start neither folder is mounted yet: nothing is forgotten', async () => {
    const C = { real: path.join(tmp, 'platte-spaet'), one: path.join(tmp, 'weg-a'), two: path.join(tmp, 'weg-b') };
    fs.mkdirSync(C.real);
    const mount = (on) => { for (const w of [C.one, C.two]) { fs.rmSync(w, { recursive: true, force: true }); if (on) fs.symlinkSync(C.real, w); else fs.mkdirSync(w); } };
    mount(true);
    const [x, y] = [C.one, C.two].map((w, i) => targets.create('local', { label: `Spät ${i}`, path: w }).id);
    const a = await fresh('spaet-ende');
    const id = await file(a, 'bild.txt');
    await put(a, { targetId: x, form: 'blocks' }).expect(200);
    await work(a);
    const k = key(id);
    const parked = `${PID}/${a}/.gcdrive/gone-abc`;
    const real = await targets.driverOf(targets.rowOf(x));
    await real.move(k, parked);
    H.db().prepare('UPDATE plugin_media SET target_id = ?, local = 0 WHERE id = ?').run(y, id);
    H.db().prepare('UPDATE plugin_media_areas SET target_id = ? WHERE plugin = ? AND area = ?').run(y, PID, a);
    fs.rmSync(require('../src/services/plugins/media').fileOf(PID, id));
    H.db().prepare('INSERT INTO plugin_media_gone (target_id, remote_key, parked) VALUES (?, ?, ?)').run(x, k, parked);
    mount(false);
    for (let i = 0; i < 3; i++) { await areas.tick(); due(); }
    assert.equal(waiting(), 1);
    mount(true);
    await areas.tick(); due(); await areas.tick();
    assert.deepEqual([fs.existsSync(path.join(C.real, k)), fs.existsSync(path.join(C.real, parked)), waiting()], [true, false, 0]);
  });
  it('it cannot be given its name back at once: the scan does not take the file for missing, and it is looked after again in the next run', async () => {
    areas._blindForTest(true);
    const a = await fresh('name-weg');
    const t = second();
    const old = second();
    const id = await file(a, 'bild.txt');
    await put(a, { targetId: t, form: 'files' }).expect(200);
    await work(a);
    fs.rmSync(require('../src/services/plugins/media').fileOf(PID, id));
    H.db().prepare('UPDATE plugin_media SET local = 0 WHERE id = ?').run(id);
    H.db().prepare('INSERT INTO plugin_media_gone (target_id, remote_key, attempts) VALUES (?, ?, 8)').run(old, key(id));
    const real = await targets.driverOf(targets.rowOf(old));
    let once = true;
    areas._setDriverForTest(async (x) => (x === old ? { ...real, move: async (from, to) => { if (once && from.includes('/gone-')) { once = false; throw new targets.StorageError('unreachable', 'for a moment'); } return real.move(from, to); } } : targets.driverOf(targets.rowOf(x))));
    await areas.tick();
    assert.equal(everywhere(id).there, false);
    for (let i = 0; i < 3; i++) await areas.scanArea(PID, a);
    assert.deepEqual([paths(a), row(id).missing_since], [['bild.txt'], null]);
    areas._setDriverForTest(null); areas._resetHealthForTest();
    await areas.tick();
    assert.equal(everywhere(id).there, true, 'the next run, without a wait');
    due(); await work(a);
    assert.deepEqual([everywhere(id).there, paths(a), waiting()], [true, ['bild.txt'], 0]);
  });
  it('another disk is mounted there during the run: it ends at once', async () => {
    const way = path.join(tmp, 'mitten');
    fs.mkdirSync(way);
    const old = targets.create('local', { label: 'Mitten', path: way }).id;
    const ids = [];
    const a = await fresh('mitten');
    for (let i = 0; i < 20; i++) ids.push(await file(a, `f${i}.txt`));
    await put(a, { targetId: tid, form: 'blocks' }).expect(200);
    await work(a);
    for (const i of ids) areas.gone(old, key(i));
    const real = await targets.driverOf(targets.rowOf(old));
    let calls = 0;
    areas._setDriverForTest(async (x) => (x === old ? { ...real, head: async (k) => { if (++calls === 7) { fs.rmSync(way, { recursive: true }); fs.symlinkSync(disk, way); } return real.head(k); } } : targets.driverOf(targets.rowOf(x))));
    await areas.tick();
    assert.ok(waiting() > 0, 'the rest waits for the next run');
    areas._setDriverForTest(null);
    await work(a);
    assert.deepEqual([ids.filter((i) => everywhere(i).there).length, waiting()], [20, 0]);
  });
});

describe('two places', () => {
  it('as before: copied, and the old copy goes, but never before the new one is surely there', async () => {
    const other = path.join(tmp, 'zweite');
    fs.mkdirSync(other);
    const t = targets.create('local', { label: 'Zweite', path: other }).id;
    for (const form of ['blocks', 'files']) {
      const a = await fresh(`echt-${form}`);
      const id = await file(a, 'bild.txt');
      await put(a, { targetId: tid, form }).expect(200);
      await work(a);
      const old = row(id).remote_key;
      await put(a, { targetId: t, form }).expect(200);
      await areas.tick();
      assert.equal(row(id).target_id, t);
      const now = path.join(other, row(id).remote_key);
      const bytes = fs.readFileSync(now);
      fs.rmSync(now); due();
      await areas.tick();
      assert.ok(fs.existsSync(path.join(disk, old)), 'the only copy there stays');
      fs.writeFileSync(now, bytes); due();
      await areas.tick();
      assert.deepEqual([fs.existsSync(path.join(disk, old)), fs.existsSync(now), waiting()], [false, true, 0]);
    }
  });
});
