'use strict';

// The files of a gateway (docs/feature-ssh-files.md): the core's own way (services/gatewaySsh/access.js), with the
// confirmation, the rights and the idle time of its terminal; off until an administrator allows it; no terminal session.
// The whole app, an ssh2 server on 127.0.0.1 with the real sftp-server; everything lies in one temporary folder.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const real = require('./helpers/sftpServer');
const bridge = require('./helpers/sshBridge');
const { setup, teardown, getCsrf } = require('./helpers/setup');

const PASSWORD = 'TestPass123!';
const id = (s) => Buffer.from(s).toString('base64url');

describe('files of a gateway', { skip: real.skip }, () => {
  let agent, csrf, db, gw, keys, access, sessions, areas, gwSvc, hostFiles, device, home, orig;
  const p = (...a) => path.join(home, ...a);
  const api = (method, x, body) => agent[method]('/api/v1' + x).set('X-CSRF-Token', csrf).send(body);
  const allow = (files) => api('put', '/gateway-ssh', { files }).expect(200);
  const rows = (type) => db.prepare('SELECT * FROM activity_log WHERE event_type = ? ORDER BY id').all(type).map((r) => ({ ...r, details: JSON.parse(r.details) }));
  async function ask(body) {
    await api('post', `/gateways/${gw.peer.id}/ssh/reauth`, {}).expect(200);
    return api('post', `/gateways/${gw.peer.id}/ssh/session`, { password: PASSWORD, ...body });
  }
  /** The files alone (default) or beside a terminal → { page, act } */
  async function area(body = { files: true }) {
    const r = await ask(body);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const page = (await agent.get(r.body.url).expect(200)).text;
    const m = page.match(/id="rf-cfg"[^>]*>([^<]+)</);
    const cfg = m && JSON.parse(m[1]);
    return { page, url: r.body.url, cfg, act: async (b, status = 200) => { const x = await agent.post(r.body.url + '/files/do').set('X-CSRF-Token', csrf).send(b); assert.equal(x.status, status, JSON.stringify(x.body)); return x.body; } };
  }

  before(async () => {
    ({ agent } = await setup());
    csrf = getCsrf();
    require('../src/services/license')._overrideForTest({ gateway_peers: 10 });
    db = require('../src/db/connection').getDb();
    keys = require('../src/services/gatewaySsh/keys');
    access = require('../src/services/gatewaySsh/access');
    gwSvc = require('../src/services/gatewaySsh/gateway');
    hostFiles = require('../src/services/gatewaySsh/hostFiles');
    sessions = require('../src/services/remote/sessions');
    areas = require('../src/services/remote/files/areas');
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gc-gw-files-')));
    device = await bridge.start({ cwd: home });
    const gateways = require('../src/services/gateways');
    gateways.notifyConfigChanged = async () => {};
    gw = await gateways.createGateway({ name: 'gw-keller', platform: 'rpi' });
    db.prepare("UPDATE peers SET allowed_ips = '127.0.0.1/32' WHERE id = ?").run(gw.peer.id);
    access._sshPort = device.port;
    await api('put', '/gateway-ssh', { enabled: true }).expect(200);
    await api('post', '/gateway-ssh/key', {}).expect(200);
    await api('put', `/gateways/${gw.peer.id}/ssh`, { enabled: true }).expect(200);
    gwSvc.writePin(gw.peer.id, device.fingerprint, { source: 'gateway' });
    orig = hostFiles.of;
  });
  beforeEach(() => {
    // 60 confirmations in 10 minutes are for a person, not for all tests of this file together
    require('../src/middleware/rateLimit').gatewaySshLimiter.resetKey(`gateway-ssh:${db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id}`);
    access._resetForTest();
    access.endAll('test');
    hostFiles.of = orig;
    for (const f of fs.readdirSync(home)) fs.rmSync(p(f), { recursive: true, force: true });
  });
  after(() => { access.endAll('test'); access._sshPort = null; device.stop(); teardown(); fs.rmSync(home, { recursive: true, force: true }); });

  it('off until an administrator allows it: no files alone, none beside the terminal', async () => {
    assert.equal((await api('get', '/gateway-ssh')).body.ssh.files, false);
    assert.equal((await api('get', `/gateways/${gw.peer.id}/ssh`)).body.ssh.files, false);
    assert.equal((await ask({ files: true })).body.code, 'not_allowed');
    const t = await area({});
    assert.equal(t.cfg, null);
    assert.doesNotMatch(t.page, /rterm-btn-files/);
    await t.act({ op: 'start' }, 410);
    await allow(true);
    assert.equal((await api('get', `/gateways/${gw.peer.id}/ssh`)).body.ssh.files, true);
    assert.equal(rows('gateway_ssh_files_allowed').length, 1);
  });

  it('the same confirmation as for the terminal, every time', async () => {
    const open = (b) => api('post', `/gateways/${gw.peer.id}/ssh/session`, { files: true, ...b });
    assert.equal((await open({ password: PASSWORD })).body.code, 'reauth_expired', 'nothing was asked');
    await api('post', `/gateways/${gw.peer.id}/ssh/reauth`, {}).expect(200);
    assert.equal((await open({ password: 'falsch' })).body.code, 'reauth_failed');
    assert.equal((await open({ password: PASSWORD })).body.code, 'reauth_expired', 'a confirmation is good once');
  });

  it('looks, uploads, knows its account and what the next update replaces; every action in the log', async () => {
    hostFiles.of = (peerId) => ({ ...orig(peerId), replaced: (f) => f === p('update.sh') });
    fs.writeFileSync(p('update.sh'), '');
    fs.writeFileSync(p('settings.txt'), '');
    const a = await area();
    assert.equal(a.cfg.title, 'gw-keller');
    const s = await a.act({ op: 'start' });
    assert.deepEqual([s.account, s.write, s.sudo, s.gateway, s.updates], ['gcadmin', true, process.getuid() !== 0, true, true]);
    const l = await a.act({ op: 'list', dir: id(home) });
    assert.deepEqual(l.entries.map((e) => [e.name, !!e.replaced]).sort(), [['settings.txt', false], ['update.sh', true]]);
    const u = await a.act({ op: 'upload', dir: id(home), name: 'neu', size: 3 });
    await agent.put(`${a.url}/files/upload/${u.upload}?at=0`).set('X-CSRF-Token', csrf).set('Content-Type', 'application/octet-stream').send(Buffer.from('abc')).expect(200);
    await a.act({ op: 'upload_finish', upload: u.upload });
    assert.equal(fs.readFileSync(p('neu'), 'utf8'), 'abc');
    const [e] = rows('remote_file_upload').slice(-1);
    assert.deepEqual([e.details.path, e.details.peer_id, e.details.plugin, e.source], [p('neu'), gw.peer.id, null, 'admin']);
    const [st] = rows('gateway_ssh_started').slice(-1);
    assert.match(st.message, /^Files on gateway "gw-keller" started by "admin"$/);
  });

  it('is no terminal session: neither takes the place of the other', async () => {
    const a = await area();
    await a.act({ op: 'start' });
    assert.equal(access.activeOf(gw.peer.id, 1), 0);
    const t = await area({}); // a terminal while the files are open
    assert.ok(t.cfg, 'with files beside it');
    const user = db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id;
    db.prepare("INSERT INTO remote_sessions (plugin_id, target_id, user_id, protocol, mode, via, status, engine) VALUES ('core:gateway-ssh', ?, ?, 'ssh', 'control', 'browser', 'active', 'term')").run(`gw-${gw.peer.id}`, user);
    try {
      assert.equal((await ask({})).body.code, 'session_open');
      await (await area()).act({ op: 'start' }); // the files while a terminal is open
    } finally { db.prepare("DELETE FROM remote_sessions WHERE engine = 'term'").run(); }
    // a ticket for files never becomes a terminal
    assert.equal((await agent.post(a.url + '/token').set('X-CSRF-Token', csrf)).status, 404);
  });

  it('the administrators are told once of every way in: never not at all, not twice for the same', async () => {
    const hub = require('../src/services/notify');
    const forPlugin = require('../src/services/gatewaySsh/forPlugin');
    const { emit } = hub;
    let heard = [];
    hub.emit = (type, ...a) => { if (/^gateway_ssh_.*started$/.test(type)) heard.push(type); return emit.call(hub, type, ...a); };
    const lines = () => db.prepare("SELECT event_type FROM activity_log WHERE event_type LIKE 'gateway_ssh_%started' ORDER BY id").all().length;
    // what term.js does when the shell is there
    const terminal = (ref) => {
      const t = sessions._ticketForTest(ref);
      const sid = sessions.opened({ remoteRef: ref, remotePlugin: t.pluginId, remoteTarget: t.target.id, remoteUser: t.userId, protocol: 'ssh', remoteMode: 'control' }, { engine: 'term' });
      sessions.started(sid);
      return () => sessions.end(sid);
    };
    const refOf = (u) => u.split('/').pop();
    try {
      // a ticket for a terminal, but only the files are opened with it
      const a = await area({});
      const n = lines();
      await a.act({ op: 'start' });
      assert.deepEqual(heard, ['gateway_ssh_started'], 'the files alone are a way in as well');
      // the terminal after it: in the log, nobody is disturbed again
      heard = [];
      const end = terminal(refOf(a.url));
      assert.deepEqual(heard.filter((x) => x === 'gateway_ssh_started'), []);
      assert.equal(lines(), n + 2, 'each has its line');
      end();
      // the terminal first, as usual: the files beside it are only in the log
      heard = [];
      const b = await area({});
      const end2 = terminal(refOf(b.url));
      assert.deepEqual(heard, ['gateway_ssh_started']);
      await b.act({ op: 'start' });
      assert.deepEqual(heard.filter((x) => x === 'gateway_ssh_started').length, 1);
      end2();
      // through the plugin
      heard = [];
      const user = db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id;
      const r = await require('../src/services/plugins/personContext').run('gatecontrol-remote', user, true, async () => forPlugin.open({ id: 'gatecontrol-remote' }, { peerId: gw.peer.id, user, files: { mode: 'control' } }));
      await agent.get(r.url).expect(200);
      const send = (x, body) => agent.post(r.url + x).set('X-CSRF-Token', csrf).send(body);
      await send('/reauth', {}).expect(200);
      await send('/confirm', { password: PASSWORD }).expect(200);
      await send('/files/do', { op: 'start' }).expect(200);
      assert.deepEqual(heard, ['gateway_ssh_started']);
    } finally { hub.emit = emit; }
  });

  it('what is left of an upload goes when the area is closed for want of use', async () => {
    const a = await area();
    await a.act({ op: 'start' });
    const parts = () => fs.readdirSync(home, { recursive: true }).map(String).filter((f) => f.endsWith('.part')).length;
    await a.act({ op: 'upload', dir: id(home), name: 'x', size: 5 });
    assert.equal(parts(), 1);
    const [ref] = [...areas._areas.keys()].slice(-1);
    const { w } = areas._areas.get(ref);
    w.lastActive -= 31 * 60000;
    areas.check();
    await w.ending;
    assert.equal(parts(), 0);
  });

  it('the folder with the keys is the one in the home the device names, not a guess', async () => {
    fs.mkdirSync(p('.ssh'));
    fs.writeFileSync(p('.ssh', 'authorized_keys'), 'x');
    const a = await area();
    await a.act({ op: 'start' });
    for (const [dir, name] of [[home, '.ssh'], [p('.ssh'), 'authorized_keys']]) assert.deepEqual((await a.act({ op: 'remove', dir: id(dir), ids: [id(name)] })).failed.map((f) => f.code), ['system'], name);
    assert.ok(fs.existsSync(p('.ssh', 'authorized_keys')));
  });

  it('30 minutes without use: over, the person opens it again — a transfer keeps it', async () => {
    const a = await area();
    await a.act({ op: 'start' });
    const [ref] = [...areas._areas.keys()].slice(-1);
    const { w } = areas._areas.get(ref);
    w.lastActive -= 29 * 60000;
    await a.act({ op: 'list', dir: id(home) });
    w.lastActive -= 31 * 60000;
    w.transfers++;
    areas.check();
    assert.ok(areas._areas.has(ref));
    w.transfers--;
    assert.equal((await a.act({ op: 'list', dir: id(home) }, 409)).error, 'idle');
    assert.equal((await a.act({ op: 'list', dir: id(home) }, 409)).error, 'idle', 'not by itself');
    await a.act({ op: 'start' });
    await a.act({ op: 'list', dir: id(home) });
    areas._areas.get(ref).w.lastActive -= 31 * 60000;
    areas.check();
    assert.ok(!areas._areas.has(ref));
    assert.equal((await a.act({ op: 'list', dir: id(home) }, 409)).error, 'idle');
  });

  it('what ends the terminal ends the files; the switch for files ends only them', async () => {
    const ends = {
      'the switch for files': async () => { await allow(false); },
      'the switch of the gateway': async () => { await api('put', `/gateways/${gw.peer.id}/ssh`, { enabled: false }).expect(200); },
      'remote maintenance forbidden': async () => { await api('put', '/gateway-ssh', { enabled: false }).expect(200); },
      'no administrator any more': async () => { db.prepare("UPDATE users SET role = 'user' WHERE username = 'admin'").run(); },
    };
    for (const [name, end] of Object.entries(ends)) {
      const a = await area();
      const t = await area({});
      await a.act({ op: 'start' });
      await t.act({ op: 'start' });
      const { w } = [...areas._areas.values()][0];
      await end();
      await a.act({ op: 'list', dir: id(home) }, 410);
      await t.act({ op: 'list', dir: id(home) }, 410);
      if (name !== 'no administrator any more') assert.ok(w.signal.aborted, `${name}: a transfer under way ends at once`);
      if (name === 'the switch for files') assert.equal(sessions.refsWhere((x) => x.engine === 'term').length, 1, 'the terminal stays');
      db.prepare("UPDATE users SET role = 'admin' WHERE username = 'admin'").run();
      await api('put', '/gateway-ssh', { enabled: true, files: true }).expect(200);
      await api('put', `/gateways/${gw.peer.id}/ssh`, { enabled: true }).expect(200);
      access.endAll('test');
    }
  });

  it('another host key blocks, one nobody confirmed is not confirmed here', async () => {
    try {
      gwSvc.writePin(gw.peer.id, { alg: 'ssh-ed25519', sha256: 'A'.repeat(43) }, { source: 'gateway' });
      assert.equal((await (await area()).act({ op: 'start' }, 409)).error, 'host_key_mismatch');
      db.prepare('DELETE FROM remote_host_keys WHERE target_id = ?').run(`gw-${gw.peer.id}`);
      assert.equal((await (await area()).act({ op: 'start' }, 409)).error, 'host_key_unpinned');
      assert.equal(gwSvc.pinOf(gw.peer.id), null);
    } finally { gwSvc.writePin(gw.peer.id, device.fingerprint, { source: 'gateway' }); }
  });

  it('GateControl\'s own folders ask for their name, the marks only where a host updater is', () => {
    const paths = require('../src/services/remote/files/paths');
    const { system, replaced } = orig(gw.peer.id);
    for (const f of ['/opt', '/opt/gatecontrol-gateway', '/opt/gatecontrol-gateway/config', '/var/lib/gatecontrol', '/usr/local/sbin/gatecontrol-start', '/boot/firmware/gatecontrol/settings.txt']) assert.equal(paths.danger(f, system), 'system', f);
    for (const f of ['/opt/gatecontrol-gateway/config/gateway.env', '/home/gcadmin/notiz.txt']) assert.equal(paths.danger(f, system), null, f);
    assert.equal(replaced, null, 'a gateway that never named an updater');
    db.prepare('UPDATE gateway_meta SET last_health = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: { capabilities: ['ssh-remote'], hardware: { source: 'rpi-image', host_bundle: { updater: true } } } }), gw.peer.id);
    const r = orig(gw.peer.id).replaced;
    for (const f of ['/opt/gatecontrol-gateway/update.sh', '/opt/gatecontrol-gateway/docker-compose.yml', '/usr/local/sbin/gatecontrol-start', '/etc/systemd/system/gatecontrol-ssh.path']) assert.ok(r(f), f);
    for (const f of ['/opt/gatecontrol-gateway/config', '/boot/firmware/gatecontrol/settings.txt', '/etc/systemd/system/ssh.service', '/x/opt/gatecontrol-gateway/update.sh', '/opt/gatecontrol-gateway/update.sh\n']) assert.ok(!r(f), f);
    db.prepare('UPDATE gateway_meta SET last_health = NULL WHERE peer_id = ?').run(gw.peer.id);
  });

  it('only an administrator session switches it, and keys stay out of every answer', async () => {
    await api('put', '/gateway-ssh', { files: 'ja' }).expect(400);
    assert.doesNotMatch(JSON.stringify((await api('get', '/gateway-ssh')).body), /PRIVATE/);
    assert.equal(keys.filesAllowed(), true);
  });
});
