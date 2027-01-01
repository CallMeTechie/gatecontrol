'use strict';

// The file areas of gc.remote tickets (docs/feature-ssh-files.md): a ticket that carries `files` — engine 'files', or a
// terminal with files beside it — gets one area, opened by the first request of its page (routes/remoteFiles.js). An
// area is a session like the others: a row of remote_sessions, registered with sessions.opened({ close }), so whatever
// ends the ticket (signed out, access withdrawn, the plugin) ends its transfers at once and nothing connects again.
//
// Before every request and every connection the ticket is asked again (sessions.admitFiles). What the ticket allows —
// changing, „Als Administrator“ — is fixed when the plugin makes it; the browser cannot ask for more.
//
// Limits of their own, not those of the terminals: areas per person, per device and in all; transfers per person are
// Workspace's. An area nobody uses for idleMinutes closes (the page opens it again); one with a transfer does not.
//
// A gateway (a ticket of the core, services/gatewaySsh/access.js): endpoint, key, pinned host key and who may come from
// there, the idle time of its terminal — and after it the person opens the files again themselves ("idle").

const config = require('../../../../config/default');
const logger = require('../../../utils/logger');
const { SftpError } = require('./sftp');

const CHECK_MS = 60000;
const areas = new Map(); // ref → { w, sid, ticket }

function sessions() { return require('../sessions'); }

/** Is there room for one more → { ok } | { ok: false, reason }. The area a ticket has already does not count. */
function admit({ userId, pluginId, targetId, ref = null }) {
  const c = config.remoteFiles;
  const open = [...areas].filter(([r]) => r !== ref).map(([, a]) => a.ticket);
  if (open.length >= c.max) return { ok: false, reason: 'global_limit' };
  if (open.filter((t) => t.pluginId === pluginId && t.target.id === targetId).length >= c.maxPerTarget) return { ok: false, reason: 'target_limit' };
  if (open.filter((t) => t.userId === userId).length >= c.maxPerUser) return { ok: false, reason: 'user_limit' };
  return { ok: true };
}

const ACTIONS = Object.freeze({
  upload: 'uploaded', download: 'downloaded', mkdir: 'created folder', rename: 'renamed', trash: 'moved to the bin', delete: 'deleted for good',
  restore: 'restored', trash_remove: 'removed from the bin', trash_empty: 'emptied the bin', trash_sweep: 'removed old entries from the bin',
  open: 'opened', chmod: 'changed the rights of', find: 'searched for names in', copy: 'copied', move: 'moved',
  sudo_on: 'became administrator (root)', sudo_off: 'ended administrator (root)', sudo_refused: 'sudo password refused',
  replace_broken: 'did not finish replacing', account_lost: 'lost the channel of an account; nothing more is changed in its folders until administrator ends',
});

/**
 * One entry of the activity log per action: who, on which device, what, the path (control characters shown as „�“),
 * the size, as root. Only in the log (logOnly): no webhook, mail or notification carries a path, and the assistant does not
 * read these entries (assistant/tools/messages.js).
 */
function record(t, action, d) {
  try {
    const u = require('../../../db/connection').getDb().prepare('SELECT username FROM users WHERE id = ?').get(t.userId);
    const what = `${ACTIONS[action] || action}${d.path ? ` "${d.path}"` : ''}${d.to ? ` → "${d.to}"` : ''}${d.mode ? ` from ${d.was} to ${d.mode}` : ''}${d.links ? ` with what links lead to: ${d.links.map((x) => `"${x}"`).join(', ')}${d.more_links ? ` and ${d.more_links} more` : ''}` : ''}${d.as === 'root' ? ' as root' : ''}${d.by ? ` with the rights of "${d.by}", by its own word` : ''}${d.in_bin ? ` — the old file ${d.unclear ? 'may lie' : 'lies'} in the bin: "${d.in_bin}"` : ''}${d.astray ? ' — its folder was exchanged for another one in that moment, look there as well' : ''}${d.put_back ? ' — its folder was exchanged for another one in that moment, what was moved is back where it was' : ''}${d.broken ? ' (broken off)' : ''}${d.unclear ? ` (outcome unknown: ${d.code})` : d.code ? ` (failed: ${d.code})` : ''}`;
    require('../../activity').log('remote_file_' + action, `Files on "${t.target.name || t.target.id}": ${u ? u.username : '#' + t.userId} ${what}`, {
      source: t.core && !t.core.via ? 'admin' : 'plugin', severity: action === 'sudo_refused' || action === 'replace_broken' ? 'warning' : 'info', ipAddress: t.clientIp || null, logOnly: true,
      details: { plugin: t.core ? t.core.via : t.pluginId, ...(t.core ? { peer_id: t.core.peerId } : {}), userId: t.userId, targetId: t.target.id, targetName: t.target.name || null, action, ...(t.device == null ? {} : { via: 'app' }), ...d },
    });
  } catch (e) { logger.warn({ err: e.message, action }, 'file area: action not logged'); }
}

/** Where a gateway is, its key and which host key it must have → like the plugin's way below. */
function gatewayWay(t) {
  let g;
  try { g = require('../../gatewaySsh/access').connect(t); } catch (e) { throw new SftpError(e && e.code === 'credential_unreadable' ? 'key_unreadable' : 'unreachable'); }
  return { host: g.host, port: g.port, secret: g.secret, algorithms: g.algorithms, check: g.check };
}

async function pluginWay(t, plugin) {
  let ep;
  try { ep = await require('../targets').endpoint(plugin, t.target); } catch { ep = null; }
  if (!ep || !ep.host) throw new SftpError('unreachable');
  if (!t.target.listener) t.endpointHost = ep.host; // the VPN device behind a name (sessions.linksOf)
  return { host: ep.host, port: ep.port, secret: require('../term').secretOf(t.pluginId, t.credential, t.target),
    check: (fp) => require('../hostKeys').check(t.pluginId, t.target.id, fp, { userId: t.userId, targetName: t.target.name }) };
}

/** The connection of an area: the ticket still good, the host key pinned, the secret from the vault only now. */
async function connect(t, a) {
  // whatever it waits for just now (an address, the device, a host key): the end of the area does not wait
  const { signal } = a.w;
  let over;
  const ended = new Promise((_, no) => { over = () => no(new SftpError('ended')); signal.addEventListener('abort', over); });
  try {
    if (signal.aborted) throw new SftpError('ended');
    return await Promise.race([reach(t, a), ended]);
  } finally { signal.removeEventListener('abort', over); }
}

async function reach(t, a) {
  const plugin = sessions().admitFiles(t);
  if (!plugin) throw new SftpError('ended');
  const { connectSsh } = require('../term');
  const { host, port, secret, algorithms, check: pinned } = t.core ? gatewayWay(t) : await pluginWay(t, plugin);
  let client = null;
  // destroy: while it connects, end() would wait for the device
  const stop = () => { try { if (client) { client.end(); client.destroy(); } } catch { /* closed */ } };
  a.w.signal.addEventListener('abort', stop);
  try {
    if (a.w.ended) throw new SftpError('ended');
    const c = await connectSsh({
      host, port, secret, algorithms, onClient: (x) => { client = x; },
      verify: (fp) => {
        const r = pinned(fp);
        if (r !== 'ok') throw new SftpError(r === 'mismatch' ? 'host_key_mismatch' : 'host_key_unpinned');
        // whoever comes by whatever entry: the same account on the same device (tries.js)
        a.login = `${fp.sha256}\n${secret.username}`;
        a.w.account = String(secret.username);
        return true;
      },
    });
    // withdrawn while it connected
    if (!sessions().admitFiles(t)) { c.end(); throw new SftpError('ended'); }
    if (!a.started) { a.started = true; sessions().started(a.sid); }
    return c;
  } catch (e) {
    if (a.w.ended) throw new SftpError('ended');
    throw e;
  } finally { a.w.signal.removeEventListener('abort', stop); }
}

const idleOf = (t) => (t.core && t.core.idleMs) || config.remoteFiles.idleMinutes * 60000;
const idle = (a, now) => !a.w.transfers && now - a.w.lastActive >= idleOf(a.ticket);

/**
 * The area of a claimed ticket, made when there is none → Workspace. `begin`: the person opens it („start“). Throws
 * SftpError ended | areas | idle.
 */
function of(t, begin = false, now = Date.now()) {
  if (!t || !t.files || !sessions().admitFiles(t)) throw new SftpError('ended');
  if (t.core && areas.has(t.ref) && idle(areas.get(t.ref), now)) leave(t.ref, 'idle');
  if (t.idled && !begin) throw new SftpError('idle');
  t.idled = false;
  const have = areas.get(t.ref);
  if (have) { have.bye = false; return have.w; }
  if (!admit({ userId: t.userId, pluginId: t.pluginId, targetId: t.target.id }).ok) throw new SftpError('areas');
  const { Workspace } = require('./workspace');
  const a = { ticket: t, sid: null, login: null, started: false, w: null };
  a.w = new Workspace({
    person: t.userId, target: `${t.pluginId}\n${t.target.id}`, login: () => a.login, write: t.files.mode === 'control', sudo: t.files.sudo === true,
    connect: () => connect(t, a),
    ...(t.core ? { gateway: true, ...require('../../gatewaySsh/hostFiles').of(t.core.peerId) } : {}),
    startIn: t.tmux ? (c) => require('./cwd').tmuxCwd(c, t.tmux.attach || t.tmux.create) : null,
    audit: (action, d) => record(t, action, d),
  });
  areas.set(t.ref, a);
  try {
    a.sid = sessions().opened({ remoteRef: t.ref, remotePlugin: t.pluginId, remoteTarget: t.target.id, remoteUser: t.userId, protocol: 'ssh', remoteMode: t.files.mode },
      { clientIp: t.clientIp || null, engine: 'files', via: t.device == null ? 'browser' : 'app', close: (reason) => shut(a, reason) });
  } catch { shut(a, 'ended'); throw new SftpError('ended'); }
  return a.w;
}

/** What a request to the files of a claimed ticket works with (routes/remoteFiles.js workspaceOf); nothing there: null. */
function forRequest(t, req) {
  if (!t || !t.files) return null;
  if (req.ip) t.clientIp = req.ip;
  const op = req.body && req.body.op;
  return op === 'bye' ? { person: t.userId, turn: (fn) => fn(), bye: () => bye(t) } : of(t, op === 'start');
}

function shut(a, reason) {
  if (areas.get(a.ticket.ref) === a) areas.delete(a.ticket.ref);
  a.w.close(reason || 'ended');
}

/** The page was closed: at once, or when a download that is still running is through. */
function bye(t) {
  const a = areas.get(t.ref);
  if (a && a.w.transfers) { a.bye = true; return; }
  leave(t.ref);
  sessions().left(t);
}

/** The page closed, or nobody used it: the area goes, the ticket stays. */
function leave(ref, reason = 'normal') {
  const a = areas.get(ref);
  if (!a) return;
  shut(a, reason);
  if (reason === 'idle') a.ticket.idled = true;
  if (a.sid) { try { sessions().end(a.sid, reason); } catch (e) { logger.warn({ err: e.message }, 'file area: end not recorded'); } }
}

function check(now = Date.now()) {
  for (const [ref, a] of [...areas]) {
    if (now >= a.ticket.expiresAt) leave(ref, 'time_limit');
    else if (a.bye && !a.w.transfers) bye(a.ticket);
    else if (idle(a, now)) leave(ref, a.ticket.core ? 'idle' : 'normal');
    else if (a.sid) sessions().heartbeat(a.sid);
  }
}
const timer = setInterval(() => { try { check(); } catch (e) { logger.warn({ err: e.message }, 'file areas not checked'); } }, CHECK_MS);
if (timer.unref) timer.unref();

module.exports = { of, forRequest, admit, bye, leave, check, _areas: areas };
