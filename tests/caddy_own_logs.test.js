'use strict';

// Suchworte gehören nicht ins Protokoll (services/caddyOwnLogs.js): bei GateControls eigenen Adressen fehlt alles nach dem
// Fragezeichen, in der Adresse, im Referer, in der Weiterleitung und in den Fehlerzeilen. Dienste des Nutzers bleiben, wie sie sind.
// Der dritte Test läuft gegen ein echtes Caddy (GC_CADDY_BIN, /usr/local/bin/caddy, /usr/bin/caddy) und fällt ohne eines aus.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');

process.env.NODE_ENV = 'test';
process.env.GC_LOG_LEVEL = process.env.GC_LOG_LEVEL || 'silent';
process.env.GC_SECRET = process.env.GC_SECRET || crypto.randomBytes(32).toString('hex');
process.env.GC_ENCRYPTION_KEY = process.env.GC_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-caddy-ownlogs-'));
process.env.GC_DB_PATH = path.join(tmp, 'test.db');
process.env.GC_DATA_DIR = tmp;
process.env.GC_CADDY_DATA_DIR = path.join(tmp, 'caddy');
process.env.GC_BASE_URL = 'https://gc.example.com';
fs.mkdirSync(process.env.GC_CADDY_DATA_DIR, { recursive: true });

const CADDY = [process.env.GC_CADDY_BIN, '/usr/local/bin/caddy', '/usr/bin/caddy'].filter(Boolean).find((b) => fs.existsSync(b)) || null;
const skip = CADDY ? false : 'no Caddy binary (build the image or set GC_CADDY_BIN)';
const ACCESS = path.join(process.env.GC_CADDY_DATA_DIR, 'access.log');
const DEFAULT = path.join(tmp, 'default.log');
const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };

let built;
let portalHost;
let caddy;
let upstream;
let port;

function get(host, p, headers = {}) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: p, headers: { Host: host, 'User-Agent': 'gc-test', ...headers } }, (res) => {
      res.on('data', () => {}); res.on('end', () => resolve(res.statusCode)); res.on('error', () => resolve(res.statusCode));
    });
    req.on('error', () => resolve(null));
  });
}
async function until(fn, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end;) { const v = await fn(); if (v) return v; await new Promise((r) => { setTimeout(r, 50); }); }
  return null;
}

before(async () => {
  require('../src/db/migrations').runMigrations();
  const db = require('../src/db/connection').getDb();
  db.prepare("INSERT INTO routes (domain, target_ip, target_port, enabled, https_enabled) VALUES ('cloud.example.com', '127.0.0.1', 8081, 1, 1)").run();
  db.prepare("INSERT OR REPLACE INTO mcp_cloud (id, domain, on_at) VALUES (1, 'mcp.example.com', ?)").run(Date.now());
  built = require('../src/services/caddyConfig').buildCaddyConfig();
  portalHost = require('../src/services/portalConfig').effectivePortalHost().host;
  if (!CADDY) return;
  // half a body, then the connection is dropped: a warning of reverse_proxy in the default log
  upstream = http.createServer((req, res) => { res.writeHead(200, { 'Content-Length': '1000' }); res.write('partial'); setTimeout(() => res.socket.destroy(), 30); });
  await new Promise((r) => { upstream.listen(0, '127.0.0.1', r); });
  port = await new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => resolve(p)); }); });
  // the generated logging and the logger names of srv0, as they are — only the places differ
  const logging = JSON.parse(JSON.stringify(built.logging));
  for (const l of Object.values(logging.logs)) {
    if (!l.writer) l.writer = { output: 'file', filename: DEFAULT }; // stderr in the image
    else if (l.writer.filename === '/data/caddy/access.log') l.writer.filename = ACCESS;
  }
  const routes = [
    { match: [{ path: ['*/abort'] }, { header: { 'X-Abort': ['1'] } }], handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: `127.0.0.1:${upstream.address().port}` }] }] },
    { match: [{ path: ['*/fehler'] }], handle: [{ handler: 'error', error: 'kaputt', status_code: 500 }] },
    { match: [{ path: ['*/weiter'] }], handle: [{ handler: 'static_response', status_code: 302, headers: { Location: ['https://{http.request.host}{http.request.uri}'] } }] },
    { match: [{ path: ['/mcp/*'] }], handle: [{ handler: 'static_response', status_code: 401, headers: { 'WWW-Authenticate': ['Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource{http.request.uri.path}"'] } }] },
    { match: [{ path: ['/.env'] }], handle: [{ handler: 'static_response', status_code: 404, headers: { 'X-Gc-Block': ['1'], 'X-Gc-App': ['1'] } }] },
    { handle: [{ handler: 'static_response', status_code: 200, body: 'ok' }] },
  ];
  const file = path.join(tmp, 'caddy.json');
  const srv0 = { listen: [`127.0.0.1:${port}`], automatic_https: { disable: true }, logs: built.apps.http.servers.srv0.logs, routes };
  fs.writeFileSync(file, JSON.stringify({ admin: { disabled: true }, logging, apps: { http: { servers: { srv0 } } } }));
  caddy = spawn(CADDY, ['run', '--config', file], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, XDG_DATA_HOME: tmp, XDG_CONFIG_HOME: tmp } });
  let err = '';
  caddy.stderr.on('data', (d) => { err += d; });
  assert.ok(await until(() => get('bereit.example.com', '/ok').then((s) => s === 200)), `caddy did not come up: ${err.slice(-800)}`);
});

after(async () => {
  if (caddy) { caddy.kill('SIGKILL'); await new Promise((r) => { caddy.once('exit', r); }); }
  if (upstream) await new Promise((r) => { upstream.close(r); });
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('Verwaltung und Portal haben einen eigenen Protokollnamen, Dienste nicht; alles in derselben Datei', () => {
  const { logger_names: names, default_logger_name: rest } = built.apps.http.servers.srv0.logs;
  assert.deepEqual([names['gc.example.com'], names[portalHost], rest], [['gc_own'], ['gc_own'], 'access']);
  assert.equal(names['cloud.example.com'], undefined);
  const { access, own } = built.logging.logs;
  assert.deepEqual(own.writer, access.writer);
});

test('echtes Caddy: Anmeldung des Cloud-Zugangs: weder state noch code noch die persönliche Adresse, auch nicht in Warnungen', { skip }, async () => {
  const mine = 'abcdefghijklmnopqrstuvwxyz';
  const ticket = `aut_${'0a1b2c3d'.repeat(3)}`;
  const q = `client_id=https%3A%2F%2Fclaude.ai%2Fx&state=ANMELDUNG1&code_challenge=ANMELDUNG2&resource=https%3A%2F%2Fmcp.example.com%2Fmcp%2F${mine}`;
  await get('gc.example.com', `/oauth/authorize?${q}`);
  await get('gc.example.com', `/oauth/cloud/callback?code=ANMELDUNG3&state=ANMELDUNG4`);
  await get('gc.example.com', `/login?returnTo=%2Fsettings%2Fmcp%2Fconnect%2F${ticket}`);
  await get('gc.example.com', `/settings/mcp/connect/${ticket}`, { Referer: `https://gc.example.com/settings/mcp/connect/${ticket}` });
  await get('mcp.example.com', `/mcp/${mine}?x=ANMELDUNG5`);
  await get('mcp.example.com', `/.well-known/oauth-protected-resource/mcp/${mine}`);
  // the answer breaks off: a warning of the reverse proxy, which names no host of GateControl's
  const warnings = () => (read(DEFAULT).match(/aborting with incomplete response/g) || []).length;
  const was = warnings();
  for (const p of ['/oauth/authorize', '/OAuth/cloud/callback', '/login']) {
    await get('gc.example.com', `${p}?returnTo=${ticket}&state=ANMELDUNG6`, { 'X-Abort': '1' });
  }
  await get('mcp.example.com', `/mcp/${mine}`, { 'X-Abort': '1' });
  // a service of the person signs in its own way
  await get('cloud.example.com', '/login?user=dienstanmeldung', { 'X-Abort': '1' });
  assert.ok(await until(() => warnings() === was + 5));
  const access = read(ACCESS);
  const errors = read(DEFAULT);
  for (const text of [access, errors]) {
    assert.doesNotMatch(text, /ANMELDUNG/);
    assert.ok(!text.includes(mine) && !text.includes(ticket));
  }
  assert.match(access, /"uri":"\/oauth\/authorize\?REDACTED"/);
  assert.match(access, /"uri":"\/mcp\/REDACTED\?REDACTED"/);
  assert.match(access, /oauth-protected-resource\/mcp\/REDACTED/);
  assert.ok(access.includes('dienstanmeldung') && errors.includes('dienstanmeldung'));
});

test('die Wege unter /api/v1 im Filter sind die der Oberfläche', () => {
  const { OWN_API } = require('../src/services/caddyOwnLogs');
  const src = ['../src/routes/api/index.js', '../src/routes/index.js'].map((f) => fs.readFileSync(path.join(__dirname, f), 'utf8'));
  const found = new Set([...src[0].matchAll(/router\.(?:use|get|post)\('\/([a-z0-9-]+)/g)].map((m) => m[1]));
  for (const m of src[1].matchAll(/['"]\/api\/v1\/([a-z0-9-]+)/g)) if (m[1] !== 'integrations') found.add(m[1]);
  assert.deepEqual([...found].filter((x) => !OWN_API.includes(x)), [], 'a new router belongs into OWN_API');
});

test('echtes Caddy: eigene Adressen ohne Suchworte, Dienste ganz, und wer das Protokoll liest, kommt weiter damit zurecht', { skip }, async () => {
  const API = '/api/v1/portal/plugins/gatecontrol-mail/search';
  const was = (read(DEFAULT).match(/aborting with incomplete response/g) || []).length;
  await get('gc.example.com', `${API}?q=GEHEIM1&f=%7B%22words%22%3A%5B%22GEHEIM2%22%5D%7D`, { Referer: 'https://gc.example.com/logs?q=GEHEIM3' });
  await get('GC.example.com:443', '/logs?q=GEHEIM4?GEHEIM5');
  await get(portalHost, '/auto?t=GEHEIM6');
  await get(portalHost, '/weiter?q=GEHEIM7');
  await get('gc.example.com', '/x/fehler?q=GEHEIM8', { Referer: 'https://gc.example.com/x?q=GEHEIM9' });
  await get('gc.example.com', `${API}/abort?q=GEHEIM10`);
  await get('gc.example.com', '/.env?x=GEHEIM11');
  for (const p of ['/logs/abort', '/API/V1/Peers/abort', '//api/v1/peers/abort', '/plugins/abort']) await get('gc.example.com', `${p}?q=GEHEIM13`);
  await get('gc.example.com', '/peers');
  // a service of the person: as before, but for a Referer of GateControl
  await get('cloud.example.com', '/suche?q=dienstwort', { Referer: 'https://cloud.example.com/a?b=dienstherkunft' });
  await get('cloud.example.com', '/b?q=dienstzwei', { Referer: 'https://GC.example.com/routes?q=GEHEIM12' });
  await get('cloud.example.com', '/x/fehler?q=dienstfehler');
  await get('cloud.example.com', '/x/abort?q=dienstabbruch');
  await get('cloud.example.com', '/ende');
  assert.ok(await until(() => read(ACCESS).includes('/ende')));
  assert.ok(await until(() => (read(DEFAULT).match(/aborting with incomplete response/g) || []).length === was + 6));
  const access = read(ACCESS);
  const errors = read(DEFAULT);
  assert.doesNotMatch(access + errors, /GEHEIM/);
  for (const w of ['dienstwort', 'dienstherkunft', 'dienstzwei']) assert.ok(access.includes(w), w);
  for (const w of ['dienstfehler', 'dienstabbruch']) assert.ok(errors.includes(w), w);
  assert.match(errors, /"logger":"http\.log\.error\.gc_own"[^\n]*fehler\?REDACTED/);
  assert.doesNotMatch(errors, /"logger":"http\.log\.access/);

  // every request once, each line whole
  const lines = access.trim().split('\n').map((l) => JSON.parse(l));
  const before = lines.findIndex((l) => l.request.uri.startsWith(API));
  assert.equal(lines.slice(before).length, 17);
  // the readers: the log pages and the export
  const log = require('../src/services/accessLog');
  const all = await log.entries();
  const e = all.find((x) => x.uri.startsWith(API));
  assert.deepEqual([e.uri, e.host, e.status, e.method, e.user_agent], [`${API}?REDACTED`, 'gc.example.com', 200, 'GET', 'gc-test']);
  assert.ok(all.some((x) => x.uri === '/peers'), 'without a question mark nothing changes');
  assert.equal((await log.getRecent(50, { q: 'gatecontrol-mail/search?' })).total, 1);
  assert.equal((await log.getAllFiltered({ q: 'dienstwort' })).length, 1);
  // the IP block: its marks in the answer's headers and the probe path
  const env = lines.find((l) => l.request.uri.startsWith('/.env'));
  assert.deepEqual([env.request.uri, env.resp_headers['X-Gc-Block'], env.resp_headers['X-Gc-App']], ['/.env?REDACTED', ['1'], ['1']]);
  delete env.resp_headers;
  env.request.client_ip = env.request.remote_ip = '1.2.3.4';
  const count = () => require('../src/db/connection').getDb().prepare("SELECT COUNT(*) AS n FROM ip_block_failures WHERE ip = '1.2.3.4' AND source = 'scan'").get().n;
  require('../src/services/ipBlock').noteAccessLines([JSON.stringify(env)]);
  assert.equal(count(), 1);
});
