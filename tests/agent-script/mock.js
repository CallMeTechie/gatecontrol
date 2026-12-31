'use strict';

// A stand-in for GateControl with the plugin „Fernzugriff“ for tests/agent-script/run.sh: the real GET /agent.sh
// (routes/agentScript.js), the enrollment and the app API of the plugin as the agent uses them. Example data only.
//
//   GC_BASE_URL=https://gate.example.test:8443 node mock.js <key.pem> <cert.pem> <release dir>
//
// Codes: 1111-… 2222-… 3333-… 4444-… 5555-… work once each (for the last two „share open“ fails twice / always), everything else is refused like an expired one.
// Variants of the script for the failures: /bad-sums.sh (SHA256SUMS exchanged), /bad-package.sh (package exchanged),
// /mirror.sh (the release from this server instead of GitHub). GET /facts: one line per fact run.sh checks
// („used <code>“, „code in an address“, „name arrived“, „device <id> <share mode>“) — never something of a request.

const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');
const express = require('express');
const agentScript = require('../../src/services/remote/agentScript');

const [key, cert, releaseDir] = process.argv.slice(2);
// everything is read once at the start and kept in memory
const release = new Map(fs.readdirSync(releaseDir).map((f) => [f, fs.readFileSync(path.join(releaseDir, f))]));
const NAME = 'Kims Büro';
const facts = new Set();
const ORIGIN = agentScript.origin();
// console.sh brings a WireGuard hub of its own: its public key, the private key of the computer, its port
const { GC_TEST_HUB_KEY, GC_TEST_CLIENT_KEY, GC_TEST_HUB_PORT } = process.env;
const HUB_KEY = GC_TEST_HUB_KEY || crypto.randomBytes(32).toString('base64');
const SSH_KEY = (() => {
  const s = (b) => Buffer.concat([Buffer.from([0, 0, 0, b.length]), b]);
  return 'ssh-ed25519 ' + Buffer.concat([s(Buffer.from('ssh-ed25519')), s(crypto.randomBytes(32))]).toString('base64');
})();
const codes = new Set(['1111-1111-1111-1111', '2222-2222-2222-2222', '3333-3333-3333-3333', '4444-4444-4444-4444', '5555-5555-5555-5555']);
// how often „share open“ is not answered for the device of a code: the plugin is just starting, or it stays away
const SHARE_FAILS = new Map([['4444-4444-4444-4444', 2], ['5555-5555-5555-5555', Infinity]]);
let peers = 0;
const tokens = new Map(); // token → { id, ip, ssh }

const app = express();
app.use(express.json());
app.use((req, res, next) => {
  if (/(?:[0-9A-Fa-f]{4}-){3}/.test(decodeURIComponent(req.originalUrl))) facts.add('code in an address');
  if (req.path.endsWith('/host/register') && req.body.name === NAME) facts.add('name arrived');
  next();
});
app.get('/facts', (req, res) => res.type('text/plain').send([...facts, ...[...tokens.values()].map((d) => `device ${d.id} ${d.shareMode === 'open' ? 'open' : 'code'}`)].join('\n') + '\n'));
app.use(require('../../src/routes/agentScript'));

const variant = (from, to) => (req, res) => {
  const s = agentScript.script().body;
  const out = s.replace(from, to);
  if (out === s) return res.status(500).end();
  return res.type('text/plain').send(out);
};
const releaseAt = (dir) => variant(/^release=.*$/m, `release='${ORIGIN}/${dir}'`);
app.get('/mirror.sh', releaseAt('release'));
app.get('/bad-sums.sh', releaseAt('release-sums'));
app.get('/bad-package.sh', releaseAt('release-package'));
app.get('/release{-:broken}/:file', (req, res) => {
  const f = req.params.file;
  const b = release.get(f);
  if (!b) return res.status(404).end();
  const spoil = req.params.broken === 'sums' ? f === 'SHA256SUMS' : req.params.broken === 'package' && f !== 'SHA256SUMS';
  return res.type('application/octet-stream').send(spoil ? Buffer.concat([b, Buffer.from('\n')]) : b);
});

app.post('/api/v1/client/enroll', (req, res) => {
  const code = [...codes].find((c) => c === req.body.code);
  if (!code) return res.status(400).json({ ok: false, error: 'invalid_or_expired' });
  codes.delete(code);
  facts.add(`used ${code}`);
  const n = ++peers;
  const token = 'gc_' + crypto.randomBytes(48).toString('hex');
  const ip = `10.8.0.${40 + n}`;
  tokens.set(token, { id: 100000 + n, ip, ssh: null, shareMode: 'code', shareFails: SHARE_FAILS.get(code) || 0 });
  const wg = `[Interface]\nPrivateKey = ${GC_TEST_CLIENT_KEY || crypto.randomBytes(32).toString('base64')}\nAddress = ${ip}/32\nDNS = 10.8.0.1\n\n[Peer]\nPublicKey = ${HUB_KEY}\n`
    + `Endpoint = ${GC_TEST_HUB_PORT ? `gate.example.test:${GC_TEST_HUB_PORT}` : '192.0.2.1:51820'}\nAllowedIPs = 0.0.0.0/0\nPersistentKeepalive = 25\n`;
  return res.json({ ok: true, kind: 'device', token, peerId: n, peerName: 'appserver', config: wg, hash: crypto.createHash('sha256').update(wg).digest('hex'),
    scopes: ['client'], vpn: { subnet: '10.8.0.0/24', gateway: '10.8.0.1' } });
});

// „Rechner verbinden“ (docs/feature-linux-pairing.md): confirmed at the third question, except for a computer called „wartet“
let pair = null;
app.post('/api/v1/client/linux-pair/start', (req, res) => {
  pair = { order: req.body, asked: 0 };
  facts.add(`pairing ${/^[a-z]+$/.test(req.body.account) ? req.body.account : '?'} ${req.body.tmux ? 'tmux' : 'no-tmux'}`);
  res.status(201).json({ ok: true, pairingId: 'id', pollSecret: 'secret', code: 'K7QM-4RXD', interval: 2, link: `${ORIGIN}/login?returnTo=%2Frechner-verbinden` });
});
app.post('/api/v1/client/linux-pair/poll', (req, res) => {
  if (!pair || ++pair.asked < 3 || pair.order.name === 'wartet') return res.json({ ok: true, status: 'pending', interval: 2 });
  return res.json({ ok: true, status: 'approved', code: '2222-2222-2222-2222', order: pair.order, open: true });
});

const P = '/api/v1/client/plugins/gatecontrol-remote/api/host';
const dev = (req, res, next) => { req.dev = tokens.get(req.headers['x-api-token']); return req.dev ? next() : res.status(401).json({ ok: false, error: 'invalid_token' }); };
const sshOf = (d) => ({ offered: !!d.ssh, user: d.ssh, publicKey: SSH_KEY, from: '10.8.0.1', keys: [SSH_KEY], keyMode: 'core', wanted: null });
app.post(P + '/register', dev, (req, res) => {
  const b = req.body;
  if (b.shareMode && !req.dev.shareFails) req.dev.shareMode = b.shareMode === 'open' ? 'open' : 'code';
  req.dev.ssh = ['gcwartung', 'kim'].find((u) => b.ssh && b.ssh.offered && b.ssh.user === u) || null;
  res.json({ ok: true, host: { deviceId: req.dev.id, platform: 'linux', shareMode: req.dev.shareMode, allowOpen: true, state: 'ready', ssh: sshOf(req.dev) }, codeRequired: req.dev.shareMode !== 'open' });
});
app.post(P + '/state', dev, (req, res) => res.json({ ok: true, shareMode: req.dev.shareMode, allowOpen: true, pending: [], ssh: sshOf(req.dev) }));
app.put(P + '/share', dev, (req, res) => {
  if (req.dev.shareFails > 0) { req.dev.shareFails--; return res.status(503).json({ ok: false, error: 'not_running' }); }
  req.dev.shareMode = req.body.shareMode === 'open' ? 'open' : 'code';
  return res.json({ ok: true, shareMode: req.dev.shareMode });
});
app.post(P + '/code', dev, (req, res) => res.json({ ok: true, code: '123456789', expiresAt: new Date(Date.now() + 600000).toISOString() }));
app.get('/api/v1/client/config/check', dev, (req, res) => res.json({ ok: true, updated: false }));
app.use((req, res) => res.status(404).json({ ok: false, error: 'not_found' }));

https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, app).listen(Number(new URL(ORIGIN).port), '0.0.0.0', () => console.log('mock ready'));
