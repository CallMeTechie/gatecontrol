'use strict';

// Claude Code on the computer GateControl itself runs on (docs/feature-mcp.md „Auf dem Server-Rechner“).
// For such an access only another device in the VPN confirms; rejecting and stopping work from anywhere.
//
// Recognised by its address: the one it has in the VPN is one of this server. Noted at the access and never taken back by itself, the
// connection may be down for a moment. In a container with a network of its own GateControl does not see them: the person says so then.

const fs = require('node:fs');
const os = require('node:os');
const { isIP } = require('node:net');
const { getDb } = require('../../db/connection');

const plain = (ip) => String(ip || '').replace(/^::ffff:/i, '');
const addressesOf = (ranges) => String(ranges || '').split(',').map((a) => a.trim().split('/')[0]).filter(Boolean);
let interfaces = () => os.networkInterfaces();
/** The addresses of this server. */
const own = () => new Set(Object.values(interfaces()).flat().filter((x) => x && !x.internal).map((x) => plain(x.address)));

/** Is this computer the one GateControl runs on? As far as it can be seen. */
function is(peer) {
  if (!peer) return false;
  const mine = own();
  return addressesOf(peer.allowed_ips).some((a) => mine.has(a));
}

/** Does GateControl see the addresses of the server at all? Not behind a network of its own: its card is one end of a pair then. */
let sees = () => {
  if (process.env.NODE_ENV === 'test') return true; // not what the computer is like that runs the tests
  try {
    const at = '/sys/class/net';
    return !fs.readdirSync(at).some((n) => /^eth\d+$/.test(n) && fs.readFileSync(`${at}/${n}/iflink`, 'utf8').trim() !== fs.readFileSync(`${at}/${n}/ifindex`, 'utf8').trim());
  } catch { return true; }
};
/** For the page that connects Claude. → 'yes' | 'no' | 'ask' */
const about = (peer) => (is(peer) ? 'yes' : sees() ? 'no' : 'ask');

/** Holds the rule for this access? Noted the first time it shows; whoever connected Claude before hears of it, once. */
function holds(access) {
  if (!access) return false;
  if (access.on_server === 1) return true;
  if (!is(require('./accesses').peer(access.peer_id))) return false;
  if (getDb().prepare('UPDATE mcp_accesses SET on_server = 1 WHERE id = ? AND on_server = 0').run(access.id).changes === 1 && !access.revoked_at) {
    const notices = require('./notices');
    notices.log('mcp_on_server', 'Claude Code works on the computer GateControl runs on: requests are confirmed with another device in the VPN from now on', { accessId: access.id, peerId: access.peer_id }, { source: 'system' });
    notices.onServer(access);
  }
  return true;
}
/** Is there still a computer and a person behind it? Either may be deleted, the row of the access stays. */
const alive = (a) => !a.revoked_at && a.owner_user_id !== null && !!require('./accesses').peer(a.peer_id);
const watch = (now = Date.now()) => {
  const seen = getDb().prepare('UPDATE mcp_accesses SET server_seen = ? WHERE id = ?');
  for (const a of require('./store').accesses()) if (holds(a) && alive(a)) seen.run(now, a.id);
};
/**
 * Accesses on this server that ended less than a day ago, whatever ended them: taken away, its computer or its person deleted. The rule goes on
 * for a day. → [{ peerId, until: ms }]
 */
const AFTER_MS = 24 * 3600000;
function ended(now = Date.now()) {
  return getDb().prepare("SELECT * FROM mcp_accesses WHERE on_server = 1 AND COALESCE(kind, 'computer') <> 'cloud'").all().filter((a) => !alive(a)).map((a) => {
    // the last round that saw it, or the moment it was taken away when it was there until then
    const end = a.revoked_at && !(a.server_seen && a.revoked_at - a.server_seen > 5 * 60000) ? a.revoked_at : a.server_seen || a.created_at;
    return { peerId: a.peer_id, until: Math.min(end, now) + AFTER_MS };
  }).filter((x) => x.until > now);
}

/** Is this the address of another device in the VPN: no gateway (others get in through it), and nothing of this server? */
function otherDevice(ip, peerId) {
  const from = plain(ip);
  if (!isIP(from) || own().has(from)) return false;
  return getDb().prepare("SELECT id, allowed_ips FROM peers WHERE enabled = 1 AND COALESCE(peer_type, 'regular') <> 'gateway' AND (expires_at IS NULL OR expires_at > ?)").all(new Date().toISOString())
    .some((p) => p.id !== peerId && addressesOf(p.allowed_ips).includes(from));
}

module.exports = { AFTER_MS, is, about, holds, alive, watch, ended, otherDevice, _setForTest: (o = {}) => { interfaces = o.interfaces || (() => os.networkInterfaces()); if (o.sees) sees = o.sees; } };
