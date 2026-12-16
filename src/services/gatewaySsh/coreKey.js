'use strict';

// „GateControl-Schlüssel im Fernzugriff“ — the core's key as a way to log in for the plugin „Fernzugriff“ (gc.remote
// version 11, docs/plugins.md "Remote access", docs/feature-gateway-ssh.md):
//
//   * the plugin never sees the key: it stores the reserved reference `gc:server` (a vault handle never has a ":")
//     as the credential of a device and passes it to session / tmux.* / testKey / removeKey;
//   * the terminal of the core (term.js → secretFor) puts the private key in when it connects, and only when
//     - „Auch im Fernzugriff verwenden“ is on (and the remote maintenance allowed, a key there),
//     - the core registered a line for exactly this plugin and target (lines.js: installKey / testKey / adopt /
//       report put it there), the target still points where it pointed then,
//     - the host key of the target is pinned (no trust on first use with the core's key);
//   * a gateway is never such a target (its VPN address, the hub): gateways open only through gatewaySsh.open with
//     every rule of the core (forPlugin.js);
//   * the agent side: agentKeys() — the public lines in force for a Linux agent that writes them itself, report() —
//     what it put in.
//
// Errors are TermError codes, so gc.remote answers ERR_REMOTE_CORE_KEY_OFF / _NOT_INSTALLED / _HOST_UNPINNED /
// _GATEWAY / _FORBIDDEN.

const net = require('node:net');
const keys = require('./keys');
const lines = require('./lines');

const REF = 'gc:server';
const USER_RE = /^[A-Za-z0-9._][A-Za-z0-9._@-]{0,63}\$?$/;
const DEVICE_RE = /^[A-Za-z0-9._-]{1,64}$/;
const FP_RE = /^SHA256:[A-Za-z0-9+/]{43}$/;

function termError(code, message) {
  const { TermError } = require('../remote/term');
  return new TermError(code, message);
}

function db() { return require('../../db/connection').getDb(); }

function isRef(c) { return c === REF; }

/** The key may be used in the plugin now — else ERR_REMOTE_CORE_KEY_OFF. */
function needAllowed() {
  if (!keys.remoteAllowed()) throw termError('core_key_off', 'the GateControl SSH key is not released for the plugin „Fernzugriff“ (Einstellungen › Fernwartung)');
  const s = keys.state();
  if (!keys.readable(s.current)) throw termError('core_key_off', 'the GateControl SSH key cannot be read with this server key');
}

/** Only an enabled administrator whose request to this plugin is in flight chooses the key for a device. */
function needAdmin(plugin, actorId) {
  const id = Number(actorId);
  const u = Number.isSafeInteger(id) && id > 0 ? db().prepare('SELECT role, enabled FROM users WHERE id = ?').get(id) : null;
  if (!u || u.enabled !== 1 || u.role !== 'admin' || !require('../plugins/personContext').has(plugin.id, id)) {
    throw termError('core_key_forbidden', 'only an administrator in a request chooses the GateControl SSH key');
  }
}

/** The VPN addresses of the gateways (and the hub): never a target of the key through the plugin. */
function gatewayAddresses() {
  const out = new Set();
  try {
    for (const r of db().prepare("SELECT allowed_ips FROM peers WHERE peer_type = 'gateway'").all()) {
      for (const part of String(r.allowed_ips || '').split(',')) { const ip = part.split('/')[0].trim(); if (net.isIP(ip)) out.add(ip); }
    }
  } catch { /* no peers table */ }
  return out;
}

/** A target the key may go to? (no gateway, not the hub itself; a listener reaches the hub's port of a gateway) */
function guardEndpoint(ep) {
  if (!ep || !ep.host) return;
  if (gatewayAddresses().has(ep.host)) throw termError('core_key_gateway', 'a gateway opens only through gc.remote.gatewaySsh.open');
  if (!ep.listener && ep.host === require('../remote/targets').hubIp()) throw termError('core_key_gateway', 'not the server itself');
}

/** Same place as when the line was registered? (host, port, listener, gateway) */
function sameTarget(a, b) {
  if (!a || !b) return false;
  const k = (t) => [t.listener || null, t.host || null, t.port || null, t.gatewayPeerId || null].join('|');
  return k(a) === k(b);
}

/**
 * The line of this plugin and target if the key may go there now (without resolving it) → the row, or a TermError:
 * core_key_off, core_key_not_installed, core_key_host_unpinned.
 */
function admit(pluginId, t) {
  needAllowed();
  const row = lines.get(pluginId, t.id);
  if (!row || row.kind === 'manual_gw' || row.state === 'pending' || row.state === 'line_present' || !row.account || !sameTarget(row.target, t)) {
    throw termError('core_key_not_installed', 'the GateControl SSH key is not put in on this target (installKey / testKey first)');
  }
  if (row.kind === 'agent' && row.account === 'root') throw termError('core_key_not_installed', 'never root on an agent');
  const want = keys.fingerprints();
  if (!row.applied.some((f) => want.includes(f))) throw termError('core_key_not_installed', 'the line on this target holds no key in force (renew it)');
  if (!require('../remote/hostKeys').get(pluginId, t.id)) throw termError('core_key_host_unpinned', 'the host key of this target is not pinned yet');
  return row;
}

/**
 * CORE ONLY (term.js secretOf, when the connection is made): the account and the private key for `gc:server`.
 * → { username, privateKey } — never into an answer, a log or a ticket.
 */
function secretFor(pluginId, t) {
  const row = admit(pluginId, t);
  const k = keys.privateKeyStrict(row.applied);
  if (!k) throw termError('core_key_not_installed', 'the line on this target holds no key in force');
  return { username: row.account, privateKey: k.privateKey };
}

/** gc.remote.coreKey.info() → { allowed, fingerprint, next, rotating, lines: [{ targetId, kind, state, account, keys }] } */
function info(plugin) {
  const s = keys.state();
  const want = keys.fingerprints();
  return {
    allowed: keys.remoteAllowed(), fingerprint: s.current ? 'SHA256:' + s.current.fingerprint : null, next: s.next ? 'SHA256:' + s.next.fingerprint : null,
    rotating: !!s.next, reference: REF,
    lines: lines.all({ pluginId: plugin.id }).map((r) => {
      const v = lines.view(r, want);
      return { targetId: v.targetId, kind: v.kind, state: v.state, account: v.account, keys: v.keys, error: v.error };
    }),
  };
}

/**
 * gc.remote.coreKey.agentKeys() → { allowed, keys: ['ssh-ed25519 AAAA…'], fingerprints: ['SHA256:…'], from: [hub], rotating }
 * — what a Linux agent writes itself (both keys during a renewal; its comment gatecontrol-agent:<id> it adds). Empty
 * when the key is not released (the agent takes its line out then).
 */
function agentKeys() {
  const s = keys.state();
  const allowed = keys.remoteAllowed();
  const entries = allowed ? [s.current, s.next].filter(Boolean) : [];
  return {
    allowed, keys: entries.map((e) => e.publicKey.split(' ').slice(0, 2).join(' ')), fingerprints: entries.map((e) => 'SHA256:' + e.fingerprint),
    from: allowed ? [require('../remote/targets').hubIp()] : [], rotating: !!s.next,
  };
}

/** The VPN address of an enabled peer that is no gateway (the agent's computer) — or null. */
function agentPeerOf(host) {
  if (!net.isIPv4(String(host || ''))) return null;
  try {
    return db().prepare("SELECT id, name FROM peers WHERE peer_type != 'gateway' AND enabled = 1 AND (allowed_ips = ? OR allowed_ips LIKE ?)").get(`${host}/32`, `${host}/%`) || null;
  } catch { return null; }
}

/**
 * gc.remote.coreKey.report(target, { deviceId, account, applied: ['SHA256:…'], helper, error? }) — a Linux agent reported in its
 * heartbeat what it put in (version 11). applied empty: the line is gone, the row too. → { state, credential | null }
 * Only a target that is the VPN address of an enabled peer (no gateway), port 22 by default; never root.
 */
async function report(plugin, target, a) {
  const o = a && typeof a === 'object' ? a : {};
  const targets = require('../remote/targets');
  const t = targets.normalise(target);
  if (t.listener || t.gatewayPeerId) throw termError('invalid', 'an agent is reached directly at its VPN address');
  const ep = await targets.endpoint(plugin, t);
  guardEndpoint(ep);
  if (!agentPeerOf(ep.host)) throw termError('invalid', 'target: the VPN address of the agent\'s computer');
  const deviceId = o.deviceId == null ? null : String(o.deviceId);
  if (!deviceId || !DEVICE_RE.test(deviceId)) throw termError('invalid', 'deviceId: 1…64 of A-Z a-z 0-9 . _ -');
  const applied = Array.isArray(o.applied) ? o.applied.filter((x) => typeof x === 'string' && FP_RE.test(x)).slice(0, 2) : null;
  if (!applied) throw termError('invalid', 'applied: [SHA256:…]');
  if (!applied.length) {
    lines.remove(plugin.id, t.id);
    return { state: 'removed', credential: null };
  }
  const account = typeof o.account === 'string' ? o.account : '';
  if (!USER_RE.test(account) || account === 'root') throw termError('invalid', 'account: an account name, never root');
  const want = keys.fingerprints();
  const ok = applied.some((f) => want.includes(f));
  // the agent's own error of its last apply (account_not_allowed, key_invalid, from_invalid, authorized_keys_failed …)
  const agentErr = typeof o.error === 'string' && /^[a-z_]{1,40}$/.test(o.error) ? o.error : null;
  const row = lines.upsert(plugin.id, t.id, {
    name: t.name, kind: 'agent', account, comment: 'gatecontrol-agent:' + deviceId, target: t, from: [targets.hubIp()], applied, offered: want,
    helper: o.helper === true, state: ok ? 'ok' : (agentErr ? 'error' : 'missing'), error: agentErr || (ok ? null : 'old_key'), ok,
  });
  return { state: lines.view(row, want).state, credential: ok && keys.remoteAllowed() ? REF : null };
}

/**
 * gc.remote.coreKey.update(target) → { targetId, kind, state, account, keys, error } — the renewal's step for this
 * line now (logged in with the key it holds, the keys in force written, the newest tested; never a password).
 */
async function update(plugin, target) {
  needAllowed();
  const t = require('../remote/targets').normalise(target);
  const row = lines.get(plugin.id, t.id);
  if (!row || row.kind === 'manual_gw' || row.state === 'pending' || !sameTarget(row.target, t)) throw termError('core_key_not_installed', 'no line of the GateControl SSH key for this target');
  await require('../remote/keySetup').updateLine(row);
  const v = lines.view(lines.get(plugin.id, t.id) || row);
  try { require('./rotation').maybeFinish(); } catch { /* the next run checks again */ }
  return { targetId: v.targetId, kind: v.kind, state: v.state, account: v.account, keys: v.keys, error: v.error };
}

/** gc.remote.coreKey.forget(targetId) → { removed } — the plugin drops a line it no longer tracks (the row only). */
function forget(plugin, targetId) {
  const id = typeof targetId === 'string' ? targetId : (targetId && targetId.id);
  if (typeof id !== 'string' || !/^[A-Za-z0-9._:-]{1,64}$/.test(id)) throw termError('invalid', 'targetId');
  return { removed: lines.remove(plugin.id, id) };
}

module.exports = { REF, isRef, needAllowed, needAdmin, guardEndpoint, sameTarget, admit, secretFor, info, agentKeys, report, update, forget, agentPeerOf };
