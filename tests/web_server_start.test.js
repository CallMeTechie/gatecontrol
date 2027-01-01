'use strict';

// Caddy is started again and again when it does not last (scripts/caddy-start.sh), which ports another program has (src/utils/listenPorts.js),
// and who hears of it (src/services/webServer.js). Made-up folders and programs only; nothing here touches ports 80 and 443.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setup, teardown } = require('./helpers/setup');

const P = require('../src/utils/listenPorts');
const ROOT = path.join(__dirname, '..');
let tmp;
before(async () => { await setup(); tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-start-')); });
after(() => { teardown(); fs.rmSync(tmp, { recursive: true, force: true }); });
const opened = (host) => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, host, () => resolve(s)); });
const web = (...listen) => ({ apps: { http: { servers: { a: { listen } } } } });

describe('the ports of a configuration', () => {
  it('web addresses and passed-on ports, other ports than 80 and 443, one address, a range, IPv6, UDP; no sockets', () => {
    assert.deepEqual(P.listensOf({ apps: { http: { servers: { a: { listen: [':8443', 'tcp/10.8.0.1:80', 'unix//run/x.sock'] }, b: {} } }, layer4: { servers: { c: { listen: ['udp/:53', ':7000-7010', '[::1]:22', 'quatsch'] } } } } }), [
      { net: 'tcp', host: '', from: 8443, to: 8443 }, { net: 'tcp', host: '10.8.0.1', from: 80, to: 80 }, { net: 'udp', host: '', from: 53, to: 53 }, { net: 'tcp', host: '', from: 7000, to: 7010 }, { net: 'tcp', host: '::1', from: 22, to: 22 }]);
    assert.deepEqual([P.listensOf(null), P.listensOf({})], [[], []]);
  });
  it('taken: what is open there, also when only IPv6 has it, not what another address has', async () => {
    const four = await opened('127.0.0.1');
    const six = await opened('::1').catch(() => null);
    try {
      const p = four.address().port;
      assert.deepEqual(P.taken(web(`:${p}`)), [String(p)]);
      assert.deepEqual(P.taken(web(`127.0.0.1:${p}`)), [String(p)]);
      assert.deepEqual(P.taken(web(`10.8.0.1:${p}`)), []);
      assert.deepEqual(P.taken({ apps: { layer4: { servers: { a: { listen: [`udp/:${p}`] } } } } }), []);
      if (six) assert.deepEqual([P.taken(web(`:${six.address().port}`)), P.taken(web(`[::1]:${six.address().port}`))], [[String(six.address().port)], [String(six.address().port)]]);
    } finally { four.close(); if (six) six.close(); }
    assert.deepEqual(P.taken(web(':443', ':80'), [{ net: 'tcp', host: '', port: 443 }, { net: 'udp', host: '', port: 80 }]), ['443']);
  });
});

describe('caddy-start.sh', () => {
  const bin = () => path.join(tmp, 'bin');
  const note = () => path.join(tmp, 'run', 'caddy-start');
  const script = () => path.join(tmp, 'start.sh');
  before(() => {
    fs.mkdirSync(bin()); fs.mkdirSync(path.join(tmp, 'run'));
    // the script with the folder of this copy; caddy and sleep only say that they were called
    fs.writeFileSync(script(), fs.readFileSync(path.join(ROOT, 'scripts', 'caddy-start.sh'), 'utf8').replaceAll('/app/src/', `${ROOT}/src/`));
    for (const n of ['caddy', 'sleep']) fs.writeFileSync(path.join(bin(), n), `#!/bin/sh\necho "${n} $*"\n`, { mode: 0o755 });
  });
  const start = (config) => new Promise((resolve) => {
    const c = spawn('sh', [script()], { env: { ...process.env, PATH: `${bin()}:${process.env.PATH}`, GC_RUN_DIR: path.join(tmp, 'run'), GC_CADDY_CONFIG_PATH: config } });
    let out = '';
    for (const s of [c.stdout, c.stderr]) s.on('data', (d) => { out += d; });
    c.on('close', () => resolve(out));
  });
  const waited = (out) => Number((/^sleep (\d+)$/m.exec(out) || [])[1] || 0);

  it('the first at once; one that did not last makes the next wait longer and longer; one that lasted starts anew', async () => {
    const file = path.join(tmp, 'a.json');
    fs.writeFileSync(file, JSON.stringify(web('unix//x')));
    const waits = [];
    for (let i = 0; i < 12; i++) { const out = await start(file); assert.match(out, /^caddy run --config /m); waits.push(waited(out)); }
    assert.deepEqual(waits, [0, 1, 2, 4, 8, 16, 32, 64, 128, 256, 300, 300]);
    fs.writeFileSync(note(), `7 ${Math.floor(Date.now() / 1000) - 60} \n`);
    assert.equal(waited(await start(file)), 0);
    assert.match(fs.readFileSync(note(), 'utf8'), /^0 \d+ /);
    for (const broken of ['kaputt\n', '3\n', '', `x ${Math.floor(Date.now() / 1000) - 60}\n`]) {
      fs.writeFileSync(note(), broken);
      const out = await start(file);
      assert.deepEqual([waited(out), /number|unexpected/i.test(out)], [0, false], `a broken note: ${broken}`);
    }
  });
  it('a taken port: says which, how to find out who has it, and waits half a minute at most', async () => {
    const s = await opened('127.0.0.1');
    const p = s.address().port;
    const file = path.join(tmp, 'b.json');
    fs.writeFileSync(file, JSON.stringify(web(`:${p}`)));
    try {
      fs.writeFileSync(note(), `9 ${Math.floor(Date.now() / 1000)} \n`);
      const out = await start(file);
      assert.ok(out.includes(`port ${p} is taken by another program`) && out.includes(`sudo ss -ltnp 'sport = :${p}'`), out);
      assert.equal(waited(out), 30);
      assert.deepEqual(require('../src/services/webServer').noted(note()), { tries: 10, taken: [String(p)] });
    } finally { s.close(); }
  });
  it('supervisord does not give up, and a new container starts without the old note', () => {
    assert.match(/\[program:caddy\][^[]*/.exec(fs.readFileSync(path.join(ROOT, 'supervisord.conf'), 'utf8'))[0], /startretries=1000000/);
    assert.ok(fs.readFileSync(path.join(ROOT, 'entrypoint.sh'), 'utf8').includes('"$GC_RUN_DIR/caddy-start"'));
  });
});

describe('the administrators hear of it', () => {
  it('after a minute, once, also over a restart; and when it runs again', async () => {
    const W = require('../src/services/webServer');
    const db = require('../src/db/connection').getDb();
    const log = () => db.prepare("SELECT event_type, message, details FROM activity_log WHERE event_type LIKE 'webserver_%' ORDER BY id").all();
    const t = Date.now();
    const gone = async () => false;
    await W.look(t, async () => true);
    for (const s of [0, 20, 40, 59]) await W.look(t + s * 1000, gone);
    assert.equal(log().length, 0, 'a short restart is no news');
    await W.look(t + 61000, gone);
    await W.look(t + 90000, gone);
    assert.deepEqual(log().map((x) => x.event_type), ['webserver_down']);
    W.stop();
    await W.look(t + 100000, gone); await W.look(t + 200000, gone);
    assert.equal(log().length, 1, 'known already');
    await W.look(t + 210000, async () => true); await W.look(t + 220000, async () => true);
    assert.deepEqual(log().map((x) => x.event_type), ['webserver_down', 'webserver_up']);
    assert.equal(W.lookUp('53/udp'), "sudo ss -lunp 'sport = :53'");
    const N = require('../src/services/notifications');
    N.setEmailTypes('resource_alert');
    assert.equal(N.genericMailFor('webserver_down'), true, 'mailed to whoever gets mails about the server');
  });
});
