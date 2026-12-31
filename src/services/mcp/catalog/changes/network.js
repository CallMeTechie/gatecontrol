'use strict';

// The network of the VPN itself. A change here can cut the way to GateControl: it runs on trial (docs/feature-net-trial.md)
// and goes back after three minutes unless the person says „Passt so“ from a device that works with it already. What a trial
// does not show stands on the page before: who sees what the devices look up, and which devices it reaches.
// The split tunnel is not here: the apps do not go back to the old one (docs/feature-net-trial.md, section 1).

const net = require('node:net');
const ipaddr = require('ipaddr.js');
const { getDb } = require('../../../../db/connection');
const config = require('../../../../../config/default');
const { McpError } = require('../../errors');
const names = require('../../names');

const settings = () => require('../../../settings');
const no = (field, reason) => new McpError('params', { field, reason });
const listOf = (text) => String(text || '').split(',').map((x) => x.trim()).filter(Boolean);

// ─── DNS servers ───

/** Never an answer for a device: itself, nobody, everybody. */
const NOWHERE = ['unspecified', 'broadcast', 'multicast', 'linkLocal', 'loopback', 'reserved'];
const own = (ip) => ip === config.wireguard.gatewayIp;
/** What the devices get when nothing is set (GC_WG_DNS): not always GateControl. */
const byDefault = () => config.wireguard.dns;
const inVpn = (ip) => ipaddr.IPv4.parse(ip).match(ipaddr.IPv4.parseCIDR(config.wireguard.subnet));
const deviceAt = (ip) => getDb().prepare('SELECT id, user_id, allowed_ips FROM peers').all().find((p) => String(p.allowed_ips).split(',').some((x) => x.trim().split('/')[0] === ip)) || null;
/** Where a server is: 'own' GateControl itself, 'vpn' a device, 'home' some private network, 'outside'. */
function kindOf(ip) {
  if (own(ip)) return 'own';
  if (!net.isIPv4(ip)) return 'outside';
  if (inVpn(ip)) return 'vpn';
  return ['private', 'carrierGradeNat', 'uniqueLocal'].includes(ipaddr.IPv4.parse(ip).range()) ? 'home' : 'outside';
}
function serverLine(word, ip) {
  const d = kindOf(ip) === 'vpn' ? deviceAt(ip) : null;
  return [word, own(ip) ? { word: 'dns_own', to: ip } : !d && byDefault().includes(ip) ? { word: 'dns_default', to: ip } : d ? { device: names.deviceOf(d.id), rest: ip } : ip, ...(word === 'after' && kindOf(ip) === 'outside' ? ['warn'] : [])];
}
const serverLines = (word, stored) => (stored ? listOf(stored) : byDefault()).map((ip) => serverLine(word, ip));

/** Devices whose app takes them over by itself: without DNS servers of their own, as netTrial.js lets them count. */
const takers = () => getDb().prepare("SELECT id, user_id FROM peers WHERE enabled = 1 AND COALESCE(dns, '') = '' AND COALESCE(peer_type, 'regular') <> 'gateway' AND client_platform IN ('android', 'android-tv', 'windows')").all();
/** Of the devices that take them over, those that ask the DNS protection of the VPN until now and would not with these servers. */
function leaving(before, after, devices) {
  const child = require('../../../childProtection');
  // it did not hold before either: nothing is lost
  if (child.asksUs(after) || !child.asksUs(before)) return null;
  const p = child.protectedAmong(devices.map((d) => d.id));
  return p && p.devices ? p : null;
}

module.exports = {
  'network.dns': {
    route: 'PUT /settings/dns', area: 'server', effect: 'change', trial: 'vpn_dns',
    de: 'DNS-Server für alle Geräte ändern', en: 'Change the DNS servers for all devices',
    params: { servers: { type: 'text', max: 100, say: 'Up to three IPv4 addresses, separated by commas; empty: GateControl itself. for_nobody: no device would take them over; the person has to look at „DNS-Server für Peers“ in the settings. Taken over by the GateControl apps for Android, TV and Windows; every other device, and one with DNS servers of its own, keeps what it has' } },
    clean(p, ctx) {
      const list = listOf(p.servers);
      if (!(ctx && ctx.undo) && (list.length > 3 || new Set(list).size !== list.length || list.some((x) => !net.isIPv4(x) || NOWHERE.includes(ipaddr.IPv4.parse(x).range())))) throw no('servers', 'invalid');
      return { servers: list.join(',') };
    },
    state: () => ({ servers: settings().get('custom_dns') || '' }),
    plan(p, now, ctx) {
      if (listOf(now.servers).join(',') === p.servers) throw new McpError('no_change');
      const devices = takers();
      const n = devices.length;
      // nothing would happen, and nobody could say that it works
      if (!n) throw ctx.undo ? new McpError('undo_for_nobody') : no('servers', 'for_nobody');
      const later = require('../../../peerDns').waiting().length;
      // what the devices get, also when that is the default of this server
      const list = p.servers ? listOf(p.servers) : byDefault();
      const lost = leaving(now.servers ? listOf(now.servers) : byDefault(), list, devices);
      const by = (kind) => list.filter((ip) => kindOf(ip) === kind);
      const at = new Map(by('vpn').map((ip) => [ip, deviceAt(ip)]));
      const pc = by('vpn').find((ip) => at.get(ip) && at.get(ip).id === ctx.access.peer_id);
      // a device of somebody else, or of nobody: who looks at what goes through it is not known
      const others = by('vpn').filter((ip) => ip !== pc && at.get(ip) && (at.get(ip).user_id === null || at.get(ip).user_id !== ctx.access.owner_user_id));
      return {
        target: 'setting:vpn_dns', did: ['dns_changed', { to: list.join(', ') }],
        lines: [...serverLines('before', now.servers), ...serverLines('after', p.servers), ['taken_by', { word: n === 1 ? 'devices_1' : 'devices_n', n }], ['for_whom', { word: 'dns_takers' }]],
        warnings: [...(devices.some((d) => d.user_id !== null && d.user_id === ctx.access.owner_user_id) ? [] : ['dns_only_others']), ...(lost ? [['dns_unprotected', { n: lost.devices, kids: lost.children }]] : []), ...(later ? [[later === 1 ? 'dns_later_1' : 'dns_later_n', { n: later }]] : []), ...by('outside').map((ip) => ['dns_sees', { server: ip }]), ...others.map((ip) => ['dns_sees', { server: `${names.deviceOf(at.get(ip).id).name} (${ip})` }]), ...(pc ? [['dns_sees_claude', { server: pc }]] : []),
          ...by('vpn').filter((ip) => !at.get(ip)).map((ip) => ['dns_nobody', { server: ip }]), ...by('home').map((ip) => ['dns_home', { server: ip }]), ...(list.some((ip) => !own(ip)) ? ['dns_names_gone'] : []), 'dns_back'],
        undo: { function: 'network.dns', params: { servers: now.servers } },
      };
    },
    reached: (p, now) => now.servers === p.servers,
    call: (p) => ({ body: { dns: p.servers } }),
    out: () => ({ changed: true }),
  },
};
