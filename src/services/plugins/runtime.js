'use strict';

// Plugin processes (docs/plugins.md "Isolation"): one child process per
// running plugin, started with Node's permission model, restarted with
// backoff after a crash, stopped on disable/uninstall. The host talks to it
// over the IPC channel only (child/bootstrap.js has the other half).

const fs = require('node:fs');
const path = require('node:path');
const { fork } = require('node:child_process');
const EventEmitter = require('node:events');
const registry = require('./registry');
const hostApi = require('./hostApi');
const messages = require('./messages');
const { LIMITS, TIMEOUTS, RESTART_BACKOFF_MS, STABLE_AFTER_MS, codeDir, filesDir } = require('./constants');
const logger = require('../../utils/logger');

function loopStall() { return require('../../utils/loopStall'); }

const BOOTSTRAP = path.join(__dirname, 'child', 'bootstrap.js');

/**
 * A host call as named in a stall (utils/loopStall.js): the API, for gc.db the statement too — without its values,
 * short (sqlGuard.fingerprint) — so the log says which statement of a plugin was under way.
 */
function callLabel(m) {
  const api = String((m && m.api) || '');
  const sql = (api === 'db.query' || api === 'db.exec') && m.args && typeof m.args.sql === 'string' ? m.args.sql : null;
  return sql == null ? api : `${api} ${require('./sqlGuard').fingerprint(sql, 100)}`;
}
const MAX_HOST_CALLS = 32;
const LOG_LINES_PER_MIN = 120;
const PING_EVERY_MS = 30000;
const PING_DEAD_MS = 75000;
// messages of an unexpected form within a minute: the first ones are written down, more than that many end the plugin process
const ODD_LOGGED = 3;
const ODD_MAX = 50;
// the ping timer itself fired this much later than due: the host was blocked
const HOST_LATE_MS = 1000;

let backoff = RESTART_BACKOFF_MS;
const procs = new Map();
const events = new EventEmitter();

function flagIf(flag) {
  return process.allowedNodeEnvironmentFlags.has(flag) ? [flag] : [];
}

/** Node arguments of a plugin process (exported for tests and docs). */
function execArgvFor(plugin) {
  const code = codeDir(plugin.id, plugin.version);
  const files = filesDir(plugin.id);
  const permission = process.allowedNodeEnvironmentFlags.has('--permission') ? '--permission' : '--experimental-permission';
  return [
    permission,
    `--allow-fs-read=${BOOTSTRAP}`,
    `--allow-fs-read=${code}`,
    `--allow-fs-read=${files}`,
    `--allow-fs-write=${files}`,
    `--max-old-space-size=${LIMITS.memoryMb}`,
    ...flagIf('--no-experimental-sqlite'),
    ...flagIf('--disable-sigusr1'),
  ];
}

/** Time for a plugin process to answer "ready" while `peers` other plugin processes are starting too. */
function startTimeout(peers) {
  return Math.min(TIMEOUTS.startMax, TIMEOUTS.start + Math.max(0, peers) * TIMEOUTS.startPerPeer);
}

class PluginProcess {
  constructor(plugin) {
    this.plugin = plugin;
    this.id = plugin.id;
    this.state = 'stopped';     // stopped | starting | running | crashed | stopping
    this.wanted = false;
    this.child = null;
    this.seq = 0;
    this.pending = new Map();
    this.hostCalls = 0;
    this.crashes = 0;
    this.backoffIdx = 0;
    this.restartTimer = null;
    this.restartAt = null;
    this.tickTimer = null;
    this.tickBusy = false;
    this.pingTimer = null;
    this.lastPong = 0;
    this.lastPingTick = 0;
    this.hostLateMs = 0;
    this.startedAt = 0;
    this.lastError = null;
    this.logWindow = { start: 0, n: 0 };
    this.odd = { start: 0, n: 0 };
  }

  log(level, message) {
    const now = Date.now();
    if (now - this.logWindow.start > 60000) this.logWindow = { start: now, n: 0 };
    if (++this.logWindow.n > LOG_LINES_PER_MIN) return false;
    try { registry.addLog(this.id, level, message, this.plugin.version); } catch { /* db closed */ }
    return true;
  }

  /**
   * The host ends this process on purpose (shutdown, update, disable,
   * uninstall, restart by an administrator — stop()): calls cut off by it
   * are no fault of the plugin. A crash keeps `wanted`.
   */
  get stopping() { return !this.wanted; }

  spawn() {
    if (this.child) return;
    const p = this.plugin;
    const code = codeDir(p.id, p.version);
    const files = filesDir(p.id);
    fs.mkdirSync(files, { recursive: true, mode: 0o700 });
    const entry = path.join(code, p.manifest.entry);
    if (!entry.startsWith(code + path.sep)) throw new Error('entry outside the plugin folder');
    this.state = 'starting';
    this.startedAt = Date.now();
    this.lastPong = Date.now();
    let child;
    try {
      child = fork(BOOTSTRAP, [], {
        cwd: code,
        execArgv: execArgvFor(p),
        env: { NODE_ENV: 'production', GC_PLUGIN_ID: p.id, TZ: process.env.TZ || 'UTC' },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        serialization: 'json',
      });
    } catch (e) {
      this.onExit(null, null, e);
      return;
    }
    this.child = child;
    this.odd = { start: 0, n: 0 };
    messages.guardChannel(child, { onBroken: (why) => this.endFor(`its messages are ${why}`, child), onInternal: () => this.oddMessage(child) });
    const lines = (level) => {
      let buf = '';
      return (chunk) => {
        buf += chunk.toString('utf8');
        if (buf.length > 64 * 1024) buf = buf.slice(-64 * 1024);
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (line && !/ExperimentalWarning|--trace-warnings/.test(line)) this.log(level, line);
        }
      };
    };
    child.stdout.on('data', lines('info'));
    child.stderr.on('data', lines('error'));
    // a message of the plugin (a host call, a result) and its synchronous handling: named in a stall (utils/loopStall.js)
    child.on('message', (m) => this.receive(m, child));
    child.on('error', (e) => { this.lastError = e.message; });
    child.on('exit', (code2, sig) => this.onExit(code2, sig, null, child));
    // more time while other plugins start too (host start: all at once, sharing the CPU) — counted when this one
    // starts and again when its time is up; the decision waits for the poll phase, so a "ready" that came while the
    // host's main thread was busy counts
    const starting = () => [...procs.values()].filter((o) => o !== this && o.state === 'starting').length;
    const peersAtSpawn = starting();
    const arm = (ms) => {
      this.readyTimer = setTimeout(() => setImmediate(() => {
        if (this.child !== child || this.state !== 'starting') return;
        const left = this.startedAt + startTimeout(Math.max(peersAtSpawn, starting())) - Date.now();
        if (left > 0) { arm(left); return; }
        this.lastError = 'start timeout';
        this.log('error', 'plugin did not start in time');
        child.kill('SIGKILL');
      }), ms);
      this.readyTimer.unref();
    };
    arm(startTimeout(peersAtSpawn));
    // features: host APIs the plugin process only gets with their permission (gc.mail, gc.http.fetchImage — since 1.216.0;
    // gc.mail.dav — since 1.219.0)
    const perms = p.manifest.permissions || {};
    const edge = p.manifest.edge || null;
    const features = { mail: !!perms.mail, dav: !!(perms.mail && perms.mail.dav), images: !!(perms.network && perms.network.images === true),
      // gc.edge / gc.mqtt.accounts: plugins with an edge part (and MQTT topics) only
      edge: !!edge, mqtt: !!(edge && ((edge.capabilities && edge.capabilities.mqtt) || (edge.optionalCapabilities && edge.optionalCapabilities.mqtt))),
      // gc.homeNetwork: permissions.homePresence (phase 3a), .internet: permissions.homeInternet (phase 3b)
      homePresence: perms.homePresence === true, homeInternet: perms.homeInternet === true,
      // gc.homeCache: permissions.homeCache (phase 3b)
      homeCache: perms.homeCache === true,
      // gc.print: permissions.print (phase 3c)
      print: perms.print === true,
      // gc.radio: permissions.radio (phase 3c, step 2)
      radio: perms.radio === true,
      // gc.cameras: permissions.cameras (phase 3c, step 4)
      cameras: perms.cameras === true,
      // gc.transcode: permissions.transcode („Videos umwandeln“)
      transcode: perms.transcode === true,
      // gc.vpnDns: permissions.vpnDns (DNS protection of the VPN devices)
      vpnDns: perms.vpnDns === true,
      // gc.bridges: permissions.bridges (messenger bridges)
      bridges: perms.bridges === true,
      // gc.remote: permissions.remote (remote access, version 2 — services/remote)
      remote: perms.remote === true,
      // gc.places: permissions.places ("Meine Orte" of the user profile — services/places.js)
      places: perms.places === true,
      // gc.homeAlarm: permissions.homeAlarm (the WLAN-Wächter's alarms — services/homeAlarm.js)
      homeAlarm: perms.homeAlarm === true };
    child.send({ t: 'init', plugin: { id: p.id, version: p.version, entry, filesDir: files, features } });
  }

  /** A message as it came: nothing in it reaches the host unchecked (messages.js), and nothing that goes wrong with it leaves here. */
  receive(raw, child = this.child) {
    try {
      const m = messages.read(raw);
      if (!m) { this.oddMessage(child); return; }
      // the last words of a process that has ended are written down; everything else of it is over
      if (child !== this.child && m.t !== 'log' && m.t !== 'fatal') return;
      loopStall().measure(() => `plugin ${this.id} ${m.t === 'host' ? callLabel(m) : m.t}`, () => this.onMessage(m, child));
    } catch (e) {
      try { logger.error({ plugin: this.id, err: e && e.message }, 'plugin message not handled'); } catch { /* nothing more to do */ }
      this.oddMessage(child);
    }
  }

  /** Dropped. Once in a while that is harmless; again and again something is wrong with the plugin. */
  oddMessage(child = this.child) {
    const now = Date.now();
    if (now - this.odd.start > 60000) this.odd = { start: now, n: 0 };
    const n = ++this.odd.n;
    if (n <= ODD_LOGGED) this.log('warn', 'a message of the plugin process had an unexpected form and was dropped');
    if (n === 1) logger.warn({ plugin: this.id }, 'plugin message of an unexpected form dropped');
    if (n === ODD_MAX + 1) this.endFor('too many messages of an unexpected form', child);
  }

  /** End this plugin's process; the usual restart with its growing pause follows (onExit). */
  endFor(why, child = this.child) {
    if (!child || child !== this.child) return;
    this.lastError = why;
    this.log('error', `${why} — plugin process ended`);
    try { child.kill('SIGKILL'); } catch { /* gone */ }
  }

  /** m: as messages.read gives it */
  onMessage(m, child = this.child) {
    switch (m.t) {
      case 'ready':
        if (this.state !== 'starting') return; // once per start
        clearTimeout(this.readyTimer);
        this.state = 'running';
        this.lastError = null;
        this.startTimers();
        this.log('info', `started (v${this.plugin.version})`);
        events.emit('state', this.id, 'running');
        break;
      case 'fatal':
        this.lastError = (m.error || 'start failed').split('\n')[0].slice(0, 300);
        this.log('error', 'start failed: ' + m.error.slice(0, 900));
        break;
      case 'log':
        this.log(m.level, m.message);
        break;
      // a connection failed and nobody in the plugin listens for 'error' (child/bootstrap.js connectionError): no address, no text
      case 'unheard': {
        const { kind, code } = m;
        const n = (this.plugin.manifest || {}).name;
        const name = String((n && (n.en || n.de)) || (typeof n === 'string' && n) || this.id).slice(0, 80);
        if (this.log('warn', `${name} (${this.id}): ${kind} failed (${code}) and was closed; the plugin does not listen for its 'error' event`)) logger.warn({ plugin: this.id, name, kind, code }, 'plugin connection failed, nobody listens for it');
        break;
      }
      case 'pong':
        this.lastPong = Date.now();
        this.hostLateMs = 0;
        break;
      case 'result': {
        const p = this.pending.get(m.id);
        if (!p) return;
        this.pending.delete(m.id);
        clearTimeout(p.timer);
        if (m.ok) p.resolve(m.value); else p.reject(Object.assign(new Error(m.error), { code: 'ERR_PLUGIN' }));
        break;
      }
      case 'host':
        this.onHostCall(m, child);
        break;
      default:
    }
  }

  onHostCall(m, child = this.child) {
    // child.send serialises the answer on this thread (a big list of a host call): measured
    // … and only to the process that asked: a new one counts its calls from the start again
    const send = (msg) => { if (child && this.child === child && child.connected) { try { child.send(msg); } catch { /* gone */ } } };
    const label = `plugin ${this.id} ${callLabel(m)}`;
    const reply = (msg) => loopStall().measure(() => `${label} (answer)`, () => send(msg));
    if (this.hostCalls >= MAX_HOST_CALLS) {
      reply({ t: 'hostResult', id: m.id, ok: false, error: 'too many concurrent host calls', code: 'ERR_BUSY' });
      return;
    }
    // longer for the calls moving big files (target.upload, media.handOver — hostApi.callTimeout)
    let limit;
    try { limit = hostApi.callTimeout(m.api, m.args) || TIMEOUTS.hostCall; } catch {
      reply({ t: 'hostResult', id: m.id, ok: false, error: 'invalid arguments', code: 'ERR_INVALID' });
      return;
    }
    const reqId = loopStall().beginRequest(label);
    this.hostCalls++;
    const timeout = new Promise((_r, rej) => { const t = setTimeout(() => rej(Object.assign(new Error('host call timed out'), { code: 'ERR_TIMEOUT' })), limit); t.unref(); });
    // events of a connection this call opens: after its answer, in their order — before it nobody knows the connection
    let early = [];
    const ctx = { emit: (msg) => { if (early) early.push(msg); else reply(msg); } };
    Promise.race([hostApi.handle(this.plugin, m.api, m.args, ctx), timeout])
      .then((value) => reply({ t: 'hostResult', id: m.id, ok: true, value: value === undefined ? null : value }),
        (e) => reply({ t: 'hostResult', id: m.id, ok: false, error: String((e && e.message) || e).slice(0, 300), code: (e && e.code) || null,
          ...(e && Number.isInteger(e.status) && e.code === 'ERR_HTTP' ? { status: e.status } : {}),
          // gc.mail (since 1.216.0): what the mail server answered (≤ 200 characters, without the credentials)
          ...(e && typeof e.serverText === 'string' ? { serverText: e.serverText.slice(0, 200) } : {}),
          // gc.mail: the server's response code only ('UNAVAILABLE', '454'), never its text
          ...(e && typeof e.code === 'string' && e.code.startsWith('ERR_MAIL_') && typeof e.responseCode === 'string' && /^[A-Z0-9][A-Z0-9_.-]{0,39}$/.test(e.responseCode) ? { responseCode: e.responseCode } : {}),
          // a host API error's reason (gc.print ERR_PRINT_FORMAT: why the file cannot be printed)
          ...(e && e.code && typeof e.reason === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test(e.reason) ? { reason: e.reason } : {}),
          // the field of an ERR_INVALID / ERR_DUPLICATE (gc.places version 2: create / update / search)
          ...(e && e.code && typeof e.field === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(e.field) ? { field: e.field } : {}),
          // "Genutzt von" of an ERR_IN_USE (gc.places.remove without force, version 2)
          ...(e && e.code === 'ERR_IN_USE' && Array.isArray(e.usedBy) ? { usedBy: e.usedBy.slice(0, 50) } : {}),
          // when to ask again (gc.bridges.resolve / createDm ERR_RATE_LIMIT, gc.bridges version 4)
          ...(e && e.code === 'ERR_RATE_LIMIT' && Number.isSafeInteger(e.retryAfterS) && e.retryAfterS > 0 ? { retryAfterS: Math.min(e.retryAfterS, 86400) } : {}) }))
      // an answer that cannot be put into words is one too
      .catch(() => reply({ t: 'hostResult', id: m.id, ok: false, error: 'host call failed', code: null }))
      .finally(() => {
        this.hostCalls--;
        loopStall().endRequest(reqId);
        const list = early;
        early = null;
        for (const msg of list) reply(msg);
      });
  }

  startTimers() {
    const bg = this.plugin.manifest.permissions && this.plugin.manifest.permissions.background;
    if (bg && bg.intervalSeconds) {
      this.tickTimer = setInterval(() => this.runTick(), bg.intervalSeconds * 1000);
      this.tickTimer.unref();
    }
    this.lastPingTick = Date.now();
    this.hostLateMs = 0;
    this.pingTimer = setInterval(() => this.pingTick(), PING_EVERY_MS);
    this.pingTimer.unref();
  }

  // Watchdog: a plugin is silent only for the time the host itself ran. While
  // the main thread is blocked, the pongs wait unread in the pipe and this
  // timer fires late — after a host stall of a minute every plugin would look
  // dead at once. The blocked time (loopStall.blockedSince, and how late this
  // timer fired) does not count; a plugin that really hangs is still ended
  // once it was silent for PING_DEAD_MS of the time the host ran.
  pingTick(now = Date.now()) {
    if (!this.child || this.state !== 'running') return;
    const late = now - this.lastPingTick - PING_EVERY_MS;
    this.lastPingTick = now;
    if (late >= HOST_LATE_MS) this.hostLateMs += late;
    const silent = now - this.lastPong;
    if (silent > PING_DEAD_MS) {
      const hostBlocked = Math.max(this.hostLateMs, require('../../utils/loopStall').blockedSince(this.lastPong, now));
      if (silent - hostBlocked > PING_DEAD_MS) {
        this.log('error', 'plugin stopped answering — restarting');
        this.child.kill('SIGKILL');
        return;
      }
      logger.debug({ plugin: this.id, silentMs: silent, hostBlockedMs: hostBlocked }, 'plugin watchdog: the host was blocked — no restart');
    }
    try { this.child.send({ t: 'ping', id: ++this.seq }); } catch { /* exit follows */ }
  }

  clearTimers() {
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.readyTimer) clearTimeout(this.readyTimer);
    this.tickTimer = null;
    this.pingTimer = null;
  }

  // Background tick every permissions.background.intervalSeconds (5…86400 s),
  // TIMEOUTS.tick each. Never two at a time: a tick still running (tickBusy)
  // skips the next one; after a timeout the child itself skips new ticks
  // until the old one ends (child/bootstrap.js).
  async runTick() {
    if (this.tickBusy || this.state !== 'running') return;
    this.tickBusy = true;
    try {
      await this.call('tick', {}, TIMEOUTS.tick);
    } catch (e) {
      // cut off because the host stops the process (e.g. on its own shutdown) → not a warning
      this.log(e && e.stopped ? 'debug' : 'warn', 'background run failed: ' + e.message);
    } finally { this.tickBusy = false; }
  }

  onExit(code, sig, err, child) {
    if (child && this.child !== child) return;
    this.child = null;
    this.clearTimers();
    hostApi.closeSockets(this.id);
    // its database connection lives in the host (storage.js): a transaction the process left open ends with it
    require('./storage').endTransaction(this.id).catch(() => {});
    // stopped: the host ended the process on purpose (stop()) — callers log that quietly
    const stopped = this.stopping;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(Object.assign(new Error('plugin process ended'), { code: 'ERR_NOT_RUNNING' }, stopped ? { stopped: true } : {}));
    }
    this.pending.clear();
    if (this.stopResolve) { const r = this.stopResolve; this.stopResolve = null; r(); }
    if (!this.wanted) {
      this.state = 'stopped';
      // gc.remote: the tickets and open tunnels of a stopped plugin end (a crash restarts and keeps them)
      try { require('../remote').pluginStopped(this.id); } catch { /* not loaded */ }
      events.emit('state', this.id, 'stopped');
      return;
    }
    // unexpected end → crash, restart with backoff
    this.crashes++;
    if (this.startedAt && Date.now() - this.startedAt > STABLE_AFTER_MS) this.backoffIdx = 0;
    const delay = backoff[Math.min(this.backoffIdx, backoff.length - 1)];
    this.backoffIdx++;
    this.state = 'crashed';
    this.lastError = this.lastError || (err ? err.message : `exited (${sig || code})`);
    this.log('error', `process ended (${sig || code}) — restart in ${Math.round(delay / 1000)} s`);
    logger.warn({ plugin: this.id, code, sig }, 'plugin process ended unexpectedly');
    events.emit('state', this.id, 'crashed');
    this.restartAt = Date.now() + delay;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.restartAt = null;
      if (this.wanted) { try { this.spawn(); } catch (e) { this.onExit(null, null, e); } }
    }, delay);
    this.restartTimer.unref();
  }

  start() {
    this.wanted = true;
    if (this.child || this.restartTimer) return;
    this.backoffIdx = 0;
    this.lastError = null;
    this.spawn();
  }

  stop() {
    this.wanted = false;
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null; this.restartAt = null; }
    const child = this.child;
    if (!child) { this.state = 'stopped'; return Promise.resolve(); }
    this.state = 'stopping';
    return new Promise((resolve) => {
      this.stopResolve = resolve;
      try { child.send({ t: 'stop' }); } catch { /* already gone */ }
      const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, TIMEOUTS.stop);
      t.unref();
    });
  }

  call(method, payload, timeoutMs = TIMEOUTS.request) {
    if (this.state !== 'running' || !this.child) return Promise.reject(Object.assign(new Error('plugin is not running'), { code: 'ERR_NOT_RUNNING' }));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(new Error('plugin did not answer in time'), { code: 'ERR_TIMEOUT' }, this.stopping ? { stopped: true } : {}));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, marks: require('../remote/accessMarks').now() });
      try { loopStall().measure(() => `plugin ${this.id} call ${String(method)}`, () => this.child.send({ t: 'call', id, method, payload })); } catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e); }
    });
  }

  info() {
    return { state: this.state, pid: this.child ? this.child.pid : null, crashes: this.crashes, lastError: this.lastError,
      restartAt: this.restartAt ? new Date(this.restartAt).toISOString() : null, startedAt: this.startedAt ? new Date(this.startedAt).toISOString() : null };
  }
}

const COUNTERS_RETRY_MS = 60000;
let countersRetryMs = COUNTERS_RETRY_MS;
/** The counters could not be checked (a busy disk right after the start): once more in a minute, unless it was stopped or started since. */
function retryLater(p) {
  clearTimeout(p.countersTimer);
  p.countersTimer = setTimeout(() => { if (procs.get(p.id) === p && !p.child && !p.restartTimer) ensureRunning(p.plugin).catch(() => { /* in its log, tried again */ }); }, countersRetryMs);
  p.countersTimer.unref();
}

/** Make sure `plugin` runs (same version); a running older version is replaced. */
async function ensureRunning(plugin) {
  let p = procs.get(plugin.id);
  if (p && p.plugin.version !== plugin.version) { await p.stop(); procs.delete(plugin.id); p = null; }
  if (!p) { p = new PluginProcess(plugin); procs.set(plugin.id, p); }
  p.plugin = plugin;
  // not in the restart after a crash: the file is the same one
  if (!p.child && !p.restartTimer) {
    try { await require('./counters').ready(plugin.id); } catch (e) {
      if (procs.get(plugin.id) === p) retryLater(p);
      throw e;
    }
    // stopped while it waited (uninstalled, its data replaced): it stays off
    if (procs.get(plugin.id) !== p) return p;
  }
  p.start();
  return p;
}

async function ensureStopped(id) {
  const p = procs.get(id);
  if (!p) return;
  await p.stop();
  procs.delete(id);
}

async function stopAll() {
  await Promise.all([...procs.keys()].map(ensureStopped));
}

function get(id) { return procs.get(id) || null; }

function info(id) {
  const p = procs.get(id);
  return p ? p.info() : { state: 'stopped', pid: null, crashes: 0, lastError: null, restartAt: null, startedAt: null };
}

/** Wait until a plugin process is running (or failed). */
function waitRunning(id, timeoutMs = TIMEOUTS.start) {
  const p = procs.get(id);
  if (p && p.state === 'running') return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (v) => { clearTimeout(t); events.off('state', on); resolve(v); };
    const on = (pid, st) => { if (pid === id && (st === 'running' || st === 'crashed' || st === 'stopped')) done(st === 'running'); };
    const t = setTimeout(() => done(false), timeoutMs);
    events.on('state', on);
  });
}

function call(id, method, payload, timeoutMs) {
  const p = procs.get(id);
  if (!p) return Promise.reject(Object.assign(new Error('plugin is not running'), { code: 'ERR_NOT_RUNNING' }));
  return p.call(method, payload, timeoutMs);
}

/** Where the access marks (remote/accessMarks.js) stood when the oldest call the plugin still works on began; now without one. */
function oldestCall(id) {
  const p = procs.get(id);
  let then = require('../remote/accessMarks').now();
  if (p) for (const c of p.pending.values()) then = Math.min(then, c.marks);
  return then;
}

function _setBackoffForTest(list) {
  if (process.env.NODE_ENV === 'test') backoff = Array.isArray(list) && list.length ? list : RESTART_BACKOFF_MS;
}

/** Tests: how long until the counters are checked again (null: as always). */
function _setCountersRetryForTest(ms) { if (process.env.NODE_ENV === 'test') countersRetryMs = ms || COUNTERS_RETRY_MS; }

module.exports = { _setCountersRetryForTest, ensureRunning, ensureStopped, stopAll, get, info, call, oldestCall, waitRunning, execArgvFor, startTimeout, events, BOOTSTRAP, _setBackoffForTest,
  PING_EVERY_MS, PING_DEAD_MS, _PluginProcess: PluginProcess, _callLabel: callLabel };
