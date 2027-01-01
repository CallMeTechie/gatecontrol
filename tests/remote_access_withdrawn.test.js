'use strict';

// Access withdrawn → open remote sessions end at once (services/remote/revoke.js, sessions.endWhere): a disabled or
// deleted person, another role, a login ended by somebody else, a new password, a revoked app token, a blocked VPN
// device. Real terminals (gc-term.v1 to an ssh2 server) and a real screen relay; guacd and the gateway terminal through
// their registered close. Every case has a second person whose session must stay open.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const supertest = require('supertest');
const argon2 = require('argon2');
const WebSocket = require('ws');
const { Server: SshServer } = require('ssh2');
const { remotePackage } = require('./helpers/plugins');
const { setup, teardown, getCsrf } = require('./helpers/setup');

const ID = 'gatecontrol-remote';
const LOGIN = 'Mia!Muster12345';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let app, agent, csrf, plugins, db, H, sessions, targets, server, port, ssh, cred, hash, origEndpoint, stays, adminId;

const api = (method, p, body) => agent[method]('/api/v1' + p).set('X-CSRF-Token', csrf).send(body || {});
const call = async (name, args = {}) => (await api('post', `/plugins/${ID}/api/call`, { api: name, args }).expect(200)).body;

function pageCfg(html, id) {
  const m = html.match(new RegExp(`id="${id}"[^>]*>([^<]+)<`));
  return JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&#34;/g, '"').replace(/&amp;/g, '&'));
}

function socket(path, protocol, token) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, [protocol, 'token.' + token]);
  const c = { ws, frames: [], out: '', media: 0, closed: false, status: null };
  ws.on('message', (d, bin) => { if (bin) { c.out += d; c.media++; } else c.frames.push(JSON.parse(String(d))); });
  ws.on('close', () => { c.closed = true; });
  ws.on('error', () => { c.closed = true; });
  ws.on('unexpected-response', (q, r) => { c.status = r.statusCode; c.closed = true; });
  c.send = (o) => ws.send(JSON.stringify(o));
  c.until = async (fn, ms = 5000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = fn(); if (v) return v; await wait(15); } throw new Error('timeout ' + JSON.stringify(c.frames)); };
  c.frame = (t) => c.until(() => c.frames.find((f) => f.t === t));
  c.opened = () => c.until(() => ws.readyState === 1 || c.closed);
  return c;
}

async function person(name, { role = 'user' } = {}) {
  const id = H.makeUser(name, { role });
  db.prepare('UPDATE users SET password_hash = ?, self_service_enabled = ? WHERE id = ?').run(hash, role === 'user' ? 1 : 0, id);
  const username = db.prepare('SELECT username FROM users WHERE id = ?').get(id).username;
  return { id, username, dev: H.makeDevice(id, { name: name + '-app', platform: 'windows' }) };
}

async function login(username, password = LOGIN) {
  const a = supertest.agent(app);
  const m = (await a.get('/login')).text.match(/name="_csrf"\s+value="([^"]+)"/);
  await a.post('/login').type('form').send({ username, password, _csrf: m[1] }).expect(302);
  return a;
}

const ticket = async (userId, target = { id: 'srv', host: '10.8.0.250', port: 22 }) => {
  const r = await call('session', { user: userId, protocol: 'ssh', engine: 'term', target, credential: cred });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.result.ref;
};
const appToken = (raw, ref, kind = 'term') => supertest(app).post(`/api/v1/client/remote/${kind}-token`).set('X-API-Token', raw).set('X-Client-Platform', 'windows').send({ ref });
async function webToken(a, ref) {
  const page = await a.get('/remote/session/' + ref);
  if (page.status !== 200) return page;
  return a.post(`/remote/session/${ref}/token`).set('X-CSRF-Token', pageCfg(page.text, 'rterm-cfg').csrf);
}

/** An open terminal of a person: in the app (default) or in the browser `web`. */
async function terminal(p, { web = null, target } = {}) {
  const ref = await ticket(p.id, target);
  const t = web ? await webToken(web, ref) : await appToken(p.dev.raw, ref);
  assert.equal(t.status, 200, JSON.stringify(t.body));
  const c = socket('/api/v1/remote/ssh-tunnel', 'gc-term.v1', t.body.token);
  await c.opened();
  c.send({ t: 'hello', cols: 80, rows: 24 });
  await c.until(() => c.frames.find((f) => f.t === 'ready' || f.t === 'hostkey'));
  if (!c.frames.some((f) => f.t === 'ready')) c.send({ t: 'trust' });
  await c.frame('ready');
  c.ref = ref;
  c.alive = async () => {
    if (c.closed) return false;
    const n = c.out.length;
    c.ws.send(Buffer.from('id\n'));
    try { return await c.until(() => c.out.length > n, 1500); } catch { return false; }
  };
  c.endsWith = async (reason) => { assert.equal((await c.frame('exit')).reason, reason); await c.until(() => c.closed); assert.equal(sessions._ticketForTest(ref), null, 'no reconnect'); };
  assert.equal(await c.alive(), true);
  return c;
}

async function csrfOf(a, path = '/profile') {
  const { text } = await a.get(path);
  return (text.match(/name="csrf-token"\s+content="([^"]+)"/) || text.match(/csrf[^"]*"\s*(?:value|content)="([^"]+)"/i))[1];
}

const lastLog = () => JSON.parse(db.prepare("SELECT details FROM activity_log WHERE event_type = 'remote_access_ended' ORDER BY id DESC LIMIT 1").get().details);

before(async () => {
  ({ app, agent } = await setup());
  csrf = getCsrf();
  hash = await argon2.hash(LOGIN);
  plugins = require('../src/services/plugins');
  db = require('../src/db/connection').getDb();
  H = require('./helpers/notify');
  Object.assign(require('../config/default').guac, { maxGlobal: 100, maxPerUser: 100, maxPerRoute: 100 });
  sessions = require('../src/services/remote/sessions');
  targets = require('../src/services/remote/targets');
  adminId = db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id;
  ssh = new SshServer({ hostKeys: [require('../src/services/remote/sshkeys').generateEd25519('d').privateKey] }, (c) => {
    c.on('authentication', (x) => (x.method === 'password' ? x.accept() : x.reject(['password'])));
    c.on('error', () => {});
    c.on('ready', () => c.on('session', (accept) => {
      const s = accept();
      s.on('pty', (ok) => ok && ok());
      s.on('shell', (ok) => { const ch = ok(); ch.write('$ '); ch.on('data', (d) => ch.write('> ' + d)); });
    }));
  });
  await new Promise((r) => ssh.listen(0, '127.0.0.1', r));
  origEndpoint = targets.endpoint;
  targets.endpoint = async () => ({ host: '127.0.0.1', port: ssh.address().port, gatewayPeerId: null, lanHost: null, lanPort: null, listener: null });
  server = http.createServer(app);
  require('../src/tunnel/termTunnel').attachTermTunnel(server);
  require('../src/tunnel/screenTunnel').attachScreenTunnel(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  const i = await agent.post('/api/v1/plugins/inspect').set('X-CSRF-Token', csrf).set('Content-Type', 'application/octet-stream').send(remotePackage()).expect(200);
  await api('post', '/plugins/install', { token: i.body.token, accept: true }).expect(200);
  for (let n = 0; n < 50; n++) { const r = await agent.get(`/api/v1/plugins/${ID}/api/has`); if (r.status === 200 && r.body.version) break; await wait(100); }
  cred = (await call('vault.put', { username: 'ops', password: 'x' })).result.handle;
  stays = await terminal(await person('stays'));
});

after(async () => {
  targets.endpoint = origEndpoint;
  try { require('../src/services/remote/screen')._resetForTest(); } catch { /* not loaded */ }
  ssh.close();
  server.close();
  server.closeAllConnections();
  await plugins.stop();
  teardown();
});

describe('a person loses the access: their open terminals end, others stay', () => {
  const cases = [
    ['disabled', (p) => api('put', `/users/${p.id}/toggle`), 'user_disabled'],
    ['deleted', (p) => api('delete', `/users/${p.id}`), 'user_deleted'],
  ];
  for (const [name, act, cause] of cases) {
    it(`${name}: browser, app and tickets nobody opened yet`, async () => {
      const p = await person('gone');
      const web = await terminal(p, { web: await login(p.username) });
      const inApp = await terminal(p);
      const unused = await ticket(p.id);
      assert.equal((await act(p)).status, 200);
      await web.endsWith('access_revoked');
      await inApp.endsWith('access_revoked');
      assert.equal(sessions._ticketForTest(unused), null);
      assert.deepEqual(lastLog(), { cause, reason: 'access_revoked', sessions: 2, userIds: [p.id], userId: p.id });
      assert.equal(await stays.alive(), true);
    });
  }

  it('another role', async () => {
    const p = await person('chief', { role: 'admin' });
    const t = await terminal(p, { web: await login(p.username) });
    assert.equal((await api('post', `/users/${p.id}/role`, { role: 'user', confirm: { password: 'TestPass123!' } })).status, 200);
    await t.endsWith('access_revoked');
    assert.equal(lastLog().cause, 'role_changed');
    assert.equal(await stays.alive(), true);
  });

  it('disabled by the company directory', async () => {
    const p = await person('directory');
    const t = await terminal(p);
    assert.equal(require('../src/services/users').setDirectoryEnabled(p.id, false, { directoryName: 'Firma' }), true);
    await t.endsWith('access_revoked');
    assert.equal(await stays.alive(), true);
  });
});

describe('logins ended by somebody else', () => {
  it('"Alle abmelden" ends what the browsers opened; the app stays signed in and keeps its terminal', async () => {
    const p = await person('signout');
    const web = await terminal(p, { web: await login(p.username) });
    const inApp = await terminal(p);
    assert.equal((await api('delete', `/users/${p.id}/sessions`)).body.removed, 1);
    await web.endsWith('access_revoked');
    assert.equal(await inApp.alive(), true);
    assert.equal(await stays.alive(), true);
  });

  it('one login signed out: only its terminal', async () => {
    const p = await person('onelogin');
    const first = await terminal(p, { web: await login(p.username) });
    const old = (await api('get', `/users/${p.id}/sessions`)).body.sessions[0].ref;
    const second = await terminal(p, { web: await login(p.username) });
    await api('delete', `/users/${p.id}/sessions/${old}`).expect(200);
    await first.endsWith('access_revoked');
    assert.equal(await second.alive(), true);
  });

  it('a new password set by an administrator', async () => {
    const p = await person('reset');
    const t = await terminal(p, { web: await login(p.username) });
    assert.equal((await api('post', `/users/${p.id}/password`, { password: 'Neu!Muster12345', confirm: { password: 'TestPass123!' } })).status, 200);
    await t.endsWith('access_revoked');
    assert.equal(await stays.alive(), true);
  });

  it('the own password: the login that changes it keeps its terminal, the others end', async () => {
    const p = await person('own', { role: 'admin' });
    const here = await login(p.username);
    const mine = await terminal(p, { web: here });
    const other = await terminal(p, { web: await login(p.username) });
    const token = await csrfOf(here);
    const r = await here.put('/api/v1/settings/password').set('X-CSRF-Token', token).send({ current_password: LOGIN, new_password: 'Neu!Muster12345' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await other.endsWith('access_revoked');
    assert.equal(await mine.alive(), true);
  });

  it('signing out ends what this login opened, tickets included; another login and the app keep theirs', async () => {
    const p = await person('signs-out');
    const here = await login(p.username);
    const mine = await terminal(p, { web: here });
    const there = await terminal(p, { web: await login(p.username) });
    const inApp = await terminal(p);
    // a ticket the plugin made in a request of this login, not opened yet — and one of a request of the app
    const context = require('../src/services/plugins/personContext');
    const { originOf } = require('../src/services/userSessions');
    const sid = db.prepare("SELECT sid FROM sessions WHERE json_extract(data, '$.userId') = ? ORDER BY rowid LIMIT 1").get(p.id).sid;
    const unused = await context.run(ID, p.id, true, () => ticket(p.id), originOf(sid));
    const ofApp = await context.run(ID, p.id, true, () => ticket(p.id), 'app:' + p.dev.tokenId);
    assert.equal(JSON.stringify(sessions._ticketForTest(mine.ref)).includes(sid), false, 'never the session id');
    await here.post('/logout').set('X-CSRF-Token', await csrfOf(here)).expect(302);
    await mine.endsWith('signed_out');
    assert.equal(sessions._ticketForTest(unused), null);
    assert.ok(sessions._ticketForTest(ofApp));
    assert.equal(await there.alive() && await inApp.alive() && await stays.alive(), true);
    assert.equal(lastLog().cause, 'own_sign_out');
  });

  it('leaving the portal is signing out too', async () => {
    const p = await person('portal');
    const here = await login(p.username);
    const mine = await terminal(p, { web: here });
    await here.post('/portal/switch').set('X-CSRF-Token', await csrfOf(here)).expect(302);
    await mine.endsWith('signed_out');
    assert.equal(await stays.alive(), true);
  });

  it('the plugin routes tell the ticket which login asked', async () => {
    const context = require('../src/services/plugins/personContext');
    const { ref } = (await call('session', { user: adminId, protocol: 'ssh', engine: 'term', target: { id: 'srv', host: '10.8.0.250', port: 22 }, credential: cred })).result;
    const origins = sessions._ticketForTest(ref).origins;
    assert.equal(origins.length, 1);
    assert.match(origins[0], /^web:[0-9a-f]{64}$/);
    assert.deepEqual(context.origins(ID, adminId), [], 'gone with the request');
  });

  it('a login that ran out ends no open terminal', async () => {
    const p = await person('logout');
    const t = await terminal(p, { web: await login(p.username) });
    db.prepare("DELETE FROM sessions WHERE json_extract(data, '$.userId') = ?").run(p.id); // what running out leaves behind
    assert.equal(require('../src/services/remote/revoke').check(), 0);
    assert.equal(await t.alive(), true);
  });
});

describe('an app token and a VPN device', () => {
  it('a revoked token ends what this app opened, not the terminal of the other device', async () => {
    const p = await person('token');
    const t = await terminal(p);
    const other = await terminal({ id: p.id, dev: H.makeDevice(p.id, { name: 'second' }) });
    await api('delete', `/tokens/${p.dev.tokenId}`).expect(200);
    await t.endsWith('access_revoked');
    assert.equal(lastLog().cause, 'token_revoked');
    assert.equal(await other.alive(), true);
  });

  for (const [name, act] of [
    ['disabled', (id) => api('put', `/peers/${id}/toggle`)],
    ['disabled in its form', (id) => api('put', `/peers/${id}`, { enabled: false })],
    ['disabled with others', (id) => api('post', '/peers/batch', { action: 'disable', ids: [id] })],
    ['deleted', (id) => api('delete', `/peers/${id}`)],
  ]) {
    it(`the target ${name}: everybody's sessions to it, also tickets nobody opened yet`, async () => {
      const box = H.makeDevice(null, { name: 'server' });
      const target = { id: 'box-' + box.peerId, host: box.ip, port: 22 };
      const p = await person('totarget');
      const t = await terminal(p, { target });
      const elsewhere = await terminal(p);
      const unused = await ticket(p.id, target);
      const r = await act(box.peerId);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      await t.endsWith('device_blocked');
      assert.equal(sessions._ticketForTest(unused), null);
      assert.equal(await elsewhere.alive(), true);
    });
  }

  it('the device a person is connected with', async () => {
    const p = await person('own-device');
    const t = await terminal(p);
    await api('put', `/peers/${p.dev.peerId}/toggle`).expect(200);
    await t.endsWith('device_blocked');
    assert.equal(await stays.alive(), true);
  });
});

describe('the screen relay: the watching and the sharing side', () => {
  async function relay() {
    const owner = await person('shares');
    const helper = await person('watches');
    const t = (await call('screen', { viewer: helper.id, sender: { user: owner.id, device: owner.dev.tokenId }, target: { id: 'phone' }, mode: 'control' })).result;
    const s = socket('/api/v1/remote/screen-relay', 'gc-screen.v1', (await appToken(owner.dev.raw, t.senderRef, 'screen')).body.token);
    await s.opened();
    s.send({ t: 'hello', role: 'sender', width: 720, height: 1280, fps: 15, scope: 'display', control: true, app: { platform: 'android', version: '1' } });
    await s.frame('ready');
    return { owner, helper, t, s, async watch() {
      const v = socket('/api/v1/remote/screen-relay', 'gc-screen.v1', (await appToken(helper.dev.raw, t.ref, 'screen')).body.token);
      await v.opened();
      v.send({ t: 'hello', role: 'viewer', codecs: ['avc1'] });
      await v.frame('ready');
      return v;
    } };
  }
  for (const [name, act, reason] of [
    ['the watching person disabled', (r) => api('put', `/users/${r.helper.id}/toggle`), 'access_revoked'],
    ['the sharing person disabled', (r) => api('put', `/users/${r.owner.id}/toggle`), 'access_revoked'],
    ['the app token of the watching person', (r) => api('delete', `/tokens/${r.helper.dev.tokenId}`), 'access_revoked'],
    ['the app token of the phone', (r) => api('delete', `/tokens/${r.owner.dev.tokenId}`), 'access_revoked'],
    ['the VPN device of the phone', (r) => api('put', `/peers/${r.owner.dev.peerId}/toggle`), 'device_blocked'],
  ]) {
    it(name, async () => {
      const r = await relay();
      const v = await r.watch();
      const other = await relay();
      assert.equal((await act(r)).status, 200);
      for (const side of [r.s, v]) { assert.equal((await side.frame('end')).reason, reason); await side.until(() => side.closed); }
      assert.equal(sessions._ticketForTest(r.t.ref), null);
      assert.equal(sessions.claimSender(r.t.senderRef, r.owner.id, r.owner.dev.tokenId), null, 'the phone cannot come back either');
      assert.equal(other.s.closed, false);
      other.s.ws.close();
    });
  }
  it('also while only the phone is there', async () => {
    const r = await relay();
    await api('put', `/users/${r.helper.id}/toggle`).expect(200);
    assert.equal((await r.s.frame('end')).reason, 'access_revoked');
  });
});

describe('guacd and the terminal of a gateway', () => {
  it('both close with the person; the guacd token made before opens nothing', async () => {
    const p = await person('desk', { role: 'admin' });
    const { ref } = (await call('session', { user: p.id, protocol: 'rdp', target: { id: 'pc', host: '10.8.0.251', port: 3389 } })).result;
    const web = await login(p.username);
    const page = await web.get('/remote/session/' + ref).expect(200);
    const m = await web.post(`/remote/session/${ref}/token`).set('X-CSRF-Token', pageCfg(page.text, 'rdp-session-cfg').csrf).expect(200);
    const { connection } = require('../src/services/guacToken').verifyAndConsume(m.body.token);
    assert.equal(sessions.admitTunnel(connection).ok, true);
    const closed = [];
    sessions.opened(connection, { close: (why) => closed.push('rdp ' + why) });
    const gw = sessions.createCore({ owner: 'core:gateway-ssh', user: p.id, target: { id: 'gw-1', name: 'Pi' }, core: { host: '10.8.0.2', port: 22, username: 'gc', peerId: 1 } });
    sessions.opened({ remoteRef: gw.ref, remotePlugin: 'core:gateway-ssh', remoteTarget: 'gw-1', remoteUser: p.id, protocol: 'ssh' }, { engine: 'term', close: (why) => closed.push('gw ' + why) });
    await api('put', `/users/${p.id}/toggle`).expect(200);
    assert.deepEqual(closed.sort(), ['gw access_revoked', 'rdp access_revoked']);
    assert.deepEqual(sessions.admitTunnel(connection), { ok: false, reason: 'ticket_gone' });
    assert.throws(() => sessions.opened(connection, {}), /gone/, 'ended between the admission and the start');
  });
});

describe('still allowed? — before a token, before a connection, every 30 s', () => {
  // the rows change behind the services' back: only the checks can see it
  it('no token and no connection for a person who is disabled or a token that is gone', async () => {
    const p = await person('late');
    const ref = await ticket(p.id);
    const tok = (await appToken(p.dev.raw, ref)).body.token;
    const t = sessions._ticketForTest(ref);
    db.prepare('DELETE FROM api_tokens WHERE id = ?').run(p.dev.tokenId);
    const c = socket('/api/v1/remote/ssh-tunnel', 'gc-term.v1', tok);
    await c.until(() => c.closed);
    assert.equal(c.status, 401);
    assert.equal(sessions._ticketForTest(ref), null);
    assert.deepEqual(await sessions.mint(t, { via: 'app' }), { ok: false, status: 404, code: 'not_found' });
  });

  it('the net ends an open terminal whose person or token is gone, or whose app has another owner now', async () => {
    const { check } = require('../src/services/remote/revoke');
    const [a, b, c] = [await person('net-a'), await person('net-b'), await person('net-c')];
    const open = [await terminal(a), await terminal(b), await terminal(c)];
    assert.equal(check(), 0);
    db.prepare('UPDATE users SET enabled = 0 WHERE id = ?').run(a.id);
    db.prepare('DELETE FROM api_tokens WHERE id = ?').run(b.dev.tokenId);
    db.prepare('UPDATE api_tokens SET user_id = ? WHERE id = ?').run(a.id, c.dev.tokenId);
    assert.equal(check(), 3);
    for (const t of open) await t.endsWith('access_revoked');
    assert.equal(await stays.alive(), true);
  });

  it('an open terminal outlives the 8 hours of its ticket (only reconnecting stops)', async () => {
    const p = await person('long');
    const t = await terminal(p);
    sessions._ticketForTest(t.ref).expiresAt = Date.now() - 1000;
    assert.equal(require('../src/services/remote/revoke').check(), 0);
    assert.equal(await t.alive(), true);
    assert.equal((await appToken(p.dev.raw, t.ref)).status, 404);
  });
});

describe('gc.remote.end, version 13', () => {
  it('sessionId ends the ticket too; user and target pick what ends; the reason reaches the page', async () => {
    const p = await person('plugin');
    const one = await terminal(p, { target: { id: 'one', host: '10.8.0.250', port: 22 } });
    const sid = (await call('sessions', { active: true, targetId: 'one' })).result[0].id;
    assert.deepEqual((await call('end', { sessionId: sid })).result, { ended: 1, tickets: 1 });
    await one.endsWith('ended_by_plugin');

    const q = await person('plugin2');
    const target = { id: 'two', host: '10.8.0.250', port: 22 };
    const [mine, elsewhere, foreign] = [await terminal(p, { target }), await terminal(p), await terminal(q, { target })];
    assert.deepEqual((await call('end', { user: p.id, target: 'two', reason: 'access_revoked' })).result, { ended: 1, tickets: 1 });
    await mine.endsWith('access_revoked');
    assert.equal(await elsewhere.alive() && await foreign.alive(), true);
    assert.deepEqual((await call('end', { target: 'two', reason: 'device_blocked' })).result, { ended: 1, tickets: 1 });
    await foreign.endsWith('device_blocked');
    assert.deepEqual((await call('end', { user: p.id })).result, { ended: 1, tickets: 1 });
    await elsewhere.endsWith('ended_by_plugin');
    for (const bad of [{}, { user: 'x' }, { user: p.id, reason: 'because' }]) assert.equal((await call('end', bad)).code, 'ERR_INVALID');
    assert.equal(await stays.alive(), true);
  });

  it('a plugin cannot end the terminal of a gateway', async () => {
    const gw = sessions.createCore({ owner: 'core:gateway-ssh', user: adminId, target: { id: 'gw-2', name: 'Pi' }, core: { host: '10.8.0.2', port: 22, username: 'gc', peerId: 2 } });
    assert.deepEqual((await call('end', { user: adminId, target: 'gw-2' })).result, { ended: 0, tickets: 0 });
    assert.ok(sessions._ticketForTest(gw.ref));
  });

  it('gatewaySsh.end, version 14: only the gateway terminals this plugin opened', async () => {
    const core = (via, target) => {
      const { ref } = sessions.createCore({ owner: 'core:gateway-ssh', user: adminId, target: { id: target }, core: { host: '10.8.0.2', port: 22, username: 'gc', peerId: 3, via } });
      const c = { ref, closed: null };
      sessions.opened({ remoteRef: ref, remotePlugin: 'core:gateway-ssh', remoteTarget: target, remoteUser: adminId, protocol: 'ssh' }, { engine: 'term', close: (why) => { c.closed = why; } });
      return c;
    };
    const [mine, page, foreign] = [core(ID, 'gw-3'), core(undefined, 'gw-4'), core('gatecontrol-other', 'gw-5')];
    for (const c of [page, foreign]) {
      assert.deepEqual((await call('gatewaySsh.end', { ref: c.ref, reason: 'access_revoked' })).result, { ended: 0, tickets: 0 });
      assert.equal(c.closed, null);
    }
    const own = await ticket(adminId);
    assert.deepEqual((await call('gatewaySsh.end', { ref: own })).result, { ended: 0, tickets: 0 }, 'an own ticket goes with gc.remote.end');
    for (const bad of [{}, { ref: 'x' }, { ref: mine.ref, reason: 'because' }]) assert.equal((await call('gatewaySsh.end', bad)).code, 'ERR_INVALID');
    assert.deepEqual((await call('gatewaySsh.end', { ref: mine.ref, reason: 'access_revoked' })).result, { ended: 1, tickets: 1 });
    assert.equal(mine.closed, 'access_revoked');
    assert.equal(sessions._ticketForTest(mine.ref), null, 'no reconnect');
  });

  it('the event of an end names the ticket, however the session ended', async () => {
    const p = await person('events');
    const events = async (ref) => (await agent.get(`/api/v1/plugins/${ID}/api/events`)).body.result.filter((e) => e.ref === ref).map((e) => e.phase);
    const until = async (ref, want) => { for (let i = 0; i < 60; i++) { if ((await events(ref)).length >= want.length) break; await wait(25); } assert.deepEqual(await events(ref), want); };
    const byPlugin = await terminal(p);
    await call('end', { ref: byPlugin.ref });
    await until(byPlugin.ref, ['start', 'end']);
    const bye = await terminal(p);
    bye.send({ t: 'bye' });
    await until(bye.ref, ['start', 'end']);
    const revoked = await terminal(p);
    await call('end', { ref: revoked.ref, reason: 'access_revoked' });
    await until(revoked.ref, ['start', 'abort']);
  });
});

describe('the old app API (/client/rdp): the ticket belongs to the app token', () => {
  async function desktop(p) {
    await api('post', `/plugins/${ID}/api/facade`, { answer: { guac: { target: { id: 'pc', host: '10.8.0.251', port: 3389 }, protocol: 'rdp' } } }).expect(200);
    const r = await supertest(app).post('/api/v1/client/rdp/7/browser-session').set('X-API-Token', p.raw).set('X-Client-Platform', 'windows').send({});
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const { connection } = require('../src/services/guacToken').verifyAndConsume(r.body.token);
    const c = { closed: null };
    sessions.opened(connection, { close: (why) => { c.closed = why; } });
    return c;
  }
  it('a revoked token ends it, "Alle abmelden" does not', async () => {
    const p = await person('oldapp');
    const dev = H.makeDevice(p.id, { name: 'pc', platform: 'windows', scopes: ['client', 'client:rdp'] });
    const c = await desktop(dev);
    await api('delete', `/users/${p.id}/sessions`).expect(200);
    assert.equal(c.closed, null, 'devices stay signed in');
    await api('delete', `/tokens/${dev.tokenId}`).expect(200);
    assert.equal(c.closed, 'access_revoked');
  });
});

describe('withdrawn while the plugin answers the old app API', () => {
  const users = () => require('../src/services/users');
  for (const [name, act, role] of [
    ['app token revoked', (p) => api('delete', `/tokens/${p.dev.tokenId}`).expect(200), 'user'],
    ['role taken', (p) => users().changeRole(p.id, 'user'), 'admin'],
    ['person disabled', (p) => users().toggle(p.id), 'user'],
  ]) {
    it(name, async () => {
      const p = await person('hook', { role });
      const dev = H.makeDevice(p.id, { name: 'pc', platform: 'windows', scopes: ['client', 'client:rdp'] });
      await api('post', `/plugins/${ID}/api/facade`, { answer: { guac: { target: { id: 'pc', host: '10.8.0.251', port: 3389 }, protocol: 'rdp' } } }).expect(200);
      const runtime = require('../src/services/plugins/runtime');
      const original = runtime.call;
      runtime.call = async (id, hook, ...rest) => { const r = await original(id, hook, ...rest); if (hook === 'clientFacade') await act({ id: p.id, dev }); return r; };
      try {
        const r = await supertest(app).post('/api/v1/client/rdp/7/browser-session').set('X-API-Token', dev.raw).set('X-Client-Platform', 'windows').send({});
        assert.equal(r.body.token, undefined, JSON.stringify(r.body));
        assert.ok(r.status >= 400);
      } finally { runtime.call = original; }
      assert.deepEqual(sessions.refsWhere((t) => t.userId === p.id), [], 'no ticket stays');
    });
  }
  it('a ticket whose app token has no known owner is not allowed', async () => {
    const p = await person('noowner');
    const ref = await ticket(p.id);
    db.prepare('DELETE FROM api_tokens WHERE id = ?').run(p.dev.tokenId);
    assert.equal(sessions.claimApp(ref, p.id, p.dev.tokenId), null);
    assert.equal(sessions.stillAllowed({ userId: p.id, claimedBy: 'app:' + p.dev.tokenId, claimedOwner: undefined }), false);
  });
  it('a call the plugin has not answered yet counts from its beginning, whatever way it was asked', async () => {
    const runtime = require('../src/services/plugins/runtime');
    const marks = require('../src/services/remote/accessMarks');
    const before = marks.now();
    const open = runtime.call(ID, 'clientFacade', { op: 'list', user: {} }, 5000);
    marks.mark(['user:0']);
    assert.equal(runtime.oldestCall(ID), before);
    await open;
    assert.equal(runtime.oldestCall(ID), marks.now());
  });
});

describe('another person in the same browser', () => {
  const portal = (a, method, p, ip) => a[method](p).set('Host', `home.${require('../config/default').dns.domain}`).set('X-GC-Portal-Peer-IP', ip);
  async function shared() {
    const [anna, tom, owner] = [await person('anna'), await person('tom'), await person('tablet')];
    for (const p of [anna, tom]) await require('../src/services/portalPin').setPin(p.id, '1234');
    require('../src/services/portalDevices').setUsage(owner.dev.tokenId, { usage: 'multi', userIds: [anna.id, tom.id] });
    const a = supertest.agent(app);
    const ip = owner.dev.ip;
    const pin = async (p) => {
      const c = (await portal(a, 'get', '/portal/who', ip)).text.match(/name="_csrf"\s+value="([^"]+)"/)[1];
      assert.equal((await portal(a, 'post', '/portal/who', ip).type('form').send({ _csrf: c, user: String(p.id), pin: '1234' })).status, 302);
      return db.prepare("SELECT sid FROM sessions WHERE json_extract(data, '$.portalUserId') = ?").get(p.id).sid;
    };
    const terminalOf = async (p, sid) => {
      const ref = await ticket(p.id);
      const m = await sessions.mint(sessions.claim(ref, p.id, sid), { clientIp: '192.0.2.7' });
      const c = socket('/api/v1/remote/ssh-tunnel', 'gc-term.v1', m.token);
      await c.opened();
      c.send({ t: 'hello', cols: 80, rows: 24 });
      await c.frame('ready');
      return Object.assign(c, { ref });
    };
    return { anna, tom, owner, a, ip, pin, terminalOf };
  }
  it('the PIN of somebody else ends the sessions of the person before; the same person keeps them', async () => {
    const s = await shared();
    const c = await s.terminalOf(s.anna, await s.pin(s.anna));
    const again = await s.pin(s.anna);
    assert.equal(c.closed, false, 'only renewed');
    assert.ok(sessions.claim(c.ref, s.anna.id, again), 'the new login can connect again');
    await s.pin(s.tom);
    assert.equal((await c.frame('exit')).reason, 'signed_out');
    assert.equal(sessions._ticketForTest(c.ref), null);
  });
  it('also through the picker behind the link of the app, once somebody else signs in', async () => {
    const s = await shared();
    const c = await s.terminalOf(s.anna, await s.pin(s.anna));
    const { url } = (await supertest(app).post('/api/v1/client/portal-link').set('Authorization', `Bearer ${s.owner.dev.raw}`).send({}).expect(200)).body;
    assert.equal((await portal(s.a, 'get', '/auto?t=' + new URL(url).searchParams.get('t'), s.ip).expect(302)).headers.location, '/portal/who');
    assert.equal(c.closed, false, 'nobody picked yet: it may be the same person');
    await s.pin(s.tom);
    assert.equal((await c.frame('exit')).reason, 'signed_out');
  });
});

describe('a link of the app that is not valid', () => {
  it('leaves nobody signed in, so the sessions end', async () => {
    const p = await person('badlink');
    const web = await login(p.username);
    const c = await terminal(p, { web });
    await web.get('/auto?t=unknown').expect(302);
    await c.endsWith('signed_out');
  });
});

describe('when something goes wrong while ending', () => {
  it('a database that cannot write does not keep a connection open', async () => {
    const p = await person('diskfull');
    const open = [await terminal(p), await terminal(p)];
    db.exec("CREATE TRIGGER full_disk BEFORE UPDATE OF status ON remote_sessions BEGIN SELECT RAISE(FAIL, 'database or disk is full'); END");
    try { await api('put', `/users/${p.id}/toggle`).expect(200); } finally { db.exec('DROP TRIGGER full_disk'); }
    for (const t of open) await t.endsWith('access_revoked');
  });
  it('the net ends a connection whose ticket is gone', async () => {
    const p = await person('orphan');
    const { ref } = (await call('session', { user: p.id, protocol: 'rdp', target: { id: 'pc', host: '10.8.0.251', port: 3389 } })).result;
    let closed = null;
    sessions.opened({ remoteRef: ref, remotePlugin: ID, remoteTarget: 'pc', remoteUser: p.id, protocol: 'rdp' }, { close: (why) => { closed = why; } });
    const t = sessions._ticketForTest(ref);
    t.engine = 'screen'; // dropScreenTicket only takes the ticket, as after an error in the middle
    sessions.dropScreenTicket(ref);
    assert.equal(require('../src/services/remote/revoke').check(), 1);
    assert.equal(closed, 'access_revoked');
    assert.equal(await stays.alive(), true);
  });
});

describe('withdrawn while the ticket is being made', () => {
  const users = () => require('../src/services/users');
  const context = () => require('../src/services/plugins/personContext');
  const plugin = () => require('../src/services/plugins/registry').get(ID);
  /** The plugin is told of sessions that ended in the tests before; until it has answered, that counts as asked before the change. */
  const answered = async () => {
    const runtime = require('../src/services/plugins/runtime');
    const now = require('../src/services/remote/accessMarks').now();
    for (let i = 0; i < 300 && runtime.oldestCall(ID) < now; i++) await wait(10);
  };
  it('no ticket for a role that changed meanwhile, for a request that began before, on every way', async () => {
    const p = await person('race', { role: 'admin' });
    const ask = { user: p.id, protocol: 'ssh', engine: 'term', target: { id: 'srv', host: '10.8.0.250', port: 22 }, credential: cred };
    const slow = targets.endpoint;
    let go;
    targets.endpoint = async () => { await new Promise((r) => { go = r; }); return slow(); };
    const pending = sessions.create(plugin(), ask).then(() => 'a ticket', (e) => e.code);
    try {
      await wait(20);
      await users().changeRole(p.id, 'user');
      go();
      assert.equal(await pending, 'not_allowed');
    } finally { targets.endpoint = slow; }

    await answered();
    await context().run(ID, p.id, true, async () => {
      const core = (extra) => sessions.createCore({ owner: 'core:gateway-ssh', user: p.id, target: { id: 'gw-9' }, core: { host: '10.8.0.2', port: 22, username: 'gc', peerId: 9, via: ID }, ...extra });
      const phone = await person('racephone');
      const screen = (viewer, sender) => sessions.createScreen(plugin(), { viewer, sender, target: { id: 'ph' } });
      const before = require('../src/services/remote/accessMarks').now();
      const share = { user: phone.id, device: phone.dev.tokenId };
      assert.ok(screen(p.id, share).ref);
      await users().changeRole(p.id, 'admin', { password: 'Neu!Muster12345' });
      await assert.rejects(sessions.create(plugin(), ask), { code: 'not_allowed' });
      assert.throws(() => core(), { code: 'not_allowed' });
      assert.throws(() => core({ sid: 'x', since: before }), { code: 'not_allowed' });
      assert.throws(() => screen(p.id, share), { code: 'not_allowed' });
    });
    await context().run(ID, p.id, true, async () => {
      const phone = await person('racephone2');
      await users().changeRole(phone.id, 'admin', { password: 'Neu!Muster12345' });
      assert.throws(() => sessions.createScreen(plugin(), { viewer: p.id, sender: { user: phone.id, device: phone.dev.tokenId }, target: { id: 'ph' } }), { code: 'not_allowed' }, 'the sharing person too');
    });
    await answered();
    assert.ok((await sessions.create(plugin(), ask)).ref, 'a new request may again');
  });
});

describe('the playback of a recording', () => {
  it('stops being sent when the access is withdrawn', async () => {
    const p = await person('plays');
    const web = await login(p.username);
    const recordings = require('../src/services/remote/recordings');
    const { ref } = sessions.createPlayback({ id: ID }, { user: p.id, recording: { id: 'rr_' + 'a'.repeat(32), format: 'asciicast', protocol: 'ssh', targetId: 'srv' } });
    const original = recordings.content;
    let next;
    recordings.content = () => ({ type: 'application/x-asciicast', chunks: async function* chunks() { yield 'one'; await new Promise((r) => { next = r; }); yield 'two'; } });
    try {
      const got = web.get(`/remote/session/${ref}/recording`).then((r) => r.text, (e) => e.code);
      for (let i = 0; i < 100 && !next; i++) await wait(10);
      await api('put', `/users/${p.id}/toggle`).expect(200);
      next();
      assert.equal(await got, 'ECONNRESET');
    } finally { recordings.content = original; }
  });

  it('the browser goes while the next piece is read: nothing waits for it any more; a slow one gets all, without a pile of listeners', async () => {
    const p = await person('plays2');
    const web = await login(p.username);
    const recordings = require('../src/services/remote/recordings');
    const { ref } = sessions.createPlayback({ id: ID }, { user: p.id, recording: { id: 'rr_' + 'b'.repeat(32), format: 'asciicast', protocol: 'ssh', targetId: 'srv' } });
    await web.get('/remote/session/' + ref).expect(200);
    const cookie = web.jar.getCookies({ domain: '127.0.0.1', path: '/', secure: false, script: false }).toValueString();
    const listening = http.createServer(app);
    await new Promise((r) => { listening.listen(0, '127.0.0.1', r); });
    const ask = () => new Promise((resolve, reject) => { const q = http.get({ host: '127.0.0.1', port: listening.address().port, path: `/remote/session/${ref}/recording`, headers: { Cookie: cookie } }, (res) => { res.on('error', () => {}); resolve({ q, res }); }); q.on('error', reject); });
    const original = recordings.content;
    const t = sessions._ticketForTest(ref);
    const heard = [];
    const warn = (w) => heard.push(w.name);
    process.on('warning', warn);
    let next = null;
    try {
      recordings.content = () => ({ type: 'application/x-asciicast', chunks: async function* chunks() { yield 'one'; await new Promise((r) => { next = r; }); yield Buffer.alloc(4e6); } });
      const { q, res } = await ask();
      assert.equal(res.statusCode, 200);
      for (let i = 0; i < 100 && !next; i++) await wait(10);
      assert.equal(t.sending, 1);
      q.on('error', () => {});
      q.destroy();
      await wait(100);
      next();
      for (let i = 0; i < 100 && t.sending; i++) await wait(10);
      assert.equal(t.sending, 0);
      recordings.content = () => ({ type: 'application/x-asciicast', chunks: async function* chunks() { for (let i = 0; i < 40; i++) yield Buffer.alloc(1e6); } });
      const slow = await ask();
      let n = 0;
      for await (const d of slow.res) n += d.length;
      assert.equal(n, 40e6);
      await wait(20);
      assert.deepEqual(heard.filter((x) => x === 'MaxListenersExceededWarning'), []);
      assert.equal(t.sending, 0);
    } finally { process.off('warning', warn); recordings.content = original; listening.close(); listening.closeAllConnections(); }
  });
});

describe('the pages say why', () => {
  it('terminal and screen know both reasons, in German and English', () => {
    const term = require('../public/js/remote-term-kit.js');
    const screen = require('../public/js/remote-screen-kit.js');
    assert.deepEqual(term.ending({ reason: 'access_revoked' }, true), { why: 'ended_access', again: false });
    assert.deepEqual(term.ending({ reason: 'signed_out' }, true), { why: 'ended_signout', again: false });
    assert.deepEqual(term.ending({ reason: 'device_blocked' }), { why: 'ended_blocked', again: false });
    for (const l of ['de', 'en']) {
      const texts = require(`../src/i18n/${l}.json`);
      for (const k of ['remote.term.ended_access', 'remote.term.ended_blocked', 'remote.term.ended_signout', screen.endKey('signed_out'), screen.endKey('access_revoked'), screen.endKey('device_blocked')]) {
        assert.ok(texts[k] && !k.endsWith('.other'), `${l} ${k}`);
      }
    }
  });
});
