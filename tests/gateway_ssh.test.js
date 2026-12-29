'use strict';

// „Fernwartung per SSH“ of the gateways with the GateControl SSH key (services/gatewaySsh, docs/feature-gateway-ssh.md):
// one key per server (create, renew until every gateway confirmed, revoke = the private key is gone at once), the private
// half never in an answer, the activity log or the server log, administrators only (session, no API token), a fresh
// confirmation before every session (password / 2FA code), features.ssh in the config pull of the switched-on gateway
// only, the host key pinned from the heartbeat (another key blocks), the narrow core ticket to the terminal (no plugin,
// no licence), one session per gateway and administrator, the idle limit, and the manual way for Docker/Synology
// (line with from=, put in once with a password, host key confirmed first). A real ssh2 server on 127.0.0.1 plays the
// gateway; addresses otherwise from RFC 5737 only.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const supertest = require('supertest');
const WebSocket = require('ws');
const { Server: SshServer, utils: sshUtils } = require('ssh2');
const { setup, teardown, getCsrf } = require('./helpers/setup');

const OWNER = 'core:gateway-ssh';
const PASSWORD = 'TestPass123!';
const HOST_PASSWORD = 'Nas-Passwort-77x!';
let app, agent, csrf, db, server, port, gw, nas, keys, access, sessions, vault, sshkeys, hostKeys, gwSvc, logger;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const api = (method, p) => agent[method]('/api/v1' + p).set('X-CSRF-Token', csrf);
const gwReq = (method, p, token) => supertest(app)[method]('/api/v1/gateway' + p).set('Authorization', 'Bearer ' + token);

// ─── the gateway: an ssh2 server (gcadmin with GateControl's key; "admin" with a password for the manual way) ───
const device = { srv: null, port: 0, log: { auth: [], scripts: [], shells: 0 }, allowedKeys: [], hostKey: null, fp: null };

function startDevice(hostKeyPem) {
  const log = device.log;
  const srv = new SshServer({ hostKeys: [hostKeyPem] }, (client) => {
    let user = null;
    client.on('authentication', (ctx) => {
      log.auth.push(ctx.method + ':' + ctx.username);
      if (ctx.method === 'password' && ctx.username === 'admin' && ctx.password === HOST_PASSWORD) { user = 'admin'; return ctx.accept(); }
      if (ctx.method === 'publickey' && (ctx.username === 'gcadmin' || ctx.username === 'admin')) {
        const ok = device.allowedKeys.some((line) => {
          const k = sshUtils.parseKey(line.replace(/^.*?(ssh-ed25519 )/, '$1'));
          return ctx.key.algo === k.type && ctx.key.data.equals(k.getPublicSSH()) && (!ctx.signature || k.verify(ctx.blob, ctx.signature, ctx.hashAlgo));
        });
        if (ok) { user = ctx.username; return ctx.accept(); }
      }
      return ctx.reject(['publickey', 'password']);
    });
    client.on('ready', () => {
      client.on('session', (accept) => {
        const s = accept();
        s.on('pty', (ok) => { if (ok) ok(); });
        s.on('window-change', (ok) => { if (ok) ok(); });
        s.on('exec', (ok, no, info) => {
          const ch = ok();
          if (info.command === 'sh -s') {
            let input = '';
            ch.on('data', (d) => { input += d; });
            ch.on('end', () => {
              log.scripts.push({ user, script: input });
              const m = input.match(/<<'GC_KEY_LINE'\n([\s\S]*?)\nGC_KEY_LINE/);
              if (m) device.allowedKeys.push(...m[1].split('\n'));
              ch.write('gcok 0 /home/' + user + '/.ssh/authorized_keys\n');
              ch.exit(0);
              ch.end();
            });
            return;
          }
          ch.exit(127);
          ch.end();
        });
        s.on('shell', (ok) => {
          const ch = ok();
          log.shells++;
          ch.write(user + '@gw-keller:~$ ');
          ch.on('data', (d) => { if (String(d).includes('exit')) { ch.exit(0); ch.end(); } else ch.write('> ' + d); });
        });
      });
    });
    client.on('error', () => { /* closed by the test */ });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => { device.srv = srv; device.port = srv.address().port; resolve(); }));
}

function termClient(token) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/remote/ssh-tunnel`, ['gc-term.v1', 'token.' + token]);
  const c = { ws, frames: [], out: '', closed: false, status: null };
  ws.on('message', (d, bin) => { if (bin) c.out += d.toString('utf8'); else c.frames.push(JSON.parse(String(d))); });
  ws.on('close', () => { c.closed = true; });
  ws.on('unexpected-response', (req, res) => { c.status = res.statusCode; c.closed = true; });
  ws.on('error', () => { c.closed = true; });
  c.open = () => new Promise((resolve) => { if (ws.readyState === 1) resolve(true); ws.once('open', () => resolve(true)); ws.once('close', () => resolve(false)); ws.once('unexpected-response', () => resolve(false)); });
  c.send = (o) => ws.send(JSON.stringify(o));
  c.until = async (fn, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = fn(c); if (v) return v; await wait(20); } throw new Error('timeout; frames ' + JSON.stringify(c.frames) + ' out ' + JSON.stringify(c.out)); };
  c.frame = (t) => c.until(() => c.frames.find((f) => f.t === t));
  return c;
}

function pageCfg(html) {
  const m = html.match(/id="rterm-cfg"[^>]*>([^<]+)</);
  return JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&#34;/g, '"').replace(/&amp;/g, '&'));
}

/** reauth + session with a password → the terminal page and a token of it. */
async function openSession(peerId, body = { password: PASSWORD }) {
  await api('post', `/gateways/${peerId}/ssh/reauth`).send({}).expect(200);
  const r = await api('post', `/gateways/${peerId}/ssh/session`).send(body);
  return r;
}
async function browserToken(url) {
  const page = await agent.get(url).expect(200);
  const cfg = pageCfg(page.text);
  const t = await agent.post(url + '/token').set('X-CSRF-Token', cfg.csrf).expect(200);
  return { page, cfg, token: t.body };
}

function heartbeat(g, ssh, extra = {}) {
  return gwReq('post', '/heartbeat', g.apiToken).send({ uptime_s: 10, telemetry: { gateway_version: '1.60.0', capabilities: ['netwatch', 'ssh-remote'], features: { ssh }, ...extra } }).expect(200);
}

const logged = [];
function spyLogger() {
  const orig = {};
  for (const lvl of ['trace', 'debug', 'info', 'warn', 'error', 'fatal']) {
    orig[lvl] = logger[lvl];
    logger[lvl] = function spied(...a) { try { logged.push(JSON.stringify(a)); } catch { /* circular */ } return orig[lvl].apply(this, a); };
  }
  return () => { for (const k of Object.keys(orig)) logger[k] = orig[k]; };
}
let unspy;

before(async () => {
  ({ app, agent } = await setup());
  csrf = getCsrf();
  require('../src/services/license')._overrideForTest({ gateway_peers: 10 });
  logger = require('../src/utils/logger');
  unspy = spyLogger();
  db = require('../src/db/connection').getDb();
  keys = require('../src/services/gatewaySsh/keys');
  access = require('../src/services/gatewaySsh/access');
  gwSvc = require('../src/services/gatewaySsh/gateway');
  sessions = require('../src/services/remote/sessions');
  vault = require('../src/services/remote/vault');
  sshkeys = require('../src/services/remote/sshkeys');
  hostKeys = require('../src/services/remote/hostKeys');
  const gateways = require('../src/services/gateways');
  gateways.notifyConfigChanged = async () => {};
  gw = await gateways.createGateway({ name: 'gw-keller', platform: 'rpi' });
  nas = await gateways.createGateway({ name: 'gw-nas', platform: 'synology' });
  // the terminal of the core connects to the gateway's VPN address: here the local ssh2 server
  db.prepare("UPDATE peers SET allowed_ips = '127.0.0.1/32' WHERE id IN (?, ?)").run(gw.peer.id, nas.peer.id);
  const hk = sshkeys.generateEd25519('host');
  device.hostKey = hk;
  device.fp = hk.fingerprint.sha256;
  await startDevice(hk.privateKey);
  access._sshPort = device.port;
  server = http.createServer(app);
  require('../src/tunnel/termTunnel').attachTermTunnel(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});

after(async () => {
  if (unspy) unspy();
  access._sshPort = null;
  try { device.srv.close(); } catch { /* closed */ }
  await new Promise((r) => server.close(r));
  teardown();
});

describe('the key: create, never the private half', () => {
  it('off by default; created once in the core vault under the reserved owner', async () => {
    let v = (await api('get', '/gateway-ssh').expect(200)).body.ssh;
    assert.equal(v.enabled, false);
    assert.equal(v.key, null);
    v = (await api('put', '/gateway-ssh').send({ enabled: true }).expect(200)).body.ssh;
    assert.equal(v.enabled, true);
    const r = await api('post', '/gateway-ssh/key').send({}).expect(200);
    v = r.body.ssh;
    assert.match(v.key.fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/);
    assert.match(v.key.publicKey, /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43} gatecontrol:server$/);
    assert.equal(v.key.readable, true);
    assert.ok(!/PRIVATE|privateKey/.test(r.text), 'no private key in the answer');
    // a second click keeps the key
    const again = (await api('post', '/gateway-ssh/key').send({}).expect(200)).body.ssh;
    assert.equal(again.key.fingerprint, v.key.fingerprint);
    const rows = db.prepare('SELECT plugin_id, secret_enc FROM remote_vault WHERE plugin_id = ?').all(OWNER);
    assert.equal(rows.length, 1);
    assert.ok(!rows[0].secret_enc.includes('PRIVATE'), 'encrypted at rest');
    const st = keys.state();
    assert.match(vault.resolve(OWNER, st.current.handle).privateKey, /BEGIN OPENSSH PRIVATE KEY/);
    // no plugin sees it: plugin ids cannot be the reserved owner
    assert.deepEqual(vault.list('gatecontrol-remote'), []);
    assert.equal(vault.info('gatecontrol-remote', st.current.handle), null);
    assert.equal(vault.resolve('gatecontrol-remote', st.current.handle), null);
    assert.ok(db.prepare("SELECT 1 FROM activity_log WHERE event_type = 'gateway_ssh_key_created'").get());
    device.allowedKeys = [v.key.publicKey];
  });

  it('the private key is in no activity entry, no API answer and no log line', async () => {
    const priv = vault.resolve(OWNER, keys.state().current.handle).privateKey;
    const body = priv.split('\n')[1];
    for (const r of db.prepare('SELECT message, details FROM activity_log').all()) {
      assert.ok(!String(r.message).includes('PRIVATE') && !String(r.details || '').includes(body), 'activity clean');
    }
    for (const p of ['/gateway-ssh', `/gateways/${gw.peer.id}/ssh`]) {
      const t = (await api('get', p).expect(200)).text;
      assert.ok(!t.includes('PRIVATE') && !t.includes(body), p);
    }
    assert.ok(!logged.some((l) => l.includes('PRIVATE KEY') || l.includes(body)), 'server log clean');
  });
});

describe('the switch per gateway and features.ssh of the config pull', () => {
  it('only the switched-on gateway gets the line and the hub address; the other hash stays', async () => {
    const before1 = (await gwReq('get', '/config', gw.apiToken).expect(200)).body;
    const beforeNas = (await gwReq('get', '/config', nas.apiToken).expect(200)).body;
    assert.equal((before1.features || {}).ssh, undefined);
    const v = (await api('put', `/gateways/${gw.peer.id}/ssh`).send({ enabled: true }).expect(200)).body.ssh;
    assert.equal(v.enabled, true);
    assert.equal(v.mode, 'auto', 'a Pi that never reported counts as current');
    const after1 = (await gwReq('get', '/config', gw.apiToken).expect(200)).body;
    const afterNas = (await gwReq('get', '/config', nas.apiToken).expect(200)).body;
    assert.deepEqual(after1.features.ssh, { enabled: true, keys: [keys.state().current.publicKey], from: [require('../src/services/remote/targets').hubIp()] });
    assert.notEqual(after1.config_hash, before1.config_hash);
    assert.equal(afterNas.config_hash, beforeNas.config_hash);
    assert.ok(!JSON.stringify(after1).includes('PRIVATE'));
    // the generic features PATCH cannot switch it (admin API of its own)
    assert.equal((await api('put', `/gateways/${nas.peer.id}/features`).send({ ssh: { enabled: true } })).status >= 400, true);
  });

  it('switched off globally: no features.ssh for anyone', async () => {
    await api('put', '/gateway-ssh').send({ enabled: false }).expect(200);
    assert.equal(((await gwReq('get', '/config', gw.apiToken).expect(200)).body.features || {}).ssh, undefined);
    await api('put', '/gateway-ssh').send({ enabled: true }).expect(200);
    assert.ok((await gwReq('get', '/config', gw.apiToken).expect(200)).body.features.ssh);
  });
});

describe('host key pinned from the heartbeat', () => {
  it('the reported ed25519 key is pinned (source gateway); a new one replaces it and is logged', async () => {
    const fp = 'SHA256:' + keys.state().current.fingerprint;
    await heartbeat(gw, { enabled: true, state: 'active', platform: 'rpi', sshd: 'active', listen: 'vpn', ownKeys: 0, applied: [fp], hostKey: { alg: 'ssh-ed25519', sha256: 'B'.repeat(43) }, error: null, at: Date.now() });
    let pin = hostKeys.get(OWNER, 'gw-' + gw.peer.id);
    assert.deepEqual([pin.sha256, pin.source], ['B'.repeat(43), 'gateway']);
    assert.ok(db.prepare("SELECT 1 FROM activity_log WHERE event_type = 'gateway_ssh_host_key_pinned'").get());
    await heartbeat(gw, { enabled: true, state: 'active', listen: 'vpn', applied: [fp], hostKey: { alg: 'ssh-ed25519', sha256: device.fp } });
    pin = hostKeys.get(OWNER, 'gw-' + gw.peer.id);
    assert.equal(pin.sha256, device.fp);
    assert.ok(db.prepare("SELECT 1 FROM activity_log WHERE event_type = 'gateway_ssh_host_key_changed'").get(), 'a changed key is logged');
    // nonsense is not pinned
    await heartbeat(gw, { enabled: true, state: 'active', listen: 'vpn', applied: [fp], hostKey: { alg: 'ssh-rsa', sha256: 'C'.repeat(43) } });
    assert.equal(hostKeys.get(OWNER, 'gw-' + gw.peer.id).sha256, device.fp);
    // no plugin sees the core's pin
    assert.deepEqual(hostKeys.list('gatecontrol-remote'), []);
    const v = (await api('get', `/gateways/${gw.peer.id}/ssh`).expect(200)).body.ssh;
    assert.equal(v.reported.state, 'active');
    assert.equal(v.reported.listen, 'vpn');
    assert.deepEqual(v.reported.applied, ['current']);
    assert.equal(v.hostKey.source, 'gateway');
    assert.equal(v.canOpen, true);
    assert.ok(!JSON.stringify(v).includes('127.0.0.1'), 'no address in the view');
  });
});

describe('the terminal of the core: re-authentication before every session', () => {
  it('no session without a fresh confirmation; a wrong one is logged as denied', async () => {
    const r0 = await api('post', `/gateways/${gw.peer.id}/ssh/session`).send({ password: PASSWORD });
    assert.equal(r0.status, 409);
    assert.equal(r0.body.code, 'reauth_expired');
    const m = (await api('post', `/gateways/${gw.peer.id}/ssh/reauth`).send({}).expect(200)).body.methods;
    assert.deepEqual(m, { passkey: false, totp: false, password: true });
    const bad = await api('post', `/gateways/${gw.peer.id}/ssh/session`).send({ password: 'falsch' });
    assert.equal(bad.status, 403);
    assert.equal(bad.body.code, 'reauth_failed');
    const d = db.prepare("SELECT details FROM activity_log WHERE event_type = 'gateway_ssh_denied' ORDER BY id DESC").get();
    assert.ok(d && !d.details.includes('falsch'), 'denied, without the password');
    // the confirmation is single use: the failed one is gone
    const again = await api('post', `/gateways/${gw.peer.id}/ssh/session`).send({ password: PASSWORD });
    assert.equal(again.body.code, 'reauth_expired');
  });

  it('confirmed: the terminal connects with the GateControl key through the tunnel; logged and notified', async () => {
    const r = await openSession(gw.peer.id);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.match(r.body.url, /^\/remote\/session\/[A-Za-z0-9_-]{43}$/);
    assert.equal(r.body.record, false, 'no recordings drive in the test: no recording');
    const { page, token } = await browserToken(r.body.url);
    assert.ok(page.text.includes('SSH · gw-keller · gcadmin'), 'head of the terminal');
    assert.ok(page.text.includes('rterm-i18n-gw'));
    const c = termClient(token.token);
    assert.equal(await c.open(), true);
    c.send({ t: 'hello', cols: 80, rows: 24 });
    const ready = await c.frame('ready');
    assert.deepEqual(ready.hostKey, { alg: 'ssh-ed25519', sha256: device.fp });
    assert.equal(ready.hostKeyNew, false, 'pinned from the heartbeat: no question');
    await c.until(() => c.out.includes('gcadmin@gw-keller'));
    assert.ok(device.log.auth.includes('publickey:gcadmin'));
    assert.ok(!device.log.auth.some((a) => a.startsWith('password:gcadmin')), 'never a password to the gateway');
    const started = db.prepare("SELECT message, details FROM activity_log WHERE event_type = 'gateway_ssh_started' ORDER BY id DESC").get();
    assert.ok(started && started.message.includes('gw-keller'));
    const n = db.prepare("SELECT title FROM notifications WHERE event_type = 'gateway_ssh_started' ORDER BY id DESC").get();
    assert.ok(n && n.title.includes('gw-keller'), 'the administrators are notified');
    // one session per gateway and administrator
    const second = await openSession(gw.peer.id);
    assert.equal(second.status, 409);
    assert.equal(second.body.code, 'session_open');
    const row = db.prepare("SELECT plugin_id, engine FROM remote_sessions WHERE status = 'active'").get();
    assert.deepEqual([row.plugin_id, row.engine], [OWNER, 'term']);
    c.send({ t: 'bye' });
    await c.until(() => c.closed);
    await c.until(() => db.prepare("SELECT 1 FROM activity_log WHERE event_type = 'gateway_ssh_ended'").get());
    // a plugin never sees the core's sessions
    assert.deepEqual(sessions.list({ id: 'gatecontrol-remote' }, {}), []);
  });

  it('a factor set up a moment ago opens no terminal: the password is asked until it counts', async () => {
    const OTPAuth = require('otpauth');
    const adminId = db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id;
    try {
      // the open session alone cannot set up a factor any more …
      assert.equal((await api('post', '/profile/2fa/setup').send({}).expect(403)).body.code, 'REAUTH_REQUIRED');
      assert.equal((await api('post', '/profile/passkeys/register/options').send({}).expect(403)).body.code, 'REAUTH_REQUIRED');
      // … and one that is there does not count yet
      const secret = (await api('post', '/profile/2fa/setup').send({ password: PASSWORD }).expect(200)).body.data.secret;
      const code = () => { db.prepare('DELETE FROM admin_totp_used').run(); return new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret) }).generate(); };
      await api('post', '/profile/2fa/confirm').send({ code: code() }).expect(200);
      const m = (await api('post', `/gateways/${gw.peer.id}/ssh/reauth`).send({}).expect(200)).body.methods;
      assert.deepEqual([m.passkey, m.totp, m.password], [false, false, true]);
      assert.ok(Date.parse(m.waiting) > Date.now());
      const no = await api('post', `/gateways/${gw.peer.id}/ssh/session`).send({ code: code() });
      assert.deepEqual([no.status, no.body.code], [403, 'reauth_failed']);
      const ok = await openSession(gw.peer.id);
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      sessions.endCore(OWNER, 'test');
      db.prepare("UPDATE users SET totp_confirmed_at = datetime('now', '-25 hours') WHERE id = ?").run(adminId);
      const later = await openSession(gw.peer.id, { code: code() });
      assert.equal(later.status, 200, JSON.stringify(later.body));
      sessions.endCore(OWNER, 'test');
    } finally {
      require('../src/services/adminTwoFactor').resetByAdmin(adminId, 0);
      access._resetForTest();
    }
  });

  it('with 2FA the code is asked — the password no longer counts', async () => {
    const tfa = require('../src/services/adminTwoFactor');
    const OTPAuth = require('otpauth');
    const adminId = db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id;
    const { secret } = tfa.beginSetup(adminId);
    db.prepare("UPDATE users SET totp_enabled = 1 WHERE id = ?").run(adminId);
    try {
      const m = (await api('post', `/gateways/${gw.peer.id}/ssh/reauth`).send({}).expect(200)).body.methods;
      assert.deepEqual(m, { passkey: false, totp: true, password: false });
      const pw = await api('post', `/gateways/${gw.peer.id}/ssh/session`).send({ password: PASSWORD });
      assert.equal(pw.body.code, 'reauth_failed');
      await api('post', `/gateways/${gw.peer.id}/ssh/reauth`).send({}).expect(200);
      const code = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret) }).generate();
      const ok = await api('post', `/gateways/${gw.peer.id}/ssh/session`).send({ code });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      sessions.endCore(OWNER, 'test');
    } finally {
      db.prepare('UPDATE users SET totp_enabled = 0, totp_secret_enc = NULL WHERE id = ?').run(adminId);
      access._resetForTest();
    }
  });

  it('another host key than the pinned one blocks — no "connect anyway"', async () => {
    const real = hostKeys.get(OWNER, 'gw-' + gw.peer.id);
    gwSvc.writePin(gw.peer.id, { alg: 'ssh-ed25519', sha256: 'D'.repeat(43) }, { source: 'gateway' });
    try {
      const r = await openSession(gw.peer.id);
      assert.equal(r.status, 200);
      const { token } = await browserToken(r.body.url);
      const c = termClient(token.token);
      await c.open();
      c.send({ t: 'hello', cols: 80, rows: 24 });
      const e = await c.frame('error');
      assert.equal(e.code, 'host_key_mismatch');
      assert.ok(!c.frames.some((f) => f.t === 'hostkey'), 'no trust question');
      const d = db.prepare("SELECT details FROM activity_log WHERE event_type = 'gateway_ssh_denied' ORDER BY id DESC").get();
      assert.ok(d.details.includes('host_key_mismatch'));
    } finally {
      gwSvc.writePin(gw.peer.id, { alg: real.alg, sha256: real.sha256 }, { source: 'gateway' });
      sessions.endCore(OWNER, 'test');
    }
  });

  it('30 minutes idle (shortened here): the session ends by itself', async () => {
    const adminId = db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id;
    const t = sessions.createCore({ owner: OWNER, user: adminId, target: { id: 'gw-' + gw.peer.id, name: 'gw-keller' }, record: false,
      core: { host: '127.0.0.1', port: device.port, username: 'gcadmin', peerId: gw.peer.id, idleMs: 2500 } }); // idle counts from the opened socket on: longer than SSH needs to connect (0.2 to 1 s), else it ends before „ready“
    const { token } = await browserToken(t.url);
    const c = termClient(token.token);
    await c.open();
    c.send({ t: 'hello', cols: 80, rows: 24 });
    await c.frame('ready');
    const exit = await c.frame('exit');
    assert.equal(exit.reason, 'idle');
    // a plugin cannot make a core ticket
    assert.throws(() => sessions.createCore({ owner: 'gatecontrol-remote', user: adminId, target: { id: 'x' }, core: { host: '127.0.0.1', port: 22, username: 'x' } }), /not a core owner/);
  });
});

describe('renewal and revocation', () => {
  it('renew: both lines until the gateway confirmed the new one, then the old private key is deleted', async () => {
    const old = keys.state().current;
    const v = (await api('post', '/gateway-ssh/key/rotate').send({}).expect(200)).body.ssh;
    assert.ok(v.next);
    const cfg = (await gwReq('get', '/config', gw.apiToken).expect(200)).body.features.ssh;
    assert.equal(cfg.keys.length, 2);
    const s = keys.state();
    assert.equal((await api('get', '/gateway-ssh').expect(200)).body.ssh.gateways.find((g) => g.peerId === gw.peer.id).state, 'old', 'has only the old key so far');
    // the gateway applied both
    await heartbeat(gw, { enabled: true, state: 'active', applied: ['SHA256:' + old.fingerprint, 'SHA256:' + s.next.fingerprint], hostKey: { alg: 'ssh-ed25519', sha256: device.fp } });
    const after = keys.state();
    assert.equal(after.next, null);
    assert.equal(after.current.fingerprint, s.next.fingerprint);
    assert.equal(vault.info(OWNER, old.handle), null, 'old private key deleted');
    assert.equal((await gwReq('get', '/config', gw.apiToken).expect(200)).body.features.ssh.keys.length, 1);
    assert.ok(db.prepare("SELECT 1 FROM activity_log WHERE event_type = 'gateway_ssh_key_rotated'").get());
    device.allowedKeys = [after.current.publicKey];
  });

  it('revoke: the private key is gone at once, open sessions end, the line leaves the gateway', async () => {
    const r = await openSession(gw.peer.id);
    const { token } = await browserToken(r.body.url);
    const c = termClient(token.token);
    await c.open();
    c.send({ t: 'hello', cols: 80, rows: 24 });
    await c.frame('ready');
    const v = (await api('post', '/gateway-ssh/key/revoke').send({}).expect(200)).body.ssh;
    assert.equal(v.key, null);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM remote_vault WHERE plugin_id = ?').get(OWNER).n, 0);
    const exit = await c.frame('exit');
    assert.equal(exit.reason, 'key_revoked');
    assert.equal(((await gwReq('get', '/config', gw.apiToken).expect(200)).body.features || {}).ssh, undefined);
    const again = await api('post', `/gateways/${gw.peer.id}/ssh/reauth`).send({});
    assert.equal(again.body.code, 'no_key');
    // the gateway still reports the line until its next pull
    const view = (await api('get', `/gateways/${gw.peer.id}/ssh`).expect(200)).body.ssh;
    assert.equal(view.linePresent, true);
    assert.equal((await api('get', '/gateway-ssh').expect(200)).body.ssh.gateways.find((g) => g.peerId === gw.peer.id).state, 'line_present');
  });
});

describe('Docker / Synology: by hand, never automatic', () => {
  it('the line to copy: the same options as on the Pi; „Einmalig mit Passwort“ confirms the host key first', async () => {
    await api('post', '/gateway-ssh/key').send({}).expect(200);
    const pub = keys.state().current.publicKey;
    const v = (await api('get', `/gateways/${nas.peer.id}/ssh`).expect(200)).body.ssh;
    assert.equal(v.mode, 'manual');
    const hub = require('../src/services/remote/targets').hubIp();
    assert.equal(v.line, `from="${hub}",no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-user-rc ${pub.split(' ').slice(0, 2).join(' ')} gatecontrol:server`);
    assert.equal(v.canOpen, false, 'no account yet');
    // switching on needs the account on the computer
    assert.equal((await api('put', `/gateways/${nas.peer.id}/ssh`).send({ enabled: true })).body.code, 'user_required');
    const r1 = await api('post', `/gateways/${nas.peer.id}/ssh/install`).send({ username: 'admin', password: HOST_PASSWORD });
    assert.equal(r1.status, 409);
    assert.equal(r1.body.code, 'host_key_unpinned');
    assert.equal(r1.body.hostKey.fingerprint, 'SHA256:' + device.fp);
    assert.ok(!device.log.auth.includes('password:admin'), 'no password before the host key is confirmed');
    const r2 = await api('post', `/gateways/${nas.peer.id}/ssh/install`).send({ username: 'admin', password: HOST_PASSWORD, confirm: r1.body.hostKey.fingerprint });
    assert.equal(r2.status, 200, JSON.stringify(r2.body));
    assert.equal(r2.body.result.user, 'admin');
    assert.ok(!r2.text.includes(HOST_PASSWORD));
    const script = device.log.scripts.find((x) => x.user === 'admin').script;
    assert.ok(script.includes(v.line), 'exactly the line');
    assert.equal(r2.body.ssh.enabled, true);
    assert.equal(r2.body.ssh.hostKey.source, 'trust');
    assert.ok(!logged.some((l) => l.includes(HOST_PASSWORD)), 'the password is never logged');
    const act = db.prepare("SELECT details FROM activity_log WHERE event_type = 'gateway_ssh_key_installed'").get();
    assert.ok(act && !act.details.includes(HOST_PASSWORD));
    // and the terminal logs in as that account with the key
    const r = await openSession(nas.peer.id);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const { token } = await browserToken(r.body.url);
    const c = termClient(token.token);
    await c.open();
    c.send({ t: 'hello', cols: 80, rows: 24 });
    await c.frame('ready');
    await c.until(() => c.out.includes('admin@gw-keller'));
    c.send({ t: 'bye' });
    await c.until(() => c.closed);
  });

  it('a wrong password: refused, nothing written', async () => {
    const n = device.log.scripts.length;
    const r = await api('post', `/gateways/${nas.peer.id}/ssh/install`).send({ username: 'admin', password: 'falsch-falsch' });
    assert.equal(r.body.code, 'auth_failed');
    assert.equal(device.log.scripts.length, n);
  });
});

describe('administrators only, browser session only', () => {
  it('an API token gets 403, a session without the admin role too — and never a key (runs last: the role change ends the session)', async () => {
    const before = keys.state().current ? keys.state().current.fingerprint : null;
    const { rawToken } = require('../src/services/tokens').create({ name: 'ssh-tok', scopes: ['full-access'] }, '127.0.0.1');
    for (const [m, p] of [['get', '/gateway-ssh'], ['post', '/gateway-ssh/key'], ['get', `/gateways/${gw.peer.id}/ssh`], ['post', `/gateways/${gw.peer.id}/ssh/session`]]) {
      const r = await supertest(app)[m]('/api/v1' + p).set('Authorization', 'Bearer ' + rawToken).send({});
      assert.equal(r.status, 403, p);
      assert.ok(!r.text.includes('PRIVATE') && !r.text.includes('ssh-ed25519'), p);
    }
    const adminId = db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id;
    db.prepare("UPDATE users SET role = 'user' WHERE id = ?").run(adminId);
    try {
      for (const [m, p] of [['get', '/gateway-ssh'], ['post', '/gateway-ssh/key/revoke'], ['post', `/gateways/${gw.peer.id}/ssh/reauth`]]) {
        const r = await api(m, p).send({});
        assert.ok(r.status === 403 || r.status === 401, p + ' ' + r.status);
      }
    } finally { db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(adminId); }
    assert.equal(keys.state().current ? keys.state().current.fingerprint : null, before, 'nothing changed');
  });
});
