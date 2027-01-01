'use strict';

// Backups and the update of GateControl for Claude Code (docs/feature-mcp.md „Sicherung und Updates (F7)“): always asked, the page says
// what goes, „checked“ only for exactly this backup, and what a check found out.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const supertest = require('supertest');
const { world } = require('./helpers/mcp');

const HOME = '10.8.0.40';
const DAY = '2026-07-28';
const META = { 'io.modelcontextprotocol/protocolVersion': DAY, 'io.modelcontextprotocol/clientCapabilities': {} };
const HOUR = 3600 * 1000;
let w, kim, access, key, auto, offsite, updates, version, n = 0;
let files; // at the storage target
let check; // what the check of a storage target says
let triggered;
let status;
const real = {};
const sharp = (p) => JSON.stringify(p);

const gc = async (name, args = {}) => {
  const r = await supertest(w.app).post('/mcp').set({ 'X-Forwarded-For': HOME, Authorization: `Bearer ${key}`, 'MCP-Protocol-Version': DAY, 'Mcp-Method': 'tools/call', 'Mcp-Name': name })
    .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: META } });
  assert.equal(r.status, 200, sharp(r.body));
  return JSON.parse(r.body.result.content[0].text);
};
const change = (f, params = {}) => gc('gc_change', { steps: [{ function: f, params }], request_key: `key-${String(++n).padStart(8, '0')}` });
/** What the person sees; every sentence is there in both languages. */
const seen = async (id) => {
  const r = (await kim.get(`/api/v1/mcp/requests/${id}`).expect(200)).body.request;
  for (const { texts: t, facts = [] } of r.steps) {
    const keys = [t.title.key, t.did.key, t.sum.key, ...[...t.lines, ...facts].flatMap((l) => [l.key, ...(l.params.word ? [l.params.word] : [])]), ...t.warnings.map((x) => x.key)];
    for (const l of ['de', 'en']) for (const k of keys) assert.ok(require(`../src/i18n/${l}.json`)[k], `${l} ${k}`);
  }
  return r;
};
const yes = async (r) => { assert.equal(r.state, 'waiting', sharp(r)); await w.approve(kim, await seen(r.request)); await w.requests._idle(); return gc('gc_wait', { request: r.request }); };
const plain = (l) => `${l.key.slice(9)} ${l.params.word ? l.params.word.slice(9) : l.params.value}${l.kind ? ' !' : ''}`;
const texts = async (r) => { assert.equal(r.state, 'waiting', sharp(r)); const t = (await seen(r.request)).steps[0].texts; return { lines: t.lines.map(plain), warnings: t.warnings.map((x) => x.key.slice(9)) }; };
const facts = async (r) => (await seen(r.request)).steps[0].facts.map(plain);
/** A backup of that age, as the server makes it. */
const old = (ago) => {
  const d = new Date(Date.now() - ago);
  const p = (x) => String(x).padStart(2, '0');
  const name = `gatecontrol-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.json`;
  const file = path.join(auto.BACKUP_DIR, name);
  fs.mkdirSync(auto.BACKUP_DIR, { recursive: true });
  fs.writeFileSync(file, '{"version":5,"plugins_incomplete":[],"data":{}}');
  fs.utimesSync(file, d, d);
  return name;
};
const archive = (name) => name.replace('.json', '.gcbk');
const target = (extra = {}) => {
  const row = { name: 'NAS im Keller', type: 'smb', config_enc: 'x', enabled: 1, keep: 7, created_at: '2026-01-01', ...extra };
  return Number(w.db.prepare(`INSERT INTO backup_targets (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row)).lastInsertRowid);
};
const areas = (x) => w.store.setAccess(access.id, { enabled: true, areas: { ...require('../src/services/mcp/stage').defaults(), ...x } });

before(async () => {
  w = await world();
  require('../src/services/license')._overrideForTest({ api_tokens: true, scheduled_backups: true });
  auto = require('../src/services/autobackup');
  offsite = require('../src/services/offsite');
  updates = require('../src/services/autoUpdate');
  version = require('../package.json').version;
  require('../src/services/releaseWatch').latestVersion = () => '99.1.0';
  offsite.listRemoteFiles = async () => { if (files === null) throw new Error('away'); return files; };
  offsite.verifyTarget = async () => check();
  offsite.uploadAfterBackup = async () => ({});
  offsite.getOffsiteSettings = () => ({ passphrase_set: true, include_key: true });
  updates.getStatus = () => ({ status: 'active', mode: 'manual', window: { enabled: false }, running_version: version, ...status });
  real.requestUpdate = updates.requestUpdate;
  updates.requestUpdate = () => { triggered += 1; return { queued: true }; };
  kim = await w.person('kim');
  const pc = w.peer('werkstatt', HOME);
  access = await w.access(kim, pc);
  key = require('../src/services/mcp/keys').issue(pc, 'demo', HOME).token;
});
after(() => w.teardown());
beforeEach(() => {
  for (const t of ['mcp_requests', 'mcp_actions', 'backup_targets']) w.db.prepare(`DELETE FROM ${t}`).run();
  for (const f of auto.listBackupFiles()) auto.deleteBackupFile(f.filename);
  require('../src/services/settings').set('autobackup_retention', '3');
  files = [];
  triggered = 0;
  status = {};
  areas({ maintenance: 'ask' });
});

describe('the area', () => {
  it('asks or is off, never alone, also with access for a while', () => {
    const { stageOf, defaults, AREAS, USABLE } = require('../src/services/mcp/stage');
    const all = require('../src/services/mcp/catalog/changes').all();
    assert.deepEqual([AREAS.maintenance[0], USABLE.maintenance], [['ask', 'off'], ['ask', 'off']]);
    for (const f of ['backups.run', 'backups.verify', 'server.update']) {
      assert.equal(stageOf(all.get(f), { ...defaults(), maintenance: 'ask' }, true), 'ask', f);
      assert.equal(stageOf(all.get(f), { ...defaults(), maintenance: 'off' }, true), 'refuse', f);
    }
  });

  it('is off for an access from before, whatever was stored; the other areas stay', () => {
    const m = require('../src/db/migrationList').migrations.find((x) => x.name === 'mcp_maintenance_off');
    const get = () => w.db.prepare('SELECT areas FROM mcp_accesses WHERE id = ?').get(access.id).areas;
    const was = JSON.parse(get());
    w.db.exec(m.sql);
    assert.deepEqual(JSON.parse(get()), { ...was, maintenance: 'off' });
    w.db.prepare("UPDATE mcp_accesses SET areas = 'x' WHERE id = ?").run(access.id);
    w.db.exec(m.sql);
    assert.equal(get(), 'x');
  });

  it('putting one in and deleting are for a person only', () => {
    const { exceptionOf } = require('../src/services/mcp/catalog/exceptions');
    for (const e of ['POST /settings/restore', 'POST /settings/restore/preview', 'DELETE /settings/autobackup/:filename', 'DELETE /settings/backup/pre-migration/:name', 'POST /settings/clear-logs']) assert.deepEqual(exceptionOf(e), { locked: false, why: 'by_hand' }, e);
  });
});

describe('a backup', () => {
  it('says where it goes and what is deleted for it, and makes it', async () => {
    const r1 = await change('backups.run');
    assert.deepEqual(await texts(r1), { lines: ['backup_last backup_none', 'backup_where backup_here', 'backup_keeps backups_n'], warnings: ['backup_time'] });
    const [first] = [3, 2, 1].map((x) => old(x * 24 * HOUR));
    target();
    w.db.prepare('DELETE FROM mcp_requests').run();
    const r = await change('backups.run');
    assert.deepEqual(await texts(r), { lines: ['backup_last at', 'backup_where backup_here', 'backup_also NAS im Keller', 'backup_keeps backups_n'], warnings: ['backup_oldest', 'backup_time'] });
    const d = await yes(r);
    assert.equal(d.state, 'done', sharp(d));
    const now = auto.listBackupFiles().map((f) => f.filename);
    assert.equal(now.length, 3);
    assert.ok(!now.includes(first) && sharp(d).includes(now[0]), sharp(d));
    assert.deepEqual(await facts(r), [`backup_file ${now[0]}`, 'backup_missing backup_nothing']);
    require('../src/services/settings').set('autobackup_retention', '1');
    assert.deepEqual((await texts(await change('backups.run'))).warnings, ['backup_only_newest', 'backup_time']);
    assert.ok(sharp(await gc('gc_undo', { request: r.request })).includes('not_undoable'));
  });

  it('says what goes at a storage target, or how many stay when it does not answer', async () => {
    const warn = async () => { w.db.prepare('DELETE FROM mcp_requests').run(); return (await seen((await change('backups.run')).request)).steps[0].texts.warnings.map((x) => [x.key.slice(9), x.params]); };
    const id = target({ keep: 3 });
    const names = [1, 2, 3, 4].map((d) => ({ name: `gatecontrol-2026010${d}-063000.gcbk`, size: 1 }));
    const time = ['backup_time', {}];
    const name = 'NAS im Keller';
    const keep = (k) => w.db.prepare('UPDATE backup_targets SET keep = ? WHERE id = ?').run(k, id);
    files = names.slice(0, 2);
    assert.deepEqual(await warn(), [time]);
    files = names.slice(0, 3);
    assert.deepEqual(await warn(), [['backup_there_oldest', { name, n: '1', keep: '3' }], time]);
    files = names;
    assert.deepEqual(await warn(), [['backup_there_oldest_n', { name, n: '2', keep: '3' }], time]);
    keep(1);
    assert.deepEqual(await warn(), [['backup_there_only_newest', { name }], time]);
    files = null;
    assert.deepEqual(await warn(), [['backup_there_maybe_1', { name, keep: '1' }], time]);
    keep(7);
    assert.deepEqual(await warn(), [['backup_there_maybe', { name, keep: '7' }], time]);
  });

  it('something else came or went meanwhile: nothing is made', async () => {
    const r = await change('backups.run');
    const shown = await seen(r.request);
    old(HOUR);
    await w.approve(kim, shown).catch(() => {});
    await w.requests._idle();
    assert.equal((await gc('gc_wait', { request: r.request })).state, 'changed');
    assert.equal(auto.listBackupFiles().length, 1);
  });

  it('a part is missing, or the disk is full: said', async () => {
    const real = auto.runBackup;
    const info = auto.listBackupFilesWithInfo;
    try {
      const name = old(HOUR);
      auto.runBackup = async () => name;
      const r = await change('backups.run');
      const shown = await seen(r.request);
      auto.listBackupFilesWithInfo = async () => [{ filename: name, incomplete: [{ id: 'mail', name: 'Mail', parts: [] }] }];
      await w.approve(kim, shown);
      await w.requests._idle();
      assert.deepEqual(await facts(r), [`backup_file ${name}`, 'backup_missing Mail !']);
      auto.listBackupFilesWithInfo = info;
      auto.runBackup = async () => { throw Object.assign(new Error('full'), { code: 'NO_SPACE', need: 2, free: 1 }); };
      const full = await change('backups.run');
      assert.equal((await yes(full)).state, 'failed');
      assert.equal((await seen(full.request)).steps[0].code, 'no_space');
      for (const l of ['de', 'en']) assert.ok(require(`../src/i18n/${l}.json`)['mcp.ui.reason.no_space']);
    } finally { auto.runBackup = real; auto.listBackupFilesWithInfo = info; }
  });

  it('without the licence or with the area off it is not laid out', async () => {
    const license = require('../src/services/license');
    license._overrideForTest({ api_tokens: true, scheduled_backups: false });
    try { assert.ok(sharp(await change('backups.run')).includes('license_limit')); } finally { license._overrideForTest({ api_tokens: true, scheduled_backups: true }); }
    areas({ maintenance: 'off' });
    assert.notEqual((await change('backups.run')).state, 'waiting');
  });
});

describe('the check', () => {
  const good = (file, more = {}) => () => ({ file, size: 5, gc_version: '1.2.3', include_key: false, counts: { peers: 14, routes: 23, users: 4, settings: 9 }, plugins_incomplete: [], warnings: [], ...more });

  it('of the newest at the storage target: shown first, and what came out afterwards', async () => {
    const id = target();
    files = [{ name: 'gatecontrol-20270101-063000.gcbk', size: 48 * 1048576 }];
    check = good(files[0].name);
    const r = await change('backups.verify', { target: id });
    const { lines, warnings } = await texts(r);
    assert.deepEqual([lines, warnings], [['backup_place NAS im Keller', 'backup_newest at', 'backup_size mb'], ['backup_only_reads']]);
    const t = (await seen(r.request)).steps[0].texts.lines;
    assert.equal(t[1].params.at, new Date(2027, 0, 1, 6, 30).toISOString(), 'named after the clock of the server');
    assert.equal((await yes(r)).state, 'done');
    assert.deepEqual(await facts(r), ['backup_place NAS im Keller', 'backup_from at', 'backup_version 1.2.3', 'backup_state backup_readable', 'backup_holds backup_counts', 'backup_missing backup_nothing', 'backup_key backup_key_out']);
    assert.deepEqual((await seen(r.request)).steps[0].facts[4].params, { word: 'mcp.word.backup_counts', devices: 14, addresses: 23, people: 4 });
  });

  it('it cannot be read, or not all is in it: that is the result, not an error', async () => {
    const id = target();
    files = [{ name: 'gatecontrol-20270101-063000.gcbk', size: 500 }];
    const { OffsiteError } = offsite;
    for (const [code, word] of [['CORRUPT', 'backup_damaged'], ['DECRYPT_FAILED', 'backup_passphrase']]) {
      check = () => { throw new OffsiteError(code, 'x', 400); };
      const r = await change('backups.verify', { target: id });
      const d = await yes(r);
      assert.equal(d.state, 'done', sharp(d));
      assert.ok(sharp(d).includes('"readable":false'), sharp(d));
      assert.ok((await facts(r)).includes(`backup_state ${word} !`));
    }
    check = good(files[0].name, { plugins_incomplete: [{ id: 'mail', name: 'Mail' }] });
    const r = await change('backups.verify', { target: id });
    await yes(r);
    const f = await facts(r);
    assert.ok(f.includes('backup_state backup_partly !') && f.includes('backup_missing Mail !'));
  });

  it('only what looks like a version goes on from the archive', async () => {
    const id = target();
    files = [{ name: 'gatecontrol-20270101-063000.gcbk', size: 500 }];
    for (const [v, is] of [['1.408.0', true], ['1.408.0-beta.2', true], ['x'.repeat(3000), false], ['1.2.3 and more', false], [5, false]]) {
      check = good(files[0].name, { gc_version: v });
      w.db.prepare('DELETE FROM mcp_requests').run();
      const r = await change('backups.verify', { target: id });
      const answer = sharp(await yes(r));
      if (typeof v === 'string') assert.equal(answer.includes(v), is, v.slice(0, 20)); // a 5 alone stands in any number or time
      assert.equal((await facts(r)).some((x) => x.startsWith('backup_version')), is);
    }
  });

  it('the place is away or empty: refused before somebody is asked; away later: failed, with its reason', async () => {
    const id = target();
    for (const [x, reason] of [[null, 'unreachable'], [[], 'no_backup']]) { files = x; assert.ok(sharp(await change('backups.verify', { target: id })).includes(`"${reason}"`), reason); }
    assert.ok(sharp(await change('backups.verify', { target: 999 })).includes('not_found'));
    files = [{ name: 'gatecontrol-20270101-063000.gcbk', size: 500 }];
    check = () => { throw new offsite.OffsiteError('TRANSPORT_FAILED', 'x', 502); };
    const r = await change('backups.verify', { target: id });
    assert.equal((await yes(r)).state, 'failed');
    assert.equal((await seen(r.request)).steps[0].code, 'target_silent');
  });
});

describe('the update of GateControl', () => {
  it('says both versions, the last backup and what stops; then it is asked for once', async () => {
    const name = old(HOUR);
    target({ last_status: 'ok', last_run_at: new Date().toISOString(), last_verify_status: 'ok', last_verify_detail: sharp({ file: archive(name), plugins_incomplete: [] }) });
    const r = await change('server.update');
    assert.deepEqual(await texts(r), { lines: [`version_was ${version}`, 'version_is 99.1.0', 'backup_last at', 'backup_state backup_is_complete'], warnings: ['server_away', 'server_sessions', 'server_minutes', 'server_newest'] });
    const d = await yes(r);
    assert.deepEqual([d.state, triggered], ['done', 1], sharp(d));
  });

  it('„checked“ only when it was exactly this one; only on this server is no error', async () => {
    const line = async () => { w.db.prepare('DELETE FROM mcp_requests').run(); return (await texts(await change('server.update'))).lines[3]; };
    const before_ = old(3 * HOUR);
    const name = old(HOUR);
    assert.equal(await line(), 'backup_state backup_is_only_here');
    const id = target({ last_status: 'ok', last_run_at: new Date().toISOString(), last_verify_status: 'ok', last_verify_detail: sharp({ file: archive(before_) }) });
    assert.equal(await line(), 'backup_state backup_is_unchecked !', 'another one was checked');
    const set = (s, x) => w.db.prepare('UPDATE backup_targets SET last_verify_status = ?, last_verify_detail = ? WHERE id = ?').run(s, sharp(x), id);
    set('failed', { code: 'TRANSPORT_FAILED', file: archive(name) });
    assert.equal(await line(), 'backup_state backup_is_unchecked !', 'nobody could look');
    for (const [code, word] of [['CORRUPT', 'damaged'], ['DECRYPT_FAILED', 'passphrase']]) {
      set('failed', { code, file: archive(name) });
      assert.equal(await line(), `backup_state backup_is_${word} !`);
      set('failed', { code, file: archive(before_) });
      assert.equal(await line(), 'backup_state backup_is_unchecked !', 'it was another one');
      // a result from before the archive was named: looked at after this one got there, or before
      w.db.prepare('UPDATE backup_targets SET last_verify_at = ? WHERE id = ?').run(new Date(Date.now() + 1000).toISOString(), id);
      set('failed', { code });
      assert.equal(await line(), `backup_state backup_is_${word} !`);
      w.db.prepare('UPDATE backup_targets SET last_verify_at = ? WHERE id = ?').run(new Date(Date.now() - 2 * HOUR).toISOString(), id);
      assert.equal(await line(), 'backup_state backup_is_unchecked !');
    }
    set('warning', { file: archive(name), plugins_incomplete: [{ id: 'mail' }] });
    assert.equal(await line(), 'backup_state backup_is_partly !');
    set('warning', { file: archive(name), plugins_incomplete: [] });
    assert.equal(await line(), 'backup_state backup_is_complete');
    w.db.prepare("UPDATE backup_targets SET last_status = 'failed', last_verify_detail = NULL WHERE id = ?").run(id);
    assert.equal(await line(), 'backup_state backup_is_only_here', 'it did not get there');
  });

  it('no backup or an old one: warned, not forbidden', async () => {
    const again = () => { w.db.prepare('DELETE FROM mcp_requests').run(); return change('server.update'); };
    assert.deepEqual((await texts(await again())).warnings[0], 'server_no_backup');
    old(23 * 24 * HOUR);
    assert.deepEqual((await seen((await again()).request)).steps[0].texts.warnings[0], { key: 'mcp.warn.server_old_backup', params: { n: '23' } });
    old(25 * HOUR);
    const r = await again();
    assert.equal((await texts(r)).warnings[0], 'server_old_backup_1');
    const shown = await seen(r.request);
    old(23 * HOUR);
    await w.approve(kim, shown).catch(() => {});
    await w.requests._idle();
    assert.deepEqual([(await gc('gc_wait', { request: r.request })).state, triggered], ['changed', 0], 'the backup it was shown with is not the last one any more');
    const young = await again();
    assert.equal((await texts(young)).warnings[0], 'server_away');
    assert.equal((await yes(young)).state, 'done');
  });

  it('not while a backup is made or uploaded, whoever started it', async () => {
    old(HOUR);
    const mine = updates.requestUpdate;
    updates.requestUpdate = real.requestUpdate;
    const upload = offsite.uploadAfterBackup;
    let go;
    assert.notEqual(updates.DATA_DIR, '/data');
    fs.writeFileSync(updates.STATE_FILE, sharp({ checked_at: new Date().toISOString(), mode: 'manual' }));
    require('../src/services/settings').set('auto_update.mode', 'manual');
    offsite.uploadAfterBackup = () => new Promise((done) => { go = done; });
    try {
      const waiting = await change('server.update');
      const shown = await seen(waiting.request);
      assert.equal(auto.busy(), false);
      const made = auto.runBackup();
      assert.equal(auto.busy(), true, 'made');
      await made;
      assert.equal(auto.busy(), true, 'uploaded');
      assert.deepEqual(updates.requestUpdate(), { queued: false, reason: 'backup_running' });
      assert.ok(sharp(await change('server.update', {})).includes('backup_running'));
      await w.approve(kim, shown).catch(() => {});
      await w.requests._idle();
      assert.notEqual((await gc('gc_wait', { request: waiting.request })).state, 'done');
      while (!go) await new Promise((r) => setTimeout(r, 5));
      go({});
      await new Promise((r) => setTimeout(r, 5));
      assert.equal(auto.busy(), false);
      await assert.rejects(auto.during(async () => { throw new Error('x'); }));
      assert.equal(auto.busy(), false, 'a failed one too');
    } finally { fs.rmSync(updates.STATE_FILE, { force: true }); updates.requestUpdate = mine; offsite.uploadAfterBackup = upload; }
  });

  it('refused before somebody is asked when it cannot begin or nothing is new', async () => {
    for (const [s, code] of [[{ status: 'stale' }, 'no_updater'], [{ status: 'not_configured' }, 'no_updater'], [{ mode: 'auto' }, 'updates_itself'], [{ running_version: '99.1.0' }, 'no_change']]) { status = s; assert.ok(sharp(await change('server.update')).includes(`"${code}"`), code); }
    status = { mode: 'auto', window: { enabled: true }, bad_version: '99.1.0' };
    const { warnings } = await texts(await change('server.update'));
    assert.ok(warnings.includes('server_minutes_window') && warnings.includes('server_went_wrong'));
    w.db.prepare('DELETE FROM mcp_requests').run();
    const real = updates.requestUpdate;
    updates.requestUpdate = () => ({ queued: false, reason: 'cooldown' });
    try {
      status = {};
      const r = await change('server.update');
      assert.equal((await yes(r)).state, 'failed');
      assert.equal((await seen(r.request)).steps[0].code, 'update_cooldown');
    } finally { updates.requestUpdate = real; }
  });
});
