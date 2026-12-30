'use strict';

// GateControl's SSH key onto a device, from outside (gc.remote version 9, docs/plugins.md "Remote access"):
//
//   hostKeys.scan(target)            the host key of the target, without logging in
//   installKey(target, { … })        log in once with a password (only in memory), put GateControl's key line into
//                                    authorized_keys (an own account, or root through sudo), test it, store the key
//   testKey(target, { credential })  log in with the key of the vault only (after copying the line by hand)
//   removeKey(target, { credential }) log in with the key and take GateControl's line out again
//
// The line, valid only from where GateControl's connections come from (`from=`, the address of $SSH_CLIENT; for a
// listener of a gateway pool also the home network addresses of every gateway of the pool, so a switch-over does not
// lock out), no forwarding and no ~/.ssh/rc (version 11 — like the gateways' line):
//
//   from="192.168.2.10",no-agent-forwarding,no-X11-forwarding,no-port-forwarding,no-user-rc ssh-ed25519 AAAA… gatecontrol:dev-12
//
// The comment `gatecontrol:<target id>` marks GateControl's own line: an old one is replaced, other lines stay.
//
// Version 11 — the GateControl SSH key of the core („GateControl-Schlüssel“, services/gatewaySsh/coreKey.js) instead of
// a key of its own per device: installKey(target, { coreKey: true, actorId, … }) writes the line(s) of the core's key
// (during a renewal both), testKey / removeKey take `credential: 'gc:server'`, lineFor(target, { account }) gives the
// line(s) to copy, adoptKey(target, { credential }) moves a device (or an older Linux agent: comment
// `gatecontrol-agent:<id>`) from its own key to the core's — logged in with the old key, no password — and
// updateLine(row) is the renewal's step (services/gatewaySsh/rotation.js): logged in with the key the line holds,
// the lines in force written, the newest tested, else the old ones put back. The private key never leaves the core;
// every such line is registered in core_key_lines (services/gatewaySsh/lines.js).
//
// Rules: the host key is checked (or confirmed) before any password is sent; the password and the password of sudo
// live in memory for this call only — never in the vault, a log, an error, a command line or an answer; the script
// and the key line go to the device over stdin (`sh -s`), sudo reads its password with `-S` from stdin. At most
// RATE_MAX attempts per target in RATE_WINDOW_MS (a fail2ban on the device would lock GateControl out).

const net = require('node:net');
const { TermError, connectSsh, execOnce, secretOf } = require('./term');

const RATE_MAX = 5;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const TOTAL_MS = 40000;
const LOGIN_MS = 15000;
const STEP_MS = 10000;
const MARKER = 'GC-KEY-SCRIPT';
// the reference of the core's key (services/gatewaySsh/coreKey.js) — never a vault handle (handles have no ":")
const CORE_REF = 'gc:server';
const SHA256_RE = /^[A-Za-z0-9+/]{43}$/;
const USER_RE = /^[A-Za-z0-9._][A-Za-z0-9._@-]{0,63}\$?$/;
const CTRL_RE = /[\u0000-\u001f\u007f-\u009f]/g;
const HAS_CTRL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const CODES = Object.freeze(['auth_failed', 'password_auth_off', 'unreachable', 'timeout', 'host_key_mismatch', 'host_key_rejected', 'host_key_unpinned',
  'sudo_password', 'sudo_denied', 'not_posix', 'write_failed', 'key_test_failed', 'rate_limited', 'own_key']);

// the POSIX check and the address the device sees GateControl's connection come from — the first word of $SSH_CLIENT
const PROBE = 'sh -c \'printf "gcposix %s\\n" "${SSH_CLIENT%% *}"\'';
// Whether sudo lets the account in is asked first (sudoReady). Then sudo reads its password from stdin (when it needs one); what follows the marker is the script. A password line that
// sudo did not read (a ticket of the -v before) is read and dropped here — never run by a shell.
const SUDO_RUN = `env LC_ALL=C sudo -H -S -p '' sh -c 'while IFS= read -r l; do [ "$l" = ${MARKER} ] && exec sh -s; done; exit 90'`;

// why sudo does not let the account in (files/open.js — both sudo, measured) → the code of the answer and what the step says
const SUDO_SAYS = Object.freeze({
  password_wrong: ['sudo_password', 'sudo did not take the password'],
  no_sudo: ['sudo_denied', 'the account may not use sudo'],
  sudo_limited: ['sudo_denied', 'the account may run other commands only through sudo'],
  sudo_missing: ['sudo_denied', 'sudo is not installed'],
  sudo_tty: ['sudo_denied', 'sudo works in a terminal only (requiretty)'],
  second_factor: ['sudo_denied', 'sudo asks for more than the password (a code)'],
  account_locked: ['rate_limited', 'the device has locked the account for sudo'],
  timeout: ['timeout', 'sudo did not answer'],
  closed: ['unreachable', 'the connection was lost'],
});

/**
 * May the account run anything as root, with this password? Asked with a mark of our own as its prompt, so a password is only
 * sent to a question of sudo. Tries are counted together with „Als Administrator“ of the file area (files/tries.js): a
 * wrong one counts on the device as well, for the same account.
 * → { ok: true, asked } | { ok: false, code, detail, retryAfter?, left? }
 */
async function sudoReady(c, { password, who, target, login, timeoutMs }) {
  const { checkRoot } = require('./files/open');
  const tries = require('./files/tries');
  const no = (e) => { const [code, detail] = SUDO_SAYS[e && e.code] || ['write_failed', 'sudo ended without starting anything']; return { ok: false, code, detail }; };
  try { await checkRoot(c, { timeoutMs }); return { ok: true, asked: false }; } catch (e) { if (!e || e.code !== 'password_needed') return no(e); }
  const t = tries.take(who, target, login);
  if (!t.ok) return { ok: false, code: 'rate_limited', detail: 'too many wrong sudo passwords for this account', retryAfter: Math.max(1, Math.ceil(t.waitMs / 1000)), left: 0 };
  try {
    const { asked } = await checkRoot(c, { password, timeoutMs });
    tries.right(who, target, login);
    return { ok: true, asked };
  } catch (e) {
    if (!e || !e.sent) tries.giveBack(who, target, login);
    const r = no(e);
    if (r.code === 'sudo_password') r.left = t.left;
    if (r.code === 'rate_limited') Object.assign(r, { left: 0, retryAfter: tries.PAUSE_MS / 1000 });
    return r;
  }
}

function db() { return require('../../db/connection').getDb(); }

// ─── rate limit (installKey, testKey) ───

const attempts = new Map(); // plugin \0 target → [ms]

function rateTake(pluginId, targetId, now = Date.now()) {
  const k = pluginId + '\0' + targetId;
  const list = (attempts.get(k) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (list.length >= RATE_MAX) {
    attempts.set(k, list);
    return { ok: false, retryAfter: Math.max(1, Math.ceil((list[0] + RATE_WINDOW_MS - now) / 1000)) };
  }
  list.push(now);
  attempts.set(k, list);
  if (attempts.size > 5000) for (const [key, l] of attempts) if (!l.some((t) => now - t < RATE_WINDOW_MS)) attempts.delete(key);
  return { ok: true, left: RATE_MAX - list.length };
}

// ─── helpers ───

/** Text of the device for an answer: no control characters, no secret, short. */
function scrub(text, secrets) {
  const s = String(text || '').replace(CTRL_RE, ' ').replace(/\s+/g, ' ').trim();
  // a message that echoes a secret is dropped as a whole — nothing of the answer is ever made from a password
  if (secrets.some((x) => typeof x === 'string' && x.length && (s.includes(x) || String(text || '').includes(x)))) return 'the message of the device was withheld';
  return s.slice(0, 200) || null;
}

function cleanIp(v) {
  const s = String(v || '').trim();
  if (!/^[0-9A-Fa-f:.]{2,45}$/.test(s) || !net.isIP(s)) return null;
  return s;
}

function sha256Of(v) {
  const s = String(v || '').replace(/^SHA256:/, '').replace(/=+$/, '');
  return SHA256_RE.test(s) ? s : null;
}

function noNewline(v, what) {
  if (typeof v !== 'string' || !v.length || v.length > 1024 || /[\r\n\0]/.test(v)) throw new TermError('invalid', `${what}: 1…1024 characters, no line break`);
  return v;
}

/** The comment of GateControl's line for a target. */
function commentOf(t) { return 'gatecontrol:' + t.id; }

// GateControl's comments: a line of the core or the plugin (gatecontrol:…) or one a Linux agent wrote (gatecontrol-agent:<id>)
const COMMENT_RE = /^gatecontrol(?:-agent)?:[A-Za-z0-9._:-]{1,64}$/;

/** The key line. `from`: [] = no restriction. */
function keyLine(publicKey, from, comment) {
  const f = String(publicKey || '').trim().split(/\s+/);
  if (f.length < 2 || f[0] !== 'ssh-ed25519' || !/^[A-Za-z0-9+/=]{20,200}$/.test(f[1])) throw new TermError('invalid', 'not an ed25519 key');
  // version 11: no-user-rc like the gateways' line (no ~/.ssh/rc of the account runs on a login of GateControl)
  const opts = ['no-agent-forwarding', 'no-X11-forwarding', 'no-port-forwarding', 'no-user-rc'];
  if (from.length) opts.unshift(`from="${from.join(',')}"`);
  return `${opts.join(',')} ${f[0]} ${f[1]} ${comment}`;
}

/** The fingerprint of an authorized_keys line → { alg, sha256 } */
function fingerprintOfPublic(publicKey) {
  const f = String(publicKey || '').trim().split(/\s+/);
  return require('./sshkeys').fingerprint(Buffer.from(f[1] || '', 'base64'));
}

/**
 * The POSIX script: GateControl's old line(s) out (by the comment, the last word of a line), the new ones in, rights and
 * SELinux label. $HOME is the account's (for root: sudo -H). Prints the old lines (`gcold <line>`, public keys — to put
 * them back when the test fails) and `gcok <number of old lines> <file>`.
 */
function keyScript(comment, lines) {
  if (!COMMENT_RE.test(comment)) throw new TermError('invalid', 'comment');
  const add = lines == null ? [] : (Array.isArray(lines) ? lines : [lines]);
  // each line ends with the comment (so none is the end mark of the here-document) and has no line break
  if (add.some((l) => typeof l !== 'string' || /[\r\n]/.test(l) || l.trim().split(/\s+/).pop() !== comment)) throw new TermError('invalid', 'line');
  return [
    'umask 077',
    'H="$HOME"',
    'if [ -z "$H" ] || [ ! -d "$H" ]; then echo "no home directory" >&2; exit 3; fi',
    'D="$H/.ssh"; F="$D/authorized_keys"; T="$D/.gc_authorized_keys.$$"',
    'if [ -L "$D" ] || [ -L "$F" ]; then echo "symbolic link in .ssh refused" >&2; exit 4; fi',
    'mkdir -p "$D" || exit 4',
    'chmod 700 "$D" || exit 4',
    'if [ ! -f "$F" ]; then : > "$F" || exit 4; fi',
    `C='${comment}'`,
    'awk -v c="$C" \'$NF == c { print "gcold " $0 }\' "$F"',
    'N=$(awk -v c="$C" \'$NF == c\' "$F" | wc -l | tr -d " ")',
    'awk -v c="$C" \'$NF != c\' "$F" > "$T" || { rm -f "$T"; exit 4; }',
    ...(add.length ? ["cat >> \"$T\" <<'GC_KEY_LINE'", ...add, 'GC_KEY_LINE'] : []),
    'cat "$T" > "$F" || { rm -f "$T"; exit 4; }',
    'rm -f "$T"',
    'chmod 600 "$F" || exit 4',
    'if command -v restorecon >/dev/null 2>&1; then restorecon -R "$D" >/dev/null 2>&1; fi',
    'printf "gcok %s %s\\n" "$N" "$F"',
    '',
  ].join('\n');
}

/** `gcok …` of the script → { removed, path, old: [lines it took out] } | null */
function parseOk(out, comment) {
  const text = String(out || '');
  const m = /^gcok (\d+) (.+)$/m.exec(text);
  if (!m) return null;
  const old = [];
  for (const l of text.split('\n')) {
    if (!l.startsWith('gcold ')) continue;
    const line = l.slice(6);
    if (old.length < 10 && line.length <= 8192 && !HAS_CTRL_RE.test(line) && line.trim().split(/\s+/).pop() === comment) old.push(line);
  }
  return { removed: Number(m[1]), path: m[2].replace(CTRL_RE, '').slice(0, 256), old };
}

/** The home network addresses of every gateway of a pool (gateway_meta.lan_ip, reported with the heartbeat). */
function poolAddresses(poolId) {
  if (!poolId) return [];
  try {
    return db().prepare(`SELECT gm.lan_ip FROM gateway_pool_members m JOIN gateway_meta gm ON gm.peer_id = m.peer_id
      WHERE m.pool_id = ? ORDER BY m.priority, m.peer_id`).all(poolId).map((r) => cleanIp(r.lan_ip)).filter(Boolean);
  } catch { return []; }
}

function gatewayAddress(peerId) {
  if (!peerId) return null;
  try { const r = db().prepare('SELECT lan_ip FROM gateway_meta WHERE peer_id = ?').get(peerId); return r ? cleanIp(r.lan_ip) : null; } catch { return null; }
}

/**
 * The addresses for `from=`: what the device saw ($SSH_CLIENT) and, for a listener of a pool, every gateway of the pool.
 * Without a login (`seen` null) the best guess: the gateway(s) of a listener, else the hub address.
 */
function fromAddresses(ep, seen) {
  const out = [];
  const add = (a) => { const ip = cleanIp(a); if (ip && !out.includes(ip)) out.push(ip); };
  add(seen);
  if (ep && ep.poolId) poolAddresses(ep.poolId).forEach(add);
  if (!out.length && ep) {
    if (ep.listener) add(gatewayAddress(ep.gatewayPeerId));
    else add(require('./targets').hubIp());
  }
  return out;
}

function step(id) { return { id, state: 'skip', ms: 0, detail: null }; }

function stepsOf() { return { connect: step('connect'), hostkey: step('hostkey'), install: step('install'), test: step('test') }; }

function hostVerifier(pluginId, t, confirm, state) {
  const hostKeys = require('./hostKeys');
  return (fp) => {
    const t0 = Date.now();
    state.hostKey = { alg: fp.alg, sha256: fp.sha256 };
    try {
      const r = hostKeys.check(pluginId, t.id, fp, { targetName: t.name });
      if (r === 'ok') { state.host = 'pinned'; return true; }
      if (r === 'mismatch') { state.host = 'mismatch'; throw new TermError('host_key_mismatch', 'the host key changed'); }
      if (confirm === undefined) { state.host = 'unpinned'; throw new TermError('host_key_unpinned', 'no host key pinned'); }
      if (confirm !== fp.sha256) { state.host = 'rejected'; throw new TermError('host_key_rejected', 'not the confirmed host key'); }
      hostKeys.pin(pluginId, { targetId: t.id, alg: fp.alg, sha256: fp.sha256 }, { source: 'trust' });
      state.host = 'confirmed';
      return true;
    } finally { state.hostMs = Date.now() - t0; }
  };
}

/** A login with the key of the vault only (no password) — for the test and for removeKey. */
function keyLogin(ep, t, pluginId, username, privateKey, passphrase, state, readyTimeout) {
  return connectSsh({
    host: ep.host, port: ep.port, secret: { username, privateKey, passphrase },
    readyTimeout,
    verify: hostVerifier(pluginId, t, undefined, state),
    authHandler: () => {
      if (state.keyTried) return false;
      state.keyTried = true;
      return { type: 'publickey', username, key: privateKey, ...(passphrase ? { passphrase } : {}) };
    },
  });
}

// ─── gc.remote.hostKeys.scan ───

/** The host key of host:port → { alg, sha256 } — the handshake is broken off at the host key, no login. */
function scanHostKey(host, port, timeoutMs = STEP_MS) {
  return new Promise((resolve, reject) => {
    const { Client } = require('ssh2');
    const { fingerprint } = require('./sshkeys');
    const c = new Client();
    let fp = null;
    let done = false;
    const finish = (err, v) => {
      if (done) return;
      done = true;
      try { c.end(); } catch { /* closed */ }
      if (err) reject(err); else resolve(v);
    };
    c.on('error', (e) => {
      if (fp) return finish(null, fp);
      return finish(new TermError(e && e.level === 'client-timeout' ? 'timeout' : 'unreachable', e && e.level === 'client-timeout' ? 'the target did not answer' : 'the target could not be reached'));
    });
    c.on('close', () => (fp ? finish(null, fp) : finish(new TermError('unreachable', 'the target could not be reached'))));
    c.on('ready', () => finish(null, fp));
    try {
      c.connect({
        host, port: Number(port) || 22, username: 'gatecontrol', readyTimeout: timeoutMs,
        hostVerifier: (key) => { fp = fingerprint(key); setImmediate(() => finish(null, fp)); return false; },
      });
    } catch { finish(new TermError('unreachable', 'connect failed')); }
  });
}

async function endpointOf(plugin, target) {
  const targets = require('./targets');
  const t = targets.normalise(target);
  const ep = await targets.endpoint(plugin, t);
  if (!ep.host) throw new TermError('listener_required', 'a LAN target of a gateway needs a listener (gc.remote.listener)');
  return { t, ep };
}

/** gc.remote.hostKeys.scan(target) → { alg, sha256, pinned, matches? } (version 9) */
async function scan(plugin, target) {
  const { t, ep } = await endpointOf(plugin, target);
  const fp = await scanHostKey(ep.host, ep.port);
  const pin = require('./hostKeys').get(plugin.id, t.id);
  const out = { alg: fp.alg, sha256: fp.sha256, pinned: !!pin };
  if (pin) out.matches = pin.alg === fp.alg && pin.sha256 === fp.sha256;
  return out;
}

// ─── gc.remote.installKey ───

function cleanInstall(a) {
  const o = a && typeof a === 'object' ? a : {};
  const login = o.login && typeof o.login === 'object' ? o.login : {};
  const account = o.account == null ? 'self' : o.account;
  if (account !== 'self' && account !== 'root') throw new TermError('invalid', "account: 'self' | 'root'");
  if (login.username != null && (typeof login.username !== 'string' || !USER_RE.test(login.username))) throw new TermError('invalid', 'login.username: an account name');
  const password = login.password == null ? null : noNewline(login.password, 'login.password');
  const sudoPassword = o.sudoPassword == null || o.sudoPassword === '' ? null : noNewline(o.sudoPassword, 'sudoPassword');
  if (sudoPassword && account !== 'root') throw new TermError('invalid', "sudoPassword: only with account 'root'");
  let confirm;
  if (o.hostKey != null) {
    const c = o.hostKey && typeof o.hostKey === 'object' ? o.hostKey.confirm : o.hostKey;
    confirm = sha256Of(c);
    if (!confirm) throw new TermError('invalid', 'hostKey.confirm: the SHA-256 fingerprint (43 base64 characters)');
  }
  for (const k of ['restrictFrom', 'replaceOwnKey', 'keepPassword', 'coreKey']) {
    if (o[k] != null && typeof o[k] !== 'boolean') throw new TermError('invalid', `${k}: true | false`);
  }
  const credential = o.credential == null ? null : String(o.credential);
  // version 11: the core's key — coreKey: true, or the reference gc:server as the credential
  const coreKey = o.coreKey === true || credential === CORE_REF;
  return {
    credential: credential === CORE_REF ? null : credential, username: login.username || null, password, account, sudoPassword, confirm,
    restrictFrom: o.restrictFrom !== false, replaceOwnKey: o.replaceOwnKey === true, keepPassword: o.keepPassword === true, coreKey, actorId: o.actorId,
  };
}

/**
 * gc.remote.installKey(target, { credential?, login: { username?, password? }, account?: 'self' | 'root', sudoPassword?,
 *   hostKey?: { confirm: sha256 }, restrictFrom?: true, replaceOwnKey?: false, keepPassword?: false,
 *   coreKey?: false, actorId? }) (version 9; coreKey version 11)
 * → { ok, steps: [{ id: connect | hostkey | install | test, state: done | fail | skip, ms, detail }], account, user, path,
 *     from, fingerprint, hostKey, publicKey, line, lines, credential, attemptsLeft, error?: { code, step }, retryAfter?, rolledBack? }
 * Codes in `error` (not thrown): see CODES. Thrown: ERR_INVALID, ERR_REMOTE_CREDENTIAL_*, ERR_REMOTE_LISTENER_REQUIRED, target errors;
 * with coreKey also ERR_REMOTE_CORE_KEY_OFF / _FORBIDDEN (not an administrator in a request) / _GATEWAY.
 * coreKey: the line(s) of the core's key (both during a renewal), registered in core_key_lines; `credential` of the
 * answer is the reference 'gc:server' (a vault handle in `credential` is only where the login comes from).
 */
async function installKey(plugin, target, args) {
  const o = cleanInstall(args);
  const core = o.coreKey;
  if (core) {
    coreKey().needAllowed();
    coreKey().needAdmin(plugin, o.actorId);
  }
  const { t, ep } = await endpointOf(plugin, target);
  if (core) coreKey().guardEndpoint(ep);
  const vault = require('./vault');
  const sshkeys = require('./sshkeys');
  // the entry of the device: its username / password stand in for missing login fields; a key of GateControl is reused
  let secret = null;
  if (o.credential != null) {
    if (!vault.isHandle(o.credential) || !vault.info(plugin.id, o.credential)) throw new TermError('credential_not_found', 'no such vault entry of this plugin');
    secret = vault.resolve(plugin.id, o.credential);
    if (!secret) throw new TermError('credential_unreadable', 'the vault entry cannot be used');
  }
  const username = o.username || (secret && secret.username) || null;
  if (!username || !USER_RE.test(username)) throw new TermError('invalid', 'login.username required');
  const password = o.password || (secret && typeof secret.password === 'string' && !/[\r\n\0]/.test(secret.password) ? secret.password : null);
  if (!password) throw new TermError('invalid', 'login.password required');
  const sudoPassword = o.account === 'root' ? (o.sudoPassword || password) : null;
  const secrets = [password, sudoPassword];
  const accountUser = o.account === 'root' ? 'root' : username;
  const comment = commentOf(t);

  const steps = stepsOf();
  const res = {
    ok: false, steps: null, account: o.account, user: accountUser, path: null, from: [], fingerprint: null, hostKey: null, publicKey: null, line: null, lines: [],
    credential: core ? CORE_REF : o.credential, attemptsLeft: null,
  };
  // codes and texts go in one object, not as arguments of their own (a code like 'sudo_password' is no password)
  const answer = ({ code = null, at = null, extra = {} } = {}) => {
    res.steps = [steps.connect, steps.hostkey, steps.install, steps.test];
    if (code) res.error = { code, step: at };
    else res.ok = true;
    return Object.assign(res, extra);
  };

  // the key: the core's (version 11) — or GateControl's of this device (with its public half) reused, an own key only
  // replaced when asked; else a new one
  let pair = null;
  let central = null;
  if (core) {
    central = coreKeyLines();
    pair = { privateKey: null, passphrase: null, publicKey: central.newest.publicKey };
  } else if (secret && secret.privateKey && secret.publicKey) {
    pair = { privateKey: secret.privateKey, passphrase: secret.passphrase || null, publicKey: secret.publicKey };
  } else if (secret && secret.privateKey && !o.replaceOwnKey) {
    return answer({ code: 'own_key' });
  } else {
    const g = sshkeys.generateEd25519(comment);
    pair = { privateKey: g.privateKey, passphrase: null, publicKey: g.publicKey };
  }
  res.publicKey = pair.publicKey.trim().split(/\s+/).slice(0, 2).concat(comment).join(' ');
  res.fingerprint = fingerprintOfPublic(pair.publicKey);
  const linesFor = (from) => (core ? central.publicKeys.map((p) => keyLine(p, from, comment)) : [keyLine(pair.publicKey, from, comment)]);
  const setLines = (from) => { res.lines = linesFor(from); res.line = res.lines.join('\n'); };
  // where the key goes: the vault entry of the device — or, for the core's key, the list of the core (state pending
  // until a login with it worked: copied by hand, testKey confirms it)
  const store = (extra, coreState) => {
    if (core) {
      gwLines().upsert(plugin.id, t.id, {
        name: t.name, kind: 'target', account: accountUser, comment, target: t, from: res.from, offered: central.fingerprints,
        applied: coreState === 'ok' ? central.fingerprints : [], helper: false, state: coreState, error: null, ok: coreState === 'ok', tried: true,
      });
      res.credential = CORE_REF;
      return;
    }
    const meta = vault.storeKeyPair(plugin.id, {
      handle: o.credential || undefined, label: o.credential ? undefined : (t.name || t.id).slice(0, 120), username: accountUser,
      privateKey: pair.privateKey, passphrase: pair.passphrase, publicKey: res.publicKey, fingerprint: res.fingerprint, ...extra,
    });
    res.credential = meta.handle;
  };

  const rate = rateTake(plugin.id, t.id);
  if (!rate.ok) return answer({ code: 'rate_limited', extra: { attemptsLeft: 0, retryAfter: rate.retryAfter } });
  res.attemptsLeft = rate.left;
  const deadline = Date.now() + TOTAL_MS;
  const left = () => Math.max(1000, Math.min(STEP_MS, deadline - Date.now()));

  // 1 + 2: connect, the host key first, then the password (or keyboard-interactive) — only if the target offers one
  const state = { host: null, hostKey: null, hostMs: 0 };
  let method = null;
  let passwordOff = false;
  let c = null;
  const t0 = Date.now();
  try {
    c = await connectSsh({
      host: ep.host, port: ep.port, secret: { username }, readyTimeout: LOGIN_MS,
      verify: hostVerifier(plugin.id, t, o.confirm, state),
      authHandler: (methods) => {
        if (method === null) { method = 'none'; return { type: 'none', username }; }
        if (method === 'none') {
          const offered = Array.isArray(methods) ? methods : [];
          if (offered.includes('password')) { method = 'password'; return { type: 'password', username, password }; }
          if (offered.includes('keyboard-interactive')) {
            method = 'keyboard-interactive';
            return { type: 'keyboard-interactive', username, prompt: (name, instr, lang, prompts, finish) => finish((prompts || []).map(() => password)) };
          }
          passwordOff = true;
        }
        return false;
      },
    });
  } catch (e) {
    const code = (e && e.code) || 'unreachable';
    res.hostKey = state.hostKey;
    steps.connect.ms = Date.now() - t0;
    if (code.startsWith('host_key_')) {
      steps.connect.detail = 'not logged in, no password sent';
      Object.assign(steps.hostkey, { state: 'fail', ms: state.hostMs, detail: state.host });
      return answer({ code, at: 'hostkey' });
    }
    if (state.host) Object.assign(steps.hostkey, { state: 'done', ms: state.hostMs, detail: state.host });
    steps.connect.state = 'fail';
    if (code === 'auth_failed' && passwordOff) {
      // the device takes keys only: the line to put in by hand (and the key in the vault for testKey)
      steps.connect.detail = 'the target offers no password login';
      res.from = o.restrictFrom ? fromAddresses(ep, null) : [];
      setLines(res.from);
      store({}, 'pending');
      return answer({ code: 'password_auth_off', at: 'connect', extra: { fromGuessed: o.restrictFrom } });
    }
    steps.connect.detail = code === 'auth_failed' ? `login as ${username} refused` : null;
    return answer({ code: ['auth_failed', 'timeout'].includes(code) ? code : 'unreachable', at: 'connect' });
  }
  steps.connect.state = 'done';
  steps.connect.ms = Date.now() - t0;
  steps.connect.detail = method;
  Object.assign(steps.hostkey, { state: 'done', ms: state.hostMs, detail: state.host });
  res.hostKey = state.hostKey;

  // 3: put the line in
  const t1 = Date.now();
  const fail = ({ code, detail = null, at = 'install', since = t1 }) => {
    Object.assign(steps[at], { state: 'fail', ms: Date.now() - since, detail: detail == null ? null : scrub(detail, secrets) });
    return answer({ code, at });
  };
  const run = (script, maxBytes = 4096) => (o.account === 'root'
    ? execOnce(c, SUDO_RUN, { timeoutMs: left(), stderr: true, maxBytes, stdin: (state.sudoNeedsPw ? sudoPassword + '\n' : '') + MARKER + '\n' + script })
    : execOnce(c, 'sh -s', { timeoutMs: left(), stderr: true, maxBytes, stdin: script }));
  try {
    let probe;
    try { probe = await execOnce(c, PROBE, { timeoutMs: left(), maxBytes: 4096 }); } catch (e) { return fail({ code: e && e.code === 'timeout' ? 'timeout' : 'not_posix' }); }
    const m = /^gcposix ?(\S*)\s*$/m.exec(probe.out || '');
    if (!m || probe.code !== 0) {
      res.from = o.restrictFrom ? fromAddresses(ep, null) : [];
      setLines(res.from);
      store({}, 'pending');
      Object.assign(res, { fromGuessed: o.restrictFrom });
      return fail({ code: 'not_posix', detail: 'no POSIX shell (sh) on the target' });
    }
    res.from = o.restrictFrom ? fromAddresses(ep, m[1]) : [];
    if (o.restrictFrom && !cleanIp(m[1]) && !res.from.length) return fail({ code: 'write_failed', detail: 'the source address is unknown ($SSH_CLIENT empty)' });
    setLines(res.from);
    if (o.account === 'root') {
      // checked on its own first, so a wrong password never meets the script
      const s = await sudoReady(c, {
        password: sudoPassword, who: o.actorId == null ? 0 : Number(o.actorId), target: `${plugin.id}\n${t.id}`,
        login: state.hostKey ? `${state.hostKey.sha256}\n${username}` : null, timeoutMs: left(),
      });
      if (!s.ok) {
        if (s.left != null) res.attemptsLeft = Math.min(res.attemptsLeft, s.left);
        if (s.retryAfter) res.retryAfter = s.retryAfter;
        return fail({ code: s.code, detail: s.detail });
      }
      state.sudoNeedsPw = s.asked;
    }
    const w = await run(keyScript(comment, res.lines), 64 * 1024);
    const ok = w.code === 0 ? parseOk(w.out, comment) : null;
    if (!ok) {
      if (o.account === 'root' && w.code === 1 && /sudo|password/i.test(w.err || '') && !/gcok/.test(w.out || '')) return fail({ code: 'sudo_password', detail: 'sudo did not take the password' });
      return fail({ code: 'write_failed', detail: w.err || (w.code === 90 ? 'the script did not reach the shell' : `exit ${w.code}`) });
    }
    res.path = ok.path;
    Object.assign(steps.install, { state: 'done', ms: Date.now() - t1, detail: ok.removed ? 'replaced the old line' : 'added' });

    // 4: log in with the key — on failure take the line out again and put back what was there (same password session)
    const t2 = Date.now();
    let tc = null;
    try {
      const k = core ? require('../gatewaySsh/keys').privateKeyOf(central.newestFp) : pair;
      if (!k) throw new TermError('key_unreadable', 'the key cannot be read');
      tc = await keyLogin(ep, t, plugin.id, accountUser, k.privateKey, k.passphrase || null, { host: null }, left());
    } catch (e) {
      let rolledBack = false;
      try {
        const r = await run(keyScript(comment, ok.old));
        rolledBack = r.code === 0 && !!parseOk(r.out, comment);
      } catch { rolledBack = false; }
      const why = e && e.code === 'auth_failed' ? 'the key was not accepted' : ((e && e.code) || 'failed');
      res.rolledBack = rolledBack;
      return fail({ code: 'key_test_failed', detail: `${why}; ${rolledBack ? 'line removed again' : 'the line could not be removed'}`, at: 'test', since: t2 });
    } finally { if (tc) { try { tc.end(); } catch { /* closed */ } } }
    Object.assign(steps.test, { state: 'done', ms: Date.now() - t2, detail: `logged in as ${accountUser} with the key` });
  } catch (e) {
    return fail({ code: e && e.code === 'timeout' ? 'timeout' : 'write_failed' });
  } finally { try { c.end(); } catch { /* closed */ } }

  // 5: the vault: the key (and the account) of the device, the password gone unless kept — or the core's list
  store(o.keepPassword ? {} : { password: null }, 'ok');
  if (core) logCore(plugin, 'remote_core_key_installed', `GateControl SSH key put in for account "${accountUser}" on "${t.name || t.id}" via plugin "${plugin.id}"`, { targetId: t.id, account: accountUser, actorId: Number(o.actorId) });
  return answer();
}

// ─── gc.remote.testKey / removeKey ───

function keyOf(pluginId, credential) {
  if (credential === CORE_REF) throw new TermError('invalid', 'credential: a vault entry of this plugin');
  const s = secretOf(pluginId, credential);
  if (!s.privateKey) throw new TermError('credential_required', 'the vault entry has no key');
  return s;
}

/**
 * gc.remote.testKey(target, { credential }) → { ok, steps: [connect, hostkey], error?: { code, step }, attemptsLeft, retryAfter? }
 * (version 9) — a login with the key of the entry only (after the line was put in by hand). Codes: key_test_failed,
 * host_key_unpinned, host_key_mismatch, unreachable, timeout, rate_limited. Counts towards the limit of installKey.
 * Version 11: credential 'gc:server' (and `account?`) — the line(s) of lineFor copied by hand: each key in force is
 * tried, those that log in are registered (state ok) and the answer carries `credential: 'gc:server'` and `keys`.
 */
async function testKey(plugin, target, a) {
  const o = a && typeof a === 'object' ? a : {};
  if (o.credential === CORE_REF) return testCore(plugin, target, o);
  const { t, ep } = await endpointOf(plugin, target);
  const s = keyOf(plugin.id, o.credential);
  const steps = stepsOf();
  const out = (code, at, extra = {}) => ({ ok: !code, steps: [steps.connect, steps.hostkey], ...(code ? { error: { code, step: at } } : {}), ...extra });
  const rate = rateTake(plugin.id, t.id);
  if (!rate.ok) return out('rate_limited', null, { attemptsLeft: 0, retryAfter: rate.retryAfter });
  const state = { host: null, hostMs: 0 };
  const t0 = Date.now();
  let c = null;
  try {
    c = await keyLogin(ep, t, plugin.id, s.username, s.privateKey, s.passphrase || null, state, LOGIN_MS);
  } catch (e) {
    const code = (e && e.code) || 'unreachable';
    steps.connect.ms = Date.now() - t0;
    if (code.startsWith('host_key_')) {
      Object.assign(steps.hostkey, { state: 'fail', ms: state.hostMs, detail: state.host });
      return out(code, 'hostkey', { attemptsLeft: rate.left });
    }
    if (state.host) Object.assign(steps.hostkey, { state: 'done', ms: state.hostMs, detail: state.host });
    steps.connect.state = 'fail';
    return out(code === 'auth_failed' ? 'key_test_failed' : (code === 'timeout' ? 'timeout' : 'unreachable'), 'connect', { attemptsLeft: rate.left });
  } finally { if (c) { try { c.end(); } catch { /* closed */ } } }
  Object.assign(steps.connect, { state: 'done', ms: Date.now() - t0, detail: 'publickey' });
  Object.assign(steps.hostkey, { state: 'done', ms: state.hostMs, detail: state.host });
  return out(null, null, { attemptsLeft: rate.left });
}

/**
 * gc.remote.removeKey(target, { credential }) → { removedRemote: true, found, path } | { removedRemote: false, reason }
 * (version 9) — logs in with the key of the entry and takes GateControl's line (`gatecontrol:<target id>`) out of that
 * account's authorized_keys. Offline, a changed host key, a key no longer accepted: { removedRemote: false, reason }
 * with reason unreachable | timeout | auth_failed | host_key_unpinned | host_key_mismatch | not_posix | write_failed.
 * The vault entry stays — the plugin clears the key itself (vault.put({ handle, privateKey: null })).
 * Version 11: credential 'gc:server' — logged in with the core's key as the registered account; done: the entry of the
 * list goes; not done: it stays as „Zeile noch vorhanden“ (reason also not_installed: the core knows no such line).
 */
async function removeKey(plugin, target, a) {
  const o = a && typeof a === 'object' ? a : {};
  if (o.credential === CORE_REF) return removeCore(plugin, target);
  const { t, ep } = await endpointOf(plugin, target);
  const s = keyOf(plugin.id, o.credential);
  let c = null;
  try {
    c = await keyLogin(ep, t, plugin.id, s.username, s.privateKey, s.passphrase || null, { host: null }, LOGIN_MS);
  } catch (e) {
    const code = (e && e.code) || 'unreachable';
    return { removedRemote: false, reason: ['auth_failed', 'timeout', 'host_key_unpinned', 'host_key_mismatch'].includes(code) ? code : 'unreachable' };
  }
  try {
    const r = await execOnce(c, 'sh -s', { timeoutMs: STEP_MS, stderr: true, maxBytes: 64 * 1024, stdin: keyScript(commentOf(t), null) });
    const ok = r.code === 0 ? parseOk(r.out, commentOf(t)) : null;
    if (!ok) return { removedRemote: false, reason: r.code === 127 || /not recognized|not found/i.test(r.err || '') ? 'not_posix' : 'write_failed' };
    return { removedRemote: true, found: ok.removed > 0, path: ok.path };
  } catch (e) {
    return { removedRemote: false, reason: e && e.code === 'timeout' ? 'timeout' : 'write_failed' };
  } finally { try { c.end(); } catch { /* closed */ } }
}

// ─── Version 11: the core's key (services/gatewaySsh) ───

function coreKey() { return require('../gatewaySsh/coreKey'); }
function gwLines() { return require('../gatewaySsh/lines'); }
function gwKeys() { return require('../gatewaySsh/keys'); }

/** The keys in force → { publicKeys, fingerprints, newest, newestFp } (newest: the renewal's key while one runs). */
function coreKeyLines() {
  const s = gwKeys().state();
  const entries = [s.current, s.next].filter(Boolean);
  if (!entries.length) throw new TermError('core_key_off', 'there is no GateControl SSH key');
  const newest = entries[entries.length - 1];
  return { publicKeys: entries.map((e) => e.publicKey), fingerprints: entries.map((e) => 'SHA256:' + e.fingerprint), newest, newestFp: 'SHA256:' + newest.fingerprint };
}

function logCore(plugin, type, message, details) {
  try { require('../activity').log(type, message, { source: 'plugin', severity: 'info', details: { plugin: plugin.id, ...details } }); } catch { /* best-effort */ }
}

function cleanAccount(v, { root = true } = {}) {
  if (typeof v !== 'string' || !USER_RE.test(v) || (!root && v === 'root')) throw new TermError('invalid', root ? 'account: an account name' : 'account: an account name, never root');
  return v;
}

/**
 * gc.remote.coreKey.lineFor(target, { account, actorId, restrictFrom? }) (version 11) → { lines, line, from, comment,
 * fingerprints, account, credential: 'gc:server' } — the line(s) of the core's key to put in by hand (both during a
 * renewal); the target is registered as pending until testKey(target, { credential: 'gc:server' }) logged in with it.
 */
async function lineFor(plugin, target, a) {
  const o = a && typeof a === 'object' ? a : {};
  coreKey().needAllowed();
  coreKey().needAdmin(plugin, o.actorId);
  const { t, ep } = await endpointOf(plugin, target);
  coreKey().guardEndpoint(ep);
  const account = cleanAccount(o.account);
  if (o.restrictFrom != null && typeof o.restrictFrom !== 'boolean') throw new TermError('invalid', 'restrictFrom: true | false');
  const central = coreKeyLines();
  const comment = commentOf(t);
  const from = o.restrictFrom === false ? [] : fromAddresses(ep, null);
  const list = central.publicKeys.map((p) => keyLine(p, from, comment));
  const cur = gwLines().get(plugin.id, t.id);
  // a working line stays usable while the person copies it again
  const keep = cur && cur.state === 'ok' && cur.kind === 'target' && coreKey().sameTarget(cur.target, t) && cur.account === account;
  gwLines().upsert(plugin.id, t.id, {
    name: t.name, kind: 'target', account, comment, target: t, from, offered: central.fingerprints, applied: keep ? cur.applied : [], helper: false, state: keep ? 'ok' : 'pending',
  });
  return { lines: list, line: list.join('\n'), from, comment, fingerprints: central.fingerprints, account, credential: CORE_REF };
}

/** testKey with 'gc:server': each key in force, the newest first; those that log in are registered. */
async function testCore(plugin, target, o) {
  coreKey().needAllowed();
  const { t, ep } = await endpointOf(plugin, target);
  coreKey().guardEndpoint(ep);
  const row = gwLines().get(plugin.id, t.id);
  if (!row || row.kind !== 'target' || !coreKey().sameTarget(row.target, t)) throw new TermError('core_key_not_installed', 'no line of the GateControl SSH key for this target (lineFor or installKey first)');
  const account = o.account != null ? cleanAccount(o.account) : row.account;
  if (!account) throw new TermError('invalid', 'account required');
  const steps = stepsOf();
  const out = (code, at, extra = {}) => ({ ok: !code, steps: [steps.connect, steps.hostkey], credential: CORE_REF, ...(code ? { error: { code, step: at } } : {}), ...extra });
  const rate = rateTake(plugin.id, t.id);
  if (!rate.ok) return out('rate_limited', null, { attemptsLeft: 0, retryAfter: rate.retryAfter });
  const central = coreKeyLines();
  const order = central.fingerprints.slice().reverse();
  const worked = [];
  let firstErr = null;
  const state = { host: null, hostMs: 0 };
  const t0 = Date.now();
  for (const fp of order) {
    const k = gwKeys().privateKeyOf(fp);
    if (!k) continue;
    let c = null;
    try {
      state.keyTried = false;
      c = await keyLogin(ep, t, plugin.id, account, k.privateKey, null, state, LOGIN_MS);
      worked.push(fp);
    } catch (e) {
      const code = (e && e.code) || 'unreachable';
      if (!firstErr) firstErr = code;
      // a host key problem or an unreachable target: no second try
      if (code !== 'auth_failed') break;
    } finally { if (c) { try { c.end(); } catch { /* closed */ } } }
  }
  steps.connect.ms = Date.now() - t0;
  if (!worked.length) {
    const code = firstErr || 'unreachable';
    if (code.startsWith('host_key_')) {
      Object.assign(steps.hostkey, { state: 'fail', ms: state.hostMs, detail: state.host });
      return out(code, 'hostkey', { attemptsLeft: rate.left });
    }
    if (state.host) Object.assign(steps.hostkey, { state: 'done', ms: state.hostMs, detail: state.host });
    steps.connect.state = 'fail';
    if (row.state === 'ok' && code === 'auth_failed') gwLines().setState(row.id, 'missing', { error: 'auth_failed' });
    return out(code === 'auth_failed' ? 'key_test_failed' : (code === 'timeout' ? 'timeout' : 'unreachable'), 'connect', { attemptsLeft: rate.left });
  }
  Object.assign(steps.connect, { state: 'done', ms: Date.now() - t0, detail: 'publickey' });
  Object.assign(steps.hostkey, { state: 'done', ms: state.hostMs, detail: state.host });
  gwLines().upsert(plugin.id, t.id, { account, target: t, applied: worked, state: 'ok', error: null, ok: true });
  logCore(plugin, 'remote_core_key_installed', `GateControl SSH key confirmed for account "${account}" on "${t.name || t.id}" via plugin "${plugin.id}"`, { targetId: t.id, account, by: 'test' });
  return out(null, null, { attemptsLeft: rate.left, keys: worked.length === central.fingerprints.length ? 'all' : 'some' });
}

/** removeKey with 'gc:server'. */
async function removeCore(plugin, target) {
  const { t, ep } = await endpointOf(plugin, target);
  const row = gwLines().get(plugin.id, t.id);
  if (!row || row.kind === 'manual_gw') return { removedRemote: false, reason: 'not_installed' };
  const k = gwKeys().privateKeyStrict(row.applied);
  if (!k || !row.account) {
    gwLines().setState(row.id, 'line_present', { error: 'auth_failed' });
    return { removedRemote: false, reason: row.state === 'pending' ? 'not_installed' : 'auth_failed' };
  }
  let c = null;
  try {
    c = await keyLogin(ep, t, plugin.id, row.account, k.privateKey, null, { host: null }, LOGIN_MS);
  } catch (e) {
    const code = (e && e.code) || 'unreachable';
    const reason = ['auth_failed', 'timeout', 'host_key_unpinned', 'host_key_mismatch'].includes(code) ? code : 'unreachable';
    gwLines().setState(row.id, 'line_present', { error: reason });
    return { removedRemote: false, reason };
  }
  try {
    const r = await execOnce(c, 'sh -s', { timeoutMs: STEP_MS, stderr: true, maxBytes: 64 * 1024, stdin: keyScript(row.comment, null) });
    const ok = r.code === 0 ? parseOk(r.out, row.comment) : null;
    if (!ok) {
      const reason = r.code === 127 || /not recognized|not found/i.test(r.err || '') ? 'not_posix' : 'write_failed';
      gwLines().setState(row.id, 'line_present', { error: reason });
      return { removedRemote: false, reason };
    }
    gwLines().remove(plugin.id, t.id);
    logCore(plugin, 'remote_core_key_removed', `GateControl SSH key line removed from "${t.name || t.id}" via plugin "${plugin.id}"`, { targetId: t.id, account: row.account });
    return { removedRemote: true, found: ok.removed > 0, path: ok.path };
  } catch (e) {
    const reason = e && e.code === 'timeout' ? 'timeout' : 'write_failed';
    gwLines().setState(row.id, 'line_present', { error: reason });
    return { removedRemote: false, reason };
  } finally { try { c.end(); } catch { /* closed */ } }
}

/**
 * Write `lines` (or `lines()` after the login; comment `comment`) with a connection made by `login()` (a key), test the newest key with `test()`, put
 * the old lines back when the test fails. → { ok: true, removed } | { ok: false, code }
 */
async function rewrite({ login, test, comment, lines }) {
  let c = null;
  try { c = await login(); } catch (e) { return { ok: false, code: (e && e.code) || 'unreachable' }; }
  try {
    const list = typeof lines === 'function' ? lines() : lines;
    const w = await execOnce(c, 'sh -s', { timeoutMs: STEP_MS, stderr: true, maxBytes: 64 * 1024, stdin: keyScript(comment, list) });
    const ok = w.code === 0 ? parseOk(w.out, comment) : null;
    if (!ok) return { ok: false, code: w.code === 127 || /not recognized|not found/i.test(w.err || '') ? 'not_posix' : 'write_failed' };
    let tc = null;
    try {
      tc = await test();
    } catch {
      try { await execOnce(c, 'sh -s', { timeoutMs: STEP_MS, stderr: true, maxBytes: 4096, stdin: keyScript(comment, ok.old) }); } catch { /* stays */ }
      return { ok: false, code: 'key_test_failed' };
    } finally { if (tc) { try { tc.end(); } catch { /* closed */ } } }
    return { ok: true, removed: ok.removed, path: ok.path };
  } catch (e) {
    return { ok: false, code: e && e.code === 'timeout' ? 'timeout' : 'write_failed' };
  } finally { try { c.end(); } catch { /* closed */ } }
}

/**
 * gc.remote.coreKey.adopt(target, { credential, actorId, kind?: 'target' | 'agent', deviceId?, account? }) (version 11)
 * „Auf GateControl-Schlüssel umstellen“: logged in with the device's own key of the vault entry `credential` (no
 * password), the line of that key (same comment: gatecontrol:<target id>, or gatecontrol-agent:<deviceId> of an older
 * Linux agent) is replaced by the line(s) of the core's key, tested, registered. The plugin clears its key afterwards.
 * → { ok, credential: 'gc:server', account, from, fingerprints, error?: { code } }
 */
async function adoptKey(plugin, target, a) {
  const o = a && typeof a === 'object' ? a : {};
  coreKey().needAllowed();
  coreKey().needAdmin(plugin, o.actorId);
  const { t, ep } = await endpointOf(plugin, target);
  coreKey().guardEndpoint(ep);
  const kind = o.kind === 'agent' ? 'agent' : 'target';
  const s = keyOf(plugin.id, o.credential);
  let comment = commentOf(t);
  let account = o.account != null ? cleanAccount(o.account, { root: kind !== 'agent' }) : s.username;
  if (kind === 'agent') {
    const deviceId = o.deviceId == null ? '' : String(o.deviceId);
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(deviceId)) throw new TermError('invalid', 'deviceId: 1…64 of A-Z a-z 0-9 . _ -');
    if (t.listener || !coreKey().agentPeerOf(ep.host)) throw new TermError('invalid', 'target: the VPN address of the agent\'s computer');
    comment = 'gatecontrol-agent:' + deviceId;
  }
  account = cleanAccount(account, { root: kind !== 'agent' });
  const rate = rateTake(plugin.id, t.id);
  if (!rate.ok) return { ok: false, credential: null, error: { code: 'rate_limited' }, retryAfter: rate.retryAfter };
  const central = coreKeyLines();
  // where GateControl's connections come from: what the device sees (the agent: the hub)
  let from = kind === 'agent' ? [require('./targets').hubIp()] : null;
  const state = { host: null, hostMs: 0 };
  const login = async () => {
    const c = await keyLogin(ep, t, plugin.id, account, s.privateKey, s.passphrase || null, state, LOGIN_MS);
    if (!from) {
      let seen = null;
      try { const p = await execOnce(c, PROBE, { timeoutMs: STEP_MS, maxBytes: 4096 }); const m = /^gcposix ?(\S*)\s*$/m.exec(p.out || ''); seen = m ? m[1] : null; } catch { seen = null; }
      from = fromAddresses(ep, seen);
    }
    return c;
  };
  let list = null;
  const r = await rewrite({
    comment,
    login: async () => { const c = await login(); list = central.publicKeys.map((p) => keyLine(p, from, comment)); return c; },
    test: () => keyLogin(ep, t, plugin.id, account, gwKeys().privateKeyOf(central.newestFp).privateKey, null, { host: null }, LOGIN_MS),
    lines: () => list,
  });
  if (!r.ok) return { ok: false, credential: null, error: { code: r.code === 'auth_failed' ? 'key_test_failed' : r.code } };
  gwLines().upsert(plugin.id, t.id, {
    name: t.name, kind, account, comment, target: t, from, offered: central.fingerprints, applied: central.fingerprints, helper: false, state: 'ok', error: null, ok: true,
  });
  logCore(plugin, 'remote_core_key_adopted', `"${t.name || t.id}" switched to the GateControl SSH key (account "${account}") via plugin "${plugin.id}"`, { targetId: t.id, account, kind, actorId: Number(o.actorId) });
  return { ok: true, credential: CORE_REF, account, from, fingerprints: central.fingerprints, replaced: r.removed };
}

/**
 * The renewal's step for one registered line (services/gatewaySsh/rotation.js; also gc.remote.coreKey.update and
 * „Erneut versuchen“): logged in with the key the line holds, the lines of every key in force written (after the end of
 * a renewal: only the new one), the newest tested. Never a password, never trust on first use. → the new state
 * (ok | offline | missing | error | line_present) and `code`.
 */
async function updateLine(row) {
  const L = gwLines();
  const K = gwKeys();
  const central = (() => { try { return coreKeyLines(); } catch { return null; } })();
  if (!central) { L.setState(row.id, 'line_present'); return { state: 'line_present', code: 'no_key' }; }
  let host;
  let port;
  let verify;
  let account = row.account;
  let list;
  if (row.kind === 'manual_gw') {
    const gw = require('../gatewaySsh/gateway');
    const peerId = Number(String(row.targetId).replace(/^gw-/, ''));
    const g = gw.gatewayRow(peerId);
    if (!g) { L.setState(row.id, 'line_present', { error: 'gateway_gone' }); return { state: 'line_present', code: 'gateway_gone' }; }
    // switched off: the line is not wanted there any more (removeLine takes it out on request)
    if (!gw.settingsOf(peerId).enabled) { L.setState(row.id, 'line_present', { error: 'switched_off' }); return { state: 'line_present', code: 'switched_off' }; }
    host = gw.vpnIp(g);
    port = require('../gatewaySsh/access').sshPort();
    account = gw.settingsOf(peerId).user || account;
    verify = (fp) => {
      const p = gw.pinOf(peerId);
      if (!p) throw new TermError('host_key_unpinned', 'no host key pinned');
      if (p.alg !== fp.alg || p.sha256 !== fp.sha256) throw new TermError('host_key_mismatch', 'the host key changed');
      return true;
    };
    list = gw.manualLines();
  } else {
    let ep;
    try { ep = await require('./targets').endpoint({ id: row.pluginId }, row.target || {}); } catch { ep = null; }
    if (!ep || !ep.host) { L.setState(row.id, 'offline', { error: 'unreachable' }); return { state: 'offline', code: 'unreachable' }; }
    host = ep.host;
    port = ep.port;
    const t = { id: row.targetId, name: row.name };
    verify = hostVerifier(row.pluginId, t, undefined, { host: null });
    list = central.publicKeys.map((p) => keyLine(p, row.from || [], row.comment));
  }
  if (!host || !account) { L.setState(row.id, 'error', { error: 'no_address' }); return { state: 'error', code: 'no_address' }; }
  // the key the line holds — a Docker/Synology line copied by hand before (never tested): the current one
  const k = K.privateKeyStrict(row.applied.length ? row.applied : (row.kind === 'manual_gw' ? K.fingerprints().slice(0, 1) : []));
  if (!k) { L.setState(row.id, 'missing', { error: 'old_key' }); return { state: 'missing', code: 'old_key' }; }
  const keyConnect = (privateKey) => {
    let tried = false;
    return connectSsh({
      host, port, secret: { username: account, privateKey }, readyTimeout: LOGIN_MS, verify,
      authHandler: () => { if (tried) return false; tried = true; return { type: 'publickey', username: account, key: privateKey }; },
    });
  };
  const newest = K.privateKeyOf(central.newestFp);
  const r = await rewrite({ comment: row.comment, lines: list, login: () => keyConnect(k.privateKey), test: () => keyConnect(newest.privateKey) });
  if (r.ok) {
    L.setState(row.id, 'ok', { applied: central.fingerprints, ok: true });
    return { state: 'ok' };
  }
  const st = r.code === 'auth_failed' ? 'missing' : (['unreachable', 'timeout'].includes(r.code) ? 'offline' : 'error');
  L.setState(row.id, st, { error: r.code });
  return { state: st, code: r.code };
}

/** CORE ONLY — take the line of a registered entry out (before a revocation, „Zeilen überall entfernen“). → { ok, code? } */
async function removeLine(row) {
  const K = gwKeys();
  const k = K.privateKeyStrict(row.applied.length ? row.applied : K.fingerprints().slice(0, 1));
  if (!k) return { ok: false, code: 'old_key' };
  let host; let port; let verify; let account = row.account;
  if (row.kind === 'manual_gw') {
    const gw = require('../gatewaySsh/gateway');
    const peerId = Number(String(row.targetId).replace(/^gw-/, ''));
    const g = gw.gatewayRow(peerId);
    if (!g) return { ok: false, code: 'gateway_gone' };
    host = gw.vpnIp(g); port = require('../gatewaySsh/access').sshPort(); account = gw.settingsOf(peerId).user || account;
    verify = (fp) => { const p = gw.pinOf(peerId); if (!p || p.alg !== fp.alg || p.sha256 !== fp.sha256) throw new TermError('host_key_mismatch', 'host key'); return true; };
  } else {
    let ep;
    try { ep = await require('./targets').endpoint({ id: row.pluginId }, row.target || {}); } catch { ep = null; }
    if (!ep || !ep.host) return { ok: false, code: 'unreachable' };
    host = ep.host; port = ep.port;
    verify = hostVerifier(row.pluginId, { id: row.targetId, name: row.name }, undefined, { host: null });
  }
  let c = null;
  let tried = false;
  try {
    c = await connectSsh({ host, port, secret: { username: account, privateKey: k.privateKey }, readyTimeout: LOGIN_MS, verify,
      authHandler: () => { if (tried) return false; tried = true; return { type: 'publickey', username: account, key: k.privateKey }; } });
    const r = await execOnce(c, 'sh -s', { timeoutMs: STEP_MS, stderr: true, maxBytes: 64 * 1024, stdin: keyScript(row.comment, null) });
    return r.code === 0 && parseOk(r.out, row.comment) ? { ok: true } : { ok: false, code: 'write_failed' };
  } catch (e) {
    return { ok: false, code: (e && e.code) || 'unreachable' };
  } finally { if (c) { try { c.end(); } catch { /* closed */ } } }
}

function _resetForTest() { if (process.env.NODE_ENV === 'test') attempts.clear(); }

module.exports = {
  scan, scanHostKey, installKey, testKey, removeKey, lineFor, adoptKey, updateLine, removeLine, keyScript, keyLine, fromAddresses, poolAddresses, rateTake, scrub,
  CODES, RATE_MAX, RATE_WINDOW_MS, CORE_REF, COMMENT_RE, _resetForTest,
};
