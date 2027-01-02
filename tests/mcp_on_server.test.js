'use strict';

// Claude Code on the computer GateControl runs on (docs/feature-mcp.md „Auf dem Server-Rechner“): who confirms there, and from where.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { world } = require('./helpers/mcp');

const HERE = '10.8.0.7'; // the server as a device in its own VPN
const ELSE = '10.8.0.40'; // another computer with Claude
const PHONE = '10.8.0.50';
const GATE = '10.8.0.60';
const OUT = '203.0.113.9';
const own = (...list) => ({ interfaces: () => ({ lo: [{ address: '127.0.0.1', internal: true }], eth0: [{ address: '198.51.100.7', internal: false }], wg0: [{ address: '10.8.0.1', internal: false }], ...(list.length ? { 'wg-gc': list.map((address) => ({ address, internal: false })) } : {}) }) });
let w, kim, here, other, onServer, hub, told;
const B = '/api/v1/mcp';
const code = (r) => [r.status, r.body.code];
const row = (id) => w.db.prepare('SELECT * FROM mcp_accesses WHERE id = ?').get(id);
const connect = async (peerId, from, extra = {}) => kim.confirmed('post', `${B}/accesses`, `${B}/accesses/confirm`, { peerId, account: 'demo', ...extra }, from);

before(async () => {
  w = await world();
  require('../src/services/license')._overrideForTest({ api_tokens: true, vpn_peers: -1 });
  onServer = require('../src/services/mcp/onServer');
  hub = require('../src/services/notify/hub');
  const emit = hub.emitMcp;
  hub.emitMcp = (type, o) => { told.push(type); return emit(type, o); };
  kim = await w.person('kim');
  here = w.peer('server', HERE);
  other = w.peer('werkstatt', ELSE);
  w.peer('handy', PHONE);
  w.db.prepare("UPDATE peers SET peer_type = 'gateway' WHERE id = ?").run(w.peer('pi', GATE));
});
after(() => { onServer._setForTest({}); w.teardown(); });
beforeEach(() => { told = []; w.reset(); w.db.prepare('DELETE FROM mcp_accesses').run(); require('../src/services/mcp/accesses').setStopped(null); onServer._setForTest({ ...own(HERE), sees: () => true }); });

describe('which computer it is', () => {
  it('the one with an address of this server; a server in a network of its own asks the person', async () => {
    const say = async (id) => (await kim.get(`${B}/computers/${id}`).expect(200)).body.computer.onServer;
    assert.deepEqual([await say(here), await say(other)], ['yes', 'no']);
    onServer._setForTest({ ...own(), sees: () => false });
    assert.deepEqual([await say(here), await say(other)], ['ask', 'ask']);
  });
  it('is noted when the access is made, by the address or by the answer, and it is part of what is confirmed', async () => {
    const a = (await connect(here, PHONE)).body.access;
    assert.equal(a.onServer, true);
    // what is seen wins over a no
    const n = (await connect(here, PHONE, { account: 'ohne', onServer: false })).body.access;
    assert.deepEqual([n.onServer, row(n.id).on_server], [true, 1]);
    onServer._setForTest({ ...own(), sees: () => false });
    const b = (await connect(other, PHONE, { onServer: true })).body.access;
    assert.deepEqual([b.onServer, row(b.id).on_server], [true, 1]);
    const c = (await kim.post(`${B}/accesses/confirm`, { peerId: other, account: 'zwei', onServer: true }, PHONE).expect(200)).body;
    const r = await kim.post(`${B}/accesses`, { peerId: other, account: 'zwei', onServer: false, confirmation: { passkey: kim.key.get(c.passkeyOptions) } }, PHONE);
    assert.deepEqual(code(r), [409, 'confirm_expired'], 'confirmed with a yes, sent with a no');
    assert.deepEqual(code(await kim.post(`${B}/accesses/confirm`, { peerId: other, account: 'drei' }, PHONE)), [400, 'on_server_unknown'], 'no answer is not a no');
    assert.equal((await connect(other, PHONE, { account: 'vier', onServer: false })).body.access.onServer, false);
    assert.equal((await kim.post(`${B}/accesses/confirm`, { peerId: other, account: 'drei', onServer: 'ja' }, PHONE)).body.code, 'invalid');
    assert.deepEqual(told.filter((x) => x === 'mcp_access_server'), [], 'it was on the page');
  });
  it('Claude in the cloud has no computer: the rule is not for it', () => {
    const A = require('../src/services/mcp/accesses');
    const cloud = { id: 99, kind: 'cloud', peer_id: null, on_server: 0 };
    assert.deepEqual([A.wrongPlace(OUT, cloud), A.wrongPlace(HERE, cloud), onServer.holds(cloud)], [null, null, false]);
  });
  it('an access from before: told once, stays on, and the note stays when the address is away', async () => {
    onServer._setForTest(own());
    const a = (await connect(here, OUT)).body.access;
    assert.equal(a.onServer, false);
    told = [];
    onServer._setForTest(own(HERE));
    onServer.watch(); onServer.watch();
    onServer._setForTest(own());
    onServer.watch();
    assert.deepEqual(told, ['mcp_access_server']);
    assert.deepEqual([row(a.id).on_server, row(a.id).enabled], [1, 1]);
    assert.ok(onServer.holds(row(a.id)));
    for (const l of ['de', 'en']) for (const k of ['push.type.mcp_access_server', 'push.body.mcp_access_server', 'mcp.ui.log.on_server', 'mcp.err.over_vpn', 'net_trial.err.over_vpn']) assert.ok(require(`../src/i18n/${l}.json`)[k], k);
  });
});

describe('who confirms', () => {
  const REFUSED = [[OUT, 'over_vpn'], ['198.51.100.7', 'over_vpn'], ['10.8.0.1', 'over_vpn'], [GATE, 'over_vpn'], ['10.8.0.99', 'over_vpn'], [HERE, 'same_computer'], [`::ffff:${HERE}`, 'same_computer'], ['2001:db8::7', 'over_vpn']];
  it('only another device in the VPN: connecting, requests, looser areas, access for a while, resuming', async () => {
    for (const [from, why] of REFUSED) assert.deepEqual(code(await kim.post(`${B}/accesses/confirm`, { peerId: here, account: 'demo' }, from)), [403, why], from);
    const a = (await connect(here, PHONE)).body.access;
    const r = await w.propose(a, [['set', 'a', 2]]);
    for (const [from, why] of REFUSED) {
      assert.deepEqual(code(await kim.post(`${B}/requests/${r.id}/confirm`, { digest: r.digest }, from)), [403, why], from);
      const seen = (await kim.get(`${B}/requests/${r.id}`, from)).body.request;
      if (from === OUT) assert.deepEqual([seen.can, seen.whyNot], [{ approve: false, reject: true }, why]);
      assert.deepEqual(code(await kim.post(`${B}/accesses/${a.id}/confirm`, { areas: { home: 'alone' } }, from)), [403, why], from);
      assert.deepEqual(code(await kim.post(`${B}/accesses/${a.id}/full/confirm`, { minutes: 15 }, from)), [403, why], from);
    }
    // begun on the phone, sent from elsewhere
    const c = (await kim.post(`${B}/requests/${r.id}/confirm`, { digest: r.digest }, PHONE).expect(200)).body;
    assert.deepEqual(code(await kim.post(`${B}/requests/${r.id}/approve`, { digest: r.digest, confirmation: { passkey: kim.key.get(c.passkeyOptions) } }, OUT)), [403, 'over_vpn']);
    assert.equal((await w.approve(kim, r, PHONE)).status, 202);
    assert.equal((await w.rest(r.id)).state, 'done');
    await kim.post(`${B}/stop`, {}, HERE).expect(200);
    assert.deepEqual(code(await kim.post(`${B}/resume/confirm`, {}, OUT)), [403, 'over_vpn']);
    assert.equal((await kim.confirmed('post', `${B}/resume`, `${B}/resume/confirm`, {}, PHONE)).status, 200);
  });
  it('rejecting, stopping, stricter areas and switching off work from anywhere', async () => {
    const a = (await connect(here, PHONE)).body.access;
    for (const from of [OUT, GATE, HERE]) { const r = await w.propose(a, [['set', 'a', 2]]); await kim.post(`${B}/requests/${r.id}/reject`, {}, from).expect(200); }
    await kim.put(`${B}/accesses/${a.id}`, { areas: { devices: 'off' } }, OUT).expect(200);
    await kim.post(`${B}/stop`, {}, OUT).expect(200);
    await kim.put(`${B}/accesses/${a.id}`, { enabled: false }, OUT).expect(200);
  });
  it('a device that is switched off or has ended does not count', async () => {
    const a = (await connect(here, PHONE)).body.access;
    const r = await w.propose(a, [['set', 'a', 2]]);
    for (const [off, on] of [['enabled = 0', 'enabled = 1'], ["expires_at = '2020-01-01T00:00:00.000Z'", 'expires_at = NULL']]) {
      w.db.prepare(`UPDATE peers SET ${off} WHERE name = 'handy'`).run();
      assert.deepEqual(code(await kim.post(`${B}/requests/${r.id}/confirm`, { digest: r.digest }, PHONE)), [403, 'over_vpn'], off);
      w.db.prepare(`UPDATE peers SET ${on} WHERE name = 'handy'`).run();
    }
  });
  it('the sender nobody can name (the port of this server) does not count', () => {
    for (const ip of [null, undefined, '', '127.0.0.1', 'x']) assert.equal(onServer.otherDevice(ip, here), false);
    assert.equal(onServer.otherDevice(PHONE, here), true);
  });
  it('an access on another computer stays as it was', async () => {
    await connect(here, PHONE);
    const b = (await connect(other, OUT)).body.access;
    const r = await w.propose(b, [['set', 'b', 2]]);
    assert.equal((await w.approve(kim, r, OUT)).status, 202);
    assert.equal((await w.rest(r.id)).state, 'done');
  });
});

describe('Claude in the cloud, while Claude Code works on the server', () => {
  const NAME = 'claude.example.com';
  let S, A, pk;
  before(() => {
    [S, A] = ['cloudSignIn', 'accesses'].map((m) => require(`../src/services/mcp/${m}`));
    pk = w.db.prepare('SELECT id FROM admin_passkeys WHERE user_id = ? ORDER BY id').get(kim.id).id;
  });
  beforeEach(() => { S.clear(); w.db.prepare('INSERT INTO mcp_cloud (id, domain, on_at) VALUES (1, ?, 1)').run(NAME); require('../src/services/reauth')._resetForTest(); });
  after(() => S.clear());
  const asked = () => {
    const link = S.open(kim.id, pk);
    return S.authorize({ response_type: 'code', client_id: S.CLIENT, redirect_uri: S.CALLBACK, code_challenge: 'a'.repeat(43), code_challenge_method: 'S256', resource: `https://${NAME}/mcp/${link.path}`, state: 's' });
  };
  const cloud = () => { const id = A.addCloud(kim.id, { passkeyId: pk, sees: ['state', 'devices'] }); w.db.prepare('UPDATE mcp_accesses SET cloud_path = ? WHERE id = ?').run(S.linkOf(kim.id) ? S.linkOf(kim.id).path : S.open(kim.id, pk).path, id); return id; };
  /** Everything that gives it more: [name, path to begin, path to do it, method, body] */
  const more = () => {
    const ticket = asked();
    const id = cloud();
    return [
      ['a new connection or a longer one', `${B}/cloud/open/confirm`, `${B}/cloud/open`, 'post', { passkey: pk }],
      ['agreeing to one', `${B}/cloud/connect/${ticket}/confirm`, `${B}/cloud/connect/${ticket}/agree`, 'post', { sees: ['state'] }],
      ['agreeing to one that may propose changes', `${B}/cloud/connect/${ticket}/confirm`, `${B}/cloud/connect/${ticket}/agree`, 'post', { sees: ['devices'], changes: true }],
      ['changes later', `${B}/accesses/${id}/confirm`, `${B}/accesses/${id}`, 'put', { areas: { devices: 'ask' } }],
      ['more to see', `${B}/accesses/${id}/confirm`, `${B}/accesses/${id}`, 'put', { sees: require('../src/services/mcp/cloud').NAMES }],
    ];
  };
  it('whatever gives it more is for another device in the VPN: at the start, and again when it is done', async () => {
    await connect(here, PHONE);
    for (const [what, begin, go, method, body] of more()) {
      for (const from of [OUT, HERE, GATE, undefined]) assert.deepEqual(code(await kim.post(begin, body, from)), [403, 'cloud_over_vpn'], `${what} from ${from}`);
      const c = (await kim.post(begin, body, PHONE).expect(200)).body;
      assert.deepEqual(code(await kim[method](go, { ...body, confirmation: { passkey: kim.key.get(c.passkeyOptions) } }, OUT)), [403, 'cloud_over_vpn'], `${what}: begun on the phone, sent from outside`);
    }
    // (a new connection takes the place of the one that waited: each on its own)
    for (const i of more().keys()) { const [what, begin, go, method, body] = more()[i]; assert.ok([200, 201].includes((await kim.confirmed(method, go, begin, body, PHONE)).status), what); }
  });
  it('switching it on as well; the pages say so', async () => {
    await connect(here, PHONE);
    w.db.prepare('UPDATE mcp_cloud SET on_at = NULL').run();
    assert.deepEqual(code(await kim.post(`${B}/cloud/open/confirm`, { passkey: pk, domain: NAME }, OUT)), [403, 'cloud_over_vpn']);
    const see = async (from) => { const c = (await kim.get(`${B}/cloud`, from)).body; return [c.elsewhere, c.overVpn && c.overVpn.until]; };
    assert.match((await kim.get(`${B}/cloud`, OUT)).body.overVpn.text, /VPN/);
    assert.deepEqual([await see(OUT), await see(PHONE)], [[true, null], [false, null]]);
    w.db.prepare('UPDATE mcp_cloud SET on_at = 1').run();
    const t = asked();
    assert.deepEqual([(await kim.get(`${B}/cloud/connect/${t}`, OUT)).body.ask.overVpn.until, (await kim.get(`${B}/cloud/connect/${t}`, PHONE)).body.ask.overVpn], [null, null]);
  });
  it('less, rejecting, cancelling and ending work from anywhere; what is there stays as it is', async () => {
    await connect(here, PHONE);
    const t = asked();
    const id = cloud();
    assert.equal(A.problemOf(row(id)), null);
    assert.equal(A.wrongPlace(OUT, row(id)), null, 'its requests: the passkey, from anywhere');
    await kim.put(`${B}/accesses/${id}`, { sees: [] }, OUT).expect(200);
    await kim.post(`${B}/cloud/connect/${t}/refuse`, {}, OUT).expect(200);
    await kim.del(`${B}/cloud/open`, {}, OUT).expect(200);
    await kim.del(`${B}/accesses/${id}`, {}, OUT).expect(200);
    await kim.del(`${B}/cloud`, {}, OUT).expect(200);
  });
  it('nobody who never had an access on the server notices anything, whatever else ends', async () => {
    const a = (await connect(other, PHONE)).body.access;
    assert.equal((await kim.post(`${B}/cloud/open/confirm`, { passkey: pk }, OUT)).status, 200);
    await kim.del(`${B}/accesses/${a.id}`, {}, OUT).expect(200);
    assert.deepEqual([A.cloudFrom(OUT), A.serverAt(OUT)], [null, null]);
  });
});

describe('for a day after the access on the server has ended', () => {
  const DAY = 24 * 3600000;
  const A = () => require('../src/services/mcp/accesses');
  const until = (now) => { const x = A().serverAt(OUT, now); return x && x.until && Date.parse(x.until); };
  const pk = () => w.db.prepare('SELECT id FROM admin_passkeys WHERE user_id = ? ORDER BY id').get(kim.id).id;
  const doorOn = () => { const S = require('../src/services/mcp/cloudSignIn'); S.clear(); w.db.prepare("INSERT INTO mcp_cloud (id, domain, on_at) VALUES (1, 'claude.example.com', 1)").run(); };
  // a login of its own: one may decide 120 times in ten minutes
  before(async () => { kim = await w.person('lea'); });
  after(() => require('../src/services/mcp/cloudSignIn').clear());

  it('taken away: counted from that moment, kept in the database; the answer says from when on it works again', async () => {
    doorOn();
    const a = (await connect(here, PHONE)).body.access;
    assert.deepEqual(A().serverAt(OUT), { until: null }, 'as long as it is there: no time');
    await kim.del(`${B}/accesses/${a.id}`, {}, OUT).expect(200);
    const end = row(a.id).revoked_at;
    assert.equal(until(), end + DAY);
    const r = await kim.post(`${B}/cloud/open/confirm`, { passkey: pk() }, OUT);
    assert.deepEqual([...code(r), Date.parse(r.body.until)], [403, 'cloud_over_vpn', end + DAY]);
    assert.match(r.body.error, /(morgen|tomorrow), \d\d:\d\d/);
    const c = (await kim.get(`${B}/cloud`, OUT)).body;
    assert.deepEqual([c.elsewhere, Date.parse(c.overVpn.until), /(morgen|tomorrow), /.test(c.overVpn.text)], [true, end + DAY, true]);
    assert.equal((await kim.post(`${B}/cloud/open/confirm`, { passkey: pk() }, PHONE)).status, 200, 'the phone in the VPN all the time');
    assert.deepEqual(code(await kim.post(`${B}/cloud/open/confirm`, { passkey: pk() }, HERE)), [403, 'cloud_over_vpn']);
    // a day later, and with a clock that was set back in between: never longer than a day
    assert.deepEqual([until(end + DAY - 1), until(end + DAY)], [end + DAY, null]);
    assert.equal(until(end - 5 * DAY), end - 4 * DAY);
  });
  it('„Wieder erlauben“ and a trial of Claude as well', async () => {
    const a = (await connect(here, PHONE)).body.access;
    A().setStopped({ by: 'kim', at: Date.now() });
    await kim.del(`${B}/accesses/${a.id}`, {}, OUT).expect(200);
    const r = await kim.post(`${B}/resume/confirm`, {}, OUT);
    assert.deepEqual([...code(r), /(morgen|tomorrow), /.test(r.body.error)], [403, 'over_vpn', true]);
    assert.equal((await kim.post(`${B}/resume/confirm`, {}, PHONE)).status, 200);
  });
  it('its computer or its person deleted: counted from the last round that saw it', async () => {
    const id = w.peer('server-zwei', '10.8.0.8');
    onServer._setForTest({ ...own('10.8.0.8'), sees: () => true });
    const a = (await connect(id, PHONE)).body.access;
    const t = Date.now();
    onServer.watch(t - 3 * 3600000);
    w.db.prepare('DELETE FROM peers WHERE id = ?').run(id);
    onServer.watch(t);
    assert.deepEqual([row(a.id).peer_id, row(a.id).revoked_at, until()], [null, null, t - 3 * 3600000 + DAY]);
    // taken away afterwards: the day does not begin anew
    await kim.del(`${B}/accesses/${a.id}`, {}, OUT).expect(200);
    assert.equal(until(), t - 3 * 3600000 + DAY);

    onServer._setForTest({ ...own(HERE), sees: () => true });
    const b = (await connect(here, PHONE, { account: 'eins' })).body.access;
    onServer.watch(t - 3600000);
    w.db.prepare('UPDATE mcp_accesses SET owner_user_id = NULL WHERE id = ?').run(b.id);
    onServer.watch(t);
    assert.equal(until(), t - 3600000 + DAY);
  });
  it('GateControl was down for days: it looks right at the start, so that a computer deleted just after it still counts for a day', async () => {
    const id = w.peer('server-drei', '10.8.0.9');
    onServer._setForTest({ ...own('10.8.0.9'), sees: () => true });
    const a = (await connect(id, PHONE)).body.access;
    onServer.watch(Date.now() - 3 * DAY);
    const mcp = require('../src/services/mcp');
    mcp.halt();
    const t = Date.now();
    await mcp.start();
    mcp.halt();
    w.db.prepare('DELETE FROM peers WHERE id = ?').run(id);
    assert.ok(until() >= t + DAY, 'counted from the start');
    await kim.del(`${B}/accesses/${a.id}`, {}, OUT).expect(200);
  });
  it('renamed, disabled, put elsewhere or switched off: it is still there, so the rule is as well', async () => {
    const a = (await connect(here, PHONE)).body.access;
    onServer._setForTest({ ...own(), sees: () => true });
    for (const sql of ["UPDATE peers SET name = 'anders' WHERE id = ?", 'UPDATE peers SET enabled = 0 WHERE id = ?', "UPDATE peers SET expires_at = '2000-01-01T00:00:00Z' WHERE id = ?", "UPDATE peers SET peer_type = 'gateway' WHERE id = ?", "UPDATE peers SET allowed_ips = '10.8.0.99/32' WHERE id = ?"]) {
      w.db.prepare(sql).run(here);
      onServer.watch();
      assert.deepEqual(A().serverAt(OUT), { until: null }, sql);
    }
    w.db.prepare("UPDATE peers SET name = 'server', enabled = 1, expires_at = NULL, peer_type = 'regular', allowed_ips = ? WHERE id = ?").run(`${HERE}/32`, here);
    await kim.put(`${B}/accesses/${a.id}`, { enabled: false }, OUT).expect(200);
    assert.deepEqual(A().serverAt(OUT), { until: null });
  });
  it('the words for the moment', () => {
    const { soon } = require('../src/services/mcp/factors');
    const at = (d, h) => { const x = new Date(); x.setDate(x.getDate() + d); x.setHours(h, 20, 0, 0); return x.getTime(); };
    const noon = at(0, 12);
    const tz = require('../src/services/notify/router').serverTz();
    const time = (ms) => new Intl.DateTimeFormat('de-DE', { timeStyle: 'short', timeZone: tz }).format(new Date(ms));
    assert.equal(soon(noon + 86400000, 'de', noon), `morgen, ${time(noon + 86400000)} Uhr`);
    assert.equal(soon(noon + 60000, 'de', noon), `heute, ${time(noon + 60000)} Uhr`);
    assert.match(soon(noon + 86400000, 'en', noon), /^tomorrow, \d\d:\d\d$/);
  });
});
