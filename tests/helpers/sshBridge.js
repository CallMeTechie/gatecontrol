'use strict';

// An ssh2 server on 127.0.0.1 that runs commands and the subsystem "sftp" on this computer — a device for the file
// area without sshd. Every login is accepted; nothing listens beyond the test.

const { spawn } = require('node:child_process');
const { Client, Server, utils } = require('ssh2');
const real = require('./sftpServer');
const { fingerprint } = require('../../src/services/remote/sshkeys');

/** About 1 of 200 keys ssh2 1.17.0 makes it cannot read itself ("Malformed OpenSSH private key"): take the next one. */
function hostKey() {
  for (;;) { const k = utils.generateKeyPairSync('ed25519').private; if (!(utils.parseKey(k) instanceof Error)) return k; }
}

/** opts.wrap(cmd) → [file, args] | default /bin/sh -c; opts.env; opts.subsystem: true | false | (channel) => void; opts.refuse: 'session' (none is opened) | 'exec' (nothing starts in it) */
async function start({ wrap = (cmd) => ['/bin/sh', ['-c', cmd]], env = process.env, cwd = '/', subsystem = true, refuse = null } = {}) {
  const log = { execs: [], children: new Set() };
  const run = (file, args, ch) => {
    const c = spawn(file, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    log.children.add(c);
    c.stdin.on('error', () => {});
    c.stdout.on('data', (d) => ch.write(d));
    c.stderr.on('data', (d) => ch.stderr.write(d));
    ch.on('data', (d) => c.stdin.write(d));
    ch.on('end', () => c.stdin.end());
    ch.on('close', () => { c.stdin.end(); c.kill(); });
    c.on('close', (code) => { log.children.delete(c); try { ch.exit(code == null ? 1 : code); ch.end(); } catch { /* closed */ } });
  };
  const key = hostKey();
  const srv = new Server({ hostKeys: [key] }, (c) => {
    c.on('error', () => {});
    c.setNoDelay(true); // like sshd: else small packets wait 40 ms for each other
    c.on('authentication', (x) => x.accept());
    c.on('session', (ok, never) => {
      if (refuse === 'session') { never(); return; }
      const s = ok();
      s.on('subsystem', (yes, no, info) => {
        if (info.name !== 'sftp' || !subsystem) { no(); return; }
        if (typeof subsystem === 'function') subsystem(yes()); else run(real.bin, [], yes());
      });
      s.on('exec', (yes, no, info) => { log.execs.push(info.command); if (refuse === 'exec') { no(); return; } run(...wrap(info.command), yes()); });
    });
  });
  await new Promise((r) => { srv.listen(0, '127.0.0.1', r); });
  const clients = [];
  return {
    log,
    port: srv.address().port,
    fingerprint: fingerprint(utils.parseKey(key).getPublicSSH()), // { alg, sha256 }
    async connect() {
      const c = new Client();
      clients.push(c);
      await new Promise((r, no) => { c.on('ready', r).on('error', no).connect({ host: '127.0.0.1', port: srv.address().port, username: 'x', password: 'x' }); });
      return c;
    },
    /** Nothing of the device runs any more: what it still had to do is done. Whoever does not end by itself is ended. */
    async idle(ms = 3000) {
      const over = Promise.all([...log.children].map((c) => new Promise((r) => { c.once('close', r); })));
      let timer;
      // what a killed shell had started may sleep on: that does nothing any more
      const late = new Promise((r) => { timer = setTimeout(() => { for (const c of log.children) c.kill('SIGKILL'); log.children.clear(); r(); }, ms); });
      await Promise.race([over, late]);
      clearTimeout(timer);
    },
    stop() { for (const c of clients) c.end(); srv.close(); for (const c of log.children) c.kill('SIGKILL'); },
  };
}

module.exports = { start, hostKey };
