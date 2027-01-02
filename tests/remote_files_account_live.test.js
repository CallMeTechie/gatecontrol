'use strict';

// services/remote/files/account.js with real accounts: the channel that starts as root and becomes somebody else, over both
// sudo and on a connection that is root's own. It makes accounts of its own, so only with GC_TEST_SUDO=classic,rs (CI, as root).
// GC_TEST_SUDO_RS=path[:path]: further sudo-rs, as in remote_files_sudo_live.test.js.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const wanted = (process.env.GC_TEST_SUDO || '').split(',').filter(Boolean);
if (wanted.length && process.getuid() !== 0) throw new Error('GC_TEST_SUDO needs root');
const isRs = (bin) => { const r = spawnSync(bin, ['--version'], { encoding: 'utf8' }); return r.status === 0 ? /sudo-rs/.test(r.stdout || r.stderr) : null; };
const bins = ['/usr/bin/sudo', '/usr/bin/sudo.ws', '/usr/bin/sudo-rs', '/usr/lib/cargo/bin/sudo', ...(process.env.GC_TEST_SUDO_RS || '').split(':').filter(Boolean)];
const ways = wanted.map((w) => ({ name: `sudo: ${w}`, bin: bins.find((b) => isRs(b) === (w === 'rs')) }));
for (const w of ways) if (!w.bin) throw new Error(`GC_TEST_SUDO: no ${w.name} on this computer`);

if (!wanted.length) describe('the channel of an account, live', { skip: 'GC_TEST_SUDO is not set' }, () => {});
else for (const way0 of [{ name: 'root signs in itself', bin: null }, ...ways]) {
  describe(`the channel of an account, live: ${way0.name}`, () => {
    const real = require('./helpers/sftpServer');
    const bridge = require('./helpers/sshBridge');
    const helper = require('./helpers/accountScenes');
    const open = require('../src/services/remote/files/open');
    const { Sftp, SftpError } = require('../src/services/remote/files/sftp');
    const { Accounts, openReserve, become, _script: script } = require('../src/services/remote/files/account');
    const { wayFor } = require('../src/services/remote/files/way');
    const { Trash } = require('../src/services/remote/files/trash');
    const owners = require('../src/services/remote/files/owners');
    const PW = `Test'7 "$(id)" ä`;
    const RULE = '/etc/sudoers.d/gc-files-account-test';
    let dir, world, list, device, client, root;
    const kim = () => ({ ...world.id.gcwkim, groups: [world.id.gcwkim.gid] });
    const reserve = () => openReserve(client, way0.bin ? { password: PW } : { direct: true });
    const as = async (who) => become(await reserve(), who, root);
    /** root, but what it reads is changed. Its own object: derived from it, the two would count their requests apart */
    const lying = (change) => ({
      get closed() { return root.closed; }, onClosed: (f) => root.onClosed(f), openFile: (...a) => root.openFile(...a), closeHandle: (h) => root.closeHandle(h),
      read: async (...a) => { const d = await root.read(...a); return d && Buffer.from(change(d.toString('latin1')), 'latin1'); },
    });
    const codeOf = (q) => q.then(() => 'ok', (e) => { if (!(e instanceof SftpError)) throw e; return e.code; });
    // Z: it is dead, and only nobody asked how it ended (in a container whose first process does not clean up)
    const state = (pid) => { try { return /^State:\s*(\S)/m.exec(fs.readFileSync(`/proc/${pid}/status`, 'latin1'))[1]; } catch { return null; } };
    const alive = (pid) => ![null, 'Z', 'X'].includes(state(pid));
    const gone = async (pid) => { for (let i = 0; i < 200 && alive(pid); i++) await new Promise((r) => { setTimeout(r, 10); }); return !alive(pid); };

    /** What comes by itself a moment later: waited for, never a fixed time. Whether it came is for the check after it to say. */
    const until = async (is, ms = 5000) => { for (const end = Date.now() + ms; !is() && Date.now() < end;) await new Promise((r) => { setTimeout(r, 10); }); };

    before(async () => {
      helper.remove();
      dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gc-account-')));
      fs.chmodSync(dir, 0o755);
      world = helper.make(dir, { password: PW });
      list = helper.scenes(dir, world);
      open._paths = [real.bin];
      const bin = path.join(dir, 'bin');
      fs.mkdirSync(bin);
      if (way0.bin) {
        fs.symlinkSync(way0.bin, path.join(bin, 'sudo'));
        fs.writeFileSync(RULE + '.new', 'gcwadm ALL=(ALL:ALL) ALL\n', { mode: 0o440 }); fs.renameSync(RULE + '.new', RULE);
      }
      // everything around it as unlike as can be: it must not go along
      const around = 'umask 0; ulimit -n 4096; cd /tmp; GC_SECRET_THING=1; export GC_SECRET_THING; exec 7</etc/hostname; ';
      device = await bridge.start({ env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, wrap: (cmd) => (way0.bin ? ['runuser', ['-u', 'gcwadm', '--', '/bin/sh', '-c', around + cmd]] : ['/bin/sh', ['-c', around + cmd]]) });
      client = await device.connect();
      root = way0.bin ? (await open.openRoot(client, { password: PW })).sftp : await Sftp.open((await open._direct(client, {}, (s, n) => `echo ${s}; exec ${real.bin}; echo ${n}`, (ch, ms, head) => ({ ch, head }))).result.ch);
    });
    after(async () => {
      if (root) root.close();
      if (device) device.stop();
      open._paths = null;
      fs.rmSync(RULE, { force: true });
      helper.remove();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    });

    it('it is the account and nothing of root went along, looked at from outside', async () => {
      const r = await reserve();
      const who = { ...kim(), groups: [kim().gid, world.team] };
      const s = await become(r, who, root);
      const of = (f) => fs.readFileSync(`/proc/${r.pid}/${f}`, 'latin1');
      const status = of('status');
      for (const line of [`Uid:\t${Array(4).fill(who.uid).join('\t')}`, 'CapEff:\t0000000000000000', 'CapBnd:\t0000000000000000', 'NoNewPrivs:\t1', 'Umask:\t0022']) assert.ok(status.includes(line + '\n'), line);
      assert.deepEqual([of('environ').split('\0').filter(Boolean), fs.readlinkSync(`/proc/${r.pid}/cwd`), fs.readdirSync(`/proc/${r.pid}/fd`).sort()], [['PATH=/usr/bin:/bin'], '/', ['0', '1', '2']]);
      assert.match(of('limits'), /Max core file size +0 +0 /);
      assert.match(of('limits'), /Max open files +1024 +1024 /);
      const p = path.join(world.home('gcwkim'), 'neu');
      await s.closeHandle(await s.openFile(p, 'create', 0o644));
      assert.equal(fs.statSync(p).uid, who.uid);
      assert.equal(await codeOf(s.openFile('/etc/shadow', 'read')), 'denied');
      assert.equal((await root.lstat('/')).uid, 0);
      fs.rmSync(p);
      s.close();
      assert.ok(await gone(r.pid), 'nothing is left of it');
    });

    it('a line that is not an account ends it, whoever sends it; it never lives on as root', async () => {
      for (const line of ['4294967295 1 1', '4294967296 1 1', '1 4294967295 4294967295', '1 1 4294967295', '1 1 1,4294967295', '1 1 1,4294967296', '1 1 1,4294967297', '1 1 4294967296', '1 1 1,65534', '1 1 1,01', '65534 1 1', '1 65534 65534', '0 1 1', '1 0 0', '1 1 0', '1 1 1,0', '01 1 1', '1 1', '1 1 1 1', '', '1 1 ,1', '1 1 1,', '1 1 1,,1', '99999999999999999999 1 1', '-1 1 1', '1 1 1;id', '* * *', '1 1 $(id)', 'gcwkim 1 1']) {
        const r = await reserve();
        r.ch.write(line + '\n');
        assert.ok(await gone(r.pid), JSON.stringify(line));
      }
    });

    it('not proved: closed, and not one byte of SFTP was said to it', async () => {
      for (const change of [(t) => t.replace(/^CapEff:.*$/m, 'CapEff:\t0000000000000001'), (t) => t.replace(/^NoNewPrivs:.*$/m, 'NoNewPrivs:\t0'), (t) => t.replace(/^Groups:.*$/m, 'Groups:\t0')]) {
        const r = await reserve();
        const said = [];
        const { write } = r.ch;
        r.ch.write = function (d, ...a) { said.push(String(d)); return write.call(this, d, ...a); };
        assert.equal(await codeOf(become(r, kim(), lying(change))), 'account_lost');
        assert.deepEqual(said, [`${kim().uid} ${kim().gid} ${kim().gid}\n`]);
        assert.ok(await gone(r.pid), `still there: ${state(r.pid)}`);
      }
    });

    it('used once only; a number of nobody is refused before anything is sent', async () => {
      const r = await reserve();
      assert.equal(await codeOf(become(r, { uid: 4294967295, gid: 1, groups: [1] }, root)), 'invalid');
      assert.ok(alive(r.pid) && !r.used);
      const s = await become(r, kim(), root);
      assert.equal(await codeOf(become(r, { ...world.id.gcwtom, groups: [world.id.gcwtom.gid] }, root)), 'invalid');
      s.close();
    });

    it('the account can end its channel, before and after the first request: that is noticed, root goes on', async () => {
      const kill = (pid) => spawnSync('setpriv', [`--reuid=${kim().uid}`, `--regid=${kim().gid}`, '--clear-groups', 'kill', '-9', String(pid)]).status;
      const r = await reserve();
      const s = await become(r, kim(), root);
      assert.equal(kill(r.pid), 0);
      assert.equal(await codeOf(s.lstat('/')), 'closed');
      // while it is still root it cannot
      const q = await reserve();
      assert.notEqual(kill(q.pid), 0);
      q.close();
      // it dies in the very moment it changes
      const t = await reserve();
      const { write } = t.ch;
      t.ch.write = function (...a) { const x = write.apply(this, a); process.kill(t.pid, 'SIGKILL'); return x; };
      assert.equal(await codeOf(become(t, kim(), root)), 'account_lost');
      assert.equal((await root.lstat('/')).type, 'dir');
    });

    it('a device whose setpriv does not know all of it says so, and nothing starts', async () => {
      const real2 = script('START', 'NONE');
      for (const [from, to] of [['--no-new-privs', '--kennt-es-nicht'], ['/usr/bin/setpriv', '/gibt/es/nicht'], ['/bin/true', '/bin/false']]) {
        assert.ok(real2.includes(from));
        const r = spawnSync('/bin/sh', [], { encoding: 'utf8', input: real2.replaceAll(from, to) });
        assert.deepEqual([r.status, r.stdout], [0, 'NONE\n'], from);
      }
    });

    it('every scene is what its name says: whom the folder belongs to, and whether that account may change something there', async () => {
      for (const c of list.filter((x) => x.owner.uid)) {
        const s = await as({ ...c.owner, groups: [c.owner.gid] });
        assert.equal(fs.statSync(c.dir).uid, c.owner.uid, c.name);
        assert.equal(await codeOf(s.mkdir(path.join(c.dir, 'neu'), 0o755)), c.own ? 'ok' : 'denied', c.name);
        fs.rmSync(path.join(c.dir, 'neu'), { recursive: true, force: true });
        s.close();
      }
    });

    it('the folder is exchanged for a link to one of the system: whatever the account does there is refused by the device', async () => {
      const system = path.join(dir, 'system');
      const other = path.join(dir, 'home', 'gcwtom', 'geheim');
      fs.mkdirSync(system); fs.writeFileSync(path.join(system, 'x'), 'wichtig');
      fs.mkdirSync(other); fs.writeFileSync(path.join(other, 'x'), 'von tom');
      for (const c of list.filter((x) => x.way === 'account' && x.own)) {
        const s = await as({ ...c.owner, groups: [c.owner.gid] });
        for (const target of [system, ...(c.owner.name === 'gcwkim' ? [other] : [])]) {
          const x = path.join(c.dir, 'x');
          const all = () => [fs.readdirSync(target), fs.readFileSync(path.join(target, 'x'), 'utf8'), (fs.statSync(path.join(target, 'x')).mode & 0o7777), fs.statSync(path.join(target, 'x')).uid];
          const was = all();
          fs.renameSync(c.dir, c.dir + '-weg'); fs.symlinkSync(target, c.dir);
          try {
            for (const [name, op] of Object.entries({
              rename: () => s.rename(x, path.join(c.dir, 'y')), 'take away': () => s.rename(x, path.join(world.home(c.owner.name), 'geholt')), unlink: () => s.unlink(x), write: () => s.openFile(x, 'write'), create: () => s.openFile(path.join(c.dir, 'n'), 'create', 0o644),
              mkdir: () => s.mkdir(path.join(c.dir, 'n'), 0o755), chmod: () => s.setstat(x, { mode: 0o777 }), chown: () => s.setstat(x, { uid: c.owner.uid, gid: c.owner.gid }),
            })) assert.notEqual(await codeOf(op()), 'ok', `${c.name}: ${name} in ${target}`);
          } finally { fs.unlinkSync(c.dir); fs.renameSync(c.dir + '-weg', c.dir); }
          assert.deepEqual(all(), was, c.name);
        }
        // and in the real folder it goes on
        assert.equal(await codeOf(s.rename(path.join(c.dir, 'x'), path.join(c.dir, 'y'))), 'ok', c.name);
        await s.rename(path.join(c.dir, 'y'), path.join(c.dir, 'x'));
        s.close();
      }
    });

    const way = async (d, o = {}) => wayFor(Buffer.from(d), { root, isPrivate: (q) => new Trash(root, { home: '/root', root: true }).isPrivate(q), known: () => owners.known(root), can: () => true, ...o });

    it('every row of the table: who changes something there, and with which groups', async () => {
      for (const c of list) {
        const r = await way(c.dir);
        assert.equal(r.way, c.way, `${c.name}: ${JSON.stringify(r)}`);
        if (c.way !== 'account') continue;
        assert.deepEqual([r.who.uid, r.who.gid, r.who.groups], [c.owner.uid, c.owner.gid, fs.statSync(c.dir).gid === world.team ? [c.owner.gid, world.team] : [c.owner.gid]], c.name);
        // 5: no channel for it, and one that is lost
        assert.equal((await way(c.dir, { can: () => false })).way, 'move', c.name);
        assert.equal((await way(c.dir, { lost: (uid) => uid === c.owner.uid, can: () => false })).way, 'lost', c.name);
      }
      const u = path.join(dir, 'fremd'); // the number of a container
      fs.mkdirSync(u); fs.chownSync(u, 123456, 123456);
      assert.deepEqual(await way(u), { way: 'move', why: 'service' });
      fs.symlinkSync(world.home('gcwkim'), path.join(dir, 'verweis'));
      await assert.rejects(way(path.join(dir, 'verweis')), (e) => e.code === 'moved');
    });

    it('nothing the account can change on its own makes it root instead', async () => {
      const home = world.home('gcwkim');
      const run = (...a) => assert.equal(spawnSync('setpriv', [`--reuid=${kim().uid}`, `--regid=${kim().gid}`, '--clear-groups', ...a]).status, 0, a.join(' '));
      const d = path.join(home, 'alle');
      for (const [what, does, undo] of [
        ['opens its home', ['chmod', '0777', home], ['chmod', '0755', home]], ['shuts its home', ['chmod', '0000', home], ['chmod', '0755', home]], ['shuts the folder', ['chmod', '0000', d], ['chmod', '0777', d]],
        ['sets the group', ['chmod', '2777', d], ['chmod', '0777', d]],
      ]) {
        run(...does);
        try { assert.equal((await way(d)).way, 'account', what); } finally { run(...undo); }
      }
    });

    it('the channels of one session: two accounts, each its own; whoever ends its channel is lost, not root', async () => {
      const lost = [];
      const a = new Accounts(client, root, { direct: !way0.bin, onLost: (w) => lost.push(w.name) });
      assert.ok(!a.can(kim().uid));
      a.able(true);
      const pw = way0.bin ? Buffer.from(PW) : null;
      assert.equal(await a.spare(pw), way0.bin ? 2 : 0);
      if (pw) assert.equal(pw.toString(), PW, 'the bytes belong to the caller');
      const tom = { ...world.id.gcwtom, groups: [world.id.gcwtom.gid] };
      const dienst = { ...world.id.gcwdienst, groups: [world.id.gcwdienst.gid] };
      const [s1, s2] = await Promise.all([a.get(kim()), a.get(kim())]);
      assert.equal(s1, s2);
      assert.equal(s1.timeoutMs, 20000, 'as long as root has for an answer, not the time for the proof');
      const t = await a.get(tom);
      const uidOf = async (s) => { const h = await s.openFile('/proc/self/status', 'read'); const x = (await s.read(h, 0, 8192)).toString(); await s.closeHandle(h); return Number(/^Uid:\t(\d+)/m.exec(x)[1]); };
      assert.deepEqual([await uidOf(s1), await uidOf(t)], [kim().uid, tom.uid]);
      assert.deepEqual([a.can(kim().uid), a.can(tom.uid), a.can(dienst.uid)], [true, true, false]);
      assert.equal(await codeOf(a.get(dienst)), 'account_none');
      const h = await s1.openFile('/proc/self/status', 'read');
      const pid = /^Pid:\t(\d+)/m.exec((await s1.read(h, 0, 8192)).toString())[1];
      const closed = new Promise((r) => { s1.onClosed(r); });
      assert.equal(spawnSync('setpriv', [`--reuid=${kim().uid}`, `--regid=${kim().gid}`, '--clear-groups', 'kill', '-9', pid]).status, 0);
      await closed;
      assert.ok(a.lost(kim().uid), 'at once');
      await until(() => lost.length); // it is said when it was not the whole connection
      await new Promise((r) => { setTimeout(r, 200); }); // … and once
      assert.deepEqual([lost, a.lost(kim().uid), a.can(kim().uid) && !a.lost(kim().uid), a.can(dienst.uid)], [['gcwkim'], true, false, false]);
      assert.equal(await codeOf(a.get(kim())), 'account_lost');
      assert.equal((await t.lstat('/')).type, 'dir', 'the other one goes on');
      a.end();
      assert.equal(await codeOf(t.lstat('/')), 'ended');
      assert.equal(await codeOf(a.get(tom)), 'ended');
      assert.deepEqual(lost, ['gcwkim'], 'the end is no loss');
    });

    it('a change that cannot succeed is a loss as well; a wrong password opens nothing and is tried once', async () => {
      const a = new Accounts(client, lying((t) => t.replace(/^CapEff:.*$/m, 'CapEff:\t1')), { direct: !way0.bin });
      a.able(true);
      await a.spare(way0.bin ? Buffer.from(PW) : null);
      assert.equal(await codeOf(a.get(kim())), 'account_lost');
      assert.ok(a.lost(kim().uid));
      a.end();
      if (!way0.bin) return;
      const b = new Accounts(client, root);
      b.able(true);
      const { exec } = client;
      let n = 0;
      client.exec = function (...x) { n++; return exec.apply(this, x); };
      try { assert.equal(await b.spare(Buffer.from('falsch')), 0); } finally { client.exec = exec; }
      b.able(false);
      assert.deepEqual([n, b.can(kim().uid), await b.spare(null), b.can(kim().uid)], [1, false, 0, false]);
      b.end();
    });

    describe('changes in the folders of others', () => {
      const { Workspace } = require('../src/services/remote/files/workspace');
      const id = (x) => Buffer.from(x).toString('base64url');
      const p = (...a) => path.join(dir, ...a);
      const uidAt = (f) => fs.lstatSync(f).uid;
      let dev, w, a, log;
      const bin = (home) => { const d = path.join(home, '.local/share/Trash/files'); return fs.existsSync(d) ? fs.readdirSync(d).map((f) => f.replace(/\.[^.]+$/, '')).sort() : []; };
      const rootBin = () => bin(p('roothome'));
      const ok = async (q) => { const r = await q; if (r.failed && r.failed.length) throw new SftpError(r.failed[0].code); if (r.error) throw new SftpError(r.error); return r; };
      const put = (c, n = 'x', text = 'mein') => { const f = path.join(c.dir, n); fs.writeFileSync(f, text); fs.chownSync(f, c.owner.uid, c.owner.gid); return f; };
      async function area(write = true) {
        log = [];
        w = new Workspace({ person: 1, account: 'gcwadm', write, sudo: !!way0.bin, target: dir, login: `account ${dir}`, rootHome: p('roothome'), connect: () => dev.connect(), audit: (x, d) => log.push([x, d]) });
        await w.start();
        if (way0.bin) await w.rootOn(PW);
        a = way0.bin ? w.root : w;
        if (!way0.bin) { a.trash.home = Buffer.from(p('roothome')); a.trash.homeBin = Buffer.from(p('roothome/.local/share/Trash')); }
      }
      const end = async () => { if (w) { w.close(); await w.ending; w = null; } };
      before(async () => {
        fs.mkdirSync(p('roothome'), { mode: 0o700 });
        const b = path.join(dir, 'bin');
        dev = await bridge.start({
          env: { ...process.env, PATH: `${b}:${process.env.PATH}` }, wrap: (cmd) => (way0.bin ? ['runuser', ['-u', 'gcwadm', '--', '/bin/sh', '-c', cmd]] : ['/bin/sh', ['-c', cmd]]),
          subsystem: way0.bin ? (ch) => { const c = spawn('setpriv', [`--reuid=${world.id.gcwadm.uid}`, `--regid=${world.id.gcwadm.gid}`, '--clear-groups', real.bin], { cwd: world.home('gcwadm'), stdio: ['pipe', 'pipe', 'ignore'] }); c.stdin.on('error', () => {}); c.stdout.on('data', (d) => ch.write(d)); ch.on('data', (d) => c.stdin.write(d)); ch.on('close', () => c.stdin.end()); c.on('close', () => ch.end()); } : true,
        });
        fs.mkdirSync(world.home('gcwadm')); fs.chownSync(world.home('gcwadm'), world.id.gcwadm.uid, world.id.gcwadm.gid);
        await area();
      });
      after(async () => { await end(); if (dev) dev.stop(); });

      it('in every row: made, renamed, rights, deleted, back and gone for good — by whom it should be, and into whose bin', async () => {
        for (const c of list) {
          const by = c.way === 'account' ? c.owner.name : undefined;
          const at = id(c.dir);
          log.length = 0;
          if (c.own || !by) {
            await a.mkdir(at, 'neu');
            // who signs in as root and is not the account: what is made is root's, as before
            const whose = by || way0.bin ? c.owner.uid : 0;
            assert.equal(uidAt(path.join(c.dir, 'neu')), whose, c.name);
            await a.rename(at, id('neu'), 'neu2');
            assert.equal(uidAt(path.join(c.dir, 'neu2')), whose, c.name);
            put(c, 'y');
            await a.chmod(at, id('y'), 0o600, 0o644);
            assert.equal(fs.statSync(path.join(c.dir, 'y')).mode & 0o777, 0o600, c.name);
            const mine = () => (by ? bin(world.home(by)) : rootBin());
            const other = () => (by ? rootBin() : []);
            const was = mine().length;
            const others = other().length;
            const h = await a.hasBin(at);
            assert.deepEqual([h.bin, h.whose, h.forever], [true, by, !!by], c.name);
            await ok(a.remove(at, [id('neu2'), id('y')]));
            assert.deepEqual([fs.existsSync(path.join(c.dir, 'y')), fs.existsSync(path.join(c.dir, 'neu2')), mine().length - was, other().length - others], [false, false, 2, 0], c.name);
            const items = (await a.bin(at)).items.filter((i) => i.from === c.dir);
            assert.deepEqual([items.map((i) => i.name).sort(), items.map((i) => i.whose)], [['neu2', 'y'], by ? [by, by] : items.map((i) => i.whose)], c.name);
            const of = (n) => items.find((i) => i.name === n).id;
            await ok(a.binDo(at, 'restore', [of('y')]));
            assert.equal(uidAt(path.join(c.dir, 'y')), c.owner.uid, c.name);
            await ok(a.binDo(at, 'remove', [of('neu2')]));
            await ok(a.remove(at, [id('y')]));
            const left = (await a.bin(at)).items.filter((i) => i.from === c.dir);
            await ok(a.binDo(at, 'remove', left.map((i) => i.id)));
            assert.deepEqual([mine().length - was, other().length - others], [0, 0], c.name);
            assert.deepEqual([...new Set(log.map(([, d]) => `${d.by}/${d.as}`))], [by ? `${by}/undefined` : `undefined/${way0.bin ? 'root' : 'undefined'}`], `${c.name}: ${JSON.stringify(log)}`);
          } else assert.equal(await codeOf(a.mkdir(at, 'neu')), 'denied', c.name);
        }
      });

      it('what is not the account’s in there: a folder of root goes the way of root, rights of a file as well', async () => {
        const c = list.find((x) => x.name === '6 the home');
        const n = path.join(c.dir, 'von-root');
        fs.mkdirSync(n); fs.writeFileSync(path.join(n, 'i'), 'i');
        const f = path.join(c.dir, 'datei-root'); fs.writeFileSync(f, 'r');
        log.length = 0;
        await a.rename(id(c.dir), id('von-root'), 'von-root2');
        await a.chmod(id(c.dir), id('datei-root'), 0o600, 0o644);
        const was = rootBin().length;
        await ok(a.remove(id(c.dir), [id('von-root2'), id('datei-root')]));
        assert.deepEqual([rootBin().length - was, bin(c.dir).includes('datei-root')], [1, true]);
        assert.deepEqual(log.map(([x, d]) => [x, d.by]).sort(), [['chmod', undefined], ['rename', undefined], ['trash', 'gcwkim'], ['trash', undefined]].sort());
        const items = (await a.bin(id(c.dir))).items;
        assert.deepEqual(items.filter((i) => /root/.test(i.name)).map((i) => [i.name, i.whose]).sort(), [['datei-root', 'gcwkim'], ['von-root2', 'root']]);
        await a.binDo(id(c.dir), 'empty');
        assert.deepEqual([(await a.bin(id(c.dir))).items, bin(c.dir)], [[], []]);
      });

      it('the folder is exchanged at any request: nothing of the system or of another account is ever touched, and root does not go on', async () => {
        const system = p('system2');
        const see = () => JSON.stringify(fs.readdirSync(system, { recursive: true }).sort().map((f) => { const s = fs.lstatSync(path.join(system, f)); return [f, s.uid, s.mode, s.size, s.ino]; }));
        for (const name of ['6 everybody may write as well', '6 below a folder of a third account']) {
          const c = list.find((x) => x.name === name);
          for (const [what, op] of Object.entries({ mkdir: () => a.mkdir(id(c.dir), 'n'), rename: () => a.rename(id(c.dir), id('x'), 'y'), chmod: () => a.chmod(id(c.dir), id('x'), 0o666, 0o644), remove: () => ok(a.remove(id(c.dir), [id('x')])), forever: () => ok(a.remove(id(c.dir), [id('x')], { forever: true })) })) {
            for (const back of [0, 2]) {
              let k = 1;
              for (; k < 300; k++) {
                fs.rmSync(system, { recursive: true, force: true });
                fs.mkdirSync(system); fs.writeFileSync(path.join(system, 'x'), 'mein'); fs.mkdirSync(path.join(system, 'd'));
                fs.rmSync(c.dir, { recursive: true, force: true }); fs.mkdirSync(c.dir); fs.chownSync(c.dir, c.owner.uid, c.owner.gid); fs.chmodSync(c.dir, name.includes('everybody') ? 0o777 : 0o755);
                put(c);
                const was = see();
                const rootHad = rootBin().length;
                log.length = 0;
                const s = await a.accounts.get({ ...c.owner, groups: [c.owner.gid], home: Buffer.from(world.home(c.owner.name)) });
                const undo = [a.sftp, s].map((x) => { const { _ask } = x; x._ask = (...y) => { n++; if (n === k) { fs.renameSync(c.dir, c.dir + '-e'); fs.symlinkSync(system, c.dir); } if (back && n === k + back && fs.existsSync(c.dir + '-e')) { fs.unlinkSync(c.dir); fs.renameSync(c.dir + '-e', c.dir); } return _ask.apply(x, y); }; return () => { x._ask = _ask; }; });
                let n = 0;
                const code = await codeOf(op());
                undo.forEach((u) => u());
                if (fs.existsSync(c.dir + '-e')) { fs.unlinkSync(c.dir); fs.renameSync(c.dir + '-e', c.dir); }
                const said = `${name}, ${what}, request ${k}, back ${back}: ${code} ${JSON.stringify(log)}`;
                assert.equal(see(), was, said);
                assert.equal(rootBin().length, rootHad, said);
                // the rights of a file: shown one of root for a moment, root does it, with the proof which file it is (rights.js)
                if (what !== 'chmod') assert.ok(log.every(([, d]) => d.by === c.owner.name), said);
                if (n < k) { assert.equal(code, 'ok', said); break; }
              }
              assert.ok(k > 5 && k < 300, `${what} ${k}`);
            }
          }
          fs.rmSync(path.join(world.home(c.owner.name), '.local'), { recursive: true, force: true });
        }
      });

      it('a pipe or a link in the place of an info file: the bin is shown at once, the entry can go, the channel stays', async () => {
        const c = list.find((x) => x.name === '6 the home');
        put(c, 'p1'); put(c, 'p2');
        await ok(a.remove(id(c.dir), [id('p1'), id('p2')]));
        const info = path.join(c.dir, '.local/share/Trash/info');
        for (const f of fs.readdirSync(info)) {
          if (!/^p[12]\./.test(f)) continue;
          fs.rmSync(path.join(info, f));
          if (f.startsWith('p1')) { assert.equal(spawnSync('mkfifo', [path.join(info, f)]).status, 0); fs.chownSync(path.join(info, f), c.owner.uid, c.owner.gid); } else fs.symlinkSync('/etc/passwd', path.join(info, f));
        }
        const began = Date.now();
        const items = (await a.bin(id(c.dir))).items.filter((i) => /^p[12]\./.test(i.name));
        assert.deepEqual([items.length, items.map((i) => i.from), Date.now() - began < 3000], [2, [null, null], true]);
        await ok(a.binDo(id(c.dir), 'remove', items.map((i) => i.id)));
        assert.deepEqual([(await a.bin(id(c.dir))).items.filter((i) => /^p[12]/.test(i.name)), a.accounts.lost(c.owner.uid), fs.readdirSync(info).filter((f) => /^p[12]/.test(f))], [[], false, []]);
      });

      it('what lies in the bin of an account for more than 30 days goes when its channel is used first; what is not from GateControl stays', async () => {
        const c = list.find((x) => x.name === '6 in a closed home');
        const home = world.home('gcwtom');
        for (const n of ['alt', 'fremd', 'jung']) { put(c, n); await ok(a.remove(id(c.dir), [id(n)])); }
        const info = path.join(home, '.local/share/Trash/info');
        const day = new Date(Date.now() - 31 * 86400e3);
        for (const f of fs.readdirSync(info)) {
          const q = path.join(info, f);
          if (f.startsWith('jung')) continue;
          fs.writeFileSync(q, fs.readFileSync(q, 'utf8').replace(/^DeletionDate=.*$/m, `DeletionDate=${day.toISOString().slice(0, 19)}`).replace(/^X-GateControl=.*\n/m, f.startsWith('alt') ? `X-GateControl=${day.toISOString()}\n` : ''));
          fs.utimesSync(q, day, day);
        }
        // who may only look removes nothing, in no bin
        await end();
        await area(false);
        assert.ok((await a.bin(id(c.dir))).items.some((i) => i.name === 'alt' && i.whose === 'gcwtom'));
        await new Promise((r) => { setTimeout(r, 300); });
        assert.deepEqual([bin(home).includes('alt'), log.filter(([x]) => x !== 'sudo_on')], [true, []]);
        await end();
        await area();
        await a.mkdir(id(c.dir), 'weckt');
        // first the entry goes, then the log says so
        const swept = () => log.some(([x, d]) => x === 'trash_sweep' && d.by === 'gcwtom' && d.count === 1);
        await until(() => !bin(home).includes('alt') && swept());
        assert.deepEqual(bin(home).filter((n) => ['alt', 'fremd', 'jung'].includes(n)), ['fremd', 'jung']);
        assert.ok(swept(), JSON.stringify(log));
        fs.rmSync(path.join(c.dir, 'weckt'), { recursive: true, force: true });
      });

      const upload = async (c, n, { taken = 'ask', text = 'NEU', owner, id: from = null, stamp = null, rights = null } = {}) => {
        const b = Buffer.from(text);
        const { upload: u, name } = await a.uploadStart(id(c.dir), from ? null : n, b.length, taken, owner, { id: from, stamp, rights });
        try { if (b.length) await a.uploadPart(u, 0, [b]); return { ...await a.uploadFinish(u), name }; } catch (e) { await a.uploadCancel(u).catch(() => {}); throw e; }
      };
      const at = (c, n) => { const q = fs.statSync(path.join(c.dir, n)); return [q.uid, q.gid, (q.mode & 0o7777).toString(8), fs.readFileSync(path.join(c.dir, n), 'utf8')]; };

      it('uploaded, replaced, saved and saved beside, in every row: by whom it should be, whose it is, and into whose bin', async () => {
        for (const c of list.filter((x) => x.own || x.way !== 'account')) {
          const by = c.way === 'account' ? c.owner.name : undefined;
          const { uid, gid } = c.owner;
          const whose = by || way0.bin ? [uid, fs.statSync(c.dir).mode & 0o2000 ? fs.statSync(c.dir).gid : by ? gid : fs.statSync(c.dir).gid] : [0, 0];
          log.length = 0;
          await upload(c, 'n');
          assert.deepEqual([at(c, 'n').slice(0, 1), at(c, 'n').slice(2)], [whose.slice(0, 1), ['644', 'NEU']], c.name);
          const f = put(c, 'n', 'alt'); fs.chmodSync(f, 0o640); fs.chownSync(f, uid, gid);
          const mine = () => (by ? bin(world.home(by)) : rootBin()).filter((x) => x === 'n').length;
          const had = mine();
          await upload(c, 'n', { taken: 'replace' });
          assert.deepEqual([at(c, 'n'), mine() - had], [[uid, gid, '640', 'NEU'], 1], c.name);
          const t = await a.text(id(c.dir), id('n'));
          const r = await upload(c, 'n', { taken: 'replace', id: t.id, stamp: t.stamp, text: 'GESPEICHERT' });
          assert.deepEqual([at(c, 'n'), r.stamp === (await a.text(id(c.dir), id('n'))).stamp], [[uid, gid, '640', 'GESPEICHERT'], true], c.name);
          const copy = await upload(c, 'n', { taken: 'both', id: t.id, rights: t.rights, text: 'DANEBEN' });
          assert.deepEqual(at(c, copy.name), [uid, gid, '640', 'DANEBEN'], c.name);
          assert.deepEqual([...new Set(log.filter(([x]) => x !== 'sudo_on').map(([, d]) => `${d.by}/${d.as}`))], [by ? `${by}/undefined` : `undefined/${way0.bin ? 'root' : 'undefined'}`], `${c.name}: ${JSON.stringify(log)}`);
          assert.deepEqual(fs.readdirSync(c.dir).filter((x) => x.startsWith('.gc-')), [], c.name);
          for (const n of ['n', copy.name]) fs.rmSync(path.join(c.dir, n));
        }
      });

      it('what is to be somebody else’s, or takes the place of something that is, goes the way of root', async () => {
        const c = list.find((x) => x.name === '6 the home');
        for (const n of ['r', 'm']) { fs.writeFileSync(path.join(c.dir, n), 'root'); fs.chmodSync(path.join(c.dir, n), 0o644); }
        log.length = 0;
        if (way0.bin) { await upload(c, 'neu-root', { owner: 'root' }); assert.equal(at(c, 'neu-root')[0], 0); fs.rmSync(path.join(c.dir, 'neu-root')); }
        await upload(c, 'r', { taken: 'replace' });
        assert.deepEqual(at(c, 'r'), [0, 0, '644', 'NEU']);
        const t = await a.text(id(c.dir), id('m'));
        await upload(c, 'm', { taken: 'replace', id: t.id, stamp: t.stamp });
        const copy = await upload(c, 'm', { taken: 'both', id: t.id, rights: t.rights });
        assert.deepEqual([at(c, 'm')[0], at(c, copy.name)[0]], [0, 0]);
        assert.ok(log.every(([, d]) => !d.by), JSON.stringify(log));
        for (const n of ['r', 'm', copy.name]) fs.rmSync(path.join(c.dir, n));
      });

      it('a text of root, whose file the account exchanged meanwhile: its contents never come to lie in a file of the account, saved or saved beside, whatever the page says', async () => {
        const c = list.find((x) => x.name === '6 the home');
        const f = path.join(c.dir, 'notiz');
        const his = `${c.owner.uid}:${c.owner.gid}:644`;
        for (const swap of ['another one', 'gone', 'taken over']) {
          for (const how of ['beside', 'beside, with other rights said', 'beside, nothing said', 'saved', 'saved, as it is now']) {
            fs.writeFileSync(f, 'GEHEIM', { mode: 0o600 });
            const t = await a.text(id(c.dir), id('notiz'));
            if (swap === 'taken over') fs.chownSync(f, c.owner.uid, c.owner.gid); else fs.rmSync(f);
            if (swap === 'another one') put(c, 'notiz', 'untergeschoben');
            const s = await a.accounts.get({ ...c.owner, groups: [c.owner.gid], home: Buffer.from(c.dir) });
            const { openFile } = s;
            const made = [];
            s.openFile = (p, h, ...x) => { if (h === 'create') made.push(String(p)); return openFile.call(s, p, h, ...x); };
            const said = `${swap}, ${how}`;
            let r = null;
            try {
              const stamp = how === 'saved, as it is now' && swap !== 'gone' ? (await a.text(id(c.dir), id('notiz'))).stamp : t.stamp;
              const o = how.startsWith('saved') ? { taken: 'replace', stamp } : { taken: 'both', rights: { beside: t.rights, 'beside, nothing said': null }[how] === undefined ? his : how === 'beside' ? t.rights : null };
              r = await upload(c, 'notiz', { id: t.id, text: 'GEHEIM!', ...o }).catch((e) => e);
            } finally { s.openFile = openFile; }
            assert.deepEqual(made, [], `${said}: nothing over the channel of the account`);
            if (how.startsWith('beside')) { const [uid, , mode, text] = at(c, r.name); assert.deepEqual([uid, mode, text], [0, '600', 'GEHEIM!'], said); fs.rmSync(path.join(c.dir, r.name)); } else if (how === 'saved' || swap === 'gone') assert.equal(r.code, 'stale', said);
            fs.rmSync(f, { force: true });
          }
        }
      });

      it('a text of root is saved while the account exchanges the file at any request: what was written is never its own, nor readable for more', async () => {
        const c = list.find((x) => x.name === '6 the home');
        const f = path.join(c.dir, 'notiz');
        for (const back of [0, 1, 2, 3]) {
          let k = 1;
          for (; k < 400; k++) {
            for (const n of fs.readdirSync(c.dir)) if (n.startsWith('notiz')) fs.rmSync(path.join(c.dir, n));
            fs.writeFileSync(f, 'GEHEIM', { mode: 0o600 });
            const t = await a.text(id(c.dir), id('notiz'));
            fs.chmodSync(put(c, 'notiz-e', 'harmlos'), 0o644);
            const s = await a.accounts.get({ ...c.owner, groups: [c.owner.gid], home: Buffer.from(c.dir) });
            let n = 0;
            const turn = () => { try { fs.renameSync(f, `${f}-t`); fs.renameSync(`${f}-e`, f); fs.renameSync(`${f}-t`, `${f}-e`); } catch { /* it is just put away */ } };
            const undo = [a.sftp, s].map((x) => { const { _ask } = x; x._ask = (...y) => { n++; if (n === k || (back && n === k + back)) turn(); return _ask.apply(x, y); }; return () => { x._ask = _ask; }; });
            const code = await codeOf(upload(c, 'notiz', { taken: 'replace', id: t.id, stamp: t.stamp, text: 'GEHEIM!' }));
            undo.forEach((u) => u());
            for (const x of fs.readdirSync(c.dir).filter((q) => q.startsWith('notiz'))) {
              const [uid, , mode, text] = at(c, x);
              if (text === 'GEHEIM!') assert.deepEqual([uid, mode], [0, '600'], `request ${k}, back ${back}: ${code} ${x}`);
            }
            if (n < k) { assert.equal(code, 'ok'); break; }
          }
          assert.ok(k > 10 && k < 400, String(k));
        }
        for (const n of fs.readdirSync(c.dir)) if (n.startsWith('notiz')) fs.rmSync(path.join(c.dir, n));
      });

      it('so many texts that the first is forgotten: whose the next ones were before is not known any more', () => {
        const ours = { opened: new Map(), _wasOpened: a._wasOpened };
        const p = (n) => Buffer.from(`/x/${n}`);
        for (let n = 0; n <= 1000; n++) ours._wasOpened(p(n), '0:0:600');
        assert.equal(ours._wasOpened(p(0)), undefined);
        assert.deepEqual([[...ours._wasOpened(p(0), '1000:1000:644')], [...ours._wasOpened(p(1000))]], [['?', '1000:1000:644'], ['0:0:600']]);
      });

      it('a group the account may not set: a text is not saved, a file that is replaced says it', async () => {
        const c = list.find((x) => x.name === '6 the home');
        const f = put(c, 'g'); fs.chownSync(f, c.owner.uid, world.id.gcwtom.gid); fs.chmodSync(f, 0o640);
        const t = await a.text(id(c.dir), id('g'));
        assert.equal(await codeOf(upload(c, 'g', { taken: 'replace', id: t.id, stamp: t.stamp })), 'keeps_owner');
        assert.deepEqual(at(c, 'g'), [c.owner.uid, world.id.gcwtom.gid, '640', 'mein']);
        const r = await upload(c, 'g', { taken: 'replace' });
        assert.deepEqual([at(c, 'g'), r.group], [[c.owner.uid, c.owner.gid, '600', 'NEU'], 1], 'the group it has now may do no more than everybody');
        fs.rmSync(f);
      });

      it('another group, whatever the reason: neither it nor everybody else may do what not both could before', async () => {
        const { narrowed } = require('../src/services/remote/files/staged');
        assert.deepEqual([0o640, 0o604, 0o664, 0o646, 0o755, 0o777, 0o600].map((m) => narrowed(m).toString(8)), ['600', '600', '644', '644', '755', '777', '600']);
        if (!way0.bin) return;
        // an account replaces a file of somebody else in its own folder: owner and group are another one afterwards
        const home = world.home('gcwadm');
        const f = path.join(home, 'vonkim');
        fs.writeFileSync(f, 'alt'); fs.chownSync(f, world.id.gcwkim.uid, world.id.gcwkim.gid); fs.chmodSync(f, 0o664);
        const { upload: u } = await w.uploadStart(id(home), 'vonkim', 3, 'replace');
        await w.uploadPart(u, 0, [Buffer.from('NEU')]);
        const r = await w.uploadFinish(u);
        const q = fs.statSync(f);
        assert.deepEqual([q.uid, q.gid, (q.mode & 0o7777).toString(8), r.group], [world.id.gcwadm.uid, world.id.gcwadm.gid, '644', undefined]);
        fs.rmSync(f);
      });

      it('no bin for the account: a new file can come, one that is there is not replaced, and the bin of root is not used', async () => {
        const c = list.find((x) => x.name === '6 below a folder of a third account');
        put(c, 'da');
        fs.chmodSync(world.home('gcwkim'), 0o777);
        try {
          const had = rootBin().length;
          assert.equal(await codeOf(upload(c, 'da', { taken: 'replace' })), 'no_own_trash');
          await upload(c, 'neu');
          assert.deepEqual([at(c, 'da')[3], at(c, 'neu')[3], rootBin().length], ['mein', 'NEU', had]);
        } finally { fs.chmodSync(world.home('gcwkim'), 0o755); }
        for (const n of ['da', 'neu']) fs.rmSync(path.join(c.dir, n));
      });

      it('the folder is exchanged at any request of an upload or a saving: nothing of the system or of another account changes, root does not go on', async () => {
        const system = p('system3');
        const see = () => JSON.stringify(fs.readdirSync(system, { recursive: true }).sort().map((f) => { const s = fs.lstatSync(path.join(system, f)); return [f, s.uid, s.mode, s.size, s.ino, s.mtimeMs]; }));
        const c = list.find((x) => x.name === '6 everybody may write as well');
        const ops = {
          new: () => upload(c, 'n'), replace: () => upload(c, 'x', { taken: 'replace' }),
          save: async () => { const t = await a.text(id(c.dir), id('x')); await upload(c, 'x', { taken: 'replace', id: t.id, stamp: t.stamp }); },
        };
        for (const [what, op] of Object.entries(ops)) {
          for (const back of [0, 2]) {
            let k = 1;
            for (; k < 400; k++) {
              fs.rmSync(system, { recursive: true, force: true });
              fs.mkdirSync(system); fs.writeFileSync(path.join(system, 'x'), 'geheim', { mode: 0o600 });
              fs.rmSync(c.dir, { recursive: true, force: true }); fs.mkdirSync(c.dir); fs.chownSync(c.dir, c.owner.uid, c.owner.gid); fs.chmodSync(c.dir, 0o777);
              put(c);
              const was = see();
              const had = rootBin().length;
              log.length = 0;
              const s = await a.accounts.get({ ...c.owner, groups: [c.owner.gid], home: Buffer.from(world.home(c.owner.name)) });
              let n = 0;
              const undo = [a.sftp, s].map((x) => { const { _ask } = x; x._ask = (...y) => { n++; if (n === k) { fs.renameSync(c.dir, c.dir + '-e'); fs.symlinkSync(system, c.dir); } if (back && n === k + back && fs.existsSync(c.dir + '-e')) { fs.unlinkSync(c.dir); fs.renameSync(c.dir + '-e', c.dir); } return _ask.apply(x, y); }; return () => { x._ask = _ask; }; });
              const code = await codeOf(op());
              undo.forEach((u) => u());
              if (fs.existsSync(c.dir + '-e')) { fs.unlinkSync(c.dir); fs.renameSync(c.dir + '-e', c.dir); }
              const said = `${what}, request ${k}, back ${back}: ${code} ${JSON.stringify(log)}`;
              assert.equal(see(), was, said);
              // shown a file of root at the name for a moment, root replaces it, with its own care and its own bin (docs, exceptions)
              if (log.every(([x, d]) => d.by || x === 'open')) assert.equal(rootBin().length, had, said); else assert.ok(back && what !== 'new', said);
              for (const f of fs.readdirSync(c.dir)) assert.ok(!fs.readFileSync(path.join(c.dir, f), 'utf8').includes('geheim'), said);
              if (n < k) { assert.equal(code, 'ok', said); break; }
            }
            assert.ok(k > 10 && k < 400, `${what} ${k}`);
          }
        }
        fs.rmSync(path.join(world.home('gcwkim'), '.local'), { recursive: true, force: true });
      });

      it('the channel ends at any request of a replacing: the old file is there, or said where it is, and the next administrator brings it back; root does nothing', async () => {
        const c = list.find((x) => x.name === '6 everybody may write as well');
        for (let k = 1; k < 200; k += 3) {
          for (const f of fs.readdirSync(c.dir)) fs.rmSync(path.join(c.dir, f), { recursive: true, force: true });
          put(c, 'x', 'alt');
          log.length = 0;
          const s = await a.accounts.get({ ...c.owner, groups: [c.owner.gid], home: Buffer.from(world.home(c.owner.name)) });
          const h = await s.openFile('/proc/self/status', 'read');
          const pid = Number(/^Pid:\t(\d+)/m.exec((await s.read(h, 0, 8192)).toString())[1]);
          await s.closeHandle(h);
          const { _ask } = s;
          let n = 0;
          s._ask = (...y) => { if (++n === k) process.kill(pid, 'SIGKILL'); return _ask.apply(s, y); };
          const had = rootBin().length;
          const code = await codeOf(upload(c, 'x', { taken: 'replace' }));
          s._ask = _ask; // the channel lives on when k was never reached
          if (n < k) { assert.equal(code, 'ok'); break; }
          const f = path.join(c.dir, 'x');
          const now = () => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null);
          const said = `request ${k}: ${code} ${now()} ${JSON.stringify(log)}`;
          assert.ok(['account_lost', 'ok'].includes(code), said);
          assert.ok(['alt', 'NEU'].includes(now()) || log.some(([x, d]) => x === 'replace_broken' && d.by === 'gcwkim' && fs.readFileSync(d.in_bin, 'utf8') === 'alt'), said);
          assert.equal(rootBin().length, had, said);
          const missing = now() === null;
          if (way0.bin) await w.rootOn(PW); else { await end(); await area(); }
          a = way0.bin ? w.root : w;
          if (missing && way0.bin) assert.equal(now(), 'alt', `brought back, ${said}`);
        }
        // in the very moment the old one is in the bin and the new one not yet there
        for (const f of fs.readdirSync(c.dir)) fs.rmSync(path.join(c.dir, f), { recursive: true, force: true });
        const f = put(c, 'x', 'alt');
        const s = await a.accounts.get({ ...c.owner, groups: [c.owner.gid], home: Buffer.from(world.home(c.owner.name)) });
        const { rename } = s;
        s.rename = (from, to) => { if (String(to) !== f) return rename.call(s, from, to); s.close(); return Promise.reject(new SftpError('closed')); };
        log.length = 0;
        assert.equal(await codeOf(upload(c, 'x', { taken: 'replace' })), 'account_lost');
        assert.ok(!fs.existsSync(f), fs.existsSync(f) && fs.readFileSync(f, 'utf8') + JSON.stringify(log));
        const line = log.find(([x]) => x === 'replace_broken');
        assert.ok(line && line[1].by === 'gcwkim' && fs.readFileSync(line[1].in_bin, 'utf8') === 'alt', JSON.stringify(log));
        if (way0.bin) { await w.rootOn(PW); a = w.root; assert.equal(at(c, 'x')[3], 'alt', 'the next administrator brings it back, over a new channel of the account'); assert.ok(log.some(([x, d]) => x === 'restore' && d.by === 'gcwkim'), JSON.stringify(log)); } else { await end(); await area(); }
      });

      const paste = async (from, n, to, o = {}) => {
        const { job } = await a.paste(id(from), [].concat(n).map(id), id(to), o);
        for (;;) { const r = await a.pasteGo(job); if (r.state === 'done') return r; assert.notEqual(r.state, 'ask', `${n}: ${JSON.stringify(r)} ${fs.readdirSync(to)}`); }
      };
      const own = (f) => { const q = fs.lstatSync(f); return [q.uid, q.gid, (q.mode & 0o7777).toString(8)]; };
      const scene = (n) => list.find((x) => x.name === n);

      it('copied and moved, from every kind of folder to every other: over which channel, whose it is, and into whose bin the original goes', async () => {
        const kim6 = scene('6 the home');
        const tom6 = scene('6 in a closed home');
        const closed = p('nurroot');
        fs.mkdirSync(closed, { mode: 0o755 });
        const inner = path.join(kim6.dir, 'ziel');
        fs.mkdirSync(inner); fs.chownSync(inner, kim6.owner.uid, kim6.owner.gid);
        const kim = [kim6.owner.uid, kim6.owner.gid];
        const tom = [tom6.owner.uid, tom6.owner.gid];
        // from, whose the file is, to, whose the copy is, by which channel, is that said
        const cases = [
          [kim6.dir, kim, inner, kim, 'gcwkim', 0], [kim6.dir, kim, tom6.dir, tom, 'gcwtom', 1], [closed, [0, 0], inner, kim, 'gcwkim', 1],
          [kim6.dir, kim, closed, kim, undefined, 0], [closed, kim, inner, kim, 'gcwkim', 0],
          // of somebody else in the folder of an account: it could have put it there, every owner stays
          [kim6.dir, [0, 0], inner, [0, 0], undefined, 0], [kim6.dir, [0, 0], tom6.dir, [0, 0], undefined, 0], [kim6.dir, tom, inner, tom, undefined, 0],
        ];
        for (const [from, whose, to, will, by, given] of cases) {
          for (const move of [false, true]) {
            for (const dir of [false, true]) {
              const said = `${from} ${whose} → ${to} move ${move} dir ${dir}`;
              const f = path.join(from, 'd');
              const all = dir ? [f, path.join(f, 'x'), path.join(f, 'u'), path.join(f, 'u', 'y')] : [f];
              if (dir) { fs.mkdirSync(f); fs.writeFileSync(all[1], 'x'); fs.mkdirSync(all[2]); fs.writeFileSync(all[3], 'y'); } else fs.writeFileSync(f, 'inhalt');
              for (const q of all) { fs.chownSync(q, ...whose); fs.chmodSync(q, fs.statSync(q).isDirectory() ? 0o755 : 0o640); }
              log.length = 0;
              const r = await paste(from, 'd', to, { move });
              assert.deepEqual([r.error, r.failed, r.done.length], [undefined, [], 1], `${said} ${JSON.stringify(r)}`);
              const t = path.join(to, 'd');
              for (const q of all) assert.deepEqual(own(path.join(t, path.relative(f, q))).slice(0, 2), will, said);
              if (!dir) assert.equal(fs.readFileSync(t, 'utf8'), 'inhalt');
              assert.equal(fs.existsSync(f), !move || !!r.kept.length, said);
              const line = log.find(([x]) => x === (move ? 'move' : 'copy'));
              // moving within the folders of one account is a rename of it, whosever the file is
              const within = move && !dir && from === kim6.dir && to === inner;
              assert.equal(line && line[1].by, within ? 'gcwkim' : by, `${said} ${JSON.stringify(log)}`);
              if (!within && !(dir && move)) assert.equal(!!r.given, !!given, said);
              for (const q of [f, t]) fs.rmSync(q, { recursive: true, force: true });
              for (const q of [from, to]) assert.deepEqual(fs.readdirSync(q).filter((x) => x.startsWith('.gc-')), [], said);
            }
          }
        }
        fs.rmSync(inner, { recursive: true });
      });

      it('a secret of root is never readable in a copy for the account that could have slipped it in', async () => {
        const c = scene('6 everybody may write as well');
        const closed = p('nurroot');
        const kim = world.id.gcwkim;
        const t = path.join(world.home('gcwkim'), 'ziel');
        fs.mkdirSync(t); fs.chownSync(t, kim.uid, kim.gid);
        fs.writeFileSync(path.join(closed, 'geheim'), 'geheim', { mode: 0o600 });
        const reads = (f) => { const q = fs.lstatSync(f); return q.uid === kim.uid || !!(q.mode & 0o004) || (q.gid === kim.gid && !!(q.mode & 0o040)); };
        // a folder of the account is exchanged for a link to the closed one at any request, for good and for a moment
        for (const back of [0, 2]) {
          let k = 1;
          for (; k < 400; k++) {
            fs.rmSync(c.dir, { recursive: true, force: true }); fs.mkdirSync(c.dir); fs.chownSync(c.dir, kim.uid, kim.gid); fs.chmodSync(c.dir, 0o777);
            put(c, 'geheim', 'harmlos');
            fs.rmSync(path.join(t, 'geheim'), { force: true });
            const s = await a.accounts.get({ ...c.owner, groups: [c.owner.gid], home: Buffer.from(world.home(c.owner.name)) });
            let n = 0;
            const undo = [a.sftp, s].map((x) => { const { _ask } = x; x._ask = (...y) => { n++; if (n === k) { fs.renameSync(c.dir, c.dir + '-e'); fs.symlinkSync(closed, c.dir); } if (back && n === k + back && fs.existsSync(c.dir + '-e')) { fs.unlinkSync(c.dir); fs.renameSync(c.dir + '-e', c.dir); } return _ask.apply(x, y); }; return () => { x._ask = _ask; }; });
            const code = await codeOf(ok(paste(c.dir, 'geheim', t)));
            undo.forEach((u) => u());
            if (fs.existsSync(c.dir + '-e')) { fs.unlinkSync(c.dir); fs.renameSync(c.dir + '-e', c.dir); }
            const f = path.join(t, 'geheim');
            if (fs.existsSync(f) && fs.readFileSync(f, 'utf8') === 'geheim') assert.ok(!reads(f), `request ${k}, back ${back}: ${code} ${own(f)}`);
            assert.equal(fs.readFileSync(path.join(closed, 'geheim'), 'utf8'), 'geheim');
            if (n < k) { assert.equal(code, 'ok'); break; }
          }
          assert.ok(k > 10 && k < 400, String(k));
        }
        fs.rmSync(t, { recursive: true });
      });

      it('others may write in the folder it comes from: what one of them moved in there is not readable in a copy that account gets', async () => {
        const c = scene('6 everybody may write as well');
        const o = scene('6 in a closed home');
        const { gcwtom: tom, gcwkim: kim, gcwadm: adm } = world.id;
        const as = (cmd) => spawnSync('setpriv', [`--reuid=${tom.uid}`, `--regid=${tom.gid}`, '--clear-groups', '/bin/sh', '-c', cmd], { encoding: 'utf8' });
        const empty = () => { for (const f of fs.readdirSync(c.dir)) fs.rmSync(path.join(c.dir, f), { recursive: true, force: true }); };
        const d = path.join(c.dir, 'bilder');
        const t = path.join(o.dir, 'bilder');
        for (const [whose, mode] of [[kim, 0o777], [adm, 0o777], [kim, 0o1777], [kim, 0o755]]) {
          for (const move of [false, true]) {
            empty(); fs.rmSync(t, { recursive: true, force: true });
            fs.writeFileSync(path.join(c.dir, 'privat'), 'GEHEIM', { mode: 0o600 }); fs.chownSync(path.join(c.dir, 'privat'), whose.uid, whose.gid);
            fs.mkdirSync(d); fs.chownSync(d, kim.uid, kim.gid); fs.chmodSync(d, mode);
            const said = `${whose.name} ${mode.toString(8)} move ${move}`;
            assert.notEqual(as(`cat "${c.dir}/privat"`).status, 0, said);
            assert.equal(as(`mv "${c.dir}/privat" "${d}/bild.jpg"`).status === 0, mode !== 0o755, said);
            if (mode === 0o755) fs.renameSync(path.join(c.dir, 'privat'), path.join(d, 'bild.jpg'));
            const r = await ok(paste(c.dir, 'bilder', o.dir, { move }));
            assert.deepEqual([own(path.join(t, 'bild.jpg')), r.given], [[whose.uid, whose.gid, '600'], undefined], said);
            assert.notEqual(as(`cat "${t}/bild.jpg"`).status, 0, said);
          }
        }
        // the folder inside is exchanged for a link to a closed one at any request, for good and for a moment
        const z = path.join(world.home('gcwkim'), 'zu');
        fs.mkdirSync(z); fs.writeFileSync(path.join(z, 'g'), 'GEHEIM', { mode: 0o600 });
        for (const q of [z, path.join(z, 'g')]) fs.chownSync(q, kim.uid, kim.gid);
        fs.chmodSync(z, 0o700);
        for (const back of [0, 1, 2]) {
          let k = 1;
          for (; k < 400; k++) {
            empty(); fs.rmSync(t, { recursive: true, force: true });
            fs.mkdirSync(d); fs.chownSync(d, kim.uid, kim.gid); put({ ...c, dir: d }, 'g', 'harmlos');
            const line = [a.sftp, ...await Promise.all([kim, tom].map((q) => a.accounts.get({ ...q, groups: [q.gid], home: Buffer.from(world.home(q.name)) })))];
            let n = 0;
            const undo = line.map((x) => { const { _ask } = x; x._ask = (...y) => { n++; if (n === k) { fs.renameSync(d, `${d}-e`); fs.symlinkSync(z, d); } if (back && n === k + back && fs.existsSync(`${d}-e`)) { fs.unlinkSync(d); fs.renameSync(`${d}-e`, d); } return _ask.apply(x, y); }; return () => { x._ask = _ask; }; });
            const code = await codeOf(ok(paste(c.dir, 'bilder', o.dir)));
            undo.forEach((u) => u());
            const g = path.join(t, 'g');
            if (fs.existsSync(g) && fs.readFileSync(g, 'utf8') === 'GEHEIM') assert.notEqual(as(`cat "${g}"`).status, 0, `request ${k}, back ${back}: ${code} ${own(g)}`);
            if (n < k) { assert.equal(code, 'ok'); break; }
          }
          assert.ok(k > 10 && k < 400, String(k));
        }
        empty();
        for (const q of [t, z]) fs.rmSync(q, { recursive: true, force: true });
      });

      it('additional rights (ACL) nobody sees over SFTP: who may write only by them gets no copy either of what he moved in there', async () => {
        const c = scene('6 the home');
        const o = scene('6 in a closed home');
        const { gcwtom: tom } = world.id;
        const as = (cmd) => spawnSync('setpriv', [`--reuid=${tom.uid}`, `--regid=${tom.gid}`, '--clear-groups', '/bin/sh', '-c', cmd], { encoding: 'utf8' });
        // system.posix_acl_access: version 2, then [tag, rights, id]: owner rwx, tom rwx, group r-x, mask rwx, others r-x
        const NONE = 0xffffffff;
        const acl = Buffer.concat([Buffer.from([2, 0, 0, 0]), ...[[1, 7, NONE], [2, 7, tom.uid], [4, 5, NONE], [16, 7, NONE], [32, 5, NONE]].map(([t, r, q]) => { const b = Buffer.alloc(8); b.writeUInt16LE(t, 0); b.writeUInt16LE(r, 2); b.writeUInt32LE(q, 4); return b; })]).toString('hex');
        const d = path.join(c.dir, 'gemeinsam');
        const g = path.join(d, 'bilder');
        for (const move of [false, true]) {
          for (const q of [d, g]) { fs.mkdirSync(q); fs.chownSync(q, c.owner.uid, c.owner.gid); fs.chmodSync(q, 0o755); }
          fs.writeFileSync(path.join(d, 'privat'), 'GEHEIM', { mode: 0o600 }); fs.chownSync(path.join(d, 'privat'), c.owner.uid, c.owner.gid);
          for (const q of [d, g]) { const r = spawnSync('python3', ['-c', "import os,sys;os.setxattr(sys.argv[1],'system.posix_acl_access',bytes.fromhex(sys.argv[2]))", q, acl], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); }
          assert.notEqual(as(`cat "${d}/privat"`).status, 0);
          assert.equal(as(`mv "${d}/privat" "${g}/bild.jpg"`).status, 0, 'the additional rights work');
          assert.deepEqual(own(g), [c.owner.uid, c.owner.gid, '775'], 'and look like those of its own group');
          await ok(paste(d, 'bilder', o.dir, { move }));
          const f = path.join(o.dir, 'bilder', 'bild.jpg');
          assert.deepEqual(own(f), [c.owner.uid, c.owner.gid, '600']);
          assert.notEqual(as(`cat "${f}"`).status, 0);
          for (const q of [d, path.join(o.dir, 'bilder')]) fs.rmSync(q, { recursive: true, force: true });
        }
      });

      it('only the account and root can change the folders it comes from: then the copy belongs to the one it goes to', async () => {
        const c = scene('6 the home');
        const o = scene('6 in a closed home');
        const d = path.join(c.dir, 'mappe');
        for (const [mode, gid, will] of [[0o755, c.owner.gid, o.owner.uid], [0o775, c.owner.gid, c.owner.uid], [0o775, world.id.gcwtom.gid, c.owner.uid], [0o757, c.owner.gid, c.owner.uid]]) {
          fs.mkdirSync(d); put({ ...c, dir: d }, 'f'); fs.chownSync(d, c.owner.uid, gid); fs.chmodSync(d, mode);
          await ok(paste(c.dir, 'mappe', o.dir));
          assert.equal(own(path.join(o.dir, 'mappe', 'f'))[0], will, `${mode.toString(8)} ${gid}`);
          for (const q of [d, path.join(o.dir, 'mappe')]) fs.rmSync(q, { recursive: true });
        }
      });

      it('the channel of the account it goes to ends while something is replaced: the old file comes back with the next administrator', async () => {
        const c = scene('6 everybody may write as well');
        const o = scene('6 in a closed home');
        const f = path.join(c.dir, 'x');
        for (const move of [false, true]) {
          for (const q of fs.readdirSync(c.dir)) fs.rmSync(path.join(c.dir, q), { recursive: true, force: true });
          put(c, 'x', 'alt'); put(o, 'x', 'neu');
          const s = await a.accounts.get({ ...c.owner, groups: [c.owner.gid], home: Buffer.from(world.home(c.owner.name)) });
          const { rename } = s;
          s.rename = (from, to) => { if (String(to) !== f) return rename.call(s, from, to); s.close(); return Promise.reject(new SftpError('closed')); };
          log.length = 0;
          const r = await paste(o.dir, 'x', c.dir, { move, taken: 'replace' });
          assert.deepEqual([r.error, r.failed.map((x) => x.code), fs.existsSync(f), fs.readFileSync(path.join(o.dir, 'x'), 'utf8')], [undefined, ['account_lost'], false, 'neu']);
          const line = log.filter(([x]) => x === 'replace_broken');
          assert.ok(line.length === 1 && line[0][1].by === c.owner.name && fs.readFileSync(line[0][1].in_bin, 'utf8') === 'alt', JSON.stringify(log));
          if (way0.bin) {
            await w.rootOn(PW); a = w.root;
            const restored = () => log.some(([x, d]) => x === 'restore' && d.by === c.owner.name);
            await until(() => fs.existsSync(f) && restored());
            assert.deepEqual([at(c, 'x')[3], restored()], ['alt', true], JSON.stringify(log));
          } else { await end(); await area(); }
        }
      });

      it('moved to another account, and the channel it comes from ends while the original is put away: what is true is said', async () => {
        const c = scene('6 the home');
        const o = scene('6 in a closed home');
        for (const late of [false, true]) {
          fs.rmSync(path.join(o.dir, 'weg'), { force: true });
          const f = put(c, 'weg');
          const s = await a.accounts.get({ ...c.owner, groups: [c.owner.gid], home: Buffer.from(c.dir) });
          const { rename } = s;
          s.rename = async (from, to) => { if (String(from) !== f) return rename.call(s, from, to); if (late) await rename.call(s, from, to); s.close(); throw new SftpError('closed'); };
          const r = await paste(c.dir, 'weg', o.dir, { move: true });
          assert.deepEqual([r.error, r.failed, r.done.length, r.kept.length, fs.existsSync(f)], [undefined, [], 1, late ? 0 : 1, !late], JSON.stringify(r));
          fs.rmSync(f, { force: true }); fs.rmSync(path.join(o.dir, 'weg'), { force: true });
          await end(); await area();
        }
      });

      it('a group the account may not set: the copy says it, and its own group may do no more than everybody', async () => {
        const c = scene('6 the home');
        const t = path.join(c.dir, 'ziel');
        fs.mkdirSync(t); fs.chownSync(t, c.owner.uid, c.owner.gid);
        const f = put(c, 'g'); fs.chownSync(f, c.owner.uid, world.id.gcwtom.gid); fs.chmodSync(f, 0o664);
        const r = await ok(paste(c.dir, 'g', t));
        assert.deepEqual([r.group, own(path.join(t, 'g'))], [1, [c.owner.uid, c.owner.gid, '644']]);
        fs.rmSync(t, { recursive: true }); fs.rmSync(f);
        if (!way0.bin) return;
        // the same for an account in its own folders, copied and moved to another file system, a file and a folder with one in it
        const home = world.home('gcwadm');
        const me = world.id.gcwadm;
        const s = await w._sftp();
        const { space } = s;
        s.space = async (q) => { const v = await space.call(s, q); return { ...v, id: String(q).startsWith(path.join(home, 'fern')) ? 'fern' : v.id }; };
        const plainly = async (n, move) => {
          const { job } = await w.paste(id(path.join(home, 'hier')), [id(n)], id(path.join(home, 'fern')), { move });
          for (;;) { const x = await w.pasteGo(job); assert.notEqual(x.state, 'ask'); if (x.state === 'done') { assert.deepEqual([x.error, x.failed], [undefined, []]); return x; } }
        };
        try {
          for (const move of [false, true]) {
            for (const [mode, want] of [[0o664, '644'], [0o640, '600'], [0o604, '600']]) {
              for (const d of ['hier', 'fern', 'hier/d']) { fs.mkdirSync(path.join(home, d)); fs.chownSync(path.join(home, d), me.uid, d === 'hier/d' ? world.id.gcwkim.gid : me.gid); }
              fs.chmodSync(path.join(home, 'hier/d'), 0o775);
              for (const n of ['hier/f', 'hier/d/f', 'hier/meins']) { fs.writeFileSync(path.join(home, n), 'x'); fs.chownSync(path.join(home, n), me.uid, n === 'hier/meins' ? me.gid : world.id.gcwkim.gid); fs.chmodSync(path.join(home, n), mode); }
              const said = `move ${move} ${mode.toString(8)}`;
              assert.deepEqual([(await plainly('f', move)).group, (await plainly('d', move)).group, (await plainly('meins', move)).group], [1, 2, undefined], said);
              assert.deepEqual(['f', 'd', 'd/f', 'meins'].map((n) => own(path.join(home, 'fern', n))), [[me.uid, me.gid, want], [me.uid, me.gid, '755'], [me.uid, me.gid, want], [me.uid, me.gid, mode.toString(8)]], said);
              for (const d of ['hier', 'fern']) fs.rmSync(path.join(home, d), { recursive: true });
            }
          }
        } finally { s.space = space; }
      });

      it('downloaded and packed: what is the account’s comes over its channel; a file that hangs costs only that one', async () => {
        const c = scene('6 the home');
        const read = async (key) => { const d = await a.downloadTake(key); const b = []; for await (const x of d.body) b.push(x); return Buffer.concat(b); };
        put(c, 'mein', 'inhalt');
        fs.writeFileSync(path.join(c.dir, 'fremd'), 'root');
        log.length = 0;
        assert.equal((await read((await a.downloadAsk(id(c.dir), id('mein'))).download)).toString(), 'inhalt');
        assert.equal((await read((await a.downloadAsk(id(c.dir), id('fremd'))).download)).toString(), 'root');
        assert.deepEqual(log.filter(([x]) => x === 'download').map(([, d]) => d.by), ['gcwkim', undefined]);
        const zip = async () => read((await a.zipAsk(id(c.dir), [id('mein'), id('fremd')], { seen: ['file', 'file'] })).download);
        assert.ok((await zip()).includes(Buffer.from('fremd')));
        // exchanged for a pipe between the look and the opening: its own channel waits for nobody, and is closed
        const s = await a.accounts.get({ ...c.owner, groups: [c.owner.gid], home: Buffer.from(c.dir) });
        const { openFile } = s;
        s.timeoutMs = 300;
        s.openFile = (...x) => { const f = path.join(c.dir, 'mein'); fs.rmSync(f, { force: true }); spawnSync('mkfifo', [f]); fs.chownSync(f, c.owner.uid, c.owner.gid); return openFile.apply(s, x); };
        assert.equal(await codeOf(a.downloadAsk(id(c.dir), id('mein')).then((x) => read(x.download))), 'account_lost');
        assert.ok(!a.sftp.closed && s.closed);
        assert.equal((await read((await a.downloadAsk(id(c.dir), id('fremd'))).download)).toString(), 'root');
        spawnSync('/bin/sh', ['-c', `: > "${path.join(c.dir, 'mein')}"`], { timeout: 5000 }); // who waits at the pipe on the device goes
        for (const n of ['mein', 'fremd']) fs.rmSync(path.join(c.dir, n));
        await end(); await area();
      });

      it('the channel ends in the middle of copying and moving: said for that entry, others go on, the original is there', async () => {
        const c = scene('6 the home');
        const o = scene('6 in a closed home');
        const closed = p('nurroot');
        for (const move of [false, true]) {
          for (const k of [1, 4, 9, 15, 22, 30]) {
            for (const f of [path.join(o.dir, 'x'), path.join(c.dir, 'r')]) fs.rmSync(f, { force: true });
            put(c, 'x', 'alt'); fs.writeFileSync(path.join(closed, 'r'), 'root');
            const s = await a.accounts.get({ ...o.owner, groups: [o.owner.gid], home: Buffer.from(world.home(o.owner.name)) });
            const { _ask } = s;
            let n = 0;
            s._ask = (...y) => { if (++n === k) s.close(); return _ask.apply(s, y); };
            const r = await paste(c.dir, 'x', o.dir, { move });
            s._ask = _ask;
            const t = path.join(o.dir, 'x');
            const said = `move ${move} request ${k}: ${JSON.stringify(r)}`;
            if (n >= k) assert.ok(!r.error && r.failed.every((f) => f.code === 'account_lost') && (r.failed.length === 1 || r.done.length === 1), said);
            assert.ok(fs.existsSync(path.join(c.dir, 'x')) || fs.readFileSync(t, 'utf8') === 'alt', said);
            if (fs.existsSync(t)) assert.equal(fs.readFileSync(t, 'utf8'), 'alt', said);
            assert.ok(!a.sftp.closed, said);
            await ok(paste(closed, 'r', c.dir));
            for (const f of [path.join(c.dir, 'x'), path.join(c.dir, 'r'), t]) fs.rmSync(f, { force: true });
            await end(); await area();
          }
        }
      });

      it('its home open to others: no bin of its own, the page may ask, and never the one of root', async () => {
        const c = list.find((x) => x.name === '6 everybody may write as well');
        const home = world.home('gcwkim');
        put(c);
        fs.chmodSync(home, 0o777);
        try {
          assert.deepEqual(await a.hasBin(id(c.dir)), { bin: false, forever: true, whose: 'gcwkim' });
          const was = rootBin().length;
          assert.equal(await codeOf(ok(a.remove(id(c.dir), [id('x')]))), 'no_trash');
          assert.ok(fs.existsSync(path.join(c.dir, 'x')));
          await ok(a.remove(id(c.dir), [id('x')], { forever: true }));
          assert.deepEqual([fs.existsSync(path.join(c.dir, 'x')), rootBin().length], [false, was]);
        } finally { fs.chmodSync(home, 0o755); }
      });

      it('the account puts a drive of its own over its home (FUSE) that root may not look at: refused, and root does not do it', { skip: fs.existsSync('/dev/fuse') ? false : 'no FUSE in this kernel' }, async () => {
        const c = list.find((x) => x.name === '6 below a folder of a third account');
        put(c, 'f');
        const home = world.home('gcwkim');
        const o = c.owner;
        const holds = spawn('python3', ['-I', '-c', `import ctypes,os,sys,time
l=ctypes.CDLL(None,use_errno=True);f=os.open("/dev/fuse",os.O_RDWR)
r=l.mount(b"gc",sys.argv[1].encode(),b"fuse",6,("fd=%d,rootmode=40000,user_id=%s,group_id=%s"%(f,sys.argv[2],sys.argv[3])).encode())
print("ok" if r==0 else "errno %d"%ctypes.get_errno(),flush=True);time.sleep(60)`, home, String(o.uid), String(o.gid)], { stdio: ['ignore', 'pipe', 'inherit'] });
        try {
          assert.equal(String(await new Promise((r) => { holds.stdout.once('data', r); })).trim(), 'ok');
          const had = rootBin().length;
          log.length = 0;
          for (const [what, q] of Object.entries({ remove: () => ok(a.remove(id(c.dir), [id('f')])), forever: () => ok(a.remove(id(c.dir), [id('f')], { forever: true })), rename: () => a.rename(id(c.dir), id('f'), 'g'), mkdir: () => a.mkdir(id(c.dir), 'n'), chmod: () => a.chmod(id(c.dir), id('f'), 0o600, 0o644) })) assert.equal(await codeOf(q()), 'account_unclear', what);
          assert.deepEqual([fs.readdirSync(c.dir).sort().includes('f'), rootBin().length - had, log], [true, 0, []]);
          assert.equal((await a.list(id(c.dir))).entries.length > 0, true, 'looking goes on');
        } finally { spawnSync('umount', ['-l', home]); holds.kill('SIGKILL'); }
        await ok(a.remove(id(c.dir), [id('f')]));
      });

      it('its bin is not in order: the one of root is shown and the rest said, nothing is emptied, entries of root can go one by one', async () => {
        const c = list.find((x) => x.name === '6 the home');
        const r = list.find((x) => x.name === '1 only root');
        const home = world.home('gcwkim');
        const T = path.join(home, '.local/share/Trash');
        put(c, 'i'); await ok(a.remove(id(c.dir), [id('i')]));
        const known = (await a.bin(id(c.dir))).items.find((i) => i.name === 'i').id;
        const cases = {
          'others may look into it': [() => fs.chmodSync(T, 0o755), () => fs.chmodSync(T, 0o700)],
          'an open home': [() => fs.chmodSync(home, 0o777), () => fs.chmodSync(home, 0o755)],
          'a file in its place': [() => { fs.renameSync(T, `${T}x`); fs.writeFileSync(T, ''); }, () => { fs.rmSync(T); fs.renameSync(`${T}x`, T); }],
          'nothing allowed to itself': [() => fs.chmodSync(T, 0), () => fs.chmodSync(T, 0o700)],
        };
        for (const [what, [spoil, back]] of Object.entries(cases)) {
          for (const n of ['r1', 'r2']) { put(r, n); await ok(a.remove(id(r.dir), [id(n)])); }
          const mine = () => rootBin().filter((x) => ['r1', 'r2'].includes(x)).sort();
          spoil();
          try {
            const b = await a.bin(id(c.dir));
            assert.deepEqual([b.unread, b.items.every((i) => i.whose === 'root'), b.items.filter((i) => ['r1', 'r2'].includes(i.name)).length], ['account_trash', true, 2], what);
            assert.equal(await codeOf(a.binDo(id(c.dir), 'empty')), 'account_trash', what);
            assert.deepEqual(mine(), ['r1', 'r2'], what);
            await ok(a.binDo(id(c.dir), 'remove', [b.items.find((i) => i.name === 'r1').id]));
            await ok(a.binDo(id(c.dir), 'remove', [b.items.find((i) => i.name === 'r2').id]));
            assert.deepEqual(mine(), [], what);
            assert.notEqual(await codeOf(ok(a.binDo(id(c.dir), 'restore', [known]))), 'ok', what);
          } finally { back(); }
          assert.ok((await a.bin(id(c.dir))).items.some((i) => i.id === known), what);
        }
        await ok(a.binDo(id(c.dir), 'remove', [known]));
      });

      it('its channel is ended by the account: refused until administrator ends, looking goes on, others go on; then it works again', async () => {
        const c = list.find((x) => x.name === '6 the home');
        const t = list.find((x) => x.name === '6 in a closed home');
        put(c, 'z'); put(t, 'z'); put(c, 'davor');
        await ok(a.remove(id(c.dir), [id('davor')]));
        const known = (await a.bin(id(c.dir))).items.find((i) => i.name === 'davor').id;
        const s = await a.accounts.get({ ...c.owner, groups: [c.owner.gid], home: Buffer.from(c.dir) });
        const h = await s.openFile('/proc/self/status', 'read');
        const pid = Number(/^Pid:\t(\d+)/m.exec((await s.read(h, 0, 8192)).toString())[1]);
        // in the middle of a change
        const { rename } = s;
        s.rename = () => { process.kill(pid, 'SIGKILL'); return new Promise((_, no) => { s.onClosed(no); }); };
        log.length = 0;
        const code = await codeOf(ok(a.remove(id(c.dir), [id('z')])));
        s.rename = rename;
        assert.equal(code, 'account_lost');
        assert.ok(log.some(([x, d]) => x === 'trash' && d.unclear && d.by === 'gcwkim'), JSON.stringify(log));
        for (const q of [() => a.mkdir(id(c.dir), 'n'), () => a.rename(id(c.dir), id('z'), 'z2'), () => a.chmod(id(c.dir), id('z'), 0o600, 0o644), () => ok(a.remove(id(c.dir), [id('z')], { forever: true })), () => a.hasBin(id(c.dir))]) assert.equal(await codeOf(q()), 'account_lost');
        assert.ok(fs.existsSync(path.join(c.dir, 'z')));
        assert.deepEqual([(await a.list(id(c.dir))).way, (await a.list(id(c.dir))).as], ['lost', 'gcwkim']);
        // its bin cannot be looked at now, and that is said, for every way to ask
        const b = await a.bin(id(c.dir));
        assert.deepEqual([b.unread, b.items.every((i) => i.whose === 'root')], ['account_lost', true]);
        for (const q of [() => a.binDo(id(c.dir), 'empty'), () => ok(a.binDo(id(c.dir), 'restore', [known])), () => ok(a.binDo(id(c.dir), 'remove', [known]))]) assert.equal(await codeOf(q()), 'account_lost');
        await ok(a.remove(id(t.dir), [id('z')]));
        const said = () => log.filter(([x, d]) => x === 'account_lost' && d.by === 'gcwkim').length;
        await until(said);
        await new Promise((r) => { setTimeout(r, 200); });
        assert.equal(said(), 1, 'said, and once');
        await end();
        await area();
        await ok(a.remove(id(c.dir), [id('z')]));
        assert.ok(!fs.existsSync(path.join(c.dir, 'z')));
      });
    });

    it('a device that only takes too long is not one that cannot: nobody does it instead; one that refuses is', async () => {
      const { exec } = client;
      const pw = () => (way0.bin ? Buffer.from(PW) : null);
      const go = async (fake) => {
        const a = new Accounts(client, root, { direct: !way0.bin, spareMs: 300 });
        a.able(true);
        client.exec = fake;
        try { await a.spare(pw()); const code = way0.bin ? null : await codeOf(a.get(kim())); return [code, a.lost(kim().uid), a.can(kim().uid)]; } finally { client.exec = exec; a.end(); }
      };
      // no answer at all; on a connection of root's own it may work the next time, with a password it is over until administrator ends
      assert.deepEqual(await go(() => {}), way0.bin ? [null, true, false] : ['account_unclear', false, true]);
      // ssh2: the device says why it opens no channel (MaxSessions), or there is one and nothing starts in it (no room for a process)
      assert.deepEqual(await go((cmd, cb) => setImmediate(cb, Object.assign(new Error('(SSH) Channel open failure: open failed'), { reason: 2 }))), way0.bin ? [null, false, false] : ['account_none', false, false]);
      for (const e of [new Error('Unable to exec'), Object.assign(new Error('(SSH) Channel open failure: server closed channel unexpectedly'), { reason: '' })]) assert.deepEqual(await go((cmd, cb) => setImmediate(cb, e)), way0.bin ? [null, true, false] : ['account_unclear', false, true], e.message);
      // an end without a mark, whatever it printed: no word that it cannot; our own mark is one
      const cmd = (text) => (c, cb) => exec.call(client, `/bin/sh -c '${text}'`, cb);
      const mark = (c) => /GC-NONE-[0-9a-f]+/.exec(c)[0];
      const unclear = way0.bin ? [null, true, false] : ['account_unclear', false, true];
      const none = way0.bin ? [null, false, false] : ['account_none', false, false];
      for (const text of ['echo "sh: 1: Cannot fork" >&2; exit 2', 'exit 1', 'exit 127', 'echo "sudo: unable to fork" >&2; exit 1', 'kill -9 $$']) assert.deepEqual(await go(cmd(text)), unclear, text);
      assert.deepEqual(await go((c, cb) => cmd(`echo ${mark(c)}`)(c, cb)), none);
      if (way0.bin) assert.deepEqual(await go(cmd('echo "gcwadm is not in the sudoers file." >&2; exit 1')), none);
      // one that waited and ended by itself
      if (!way0.bin) return;
      const a = new Accounts(client, root);
      a.able(true);
      assert.equal(await a.spare(pw()), 2);
      for (const r of a.spares.slice()) r.ch.close();
      await until(() => !a.spares.length);
      assert.deepEqual([a.can(kim().uid), a.lost(kim().uid)], [false, true]);
      a.end();
      const b = new Accounts(client, root, { reserveMs: 50 });
      b.able(true);
      await b.spare(pw());
      await until(() => !b.can(kim().uid));
      assert.deepEqual([b.can(kim().uid), b.lost(kim().uid)], [false, false], 'after its time nobody needed it: that is no loss');
      b.end();
    });

    it('a root that may not change who it is, or give up rights (some containers), says that it cannot; not readable is no word', () => {
      const text = script('START', 'NONE');
      const go = (args, t = text) => spawnSync('setpriv', [...args, '/bin/sh', '-c', t], { encoding: 'utf8', input: '' }).stdout.split('\n')[0];
      assert.equal(go([]), 'START');
      for (const cap of ['setpcap', 'setuid', 'setgid']) assert.equal(go([`--bounding-set=-${cap}`]), 'NONE', cap);
      assert.equal(go(['--bounding-set=-sys_admin,-net_raw']), 'START', 'what Docker takes away as well is not needed');
      assert.ok(text.includes('/proc/self/status'));
      assert.equal(go(['--bounding-set=-setpcap'], text.replace('/proc/self/status', '/proc/self/gibtsnicht')), '', 'unclear');
      assert.equal(go([], text.replace('/proc/self/status', '/proc/self/gibtsnicht')), 'START');
    });

    it('a pipe holds up only the channel of the account; closed, nothing of it stays', async () => {
      const p = path.join(world.home('gcwkim'), 'rohr');
      assert.equal(spawnSync('mkfifo', [p]).status, 0);
      fs.chownSync(p, kim().uid, kim().gid);
      const r = await reserve();
      const s = await become(r, kim(), root);
      const waits = codeOf(s.openFile(p, 'read'));
      assert.equal((await root.lstat(p)).type === 'file', false);
      s.close();
      assert.equal(await waits, 'closed');
      await new Promise((q) => { setTimeout(q, 300); });
      assert.ok(alive(r.pid), 'it waits on the device until somebody opens the pipe, with no more rights than the account has');
      const w = spawn('/bin/sh', ['-c', `: > "${p}"`], { stdio: 'ignore' });
      assert.ok(await gone(r.pid));
      w.kill('SIGKILL');
      fs.rmSync(p);
    });
  });
}
