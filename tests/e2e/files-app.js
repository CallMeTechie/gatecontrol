'use strict';

// The file area of an SSH session (docs/feature-ssh-files.md) without GateControl around it: the real templates,
// scripts, stylesheet and CSP, the real requests (routes/remoteFiles.js), an ssh2 connection and the real sftp-server
// of OpenSSH in a temporary folder. The terminal beside it answers just enough. Used by scenarios/49-ssh-files.js,
// which touches nothing outside `home`: what a system folder or a refusal looks like is answered by the scenario.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const nunjucks = require('nunjucks');
const { WebSocketServer } = require('ws');
const bridge = require('../helpers/sshBridge');
const { SUDO } = require('../helpers/fakeSudo');
const openers = require('../../src/services/remote/files/open');
const real = require('../helpers/sftpServer');
const { Workspace, _RootArea: RootArea } = require('../../src/services/remote/files/workspace');
const { handlers } = require('../../src/routes/remoteFiles');
const { remoteFilesLimiter } = require('../../src/middleware/rateLimit');

const { announce } = RootArea.prototype;
const ROOT = path.join(__dirname, '..', '..');
const CSRF = 'e2e-csrf';
const NONCE = 'e2enonce';

/**
 * admin: { password } → a script plays sudo (it gives no other rights), the bin „of root“ lies in the same temporary
 * folder.
 * → { url(page, lang), home, log, drop() (the connection breaks), end(reason), renew(options), close() }
 */
async function start({ admin = null } = {}) {
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gc-e2e-files-')));
  const home = path.join(top, 'demo'); // a name a person would see
  if (!admin) fs.mkdirSync(home);
  // an account of its own: the tries with a sudo password are counted per account, over all scenarios of a run
  const more = { target: top, login: `e2e ${top}` };
  let deviceEnv = process.env;
  if (admin) {
    for (const d of ['demo', 'root', 'bin']) fs.mkdirSync(path.join(top, d));
    fs.writeFileSync(path.join(top, 'bin', 'sudo'), SUDO, { mode: 0o755 });
    deviceEnv = { ...process.env, PATH: `${path.join(top, 'bin')}:${process.env.PATH}`, MODE: 'ask', RIGHT: admin.password, SEEN: path.join(top, 'bin', 'seen') };
    Object.assign(more, { sudo: true, rootHome: path.join(top, 'root') });
    openers._paths = [real.bin];
    // the sudo of the script gives no other rights: what „root“ makes here belongs to whoever runs this, its bin as well
    if (process.getuid() !== 0) RootArea.prototype.announce = function announce2() { this.trash._uid = async () => process.getuid(); return announce.call(this); };
  }
  const device = await bridge.start({ cwd: home, env: deviceEnv });
  const log = [];
  let area = null;
  let late = 0;
  const renew = (o = {}) => { if (area) area.close(); area = new Workspace({ person: 1, account: 'demo', write: true, connect: () => device.connect(), audit: (a, d) => log.push([a, d]), ...more, ...o }); };
  renew();
  const env = new nunjucks.Environment(new nunjucks.FileSystemLoader(path.join(ROOT, 'templates')), { autoescape: true });
  require('../../src/utils/scriptJson').addTo(env);
  const app = express();
  app.use(remoteFilesLimiter); // the one of the app
  app.use((req, res, next) => {
    res.set('Content-Security-Policy', `default-src 'self'; style-src-elem 'self' 'nonce-${NONCE}'; style-src-attr 'unsafe-inline'; font-src 'self'; script-src 'self' 'nonce-${NONCE}'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'self'`);
    next();
  });
  app.use(express.json());
  const h = handlers({ workspaceOf: () => area, personOf: () => 1, csrf: (req, res, next) => { if (req.headers['x-csrf-token'] !== CSRF) res.status(403).json({ ok: false, error: 'csrf' }); else next(); } });
  app.post('/x/files/do', h.act);
  app.put('/x/files/upload/:id', h.part);
  app.get('/x/files/download/:key', h.download);
  app.post(/^\/remote\/session\/[^/]+\/token$/, (req, res) => res.json({ ok: true, token: 'tok', wsPath: '/ws', ttl: 60, engine: 'term' }));
  app.get(['/term', '/files'], (req, res) => {
    const lang = req.query.lang === 'en' ? 'en' : 'de';
    const texts = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'i18n', lang + '.json'), 'utf8'));
    const files = { base: '/x/files', target: 'Debian-Server' };
    res.type('html').send(env.render(`aurora/pages/remote-${req.path === '/term' ? 'term' : 'files'}.njk`, {
      t: (k) => (texts[k] != null ? texts[k] : k), language: lang, appName: 'GateControl', appVersion: 'e2e', cspNonce: NONCE, csrfToken: CSRF,
      remoteRef: 'A'.repeat(43), files, term: { mode: req.query.mode === 'view' ? 'view' : 'control', record: false, tmux: 'work', target: files.target, gateway: null, files },
    }));
  });
  app.use(express.static(path.join(ROOT, 'public')));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const wss = new WebSocketServer({ server, path: '/ws', handleProtocols: () => 'gc-term.v1' });
  const sizes = [];
  const typed = []; // what the terminal sent to the shell
  wss.on('connection', (s) => s.on('message', (d, bin) => {
    if (bin) { typed.push(String(d)); return; }
    const m = JSON.parse(String(d));
    if (m.cols) sizes.push(m.cols);
    if (m.t === 'hello') { s.send(JSON.stringify({ t: 'ready', tmux: { available: true, session: 'work' }, mode: 'control' })); s.send(Buffer.from('demo@debian:~/webseite$ claude\r\n')); }
  }));
  return {
    url: (page = 'files', lang = 'de') => `http://127.0.0.1:${server.address().port}/${page}?lang=${lang}`,
    home, log, sizes, typed, renew,
    /** What the shell writes, and its end. */
    shell: (text) => { for (const c of wss.clients) c.send(Buffer.from(text)); },
    hangUp: () => { for (const c of wss.clients) { c.send(JSON.stringify({ t: 'exit', code: 0 })); c.close(1000); } },
    /** Every file made inside a copy takes `ms` longer (0: as it is). */
    slow: (ms) => { late = ms; const f = area.sftp; if (f && !f.late) { f.late = true; const { openFile } = f; f.openFile = async (q, how, mode) => { if (late && how === 'create' && String(q).includes('.part/')) await new Promise((r) => { setTimeout(r, late); }); return openFile.call(f, q, how, mode); }; } },
    drop: () => { if (area.client) area.client.end(); },
    end: (reason) => area.close(reason),
    async close() {
      area.close();
      for (const c of wss.clients) c.terminate();
      server.closeAllConnections();
      await new Promise((r) => { server.close(r); });
      device.stop();
      openers._paths = null;
      RootArea.prototype.announce = announce;
      fs.rmSync(top, { recursive: true, force: true });
    },
  };
}

module.exports = { start };
