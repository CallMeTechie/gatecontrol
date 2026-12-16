'use strict';

// „Schlüssel wechseln …“ over everything (docs/feature-gateway-ssh.md): the gateways that pull their config get both
// lines with the pull and confirm with the heartbeat (gateway.js); a Linux agent with its helper gets both with its
// heartbeat (the plugin, coreKey.agentKeys / report); every other registered line — Docker/Synology gateways, devices
// of the plugin, older agents — is rewritten by this job: logged in with the key the line holds, both lines put in, the
// new key tested (keySetup.updateLine). Never a password. After the end of a renewal the same job takes the old line
// out (only the new one stays).
//
//   kick()                 run soon (after rotate / finish, on start)
//   tick()                 one run: at most MAX_PER_TICK lines, CONCURRENCY at a time; a line that failed waits RETRY_MS
//                          (MISSING_RETRY_MS when the key was refused — a person has to act)
//   pending()              what keeps the renewal open: [{ id, name, kind, state, comesLater }]
//   maybeFinish()          the end once every counted line has the new key (gateway.js heartbeat, after each run)
//   finish({ force, acknowledged }) „Jetzt abschließen …“: with open targets only when each of them was acknowledged
//   removeEverywhere()     before a revocation (option): the lines out wherever a login with the key still works
//   retry(lineId)          „Erneut versuchen“ for one line

const keys = require('./keys');
const lines = require('./lines');
const logger = require('../../utils/logger');

const INTERVAL_MS = 5 * 60 * 1000;
const RETRY_MS = 5 * 60 * 1000;
const MISSING_RETRY_MS = 60 * 60 * 1000;
const MAX_PER_TICK = 20;
const CONCURRENCY = 3;

let timer = null;
let soon = null;
let running = null;

class RotationError extends Error {
  constructor(code, message, extra = {}) { super(message || code); this.code = code; Object.assign(this, extra); }
}

function ms(v) { return v ? Date.parse(String(v).replace(' ', 'T') + 'Z') : 0; }

/** The Docker/Synology gateways that are switched on get a row of their own (so the job reaches them too). */
function ensureManualRows() {
  const gw = require('./gateway');
  const want = keys.fingerprints();
  if (!want.length) return;
  for (const g of gw.usage()) {
    if (g.mode !== 'manual' || g.state === 'line_present') continue;
    const tid = gw.targetId(g.peerId);
    if (lines.get(lines.OWNER, tid)) continue;
    const st = gw.settingsOf(g.peerId);
    if (!st.enabled || !st.user) continue;
    // copied by hand before: GateControl assumes the current key (the job's login proves it or says „fehlt“)
    lines.upsert(lines.OWNER, tid, { name: g.name, kind: 'manual_gw', account: st.user, comment: keys.COMMENT, target: null, from: [require('../remote/targets').hubIp()],
      applied: want.slice(0, 1), offered: want, state: 'ok', error: null });
  }
}

function due(row, now = Date.now()) {
  if (!lines.needsWork(row)) return false;
  const last = ms(row.lastTryAt);
  if (!last) return true;
  return now - last >= (row.state === 'missing' ? MISSING_RETRY_MS : (row.state === 'ok' ? 0 : RETRY_MS));
}

async function runRows(rows) {
  const ks = require('../remote/keySetup');
  let i = 0;
  const worker = async () => {
    while (i < rows.length) {
      const row = rows[i++];
      try { await ks.updateLine(row); } catch (e) { logger.debug({ err: e.message, line: row.id }, 'core key line not updated'); lines.setState(row.id, 'error', { error: 'failed' }); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, rows.length) }, worker));
}

/** One run of the job (never throws). → number of lines tried */
async function tick({ all = false } = {}) {
  if (running) return running;
  running = (async () => {
    try {
      if (!keys.state().current) return 0;
      ensureManualRows();
      const rows = lines.all().filter((r) => (all ? lines.needsWork(r) : due(r))).slice(0, MAX_PER_TICK);
      if (rows.length) await runRows(rows);
      try { maybeFinish(); } catch (e) { logger.debug({ err: e.message }, 'gateway ssh rotation not checked'); }
      return rows.length;
    } catch (e) {
      logger.warn({ err: e.message }, 'gateway ssh rotation job failed');
      return 0;
    } finally { running = null; }
  })();
  return running;
}

/** Run soon (debounced). */
function kick(delayMs = 500) {
  if (soon) return;
  soon = setTimeout(() => { soon = null; tick().catch(() => {}); }, module.exports._kickMs != null ? module.exports._kickMs : delayMs);
  if (soon.unref) soon.unref();
}

function start() {
  if (timer) return;
  timer = setInterval(() => { tick().catch(() => {}); }, INTERVAL_MS);
  if (timer.unref) timer.unref();
  kick(30000);
}

function stop() {
  if (timer) { clearInterval(timer); timer = null; }
  if (soon) { clearTimeout(soon); soon = null; }
}

/**
 * What keeps the renewal open → [{ id, name, kind, state, comesLater }]: every switched-on gateway that pulls (not
 * 'update'), every registered line (not pending, not line_present) without the new key. comesLater: a gateway that
 * pulls gets the new key after the end too (it only has to come online); everything else is locked out after the end.
 */
function pending() {
  const s = keys.state();
  if (!s.next) return [];
  const u = lines.usageAll();
  const out = [];
  for (const g of u.gateways) {
    if (g.state === 'line_present' || g.mode === 'update') continue;
    if (g.mode === 'auto') { if (g.state !== 'confirmed') out.push({ id: g.id, name: g.name, kind: 'gateway', state: g.state, comesLater: true }); continue; }
    if (g.mode === 'manual' && g.lineId && g.state !== 'confirmed') out.push({ id: g.id, name: g.name, kind: 'gateway', state: g.state, comesLater: false });
  }
  for (const d of [...u.agents, ...u.devices]) {
    if (['confirmed', 'pending', 'line_present'].includes(d.state)) continue;
    out.push({ id: d.id, name: d.name, kind: d.kind === 'agent' ? 'agent' : 'device', state: d.state, comesLater: d.kind === 'agent' && d.helper });
  }
  return out;
}

/** The end of a renewal once nothing is open. */
function maybeFinish() {
  const s = keys.state();
  if (!s.next) return false;
  if (pending().length) return false;
  keys.finishRotation({ user: 'system' });
  return true;
}

/**
 * „Jetzt abschließen …“. Without open targets: done. With open targets only `force` and every open id in
 * `acknowledged` — else RotationError acknowledge_required with the list (nothing changed).
 */
function finish({ force = false, acknowledged = [], user = null, ip = null } = {}) {
  const s = keys.state();
  if (!s.next) throw new keys.GatewaySshError('no_rotation', 'no renewal is running');
  const open = pending();
  if (open.length) {
    const ack = new Set(Array.isArray(acknowledged) ? acknowledged.map(String) : []);
    if (!force || open.some((o) => !ack.has(o.id))) throw new RotationError('acknowledge_required', 'these targets do not have the new key yet', { open });
  }
  const v = keys.finishRotation({ user, ip, forced: open.length > 0 });
  return { view: v, lockedOut: open.filter((o) => !o.comesLater) };
}

/** „Zeile entfernen“ for one line (also one that is worthless now): logged in with the key, taken out, forgotten. */
async function removeOne(lineId) {
  const row = lines.byId(lineId);
  if (!row) throw new keys.GatewaySshError('not_found', 'no such line');
  const r = await require('../remote/keySetup').removeLine(row);
  if (r.ok) { lines.removeId(row.id); return { removed: true }; }
  lines.setState(row.id, 'line_present', { error: r.code || 'failed' });
  return { removed: false, code: r.code || 'failed' };
}

/** „Vergessen“: the entry goes from the list (the line, if it is still somewhere, stays there). */
function forgetOne(lineId) {
  const row = lines.byId(lineId);
  if (!row) throw new keys.GatewaySshError('not_found', 'no such line');
  lines.removeId(row.id);
  return { forgotten: true };
}

/** „Erneut versuchen“ for one line → its view. */
async function retry(lineId) {
  const row = lines.byId(lineId);
  if (!row) throw new keys.GatewaySshError('not_found', 'no such line');
  if (row.state === 'line_present') throw new keys.GatewaySshError('invalid', 'this line is worthless — forget it or put it in anew');
  await require('../remote/keySetup').updateLine(row);
  try { maybeFinish(); } catch { /* checked again with the next run */ }
  return lines.view(lines.byId(lineId) || row);
}

/** Every open line once more, now. */
async function retryAll() {
  const n = await tick({ all: true });
  return { tried: n };
}

/**
 * Before a revocation (option „Zeilen vorher überall entfernen“): log in with the key and take the line out — the
 * registered lines (devices, older agents, Docker/Synology). Gateways that pull lose it with their next pull, agents
 * with a helper with their next heartbeat. Those done leave the list; the others stay as „Zeile noch vorhanden“.
 * → { removed, failed: [{ id, name, code }] }
 */
async function removeEverywhere() {
  ensureManualRows();
  const ks = require('../remote/keySetup');
  const rows = lines.all().filter((r) => r.state !== 'line_present' && r.state !== 'pending' && !(r.kind === 'agent' && r.helper));
  let removed = 0;
  const failed = [];
  let i = 0;
  const worker = async () => {
    while (i < rows.length) {
      const row = rows[i++];
      let r;
      try { r = await ks.removeLine(row); } catch { r = { ok: false, code: 'failed' }; }
      if (r.ok) { lines.removeId(row.id); removed++; } else failed.push({ id: 'line-' + row.id, name: row.name || row.targetId, code: r.code || 'failed' });
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, rows.length) }, worker));
  return { removed, failed };
}

module.exports = { RotationError, tick, kick, start, stop, pending, maybeFinish, finish, retry, retryAll, removeOne, forgetOne, removeEverywhere, ensureManualRows, INTERVAL_MS, _kickMs: null };
