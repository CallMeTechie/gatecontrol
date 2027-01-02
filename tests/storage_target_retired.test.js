'use strict';

// A storage target that is gone (docs/storage-targets.md "Retired targets",
// "Removing a target for good", src/services/plugins/mediaAreas.js): a WebDAV
// server of this test that goes away, comes back empty or with its files.
// Nothing kept here may be dropped, nothing may look like a deletion to a
// client (same media ids, no journal entry) — until the administrator removes
// the target for good: then exactly the files without a copy here go.

const crypto = require('node:crypto');
process.env.GC_ENCRYPTION_KEY = process.env.GC_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const { describe, it, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const supertest = require('supertest');
const { helloPackage, HELLO } = require('./helpers/plugins');
const { setup, teardown, getCsrf } = require('./helpers/setup');
const H = require('./helpers/notify');

const API = '/api/v1/plugins';
const ST = '/api/v1/storage-targets';
const CLIENT = '/api/v1/client/plugins';
const PID = 'hello-retired';
const MB = 1024 * 1024;
let app, agent, csrf, runtime, plugins, media, areas, targets, dev, nas, tid, tmp;

/** A WebDAV server in memory; stop() / start() on the same port, `files` survive. */
async function davServer() {
  const files = new Map(); // path → { body, mtime }
  const dirs = new Set(['', 'drive']);
  const seen = [];
  const norm = (p) => decodeURIComponent(p).replace(/\/+$/, '').replace(/^\/+/, '');
  const parent = (p) => p.split('/').slice(0, -1).join('/');
  const href = (x) => '/' + x.split('/').map(encodeURIComponent).join('/');
  const entry = (p, props) => `<d:response><d:href>${p}</d:href><d:propstat><d:prop>${props}</d:prop></d:propstat></d:response>`;
  const DIR = '<d:resourcetype><d:collection/></d:resourcetype>';
  const handler = (req, res) => {
    seen.push(req.method);
    const no = o.refuse && o.refuse(req);
    if (no) { req.resume(); res.writeHead(no); res.end(); return; }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const p = norm(new URL(req.url, 'http://x').pathname);
      const f = files.get(p);
      const end = (code, body, head) => { res.writeHead(code, head || {}); res.end(body); };
      switch (req.method) {
        case 'PROPFIND': {
          if (!dirs.has(p) && !f) return end(404);
          let xml = '<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">' + entry(href(p) + '/', DIR);
          if (req.headers.depth === '1') {
            for (const d of dirs) if (d && parent(d) === p) xml += entry(href(d) + '/', DIR);
            for (const [k, v] of files) if (parent(k) === p) xml += entry(href(k), `<d:resourcetype/><d:getcontentlength>${v.body.length}</d:getcontentlength><d:getlastmodified>${new Date(v.mtime).toUTCString()}</d:getlastmodified>`);
          }
          return end(207, xml + '</d:multistatus>', { 'content-type': 'application/xml' });
        }
        case 'MKCOL': if (dirs.has(p)) return end(405); if (!dirs.has(parent(p))) return end(409); dirs.add(p); return end(201);
        case 'PUT': if (!dirs.has(parent(p))) return end(409); files.set(p, { body: Buffer.concat(chunks), mtime: Date.now() - 3600 * 1000 }); return end(201);
        case 'GET': case 'HEAD': {
          if (!f) return end(404);
          const r = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
          if (r) { const part = f.body.subarray(Number(r[1]), Number(r[2]) + 1); return end(206, part, { 'content-length': part.length }); }
          return end(200, req.method === 'GET' ? f.body : undefined, { 'content-length': f.body.length, 'last-modified': new Date(f.mtime).toUTCString() });
        }
        case 'DELETE': return end(files.delete(p) ? 204 : 404);
        case 'MOVE': files.set(norm(new URL(req.headers.destination).pathname), f); files.delete(p); return end(201);
        default: return end(405);
      }
    });
  };
  const o = { files, dirs, seen, port: 0, server: null, refuse: null };
  o.start = () => new Promise((resolve) => { o.server = http.createServer(handler).listen(o.port, '127.0.0.1', () => { o.port = o.server.address().port; resolve(); }); });
  o.stop = () => new Promise((resolve) => { o.server.closeAllConnections(); o.server.close(() => resolve()); });
  /** Another, empty disk under the same address → a function that puts the old content back. */
  o.swap = () => {
    const f = new Map(files); const d = [...dirs];
    files.clear(); dirs.clear(); dirs.add(''); dirs.add('drive');
    return () => { files.clear(); for (const [k, v] of f) files.set(k, v); for (const x of d) dirs.add(x); };
  };
  await o.start();
  return o;
}

const post = (p, body = {}) => agent.post(p).set('X-CSRF-Token', csrf).send(body);
const gc = async (fn, ...args) => (await post(`${API}/${PID}/api/gc`, { fn, args })).body;
const db = () => H.db();
const rowOf = (id) => db().prepare('SELECT * FROM plugin_media WHERE id = ?').get(id);
const upload = async (buf) => (await supertest(app).put(`${CLIENT}/${PID}/media`).set('X-API-Token', dev.raw).set('Content-Type', 'application/octet-stream').send(buf).expect(200)).body.mediaId;
const read = (id) => supertest(app).get(`${CLIENT}/${PID}/media/${id}`).set('X-API-Token', dev.raw).buffer(true).parse((res, cb) => {
  const parts = []; res.on('data', (c) => parts.push(c)); res.on('end', () => cb(null, Buffer.concat(parts)));
});
const journal = async (area, o = {}) => (await gc('media.areas.changes', area, { since: 0, ...o })).result.changes;
const onDisk = (id) => fs.existsSync(media.fileOf(PID, id));
const activities = (event) => db().prepare('SELECT * FROM activity_log WHERE event_type = ?').all(event);
const setArea = (area, body) => agent.put(`${API}/${PID}/media/areas/${area}`).set('X-CSRF-Token', csrf).send(body);
const areasPlugin = () => require('../src/services/plugins/registry').get(PID);
const usage = async (area) => (await agent.get(`${ST}/${tid}/usage`).expect(200)).body.areas.find((x) => x.area === area);

async function addFile(buf, area, p) {
  const id = await upload(buf);
  const r = await gc('media.claim', id, { area, path: p });
  assert.equal(r.ok, true, JSON.stringify(r));
  return id;
}
/** An area on the NAS with `n` files that are there → ids */
async function areaWith(area, n) {
  assert.equal((await gc('media.areas.ensure', area, { label: 'Bereich ' + area })).ok, true);
  await setArea(area, { targetId: tid }).expect(200);
  const ids = [];
  for (let i = 0; i < n; i++) ids.push(await addFile(Buffer.from(`${area} ${i}`), area, `Fotos/${i}.txt`));
  await areas.tick();
  for (const id of ids) assert.equal(rowOf(id).target_id, tid);
  await areas.scanArea(PID, area); // takes the times of the target over
  return ids;
}
/** The cache dropped the copy of `id` (as evict does). */
function dropCopy(id) { fs.rmSync(media.fileOf(PID, id)); db().prepare('UPDATE plugin_media SET local = 0 WHERE id = ?').run(id); }
/** `n` more files of `area` that are only on the target (rows like that of `like`) → ids */
function onlyThere(area, like, n) {
  const src = rowOf(like);
  const cols = Object.keys(src);
  const ins = db().prepare(`INSERT INTO plugin_media (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`);
  return db().transaction(() => Array.from({ length: n }, (_, i) => {
    const id = crypto.randomBytes(16).toString('hex');
    const key = `${PID}/${area}/l${i}.txt`;
    const r = { ...src, id, area, path: `l${i}.txt`, target_id: tid, remote_key: key, want_key: key, stored_form: 'files', local: 0, key_enc: media._wrapKey(crypto.randomBytes(32), id) };
    ins.run(...cols.map((c) => r[c]));
    return id;
  }))();
}
/** evict() with every file counted as huge: whatever may go, goes. */
async function squeeze() {
  const old = db().prepare('SELECT id, bytes FROM plugin_media').all();
  areas.setCacheLimit(areas.CACHE_MIN);
  db().prepare('UPDATE plugin_media SET bytes = ?').run(areas.CACHE_MIN + 1);
  try { return await areas.evict(); } finally {
    const upd = db().prepare('UPDATE plugin_media SET bytes = ? WHERE id = ?');
    for (const r of old) upd.run(r.bytes, r.id);
    areas.setCacheLimit(null);
  }
}

async function newNas(label) {
  tid = (await post(ST, { kind: 'webdav', label, url: `http://127.0.0.1:${nas.port}/drive/`, username: 'gc', password: 'pw' }).expect(201)).body.target.id;
  assert.equal((await targets.check(tid)).ok, true);
}

before(async () => {
  ({ app, agent } = await setup());
  csrf = getCsrf();
  runtime = require('../src/services/plugins/runtime');
  plugins = require('../src/services/plugins');
  media = require('../src/services/plugins/media');
  areas = require('../src/services/plugins/mediaAreas');
  targets = require('../src/services/storageTargets');
  dev = H.makeDevice(H.makeUser('retired-anna'), { name: 'retired-phone' });
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-retired-'));
  const m = JSON.parse(fs.readFileSync(path.join(HELLO, 'plugin.json'), 'utf8'));
  const buf = helloPackage({ overrides: { id: PID, name: { de: 'Hallo', en: 'Hello' }, permissions: { ...m.permissions, app: true },
    media: { maxBytes: 200 * MB, types: ['*/*'], quotaDefault: '2TB', areas: true } } });
  const r = await agent.post(API + '/inspect').set('X-CSRF-Token', csrf).set('Content-Type', 'application/octet-stream').send(buf).expect(200);
  await post(API + '/install', { token: r.body.token, accept: true }).expect(200);
  assert.equal(await runtime.waitRunning(PID), true);
  await gc('storage.set', 'media-access', true);
  nas = await davServer();
  await newNas('Alte NAS');
  areas.stop(); // the tests run the worker themselves
});
after(async () => {
  await nas.stop().catch(() => {});
  await plugins.stop();
  teardown();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('a target that fails', () => {
  it('no copy here is dropped while it fails, also after a restart; the administrators hear once', async () => {
    const [a, b] = await areaWith('ausfall', 2);
    await nas.stop();
    areas.noteFailure(tid, { code: 'unreachable' }, Date.now() - 16 * 60 * 1000);
    areas.noteFailure(tid, { code: 'unreachable' });
    assert.equal(activities('storage_target_unreachable').length, 1);
    assert.equal(await squeeze(), 0);
    areas._forgetHealthForTest(); // a restart
    assert.equal(areas.atRisk(tid), true);
    assert.equal(await squeeze(), 0);
    areas.noteFailure(tid, { code: 'unreachable' });
    assert.equal(activities('storage_target_unreachable').length, 1, 'one message per outage');
    assert.ok(onDisk(a) && onDisk(b));
    assert.ok(areas.cacheStats().kept > 0);
    await nas.start();
    areas.noteSuccess(tid);
    assert.equal(areas.atRisk(tid), false);
    assert.equal(db().prepare('SELECT failing_since FROM storage_targets WHERE id = ?').get(tid).failing_since, null);
  });

  it('a copy is dropped only when the target confirms its own', async () => {
    const [a, b] = await areaWith('bestaetigt', 2);
    nas.files.delete('drive/' + rowOf(a).remote_key);
    await squeeze();
    assert.equal(onDisk(a), true, 'the last copy stays');
    assert.equal(rowOf(a).local, 1);
    assert.equal(onDisk(b), false, 'the other one is on the target');
  });

  it('an empty disk after an outage is no deletion, however few files; a yes given before does not count', async () => {
    const ids = await areaWith('klein', 3);
    await nas.stop();
    await areas.scanArea(PID, 'klein');
    areas.confirmRemovals(PID, 'klein');
    await areas.scanArea(PID, 'klein'); // still down
    await nas.start();
    const back = nas.swap();
    for (let i = 0; i < 4; i++) await areas.scanArea(PID, 'klein');
    assert.equal(areas.info(PID, 'klein').scan.error, 'mass_missing');
    for (const id of ids) assert.ok(rowOf(id) && onDisk(id));
    assert.deepEqual((await journal('klein')).filter((c) => c.type === 'removed'), []);
    assert.equal(activities('plugin_media_area_missing').filter((x) => /klein/.test(x.message)).length, 1);
    back();
    await areas.scanArea(PID, 'klein');
    assert.equal(areas.info(PID, 'klein').scan.error, null);
    // the outage is over: one file deleted on the NAS goes as always
    nas.files.delete('drive/' + rowOf(ids[0]).remote_key);
    await areas.scanArea(PID, 'klein');
    await areas.scanArea(PID, 'klein');
    assert.equal(rowOf(ids[0]), undefined);
  });

  it('all files of an area gone without an outage: asked as well, a yes removes them', async () => {
    const ids = await areaWith('leer', 2);
    for (const id of ids) nas.files.delete('drive/' + rowOf(id).remote_key);
    await areas.scanArea(PID, 'leer');
    await areas.scanArea(PID, 'leer');
    assert.equal(areas.info(PID, 'leer').scan.error, 'mass_missing');
    assert.ok(rowOf(ids[0]));
    await post(`${API}/${PID}/media/areas/leer/confirm-removals`).expect(200);
    assert.equal(rowOf(ids[0]), undefined);
  });
});

describe('retired', () => {
  let here, there, waiting;
  it('only a target that is gone; no file, id or journal entry changes', async () => {
    [here, there] = await areaWith('familie', 2);
    dropCopy(there);
    assert.equal((await post(`${ST}/${tid}/retire`).expect(409)).body.code, 'reachable');
    await nas.stop();
    waiting = await addFile(Buffer.from('nur hier'), 'familie', 'neu.txt');
    assert.equal((await agent.delete(`${ST}/${tid}`).set('X-CSRF-Token', csrf)).status, 409);
    const u = await usage('familie');
    assert.deepEqual([u.count, u.waiting.count, u.here.count, u.only.count, u.waiting.bytes], [3, 1, 1, 1, 8]);
    const rows = [here, there, waiting].map(rowOf);
    const changes = await journal('familie');
    assert.ok((await post(`${ST}/${tid}/retire`).expect(200)).body.target.retired);
    assert.equal(activities('storage_target_retired').length, 1);
    assert.deepEqual([here, there, waiting].map(rowOf), rows);
    assert.deepEqual(await journal('familie'), changes);
  });

  it('no access, no scan, no deletion, no message — also when something answers at its address', async () => {
    await nas.start();
    const back = nas.swap();
    nas.seen.length = 0;
    db().prepare('INSERT INTO plugin_media_gone (target_id, remote_key) VALUES (?, ?)').run(tid, 'x/y');
    for (let i = 0; i < 3; i++) await areas.tick();
    assert.equal(await areas.scanArea(PID, 'familie'), null);
    assert.deepEqual(areas.scansDue(Date.now() + 24 * 3600 * 1000).filter((a) => a.target_id === tid), []);
    assert.equal((await post(`${API}/${PID}/media/areas/familie/confirm-removals`)).status, 409);
    assert.equal(await squeeze(), 0);
    areas.noteFailure(tid, { code: 'unreachable' }, Date.now() + 3600 * 1000);
    assert.equal(activities('storage_target_unreachable').length, 1);
    assert.equal((await read(there)).status, 503);
    assert.equal((await read(here).expect(200)).body.toString(), 'familie 0');
    assert.equal((await read(waiting).expect(200)).body.toString(), 'nur hier');
    assert.deepEqual(nas.seen, []);
    assert.equal(db().prepare("SELECT COUNT(*) AS n FROM plugin_media_gone WHERE remote_key = 'x/y'").get().n, 1);
    const i = areas.info(PID, 'familie');
    assert.deepEqual([i.state, i.error, i.retired.only.count], ['unreachable', 'retired', 1]);
    assert.equal((await gc('media.info', there)).result.unavailable, true);
    assert.equal('unavailable' in (await gc('media.info', here)).result, false);
    db().prepare("DELETE FROM plugin_media_gone WHERE remote_key = 'x/y'").run();
    back();
    await nas.stop();
  });

  it('nothing new goes there; a backup keeps the state', async () => {
    assert.equal((await gc('media.areas.ensure', 'andere')).ok, true);
    assert.equal((await setArea('andere', { targetId: tid })).body.code, 'retired');
    assert.equal((await setArea('familie', { form: 'blocks' })).body.code, 'retired');
    const snap = await require('../src/services/backup').createBackup();
    assert.ok(snap.data.storage_targets.find((t) => t.target_ref === tid).retired_at);
  });

  it('gc.media.restore: the same content brings the bytes back under the same media id', async () => {
    const wrong = await upload(Buffer.from('etwas anderes'));
    assert.equal((await gc('media.restore', there, wrong)).code, 'ERR_CONFLICT');
    const same = await upload(Buffer.from('familie 1'));
    assert.equal((await gc('media.restore', here, same)).code, 'ERR_CONFLICT', 'only a file whose bytes are gone');
    const r = await gc('media.restore', there, same);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual([r.result.mediaId, r.result.path, 'unavailable' in r.result], [there, 'Fotos/1.txt', false]);
    assert.equal((await read(there).expect(200)).body.toString(), 'familie 1');
    dropCopy(there);
  });

  it('used again only with its files: not while it is down, not with an empty disk', async () => {
    assert.equal((await post(`${ST}/${tid}/reactivate`).expect(409)).body.code, 'unreachable');
    await nas.start();
    const back = nas.swap();
    const r = await post(`${ST}/${tid}/reactivate`).expect(409);
    assert.equal(r.body.code, 'files_missing');
    assert.ok(r.body.areas.includes('Bereich familie'));
    assert.ok(targets.get(tid).retired);
    back();
    assert.equal((await post(`${ST}/${tid}/reactivate`).expect(200)).body.target.retired, null);
    assert.equal((await read(there).expect(200)).body.toString(), 'familie 1');
    await areas.tick();
    assert.equal(rowOf(waiting).target_id, tid, 'what waited goes there now');
    assert.deepEqual((await journal('familie')).filter((c) => c.type !== 'added'), []);
  });

  it('moving away: what is here moves however many files cannot; a missing copy never counts as here', async () => {
    const [first] = await areaWith('umzug', 1);
    onlyThere('umzug', first, 250);
    const last = await addFile(Buffer.from('zuletzt'), 'umzug', 'zuletzt.txt');
    const cheat = await addFile(Buffer.from('fehlt hier'), 'umzug', 'fehlt.txt');
    await areas.tick();
    assert.equal(rowOf(last).target_id, tid);
    fs.rmSync(media.fileOf(PID, cheat)); // the row says "here", the file is not
    await nas.stop();
    await post(`${ST}/${tid}/retire`).expect(200);
    await setArea('umzug', { targetId: null }).expect(200);
    await areas.tick();
    assert.equal(rowOf(last).target_id, null, 'behind 250 that cannot move');
    assert.equal((await read(last).expect(200)).body.toString(), 'zuletzt');
    assert.deepEqual([rowOf(cheat).target_id, rowOf(cheat).local], [tid, 0]);
    assert.equal(areas.info(PID, 'umzug').retired.only.count, 251);
    assert.deepEqual((await journal('umzug')).filter((c) => c.type === 'removed'), []);
  });
});

describe('removed for good', () => {
  const remove = (body) => post(`${ST}/${tid}/remove-for-good`, body);
  let here, lost, waiting, kept;

  it('not without the name, not while it has its files, not with a plugin that would drop older versions', async () => {
    db().prepare('DELETE FROM storage_targets WHERE id = ?').run(tid);
    db().prepare('DELETE FROM plugin_media').run();
    db().prepare('DELETE FROM plugin_media_areas').run();
    await nas.start();
    await newNas('Tote NAS');
    [here, lost, kept] = await areaWith('fam', 3);
    dropCopy(lost);
    assert.equal((await remove({ name: 'tote nas' }).expect(400)).body.code, 'name');
    assert.equal((await remove({ name: 'Tote NAS' }).expect(409)).body.code, 'reachable');
    assert.equal(targets.get(tid).retired, null);
    await nas.stop();
    waiting = await addFile(Buffer.from('wartet'), 'fam', '=wartet.txt');
    assert.equal((await remove({ name: 'Tote NAS', to: tid }).expect(409)).body.code, 'bad_place');
    await gc('media.version', kept);
    const r = await remove({ name: 'Tote NAS' }).expect(409);
    assert.equal(r.body.code, 'plugin_old');
    assert.match(r.body.error, /Hallo|Hello/);
    assert.ok(rowOf(lost), 'nothing happened');
    assert.equal(targets.get(tid).removing, null);
    await journal('fam', { lost: true }); // a plugin that knows `lost`
  });

  it('the list of the lost files as CSV, no formula in it', async () => {
    db().prepare("UPDATE plugin_media SET path = '=1+1\"x.txt' WHERE id = ?").run(lost);
    const csv = async () => { const r = await agent.get(`${ST}/${tid}/lost.csv`).expect(200); assert.match(r.headers['content-disposition'], /attachment/); return r.text.replace(/^\ufeff/, '').trim().split('\r\n'); };
    const owner = rowOf(lost).owner_user_id;
    // somebody else's: whose, how many, how large — never a name, a date or a checksum
    let lines = await csv();
    assert.equal(lines.length, 2);
    const who = db().prepare("SELECT COALESCE(NULLIF(display_name, ''), username) AS n FROM users WHERE id = ?").get(owner).n;
    assert.equal(lines[1], `"hello-retired";"Bereich fam";"${who}";"1";"";"";"5";"";""`);
    // the administrator's own by name as well
    const me = db().prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get().id;
    db().prepare('UPDATE plugin_media SET owner_user_id = ? WHERE id = ?').run(me, lost);
    lines = await csv();
    assert.equal(lines.length, 3);
    assert.match(lines[2], /^"hello-retired";"Bereich fam";"";"";"'=1\+1""x\.txt";"";"5";/);
    // not even those of a sealed area
    db().prepare("UPDATE plugin_media_areas SET sealed = 1 WHERE area = 'fam'").run();
    assert.equal((await csv()).length, 2);
    db().prepare("UPDATE plugin_media_areas SET sealed = 0 WHERE area = 'fam'").run();
    db().prepare('UPDATE plugin_media SET owner_user_id = ? WHERE id = ?').run(owner, lost);
    assert.equal((await supertest(app).get(`${ST}/${tid}/lost.csv`)).status >= 300, true, 'administrators only');
  });

  it('starts, survives a restart, keeps what is here, removes the rest, forgets the target', async () => {
    const many = onlyThere('fam', lost, 1500);
    db().prepare('INSERT INTO plugin_media_gone (target_id, remote_key) VALUES (?, ?)').run(tid, 'x/y');
    nas.seen.length = 0;
    const whose = rowOf(lost).owner_user_id;
    const r = await remove({ name: 'Tote NAS' }).expect(200);
    assert.equal(r.body.target.removing.total, 1503);
    assert.ok(r.body.target.retired);
    assert.equal((await post(`${ST}/${tid}/reactivate`)).status, 409, 'no way back');
    assert.equal(activities('storage_target_removing').length, 1);
    areas._forgetHealthForTest(); // a restart before the first batch
    await areas.runRemovals();
    assert.equal(targets.get(tid), null);
    assert.deepEqual(nas.seen, []);
    for (const id of [here, kept, waiting]) assert.deepEqual([rowOf(id).target_id, rowOf(id).local, onDisk(id)], [null, 1, true]);
    assert.equal((await read(here).expect(200)).body.toString(), 'fam 0');
    assert.equal((await read(waiting).expect(200)).body.toString(), 'wartet');
    for (const id of [lost, ...many]) assert.equal(rowOf(id), undefined);
    // whoever they belonged to still finds the names, heard of it once, and can clear them; nobody else sees any
    const C = require('../src/services/plugins/mediaCheck');
    const mine = C.ownLost(whose);
    assert.deepEqual([mine.count, mine.gone, mine.files.length], [1501, 1501, 500]);
    assert.ok(mine.files.every((f) => !Number.isNaN(Date.parse(f.goneAt))));
    assert.ok(mine.files.some((f) => /x\.txt/.test(f.path)) || mine.count > 500);
    const note = db().prepare("SELECT title, body FROM notifications WHERE event_type = 'storage_files_missing'").all();
    assert.equal(note.length, 1);
    assert.match(note[0].body, /1501/);
    const other = db().prepare('SELECT id FROM users WHERE id <> ? LIMIT 1').get(whose).id;
    assert.deepEqual(C.ownLost(other), { files: [], count: 0, gone: 0 });
    assert.equal(C.clearGone(other), 0);
    assert.equal(C.clearGone(whose), 1501);
    assert.equal(C.ownLost(whose).count, 0);
    const gone = [];
    for (let since = 0; ;) {
      const p = (await gc('media.areas.changes', 'fam', { since, lost: true })).result;
      gone.push(...p.changes.filter((c) => c.type === 'removed'));
      if (!p.more) break;
      since = p.next;
    }
    assert.equal(gone.length, 1501);
    assert.ok(gone.every((c) => c.lost === true));
    assert.equal(db().prepare('SELECT COUNT(*) AS n FROM plugin_media_gone WHERE target_id = ?').get(tid).n, 0);
    const i = areas.info(PID, 'fam');
    assert.deepEqual([i.target.kind, i.state, i.count, i.pending.count, i.retired], ['server', 'ok', 3, 0, null]);
    assert.match(activities('storage_target_removed')[0].message, /2 files kept on this server, 1501 lost files removed/);
    // nothing left to be dropped or to complain about
    assert.equal(await squeeze(), 0);
    await areas.tick();
    assert.equal(areas.cacheStats().kept, 0);
    const id = await addFile(Buffer.from('danach'), 'fam', 'danach.txt');
    assert.equal(areas.stateOf(rowOf(id)), 'server');
  });

  /** A dead target with `n` files here and `m` only there, being removed (the first pass not run yet). */
  async function removing(label, area, n, m) {
    await nas.start();
    await newNas(label);
    const ids = await areaWith(area, n + 1);
    const gone = [ids.pop(), ...onlyThere(area, ids[0], m - 1)];
    dropCopy(gone[0]);
    await nas.stop();
    await remove({ name: label }).expect(200);
    return { ids, gone };
  }
  const error = () => targets.get(tid).removing.error;

  it('an error of the disk is no missing file: nothing goes, it goes on later', async () => {
    const { ids, gone } = await removing('NAS EIO', 'eio', 3, 2);
    for (const code of ['EIO', 'EACCES', 'EMFILE']) {
      const real = fs.promises.stat;
      const m = mock.method(fs.promises, 'stat', async (p, ...a) => {
        if (String(p) === media.fileOf(PID, ids[1])) throw Object.assign(new Error(code), { code });
        return real.call(fs.promises, p, ...a);
      });
      try { await areas.runRemovals(); } finally { m.mock.restore(); }
      assert.equal(error(), 'local_io');
      for (const id of [...ids, ...gone]) assert.ok(rowOf(id), code);
      assert.ok(ids.every(onDisk));
    }
    assert.equal(activities('storage_target_removal_stopped').length, 1, 'said once');
    await areas.runRemovals();
    assert.equal(targets.get(tid), null);
    assert.ok(ids.every((id) => rowOf(id).target_id === null && onDisk(id)));
    assert.ok(gone.every((id) => !rowOf(id)));
  });

  it('the media folder missing or empty (a volume not mounted) stops it; back, it goes on', async () => {
    const { ids, gone } = await removing('NAS Volume', 'volume', 3, 2);
    const dir = media.pluginDir(PID);
    fs.renameSync(dir, dir + '-weg');
    await areas.runRemovals();
    assert.equal(error(), 'local_io');
    fs.mkdirSync(dir); // the empty mount point
    await areas.runRemovals();
    assert.equal(error(), 'copies_missing');
    for (const id of [...ids, ...gone]) assert.ok(rowOf(id));
    fs.rmdirSync(dir);
    fs.renameSync(dir + '-weg', dir);
    await areas.runRemovals();
    assert.equal(targets.get(tid), null);
    assert.ok(ids.every((id) => rowOf(id).target_id === null));
    assert.ok(gone.every((id) => !rowOf(id)));
  });

  it('copies that are really gone: it goes on after the administrator confirmed it with the name', async () => {
    const { ids } = await removing('NAS Kopien', 'kopien', 2, 1);
    for (const id of ids) fs.rmSync(media.fileOf(PID, id));
    await areas.runRemovals();
    assert.equal(error(), 'copies_missing');
    await remove({ name: 'falsch', copiesGone: true }).expect(400);
    await remove({ name: 'NAS Kopien' }).expect(200);
    await areas.runRemovals();
    assert.equal(error(), 'copies_missing', 'only with the confirmation');
    await remove({ name: 'NAS Kopien', copiesGone: true }).expect(200);
    await areas.runRemovals();
    assert.equal(targets.get(tid), null);
    assert.ok(ids.every((id) => !rowOf(id)));
  });

  it('bytes that come back while it looks stay (gc.media.restore)', async () => {
    const { ids, gone } = await removing('NAS Wettlauf', 'wettlauf', 2, 1);
    const same = await upload(Buffer.from('wettlauf 2'));
    const real = fs.promises.stat;
    let done = false;
    const m = mock.method(fs.promises, 'stat', async (p, ...a) => {
      const out = await real.call(fs.promises, p, ...a).then((v) => () => v, (e) => () => { throw e; });
      // the look at the lost file is over ("not there"); its bytes come back before the pass acts on it
      if (!done && String(p) === media.fileOf(PID, gone[0])) { done = true; await areas.restore(areasPlugin(), gone[0], same); }
      return out();
    });
    try { await areas.runRemovals(); } finally { m.mock.restore(); }
    assert.equal(done, true);
    assert.ok(rowOf(gone[0]) && onDisk(gone[0]));
    await areas.runRemovals(); // the next run keeps it for good
    assert.equal(targets.get(tid), null);
    assert.equal(rowOf(gone[0]).target_id, null);
    assert.equal((await read(gone[0]).expect(200)).body.toString(), 'wettlauf 2');
    assert.equal(rowOf(ids[0]).target_id, null);
    assert.deepEqual((await journal('wettlauf')).filter((c) => c.type === 'removed'), []);
  });

  it('a copy on its way (renamed, the row not yet told) stays as well', async () => {
    const { gone } = await removing('NAS Rename', 'rename', 1, 1);
    const real = fs.promises.stat;
    const file = media.fileOf(PID, gone[0]);
    const copy = Buffer.alloc(media.sealedSize(rowOf(gone[0]).bytes));
    const m = mock.method(fs.promises, 'stat', async (p, ...a) => {
      if (String(p) !== file) return real.call(fs.promises, p, ...a);
      // the first look: the file is not there yet, right after it is
      try { fs.writeFileSync(file, copy, { flag: 'wx' }); } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        return real.call(fs.promises, p, ...a);
      }
      throw Object.assign(new Error('x'), { code: 'ENOENT' });
    });
    try { await areas.runRemovals(); } finally { m.mock.restore(); }
    assert.ok(rowOf(gone[0]) && onDisk(gone[0]));
    await areas.runRemovals();
    assert.equal(rowOf(gone[0]).target_id, null);
  });

  it('moving to this server: an error of the disk does not count the copy as gone', async () => {
    await nas.start();
    await newNas('NAS Umzug');
    const [id] = await areaWith('umzug2', 1);
    await nas.stop();
    await setArea('umzug2', { targetId: null }).expect(200);
    const real = fs.promises.stat;
    const m = mock.method(fs.promises, 'stat', async (p, ...a) => {
      if (String(p) === media.fileOf(PID, id)) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      return real.call(fs.promises, p, ...a);
    });
    try { await areas.tick(); } finally { m.mock.restore(); }
    assert.deepEqual([rowOf(id).local, rowOf(id).target_id, rowOf(id).push_error], [1, tid, 'local_io']);
    await areas.tick();
    assert.equal(rowOf(id).target_id, null);
    assert.equal(targets.remove(tid), true);
  });

  it('something that answers most likely has the files: a refused login asks, files that cannot be checked refuse', async () => {
    await nas.start();
    await newNas('NAS Login');
    const [id] = await areaWith('login', 1);
    nas.refuse = () => 401;
    let r = await remove({ name: 'NAS Login' }).expect(409);
    assert.deepEqual([r.body.code, r.body.reason], ['refuses', 'auth']);
    assert.equal(targets.get(tid).removing, null);
    assert.equal(targets.get(tid).retired, null);
    nas.refuse = (req) => (req.method === 'HEAD' && /Fotos/.test(req.url) ? 403 : null);
    r = await remove({ name: 'NAS Login', filesGone: true }).expect(409);
    assert.equal(r.body.code, 'unclear');
    nas.refuse = null;
    assert.equal((await remove({ name: 'NAS Login', filesGone: true }).expect(409)).body.code, 'reachable', 'its files are there');
    nas.refuse = () => 401;
    await remove({ name: 'NAS Login', filesGone: true }).expect(200);
    await areas.runRemovals();
    assert.equal(targets.get(tid), null);
    assert.equal((await read(id).expect(200)).body.toString(), 'login 0');
    nas.refuse = null;
    await nas.stop();
  });

  it('files of an account that is gone, and names that cannot be kept, do not hold up the removal', async () => {
    const kept = () => db().prepare('SELECT COUNT(*) AS n FROM plugin_media_lost').get().n;
    for (const how of ['account', 'table']) {
      const { gone } = await removing(`NAS ${how}`, `weg-${how}`, 2, 1);
      const before = kept();
      if (how === 'account') {
        const id = H.makeUser('weg-eva');
        db().prepare('UPDATE plugin_media SET owner_user_id = ? WHERE id = ?').run(id, gone[0]);
        require('../src/services/users').remove(id);
        assert.equal(db().prepare('SELECT 1 FROM users WHERE id = ?').get(id), undefined);
      } else db().exec('ALTER TABLE plugin_media_lost RENAME TO plugin_media_lost_x');
      try { await areas.runRemovals(); } finally { if (how === 'table') db().exec('ALTER TABLE plugin_media_lost_x RENAME TO plugin_media_lost'); }
      assert.deepEqual([targets.get(tid), rowOf(gone[0]), kept()], [null, undefined, before], how);
    }
  });

  it('the areas can go on at another target that works', async () => {
    await nas.start();
    await newNas('NAS 2');
    const [a, b] = await areaWith('weiter', 2);
    dropCopy(b);
    await nas.stop();
    const disk = targets.create('local', { label: 'Platte', path: tmp }).id;
    await remove({ name: 'NAS 2', to: disk }).expect(200);
    await areas.runRemovals();
    assert.equal(targets.get(tid), null);
    await require('../src/services/plugins/mediaFound').run(); // looks first what is there
    await areas.tick();
    assert.equal(rowOf(a).target_id, disk);
    assert.equal(fs.readFileSync(path.join(tmp, PID, 'weiter', 'Fotos', '0.txt'), 'utf8'), 'weiter 0');
    assert.equal(rowOf(b), undefined);
  });
});
