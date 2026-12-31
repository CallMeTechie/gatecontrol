'use strict';

// See ssh-files.sh. Every step is a click a person would make; what they caused is looked up on the device itself.

const { spawn, execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..', '..');
const { WORK, OUT, GC_PLUGINS, DEVICE_PASSWORD } = process.env;
const ID = 'gatecontrol-remote';
const BASE = 'http://127.0.0.1:3000';
const ADMIN = { username: 'admin', password: 'Live!Admin12345' };
const KIM = { username: 'kim', password: 'Live!Kim-1234567' };
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
let bad = 0;
const step = (name, ok, info) => { if (!ok) bad++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || info === undefined ? '' : ' — ' + info}`); };

async function startServer() {
  const signature = require(path.join(ROOT, 'src/services/plugins/signature'));
  const keys = signature.generateKeyPair(); // of this run only
  const d = path.join(WORK, 'data');
  const env = {
    PATH: process.env.PATH, HOME: d, NODE_ENV: 'test', GC_DATA_DIR: d, GC_DB_PATH: path.join(d, 'gatecontrol.db'), GC_CADDY_DATA_DIR: path.join(d, 'caddy'), GC_BACKUP_DIR: path.join(d, 'backups'),
    GC_DNS_HOSTS_FILE: path.join(d, 'dns/peers.hosts'), GC_WG_CONFIG_PATH: path.join(d, 'wireguard/wg0.conf'), GC_SUPPORT_BUNDLE_DIR: path.join(d, 'support'), GC_DATA_PATH: d, GC_HOST: '127.0.0.1',
    GC_BASE_URL: BASE, GC_ADMIN_USER: ADMIN.username, GC_ADMIN_PASSWORD: ADMIN.password, GC_DEFAULT_LANGUAGE: 'de', GC_LOG_LEVEL: 'warn', GC_PLUGIN_PUBKEYS: JSON.stringify([keys.publicKey]),
    GC_SECRET: crypto.randomBytes(32).toString('hex'), GC_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'), GC_RATE_LIMIT_LOGIN: '100000', GC_RATE_LIMIT_API: '100000',
  };
  for (const x of ['caddy', 'backups', 'dns', 'wireguard', 'support']) fs.mkdirSync(path.join(d, x), { recursive: true });
  const log = fs.openSync(path.join(OUT, 'server.log'), 'w');
  const child = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, env, stdio: ['ignore', log, log] });
  for (let i = 0; i < 120; i++) { try { if ((await fetch(BASE + '/login')).ok) return { child, keys, env }; } catch { /* starting */ } await wait(500); }
  throw new Error('the server did not start, see server.log');
}

/** The plugin as it is in its checkout, signed for this run; the licence is not what is tested here. */
function plugin(keys) {
  const { stage } = require(path.join(GC_PLUGINS, 'tools/stage'));
  const { packDir } = require(path.join(ROOT, 'scripts/plugin-pack'));
  const s = stage(path.join(GC_PLUGINS, 'plugins', ID));
  try { return packDir(s.dir, { signingKey: keys.privateSeed, overrides: { license: { required: false } } }); } finally { s.cleanup(); }
}

module.exports = { ROOT, WORK, OUT, ID, BASE, ADMIN, KIM, DEVICE_PASSWORD, wait, step, startServer, plugin, failed: () => bad, chromium, execFileSync, fs, path };
if (require.main === module) {
  require('./ssh-files-steps').run(module.exports).then(() => process.exit(bad ? 1 : 0), (e) => { console.log('CRASH ' + e.stack); process.exit(1); });
}
