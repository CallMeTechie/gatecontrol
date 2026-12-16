'use strict';

// „Einmalig mit Passwort einrichten …“ for a gateway on Docker or a Synology (docs/feature-gateway-ssh.md): the
// container must not change the computer's SSH, so GateControl's line goes into authorized_keys of the account the
// administrator names — once, with that account's password, through the tunnel — the same way as the plugin's
// „Schlüssel automatisch einrichten“ (services/remote/keySetup.js: its script, its rate limit):
//
//   1. the host key first: pinned (heartbeat or an earlier confirmation) or confirmed now (scanHostKey → the person
//      compares the fingerprint) — no password is sent to an unknown host;
//   2. log in with the password (only in memory for this call — never stored, logged or answered);
//   3. the line (same options as on the Pi: from="<hub>", no forwarding, no user rc, comment gatecontrol:server)
//      replaces an older GateControl line of this server, other lines stay;
//   4. a login with GateControl's key only — failed: the line goes again;
//   5. the line is registered (core_key_lines, kind manual_gw): a renewal rewrites it by a login with the key, no
//      password again (rotation.js).
//
// During a renewal both lines go in (and the test takes the new key).

const keys = require('./keys');
const gw = require('./gateway');
const logger = require('../../utils/logger');

const USER_RE = /^[a-z_][a-z0-9_.-]{0,31}\$?$/i;
const STEP_MS = 15000;

class ManualError extends Error {
  constructor(code, message, extra = {}) { super(message || code); this.code = code; Object.assign(this, extra); }
}

function activity(type, message, details, ip) {
  try { require('../activity').log(type, message, { source: 'admin', severity: 'info', ipAddress: ip || null, details }); } catch (e) { logger.debug({ err: e.message }, 'gateway ssh activity not written'); }
}

function needManual(peerId) {
  const row = gw.gatewayRow(peerId);
  if (!row) throw new ManualError('not_found', 'gateway not found');
  if (!keys.enabled()) throw new ManualError('not_allowed', 'the SSH remote maintenance is switched off in the settings');
  const s = keys.state();
  if (!s.current || !keys.readable(s.current)) throw new ManualError('no_key', 'there is no usable GateControl SSH key');
  if (gw.modeOf(row, gw.telemetryOf(row)) !== 'manual') throw new ManualError('not_manual', 'this gateway applies the key itself');
  const host = gw.vpnIp(row);
  if (!host) throw new ManualError('no_address', 'the gateway has no VPN address');
  return { row, host };
}

/** The host key of the computer behind the gateway's VPN address (no login) → { alg, sha256, pinned, matches? } */
async function scan(peerId) {
  const { row, host } = needManual(peerId);
  const ks = require('../remote/keySetup');
  let fp;
  try { fp = await ks.scanHostKey(host, require('./access').sshPort()); } catch (e) { throw new ManualError((e && e.code) || 'unreachable', 'the computer could not be reached'); }
  const pin = gw.pinOf(row.id);
  const out = { alg: fp.alg, fingerprint: 'SHA256:' + fp.sha256, pinned: !!pin };
  if (pin) out.matches = pin.alg === fp.alg && pin.sha256 === fp.sha256;
  return out;
}

/**
 * → { ok: true, user } | ManualError (auth_failed, password_auth_off, host_key_*, unreachable, timeout, write_failed,
 * key_test_failed, rate_limited, invalid). `confirm`: the SHA-256 fingerprint the person compared (when none is pinned).
 */
async function install(session, peerId, body, { ip = null } = {}) {
  const { row, host } = needManual(peerId);
  const b = body && typeof body === 'object' ? body : {};
  const username = typeof b.username === 'string' ? b.username.trim() : '';
  const password = typeof b.password === 'string' ? b.password : '';
  if (!USER_RE.test(username)) throw new ManualError('invalid', 'username: an account name');
  if (!password || password.length > 1024 || /[\r\n\0]/.test(password)) throw new ManualError('invalid', 'password required');
  const confirm = typeof b.confirm === 'string' ? b.confirm.replace(/^SHA256:/, '') : null;
  const ks = require('../remote/keySetup');
  const { connectSsh, execOnce } = require('../remote/term');
  const tid = gw.targetId(row.id);
  const rate = ks.rateTake(keys.OWNER, tid);
  if (!rate.ok) throw new ManualError('rate_limited', 'too many attempts', { retryAfter: rate.retryAfter });

  const pinned = gw.pinOf(row.id);
  let confirmedFp = null;
  const verify = (fp) => {
    const p = gw.pinOf(row.id);
    if (p) {
      if (p.alg === fp.alg && p.sha256 === fp.sha256) return true;
      throw new ManualError('host_key_mismatch', 'the host key changed');
    }
    if (!confirm) throw new ManualError('host_key_unpinned', 'confirm the host key first', { hostKey: { alg: fp.alg, fingerprint: 'SHA256:' + fp.sha256 } });
    if (confirm !== fp.sha256) throw new ManualError('host_key_rejected', 'not the confirmed host key');
    confirmedFp = fp;
    return true;
  };
  const lineList = gw.manualLines();
  const fps = keys.fingerprints();
  const k = fps.length ? keys.privateKeyOf(fps[fps.length - 1]) : null;
  if (!lineList.length || !k) throw new ManualError('no_key', 'there is no usable GateControl SSH key');

  // 1 + 2: host key, then the password (or keyboard-interactive) — only when the computer offers one
  let method = null;
  let passwordOff = false;
  let c;
  try {
    c = await connectSsh({
      host, port: require('./access').sshPort(), secret: { username }, readyTimeout: STEP_MS, verify,
      authHandler: (methods) => {
        if (method === null) { method = 'none'; return { type: 'none', username }; }
        if (method === 'none') {
          const offered = Array.isArray(methods) ? methods : [];
          if (offered.includes('password')) { method = 'password'; return { type: 'password', username, password }; }
          if (offered.includes('keyboard-interactive')) {
            method = 'keyboard-interactive';
            return { type: 'keyboard-interactive', username, prompt: (n, i, l, prompts, finish) => finish((prompts || []).map(() => password)) };
          }
          passwordOff = true;
        }
        return false;
      },
    });
  } catch (e) {
    if (e instanceof ManualError) throw e;
    const code = (e && e.code) || 'unreachable';
    if (code === 'auth_failed' && passwordOff) throw new ManualError('password_auth_off', 'the computer offers no password login — copy the line instead');
    throw new ManualError(['auth_failed', 'timeout'].includes(code) ? code : 'unreachable', 'login failed');
  }
  // the host key the person confirmed is pinned now (the password was sent to exactly this host)
  if (!pinned && confirmedFp) gw.writePin(row.id, confirmedFp, { source: 'trust', userId: session && session.userId });
  try {
    const w = await execOnce(c, 'sh -s', { timeoutMs: STEP_MS, maxBytes: 64 * 1024, stdin: ks.keyScript(keys.COMMENT, lineList) });
    if (w.code !== 0 || !/^gcok \d+ /m.test(w.out || '')) throw new ManualError('write_failed', 'the line could not be written');
  } catch (e) {
    if (e instanceof ManualError) throw e;
    throw new ManualError(e && e.code === 'timeout' ? 'timeout' : 'write_failed', 'the line could not be written');
  } finally { try { c.end(); } catch { /* closed */ } }

  // 4: the key alone
  let tc = null;
  try {
    tc = await connectSsh({ host, port: require('./access').sshPort(), secret: { username, privateKey: k.privateKey }, readyTimeout: STEP_MS, verify: (fp) => verify(fp) });
  } catch {
    // take the line out again (with the password session gone: a new one)
    try {
      const c2 = await connectSsh({ host, port: require('./access').sshPort(), secret: { username, password }, readyTimeout: STEP_MS, verify: (fp) => verify(fp) });
      try { await execOnce(c2, 'sh -s', { timeoutMs: STEP_MS, maxBytes: 4096, stdin: ks.keyScript(keys.COMMENT, null) }); } finally { try { c2.end(); } catch { /* closed */ } }
    } catch { /* stays — the person sees the error */ }
    throw new ManualError('key_test_failed', 'the key was not accepted');
  } finally { if (tc) { try { tc.end(); } catch { /* closed */ } } }

  gw.set(row.id, { user: username, ...(gw.settingsOf(row.id).enabled ? {} : { enabled: true }) }, { user: session && session.username, ip });
  const lines = require('./lines');
  lines.upsert(lines.OWNER, tid, { name: row.name, kind: 'manual_gw', account: username, comment: keys.COMMENT, target: null, from: [require('../remote/targets').hubIp()],
    applied: fps, offered: fps, helper: false, state: 'ok', error: null, ok: true });
  require('./hooks').gateway(row.id, 'line_changed');
  activity('gateway_ssh_key_installed', `GateControl SSH key put in for account "${username}" on the computer of gateway "${row.name}" (once, with a password)`,
    { peer_id: row.id, peer_name: row.name, account: username }, ip);
  return { ok: true, user: username };
}

module.exports = { scan, install, ManualError };
