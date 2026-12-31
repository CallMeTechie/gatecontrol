'use strict';

// Gateways with „Fernwartung per SSH“ for the plugin „Fernzugriff“ (gc.remote version 11, docs/plugins.md "Remote
// access", docs/feature-gateway-ssh.md):
//
//   gatewaySsh.list()                        the gateways whose switch is on — name, mode, state, never an address
//   gatewaySsh.open({ peerId, user, record }) a ticket of the CORE (never the plugin's): the session page asks for the
//                                            fresh confirmation first (access.js confirmTicket), then every rule of the
//                                            core holds — pinned host key, one session per gateway and person, the
//                                            recording, the log with the plugin as the way in, administrators only
//                                            unless „Gateways im Fernzugriff freigeben“ is on
//
// The hook gatewaySshChanged (hooks.js) tells the plugin when to reconcile. Browser only (the apps cannot show the
// confirmation): the ticket never goes to an app (sessions.claimApp).

const keys = require('./keys');
const gw = require('./gateway');
const access = require('./access');
const lines = require('./lines');
const logger = require('../../utils/logger');

function db() { return require('../../db/connection').getDb(); }

/** Setup of a gateway for the list: ok | open (Docker/Synology without a confirmed line) | update (needs an update). */
function setupOf(peerId, mode) {
  if (mode === 'update') return 'update';
  if (mode !== 'manual') return 'ok';
  const st = gw.settingsOf(peerId);
  const row = lines.get(lines.OWNER, gw.targetId(peerId));
  return st.user && row && row.state === 'ok' ? 'ok' : 'open';
}

/**
 * gc.remote.gatewaySsh.list() → { allowed, share, gateways: [{ peerId, name, mode, platform, user, online, setup, canOpen,
 * keyState, lastSession: { startedAt, endedAt, active } | null }] } — empty when the remote maintenance is not allowed.
 * Complete or an error: every gateway not in it is switched off, disabled or deleted.
 */
function list() {
  const allowed = keys.enabled() && !!keys.state().current;
  const out = { allowed, share: keys.shareAllowed(), gateways: [] };
  if (!allowed) return out;
  const usage = new Map(gw.usage().map((u) => [u.peerId, u]));
  const ids = db().prepare("SELECT p.id FROM peers p JOIN gateway_meta gm ON gm.peer_id = p.id WHERE p.peer_type = 'gateway' AND p.enabled = 1 ORDER BY p.name COLLATE NOCASE, p.id").all().map((r) => r.id);
  for (const id of ids) {
    if (!gw.settingsOf(id).enabled) continue;
    let v;
    // a gateway missing here is gone for the plugin: it drops the device with its shares and ends its terminals. One that
    // cannot be read right now must not look like that — then the whole list fails, and the plugin changes nothing
    try { v = gw.view(id); } catch (e) {
      if (e && e.code === 'not_found') continue;
      logger.warn({ peerId: id, err: e && e.message }, 'gateway ssh: gateway not readable, no list for the plugin');
      throw new access.AccessError('failed', 'the gateways cannot be listed right now');
    }
    const setup = setupOf(id, v.mode);
    const ls = v.lastSession;
    out.gateways.push({
      peerId: id, name: v.name, mode: v.mode, platform: v.platform, user: v.user || null, online: v.online, setup,
      canOpen: !!(v.canOpen && setup !== 'update'), keyState: usage.has(id) ? usage.get(id).state : null,
      lastSession: ls ? { startedAt: ls.startedAt, endedAt: ls.endedAt, active: ls.active } : null,
    });
  }
  return out;
}

/**
 * gc.remote.gatewaySsh.open({ peerId, user, record?, files? }) → { ref, url, expiresAt, record, recordAvailable, confirm: 'page' }
 * `user`: the person whose request to the plugin is in flight (the plugin checked its rights for the device first).
 * `files` (version 15): { mode: 'view' | 'control', sudo? } — what the plugin allows this person with the files beside the
 * terminal; without it, or while „Dateien auf Gateways erlauben“ is off, there are none (the answer's `files` says).
 * Errors: ERR_REMOTE_FORBIDDEN (no administrator and not shared), ERR_REMOTE_SESSION_OPEN, ERR_REMOTE_NOT_ALLOWED,
 * ERR_REMOTE_SWITCHED_OFF, ERR_REMOTE_NO_KEY, ERR_REMOTE_NOT_CAPABLE, ERR_REMOTE_USER_REQUIRED, ERR_NOT_FOUND.
 */
function open(plugin, a) {
  const o = a && typeof a === 'object' ? a : {};
  const userId = Number(o.user);
  if (!Number.isSafeInteger(userId) || userId <= 0) throw new access.AccessError('invalid', 'user: a user id');
  if (o.record != null && typeof o.record !== 'boolean') throw new access.AccessError('invalid', 'record: true or false');
  let files = null;
  try { files = require('../remote/sessions').cleanFiles(o.files, 'term'); } catch (e) { throw new access.AccessError('invalid', e.message); }
  if (!keys.filesAllowed()) files = null;
  const u = access.userRow(userId);
  if (!u || u.enabled !== 1 || !require('../plugins/personContext').has(plugin.id, userId)) throw new access.AccessError('forbidden', 'only for the person of a request in flight');
  if (!access.mayOpen(u, plugin.id)) throw new access.AccessError('forbidden', 'administrators only (or „Gateways im Fernzugriff freigeben“)');
  const row = access.precheck(o.peerId);
  if (access.activeOf(row.id, u.id) > 0) throw new access.AccessError('session_open', 'this person already has a session on this gateway');
  let recordOk = false;
  try { recordOk = require('../remote/recordings').available().available; } catch { recordOk = false; }
  const tel = gw.telemetryOf(row);
  let t;
  try {
    t = require('../remote/sessions').createCore({
      owner: access.OWNER, user: u.id, target: { id: gw.targetId(row.id), name: row.name }, record: recordOk && o.record !== false, files,
      core: { host: gw.vpnIp(row), port: access.sshPort(), username: gw.usernameOf(row.id, row, tel), peerId: row.id, idleMs: access.IDLE_MS, reauth: 'page', via: plugin.id, recordAvailable: recordOk },
    });
  } catch (e) {
    throw new access.AccessError(e && e.code === 'limit' ? 'limit' : 'failed', 'no session');
  }
  return { ref: t.ref, url: t.url, expiresAt: t.expiresAt, record: t.record, recordAvailable: recordOk, confirm: 'page', files };
}

module.exports = { list, open, setupOf };
