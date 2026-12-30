'use strict';

// The catalogue of what Claude Code can name (docs/feature-mcp.md): complete against the real routers, and everything it
// reads goes past planted secrets.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { endpointsOf } = require('./helpers/routerMounts'); // before the routers
const { world } = require('./helpers/mcp');
const { helloPackage, edgePackage } = require('./helpers/plugins');
const hello = require('./fixtures/plugins/hello/plugin.json');

const { exceptionOf, OTHER } = require('../src/services/mcp/catalog/exceptions');
const pending = require('../src/services/mcp/catalog/pending.json');

let w, catalog, endpoints;
before(async () => {
  w = await world();
  catalog = require('../src/services/mcp/catalog');
  endpoints = Object.keys(require('./fixtures/api-access.json').endpoints).filter((e) => !e.includes('{"') && !/^\w+ \/client(?:\/|$)/.test(e));
});
after(async () => { await require('../src/services/plugins').stop(); w.teardown(); });

/** Every endpoint there really is, from the routers themselves (the fixture may be behind). */
const real = () => endpointsOf(require('../src/routes/api')).filter((e) => !/^\w+ \/client(?:\/|$)/.test(e));

describe('the catalogue', () => {
  it('knows every administration endpoint exactly once: entry, exception with a reason, or not looked at yet', () => {
    const named = new Map([...catalog.all().values()].map((e) => [e.route, e.id]));
    assert.equal(named.size, catalog.all().size, 'two entries for one endpoint');
    const wrong = [];
    for (const e of new Set([...endpoints, ...real()])) {
      const n = [named.has(e), !!exceptionOf(e), pending.includes(e)].filter(Boolean).length;
      if (n !== 1) wrong.push(`${e}: ${n} times`);
    }
    // a new endpoint: src/services/mcp/catalog — reads/… when it only looks, else pending.json
    assert.deepEqual(wrong, []);
    for (const e of [...named.keys(), ...pending, ...Object.values(OTHER).flat()]) assert.ok(endpoints.includes(e), `${e} does not exist`);
  });

  it('what is not looked at yet cannot be called, and changes nothing by a GET', () => {
    for (const e of pending) assert.ok(!e.startsWith('GET '), e);
    for (const id of ['', 'GET /peers', 'peers', 'peers.list ', '__proto__', 'constructor', null, 7]) assert.equal(catalog.get(id), null, String(id));
  });

  it('every entry says what it is in both languages and takes only its parameters', () => {
    for (const e of catalog.all().values()) {
      assert.ok(e.de !== e.en || ['Domains'].includes(e.de), e.id);
      assert.equal(catalog.schemaOf(e).additionalProperties, false);
      const params = Object.fromEntries(e.path.map((p) => [p, 1]));
      assert.deepEqual(catalog.parse(e, params).params, params);
      assert.throws(() => catalog.parse(e, { ...params, nope: 1 }), { code: 'params' });
      for (const p of e.path) assert.throws(() => catalog.parse(e, { ...params, [p]: '' }), { code: 'params' });
      for (const [k, t] of Object.entries(e.query)) for (const bad of [{}, [], true, -1, 'x'.repeat(201), ...(t === 'int' ? ['5'] : [5])]) assert.throws(() => catalog.parse(e, { ...params, [k]: bad }), { code: 'params' }, `${e.id} ${k} ${bad}`);
    }
  });
});

// ─── Bait ───

const SECRET_COLUMN = /secret|private|preshared|password|passwd|passphrase|token|_key|key_|_enc$|encrypted|hash|pem|cred|otp|cookie|pin$/i;
const NOT_SECRET = /_at$|_by$|^(?:token_name|public_key|rekey_|event_type|key_kind|has_|token_id|collapse_key|token_count|event_key|api_key_id)/i;

/** Something of everything, through the services where that is short, then a bait in every column that may hold a secret. */
async function fill(who) {
  const { db } = w;
  const { encrypt } = require('../src/utils/crypto');
  const run = (sql, ...a) => Number(db.prepare(sql).run(...a).lastInsertRowid);
  const has = (t) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
  const license = require('../src/services/license');
  license._overrideForTest(Object.fromEntries(Object.entries(license.getLicenseInfo().features).map(([k, v]) => [k, typeof v === 'number' ? -1 : true])));
  const gateway = w.peer('zuhause', '10.8.0.70');
  db.prepare("UPDATE peers SET peer_type = 'gateway', private_key_encrypted = ?, preshared_key_encrypted = ? WHERE id = ?").run(encrypt('KOEDER-peer'), encrypt('KOEDER-psk'), gateway);
  let routeId = null;
  const cols = (t) => db.prepare(`PRAGMA table_info(${t})`).all();
  /** One row with what the table insists on. */
  const row = (t, given = {}) => {
    const v = { ...given };
    for (const c of cols(t)) if (!Object.hasOwn(v, c.name) && !(c.pk && /INT/i.test(c.type))) {
      if (/peer_id$/.test(c.name)) v[c.name] = gateway;
      else if (/user_id$|^created_by$/.test(c.name)) v[c.name] = who.id;
      else if (c.name === 'route_id' && routeId) v[c.name] = routeId;
      else if ((c.notnull || c.pk) && c.dflt_value === null) v[c.name] = /INT|REAL/i.test(c.type) ? 1 : (/_at$/.test(c.name) ? '2026-01-01 10:00:00' : 'x');
    }
    for (const k of Object.keys(v)) if (!cols(t).some((c) => c.name === k)) delete v[k];
    try { return run(`INSERT INTO ${t} (${Object.keys(v).join(', ')}) VALUES (${Object.keys(v).map(() => '?').join(', ')})`, ...Object.values(v)); } catch { return null; }
  };
  row('gateway_meta', { peer_id: gateway, update_failure: JSON.stringify({ target: '1.2.4', running: '1.2.3', log: 'docker login -p x --password=KOEDER-update https://kim:KOEDER-registry@registry.example.com' }), api_port: 9876, last_seen_at: Date.now(), last_health: JSON.stringify({ hostname: 'nas', api_token: 'KOEDER-health', telemetry: { gateway_version: '1.2.3', password: 'KOEDER-telemetry' } }) });
  row('gateway_locations', { name: 'Haus', created_at: 1, updated_at: 1 });
  row('gateway_pools', { name: 'Verbund', mode: 'failover' });
  row('peer_groups', { name: 'Familie' });
  row('domains', { domain: 'example.com', status: 'verified' });
  row('service_bundles', { name: 'Cloud', domain: 'cloud.example.com', subdomain: 'cloud', domain_id: 1 });
  const route = row('routes', { domain: 'cloud.example.com', target_ip: '10.8.0.70', target_port: 443, peer_id: gateway, enabled: 1, route_type: 'http', description: 'Cloud', custom_headers: JSON.stringify({ request: [{ name: 'Authorization', value: 'KOEDER-header' }] }) });
  routeId = route;
  row('route_auth', { route_id: route, auth_type: 'email_password', email: 'kim@example.com' });
  row('route_auth_share_links', { route_id: route, label: 'Gast', expires_at: '2099-01-01T00:00:00Z' });
  row('directories', { kind: 'ldap', name: 'Firma', enabled: 1, config: JSON.stringify({ host: 'ldap.example.com', port: 636, bindDn: 'cn=x', bindPassword: 'KOEDER-bind' }) });
  row('storage_targets', { id: 1, kind: 'smb', label: 'NAS', config: JSON.stringify({ host: 'nas.example.com', share: 'x', username: 'x', password: 'KOEDER-nas' }), secrets: JSON.stringify({ password: 'KOEDER-nas2' }) });
  row('webhooks', { url: 'https://hooks.example.com/services/KOEDER-webhook?x=KOEDER-query', events: '*', description: 'Meldung', enabled: 1 });
  row('groups', { name: 'Eltern', kind: 'family' });
  row('api_tokens', { name: 'Skript', scopes: '["full-access"]', user_id: who.id });
  row('plugin_logs', { plugin_id: 'gatecontrol-x', level: 'warn', message: 'GET https://a.example.com/x?token=KOEDER-log password=KOEDER-log2', created_at: Date.now() });
  row('plugin_logs', { plugin_id: 'gatecontrol-x', level: 'error', message: 'storage timed out', created_at: Date.now() });
  row('login_attempts', { identifier: 'kim', type: 'user' });
  const activity = require('../src/services/activity');
  activity.log('login_failed', 'GET https://a.example.com/reset?code=KOEDER-activity token=KOEDER-activity2', { details: { password: 'KOEDER-details' }, severity: 'warning' });
  const settings = require('../src/services/settings');
  for (const { key } of db.prepare('SELECT key FROM settings').all()) if (SECRET_COLUMN.test(key)) settings.set(key, 'KOEDER-setting');
  for (const k of ['smtp.password', 'smtp.password_encrypted', 'smtp_password', 'ip2location.api_key', 'ip2location_api_key', 'scan.abusech_key', 'backup.passphrase', 'offsite.passphrase', 'license.key', 'metrics.token']) settings.set(k, /enc/.test(k) ? encrypt('KOEDER-setting') : 'KOEDER-setting');
  // a row in every table that is still empty
  for (const { name: t } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%'").all()) if (!/^mcp_|^sessions$|^migration/.test(t) && !db.prepare(`SELECT 1 FROM ${t} LIMIT 1`).get()) row(t);
  // every column of every row there is now
  let n = 0;
  for (const { name: t } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%' AND name NOT IN ('sessions', 'settings', 'migration_history', 'schema_version')").all()) {
    if ((t.startsWith('mcp_') || t === 'admin_passkeys')) continue;
    for (const c of cols(t)) {
      if (!SECRET_COLUMN.test(c.name) || NOT_SECRET.test(c.name) || /INT|REAL/i.test(c.type) || c.pk) continue;
      const value = /enc/.test(c.name) ? encrypt(`KOEDER-${t}-${c.name}`) : null;
      for (const { r } of db.prepare(`SELECT rowid AS r FROM ${t}`).all()) {
        if (t === 'users' && r === who.id) continue; // she has to stay signed in
        if (t === 'api_tokens' && c.name === 'token_hash') { db.prepare('UPDATE api_tokens SET token_hash = ? WHERE rowid = ?').run(`KOEDER-hash-${r}`, r); n += 1; continue; }
        try { db.prepare(`UPDATE ${t} SET ${c.name} = ? WHERE rowid = ?`).run(value || `KOEDER-${t}-${c.name}-${r}`, r); n += 1; } catch { /* a fixed set of values */ }
      }
    }
  }
  return { gateway, route, planted: n };
}

/** The whole database, as far as looking must not change it. */
function picture() {
  const out = {};
  for (const { name: t } of w.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%' AND name <> 'sessions'").all()) out[t] = JSON.stringify(w.db.prepare(`SELECT * FROM ${t}`).all(), (k, v) => (Buffer.isBuffer(v) ? v.toString('hex') : v));
  return out;
}

describe('looking something up', () => {
  it('never tells a secret, whatever is asked, and changes nothing', async (t) => {
    const read = require('../src/services/mcp/read');
    const dispatch = require('../src/services/mcp/dispatch');
    const kim = await w.person('kim');
    // a real plugin with a secret in its settings
    const P = '/api/v1/plugins';
    const install = async (buf) => {
      const pack = (await kim.raw(`${P}/inspect`, buf).expect(200)).body;
      assert.equal(pack.canInstall, true, JSON.stringify(pack.checks));
      await kim.post(`${P}/install`, { token: pack.token, accept: true }).expect(200);
    };
    await install(helloPackage({ overrides: { permissions: { ...hello.permissions, app: true, publicLinks: true, network: { ...hello.permissions.network, assignTargets: true } }, media: { maxBytes: 1e8, types: ['*/*'], quotaDefault: '1GB', areas: true } } }));
    await install(edgePackage());
    const plugin = require('../src/services/plugins').get('hello');
    await require('../src/services/plugins/pluginSettings').saveSecret(plugin, 'token', 'KOEDER-plugin');
    const { gateway, route, planted } = await fill(kim);
    assert.ok(planted > 45, `${planted} baits`);
    const who = { accessId: 1, userId: kim.id };
    const own = { 'GET /gateways/:id': gateway, 'GET /edge/gateways/:id': gateway, 'GET /routes/:id': route, 'GET /users/:id': kim.id };
    const idFor = (r) => (Object.entries(own).find(([p]) => r.startsWith(p)) || [null, 1])[1];
    // what lies outside: the answers of a gateway, a directory, a backup target and the catalogue, with baits of their own
    const RUN = 'https://a.example.com/x?token=KOEDER-out password=KOEDER-out2';
    const mock = (m, name, value) => t.mock.method(require(`../src/services/${m}`), name, async () => value);
    mock('zigbeeDiag', 'netmapResult', { netmap: { state: 'done', at: 1, nodes: [{ ieee: '0x1', name: 'Lampe', kind: 'router', network_key: 'KOEDER-zigbee' }], links: [], error: RUN, network_key: 'KOEDER-zigbee' } });
    mock('homeRadio', 'touchlinkResult', { touchlink: { state: 'done', scannedAt: 1, results: [{ ieee: '0x1', name: 'Lampe', install_code: 'KOEDER-touchlink' }], error: RUN } });
    mock('offsite', 'listRemoteFiles', [{ name: 'gatecontrol.gcbk', size: 1, modified: 'x', url: 'KOEDER-file' }]);
    t.mock.method(require('../src/services/directory/adapters'), 'adapterFor', () => ({ searchGroups: async () => [{ externalId: '1', name: 'Technik', dn: 'x', secret: 'KOEDER-directory' }] }));
    t.mock.method(require('../src/services/plugins/catalog'), 'enabled', () => true);
    mock('plugins/catalog', 'get', { plugins: new Map() });
    t.mock.method(require('../src/services/plugins/catalog'), 'detail', () => ({ id: 'hello', name: 'Hallo', latest: { version: '1.0.0', notes: RUN, downloadUrl: 'KOEDER-download' }, versions: [], keywords: [] }));
    const first = async (id, list, field) => ((await read.run(catalog.get(id), {}, who)).result[list][0] || {})[field];
    const query = { 'logs.entry': { id: await first('logs.all', 'entries', 'id') }, 'logs.error': { key: (await read.run(catalog.get('logs.errors'), {}, who)).result.problems.map((p) => p.key).find((k) => !k.includes('[hidden]')) } };
    // the first answers seed defaults (rules, own settings): asked twice, the second time nothing may move
    const answered = [];
    const refused = {};
    const seen = [];
    const leaks = [];
    const ask = async (e, raw) => {
      const params = Object.fromEntries(e.path.map((p, i) => [p, /edge\/plugins/.test(e.route) ? 'edge-demo' : (/plugins\/:|plugin-catalog\/:/.test(e.route) ? 'hello' : (i ? 1 : idFor(e.route)))]));
      if (raw) seen.push([e.id, JSON.stringify((await dispatch.call(e.route, { params, query: query[e.id] }, who)).body || null)]);
      try { const r = await read.run(e, { ...params, ...query[e.id] }, who); return JSON.stringify(r); } catch (err) { refused[e.id] = `${err.code} ${JSON.stringify(err.extra || {})}`; assert.ok(err.code, `${e.id}: ${err.stack}`); return `${err.message} ${JSON.stringify(err.extra)}`; }
    };
    for (const e of catalog.all().values()) await ask(e);
    const before = picture();
    for (const e of catalog.all().values()) {
      const out = await ask(e, true);
      const told = /.{0,60}KOEDER[\w-]*/.exec(out);
      if (told) leaks.push(`${e.id}: ${told[0]}`);
      if (!refused[e.id]) answered.push(e.id);
    }
    assert.deepEqual(leaks, []);
    const after = picture();
    const moved = Object.keys(after).filter((x) => after[x] !== before[x]);
    assert.deepEqual(moved, [], 'a function that only looks wrote');
    t.diagnostic(`${answered.length} of ${catalog.all().size} answered; ${seen.filter(([, s]) => s.includes('KOEDER')).length} endpoints had a bait in the answer`);
    // the test has teeth: the endpoints themselves did carry baits
    assert.ok(seen.filter(([, s]) => s.includes('KOEDER')).length >= 3);
    // a new entry that does not answer here needs something to answer with, else it was never measured
    assert.deepEqual(refused, {});
  });

  it('no field is named like a secret but those that only say whether there is one', () => {
    const FINE = /^(?:has_|.*_set$|key_kind$|keys_(?:created|rotated|fetched)_at$|has_preshared_key$|keySet$|keyState$|.*secretSet$|hasSecret$|needsSecret$|hasPassword$|token_(?:count|id)$|last_token_use$|password_changed_at$|must_change_password$|passkey_count$|has_portal_pin$|hostKey$|password$|key$|keys$|tokens?$|public_key$|passkeys$|hasPresharedKey$|rekey$|keywords$|totp_enabled$|include_key$|inputTokens$|outputTokens$)/;
    const odd = [];
    const walk = (id, spec) => {
      if (Array.isArray(spec)) { walk(id, spec[0]); return; }
      if (!spec || typeof spec !== 'object') return;
      for (const [k, v] of Object.entries(spec)) { if (/secret|private|preshared|passw|passphrase|token|key|hash|pem|cred|otp|cookie/i.test(k) && !(FINE.test(k) && (typeof v === 'object' || !/^(?:password|tokens?|passkeys|hostKey)$/.test(k)))) odd.push(`${id}: ${k}`); walk(id, v); }
    };
    for (const e of catalog.all().values()) walk(e.id, e.out);
    assert.deepEqual(odd, []);
  });

  it('asks the stage of the access first', async () => {
    const read = require('../src/services/mcp/read');
    const lena = await w.person('lena');
    const a = await w.access(lena, w.peer('kiste', '10.8.0.71'));
    assert.equal((await read.read(a.id, 'peers.list', { limit: 1 })).result.peers.length, 1);
    await assert.rejects(read.read(a.id, 'home.devices', { id: 1 }), { code: 'refused' }, 'personal is off');
    await assert.rejects(read.read(a.id, 'nope', {}), { code: 'unknown_function' });
    await assert.rejects(read.read(a.id, 'peers.get', { id: 99999 }), { code: 'not_found' });
    w.store.setAccess(a.id, { enabled: true, areas: { ...require('../src/services/mcp/stage').defaults(), read: 'ask', personal: 'ask' } });
    for (const id of ['peers.list', 'notices.history']) await assert.rejects(read.read(a.id, id, {}), { code: 'ask' });
    w.store.setAccess(a.id, { enabled: false, areas: require('../src/services/mcp/stage').defaults() });
    await assert.rejects(read.read(a.id, 'peers.list', {}), { code: 'no_access' });
  });
});
