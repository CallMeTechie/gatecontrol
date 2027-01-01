'use strict';

// The catalogue of what Claude Code can name (docs/feature-mcp.md): complete against the real routers, and everything it
// reads goes past planted secrets.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { endpointsOf } = require('./helpers/routerMounts'); // before the routers
const { world } = require('./helpers/mcp');
const { helloPackage, edgePackage } = require('./helpers/plugins');
const hello = require('./fixtures/plugins/hello/plugin.json');

const { exceptionOf, OTHER } = require('../src/services/mcp/catalog/exceptions');
const pending = require('../src/services/mcp/catalog/pending.json');
const changes = require('../src/services/mcp/catalog/changes');

const ACCESS_LOG = path.join(require('../config/default').caddy.dataDir, 'access.log');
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
    // a change that covers only part of what its endpoint can do leaves it where it was
    const changed = [...changes.all().values()];
    const whole = new Set(changed.filter((e) => !e.partial).map((e) => e.route));
    for (const e of changed.filter((x) => x.partial)) assert.ok(pending.includes(e.route), `${e.id}: ${e.route} is not in pending.json`);
    const wrong = [];
    for (const e of new Set([...endpoints, ...real()])) {
      const n = [named.has(e), whole.has(e), !!exceptionOf(e), pending.includes(e)].filter(Boolean).length;
      if (n !== 1) wrong.push(`${e}: ${n} times`);
    }
    // a new endpoint: src/services/mcp/catalog — reads/… when it only looks, else pending.json
    assert.deepEqual(wrong, []);
    for (const e of [...named.keys(), ...pending, ...Object.values(OTHER).flat()]) assert.ok(endpoints.includes(e), `${e} does not exist`);
  });

  it('no change leads to what is locked, a new computer in the name of the person included', () => {
    const locked = (e) => (exceptionOf(e) || {}).locked === true;
    assert.deepEqual([...changes.all().values()].filter((e) => locked(e.route)).map((e) => e.id), []);
    const pairing = real().filter((e) => e.includes('linux-pairing'));
    assert.ok(pairing.length >= 3 && pairing.every(locked), pairing.join(', '));
  });

  it('what is not looked at yet cannot be called, and changes nothing by a GET', () => {
    for (const e of pending) assert.ok(!e.startsWith('GET '), e);
    for (const id of ['', 'GET /peers', 'peers', 'peers.list ', '__proto__', 'constructor', null, 7]) assert.equal(catalog.get(id), null, String(id));
  });

  it('every entry says what it is in both languages and takes only its parameters', () => {
    for (const e of catalog.all().values()) {
      assert.ok(e.de !== e.en || ['Domains'].includes(e.de), e.id);
      assert.equal(catalog.schemaOf(e).additionalProperties, false);
      const slug = /\/(?:plugins|plugin-catalog)\/:/.test(e.route);
      const params = Object.fromEntries(e.path.map((p) => [p, slug ? 'hello' : 1]));
      assert.deepEqual(catalog.parse(e, params).params, params);
      // a number is a number, a plugin has a name, and neither is the word of another endpoint
      for (const p of e.path) for (const bad of ['1/2', '..', '1 ', '01', 0, -1, 1.5, '\ud800', ...(slug ? [1, '1', 'A', 'x'.repeat(65), ...(e.route === 'GET /plugins/:id' ? ['history', 'contributions'] : (e.route === 'GET /plugin-catalog/:id' ? ['updates'] : []))] : ['hello', 'state', 'peers', 'choices'])]) assert.throws(() => catalog.parse(e, { ...params, [p]: bad }), { code: 'params' }, `${e.id} ${p} ${bad}`);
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
  // the files other programs would write
  fs.mkdirSync(process.env.GC_SERVER_LOG_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.GC_SERVER_LOG_DIR, 'server.log'), [
    { msg: 'provider said no', accessToken: 'KOEDER-1', client_secret: 'KOEDER-2', host: '203.0.113.7', code: 'ECONN', err: { message: 'GET https://a.example.com/x?k=KOEDER-3 password=KOEDER-4', stack: 'KOEDER-5' }, reason: 'token KOEDER-6' },
    { msg: 'body {\\"password\\":\\"KOEDER-7\\"}', task: 'for zed@example.com 203.0.113.7', action: 'password=KOEDER-8 at aa:bb:cc:dd:ee:ff', domain: 'cloud.example.com' },
  ].map((x) => `${JSON.stringify({ level: 50, time: Date.now(), pid: 1, hostname: 'h', ...x })}\n`).join(''));
  fs.mkdirSync(path.dirname(ACCESS_LOG), { recursive: true });
  fs.writeFileSync(ACCESS_LOG, `${JSON.stringify({ level: 'info', ts: Date.now() / 1000, logger: 'http.log.access', request: { remote_ip: '203.0.113.7', method: 'GET', host: 'cloud.example.com', uri: '/reset/x?code=KOEDER-9', headers: { Cookie: ['KOEDER-10'] } }, status: 502, duration: 0.1, size: 1 })}\n`);
  row('access_rules', { target_type: 'peer', target_id: gateway, mode: 'allow', label: 'Abends', schedule: '[]', enabled: 1 });
  row('access_rules', { target_type: 'route', target_id: route, mode: 'allow', label: 'Abends', schedule: '[]', enabled: 1 });
  row('gateway_pool_members', { pool_id: 1, peer_id: gateway, priority: 1 });
  row('backup_targets', { name: 'Außer Haus', type: 'smb', enabled: 1, last_error: 'x', config: JSON.stringify({ host: 'nas.example.com', share: 'x' }) });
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

// ─── Free text ───

// what is written when somebody looks for the first time, and why that is no change
const FIRST_TIME = {
  notify_rules: ['notices.rules'], // the rules a plugin brought along, with their defaults
  routes: ['status.figures'], // two columns of the circuit breaker, added by its own first use; no value changes
};

/** Columns that hold one of a few words, a time or a number, or that others look up by: nothing somebody could write into. */
const FIXED = /_at$|^at$|^ts$|status|state|kind|type|mode|role|level|severity|scopes|^source$|event_id|plugin_id|_enc|encrypted|language|username|_id$|^id$|^key$|^mac$|^ip$|_ip$|allowed_ips|^domain$|subdomain|^host$|cidr|port|public_key|policy$|^action$|^method$|priority|topic|^day$|^month$|collapse_key|^hash$|channel|platform$|version|^data$|action$|^engine$|preset|^recovery$|^algo/i;
const WAYS = [(b) => ` smtp_password=${b}`, (b) => ` {"accessToken":"${b}"}`, (b) => ` Authorization: Bearer ${b}`, (b) => ` https://a.example.com/x?sig=${b}`, (b) => ` client_secret ${b}`, (b) => ` https://kim:${b}@a.example.com/`];
/** A secret at the end of every text somebody could have written, also inside JSON, and a field nobody knows beside it. → how many */
function freeText(who) {
  const { db } = w;
  let n = 0;
  const bait = (at) => { n += 1; return WAYS[n % WAYS.length](`KOEDER${n}x-${at}`); };
  const into = (x, at) => {
    if (Array.isArray(x)) return x.map((y) => into(y, at));
    if (x && typeof x === 'object') return { ...Object.fromEntries(Object.entries(x).map(([k, y]) => [k, FIXED.test(k) ? y : into(y, `${at}.${k}`)])), nobody_knows_this: `KOEDER-unknown-${at}` };
    return typeof x === 'string' ? x + bait(at) : x;
  };
  for (const { name: t } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%' AND name NOT LIKE 'mcp_%' AND name NOT IN ('sessions', 'settings', 'migration_history', 'schema_version', 'admin_passkeys', 'notify_rules', 'plugins')").all()) {
    for (const c of db.prepare(`PRAGMA table_info(${t})`).all()) {
      if (c.pk || /INT|REAL|BLOB/i.test(c.type) || (SECRET_COLUMN.test(c.name) && !NOT_SECRET.test(c.name)) || (t === 'users' && /password|session|email/.test(c.name))) continue;
      let rows;
      try { rows = db.prepare(`SELECT rowid AS r, ${c.name} AS v FROM ${t}`).all(); } catch { continue; } // a table without row numbers
      for (const { r, v } of rows) {
        let next = null;
        if (v === null && /^details$|config|meta|json|_spec$|payload/.test(c.name)) next = JSON.stringify(into({}, `${t}.${c.name}`));
        else if (typeof v === 'string' && /^\s*[[{]/.test(v)) { try { next = JSON.stringify(into(JSON.parse(v), `${t}.${c.name}`)); } catch { next = null; } } else if (!FIXED.test(c.name) && (t !== 'users' || r !== who.id || /name|reason/.test(c.name))) next = `${v || ''}${bait(`${t}.${c.name}`)}`;
        if (next !== null) try { db.prepare(`UPDATE ${t} SET ${c.name} = ? WHERE rowid = ?`).run(next, r); } catch { /* a fixed set of values */ }
      }
    }
  }
  return n;
}
/** An answer as the catalogue describes it, a secret in every text and a field nobody knows in every object. */
function madeUp(spec, way) {
  if (Array.isArray(spec)) return [madeUp(spec[0], way), madeUp(spec[0], way + 1)];
  if (spec && typeof spec === 'object') {
    const o = Object.fromEntries(Object.entries(spec).map(([k, x], i) => [k === '*' ? 'one' : k, madeUp(x, way + i)]));
    if (Object.hasOwn(spec, '*')) return { ...o, wlan_password: 'KOEDERwort' };
    return { ...o, nobody_knows_this: 'KOEDER-unknown', '__proto__x': { password: 'KOEDER-inside' } };
  }
  return `Text${WAYS[way % WAYS.length]('KOEDER-made4Up')}`;
}

describe('looking something up', () => {
  it('no field of any function lets a secret in a text through, and none a field nobody named', () => {
    const { shape } = require('../src/services/mcp/shape');
    const leaks = [];
    let texts = 0;
    for (const e of catalog.all().values()) for (let way = 0; way < WAYS.length; way++) {
      const given = madeUp(e.out, way);
      if (!way) texts += JSON.stringify(given).split('KOEDER-made4Up').length - 1;
      const out = JSON.stringify(shape(given, e.out));
      const told = /.{0,60}KOEDER.{0,20}/.exec(out);
      if (told) leaks.push(`${e.id}: ${told[0]}`);
    }
    assert.deepEqual(leaks, []);
    assert.ok(texts > 1500, `${texts} texts`);
  });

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
    assert.ok(freeText(kim) > 150);
    const who = { accessId: 1, userId: kim.id };
    // what is personal answers with what is hers
    w.db.prepare("UPDATE notifications SET source = 'system', event_type = 'system_start' WHERE id = 1").run();
    w.db.prepare("INSERT OR REPLACE INTO notification_deliveries (notification_id, token_id, user_id, state, queued_at) VALUES (1, 1, ?, 'sent', ?)").run(kim.id, new Date().toISOString());
    const hers = w.peer('handy-kim-eigen', '10.8.0.93', kim.id);
    const own = { 'GET /peers/:id/traffic': hers, 'GET /gateways/:id': gateway, 'GET /edge/gateways/:id': gateway, 'GET /routes/:id': route, 'GET /users/:id': kim.id };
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
    // the first answers seed defaults (rules, own settings): asked twice, the second time nothing may move
    const answered = [];
    const refused = {};
    const seen = [];
    const leaks = [];
    const ask = async (e, raw) => {
      const params = Object.fromEntries(e.path.map((p, i) => [p, /edge\/plugins/.test(e.route) ? 'edge-demo' : (/plugins\/:|plugin-catalog\/:/.test(e.route) ? 'hello' : (i ? 1 : idFor(e.route)))]));
      if (raw) seen.push([e.id, JSON.stringify((await dispatch.call(e.route, { params }, who)).body || null)]);
      try { const r = await read.run(e, params, who); return JSON.stringify(r); } catch (err) { refused[e.id] = `${err.code} ${JSON.stringify(err.extra || {})}`; assert.ok(err.code, `${e.id}: ${err.stack}`); return `${err.message} ${JSON.stringify(err.extra)}`; }
    };
    // … and what that first time may write is listed here: a function that makes something when asked stands out
    const born = picture();
    const wrote = {};
    let was = born;
    for (const e of catalog.all().values()) {
      await ask(e);
      const is = picture();
      for (const x of Object.keys(is)) if (is[x] !== was[x]) (wrote[x] ||= []).push(e.id);
      was = is;
    }
    delete wrote.plugin_logs; // the plugin itself, which is running
    assert.deepEqual(wrote, FIRST_TIME);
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
    const baited = new Set(seen.filter(([, x]) => x.includes('KOEDER')).map(([id]) => id));
    t.diagnostic(`${answered.length} of ${catalog.all().size} answered; the real answers of ${baited.size} carried a bait`);
    assert.ok(baited.size >= 100, `${baited.size}`);
    // every function once more: its real answer, with a secret put behind every text and an unknown field into every object
    const { call } = dispatch;
    let put = 0;
    const into = (x, k) => {
      if (Array.isArray(x)) return x.map((y) => into(y, k));
      if (x && typeof x === 'object') return { ...Object.fromEntries(Object.entries(x).map(([n, y]) => [n, into(y, n)])), nobody_knows_this: WAYS[0]('KOEDER-unknown1'), wlan_password: 'KOEDERwort' };
      if (typeof x !== 'string' || k === 'source') return x;
      put += 1;
      return x + WAYS[put % WAYS.length](`KOEDER${put}x`);
    };
    t.mock.method(dispatch, 'call', async (...a) => { const r = await call(...a); return { ...r, body: into(r.body) }; });
    for (const e of catalog.all().values()) {
      const told = /.{0,60}KOEDER.{0,30}/.exec(await ask(e.from ? { ...e, from: async (...x) => into(await e.from(...x)) } : e));
      if (told) leaks.push(`${e.id}: ${told[0]}`);
    }
    t.diagnostic(`${put} texts of real answers got one put in`);
    assert.deepEqual(leaks, []);
    assert.ok(put > 1000);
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

  it('no parameter answers „is there one with …?“ about what the answer hides', async () => {
    const read = require('../src/services/mcp/read');
    const mona = await w.person('mona');
    const who = { accessId: 1, userId: mona.id };
    w.db.prepare("INSERT INTO plugin_logs (plugin_id, level, message, created_at) VALUES ('gatecontrol-x', 'warn', 'GET /reset?code=5f3a9c kaputt token=Zp55qq', ?)").run(Date.now());
    require('../src/services/activity').log('logs_exported', 'reset https://a.example.com/r?code=5f3a9c', { details: { password: 'inDetails9', userId: mona.id } });
    const found = async (id, q) => { const { result } = await read.run(catalog.get(id), { q }, who); return result[catalog.get(id).find].length; };
    assert.equal(await found('logs.all', 'PROVIDER said'), 1);
    assert.equal(await found('logs.all', 'kaputt'), 0, 'the text of a plugin is not in it');
    assert.equal(await found('logs.activity', 'LOGS_EXPORTED'), 1);
    for (const id of ['logs.all', 'logs.activity', 'logs.server']) for (const q of ['code=5', '5f3a9c', 'Zp55', 'inDetails9', 'details', '"level"']) assert.equal(await found(id, q), 0, `${id} ${q}`);
    // what is sent on is a number, a time, a cursor or a word out of a list or a shown field, never free text
    for (const e of catalog.all().values()) for (const [k, t] of Object.entries(e.query)) {
      assert.ok(Array.isArray(t) || ['int', 'word', 'time', 'cursor'].includes(t) , `${e.id} ${k}`);
      assert.ok(!['q', 'search', 'key', 'text'].includes(k), `${e.id} ${k}`);
      if (!Array.isArray(t)) for (const bad of ['a b', 'x?code=5', '%', '../x', '"']) if (t !== 'int') assert.throws(() => catalog.parse(e, { ...Object.fromEntries(e.path.map((p) => [p, 1])), [k]: bad }), { code: 'params' });
    }
    for (const gone of ['logs.entry', 'logs.error', 'backups.ssh_key']) assert.equal(catalog.get(gone), null);
  });

  it('nothing that is read moves when a person does something', async () => {
    const read = require('../src/services/mcp/read');
    const olaf = await w.person('olaf');
    const who = { accessId: 1, userId: olaf.id };
    const gateway = w.db.prepare("SELECT id FROM peers WHERE peer_type = 'gateway'").get().id;
    const phone = w.peer('handy-olaf', '10.8.0.88', olaf.id);
    const own = { 'GET /gateways/:id': gateway, 'GET /edge/gateways/:id': gateway, 'GET /users/:id': olaf.id, 'GET /peers/:id': phone };
    const flat = (x, at, out) => { if (x && typeof x === 'object') { for (const [k, y] of Object.entries(x)) flat(y, `${at}.${k}`, out); if (Array.isArray(x)) out[`${at}.length`] = x.length; } else out[at] = x; return out; };
    const ask = async () => {
      const out = {};
      for (const e of catalog.all().values()) {
        // the processor, memory and disk of this very machine: they move by themselves, whoever does what
        if (e.effect !== 'read' || e.id === 'system.load') continue;
        const params = Object.fromEntries(e.path.map((p, i) => [p, /edge\/plugins/.test(e.route) ? 'edge-demo' : (/plugins\/:|plugin-catalog\/:/.test(e.route) ? 'hello' : (i ? 1 : (Object.entries(own).find(([x]) => e.route.startsWith(x)) || [0, 1])[1]))]));
        try { const r = await read.run(e, params, who); flat({ '': r.result, hidden: r.hidden }, e.id, out); } catch (x) { out[e.id] = x.code; }
      }
      return out;
    };
    await ask();
    const a = await ask();
    await new Promise((r) => { setTimeout(r, 1100); });
    const b = await ask();
    // ── He signs in, opens an address, starts a session, comes home, reads a message, uses his phone ──
    const now = Date.now();
    const sql = new Date(now).toISOString().slice(0, 19).replace('T', ' ');
    const put = (t, v) => {
      const c = w.db.prepare(`PRAGMA table_info(${t})`).all();
      const all = Object.fromEntries(c.filter((x) => !(x.pk && /INT/i.test(x.type))).map((x) => [x.name, Object.hasOwn(v, x.name) ? v[x.name] : (/peer_id$/.test(x.name) ? gateway : /user_id$/.test(x.name) ? olaf.id : /_at$|^at$|^ts$/.test(x.name) ? (/INT/i.test(x.type) ? now : sql) : (x.notnull && x.dflt_value === null ? (/INT|REAL/i.test(x.type) ? 1 : `olaf${now}`) : undefined))]).filter(([, y]) => y !== undefined));
      w.db.prepare(`INSERT INTO ${t} (${Object.keys(all).join(', ')}) VALUES (${Object.keys(all).map(() => '?').join(', ')})`).run(...Object.values(all));
    };
    for (let i = 0; i < 3; i++) {
      put('activity_log', { event_type: 'login_failed', message: 'olaf', severity: 'error', ip_address: '203.0.113.9', created_at: sql, details: JSON.stringify({ plugin: 'hello' }) });
      put('login_attempts', { identifier: `olaf${i}`, type: 'user' });
      put('netwatch_devices', { mac: `aa:bb:cc:dd:ee:0${i}`, ip: `192.0.2.${50 + i}`, online: 1 });
      put('notifications', { event_id: 'x', topic: 'x', priority: 'high', title: 'x', created_at: new Date(now).toISOString() });
      put('ai_requests', {});
      put('peer_traffic_snapshots', { peer_id: phone, upload_bytes: 5e8, download_bytes: 5e8, recorded_at: sql });
      put('ip_block_failures', { ip: '203.0.113.9', source: 'login' });
      put('waf_events', { host: 'cloud.example.com', action: 'blocked', client_ip: '203.0.113.9' });
    }
    put('rdp_sessions', { status: 'active', started_at: sql });
    put('waf_bans', { ip: '203.0.113.99' });
    put('support_bundles', {});
    w.db.prepare("UPDATE notification_deliveries SET state = 'read', read_at = ?, delivered_at = ?").run(new Date(now).toISOString(), new Date(now).toISOString());
    w.db.prepare("UPDATE peers SET latest_handshake = ?, total_rx = 5000000, total_tx = 5000000, client_seen_at = ?, updated_at = ? WHERE id = ?").run(Math.floor(now / 1000), sql, '2031-01-01 00:00:00', phone);
    w.db.prepare("UPDATE api_tokens SET last_used_at = '2031-01-01 00:00:00'").run();
    w.db.prepare("UPDATE route_auth_share_links SET redeemed_count = redeemed_count + 1, last_redeemed_at = '2031-01-01 00:00:00'").run();
    w.db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(sql, olaf.id);
    fs.appendFileSync(ACCESS_LOG, `${JSON.stringify({ level: 'info', ts: now / 1000, logger: 'http.log.access', request: { remote_ip: '203.0.113.9', method: 'GET', host: 'cloud.example.com', uri: '/olaf' }, status: 502, duration: 0.1, size: 1 })}\n`);
    const c = await ask();
    const moved = [...new Set([...Object.keys(b), ...Object.keys(c)])].filter((k) => a[k] === b[k] && b[k] !== c[k]);
    assert.deepEqual(moved, []);
  });

  it('what somebody did is personal; what is read names no person, address or device in the logs', async () => {
    const read = require('../src/services/mcp/read');
    const nils = await w.person('nils');
    const who = { accessId: 1, userId: nils.id };
    for (const id of ['logs.activity', 'logs.recent', 'logs.requests', 'people.activity', 'people.sessions', 'home.devices', 'gateways.discovered', 'peers.traffic', 'waf.bans', 'settings.lockout', 'notices.devices']) assert.equal(catalog.get(id).effect, 'personal', id);
    require('../src/services/activity').log('login_failed', 'Failed login for nils', { ipAddress: '203.0.113.7', severity: 'error' });
    w.db.prepare("INSERT INTO plugin_logs (plugin_id, level, message, created_at) VALUES ('gatecontrol-x', 'error', 'mail for nils@example.com from 203.0.113.7 refused', ?)").run(Date.now());
    for (const id of ['logs.all', 'logs.server', 'logs.errors', 'logs.figures', 'plugins.logs']) {
      const text = JSON.stringify((await read.run(catalog.get(id), catalog.get(id).path.length ? { id: 'gatecontrol-x' } : {}, who).catch(() => ({ result: null }))).result);
      assert.ok(!/nils|zed|203\.0\.113|aa:bb/.test(text), `${id}: ${/.{0,80}(?:nils|zed|203\.0\.113|aa:bb).{0,20}/.exec(text)}`);
    }
    const { result } = await read.run(catalog.get('logs.all'), {}, who);
    assert.ok(result.entries.length && result.entries.every((x) => ['server', 'plugins'].includes(x.source)));
    await assert.rejects(async () => read.run(catalog.get('logs.all'), { source: 'access' }, who), { code: 'params' });
    const { shape } = require('../src/services/mcp/shape');
    // of the fields of a log line only the named ones
    const line = shape({ entries: [{ msg: 'x', fields: { err: { message: 'y' }, peerId: 3, accessToken: 'Qx81AccTok', username: 'nils', ip: '203.0.113.7' } }] }, catalog.get('logs.server').out);
    assert.deepEqual(line, { value: { entries: [{ msg: 'x', fields: { err: 'y', peerId: 3 } }] }, hidden: ['entries[].fields.accessToken', 'entries[].fields.ip', 'entries[].fields.username'] });
  });

  it('the logs of plugins nobody looked at go out without their text, and only what went wrong', async () => {
    const read = require('../src/services/mcp/read');
    const { LOG_OPEN } = require('../src/services/mcp/catalog/fields');
    const ute = await w.person('ute');
    const look = async (id, params) => (await read.run(catalog.get(id), params, { accessId: 1, userId: ute.id })).result;
    // a closed list: what is not on it is closed, whatever it is called
    const { LOG_TELLS } = require('../src/services/mcp/catalog/fields');
    assert.ok(LOG_TELLS.length && LOG_TELLS.every((x) => !LOG_OPEN.includes(x)));
    assert.ok(LOG_OPEN.every((x) => !/mail|messenger|vault|notizen|drive|gatedrop|schule|familie|alltag/.test(x)));
    require('../src/services/license')._overrideForTest({ api_tokens: true, vpn_peers: -1, gateway_peers: 40 });
    const gateway = (await require('../src/services/gateways').createGateway({ name: 'haus-protokoll' })).peer.id;
    const edge = require('../src/services/edge/store');
    edge.addLog(gateway, null, 'system', 'info', 'disconnected');
    const closed = ['gatecontrol-door', 'gatecontrol-synology', 'gatecontrol-mail', 'gatecontrol-vault', 'gatecontrol-hello2', 'fremd'];
    const registry = require('../src/services/plugins/registry');
    for (const id of [...closed, 'gatecontrol-dns']) {
      if (!registry.get(id)) { const c = w.db.prepare('PRAGMA table_info(plugins)').all().filter((x) => x.notnull && x.dflt_value === null && !x.pk); w.db.prepare(`INSERT INTO plugins (id${c.map((x) => `, ${x.name}`).join('')}) VALUES (?${', ?'.repeat(c.length)})`).run(id, ...c.map((x) => (/INT/i.test(x.type) ? 1 : (/manifest|json|permissions/i.test(x.name) ? '{}' : '1.0.0')))); }
      registry.addLog(id, 'info', 'KOEDER-info');
      edge.addLog(gateway, id, 'log', 'info', 'KOEDER-info');
      registry.addLog(id, 'warn', 'KOEDER-Zeile');
      registry.addLog(id, 'info', 'KOEDER-info');
      edge.addLog(gateway, id, 'log', 'warn', 'KOEDER-Zeile');
      const open = id === 'gatecontrol-dns';
      for (const line of [(await look('plugins.logs', { id })).logs[0], (await look('edge.logs', { id: gateway, plugin: id })).entries[0]]) {
        assert.deepEqual([line.message, line.text_of_plugin, line.level], open ? ['KOEDER-Zeile', undefined, 'warn'] : [undefined, true, 'warn'], id);
      }
    }
    assert.ok((await look('edge.logs', { id: gateway })).entries.some((x) => x.message === 'disconnected'), 'what GateControl writes itself');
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
    await assert.rejects(read.read(a.id, 'people.sessions', { id: lena.id }), { code: 'not_given' });
    w.store.setAccess(a.id, { enabled: false, areas: require('../src/services/mcp/stage').defaults() });
    await assert.rejects(read.read(a.id, 'peers.list', {}), { code: 'no_access' });
  });
});
