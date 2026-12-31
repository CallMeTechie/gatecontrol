'use strict';

// What a person writes for the web server is fixed text: an address is taken as it is or not at all, a page comes out as it
// was written (services/caddyValidators.js fixedUrl, literal). Also for what is stored already or comes out of a backup.
// The last part runs a real Caddy when there is one (GC_CADDY_BIN, /usr/local/bin/caddy, /usr/bin/caddy).

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setup, teardown, getAgent, getCsrf } = require('./helpers/setup');

const T = '{http.request.uuid}';
const NOT_FIXED = [`https://example.org/?a=${T}`, `https://example.org/${T}`, `https://${T}.example.org/`, 'https://example.org/%7Bhttp.request.uuid%7D', 'https://example.org/?a=%257bhttp.request.uuid%257d',
  'https://example.org/?a=\uFF5Bhttp.request.uuid\uFF5D', 'https://example.org/a b', 'https://example.org/\u0007', 'ftp://example.org/', 'example.org', 'javascript:alert(1)'];
const FIXED = ['https://example.org/', 'http://example.org/weg?a=1&b=%20x#teil', 'https://example.org:8443/100%25'];
/** 0 to 4 backslashes before an opening and a closing brace, around a name the web server knows, at the end and alone. */
const BACKSLASHES = [0, 1, 2, 3, 4].flatMap((n) => { const b = '\\'.repeat(n); return [`a${b}{http.request.uuid}z`, `a{http.request.uuid${b}}z`, `${b}{http.request.uuid${b}}`, `a${b}{`, `a${b}}`, `{a}${b}`, `${b}`, `${b}x{${b}y}${b}`]; });
/** As the web server reads it (Caddy 2.11.9, replacer.go): a backslash right before a brace goes, and the brace is text. */
function read(s) {
  let text = '';
  let expanded = 0;
  for (let i = 0; i < s.length; i++) {
    if ((s[i] === '{' || s[i] === '}') && s[i - 1] === '\\') { text = text.slice(0, -1) + s[i]; continue; }
    if (s[i] === '{' && s.indexOf('}', i) > 0) expanded++;
    text += s[i];
  }
  return { text, expanded };
}
const CLOSED = [{ handler: 'static_response', status_code: 404 }];

let agent; let csrf; let db; let settings; let caddy; let V;
before(async () => {
  await setup();
  [agent, csrf] = [getAgent(), getCsrf()];
  db = require('../src/db/connection').getDb();
  [settings, caddy, V] = ['settings', 'caddyConfig', 'caddyValidators'].map((x) => require(`../src/services/${x}`));
  db.prepare("INSERT INTO domains (domain, status) VALUES ('example.com', 'verified')").run();
});
after(teardown);
beforeEach(() => { db.prepare('DELETE FROM routes').run(); for (const k of ['action', 'body', 'redirect_url']) settings.set(`route_external_block_${k}`, ''); });
const send = (m, p, body) => agent[m](`/api/v1${p}`).set('X-CSRF-Token', csrf).send(body);
const block = (r) => caddy.__test.buildExternalBlockHandler({ external_enabled: 0, external_block_action: 'inherit', ...r });
const ROUTE = { domain: 'a.example.com', target_ip: '93.184.216.34', target_port: 80, external_enabled: false };

describe('where a blocked address leads', () => {
  it('fixedUrl: as it is, or not at all', () => {
    for (const u of FIXED) assert.equal(V.fixedUrl(` ${u} `), u);
    for (const u of [...NOT_FIXED, '', null, undefined]) assert.equal(V.fixedUrl(u), null, String(u));
  });

  it('the setting for all takes a fixed address only, whatever is sent beside it', async () => {
    for (const redirect_url of NOT_FIXED) {
      for (const body of [{ action: 'redirect', redirect_url }, { action: 'not_found', redirect_url }, { redirect_url }]) {
        const r = await send('put', '/settings/route-block-default', body);
        assert.deepEqual([r.status, !!(r.body.fields || {}).redirect_url], [400, true], JSON.stringify(body));
      }
    }
    assert.equal(settings.get('route_external_block_redirect_url', ''), '');
    for (const redirect_url of FIXED) await send('put', '/settings/route-block-default', { action: 'redirect', redirect_url }).expect(200);
  });

  it('so does each route, made, changed, through the API and the service', async () => {
    const routes = require('../src/services/routes');
    const made = (await send('post', '/routes', ROUTE).expect(201)).body.route.id;
    for (const external_block_redirect_url of NOT_FIXED) {
      for (const extra of [{ external_block_action: 'redirect' }, { external_block_action: 'not_found' }, {}]) {
        assert.equal((await send('post', '/routes', { ...ROUTE, domain: 'b.example.com', ...extra, external_block_redirect_url })).status, 400, external_block_redirect_url);
        assert.equal((await send('put', `/routes/${made}`, { ...extra, external_block_redirect_url })).status, 400, external_block_redirect_url);
      }
      await assert.rejects(routes.create({ ...ROUTE, domain: 'c.example.com', external_block_action: 'redirect', external_block_redirect_url }), { code: 'EXTERNAL_BLOCK_URL_INVALID' });
      await assert.rejects(routes.update(made, { external_block_redirect_url }), { code: 'EXTERNAL_BLOCK_URL_INVALID' });
    }
    assert.equal(routes.getById(made).external_block_redirect_url, null);
    await send('put', `/routes/${made}`, { external_block_action: 'redirect', external_block_redirect_url: FIXED[1] }).expect(200);
    assert.deepEqual(block(routes.getById(made))[0].headers.Location, [FIXED[1]]);
  });

  it('stored before, or out of a backup: closed as usual, sent nowhere', () => {
    for (const u of NOT_FIXED) {
      assert.deepEqual(block({ external_block_action: 'redirect', external_block_redirect_url: u }), CLOSED, u);
      settings.set('route_external_block_action', 'redirect');
      settings.set('route_external_block_redirect_url', u);
      assert.deepEqual(block({}), CLOSED, u);
    }
  });

  it('stored and not in use: something else can still be saved, and it is gone then', async () => {
    const id = (await send('post', '/routes', ROUTE).expect(201)).body.route.id;
    db.prepare('UPDATE routes SET external_block_redirect_url = ? WHERE id = ?').run(NOT_FIXED[0], id);
    await send('put', `/routes/${id}`, { external_block_action: 'not_found', external_block_redirect_url: NOT_FIXED[0], description: 'x' }).expect(200);
    assert.equal(db.prepare('SELECT external_block_redirect_url AS u FROM routes WHERE id = ?').get(id).u, '');
    settings.set('route_external_block_redirect_url', NOT_FIXED[0]);
    await send('put', '/settings/route-block-default', { action: 'empty', redirect_url: NOT_FIXED[0] }).expect(200);
    assert.equal(settings.get('route_external_block_redirect_url', ''), '');
  });
});

describe('every other text a person writes', () => {
  /** Strings the web server would expand, with where they stand. */
  const open = (v, at = '', out = []) => {
    if (typeof v === 'string') { if (v.replace(/\\[{}]/g, '').includes('{http.request.uuid')) out.push(at); } else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) open(x, `${at}.${k}`, out);
    return out;
  };
  const LIVE = { target_ip: '10.8.0.9', target_port: 80, enabled: 1, route_type: 'http', https_enabled: 1, external_enabled: 0 };
  async function config(f) {
    db.prepare('DELETE FROM routes').run();
    const x = { domain: 'a.example.com', ...LIVE, ...f };
    const id = db.prepare(`INSERT INTO routes (${Object.keys(x).join(', ')}) VALUES (${Object.keys(x).map(() => '?').join(', ')})`).run(...Object.values(x)).lastInsertRowid;
    if (f.enabled === undefined) db.prepare('UPDATE routes SET enabled = 1 WHERE id = ?').run(id);
    return { id, config: await caddy.buildCaddyConfig() };
  }

  it('comes out of the database into the configuration as fixed text', async () => {
    const headers = JSON.stringify({ request: [{ name: 'X-A', value: T }, { name: T, value: 'x' }], response: [{ name: 'X-B', value: `\\${T}` }] });
    const gateway = Number(db.prepare("INSERT INTO peers (name, public_key, allowed_ips, enabled, peer_type) VALUES ('gw', 'gw', '10.8.0.10/32', 1, 'gateway')").run().lastInsertRowid);
    const at = Number(db.prepare("INSERT INTO peers (name, public_key, allowed_ips, enabled) VALUES ('p', 'p', '10.8.0.9/32', 1)").run().lastInsertRowid);
    const lan = { target_kind: 'gateway', target_peer_id: gateway, target_lan_host: '192.168.1.2', target_lan_port: 80 };
    for (const f of [
      { external_block_action: 'custom', external_block_body: `<p>${T}</p>` }, { external_block_action: 'redirect', external_block_redirect_url: NOT_FIXED[0] },
      { basic_auth_enabled: 1, basic_auth_user: T, basic_auth_password_hash: T }, { backend_https: 1, backend_tls_verify: 1, backend_tls_server_name: T }, { custom_headers: headers },
      { sticky_enabled: 1, sticky_cookie_name: T, backends: JSON.stringify([{ peer_id: at, port: 80 }, { peer_id: at, port: T }]) }, { mirror_enabled: 1, mirror_targets: JSON.stringify([{ peer_id: at, port: T }]) },
      { circuit_breaker_enabled: 1, circuit_breaker_status: 'open', circuit_breaker_timeout: T }, { ...lan, target_lan_host: T }, { ...lan, target_lan_port: T }, { rate_limit_enabled: 1, rate_limit_window: T },
    ]) assert.deepEqual(open((await config(f)).config), [], JSON.stringify(f));
    // the time shown to somebody who comes too early or late, the contact for certificates, the notice of a group of gateways
    const { id } = await config({});
    db.prepare("INSERT INTO access_rules (target_type, target_id, mode, schedule) VALUES ('route', ?, 'allow', ?)").run(id, T);
    settings.set('caddy.acme_email', `${T}@example.com`);
    assert.deepEqual(open(await caddy.buildCaddyConfig()), []);
    db.prepare('DELETE FROM access_rules').run();
    settings.set('caddy.acme_email', '');
    const pool = Number(db.prepare("INSERT INTO gateway_pools (name, mode, enabled, failback_cooldown_s, created_at, outage_message) VALUES ('g', 'failover', 1, 300, 1, ?)").run(T).lastInsertRowid);
    const c = (await config({ target_kind: 'gateway', target_pool_id: pool, target_lan_host: '192.168.1.2', target_lan_port: 80 })).config;
    assert.ok(JSON.stringify(c).includes('http.request.uuid'), 'the notice is there');
    assert.deepEqual(open(c), []);
  });

  it('the contact for certificates is a plain address', async () => {
    await send('put', '/settings/acme-email', { email: `${T}@example.com` }).expect(400);
  });

  it('literal: braces are marked, backslashes stay as they are, however many there are', () => {
    assert.equal(V.literal('a{b}\\{c\\} "<'), 'a\\{b\\}\\\\{c\\\\} "<');
    assert.equal(V.literal(null), '');
    for (const t of BACKSLASHES) {
      const marked = V.literal(t);
      assert.equal(marked, t.replace(/[{}]/g, (c) => `\\${c}`), JSON.stringify(t));
      assert.deepEqual(read(marked), { text: t, expanded: 0 }, JSON.stringify(t));
    }
  });
});

const BIN = [process.env.GC_CADDY_BIN, '/usr/local/bin/caddy', '/usr/bin/caddy'].find((b) => b && fs.existsSync(b));
describe('a real Caddy', { skip: BIN ? false : 'no Caddy here' }, () => {
  const PAGE = `<style>p{color:red}</style><p>${T} \\${T} \\\\{x\\} {http.request.host} }{ {</p>`;
  let child; let dir; let port;
  const free = () => new Promise((ok, no) => { const s = net.createServer(); s.once('error', no); s.listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => ok(p)); }); });
  const get = (p) => new Promise((ok) => { http.get({ host: '127.0.0.1', port, path: p }, (r) => { let body = ''; r.setEncoding('utf8'); r.on('data', (x) => { body += x; }); r.on('end', () => ok({ status: r.statusCode, location: r.headers.location, body })); }).on('error', () => ok(null)); });
  before(async () => {
    port = await free();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-caddy-text-'));
    const on = (p, handle) => ({ match: [{ path: [p] }], handle, terminal: true });
    const cfg = { admin: { disabled: true, config: { persist: false } }, apps: { http: { servers: { s: { listen: [`127.0.0.1:${port}`], automatic_https: { disable: true }, routes: [
      on('/page', block({ external_block_action: 'custom', external_block_body: PAGE })), on('/stored', block({ external_block_action: 'redirect', external_block_redirect_url: NOT_FIXED[0] })),
      ...BACKSLASHES.map((t, i) => on(`/b${i}`, block({ external_block_action: 'custom', external_block_body: `<${t}>` }))),
      on('/fixed', block({ external_block_action: 'redirect', external_block_redirect_url: FIXED[1] })),
    ] } } } } };
    fs.writeFileSync(path.join(dir, 'c.json'), JSON.stringify(cfg));
    child = spawn(BIN, ['run', '--config', path.join(dir, 'c.json')], { env: { PATH: process.env.PATH, HOME: dir, XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir }, stdio: 'ignore' });
    for (let i = 0; i < 100 && !(await get('/fixed')); i++) await new Promise((r) => { setTimeout(r, 100); });
  });
  after(async () => { if (child) { const gone = new Promise((r) => { child.once('exit', r); }); child.kill(); await gone; } fs.rmSync(dir, { recursive: true, force: true }); });

  it('a page comes out as it was written, an address leads where it says or nowhere', async () => {
    const page = await get('/page');
    assert.deepEqual([page.status, page.body], [404, PAGE]);
    for (const [i, t] of BACKSLASHES.entries()) assert.equal((await get(`/b${i}`)).body, `<${t}>`, JSON.stringify(t));
    const stored = await get('/stored');
    assert.deepEqual([stored.status, stored.location, stored.body], [404, undefined, '']);
    assert.deepEqual([(await get('/fixed')).status, (await get('/fixed')).location], [302, FIXED[1]]);
  });
});
