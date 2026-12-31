'use strict';

// The server's own log, switched on, while people really sign in: what Claude Code may read of the logs does not move
// (docs/feature-mcp.md „Was read ist“).

process.env.GC_SERVER_LOG = 'on';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const supertest = require('supertest');
const { teardown } = require('./helpers/setup');
const { world, PASSWORD } = require('./helpers/mcp');

const FILE = path.join(process.env.GC_SERVER_LOG_DIR, 'server.log');

describe('the log and the people', () => {
  let w, kim, logger, gateway, ask;
  before(async () => {
    w = await world();
    kim = await w.person('kim');
    logger = require('../src/utils/logger');
    logger.level = 'debug'; // helpers/setup keeps it silent
    gateway = Number(w.db.prepare("INSERT INTO peers (name, public_key, allowed_ips, enabled, peer_type) VALUES ('haus', 'pk-haus', '10.8.0.99/32', 1, 'gateway')").run().lastInsertRowid);
    const read = require('../src/services/mcp/read');
    const catalog = require('../src/services/mcp/catalog');
    ask = async (params = {}) => {
      await logger.serverLogFile.stream.flush();
      const out = {};
      for (const id of ['logs.all', 'logs.figures', 'logs.server', 'logs.errors']) out[id] = (await read.run(catalog.get(id), id === 'logs.errors' ? {} : (id === 'logs.server' ? {} : params), { accessId: 1, userId: kim.id })).result;
      return out;
    };
  });
  after(() => teardown());
  const written = () => (fs.existsSync(FILE) ? fs.readFileSync(FILE, 'utf8') : '').split('\n').filter(Boolean).map((l) => JSON.parse(l));

  it('signing in, failing to and signing out changes nothing', async () => {
    logger.error({ err: 'disk full', peerId: gateway }, 'something of the server broke');
    const a = await ask();
    assert.equal(a['logs.server'].entries.length, 1, JSON.stringify(a['logs.server']));
    assert.equal(a['logs.errors'].problems.length, 1);
    const from = written().length;

    const s = supertest.agent(w.app);
    const token = async (url) => (await s.get(url)).text.match(/name="_csrf"\s+value="([^"]+)"/)[1];
    for (const [password, form] of [['wrong', null], [PASSWORD, 'from yesterday'], [PASSWORD, null]]) {
      const now = await token('/login'); // first the cookie, then the form
      await s.post('/login').type('form').send({ username: 'kim', password, _csrf: form || now });
    }
    const page = (await s.get('/profile')).text;
    await s.post('/logout').type('form').send({ _csrf: (page.match(/csrfToken:\s*'([^']+)'/) || [])[1] });
    const b = await ask();
    const lines = written().slice(from).map((x) => x.msg);
    for (const m of ['Failed login attempt', 'invalid csrf token', 'Successful login', 'User logged out']) assert.ok(lines.includes(m), `the log says „${m}“: ${lines.join(' | ')}`);
    assert.deepEqual(b, a);
  });

  it('a line that names a person or their device is not there, one about a gateway is', async () => {
    const phone = w.peer('handy', '10.8.0.71', kim.id);
    const before_ = await ask();
    for (const x of [{ username: 'kim' }, { userId: kim.id }, { user_id: kim.id }, { tokenId: 3 }, { peerId: phone }, { peerIds: [gateway, phone] }, { ip: '203.0.113.9' }, { client_ip: '203.0.113.9' }, { mac: 'aa:bb:cc:dd:ee:ff' }, { email: 'kim@example.com' }, { extra: { userId: 1 } }, { list: [{ a: { userId: 1 } }] }, ...['displayName', 'device', 'hostName', 'peerName', 'clientName', 'who', 'by', 'to', 'phone', 'label', 'uid', 'session', 'ua'].map((x) => ({ [x]: 'olaf' }))]) logger.warn(x, 'noticed');
    logger.info('all is well');
    assert.deepEqual(await ask(), before_);
    logger.warn({ peerId: gateway, code: 'x' }, 'gateway is slow');
    const c = await ask();
    assert.equal(c['logs.server'].entries.length, before_['logs.server'].entries.length + 1);
    assert.equal(c['logs.figures'].total, before_['logs.figures'].total + 1);
  });

  it('the pages of the administrator still show everything', async () => {
    const r = await kim.get('/api/v1/logs/server?limit=100').expect(200);
    assert.ok(r.body.entries.some((x) => x.msg === 'Successful login'));
  });

  it('nothing but warnings and errors can be asked for', () => {
    const { schemaOf, get, parse } = require('../src/services/mcp/catalog');
    assert.deepEqual(schemaOf(get('logs.all')).properties.level.enum, ['error', 'warn']);
    assert.throws(() => parse(get('logs.all'), { level: 'info' }));
    assert.throws(() => parse(get('logs.all'), { people: '1' }));
  });
});
