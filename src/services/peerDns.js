'use strict';

// Which DNS servers a device gets (the line DNS of its config). Its own entry wins, then „DNS-Server für Peers“
// (custom_dns), then the default of this server (GC_WG_DNS).
//
// Up to 1.381 every new device had the default written down as an entry of its own, so „DNS-Server für Peers“ held for
// nobody. Whether a person had written the very same there cannot be told apart. Those entries go once:
//   · by themselves when nothing (or the default) stands in „DNS-Server für Peers“: no device gets anything else then
//   · else only when a person says so in the settings: what stands there would hold for the first time
// After that an entry that equals the default is one somebody made. A gateway keeps its entry: it finds the names of this
// server through it.

const { getDb } = require('../db/connection');
const config = require('../../config/default');
const logger = require('../utils/logger');
const settings = require('./settings');

const DONE = 'peers.dns_entries_settled';
const listOf = (v) => String(v || '').split(',').map((x) => x.trim()).filter(Boolean).join(',');
const byDefault = () => config.wireguard.dns.join(',');
/** What stands in „DNS-Server für Peers“, '' for nothing. */
const forAll = () => listOf(settings.get('custom_dns'));
/** The DNS servers in the config of this device. peer: { dns, peer_type }; {}: a new one */
const of = (peer) => peer.dns || (peer.peer_type === 'gateway' ? '' : forAll()) || byDefault();

/** Devices that got the default written down: → [id] */
const entries = () => getDb().prepare("SELECT id, dns FROM peers WHERE dns IS NOT NULL AND COALESCE(peer_type, 'regular') <> 'gateway'").all().filter((p) => listOf(p.dns) === listOf(byDefault())).map((p) => p.id);
const differs = () => forAll() !== '' && forAll() !== listOf(byDefault());
/** Devices for which „DNS-Server für Peers“ does not hold yet although nobody decided so. */
const waiting = () => (settings.get(DONE) === '1' || !differs() ? [] : entries());

/** What stands in the setting may go back by itself (netTrial.js): nothing is settled on the strength of it. */
const onTrial = () => !!getDb().prepare("SELECT 1 FROM net_trials WHERE place = 'vpn_dns' AND state IN ('applying', 'trial', 'returning')").get();

function clear(ids) {
  getDb().transaction(() => {
    const up = getDb().prepare('UPDATE peers SET dns = NULL WHERE id = ?');
    for (const id of ids) up.run(id);
    settings.set(DONE, '1');
  })();
}
/** At the start, after a backup was put in and when the setting changes: only where no device gets anything else by it. Never throws. */
function settle() {
  try {
    if (settings.get(DONE) === '1' || onTrial()) return;
    const ids = entries();
    if (differs() && ids.length) return;
    clear(ids);
  } catch (err) { logger.warn({ err: err.message }, 'DNS entries of the devices not settled'); }
}
/** „Jetzt übernehmen“ → how many devices. Throws 'trial_running': what stands there now may be gone in three minutes. */
function takeOver() {
  if (onTrial()) throw Object.assign(new Error('the DNS servers are on trial'), { code: 'trial_running' });
  const ids = waiting();
  if (!ids.length) return 0;
  clear(ids);
  try { require('./notify/control').configChanged({ peerIds: ids }); } catch (err) { logger.debug({ err: err.message }, 'config_changed push not sent'); }
  return ids.length;
}

/**
 * For the settings: who follows, who does not yet, who never.
 *   own         devices with DNS servers of their own; one with an older default of the server is among them, nobody can tell
 *   protection  null: no DNS protection of the VPN; else how many of those that follow, and of those that do not yet, it holds
 *               for now, children's devices apart. asks_us: do the servers of now lead there?
 */
function overview() {
  const all = getDb().prepare("SELECT id, dns FROM peers WHERE COALESCE(peer_type, 'regular') <> 'gateway'").all();
  const later = waiting();
  const child = require('./childProtection');
  const follow = child.protectedAmong(all.filter((p) => !p.dns).map((p) => p.id));
  return {
    not_yet: later.length, own: all.filter((p) => p.dns && !later.includes(p.id)).length, on_trial: onTrial(), gateway_ip: config.wireguard.gatewayIp,
    protection: follow && { follow, not_yet: child.protectedAmong(later), asks_us: child.asksUs(of({}).split(',').map((x) => x.trim())) },
  };
}

module.exports = { overview, of, waiting, settle, takeOver, DONE };
