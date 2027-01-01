'use strict';

// The messages between the host and a plugin process (services/plugins/messages.js, runtime.js, child/bootstrap.js): every kind
// with every sort of content — the host goes on, the other plugins too — and nothing of a new connection gets lost.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { HELLO, helloPackage } = require('./helpers/plugins');
const { setup, teardown, getCsrf } = require('./helpers/setup');

const API = '/api/v1/plugins';
let agent, csrf, runtime, plugins, hostApi, netPolicy, messages, logger, server, port;
const loose = []; // what nobody caught
const onLoose = (e) => loose.push(String((e && e.stack) || e));
let others;
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const until = async (fn, ms = 20000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) return false; await wait(20); } return true; };

// a plugin that sends what it is told to
const ENTRY = `'use strict';
const fs = require('node:fs');
module.exports = (gc) => ({
  async request(req) {
    const b = req.body || {};
    if (b.send) { for (let i = 0; i < (b.times || 1); i++) for (const m of b.send) process.send(m); return { json: { ok: true } }; }
    if (b.along) {
      const channel = process[Object.getOwnPropertySymbols(process).find((s) => s.description === 'kChannelHandle')];
      const write = channel.writeUtf8String;
      let Req;
      channel.writeUtf8String = function (r, ...a) { Req = r.constructor; return write.call(this, r, ...a); };
      process.send({ t: 'pong' });
      channel.writeUtf8String = write;
      let n = 0;
      for (let i = 0; i < b.along; i++) { const r = new Req(); r.oncomplete = () => {}; if (channel.writeUtf8String(r, JSON.stringify({ t: 'pong' }) + '\\n', process.stdout._handle) === 0) n++; }
      return { json: { n } };
    }
    if (b.line) { fs.writeSync(Number(b.fd), b.line + '\\n'); return { json: { ok: true } }; }
    if (b.ws) {
      const got = [];
      const ws = await gc.http.websocket(b.ws);
      ws.on('message', (m) => got.push('message ' + m));
      ws.on('error', () => got.push('error'));
      await new Promise((r) => { ws.on('close', () => { got.push('close'); r(); }); setTimeout(r, 5000); });
      return { json: { got } };
    }
    return { json: { ok: true, pid: process.pid } };
  },
});
`;

async function install(id, entry) {
  const raw = JSON.parse(fs.readFileSync(path.join(HELLO, 'plugin.json'), 'utf8'));
  const permissions = { ...raw.permissions, network: { ...raw.permissions.network, internet: [...raw.permissions.network.internet, 'ws.example'] } };
  const pkg = helloPackage({ overrides: { id, permissions }, ...(entry ? { extra: new Map([['server/index.js', entry]]) } : {}) });
  const r = await agent.post(API + '/inspect').set('X-CSRF-Token', csrf).set('Content-Type', 'application/octet-stream').send(pkg).expect(200);
  await agent.post(API + '/install').set('X-CSRF-Token', csrf).send({ token: r.body.token, accept: true }).expect(200);
  assert.equal(await runtime.waitRunning(id), true);
}
const ask = (body, id = 'talker') => agent.post(`${API}/${id}/api/x`).set('X-CSRF-Token', csrf).send(body);
const log = (id) => require('../src/db/connection').getDb().prepare('SELECT message FROM plugin_logs WHERE plugin_id = ? ORDER BY id').all(id).map((x) => x.message);
const frame = (text) => Buffer.concat([Buffer.from([0x81, text.length]), Buffer.from(text)]);

before(async () => {
  ({ agent } = await setup());
  csrf = getCsrf();
  runtime = require('../src/services/plugins/runtime');
  plugins = require('../src/services/plugins');
  hostApi = require('../src/services/plugins/hostApi');
  netPolicy = require('../src/services/plugins/netPolicy');
  messages = require('../src/services/plugins/messages');
  logger = require('../src/utils/logger');
  netPolicy._setTestPrivateForTest({ '127.0.0.1': 'public' });
  netPolicy._setReservedForTest(['10.8.0.0/24']);
  hostApi._lookup = async (h) => (h === 'ws.example' ? [{ address: '127.0.0.1', family: 4 }] : []);
  // its answer and three frames in one piece: two texts and one that is no valid frame
  server = http.createServer();
  server.on('upgrade', (req, s) => {
    s.on('error', () => {});
    const key = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    s.write(Buffer.concat([Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${key}\r\n\r\n`), frame('one'), frame('two'), Buffer.from([0xff, 0x00])]));
    setTimeout(() => s.destroy(), 20);
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  port = server.address().port;
  await install('hello');
  await install('talker', ENTRY);
  others = ['uncaughtException', 'unhandledRejection'].map((n) => [n, process.listeners(n)]);
  for (const [n] of others) { process.removeAllListeners(n); process.on(n, onLoose); }
  runtime._setBackoffForTest([50]);
});
after(async () => {
  for (const [n, list] of others || []) { process.removeListener(n, onLoose); for (const l of list) process.on(n, l); }
  runtime._setBackoffForTest(null);
  hostApi._lookup = null;
  netPolicy._setTestPrivateForTest(null); netPolicy._setReservedForTest(null);
  await plugins.stop();
  teardown();
  await new Promise((r) => { server.close(r); });
});

describe('the form of a message', () => {
  it('known kinds with their fields only; texts are texts and have a length', () => {
    const { read, TEXT_MAX } = messages;
    assert.deepEqual(read({ t: 'log', level: 'warn', message: 'x', more: 1 }), { t: 'log', level: 'warn', message: 'x' });
    assert.deepEqual(read({ t: 'log', level: 'other', message: 'x' }), { t: 'log', level: 'info', message: 'x' });
    assert.equal(read({ t: 'log', message: 'x'.repeat(1e6) }).message.length, TEXT_MAX);
    assert.deepEqual(read({ t: 'unheard', kind: 'websocket', code: 'ECONNRESET' }), { t: 'unheard', kind: 'websocket', code: 'ECONNRESET' });
    assert.equal(read({ t: 'unheard', code: 'some text' }).code, 'ERR_NET');
    assert.deepEqual(read({ t: 'result', id: 3, ok: true }), { t: 'result', id: 3, ok: true, value: null });
    assert.deepEqual(read({ t: 'result', id: 3, ok: false }), { t: 'result', id: 3, ok: false, error: 'plugin error' });
    assert.deepEqual(read({ t: 'host', id: 1, api: 'db.query' }), { t: 'host', id: 1, api: 'db.query', args: {} });
    for (const m of [null, 1, 'ready', [], {}, { t: 1 }, { t: 'other' }, { t: 'toString' }, { t: '__proto__' }, { t: ['log'], message: 'x' }, { t: 'log', message: {} }, { t: 'log', level: {}, message: 'x' },
      { t: 'fatal', error: [] }, { t: 'unheard', code: {} }, { t: 'result', id: '1', ok: true }, { t: 'result', id: 1, ok: 1 }, { t: 'result', id: 1, ok: false, error: {} },
      { t: 'host', id: 1, api: {} }, { t: 'host', id: 1, api: 'x'.repeat(101) }, { t: 'host', id: {}, api: 'x' }, { t: 'host', id: 1, api: 'x', args: [] }, { t: 'host', id: 1, api: 'x', args: 'y' }]) assert.equal(read(m), null, JSON.stringify(m));
  });
});

describe('whatever comes', () => {
  // the same sequence every time: seed printed on a failure
  function dice(seed) {
    let s = seed;
const next = () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const of = (list) => list[Math.floor(next() * list.length)];
    const value = (deep = 0) => of([() => null, () => true, () => 0, () => -1, () => 1, () => 1, () => 1, () => 1, () => 1e308, () => 1.5, () => '', () => 'text', () => 'x'.repeat(5000), () => '\u0000\ud800', () => '1', () => [],
      () => ({ toString: 1, valueOf: 1 }), () => ({ then: 1 }), () => ({ length: -1 }), () => ({ toJSON: 1, message: {} }), () => (deep > 2 ? null : [value(deep + 1), value(deep + 1)]), () => (deep > 2 ? null : record(deep + 1))])();
    const KEYS = ['id', 'url', 'opts', 'key', 'value', 'sql', 'params', 'mode', 'userId', 'target', 'port', 'index', 'path', 'b64', 'text', 'code', 'reason', 'message', 'timeoutMs', 'headers', 'body', 'name', 'gatewayId', 'auth', 'host',
      'items', 'type', 'data', 'op', 'args', 'plugin', 'ports', 'dataBase64', 'ids', 'start', 'end', 'actor', 'viewer', 'bodyMedia', 'mediaId', 'protocols', 'method', 'prefix', '__proto__', 'constructor'];
    const record = (deep = 0) => JSON.parse(`{${Array.from({ length: 12 }).map(() => `${JSON.stringify(of(KEYS))}:${JSON.stringify(value(deep)) ?? 'null'}`).join(',')}}`);
    return { next, of, value, record };
  }
  /** a process that is none: what the host sends it is kept */
  function proc(more = null) {
    const plugin = require('../src/services/plugins/registry').get('hello');
    const p = new runtime._PluginProcess(more ? { ...plugin, manifest: { ...plugin.manifest, permissions: { ...plugin.manifest.permissions, ...more } } } : plugin);
    const sent = [];
    const child = { connected: true, kills: 0, send: (m) => { JSON.stringify(m); sent.push(m); return true; }, kill() { this.kills++; } };
    Object.assign(p, { child, state: 'running', wanted: true });
    return { p, child, sent };
  }

  it('every kind, all sorts of content: nothing leaves the receiver, every host call has one answer', async () => {
    const seed = 20270101;
    const d = dice(seed);
    const source = fs.readFileSync(path.join(__dirname, '../src/services/plugins/hostApi.js'), 'utf8');
    const apis = [...new Set([...source.slice(source.indexOf('async function handle(')).matchAll(/case '([a-zA-Z.]+)'/g)].map((m) => m[1]))];
    assert.ok(apis.length > 150, `${apis.length} host calls`);
    // allowed everything, so that a call gets as far as it can
    const all = Object.fromEntries(['homePresence', 'homeInternet', 'homeCache', 'print', 'radio', 'cameras', 'transcode', 'vpnDns', 'bridges', 'remote', 'homeAlarm', 'kiosk', 'users', 'publicLinks', 'publicEndpoints',
      'notifySink', 'cloudImport', 'devices', 'actionsInteractive', 'places', 'storage', 'ai'].map((k) => [k, true]));
    const { p, child, sent } = proc({ ...all, groups: 'manage', mail: { dav: true, maxConnections: 5 }, profile: ['name', 'phone'], actions: ['*'], events: ['*'], services: ['*'] });
    p.pending.set(1, { resolve() {}, reject() {}, timer: null, marks: 0 });
    const asked = [];
    let n = 0;
    const give = (m) => { const was = child.kills; assert.doesNotThrow(() => p.receive(m), `seed ${seed}: ${JSON.stringify(m)}`); if (child.kills !== was) p.odd = { start: 0, n: 0 }; };
    for (let round = 0; round < 12; round++) {
      for (const api of apis) {
        const m = { t: 'host', id: ++n, api, args: d.record() };
        asked.push(n);
        give(m);
        for (const t of [...messages.KINDS, d.value()]) if (t !== 'host') give({ ...d.record(), t, id: d.of([1, n, d.value()]), ok: d.value(), error: d.value(), message: d.value(), level: d.value(), code: d.value(), kind: d.value(), value: d.value() });
        give({ t: 'host', id: d.value(), api: d.value(), args: d.value() });
        give(d.value());
        assert.ok(await until(() => p.hostCalls < 16, 60000), `${api} came to an end`);
      }
    }
    assert.ok(await until(() => p.hostCalls === 0, 60000));
    const answers = new Map();
    for (const m of sent) if (m.t === 'hostResult') answers.set(m.id, (answers.get(m.id) || 0) + 1);
    for (const id of asked) assert.ok(answers.get(id) >= 1, `call ${id} has its answer`);
    await wait(100);
    assert.deepEqual(loose, [], `seed ${seed}`);
  });

  it('an answer with any value: the caller gets it or an error', async () => {
    const d = dice(7);
    const { p } = proc();
    for (let i = 0; i < 300; i++) {
      const c = p.call('request', {}, 1000).then(() => 'value', (e) => (e instanceof Error ? 'error' : 'other'));
      p.receive({ t: 'result', id: p.seq, ok: d.of([true, false, d.value()]), error: d.value(), value: d.value() });
      p.receive({ t: 'result', id: p.seq, ok: true, value: 1 });
      assert.match(await c, /^(value|error)$/);
    }
    assert.equal(p.pending.size, 0);
  });

  it('an answer and the events of a call go only to the process that asked, the events after the answer', async () => {
    const was = hostApi.handle;
    try {
      let go;
      hostApi.handle = async (_p, _api, args, ctx) => { ctx.emit({ t: 'ws', id: 9, ev: 'message' }); await new Promise((r) => { go = r; }); ctx.emit({ t: 'ws', id: 9, ev: 'close' }); return { id: 9 }; };
      const { p, child, sent } = proc();
      p.receive({ t: 'host', id: 1, api: 'ws.connect', args: {} });
      await until(() => go); go();
      await until(() => p.hostCalls === 0);
      assert.deepEqual(sent.map((m) => m.ev || m.t), ['hostResult', 'message', 'close']);
      go = null;
      p.receive({ t: 'host', id: 2, api: 'ws.connect', args: {} });
      await until(() => go);
      const later = [];
      p.child = { ...child, send: (m) => later.push(m) };
      go();
      await until(() => p.hostCalls === 0);
      assert.equal(sent.length, 3);
      assert.deepEqual(later, []);
    } finally { hostApi.handle = was; }
  });

  it('now and then is written down a few times; again and again ends this process, once', () => {
    const { p, child } = proc();
    const said = [];
    p.log = (level, m) => { said.push(m); return true; };
    for (let i = 0; i < 50; i++) p.receive({ t: 'log', message: { n: i } });
    assert.deepEqual([said.length, child.kills], [3, 0]);
    for (let i = 0; i < 20; i++) p.receive({ t: 'nothing' });
    assert.deepEqual([said.length, child.kills], [4, 1]);
    assert.match(p.lastError, /unexpected form/);
  });
});

describe('a real process', () => {
  const pids = () => [runtime.info('hello').pid, process.pid];

  it('the host sees the channel of this Node version', () => {
    const { fork } = require('node:child_process');
    const child = fork(path.join(__dirname, 'helpers', 'refusedPort.js'), [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    try { assert.equal(messages.guardChannel(child, { onBroken() {}, onInternal() {} }), true); } finally { child.kill(); }
  });

  it('a few messages of an unexpected form: dropped, the plugin goes on', async () => {
    const was = runtime.info('talker');
    await ask({ send: [{ t: 'log', message: { a: 1 } }, { t: 'unheard', code: ['x'] }, { t: 'ready' }, { cmd: 'NODE_HANDLE_ACK' }, { t: 'log', message: 'still here' }] }).expect(200);
    await until(() => log('talker').includes('still here'));
    assert.equal(log('talker').filter((m) => /unexpected form/.test(m)).length, 3);
    assert.equal(log('talker').filter((m) => m.startsWith('started')).length, 1);
    assert.equal(runtime.info('talker').pid, was.pid);
    assert.deepEqual(loose, []);
  });

  for (const [name, body] of [['too many of them', { send: [{ t: 'log', message: { a: 1 } }], times: 200 }], ['a line that is no JSON', { line: 'no json' }]]) {
    it(`${name}: this process ends and starts again, the others do not notice`, async () => {
      const was = runtime.info('talker');
      const rest = pids();
      await ask({ ...body, fd: 3 });
      assert.ok(await until(() => runtime.info('talker').crashes === was.crashes + 1), 'ended');
      assert.ok(await until(() => runtime.info('talker').state === 'running'), 'started again');
      assert.notEqual(runtime.info('talker').pid, was.pid);
      await ask({}).expect(200);
      assert.deepEqual(pids(), rest);
      assert.ok(log('talker').some((m) => /plugin process ended$/.test(m)));
      assert.deepEqual(loose, []);
    });
  }

  it('what comes along with a line is closed', async () => {
    const open = () => fs.readdirSync('/proc/self/fd').length;
    await ask({}).expect(200);
    await wait(200);
    const was = open();
    assert.equal((await ask({ along: 40 }).expect(200)).body.n, 40);
    assert.ok(await until(() => log('talker').filter((m) => /unexpected form/.test(m)).length > 0));
    assert.ok(await until(() => open() <= was + 2, 3000), `${was} → ${open()}`);
    assert.deepEqual(loose, []);
  });

  it('a line that does not end is not collected without a limit', async () => {
    const was = messages.LINE_MAX;
    const before2 = runtime.info('talker').crashes;
    messages.LINE_MAX = 200000;
    try {
      await ask({ send: [{ t: 'log', message: 'x'.repeat(150000) }] }).expect(200);
      assert.equal(runtime.info('talker').crashes, before2);
      await ask({ send: [{ t: 'log', message: 'x'.repeat(900000) }] });
      assert.ok(await until(() => runtime.info('talker').crashes === before2 + 1));
      assert.ok(await until(() => runtime.info('talker').state === 'running'));
    } finally { messages.LINE_MAX = was; }
  });
});

describe('a new connection', () => {
  it('what the server sends along with its answer reaches the plugin, in its order, every time', async () => {
    const seen = {};
    for (let i = 0; i < 120; i++) { const r = await ask({ ws: `ws://ws.example:${port}/` }).expect(200); const k = r.body.got.join(', '); seen[k] = (seen[k] || 0) + 1; }
    assert.deepEqual(seen, { 'message one, message two, error, close': 120 });
    assert.deepEqual(loose, []);
  });
});
