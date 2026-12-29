'use strict';

// Starts app-assistant.js (the app with the stand-in for the server side of the
// AI assistant) as a process of its own: own port, own empty database. Used by
// the scenarios 44-assistant.js, 45-assistant-plans.js, 46-assistant-watch.js and, with the real
// server side (app-setup.js), 47-assistant-setup.js.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

/** script: the app to start, beside this file. */
async function startApp(host = '127.0.0.1', script = 'app-assistant.js') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-e2e-assistant-'));
  const port = await freePort();
  const base = `http://${host}:${port}`;
  const at = (...p) => path.join(dir, ...p);
  const env = { ...process.env, GC_PORT: String(port), GC_BASE_URL: base, GC_DATA_DIR: dir, GC_DB_PATH: at('gatecontrol.db'), GC_CADDY_DATA_DIR: at('caddy'), GC_BACKUP_DIR: at('backups'), GC_DNS_HOSTS_FILE: at('dns', 'peers.hosts'),
    GC_WG_CONFIG_PATH: at('wireguard', 'wg0.conf'), GC_SUPPORT_BUNDLE_DIR: at('support'), GC_SERVER_LOG: 'off' };
  fs.mkdirSync(at('dns'), { recursive: true });
  const logFile = at('app.log');
  const out = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, [path.join(ROOT, 'tests', 'e2e', script)], { cwd: ROOT, env, stdio: ['ignore', out, out] });
  let up = false;
  for (let i = 0; i < 160 && !up && child.exitCode === null; i += 1) {
    up = await fetch(base + '/login').then((r) => r.status === 200, () => false);
    if (!up) await new Promise((r) => { setTimeout(r, 250); });
  }
  return {
    up, base, dbFile: env.GC_DB_PATH, log: () => { try { return fs.readFileSync(logFile, 'utf8').slice(-1200); } catch (_) { return ''; } },
    async stop() {
      if (child.exitCode === null) { await new Promise((r) => { child.once('exit', r); child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 4000).unref(); }); }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    },
  };
}

module.exports = { startApp };
