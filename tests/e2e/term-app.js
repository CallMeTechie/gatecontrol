'use strict';

// The SSH terminal page (templates/aurora/pages/remote-term.njk + public/js/remote-term.js) without
// GateControl behind it: the real template, scripts, stylesheet and CSP, and a WebSocket that speaks
// gc-term.v1. What the terminal shows comes from the test (send) or from a real program in a pty
// (spawnPty: script(1), e.g. tmux). Used by scenarios/48-terminal-copy.js.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { WebSocketServer } = require('ws');
const nunjucks = require('nunjucks');

const ROOT = path.join(__dirname, '..', '..');
const TYPES = { '.js': 'application/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' };

function render({ mode, lang, nonce, record }) {
  const texts = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'i18n', lang + '.json'), 'utf8'));
  const env = new nunjucks.Environment(new nunjucks.FileSystemLoader(path.join(ROOT, 'templates')), { autoescape: true });
  require('../../src/utils/scriptJson').addTo(env);
  return env.render('aurora/pages/remote-term.njk', {
    t: (k) => (texts[k] != null ? texts[k] : k), language: lang, appName: 'GateControl', appVersion: 'e2e', cspNonce: nonce, csrfToken: 'x',
    remoteRef: 'A'.repeat(43), term: { mode, record: !!record, tmux: 'work', target: 'Server', gateway: null },
  });
}

/** → { url(mode, lang), send(text), input(): string, clear(), size(), spawnPty(command, env), stopPty(), close() } */
async function start() {
  let ws = null;
  let input = '';
  let size = { cols: 80, rows: 24 };
  let child = null;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (req.method === 'POST') { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ ok: true, token: 'tok', wsPath: '/ws', ttl: 60, engine: 'term' })); return; }
    if (u.pathname === '/term') {
      const nonce = 'e2enonce';
      res.setHeader('Content-Security-Policy', `default-src 'self'; style-src-elem 'self' 'nonce-${nonce}'; style-src-attr 'unsafe-inline'; font-src 'self'; script-src 'self' 'nonce-${nonce}'; img-src 'self' data: blob:; connect-src 'self'`);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(render({ mode: u.searchParams.get('mode') === 'view' ? 'view' : 'control', lang: u.searchParams.get('lang') === 'en' ? 'en' : 'de', nonce }));
      return;
    }
    const file = path.join(ROOT, 'public', path.normalize(u.pathname));
    if (!file.startsWith(path.join(ROOT, 'public') + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.statusCode = 404; res.end(); return; }
    res.setHeader('Content-Type', TYPES[path.extname(file)] || 'application/octet-stream');
    fs.createReadStream(file).pipe(res);
  });
  const wss = new WebSocketServer({ server, path: '/ws', handleProtocols: () => 'gc-term.v1' });
  wss.on('connection', (s) => {
    ws = s;
    s.on('message', (d, bin) => {
      if (bin) { input += d.toString('utf8'); if (child) child.stdin.write(d); return; }
      const m = JSON.parse(String(d));
      if (m.t === 'hello' || m.t === 'resize') size = { cols: m.cols, rows: m.rows };
      if (m.t === 'hello') s.send(JSON.stringify({ t: 'ready', tmux: { available: true, session: 'work' }, mode: 'control' }));
    });
    s.on('close', () => { if (ws === s) ws = null; });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const stopChild = () => { if (child) { const c = child; child = null; c.stdout.destroy(); c.stdin.destroy(); c.kill('SIGKILL'); } };
  return {
    // 127.0.0.1 is a secure context (clipboard API), http://term.test in the scenario is not
    url: (mode = 'control', lang = 'de', host = '127.0.0.1') => `http://${host}:${port}/term?mode=${mode}&lang=${lang}`,
    send: (text) => ws && ws.send(Buffer.from(text, 'utf8')),
    frame: (o) => ws && ws.send(JSON.stringify(o)),
    input: () => input,
    clear: () => { input = ''; },
    size: () => size,
    spawnPty(command, env = {}) {
      stopChild();
      child = spawn('script', ['-qfec', `stty rows ${size.rows} cols ${size.cols}; ${command}`, '/dev/null'], { env: { ...process.env, TERM: 'xterm-256color', LANG: 'C.UTF-8', ...env }, stdio: ['pipe', 'pipe', 'ignore'] });
      child.stdin.on('error', () => { /* it ended */ });
      child.stdout.on('data', (d) => ws && ws.send(d));
    },
    stopPty: stopChild,
    async close() { stopChild(); for (const c of wss.clients) c.terminate(); await new Promise((r) => server.close(r)); },
  };
}

module.exports = { start };
