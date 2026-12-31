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
      const pw = way0.bin ? Buffer.from(PW) : null;
      assert.equal(await a.spare(pw), way0.bin ? 2 : 0);
      if (pw) assert.equal(pw.toString(), PW, 'the bytes belong to the caller');
      const tom = { ...world.id.gcwtom, groups: [world.id.gcwtom.gid] };
      const dienst = { ...world.id.gcwdienst, groups: [world.id.gcwdienst.gid] };
      const [s1, s2] = await Promise.all([a.get(kim()), a.get(kim())]);
      assert.equal(s1, s2);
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
      await a.spare(way0.bin ? Buffer.from(PW) : null);
      assert.equal(await codeOf(a.get(kim())), 'account_lost');
      assert.ok(a.lost(kim().uid));
      a.end();
      if (!way0.bin) return;
      const b = new Accounts(client, root);
      const { exec } = client;
      let n = 0;
      client.exec = function (...x) { n++; return exec.apply(this, x); };
      try { assert.equal(await b.spare(Buffer.from('falsch')), 0); } finally { client.exec = exec; }
      assert.deepEqual([n, b.can(kim().uid), await b.spare(null, { able: false }), b.can(kim().uid)], [1, false, 0, false]);
      b.end();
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
