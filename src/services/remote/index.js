'use strict';

// gc.remote, version 17 — the core part of the plugin "Fernzugriff"
// (gatecontrol-remote; docs/plugins.md "Remote access"). A plugin process has
// no network of its own and its frames have connect-src 'none', so the core
// keeps the transport (guacd, the tunnels, the session page, the key vault,
// the L4 listeners of the gateways, wake-on-LAN) and the plugin names person
// and target — the same pattern as gc.print and gc.cameras.
//
//   sessions.js    gc.remote.session / end / sessions, the session page, the tunnel lifecycle
//   revoke.js      access withdrawn (person, login, token, VPN device) → open sessions end
//   vault.js       gc.remote.vault.* — secrets stay in the core, the plugin holds handles
//   targets.js     gc.remote.probe / wake / listener(s) / gateways / hubAddress / peerAddress
//   recordings.js  gc.remote.recordings.* — asciicast of the terminal, guacd's recordings on the drive (stage 3)
//   term.js        the SSH terminal of the core (ssh2, gc-term.v1), gc.remote.tmux.list (stage 3)
//   files/         the file area of an SSH device: SFTP, sudo, bin, transfers; areas.js puts one behind a ticket
//   hostKeys.js    gc.remote.hostKeys.* — pinned SSH host keys (stage 3)
//   screen.js      the screen relay gc-screen.v1 of phones and PCs (stage 5, control stage 6, desktop stage 7), tickets by gc.remote.screen
//   sshkeys.js     ed25519 pairs for gc.remote.vault.generate, fingerprints
//   facade.js      the old app API /api/v1/client/rdp* answered from the plugin (hook clientFacade)
//   candidates.js  gc.remote.candidates / scan — what „Gerät hinzufügen“ offers (version 7)
//   keySetup.js    gc.remote.hostKeys.scan / installKey / testKey / removeKey — GateControl's key onto a device (version 9)
//   enrollment.js  gc.remote.enrollment.* — device codes of the Linux agent, followed by a ticket (version 9)
//   agentScript/   the set-up script GET /agent.sh and the one line that runs it: gc.remote.enrollment.installer (version 12)

// 2: hubAddress, peerAddress, `from` in the answer of session (stage 2: the Windows switch)
// 3: engine term (SSH terminal of the core), tmux.list, hostKeys.*, vault.generate, recordings for real (stage 3)
// 4: screen (the relay gc-screen.v1: a phone shares its screen, one person watches — stage 5)
// 5: screen with mode control (the viewer operates the phone after its person said so; hook phase mode — stage 6)
// 6: the relay takes a Windows PC as sender: hello input 'desktop', mouse and keyboard input, displays (stage 7)
// 7: candidates (the targets an administrator can pick), scan (several ports at once), listener listenPort 'auto',
//    wake by a device of the network watch (target.watch) — the new „Gerät hinzufügen“ of the plugin
// 8: (with 9, never released alone) hostKeys.scan, installKey, testKey, removeKey — „Schlüssel automatisch einrichten“
// 9: tmux.list with windows, tmux.kill, enrollment.create / status / revoke — „Linux-Gerät mit Agent“ of the plugin
// 10: session options.keyboard_layout (guacd server-layout; else the browser's language), RDP without a password
//     never tries NLA (security tls, Windows shows its sign-in screen)
// 11: the GateControl SSH key of the core as a way to log in („GateControl-Schlüssel“): the reference 'gc:server' for
//     session (engine term) / tmux.* / testKey / removeKey, installKey { coreKey: true, actorId }, coreKey.info / lineFor /
//     adopt / update / agentKeys / report / forget; gateways with „Fernwartung per SSH“: gatewaySsh.list / open (a ticket
//     of the core with its confirmation on the session page); hooks gatewaySshChanged and coreKeyChanged; key lines
//     with no-user-rc (services/gatewaySsh, docs/feature-gateway-ssh.md)
// 12: enrollment.installer — the one line that sets a Linux computer up (agentScript, GET /agent.sh)
// 13: end for a person and / or a target, with a reason; end by sessionId takes the ticket too (no reconnect). The core
//     itself ends the sessions of a person, an app token or a VPN device that lost its access (revoke.js)
// 14: gatewaySsh.end — the plugin ends a gateway terminal it opened; the event of the end of a session names its ticket (ref)
// 15: engine files and `files: { mode, sudo? }` beside a terminal, end with files: true (files/areas.js, docs/feature-ssh-files.md)
// 16: session with `device` — the ticket is one app's from the start; with files, that app opens them at
//     /api/v1/client/remote/files (routes/api/client/remoteFiles.js)
// 17: enrollment.agent — the version /agent.sh installs and the line without a code, which updates a connected computer
const VERSION = 17;

const sessions = require('./sessions');
const vault = require('./vault');
const targets = require('./targets');
const recordings = require('./recordings');
const term = require('./term');
const hostKeys = require('./hostKeys');
const screen = require('./screen');
const candidates = require('./candidates');
const keySetup = require('./keySetup');
const enrollment = require('./enrollment');
const agentScript = require('./agentScript');
require('./revoke'); // its check every 30 s

// error code of a service → host API code (plain codes stay generic)
const GENERIC = { invalid: 'ERR_INVALID', not_found: 'ERR_NOT_FOUND' };
function hostCode(code) {
  return GENERIC[code] || ('ERR_REMOTE_' + String(code || 'failed').toUpperCase());
}

const KNOWN = [sessions.SessionError, vault.VaultError, targets.TargetError, recordings.RecordingError, term.TermError, hostKeys.HostKeyError, screen.ScreenError, enrollment.EnrollmentError, agentScript.InstallerError,
  require('../gatewaySsh/access').AccessError];

/**
 * One gc.remote call (hostApi.js remoteCall — the permission is checked there).
 * Throws service errors; hostApi turns them into HostApiError(hostCode(e.code)).
 */
async function call(plugin, op, args) {
  const a = args && typeof args === 'object' ? args : {};
  switch (op) {
    case 'session': return sessions.create(plugin, a);
    case 'end': return sessions.endFor(plugin, a);
    case 'sessions': return sessions.list(plugin, a);
    case 'vault.put': return vault.put(plugin.id, a.entry);
    case 'vault.remove': return vault.remove(plugin.id, a.handle);
    case 'vault.info': return vault.info(plugin.id, a.handle);
    case 'vault.list': return vault.list(plugin.id);
    case 'vault.generate': return vault.generate(plugin.id, a);
    case 'probe': return targets.probe(plugin, a.target);
    case 'wake': return targets.wake(plugin, a.target, { user: a.user });
    case 'listener': return targets.listener(plugin, a.target);
    case 'listener.remove': return targets.removeListener(plugin, a.key);
    case 'listeners': return targets.listeners(plugin);
    case 'gateways': return targets.gateways();
    case 'hubAddress': return targets.hubAddress();
    case 'peerAddress': return targets.peerAddress(plugin, a);
    case 'recordings.available': return recordings.available();
    case 'recordings.list': return recordings.list(plugin, a);
    case 'recordings.stream': return recordings.stream(plugin, a.id, a);
    case 'tmux.list': return term.tmuxList(plugin, a.target, a);
    case 'hostKeys.pin': return hostKeys.pin(plugin.id, a);
    case 'hostKeys.list': return hostKeys.list(plugin.id);
    case 'hostKeys.remove': return hostKeys.remove(plugin.id, a.targetId);
    case 'recordings.remove': return recordings.remove(plugin, a.id);
    case 'screen': return sessions.createScreen(plugin, a);
    case 'candidates': return candidates.candidates(plugin, a);
    case 'scan': return candidates.scan(plugin, a.target, a.ports);
    // version 9
    case 'hostKeys.scan': return keySetup.scan(plugin, a.target);
    case 'installKey': return keySetup.installKey(plugin, a.target, a);
    case 'testKey': return keySetup.testKey(plugin, a.target, a);
    case 'removeKey': return keySetup.removeKey(plugin, a.target, a);
    case 'tmux.kill': return term.tmuxKill(plugin, a.target, a);
    case 'enrollment.create': return enrollment.create(plugin, a);
    case 'enrollment.status': return enrollment.status(plugin, a.ticket);
    case 'enrollment.revoke': return enrollment.revoke(plugin, a.ticket);
    // version 12
    case 'enrollment.installer': return agentScript.installer(a);
    case 'enrollment.agent': return agentScript.agent();
    // version 11: the GateControl SSH key of the core and the gateways with „Fernwartung per SSH“
    case 'coreKey.info': return coreKey().info(plugin);
    case 'coreKey.lineFor': return keySetup.lineFor(plugin, a.target, a);
    case 'coreKey.adopt': return keySetup.adoptKey(plugin, a.target, a);
    case 'coreKey.update': return coreKey().update(plugin, a.target);
    case 'coreKey.agentKeys': return coreKey().agentKeys();
    case 'coreKey.report': return coreKey().report(plugin, a.target, a);
    case 'coreKey.forget': return coreKey().forget(plugin, a.targetId);
    case 'gatewaySsh.list': return require('../gatewaySsh/forPlugin').list();
    case 'gatewaySsh.open': return require('../gatewaySsh/forPlugin').open(plugin, a);
    case 'gatewaySsh.end': return sessions.endGatewayFor(plugin, a); // version 14
    default: {
      const e = new Error('unknown host API');
      e.code = 'unknown_api';
      throw e;
    }
  }
}

function coreKey() { return require('../gatewaySsh/coreKey'); }

function isServiceError(e) { return KNOWN.some((C) => e instanceof C); }

/** The plugin stopped: its sessions end (no new tokens without a running plugin anyway). */
function pluginStopped(pluginId) {
  try { sessions.endAllFor(pluginId, 'plugin_stopped'); } catch { /* db closed */ }
}

/** The plugin is uninstalled: sessions and its own listeners go; with "Alles löschen" also vault and recordings. */
async function pluginRemoved(pluginId, mode) {
  pluginStopped(pluginId);
  try { await targets.removeAllListeners(pluginId); } catch { /* best-effort */ }
  if (mode === 'wipe') {
    // the lines of the GateControl key on its devices stay there: the list of the core shows them as „Zeile noch vorhanden“
    try { require('../gatewaySsh/lines').orphanPlugin(pluginId); } catch { /* table missing */ }
    vault.forget(pluginId);
    recordings.forget(pluginId);
    hostKeys.forget(pluginId);
  }
}

module.exports = { VERSION, call, hostCode, isServiceError, pluginStopped, pluginRemoved };
