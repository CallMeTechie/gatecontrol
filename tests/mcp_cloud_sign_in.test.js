'use strict';

// How Claude in the cloud gets in (docs/feature-mcp-cloud.md „Anmeldung“): one client, one address to go back to, the person
// with the passkey she chose, keys that are good for one address and for a short time, and nothing at all while it is off.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const supertest = require('supertest');
const { world } = require('./helpers/mcp');

const HOST = 'claude.example.com';
const B = '/api/v1/mcp';
const META = 'io.modelcontextprotocol/';
let w, kim, lisa, S, accesses, store, pk;
const verifier = 'v'.repeat(64);
const s256 = (v) => crypto.createHash('sha256').update(v).digest('base64url');
const CLAUDE = '160.79.104.10'; // one of the addresses it comes from (cloudRange.js)
const at = (method, path) => supertest(w.app)[method](path).set('Host', HOST).set('X-Forwarded-For', CLAUDE).set('X-GC-Cloud', '1');
const form = (path, b) => at('post', path).type('form').send(b);
const row = (id) => w.db.prepare('SELECT * FROM mcp_accesses WHERE id = ?').get(id);
const resource = (link) => `https://${HOST}/mcp/${link.path}`;
const query = (link, extra = {}) => ({ response_type: 'code', client_id: S.CLIENT, redirect_uri: S.CALLBACK, code_challenge: s256(verifier), code_challenge_method: 'S256', resource: resource(link), state: 'st-1', ...extra });
const exchange = (code, link, extra = {}) => form('/oauth/token', { grant_type: 'authorization_code', client_id: S.CLIENT, redirect_uri: S.CALLBACK, code, code_verifier: verifier, resource: resource(link), ...extra });
const renew = (refresh, extra = {}) => form('/oauth/token', { grant_type: 'refresh_token', client_id: S.CLIENT, refresh_token: refresh, ...extra });
const mcp = (path, key, method = 'tools/list', params = {}) => at('post', `/mcp/${path}`).set({ ...(key ? { Authorization: `Bearer ${key}` } : {}), 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': method, ...(params.name ? { 'Mcp-Name': params.name } : {}) })
  .send({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: { [`${META}protocolVersion`]: '2026-07-28', [`${META}clientCapabilities`]: {} } } });

/** The person opened the door, Claude sent her browser. → { link, ticket } */
async function asked(who = kim, extra) {
  const link = S.open(who.id, w.db.prepare('SELECT id FROM admin_passkeys WHERE user_id = ? ORDER BY id').get(who.id).id);
  const to = (await supertest(w.app).get('/oauth/authorize').query(query(link, extra)).expect(302)).headers.location;
  return { link, ticket: decodeURIComponent(to).split('/').pop() };
}
/** … and she agrees. → { link, code, back } */
async function agreed(sees = ['state'], who = kim) {
  const { link, ticket } = await asked(who);
  const p = `${B}/cloud/connect/${ticket}`;
  const r = await who.confirmed('post', `${p}/agree`, `${p}/confirm`, { sees });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const back = new URL(r.body.redirect);
  return { link, ticket, code: back.searchParams.get('code'), back };
}
async function connected(sees, who) {
  const a = await agreed(sees, who);
  const t = (await exchange(a.code, a.link).expect(200)).body;
  return { ...a, ...t, access: store.accesses().find((x) => x.cloud_path === a.link.path) };
}

before(async () => {
  w = await world();
  kim = await w.person('kim');
  lisa = await w.person('lisa');
  [S, accesses, store] = ['cloudSignIn', 'accesses', 'store'].map((m) => require(`../src/services/mcp/${m}`));
  pk = w.db.prepare('SELECT id FROM admin_passkeys WHERE user_id = ?').get(kim.id).id;
});
after(() => w.teardown());
beforeEach(() => {
  w.reset();
  if (accesses.stopped()) accesses.setStopped(null);
  S.clear();
  w.db.prepare("DELETE FROM mcp_accesses WHERE kind = 'cloud'").run();
  w.db.prepare('INSERT INTO mcp_cloud (id, domain, on_at) VALUES (1, ?, 1)').run(HOST);
  require('../src/services/reauth')._resetForTest();
  const limits = require('../src/middleware/rateLimit');
  limits.mcpCloudLimiter.resetKey('mcp-cloud:nobody'); limits.mcpCloudTokenLimiter.resetKey('mcp-cloud-token:nobody');
  limits.mcpAuthorizeLimiter.resetKey('mcp-authorize:::ffff:127.0.0.1'); limits.mcpAuthorizeLimiter.resetKey('mcp-authorize:127.0.0.1');
});

describe('the whole way', () => {
  it('address, documents, consent, keys, a call; and it is the access the person confirmed', async () => {
    const { link, ticket } = await asked();
    const no = await mcp(link.path).expect(401);
    assert.equal(no.headers['www-authenticate'], `Bearer resource_metadata="https://${HOST}/.well-known/oauth-protected-resource/mcp/${link.path}"`);
    const r = (await at('get', `/.well-known/oauth-protected-resource/mcp/${link.path}`).expect(200)).body;
    assert.deepEqual([r.resource, r.authorization_servers], [resource(link), [resource(link)]]);
    const m = (await at('get', `/.well-known/oauth-authorization-server/mcp/${link.path}`).expect(200)).body;
    assert.deepEqual([m.issuer, m.token_endpoint, m.code_challenge_methods_supported, m.token_endpoint_auth_methods_supported, m.client_id_metadata_document_supported, m.registration_endpoint], [resource(link), `https://${HOST}/oauth/token`, ['S256'], ['none'], true, undefined]);
    assert.match(m.authorization_endpoint, /^http:\/\/localhost:3000\/oauth\/authorize$/);

    const page = await kim.get(`/settings/mcp/connect/${ticket}`).expect(200);
    assert.ok(page.text.includes(`data-connect="${ticket}"`) && page.text.includes('/js/claude-connect.js'));
    assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
    const ask = (await kim.get(`${B}/cloud/connect/${ticket}`).expect(200)).body.ask;
    assert.deepEqual([ask.person, ask.client, ask.back, ask.days, ask.sections.length], ['Name kim', 'claude.ai', 'claude.ai', 30, 5]);

    const p = `${B}/cloud/connect/${ticket}`;
    const back = new URL((await kim.confirmed('post', `${p}/agree`, `${p}/confirm`, { sees: ['state', 'home'] })).body.redirect);
    assert.equal(back.origin + back.pathname, S.CALLBACK);
    assert.deepEqual([back.searchParams.get('state'), back.searchParams.get('iss')], ['st-1', resource(link)]);
    const t = await exchange(back.searchParams.get('code'), link).expect(200);
    assert.equal(t.headers['cache-control'], 'no-store');
    assert.deepEqual([t.body.token_type, t.body.expires_in], ['Bearer', 900]);
    const a = store.accesses().find((x) => x.kind === 'cloud');
    assert.deepEqual([accesses.seesOf(a), a.passkey_id, a.owner_user_id, accesses.problemOf(a)], [['state', 'home'], pk, kim.id, null]);
    const tools = (await mcp(link.path, t.body.access_token).expect(200)).body.result.tools.map((x) => x.name);
    assert.ok(tools.includes('gc_read') && !tools.includes('gc_web_address'));
    const s = JSON.parse((await mcp(link.path, t.body.access_token, 'tools/call', { name: 'gc_status', arguments: {} }).expect(200)).body.result.content[0].text);
    assert.equal(s.sections.home, 'allowed');
  });

  it('keys stand in the table only as a hash, and in no answer about the access', async () => {
    const c = await connected();
    const dump = JSON.stringify(['mcp_cloud_tokens', 'mcp_cloud_codes', 'mcp_accesses', 'activity_log'].map((t) => w.db.prepare(`SELECT * FROM ${t}`).all()));
    for (const x of [c.access_token, c.refresh_token, c.code]) assert.ok(!dump.includes(x) && !dump.includes(x.slice(4)));
    assert.ok(!(await kim.get(B)).text.includes(c.link.path));
  });
});

describe('asking', () => {
  it('goes back nowhere unless everything fits; what is wrong is not said', async () => {
    const link = S.open(kim.id, pk);
    const bad = [{ client_id: 'https://claude.example.com/client' }, { client_id: `${S.CLIENT}/` }, { redirect_uri: 'https://example.com/cb' }, { redirect_uri: `${S.CALLBACK}/` }, { redirect_uri: `${S.CALLBACK}?x=1` }, { redirect_uri: 'http://claude.ai/api/mcp/auth_callback' }, { response_type: 'token' },
      { code_challenge_method: 'plain' }, { code_challenge: '' }, { code_challenge: 'x'.repeat(42) }, { resource: `https://${HOST}/mcp/${'a'.repeat(26)}` }, { resource: `https://${HOST}` }, { resource: `https://example.com/mcp/${link.path}` }, { resource: `${resource(link)}/` }, { state: 'x'.repeat(2049) }, { client_id: [S.CLIENT, S.CLIENT] }, { state: ['a', 'b'] }];
    const texts = new Set();
    for (const b of bad) { const r = await supertest(w.app).get('/oauth/authorize').query(query(link, b)); assert.equal(r.status, 404, JSON.stringify(b)); assert.equal(r.headers.location, undefined); texts.add(r.text.replace(/nonce[^"']*["'][^"']+["']/g, '').length); require('../src/middleware/rateLimit').mcpAuthorizeLimiter.resetKey('mcp-authorize:127.0.0.1'); require('../src/middleware/rateLimit').mcpAuthorizeLimiter.resetKey('mcp-authorize:::ffff:127.0.0.1'); }
    for (const k of ['client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'resource', 'response_type']) { const q = query(link); delete q[k]; assert.equal(S.authorize(q), null, k); }
    assert.ok(S.authorize(query(link)));
    assert.ok(S.authorize((({ state, ...q }) => q)(query(link))), 'without a state');
    assert.equal(texts.size, 1);
  });

  it('only while the person has the door open', async () => {
    const link = S.open(kim.id, pk, Date.now() - 31 * 60000);
    assert.equal(S.authorize(query(link)), null);
    w.db.prepare('UPDATE mcp_cloud_links SET until = ?').run(Date.now() + 86400000);
    assert.equal(S.authorize(query(link)), null, 'longer than it can have been opened');
    const again = S.open(kim.id, pk);
    assert.notEqual(again.path, link.path, 'nobody connected: another address');
    const { ticket } = { ticket: S.authorize(query(again)) };
    assert.ok(ticket);
    S.open(kim.id, pk);
    assert.equal((await kim.get(`${B}/cloud/connect/${ticket}`)).status, 404, 'opened anew: what was asked before is over');
  });

  it('only for her: somebody else, also an administrator, hears the same as about nothing', async () => {
    const { ticket } = await asked();
    const p = `${B}/cloud/connect/${ticket}`;
    const none = `${B}/cloud/connect/aut_${'0'.repeat(24)}`;
    for (const [who, path] of [[lisa, p], [kim, none], [lisa, none]]) {
      for (const [m, rest] of [['get', ''], ['post', '/confirm'], ['post', '/agree'], ['post', '/refuse']]) { const r = await who[m](path + rest, { sees: ['state'] }); assert.deepEqual([r.status, r.body.code], [404, 'not_found'], path + rest); }
    }
    assert.equal((await supertest(w.app).get(p)).status, 401);
    assert.equal((await kim.get(p)).status, 200, 'still there for her');
    assert.equal((await kim.get('/settings/mcp/connect/x')).headers.location, '/settings/mcp');
  });

  it('agreeing takes her passkey for exactly these sections; refusing tells Claude', async () => {
    const { ticket } = await asked();
    const p = `${B}/cloud/connect/${ticket}`;
    assert.equal((await kim.post(`${p}/agree`, { sees: ['state'] })).body.code, 'confirm_required');
    const c = (await kim.post(`${p}/confirm`, { sees: ['state'] }).expect(200)).body;
    assert.deepEqual([c.methods.totp, c.passkeyOptions.allowCredentials.length], [false, 1]);
    assert.ok((await kim.post(`${p}/agree`, { sees: ['state', 'devices'], confirmation: { passkey: kim.key.get(c.passkeyOptions) } })).status >= 400);
    for (const sees of [undefined, 'state', ['people'], ['state', 'state']]) assert.equal((await kim.post(`${p}/confirm`, { sees })).body.code, 'invalid');
    const r = new URL((await kim.post(`${p}/refuse`).expect(200)).body.redirect);
    assert.deepEqual([r.origin + r.pathname, r.searchParams.get('error'), r.searchParams.get('code'), r.searchParams.get('state')], [S.CALLBACK, 'access_denied', null, 'st-1']);
    assert.equal((await kim.get(p)).status, 404);
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM mcp_cloud_codes').get().n, 0);
  });

  it('after the sign-in the browser comes back to the page', async () => {
    const { ticket } = await asked();
    const { safeApprovalsLink } = require('../src/middleware/auth');
    const to = `/settings/mcp/connect/${ticket}`;
    assert.equal(safeApprovalsLink(to), to);
    for (const bad of [`${to}/x`, `${to}?a=1`, `${to}\n`, `/${to}`, to.toUpperCase()]) assert.equal(safeApprovalsLink(bad), null, bad);
    assert.equal((await kim.get(`/login?returnTo=${encodeURIComponent(to)}`)).headers.location, to);
  });
});

describe('a code', () => {
  const wrong = async (extra, prepare = () => {}) => { const a = await agreed(); prepare(a); const r = await exchange(a.code, a.link, extra); assert.deepEqual([r.status, r.body.error], [400, 'invalid_grant'], JSON.stringify(extra)); assert.equal((await exchange(a.code, a.link)).body.error, 'invalid_grant', 'used up by the first try'); assert.equal(store.accesses().filter((x) => x.kind === 'cloud').length, 0); };
  it('needs the verifier, the address to go back to and the address it is for', async () => {
    for (const extra of [{ code_verifier: 'w'.repeat(64) }, { code_verifier: s256(verifier) }, { code_verifier: '' }, { redirect_uri: 'https://example.com' }, { resource: `https://${HOST}/mcp/${'a'.repeat(26)}` }]) await wrong(extra);
  });
  it('is over after a minute, when the sign-in changed, when she ended it', async () => {
    await wrong({}, () => w.db.prepare('UPDATE mcp_cloud_codes SET made_at = made_at - 61000').run());
    await wrong({}, () => w.db.prepare("UPDATE users SET email = 'x' || id || '@example.com' WHERE id = ?").run(kim.id));
    await wrong({}, () => w.db.prepare('DELETE FROM mcp_cloud_links').run());
  });
  it('counts once; coming back it ends the access it gave', async () => {
    const c = await connected();
    await mcp(c.link.path, c.access_token).expect(200);
    assert.equal((await exchange(c.code, c.link)).body.error, 'invalid_grant');
    await mcp(c.link.path, c.access_token).expect(401);
    assert.equal(row(c.access.id).enabled, 0);
  });
  it('another client, a secret, another kind of grant', async () => {
    const a = await agreed();
    assert.deepEqual([(await exchange(a.code, a.link, { client_id: 'x' })).status, (await exchange(a.code, a.link, { client_secret: 'x' })).body.error, (await exchange(a.code, a.link, { grant_type: 'client_credentials' })).body.error], [401, 'invalid_client', 'unsupported_grant_type']);
    assert.equal((await form('/oauth/token', `grant_type=authorization_code&client_id=${encodeURIComponent(S.CLIENT)}&code=a&code=b`)).body.error, 'invalid_request');
    assert.equal((await at('post', '/oauth/token').send({ grant_type: 'authorization_code' })).status, 401, 'no form');
    await exchange(a.code, a.link).expect(200);
  });
});

describe('keys', () => {
  it('each renewal gives a new pair; an old one that comes back ends the access and she hears of it', async () => {
    const c = await connected();
    const two = (await renew(c.refresh_token).expect(200)).body;
    await mcp(c.link.path, two.access_token).expect(200);
    w.db.prepare("DELETE FROM notifications").run();
    w.db.prepare('UPDATE mcp_cloud_tokens SET spent_at = spent_at - 6000 WHERE spent_at IS NOT NULL').run();
    assert.equal((await renew(c.refresh_token)).body.error, 'invalid_grant');
    await mcp(c.link.path, two.access_token).expect(401);
    assert.equal((await renew(two.refresh_token)).body.error, 'invalid_grant');
    assert.equal(row(c.access.id).enabled, 0);
    assert.ok(w.db.prepare("SELECT 1 FROM notifications WHERE event_type = 'mcp_access_off'").get());
    assert.ok(w.db.prepare("SELECT 1 FROM activity_log WHERE details LIKE '%\"reused\"%'").get());
  });
  it('an answer that got lost: the same one again within 30 seconds, never a second pair', async () => {
    const c = await connected();
    const one = (await renew(c.refresh_token).expect(200)).body;
    const two = (await renew(c.refresh_token).expect(200)).body;
    assert.deepEqual([two.access_token, two.refresh_token], [one.access_token, one.refresh_token]);
    await mcp(c.link.path, two.access_token).expect(200);
    assert.equal((await renew(c.refresh_token).expect(200)).body.access_token, one.access_token, 'two at the same moment: no harm');
    w.db.prepare('UPDATE mcp_cloud_tokens SET spent_at = spent_at - 6000 WHERE spent_at IS NOT NULL').run();
    assert.equal((await renew(c.refresh_token)).body.error, 'invalid_grant', 'used already, and not at the same moment');
    assert.equal(row(c.access.id).enabled, 0);
  });
  it('later than that is no lost answer', async () => {
    const c = await connected();
    await renew(c.refresh_token).expect(200);
    w.db.prepare('UPDATE mcp_cloud_tokens SET spent_at = spent_at - 31000 WHERE spent_at IS NOT NULL').run();
    assert.equal((await renew(c.refresh_token)).body.error, 'invalid_grant');
    assert.equal(row(c.access.id).enabled, 0);
  });
  it('somebody else who got the answer as well is found out with the next renewal, whoever of the two is first', async () => {
    const c = await connected();
    const one = (await renew(c.refresh_token).expect(200)).body;
    const other = (await renew(c.refresh_token).expect(200)).body;
    const next = (await renew(other.refresh_token).expect(200)).body;
    await mcp(c.link.path, next.access_token).expect(200);
    w.db.prepare('UPDATE mcp_cloud_tokens SET spent_at = spent_at - 6000 WHERE spent_at IS NOT NULL').run();
    w.db.prepare('DELETE FROM notifications').run();
    assert.equal((await renew(one.refresh_token)).body.error, 'invalid_grant');
    await mcp(c.link.path, next.access_token).expect(401);
    assert.ok(w.db.prepare("SELECT 1 FROM notifications WHERE event_type = 'mcp_access_off'").get(), 'and she hears of it');
  });
  it('the database alone gives no key away', async () => {
    const c = await connected();
    const two = (await renew(c.refresh_token).expect(200)).body;
    const all = JSON.stringify(w.db.prepare('SELECT * FROM mcp_cloud_tokens').all());
    for (const k of [c.access_token, c.refresh_token, two.access_token, two.refresh_token]) assert.ok(!all.includes(k) && !all.includes(k.slice(4)));
  });
  it('15 minutes, 14 days unused, never longer than the access', async () => {
    const c = await connected();
    const t = w.db.prepare('SELECT * FROM mcp_cloud_tokens').get();
    assert.deepEqual([t.access_until - t.issued_at, t.refresh_until - t.issued_at], [900000, 14 * 86400000]);
    w.db.prepare('UPDATE mcp_cloud_tokens SET access_until = ?').run(Date.now() - 1);
    await mcp(c.link.path, c.access_token).expect(401);
    w.db.prepare('UPDATE mcp_cloud_tokens SET access_until = ?').run(Date.now() + 9e9);
    await mcp(c.link.path, c.access_token).expect(401);
    const end = Date.now() + 120000;
    w.db.prepare('UPDATE mcp_accesses SET expires_at = ? WHERE id = ?').run(end, c.access.id);
    const two = (await renew(c.refresh_token).expect(200)).body;
    assert.ok(two.expires_in <= 120);
    assert.equal(w.db.prepare('SELECT refresh_until FROM mcp_cloud_tokens ORDER BY id DESC').get().refresh_until, end);
    w.db.prepare('UPDATE mcp_cloud_tokens SET refresh_until = 1').run();
    assert.equal((await renew(two.refresh_token)).body.error, 'invalid_grant');
  });
  it('are good at their own address only, and one kind is not the other', async () => {
    const a = await connected(['state'], kim);
    const b = await connected(['state'], lisa);
    await mcp(b.link.path, a.access_token).expect(401);
    await mcp(a.link.path, a.refresh_token).expect(401);
    assert.equal((await renew(a.access_token)).body.error, 'invalid_grant');
    assert.equal((await renew(a.refresh_token, { resource: resource(b.link) })).body.error, 'invalid_grant');
    await supertest(w.app).post('/mcp').set('X-Forwarded-For', '10.8.0.5').set('Authorization', `Bearer ${a.access_token}`).send({}).expect(401);
    await supertest(w.app).get('/api/v1/peers').set('Authorization', `Bearer ${a.access_token}`).expect(401);
    await mcp(a.link.path, a.access_token).expect(200);
  });
  it('given back, the access ends; whoever asks learns nothing', async () => {
    const c = await connected();
    for (const t of ['x', `gcr_${'0'.repeat(64)}`]) await form('/oauth/revoke', { token: t }).expect(200);
    await mcp(c.link.path, c.access_token).expect(200);
    await form('/oauth/revoke', { token: c.refresh_token }).expect(200);
    await mcp(c.link.path, c.access_token).expect(401);
  });
});

describe('the end', () => {
  const ways = {
    'stopped': () => kim.post(`${B}/stop`).expect(200),
    'removed by another administrator': (c) => w.mcp.removeAccess(c.access.id, { userId: lisa.id, ip: null }),
    'switched off': (c) => kim.put(`${B}/accesses/${c.access.id}`, { enabled: false }).expect(200),
    'a backup put in': () => w.mcp.beforeRestore()(),
    'the door shut': () => w.db.prepare('UPDATE mcp_cloud SET on_at = NULL').run(),
    'the sign-in changed': () => w.db.prepare("UPDATE users SET email = 'y' || random() || '@example.com' WHERE id = ?").run(kim.id),
    'her account off': () => w.db.prepare('UPDATE users SET enabled = 0 WHERE id = ?').run(kim.id),
    'no administrator any more': () => w.db.prepare("UPDATE users SET role = 'user' WHERE id = ?").run(kim.id),
  };
  for (const [name, end] of Object.entries(ways)) {
    it(`${name}: no key works, none can be renewed, also when that is undone`, async () => {
      const c = await connected();
      await mcp(c.link.path, c.access_token).expect(200);
      try {
        await end(c);
        const dead = async () => { assert.ok([401, 404].includes((await mcp(c.link.path, c.access_token)).status)); assert.notEqual((await renew(c.refresh_token)).status, 200); };
        await dead();
        w.requests.tidy();
        if (name === 'the door shut') return;
        if (accesses.stopped()) await kim.confirmed('post', `${B}/resume`, `${B}/resume/confirm`, {});
        w.db.prepare("UPDATE users SET enabled = 1, role = 'admin' WHERE id = ?").run(kim.id);
        w.db.prepare('INSERT OR IGNORE INTO mcp_cloud (id, domain, on_at) VALUES (1, ?, 1)').run(HOST);
        await dead();
      } finally { w.db.prepare("UPDATE users SET enabled = 1, role = 'admin' WHERE id = ?").run(kim.id); }
    });
  }
  it('after a backup nothing is left of it, in no table', async () => {
    await connected();
    await asked(lisa);
    w.mcp.beforeRestore()();
    for (const t of ['mcp_cloud', 'mcp_cloud_links', 'mcp_cloud_codes', 'mcp_cloud_tokens']) assert.equal(w.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n, 0, t);
    assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM mcp_accesses WHERE kind = 'cloud' AND enabled = 1").get().n, 0);
  });
  it('removed, its address is gone and the next one is another', async () => {
    const c = await connected();
    await w.mcp.removeAccess(c.access.id, { userId: kim.id, ip: null });
    await mcp(c.link.path).expect(404);
    assert.notEqual(S.open(kim.id, pk).path, c.link.path);
  });
  it('once she is not connected any more, the next address is another', async () => {
    const c = await connected();
    w.db.prepare('UPDATE mcp_accesses SET enabled = 0 WHERE id = ?').run(c.access.id);
    const next = S.open(kim.id, pk).path;
    assert.notEqual(next, c.link.path);
    assert.equal(S.open(kim.id, pk).path, next, 'not while this one is open');
  });
  it('connecting anew takes the place of the one before, whose keys go', async () => {
    const a = await connected();
    const b = await connected();
    assert.equal(a.link.path, b.link.path);
    await mcp(a.link.path, a.access_token).expect(401);
    assert.notEqual((await renew(a.refresh_token)).status, 200);
    await mcp(b.link.path, b.access_token).expect(200);
  });
});

describe('its name', () => {
  it('has nothing but this under it: no GateControl, no API, no portal', async () => {
    const c = await connected();
    for (const p of ['/', '/login', '/dashboard', '/settings/mcp', '/portal', '/api/v1/ping', '/api/v1/mcp', '/health', '/css/app.css', '/js/app.js', '/mcp', '/mcp/', `/mcp/${c.link.path}/x`, `/mcp/${c.link.path.toUpperCase()}`, '/oauth/authorize', '/route-auth/login', '/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource', `/mcp/${'a'.repeat(26)}`]) {
      const r = await at('get', p).set('Authorization', `Bearer ${c.access_token}`);
      assert.deepEqual([r.status, r.text, r.headers['set-cookie']], [404, '', undefined], p);
    }
    assert.equal((await supertest(w.app).get('/login').set('Host', 'gate.example.com').set('X-Forwarded-Host', HOST)).status, 404, 'named by either header');
    assert.equal((await at('get', `/mcp/${c.link.path}`)).status, 405);
    assert.equal((await mcp('a'.repeat(26))).status, 404, 'an address of nobody says no more than any other');
  });
  it('off, it is not there, and the rest is as before', async () => {
    w.db.prepare('DELETE FROM mcp_cloud').run();
    assert.equal((await supertest(w.app).get('/oauth/authorize').query({ client_id: S.CLIENT })).status, 404);
    assert.equal((await form('/oauth/token', { client_id: S.CLIENT })).status, 404);
    assert.equal((await supertest(w.app).get('/login').set('Host', HOST)).status, 200, 'the name means nothing');
    assert.equal((await at('get', '/login')).status, 404, 'the web server still says so for a moment: nothing of GateControl');
  });
  it('while everything is stopped, without a licence and with a dot at its end there is nothing under it either', async () => {
    const c = await connected();
    await kim.post(`${B}/stop`).expect(200);
    for (const p of ['/login', '/health', `/mcp/${c.link.path}`, `/.well-known/oauth-protected-resource/mcp/${c.link.path}`]) assert.equal((await at('get', p)).status, 404, p);
    assert.equal((await mcp(c.link.path, c.access_token)).status, 404);
  });
  it('however the name is spelled, GateControl is not under it', async () => {
    for (const h of ['.', ':', ':443', ':443.', '.:', '.:443', ':443:', ':abc', '/', '%2e', ']', ',x'].map((x) => HOST + x).concat([`x@${HOST}`, `[${HOST}]`, HOST.toUpperCase()])) for (const k of ['Host', 'X-Forwarded-Host']) {
      const r = await supertest(w.app).get('/login').set({ Host: 'gate.example.com', [k]: h });
      assert.deepEqual([r.status, r.text], [404, ''], `${k}: ${h}`);
    }
    for (const h of [`app.${HOST}`, `x-${HOST}`, 'claude.example.community']) assert.equal((await supertest(w.app).get('/login').set('Host', h)).status, 200, `${h} is another name`);
  });
  it('no name, however long, takes long to look at', () => {
    const handler = require('../src/routes/mcpCloud');
    const most = 15000; // what node takes of a header at all is 16 KB
    for (const h of ['.'.repeat(most), `${HOST}${'.'.repeat(most)}x`, `x${HOST.repeat(most / HOST.length)}x`, 'claude.'.repeat(most / 7), `${'0'.repeat(most)}:`, ':'.repeat(most)]) {
      const from = process.hrtime.bigint();
      for (let i = 0; i < 20; i += 1) handler({ headers: { host: h, 'x-forwarded-host': h }, socket: {}, ip: null, url: '/' }, { set() {}, getHeaderNames: () => [], status() { return this; }, end() {} }, () => {});
      const ms = Number(process.hrtime.bigint() - from) / 1e6;
      assert.ok(ms < 500, `${h.slice(0, 20)}… ${ms} ms`);
    }
  });
  it('calls without a key or an address of somebody do not use up what Claude has', async () => {
    const c = await connected();
    let n = 0;
    for (; n < 700; n += 1) if ((await at('get', '/nothing')).status === 429) break;
    assert.equal(n, 600);
    await mcp(c.link.path, c.access_token).expect(200);
    await mcp(c.link.path).expect(401);
    for (n = 0; n < 300; n += 1) if ((await renew(`gcr_${'0'.repeat(64)}`)).status === 429) break;
    assert.equal(n, 240);
    await renew(c.refresh_token).expect(200);
  });
  it('a body is read only with a key, and not more than it may be', async () => {
    const c = await connected();
    const big = { jsonrpc: '2.0', id: 1, method: 'x', params: { a: 'x'.repeat(300 * 1024) } };
    assert.equal((await at('post', `/mcp/${c.link.path}`).send(big)).status, 401);
    assert.equal((await at('post', `/mcp/${c.link.path}`).set('Authorization', `Bearer ${c.access_token}`).send(big)).status, 413);
    assert.equal((await at('post', `/mcp/${c.link.path}`).set('Authorization', `Bearer ${c.access_token}`).type('json').send('{')).status, 400);
  });
});
