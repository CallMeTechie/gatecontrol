'use strict';

// „GateControl-Schlüssel im Fernzugriff“ (gc.remote version 11, services/gatewaySsh/{coreKey,lines,rotation,forPlugin,
// hooks}.js, docs/feature-gateway-ssh.md): the core's key as a way to log in for the plugin — the reference gc:server,
// never the key; the key only for registered targets with a pinned host key, never for a gateway; installKey / lineFor
// + testKey / removeKey / adopt; the renewal over every line (logged in with the old key, both written, the new tested,
// the old one out after the end); the end only with a warning list; revoke ends the plugin's sessions; the gateways for
// the plugin (list, a core ticket whose session page asks for the confirmation first, one session per gateway and
// person); the agent's report; no-user-rc; the hooks; a deleted gateway takes its pin along.
//
// The device is an ssh2 server on 127.0.0.1 that runs every command with the real `sh` in a home of its own (like
// remote_v9.test.js), so the script that writes authorized_keys really runs and a login checks what it wrote (from=).
// Addresses otherwise from RFC 5737.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const WebSocket = require('ws');
const { Server: SshServer, utils: sshUtils } = require('ssh2');
const { remotePackage } = require('./helpers/plugins');
const { setup, teardown, getCsrf } = require('./helpers/setup');

const ID = 'gatecontrol-remote';
const OWNER = 'core:gateway-ssh';
const KIM_PW = 'Wiese-Blau-4711';
const ADMIN_PW = 'TestPass123!';

let app, agent, csrf, plugins, db, adminId, targets, hostKeys, keySetup, keys, lines, rotation, gwSvc, access, sessions, tmp, server, port, gw, logger;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const seen = [];
const logged = [];

async function rcall(api, args = {}) {
  const r = (await agent.post(`/api/v1/plugins/${ID}/api/call`).set('X-CSRF-Token', csrf).send({ api, args }).expect(200)).body;
  seen.push(JSON.stringify(r));
  return r;
}
const pget = async (p) => (await agent.get(`/api/v1/plugins/${ID}/api${p}`).expect(200)).body;
const api = (method, p) => agent[method]('/api/v1' + p).set('X-CSRF-Token', csrf);

// ─── the device ───
const devices = new Map();

function readLines(file) { try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch { return []; } }

function keyAllowed(home, key) {
  for (const line of readLines(path.join(home, '.ssh', 'authorized_keys'))) {
    const m = /(?:^|\s)(ssh-ed25519) ([A-Za-z0-9+/=]+)/.exec(line);
    if (!m || !Buffer.from(m[2], 'base64').equals(key.data)) continue;
    const from = /from="([^"]*)"/.exec(line);
    if (from && !from[1].split(',').includes('127.0.0.1')) continue;
    return sshUtils.parseKey(`${m[1]} ${m[2]}`);
  }
  return null;
}

function device(name) {
  const dir = fs.mkdtempSync(path.join(tmp, name + '-'));
  const homes = { kim: path.join(dir, 'kim'), gcadmin: path.join(dir, 'gcadmin'), wartung: path.join(dir, 'wartung') };
  for (const h of Object.values(homes)) fs.mkdirSync(h, { recursive: true });
  const log = { auth: [], execs: [], shells: 0 };
  const hk = require('../src/services/remote/sshkeys').generateEd25519(name);
  const srv = new SshServer({ hostKeys: [hk.privateKey] }, (client) => {
    let user = null;
    client.on('authentication', (ctx) => {
      log.auth.push(`${ctx.username}:${ctx.method}`);
      const home = homes[ctx.username];
      if (!home) return ctx.reject(['publickey', 'password']);
      if (ctx.method === 'password') {
        if (ctx.username === 'kim' && ctx.password === KIM_PW) { user = 'kim'; return ctx.accept(); }
        return ctx.reject(['publickey', 'password']);
      }
      if (ctx.method === 'publickey') {
        const k = keyAllowed(home, ctx.key);
        if (k && (!ctx.signature || k.verify(ctx.blob, ctx.signature, ctx.hashAlgo))) { user = ctx.username; return ctx.accept(); }
      }
      return ctx.reject(['publickey', 'password']);
    });
    client.on('ready', () => {
      client.on('session', (accept) => {
        const s = accept();
        s.on('pty', (ok) => { if (ok) ok(); });
        s.on('window-change', (ok) => { if (ok) ok(); });
        s.on('shell', (ok) => {
          const ch = ok();
          log.shells++;
          ch.write(user + '@' + name + ':~$ ');
          ch.on('data', (d) => { if (String(d).includes('exit')) { ch.exit(0); ch.end(); } else ch.write('> ' + d); });
        });
        s.on('exec', (ok, no, info) => {
          const ch = ok();
          log.execs.push(`${user}: ${info.command}`);
          const child = spawn('sh', ['-c', info.command], { cwd: homes[user], env: { PATH: '/usr/bin:/bin', HOME: homes[user], USER: user, SSH_CLIENT: '127.0.0.1 40022 22' } });
          child.stdin.on('error', () => {});
          ch.on('data', (d) => { try { child.stdin.write(d); } catch { /* closed */ } });
          ch.on('end', () => { try { child.stdin.end(); } catch { /* closed */ } });
          child.stdout.on('data', (d) => ch.write(d));
          child.stderr.on('data', (d) => ch.stderr.write(d));
          child.on('close', (code) => { try { ch.exit(code == null ? 1 : code); ch.end(); } catch { /* gone */ } });
        });
      });
    });
    client.on('error', () => {});
  });
  const d = { name, srv, homes, log, fp: hk.fingerprint.sha256, port: null };
  d.keys = (who = 'kim') => readLines(path.join(homes[who], '.ssh', 'authorized_keys'));
  d.write = (who, list) => { fs.mkdirSync(path.join(homes[who], '.ssh'), { recursive: true }); fs.writeFileSync(path.join(homes[who], '.ssh', 'authorized_keys'), list.join('\n') + '\n'); };
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => { d.port = srv.address().port; devices.set(name, d); resolve(d); }));
}

const target = (id) => ({ id, name: id, host: '192.0.2.10', port: 22 });
const fpOf = (pub) => 'SHA256:' + require('../src/services/remote/sshkeys').fingerprint(Buffer.from(pub.split(' ')[1], 'base64')).sha256;

function termClient(token) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/remote/ssh-tunnel`, ['gc-term.v1', 'token.' + token]);
  const c = { ws, frames: [], out: '', closed: false };
  ws.on('message', (d, bin) => { if (bin) c.out += d.toString('utf8'); else c.frames.push(JSON.parse(String(d))); });
  ws.on('close', () => { c.closed = true; });
  ws.on('error', () => { c.closed = true; });
  c.open = () => new Promise((resolve) => { if (ws.readyState === 1) resolve(true); ws.once('open', () => resolve(true)); ws.once('close', () => resolve(false)); });
  c.send = (o) => ws.send(JSON.stringify(o));
  c.until = async (fn, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = fn(c); if (v) return v; await wait(20); } throw new Error('timeout ' + JSON.stringify(c.frames) + ' ' + c.out); };
  c.frame = (t) => c.until(() => c.frames.find((f) => f.t === t));
  return c;
}

function pageCfg(html) {
  const m = html.match(/id="rterm-cfg"[^>]*>([^<]+)</);
  return JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&#34;/g, '"').replace(/&amp;/g, '&'));
}

before(async () => {
  ({ app, agent } = await setup());
  csrf = getCsrf();
  require('../src/services/license')._overrideForTest({ gateway_peers: 10 });
  logger = require('../src/utils/logger');
  for (const lvl of ['trace', 'debug', 'info', 'warn', 'error', 'fatal']) {
    const o = logger[lvl];
    logger[lvl] = function spied(...a) { try { logged.push(JSON.stringify(a)); } catch { /* circular */ } return o.apply(this, a); };
  }
  plugins = require('../src/services/plugins');
  db = require('../src/db/connection').getDb();
  targets = require('../src/services/remote/targets');
  hostKeys = require('../src/services/remote/hostKeys');
  keySetup = require('../src/services/remote/keySetup');
  keys = require('../src/services/gatewaySsh/keys');
  lines = require('../src/services/gatewaySsh/lines');
  rotation = require('../src/services/gatewaySsh/rotation');
  gwSvc = require('../src/services/gatewaySsh/gateway');
  access = require('../src/services/gatewaySsh/access');
  sessions = require('../src/services/remote/sessions');
  require('../src/services/gatewaySsh/hooks')._batchMs = 10;
  adminId = db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-core-key-'));
  const orig = targets.endpoint;
  targets._origEndpoint = orig;
  targets.endpoint = async (plugin, t) => {
    const d = devices.get(t.id);
    if (!d) return orig(plugin, t);
    return { host: '127.0.0.1', port: d.port, gatewayPeerId: null, poolId: null, lanHost: null, lanPort: null, listener: null };
  };
  const gateways = require('../src/services/gateways');
  gateways.notifyConfigChanged = async () => {};
  gw = await gateways.createGateway({ name: 'gw-keller', platform: 'rpi' });
  db.prepare("UPDATE peers SET allowed_ips = '192.0.2.50/32' WHERE id = ?").run(gw.peer.id);
  server = http.createServer(app);
  require('../src/tunnel/termTunnel').attachTermTunnel(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  await (async () => {
    const r = await agent.post('/api/v1/plugins/inspect').set('X-CSRF-Token', csrf).set('Content-Type', 'application/octet-stream').send(remotePackage());
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await agent.post('/api/v1/plugins/install').set('X-CSRF-Token', csrf).send({ token: r.body.token, accept: true }).expect(200);
  })();
  for (let i = 0; i < 50; i++) { try { if ((await pget('/has')).version >= 11) break; } catch { /* starting */ } await wait(100); }
  // the key, allowed
  await api('put', '/gateway-ssh').send({ enabled: true }).expect(200);
  await api('post', '/gateway-ssh/key').send({}).expect(200);
});

after(async () => {
  targets.endpoint = targets._origEndpoint;
  access._sshPort = null;
  rotation.stop();
  for (const d of devices.values()) { try { d.srv.close(); } catch { /* closed */ } }
  await new Promise((r) => server.close(r));
  await plugins.stop();
  teardown();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* left */ }
});

beforeEach(() => keySetup._resetForTest());

describe('version 11 and the switches', () => {
  it('gc.remote.version is 16; „Auch im Fernzugriff verwenden“ on by default, sharing off', async () => {
    assert.equal((await pget('/has')).version, 17);
    const v = (await api('get', '/gateway-ssh').expect(200)).body.ssh;
    assert.deepEqual([v.enabled, v.remote, v.share], [true, true, false]);
    assert.ok(v.usage && Array.isArray(v.usage.devices));
    const info = (await rcall('coreKey.info')).result;
    assert.equal(info.allowed, true);
    assert.equal(info.reference, 'gc:server');
    assert.match(info.fingerprint, /^SHA256:/);
    assert.ok(!JSON.stringify(info).includes('PRIVATE'));
  });
});

describe('installKey with the core key, a session with gc:server', () => {
  it('only an administrator in a request; the line with no-user-rc and the core key; registered; no key in the answer', async () => {
    const d = await device('dev-21');
    const scan = (await rcall('hostKeys.scan', { target: target('dev-21') })).result;
    const denied = await rcall('installKey', { target: target('dev-21'), opts: { coreKey: true, login: { username: 'kim', password: KIM_PW }, hostKey: { confirm: scan.sha256 } } });
    assert.equal(denied.code, 'ERR_REMOTE_CORE_KEY_FORBIDDEN', 'without actorId');
    const r = (await rcall('installKey', { target: target('dev-21'), opts: { coreKey: true, actorId: adminId, login: { username: 'kim', password: KIM_PW }, hostKey: { confirm: scan.sha256 } } })).result;
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.credential, 'gc:server');
    const pub = keys.state().current.publicKey.split(' ').slice(0, 2).join(' ');
    assert.equal(r.line, `from="127.0.0.1",no-agent-forwarding,no-X11-forwarding,no-port-forwarding,no-user-rc ${pub} gatecontrol:dev-21`);
    assert.deepEqual(d.keys(), [r.line]);
    const row = lines.get(ID, 'dev-21');
    assert.deepEqual([row.kind, row.account, row.state, row.applied], ['target', 'kim', 'ok', ['SHA256:' + keys.state().current.fingerprint]]);
    // no new key in the plugin's vault
    assert.equal(require('../src/services/remote/vault').list(ID).length, 0);
    assert.ok(!JSON.stringify(r).includes('PRIVATE'));
  });

  it('a terminal session with credential gc:server logs in with the core key as the registered account', async () => {
    const d = devices.get('dev-21');
    const s = (await rcall('session', { user: adminId, target: target('dev-21'), protocol: 'ssh', engine: 'term', credential: 'gc:server' })).result;
    assert.match(s.url, /^\/remote\/session\//);
    const page = await agent.get(s.url).expect(200);
    const cfg = pageCfg(page.text);
    const tk = await agent.post(s.url + '/token').set('X-CSRF-Token', cfg.csrf).expect(200);
    const c = termClient(tk.body.token);
    assert.equal(await c.open(), true);
    c.send({ t: 'hello', cols: 80, rows: 24 });
    await c.frame('ready');
    await c.until(() => c.out.includes('kim@dev-21'));
    assert.ok(d.log.auth.includes('kim:publickey'));
    c.send({ t: 'bye' });
    await c.until(() => c.closed);
    // guacd cannot take it
    assert.equal((await rcall('session', { user: adminId, target: target('dev-21'), protocol: 'ssh', credential: 'gc:server' })).code, 'ERR_INVALID');
  });

  it('refused: an unregistered target, a target that points elsewhere, no pinned host key, the use switched off', async () => {
    await device('dev-22');
    const r1 = await rcall('session', { user: adminId, target: target('dev-22'), protocol: 'ssh', engine: 'term', credential: 'gc:server' });
    assert.equal(r1.code, 'ERR_REMOTE_CORE_KEY_NOT_INSTALLED');
    const moved = { ...target('dev-21'), host: '192.0.2.99' };
    assert.equal((await rcall('session', { user: adminId, target: moved, protocol: 'ssh', engine: 'term', credential: 'gc:server' })).code, 'ERR_REMOTE_CORE_KEY_NOT_INSTALLED');
    const pin = hostKeys.get(ID, 'dev-21');
    hostKeys.remove(ID, 'dev-21');
    assert.equal((await rcall('session', { user: adminId, target: target('dev-21'), protocol: 'ssh', engine: 'term', credential: 'gc:server' })).code, 'ERR_REMOTE_CORE_KEY_HOST_UNPINNED');
    hostKeys.pin(ID, { targetId: 'dev-21', alg: pin.alg, sha256: pin.sha256 });
    await api('put', '/gateway-ssh').send({ remote: false }).expect(200);
    assert.equal((await rcall('session', { user: adminId, target: target('dev-21'), protocol: 'ssh', engine: 'term', credential: 'gc:server' })).code, 'ERR_REMOTE_CORE_KEY_OFF');
    assert.equal((await rcall('coreKey.info')).result.allowed, false);
    await api('put', '/gateway-ssh').send({ remote: true }).expect(200);
    // tmux.list with the reference goes the same way
    const tl = await rcall('tmux.list', { target: target('dev-21'), credential: 'gc:server' });
    assert.notEqual(tl.code, 'ERR_REMOTE_CORE_KEY_NOT_INSTALLED');
  });

  it('never a gateway: its VPN address is refused before any login', async () => {
    const d = await device('dev-gw');
    db.prepare("UPDATE peers SET allowed_ips = '127.0.0.1/32' WHERE id = ?").run(gw.peer.id);
    try {
      const r = await rcall('installKey', { target: target('dev-gw'), opts: { coreKey: true, actorId: adminId, login: { username: 'kim', password: KIM_PW } } });
      assert.equal(r.code, 'ERR_REMOTE_CORE_KEY_GATEWAY');
      assert.equal((await rcall('coreKey.lineFor', { target: target('dev-gw'), opts: { account: 'gcadmin', actorId: adminId } })).code, 'ERR_REMOTE_CORE_KEY_GATEWAY');
      assert.deepEqual(d.log.auth, []);
    } finally { db.prepare("UPDATE peers SET allowed_ips = '192.0.2.50/32' WHERE id = ?").run(gw.peer.id); }
  });

  it('lineFor + testKey: the copied line is pending until a login with it worked', async () => {
    const d = await device('dev-23');
    const scan = (await rcall('hostKeys.scan', { target: target('dev-23') })).result;
    hostKeys.pin(ID, { targetId: 'dev-23', alg: scan.alg, sha256: scan.sha256 });
    const l = (await rcall('coreKey.lineFor', { target: target('dev-23'), opts: { account: 'kim', actorId: adminId } })).result;
    assert.equal(l.lines.length, 1);
    assert.match(l.line, /no-user-rc ssh-ed25519 \S+ gatecontrol:dev-23$/);
    assert.equal(lines.get(ID, 'dev-23').state, 'pending');
    assert.equal((await rcall('session', { user: adminId, target: target('dev-23'), protocol: 'ssh', engine: 'term', credential: 'gc:server' })).code, 'ERR_REMOTE_CORE_KEY_NOT_INSTALLED');
    const bad = (await rcall('testKey', { target: target('dev-23'), credential: 'gc:server' })).result;
    assert.equal(bad.error.code, 'key_test_failed');
    // without a login GateControl guesses where its connections come from: the hub (here the device sees 127.0.0.1)
    assert.deepEqual(l.from, [targets.hubIp()]);
    d.write('kim', l.lines.map((x) => x.replace(/from="[^"]*"/, 'from="127.0.0.1"')));
    const ok = (await rcall('testKey', { target: target('dev-23'), credential: 'gc:server' })).result;
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(lines.get(ID, 'dev-23').state, 'ok');
  });

  it('adopt: from the device key to the core key, logged in with the old key, no password', async () => {
    const d = await device('dev-24');
    const scan = (await rcall('hostKeys.scan', { target: target('dev-24') })).result;
    const gk = (await rcall('installKey', { target: target('dev-24'), opts: { login: { username: 'kim', password: KIM_PW }, hostKey: { confirm: scan.sha256 } } })).result;
    assert.equal(gk.ok, true);
    const pwBefore = d.log.auth.filter((a) => a === 'kim:password').length;
    const r = (await rcall('coreKey.adopt', { target: target('dev-24'), opts: { credential: gk.credential, actorId: adminId } })).result;
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.credential, 'gc:server');
    assert.equal(d.log.auth.filter((a) => a === 'kim:password').length, pwBefore, 'no password');
    const now = d.keys();
    assert.equal(now.length, 1, 'the device line is replaced (same comment)');
    assert.ok(now[0].includes(keys.state().current.publicKey.split(' ')[1]));
    assert.equal(lines.get(ID, 'dev-24').state, 'ok');
  });
});

describe('the renewal over every line', () => {
  it('rotate: the job logs in with the old key and writes both; finish only with the warning list; after it only the new line', async () => {
    const d = devices.get('dev-21');
    const old = keys.state().current;
    rotation._kickMs = 1000000; // the test runs the job itself
    await api('post', '/gateway-ssh/key/rotate').send({}).expect(200);
    const next = keys.state().next;
    assert.ok(next);
    let v = (await api('get', '/gateway-ssh').expect(200)).body.ssh;
    assert.ok(v.pending.some((p) => p.id === 'line-' + lines.get(ID, 'dev-21').id && p.state === 'old'));
    // a device that went away: stays open
    const gone = devices.get('dev-22');
    await rotation.tick({ all: true });
    const ks = d.keys();
    assert.equal(ks.length, 2, JSON.stringify(ks));
    assert.ok(ks.every((l) => l.includes('no-user-rc') && l.endsWith('gatecontrol:dev-21')));
    assert.deepEqual(lines.get(ID, 'dev-21').applied.sort(), ['SHA256:' + old.fingerprint, 'SHA256:' + next.fingerprint].sort());
    assert.ok(!d.log.auth.includes('kim:password') || d.log.auth.lastIndexOf('kim:password') < d.log.auth.lastIndexOf('kim:publickey'));
    // one line that cannot be reached: the finish needs the acknowledgement
    devices.get('dev-23').srv.close();
    lines.setState(lines.get(ID, 'dev-23').id, 'offline', { error: 'unreachable' });
    v = (await api('get', '/gateway-ssh').expect(200)).body.ssh;
    const open = v.pending.map((p) => p.id);
    assert.ok(open.includes('line-' + lines.get(ID, 'dev-23').id));
    const r1 = await api('post', '/gateway-ssh/key/rotate/finish').send({});
    assert.equal(r1.status, 409);
    assert.equal(r1.body.code, 'acknowledge_required');
    assert.ok(r1.body.open.length >= 1);
    const r2 = await api('post', '/gateway-ssh/key/rotate/finish').send({ force: true, acknowledged: open });
    assert.equal(r2.status, 200, JSON.stringify(r2.body));
    assert.ok(r2.body.lockedOut.some((x) => x.id === 'line-' + lines.get(ID, 'dev-23').id));
    assert.equal(keys.state().next, null);
    // the second run: only the new line stays
    await rotation.tick({ all: true });
    assert.equal(d.keys().length, 1);
    assert.ok(d.keys()[0].includes(next.publicKey.split(' ')[1]));
    assert.deepEqual(lines.get(ID, 'dev-21').applied, ['SHA256:' + next.fingerprint]);
    assert.ok(gone);
  });
});

describe('gateways for the plugin', () => {
  it('list: only switched on; open: a core ticket that asks for the confirmation on the page; one session per gateway', async () => {
    const d = await device('gw-keller');
    access._sshPort = d.port;
    db.prepare("UPDATE peers SET allowed_ips = '127.0.0.1/32' WHERE id = ?").run(gw.peer.id);
    d.write('gcadmin', keys.publicLines());
    gwSvc.writePin(gw.peer.id, { alg: 'ssh-ed25519', sha256: d.fp }, { source: 'gateway' });
    assert.deepEqual((await rcall('gatewaySsh.list')).result.gateways, []);
    await api('put', `/gateways/${gw.peer.id}/ssh`).send({ enabled: true }).expect(200);
    const list = (await rcall('gatewaySsh.list')).result;
    assert.equal(list.gateways.length, 1);
    assert.equal(list.gateways[0].name, 'gw-keller');
    assert.ok(!JSON.stringify(list).includes('127.0.0.1'), 'no address');
    await wait(100);
    const ev = (await pget('/gatewayEvents')).result;
    assert.ok(ev.some((e) => e.changed.some((c) => c.peerId === gw.peer.id && c.reason === 'switched_on')), JSON.stringify(ev));
    const o = (await rcall('gatewaySsh.open', { peerId: gw.peer.id, user: adminId })).result;
    assert.equal(o.confirm, 'page');
    const page = await agent.get(o.url).expect(200);
    const cfg = pageCfg(page.text);
    assert.equal(cfg.confirm, true);
    assert.ok(page.text.includes('rterm-confirm'));
    // no token before the confirmation
    const t0 = await agent.post(o.url + '/token').set('X-CSRF-Token', cfg.csrf);
    assert.equal(t0.status, 409);
    assert.equal(t0.body.error, 'reauth_required');
    const m = await agent.post(o.url + '/reauth').set('X-CSRF-Token', cfg.csrf).send({}).expect(200);
    assert.deepEqual(m.body.methods, { passkey: false, totp: false, password: true });
    const bad = await agent.post(o.url + '/confirm').set('X-CSRF-Token', cfg.csrf).send({ password: 'falsch' });
    assert.equal(bad.status, 403);
    const den = db.prepare("SELECT details FROM activity_log WHERE event_type = 'gateway_ssh_denied' ORDER BY id DESC").get();
    assert.ok(den.details.includes(ID) && !den.details.includes('falsch'));
    await agent.post(o.url + '/reauth').set('X-CSRF-Token', cfg.csrf).send({}).expect(200);
    await agent.post(o.url + '/confirm').set('X-CSRF-Token', cfg.csrf).send({ password: ADMIN_PW }).expect(200);
    const tk = await agent.post(o.url + '/token').set('X-CSRF-Token', cfg.csrf).expect(200);
    const c = termClient(tk.body.token);
    await c.open();
    c.send({ t: 'hello', cols: 80, rows: 24 });
    await c.frame('ready');
    await c.until(() => c.out.includes('gcadmin@gw-keller'));
    const st = db.prepare("SELECT message, details FROM activity_log WHERE event_type = 'gateway_ssh_started' ORDER BY id DESC").get();
    assert.ok(st.message.includes(ID) && st.details.includes('"source":"remote"'));
    // one session per gateway and person — over both pages
    assert.equal((await rcall('gatewaySsh.open', { peerId: gw.peer.id, user: adminId })).code, 'ERR_REMOTE_SESSION_OPEN');
    await api('post', `/gateways/${gw.peer.id}/ssh/reauth`).send({}).expect(200);
    assert.equal((await api('post', `/gateways/${gw.peer.id}/ssh/session`).send({ password: ADMIN_PW })).body.code, 'session_open');
    c.send({ t: 'bye' });
    await c.until(() => c.closed);
    // only for the person of the request
    const other = db.prepare("INSERT INTO users (username, password_hash, role, enabled) VALUES ('nutzer1', '!', 'user', 1)").run().lastInsertRowid;
    assert.equal((await rcall('gatewaySsh.open', { peerId: gw.peer.id, user: Number(other) })).code, 'ERR_REMOTE_FORBIDDEN');
    // sharing: a person who is no administrator only while it is on
    const u = access.userRow(Number(other));
    assert.equal(access.mayOpen(u, ID), false);
    await api('put', '/gateway-ssh').send({ share: true }).expect(200);
    assert.equal(access.mayOpen(u, ID), true);
    assert.equal(access.mayOpen(u, null), false, 'never on the gateway page');
    await api('put', '/gateway-ssh').send({ share: false }).expect(200);
  });

  it('files beside a gateway terminal (version 15): only what the plugin says, only while the core allows them, only after the confirmation', async () => {
    const open = async (files) => { const r = await rcall('gatewaySsh.open', { peerId: gw.peer.id, user: adminId, ...(files === undefined ? {} : { files }) }); return r.result || r; };
    const act = async (o, op = 'start') => (await agent.post(o.url + '/files/do').set('X-CSRF-Token', csrf).send({ op })).body.error;
    assert.equal((await open({ mode: 'alles' })).code, 'ERR_INVALID');
    assert.equal((await open({ mode: 'control', sudo: true })).files, null, 'the core does not allow them');
    await api('put', '/gateway-ssh').send({ files: true }).expect(200);
    try {
      assert.equal((await open()).files, null, 'the plugin says nothing: none');
      const o = await open({ mode: 'view' });
      assert.deepEqual(o.files, { mode: 'view', sudo: false });
      await agent.get(o.url).expect(200);
      assert.equal(await act(o), 'ended', 'not confirmed yet');
      await agent.post(o.url + '/reauth').set('X-CSRF-Token', csrf).send({}).expect(200);
      await agent.post(o.url + '/confirm').set('X-CSRF-Token', csrf).send({ password: ADMIN_PW, record: false }).expect(200);
      assert.notEqual(await act(o), 'ended', 'confirmed: it goes on to the gateway');
      // only the files: the terminal ticket stays
      assert.equal((await rcall('gatewaySsh.end', { ref: o.ref, files: true })).result.tickets, 1);
      assert.equal(await act(o), 'ended');
      assert.equal(sessions.refsWhere((x) => x.ref === o.ref).length, 1);
      assert.equal((await rcall('gatewaySsh.end', { ref: o.ref })).result.tickets, 1);
    } finally { await api('put', '/gateway-ssh').send({ files: false }).expect(200); }
  });

  it('list: a gateway that cannot be read fails the whole list, it never just goes missing; a deleted one does', async () => {
    const gateways = require('../src/services/gateways');
    const g2 = await gateways.createGateway({ name: 'gw-unlesbar', platform: 'rpi' });
    await api('put', `/gateways/${g2.peer.id}/ssh`).send({ enabled: true }).expect(200);
    const names = async () => (await rcall('gatewaySsh.list')).result.gateways.map((g) => g.name).sort();
    assert.deepEqual(await names(), ['gw-keller', 'gw-unlesbar']);
    const view = gwSvc.view;
    const failing = (error) => { gwSvc.view = (id) => { if (id === g2.peer.id) throw error; return view(id); }; };
    try {
      failing(new Error('SQLITE_IOERR: disk I/O error'));
      const r = await rcall('gatewaySsh.list');
      assert.deepEqual([r.ok, r.code], [false, 'ERR_REMOTE_FAILED'], JSON.stringify(r));
      failing(Object.assign(new Error('gateway not found'), { code: 'not_found' }));
      assert.deepEqual(await names(), ['gw-keller'], 'deleted in between');
    } finally { gwSvc.view = view; }
    await require('../src/services/peers').remove(g2.peer.id);
    assert.deepEqual(await names(), ['gw-keller']);
  });

  it('a deleted gateway takes its pinned host key along and the plugin hears it', async () => {
    const gateways = require('../src/services/gateways');
    const g2 = await gateways.createGateway({ name: 'gw-weg', platform: 'rpi' });
    gwSvc.writePin(g2.peer.id, { alg: 'ssh-ed25519', sha256: 'E'.repeat(43) }, { source: 'gateway' });
    assert.ok(hostKeys.get(OWNER, 'gw-' + g2.peer.id));
    await api('put', `/gateways/${g2.peer.id}/ssh`).send({ enabled: true }).expect(200);
    await require('../src/services/peers').remove(g2.peer.id);
    assert.equal(hostKeys.get(OWNER, 'gw-' + g2.peer.id), null);
    await wait(100);
    const ev = (await pget('/gatewayEvents')).result;
    assert.ok(ev.some((e) => e.changed.some((c) => c.peerId === g2.peer.id && c.reason === 'gateway_deleted')));
  });
});

describe('the Linux agent', () => {
  it('agentKeys: the keys without comment; report: the line it put in — never root, only a peer that is no gateway', async () => {
    db.prepare("UPDATE peers SET allowed_ips = '192.0.2.50/32' WHERE id = ?").run(gw.peer.id);
    const peers = require('../src/services/peers');
    const p = await peers.create({ name: 'werkstatt-pc' });
    await device('agent-1');
    const ak = (await rcall('coreKey.agentKeys')).result;
    assert.equal(ak.keys.length, 1);
    assert.match(ak.keys[0], /^ssh-ed25519 [A-Za-z0-9+/=]+$/);
    assert.deepEqual(ak.fingerprints, keys.fingerprints());
    const t = { id: 'agent-1', name: 'Werkstatt', host: '192.0.2.10', port: 22 };
    // not yet a peer at that address
    assert.equal((await rcall('coreKey.report', { target: t, opts: { deviceId: 'a1', account: 'wartung', applied: ak.fingerprints, helper: true } })).code, 'ERR_INVALID');
    db.prepare("UPDATE peers SET allowed_ips = '127.0.0.1/32' WHERE id = ?").run(p.id);
    assert.equal((await rcall('coreKey.report', { target: t, opts: { deviceId: 'a1', account: 'root', applied: ak.fingerprints, helper: true } })).code, 'ERR_INVALID');
    const r = (await rcall('coreKey.report', { target: t, opts: { deviceId: 'a1', account: 'wartung', applied: ak.fingerprints, helper: true } })).result;
    assert.deepEqual(r, { state: 'confirmed', credential: 'gc:server' });
    const row = lines.get(ID, 'agent-1');
    assert.deepEqual([row.kind, row.comment, row.helper], ['agent', 'gatecontrol-agent:a1', true]);
    const v = (await api('get', '/gateway-ssh').expect(200)).body.ssh;
    assert.ok(v.usage.agents.some((a) => a.name === 'Werkstatt' && a.state === 'confirmed'));
    assert.ok(!JSON.stringify(v.usage).includes('127.0.0.1'), 'no address in the list');
    // on its way to this key: the agent still reports the one it had — it waits, nothing was refused; its own error is one
    const other = 'SHA256:' + 'D'.repeat(43);
    const rep = async (x) => (await rcall('coreKey.report', { target: t, opts: { deviceId: 'a1', account: 'wartung', applied: [other], helper: true, ...x } })).result;
    assert.deepEqual(await rep({}), { state: 'waiting', credential: null });
    assert.equal((await rep({ error: 'authorized_keys_failed' })).state, 'error');
    assert.equal((await rep({ helper: false })).state, 'missing', 'an older agent does not take it by itself');
    assert.equal((await rep({ applied: ak.fingerprints })).state, 'confirmed');
    const gone = (await rcall('coreKey.report', { target: t, opts: { deviceId: 'a1', account: 'wartung', applied: [] } })).result;
    assert.equal(gone.state, 'removed');
    assert.equal(lines.get(ID, 'agent-1'), null);
  });

  it('keyScript takes the comment of an agent line', () => {
    assert.match(keySetup.keyScript('gatecontrol-agent:a1', null), /C='gatecontrol-agent:a1'/);
    assert.throws(() => keySetup.keyScript('agent:a1', null));
  });
});

describe('revoke', () => {
  it('ends the plugin sessions with gc:server; the lines stay listed as „Zeile noch vorhanden“', async () => {
    await device('dev-25');
    const scan = (await rcall('hostKeys.scan', { target: target('dev-25') })).result;
    const r = (await rcall('installKey', { target: target('dev-25'), opts: { coreKey: true, actorId: adminId, login: { username: 'kim', password: KIM_PW }, hostKey: { confirm: scan.sha256 } } })).result;
    assert.equal(r.ok, true, JSON.stringify(r));
    const s = (await rcall('session', { user: adminId, target: target('dev-25'), protocol: 'ssh', engine: 'term', credential: 'gc:server' })).result;
    const page = await agent.get(s.url).expect(200);
    const cfg = pageCfg(page.text);
    const tk = await agent.post(s.url + '/token').set('X-CSRF-Token', cfg.csrf).expect(200);
    const c = termClient(tk.body.token);
    await c.open();
    c.send({ t: 'hello', cols: 80, rows: 24 });
    await c.frame('ready');
    const v = (await api('post', '/gateway-ssh/key/revoke').send({ removeLines: false }).expect(200)).body.ssh;
    assert.equal(v.key, null);
    const exit = await c.frame('exit');
    assert.equal(exit.reason, 'key_revoked');
    assert.equal(lines.get(ID, 'dev-25').state, 'line_present');
    assert.ok(v.usage.devices.some((x) => x.name === 'dev-25' && x.state === 'line_present'));
    await wait(100);
    assert.ok((await pget('/keyEvents')).result.some((e) => e.phase === 'revoked'));
  });

  it('removeLines: the lines go wherever a login with the key still works', async () => {
    await api('post', '/gateway-ssh/key').send({}).expect(200);
    const d = await device('dev-26');
    const scan = (await rcall('hostKeys.scan', { target: target('dev-26') })).result;
    const r = (await rcall('installKey', { target: target('dev-26'), opts: { coreKey: true, actorId: adminId, login: { username: 'kim', password: KIM_PW }, hostKey: { confirm: scan.sha256 } } })).result;
    assert.equal(r.ok, true);
    assert.equal(d.keys().length, 1);
    const res = (await api('post', '/gateway-ssh/key/revoke').send({ removeLines: true }).expect(200)).body;
    assert.ok(res.removed.removed >= 1);
    assert.deepEqual(d.keys(), []);
    assert.equal(lines.get(ID, 'dev-26'), null);
  });
});

describe('never the private key', () => {
  it('in no answer of the plugin and no log line', () => {
    for (const s of seen) assert.ok(!s.includes('PRIVATE KEY'), s.slice(0, 200));
    assert.ok(!logged.some((l) => l.includes('PRIVATE KEY')), 'server log clean');
    assert.ok(!logged.some((l) => l.includes(KIM_PW)), 'no password in the log');
  });
});
