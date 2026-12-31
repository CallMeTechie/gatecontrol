'use strict';

/**
 * A Linux computer shows a code, an administrator confirms it in GateControl (docs/feature-linux-pairing.md). The other way round
 * than the setup code of „Linux-Gerät mit Agent“: nothing has to be carried to the computer. After the rules of the TV
 * (services/clientPairing.js: id, poll secret, 8 characters, 10 minutes, 5 / 10 wrong codes, only hashes, only in memory), but a
 * thing of its own, because more hangs on it:
 *
 *   1. start (public): the computer says what was chosen there — its name, the account for the terminal, tmux, desktop — and
 *      shows the code. Nothing of that can be changed any more.
 *   2. look (administrator): the code → what the computer said. It is a claim of the computer, the page says so.
 *   3. approve (administrator, freshly confirmed) or decline.
 *   4. poll (the computer, poll secret): once approved, exactly once an ordinary setup code for this administrator and with it
 *      what was approved. The agent does that and nothing else.
 *
 * What an attacker could do: start one and talk somebody into the code. So the page shows where the computer reports from and since
 * when, warns unless it is the same internet connection, and the code is always typed, never in a link.
 */

const crypto = require('node:crypto');
const net = require('node:net');
const activity = require('./activity');
const pairing = require('./clientPairing');
const users = require('./users');
const logger = require('../utils/logger');

const TTL_MS = 10 * 60 * 1000;
const POLL_INTERVAL_S = 3;
const POLL_MIN_MS = 1500;
const APPROVED_MS = 5 * 60 * 1000; // at least so long the computer can fetch what was approved
const MAX_PENDING = 2000;
const PER_ADDRESS = 10; // open at the same time, IPv6: per /64
const PER_SITE = 30; // IPv6: per /48
const MAX_ATTEMPTS = 5;
const USER_FAIL_LIMIT = 10;
const USER_FAIL_WINDOW_MS = 15 * 60 * 1000;
const USER_LOCK_MS = 15 * 60 * 1000;
const PLUGIN = 'gatecontrol-remote';
const HOOK_MS = 8000;

const ID_RE = /^[A-Za-z0-9_-]{22}$/;
const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;
const ACCOUNT_RE = /^[a-z_][a-z0-9_-]{0,31}$/; // as the agent (internal/sshkeys)
const NEVER = new Set(['root', 'gatecontrol']);

/** id → { secretHash, codeHash, order, claims, ip, createdAt, expiresAt, attempts, status, userId, open, lastPollAt } */
const requests = new Map();
/** userId → { times: [ms], lockedUntil } */
const failures = new Map();

const svc = {
  enrollment: () => require('./remote/enrollment'),
  offered: () => require('./assistant/plans/actions/plugin').offered(),
  call: (payload) => require('./plugins/runtime').call(PLUGIN, 'assistantAction', payload, HOOK_MS),
};

const coded = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra });
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
function equalHex(a, b) {
  const x = Buffer.from(String(a), 'hex');
  const y = Buffer.from(String(b), 'hex');
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

function log(type, message, { ip = null, severity = 'info', details = {} } = {}) {
  try { activity.log(type, message, { source: 'user', ipAddress: ip, severity, details }); } catch (err) {
    logger.warn({ err: err.message }, `activity log write failed (${type})`);
  }
}

function purge(now) {
  for (const [id, r] of requests) if (r.expiresAt <= now) requests.delete(id);
  for (const [uid, f] of failures) {
    f.times = f.times.filter((t) => now - t < USER_FAIL_WINDOW_MS);
    if (!f.times.length && f.lockedUntil <= now) failures.delete(uid);
  }
}

// letters, digits and the few signs names have: nothing invisible, nothing that looks empty, no quotes (the lines of the log), no
// pile of accents
const TEXT_RE = /^[\p{L}\p{M}\p{N} ._\-()+&#@/:,’']+$/u;
/** One line of such text, or null. */
function cleanText(raw, max) {
  if (typeof raw !== 'string' || raw.length > max * 4) return null;
  const s = raw.normalize('NFC').replace(/ +/g, ' ').trim();
  if (!s || [...s].length > max || !TEXT_RE.test(s)) return null;
  if (/\p{Default_Ignorable_Code_Point}|\p{M}{3}|^\p{M}/u.test(s) || !/[\p{L}\p{N}]/u.test(s)) return null;
  return s;
}

/** What the computer says, checked → { order, claims }; throws invalid */
function readOrder(b) {
  const name = cleanText(b.name, 60);
  if (!name) throw coded('invalid', { field: 'name' });
  if (typeof b.account !== 'string' || !ACCOUNT_RE.test(b.account) || NEVER.has(b.account)) throw coded('invalid', { field: 'account' });
  for (const k of ['tmux', 'desktop']) if (typeof b[k] !== 'boolean') throw coded('invalid', { field: k });
  return {
    order: Object.freeze({ name, account: b.account, tmux: b.tmux, desktop: b.desktop }),
    claims: Object.freeze({
      system: cleanText(b.system, 60), newAccount: b.newAccount === true, admin: b.admin === true,
    }),
  };
}

const plain = (ip) => String(ip || '').replace(/^::ffff:(?=\d+\.)/i, '');

/** The first `n` groups of an IPv6 address. */
function prefix(ip, n) {
  const [head, tail = ''] = ip.toLowerCase().split('%')[0].split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  return [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t].slice(0, n).map((x) => Number.parseInt(x, 16) || 0).join(':');
}

/** Who asks, for counting: an IPv4 address, or the /64 and the /48 of an IPv6 address (one connection has a whole /64). */
function sender(ip) {
  const a = plain(ip);
  if (net.isIPv6(a)) return { near: `6:${prefix(a, 4)}`, site: `6:${prefix(a, 3)}` };
  return { near: a, site: a };
}

/**
 * Room for one more. When everything is full, the oldest open one of whoever has the most goes, so one
 * connection cannot push the others out. (Thousands of different addresses can: then the computer has to start again.)
 */
function makeRoom(from) {
  const all = [...requests.entries()];
  if (all.filter(([, r]) => r.from.near === from.near).length >= PER_ADDRESS || all.filter(([, r]) => r.from.site === from.site).length >= PER_SITE) throw coded('busy');
  if (all.length < MAX_PENDING) return;
  const count = new Map();
  for (const [, r] of all) count.set(r.from.site, (count.get(r.from.site) || 0) + 1);
  let out = null;
  for (const [id, r] of all) {
    if (r.status === 'approved') continue;
    const n = count.get(r.from.site);
    if (!out || n > out.n || (n === out.n && r.createdAt < out.at)) out = { id, n, at: r.createdAt };
  }
  if (!out) throw coded('busy');
  requests.delete(out.id);
}

/** The computer starts one (public) → { pairingId, pollSecret, code, expiresAt, interval }; throws invalid | busy */
function start(body, ip = null, now = Date.now()) {
  purge(now);
  const { order, claims } = readOrder(body && typeof body === 'object' ? body : {});
  const from = sender(ip);
  makeRoom(from);
  const taken = new Set([...requests.values()].map((r) => r.codeHash));
  let code = null;
  for (let i = 0; i < 10 && !code; i++) {
    let c = '';
    for (let k = 0; k < 8; k++) c += pairing.ALPHABET[crypto.randomInt(pairing.ALPHABET.length)];
    if (!taken.has(sha(c))) code = c;
  }
  if (!code) throw coded('busy');
  const id = crypto.randomBytes(16).toString('base64url');
  const secret = crypto.randomBytes(32).toString('base64url');
  requests.set(id, {
    secretHash: sha(secret), codeHash: sha(code), order, claims, ip, from, createdAt: now, expiresAt: now + TTL_MS,
    attempts: 0, status: 'pending', userId: null, open: false, lastPollAt: 0,
  });
  logger.info({ ip }, 'Linux pairing started'); // anyone may: the activity log gets the decision
  return { pairingId: id, pollSecret: secret, code: pairing.formatCode(code), expiresAt: now + TTL_MS, interval: POLL_INTERVAL_S };
}

// ─── the administrator ───

function adminOf(userId) {
  const u = users.getById(userId);
  if (!u || u.enabled !== 1 || u.role !== 'admin') throw coded('forbidden');
  return u;
}

function countFailure(user, ip, now) {
  const f = failures.get(user.id) || { times: [], lockedUntil: 0 };
  f.times = f.times.filter((t) => now - t < USER_FAIL_WINDOW_MS);
  f.times.push(now);
  if (f.times.length >= USER_FAIL_LIMIT) {
    f.lockedUntil = now + USER_LOCK_MS;
    f.times = [];
    log('linux_pair_locked', `Linux pairing locked for user "${user.username}" for ${Math.round(USER_LOCK_MS / 60000)} minutes after ${USER_FAIL_LIMIT} wrong codes`, {
      ip, severity: 'warning', details: { userId: user.id, failures: USER_FAIL_LIMIT },
    });
  }
  failures.set(user.id, f);
}

/** The open request of a code; with an id it has to be this one. throws locked | invalid_code (wrong, expired, decided alike) */
function find(user, { code, id = null }, ip, now) {
  purge(now);
  const f = failures.get(user.id);
  if (f && f.lockedUntil > now) throw coded('locked', { retryAfter: Math.max(1, Math.ceil((f.lockedUntil - now) / 1000)) });
  const norm = pairing.normalizeCode(code);
  const hash = norm ? sha(norm) : null;
  const open = (r) => r && r.status === 'pending' && r.expiresAt > now;
  let found = null;
  if (id != null) {
    const r = typeof id === 'string' && ID_RE.test(id) ? requests.get(id) : null;
    if (open(r)) {
      if (hash && equalHex(r.codeHash, hash)) found = [id, r];
      else if (++r.attempts >= MAX_ATTEMPTS) r.status = 'locked';
    }
  } else if (hash) {
    for (const [k, r] of requests) if (open(r) && equalHex(r.codeHash, hash)) { found = [k, r]; break; }
  }
  if (!found) {
    countFailure(user, ip, now);
    log('linux_pair_failed', `Linux pairing: wrong or expired code from user "${user.username}"`, { ip, severity: 'warning', details: { userId: user.id } });
    throw coded('invalid_code');
  }
  return found;
}

function inVpn(ip) {
  try {
    const [base, bits] = String(require('../../config/default').wireguard.subnet).split('/');
    const l = new net.BlockList();
    l.addSubnet(base, Number(bits), 'ipv4');
    return net.isIPv4(ip) && l.check(ip, 'ipv4');
  } catch { return false; }
}

// addresses that say nothing about where somebody is: private, loopback, link-local, shared by a provider, not in use; in IPv6
// also what stands for an IPv4 address (::/64 with ::ffff:0:0/96, and 64:ff9b::/96 of a translator): all of them have the same /64
const LOCAL = { ipv4: new net.BlockList(), ipv6: new net.BlockList() }; // (a list for both takes ::/64 for every IPv4 address)
for (const [a, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 3]]) LOCAL.ipv4.addSubnet(a, bits, 'ipv4');
for (const [a, bits] of [['::', 64], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) LOCAL.ipv6.addSubnet(a, bits, 'ipv6');
const isLocal = (ip) => { const f = net.isIPv6(ip) ? 'ipv6' : 'ipv4'; return LOCAL[f].check(ip.split('%')[0], f); };

/**
 * Do the computer and the person come from the same internet connection? 'same' | 'other' | 'unknown'. Only two public addresses
 * say it. Unknown is common: the person comes through the VPN, or everybody through one proxy or over the home network.
 */
function network(theirs, mine) {
  const a = plain(theirs);
  const b = plain(mine);
  if (!net.isIP(a) || !net.isIP(b) || inVpn(b) || isLocal(a) || isLocal(b)) return 'unknown';
  if (net.isIP(a) !== net.isIP(b)) return 'unknown'; // one came over IPv4, the other over IPv6
  return (net.isIPv4(a) ? a === b : prefix(a, 4) === prefix(b, 4)) ? 'same' : 'other';
}

/** Can the plugin note „without a code for permitted people“? (docs/feature-linux-pairing.md) */
function remoteReady() {
  try { return svc.offered().some((a) => a.id === `${PLUGIN}.linux_device`); } catch { return false; }
}

/** → { id, name, account, tmux, desktop, system, newAccount, admin, network, address, startedAt, expiresAt, canOpen } */
function look(userId, { code }, ip = null, now = Date.now()) {
  const user = adminOf(userId);
  const [id, r] = find(user, { code }, ip, now);
  return {
    id, ...r.order, system: r.claims.system, newAccount: r.claims.newAccount, admin: r.claims.admin,
    network: network(r.ip, ip), address: plain(r.ip) || null, startedAt: r.createdAt, expiresAt: r.expiresAt, canOpen: remoteReady(),
  };
}

function room() {
  const count = require('../db/connection').getDb().prepare('SELECT COUNT(*) AS c FROM peers').get().c;
  if (!require('./license').isWithinLimit('vpn_peers', count)) throw coded('limit_reached');
}

/** Is there still something to confirm, and place for it? Before the person is asked who they are. → the name; throws like approve, limit_reached */
function check(userId, { id, code }, ip = null, now = Date.now()) {
  const [, r] = find(adminOf(userId), { id: id ?? '', code }, ip, now);
  room();
  return r.order.name;
}

function approve(userId, { id, code, open = false }, ip = null, now = Date.now()) {
  const user = adminOf(userId);
  const [key, r] = find(user, { id: id ?? '', code }, ip, now);
  r.status = 'approved';
  r.userId = user.id;
  r.open = open === true && remoteReady();
  r.expiresAt = Math.max(r.expiresAt, now + APPROVED_MS); // the page says that it goes on: it does
  failures.delete(user.id);
  log('linux_pair_approved', `User "${user.username}" approved the Linux computer "${r.order.name}"`, {
    ip, details: { userId: user.id, account: r.order.account, desktop: r.order.desktop, open: r.open, startIp: r.ip, network: network(r.ip, ip), pairing: key.slice(0, 6) },
  });
  return { name: r.order.name, open: r.open };
}

function decline(userId, { id, code }, ip = null, now = Date.now()) {
  const user = adminOf(userId);
  const [key, r] = find(user, { id: id ?? '', code }, ip, now);
  r.status = 'declined';
  log('linux_pair_declined', `User "${user.username}" declined the Linux computer "${r.order.name}"`, {
    ip, severity: 'warning', details: { userId: user.id, startIp: r.ip, pairing: key.slice(0, 6) },
  });
}

// ─── the computer asks ───

/** The placeholder in „Fernzugriff“ with „without a code“ → whether it counts */
async function note(ticket, user, r) {
  if (!r.open || !remoteReady()) return false;
  try {
    const a = await svc.call({
      action: 'linux_device', call: 'begin', params: { name: r.order.name, account: r.order.account, open: true }, lang: user.language === 'en' ? 'en' : 'de',
      user: { id: user.id, ownerId: user.id, name: user.display_name || user.username, role: 'admin' }, ticket,
    });
    return !!a && a.ok === true;
  } catch (err) {
    logger.warn({ err: err.message }, 'Linux pairing: the remote access plugin did not take the note');
    return false;
  }
}

/**
 * → { status: 'pending', interval, expiresAt } | { status: 'declined' }
 *   | { status: 'approved', code, expiresAt, order: { name, account, tmux, desktop }, open }
 * throws invalid_or_expired | slow_down | forbidden | limit_reached
 */
async function poll({ pairingId, pollSecret } = {}, ip = null, now = Date.now()) {
  purge(now);
  if (typeof pairingId !== 'string' || !ID_RE.test(pairingId) || typeof pollSecret !== 'string' || !SECRET_RE.test(pollSecret)) throw coded('invalid_or_expired');
  const r = requests.get(pairingId);
  if (!r || !equalHex(r.secretHash, sha(pollSecret)) || r.status === 'locked') throw coded('invalid_or_expired');
  if (now - r.lastPollAt < POLL_MIN_MS) throw coded('slow_down', { interval: POLL_INTERVAL_S });
  r.lastPollAt = now;
  if (r.status === 'pending') return { status: 'pending', interval: POLL_INTERVAL_S, expiresAt: r.expiresAt };

  if (r.status === 'declined') { requests.delete(pairingId); return { status: 'declined' }; }
  let user;
  try { user = adminOf(r.userId); } catch (err) { requests.delete(pairingId); throw err; } // none any more: over
  room(); // full in the meantime: said, and the computer can ask again as long as the approval counts
  let made;
  try {
    made = svc.enrollment().issue(PLUGIN, { userId: user.id, name: r.order.name, actorId: user.id, machineBinding: true });
  } catch (err) {
    if (err.code === 'user_disabled' || err.code === 'no_client_access') throw coded('forbidden');
    if (err.code === 'limit') throw coded('busy');
    throw err;
  }
  requests.delete(pairingId); // (nothing waits between the code and this: it is handed out once)
  const open = await note(made.ticket, user, r);
  log('linux_pair_completed', `Linux computer "${r.order.name}" of user "${user.username}" got its setup code`, {
    ip, details: { userId: user.id, account: r.order.account, desktop: r.order.desktop, open },
  });
  return { status: 'approved', code: made.code, expiresAt: Date.parse(made.expiresAt), order: { ...r.order }, open };
}

function _resetForTest() { requests.clear(); failures.clear(); }

module.exports = {
  start, look, check, approve, decline, poll, network, cleanText,
  TTL_MS, APPROVED_MS, POLL_MIN_MS, MAX_ATTEMPTS, USER_FAIL_LIMIT, PER_ADDRESS, PER_SITE, MAX_PENDING, svc, _resetForTest, _requests: requests,
};
