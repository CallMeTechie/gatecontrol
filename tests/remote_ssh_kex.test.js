'use strict';

// How the core's SSH connections (term.js connectSsh: terminal, files, tmux, keys) agree on their keys: post-quantum
// where both sides can, the same classical methods as before where not, and new keys on an open connection.
// The devices are ssh2 servers on 127.0.0.1, for the offer a bare socket.

const { describe, it, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const net = require('node:net');
const { Server, utils } = require('ssh2');
const logger = require('../src/utils/logger');
const { connectSsh, execOnce } = require('../src/services/remote/term');
const { fingerprint } = require('../src/services/remote/sshkeys');
const { hostKey } = require('./helpers/sshBridge');

const PQ = 'mlkem768x25519-sha256';
const [major, minor] = process.versions.node.split('.').map(Number);
const PQ_NODE = major > 24 || (major === 24 && minor >= 7);
const ED = hostKey();
const KEYS = [utils.generateKeyPairSync('ecdsa', { bits: 256 }).private, utils.generateKeyPairSync('rsa', { bits: 2048 }).private, ED];
const ED_FP = fingerprint(utils.parseKey(ED).getPublicSSH());

const servers = [];
after(() => { for (const s of servers) s.close(); });
const listen = async (s) => { servers.push(s); await new Promise((r) => { s.listen(0, '127.0.0.1', r); }); return s.address().port; };

/** A device: `cat` sends back what it gets, `yes <n>` sends n bytes. → { port, conns } */
async function device(o = {}) {
  const conns = [];
  const port = await listen(new Server({ hostKeys: KEYS, ...o }, (c) => {
    conns.push(c);
    c.on('error', () => {});
    c.on('authentication', (x) => (x.method === 'password' && x.password === 'pw' ? x.accept() : x.reject(['password'])));
    c.on('session', (ok) => ok().on('exec', (yes, no, info) => {
      const ch = yes();
      const n = Number((/^yes (\d+)$/.exec(info.command) || [])[1] || 0);
      if (!n) { ch.on('data', (d) => ch.write(d)); ch.on('end', () => { ch.exit(0); ch.end(); }); return; }
      let left = n;
      const more = () => {
        while (left > 0) { const b = Buffer.alloc(Math.min(left, 32768), 0x79); left -= b.length; if (!ch.write(b)) { ch.once('drain', more); return; } }
        ch.exit(0); ch.end();
      };
      more();
    }));
  }));
  return { port, conns };
}

/** → { c, kex: [every exchange], asked: [every fingerprint verify() got] } */
async function connect(port, { verify = async () => true } = {}) {
  const kex = [];
  const asked = [];
  const c = await connectSsh({
    host: '127.0.0.1', port, secret: { username: 'kim', password: 'pw' },
    onClient: (x) => { x.on('handshake', (n) => kex.push(n.kex)); x.on('error', () => {}); },
    verify: (fp) => { asked.push(fp); return verify(fp); },
  });
  return { c, kex, asked };
}

/** What we offer: the name lists of our KEXINIT, read from the socket (RFC 4253 section 7.1). */
async function offer() {
  let got;
  const seen = new Promise((r) => { got = r; });
  const port = await listen(net.createServer((s) => {
    let b = Buffer.alloc(0);
    s.on('error', () => {});
    s.on('data', (d) => {
      b = Buffer.concat([b, d]);
      const at = b.indexOf('\r\n') + 2;
      if (at < 2 || b.length < at + 4 || b.length < at + 4 + b.readUInt32BE(at)) return;
      let p = at + 5 + 1 + 16;
      const lists = [];
      for (let i = 0; i < 8; i++) { const n = b.readUInt32BE(p); lists.push(b.toString('latin1', p + 4, p + 4 + n).split(',')); p += 4 + n; }
      got(lists);
      s.destroy();
    });
    s.write('SSH-2.0-test\r\n');
  }));
  await assert.rejects(connect(port), { code: 'unreachable' });
  const [kex, hostKeys, cipher, , mac, , compress] = await seen;
  return { kex, hostKeys, cipher, mac, compress };
}

describe('SSH: key exchange', () => {
  it(`Node ${process.versions.node}: ${PQ_NODE ? 'post-quantum with a device that can' : 'classical, without the post-quantum method'}`, async () => {
    const d = await device();
    const { c, kex } = await connect(d.port);
    assert.equal(kex[0], PQ_NODE ? PQ : 'curve25519-sha256@libssh.org');
    assert.equal((await execOnce(c, 'cat', { stdin: 'hello' })).out, 'hello');
    c.end();
  });

  it('a device without it: every classical method still works, and the host key stays the same one', async () => {
    for (const k of ['curve25519-sha256', 'ecdh-sha2-nistp256', 'ecdh-sha2-nistp521', 'diffie-hellman-group14-sha256', 'diffie-hellman-group16-sha512']) {
      const d = await device({ algorithms: { kex: [k] } });
      const { c, kex, asked } = await connect(d.port);
      assert.deepEqual(kex, [k]);
      // a pin is the fingerprint of one key: another type after an update would read as "the host key changed"
      assert.deepEqual(asked, [ED_FP], k);
      assert.equal((await execOnce(c, 'cat', { stdin: k })).out, k);
      c.end();
    }
  });

  it('the offer: nothing that older devices need is gone', async () => {
    const o = await offer();
    assert.equal(o.kex[0], PQ_NODE ? PQ : 'curve25519-sha256@libssh.org');
    // what ssh2 1.17.0 offered (without the order)
    const before = {
      kex: ['curve25519-sha256@libssh.org', 'curve25519-sha256', 'ecdh-sha2-nistp256', 'ecdh-sha2-nistp384', 'ecdh-sha2-nistp521', 'diffie-hellman-group-exchange-sha256', 'diffie-hellman-group14-sha256', 'diffie-hellman-group15-sha512', 'diffie-hellman-group16-sha512', 'diffie-hellman-group17-sha512', 'diffie-hellman-group18-sha512'],
      cipher: ['aes128-gcm@openssh.com', 'aes256-gcm@openssh.com', 'aes128-ctr', 'aes192-ctr', 'aes256-ctr', 'chacha20-poly1305@openssh.com'],
      mac: ['hmac-sha2-256-etm@openssh.com', 'hmac-sha2-512-etm@openssh.com', 'hmac-sha1-etm@openssh.com', 'hmac-sha2-256', 'hmac-sha2-512', 'hmac-sha1'],
      compress: ['none'],
    };
    for (const [k, l] of Object.entries(before)) assert.deepEqual(l.filter((x) => !o[k].includes(x)), [], k);
    // the order decides which key of a device we see, and so which one is pinned
    assert.deepEqual(o.hostKeys, ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa']);
  });

  it('a host key that is refused ends the connection before the password', async () => {
    let logins = 0;
    const d = await device();
    const wait = connect(d.port, { verify: async () => { if (d.conns[0]) d.conns[0].on('authentication', () => { logins++; }); return false; } });
    await assert.rejects(wait);
    assert.equal(logins, 0);
  });

  it('the device renews the keys while data flows both ways: nothing is lost, nobody is asked again', { timeout: 60000 }, async () => {
    const d = await device();
    const { c, kex, asked } = await connect(d.port);
    let on = true;
    const renew = (async () => { while (on) { await new Promise((r) => { d.conns[0].rekey(r); }); await new Promise((r) => { setTimeout(r, 5); }); } })();
    const mb = 4 * 1024 * 1024;
    const data = crypto.randomBytes(mb);
    const echo = new Promise((resolve, reject) => {
      c.exec('cat', (e, s) => {
        if (e) { reject(e); return; }
        const parts = [];
        s.on('data', (x) => parts.push(x));
        s.on('close', () => resolve(Buffer.concat(parts)));
        s.end(data);
      });
    });
    const [back, many] = await Promise.all([echo, execOnce(c, `yes ${mb}`, { maxBytes: mb, timeoutMs: 60000 })]);
    on = false;
    await renew;
    assert.ok(back.equals(data));
    assert.equal(many.out.length, mb);
    assert.ok(kex.length > 3, `${kex.length} exchanges`);
    assert.equal(asked.length, 1);
    c.end();
  });

  it('another host key when the keys are renewed: the connection ends', { timeout: 60000 }, async () => {
    const d = await device();
    const { c, asked } = await connect(d.port);
    const closed = new Promise((r) => { c.once('close', r); });
    // the device now answers with a different key of the same type
    const own = d.conns[0]._protocol._hostKeys;
    assert.ok(own['ssh-ed25519'], 'ssh2 keeps the host keys of a server here');
    d.conns[0]._protocol._hostKeys = { ...own, 'ssh-ed25519': utils.parseKey(hostKey()) };
    const warn = mock.method(logger, 'warn', () => {});
    try {
      d.conns[0].rekey();
      await closed;
      assert.deepEqual(warn.mock.calls.map((x) => x.arguments), [['ssh: another host key on an open connection, ended']]);
    } finally { warn.mock.restore(); }
    assert.equal(asked.length, 1);
  });

  it('the log names the methods once per connection, and no address, account or key', async () => {
    const info = mock.method(logger, 'info', () => {});
    try {
      const d = await device();
      const { c, kex } = await connect(d.port);
      await new Promise((r) => { d.conns[0].rekey(r); });
      c.end();
      const lines = info.mock.calls.map((x) => x.arguments).filter((a) => a[1] === 'ssh: key exchange');
      assert.equal(lines.length, 1);
      assert.deepEqual({ ...lines[0][0], cipher: undefined }, { kex: kex[0], hostKey: 'ssh-ed25519', cipher: undefined, postQuantum: PQ_NODE });
      assert.match(lines[0][0].cipher, /^(aes|chacha20)/);
    } finally { info.mock.restore(); }
  });
});
