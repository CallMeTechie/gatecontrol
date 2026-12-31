'use strict';

// The network of the VPN itself. A change here can cut the way to GateControl: it runs on trial (docs/feature-net-trial.md)
// and goes back after three minutes unless the person says „Passt so“ from a device that works with it already. What a trial
// does not show stands on the page before: who sees what the devices look up, and what goes past the VPN afterwards.

const net = require('node:net');
const ipaddr = require('ipaddr.js');
const { getDb } = require('../../../../db/connection');
const config = require('../../../../../config/default');
const { McpError } = require('../../errors');
const names = require('../../names');
const plain = require('../../plain');

const settings = () => require('../../../settings');
const no = (field, reason) => new McpError('params', { field, reason });
const listOf = (text) => String(text || '').split(',').map((x) => x.trim()).filter(Boolean);

// ─── DNS servers ───

/** Never an answer for a device: itself, nobody, everybody. */
const NOWHERE = ['unspecified', 'broadcast', 'multicast', 'linkLocal', 'loopback', 'reserved'];
const own = (ip) => ip === config.wireguard.gatewayIp || config.wireguard.dns.includes(ip);
const inVpn = (ip) => ipaddr.IPv4.parse(ip).match(ipaddr.IPv4.parseCIDR(config.wireguard.subnet));
const deviceAt = (ip) => getDb().prepare('SELECT id, allowed_ips FROM peers').all().find((p) => String(p.allowed_ips).split(',').some((x) => x.trim().split('/')[0] === ip)) || null;
/** Where a server is: 'own' GateControl itself, 'vpn' a device, 'home' some private network, 'outside'. */
function kindOf(ip) {
  if (own(ip)) return 'own';
  if (!net.isIPv4(ip)) return 'outside';
  if (inVpn(ip)) return 'vpn';
  return ['private', 'carrierGradeNat', 'uniqueLocal'].includes(ipaddr.IPv4.parse(ip).range()) ? 'home' : 'outside';
}
function serverLine(word, ip) {
  const d = kindOf(ip) === 'vpn' ? deviceAt(ip) : null;
  return [word, own(ip) ? { word: 'dns_own', to: ip } : d ? { device: names.deviceOf(d.id), rest: ip } : ip, ...(word === 'after' && kindOf(ip) === 'outside' ? ['warn'] : [])];
}
const serverLines = (word, stored) => (stored ? listOf(stored) : config.wireguard.dns).map((ip) => serverLine(word, ip));

// ─── Split tunnel ───
// Only the Android app takes this preset over (GET /client/split-tunnel), and it always adds the network of the VPN and the
// DNS servers to what goes through. Off means: every device as its person has set it.

const NETWORKS_MAX = 50;
const ALL = [[0, 2 ** 32]];
/** [from, to) of a network */
function rangeOf(cidr) { const [ip, bits] = cidr.split('/'); const size = 2 ** (32 - Number(bits)); const n = ip.split('.').reduce((s, x) => s * 256 + Number(x), 0); const from = Math.floor(n / size) * size; return [from, from + size]; }
function merged(ranges) {
  const out = [];
  for (const [a, b] of [...ranges].sort((x, y) => x[0] - y[0])) { const last = out.at(-1); if (last && a <= last[1]) last[1] = Math.max(last[1], b); else out.push([a, b]); }
  return out;
}
/** What of `a` is not in `b`. */
function without(a, b) {
  let rest = merged(a);
  for (const [f, t] of merged(b)) rest = rest.flatMap(([x, y]) => (t <= x || f >= y ? [[x, y]] : [[x, Math.max(x, f)], [Math.min(y, t), y]].filter(([p, q]) => p < q)));
  return rest;
}
const covers = (a, b) => without(b, a).length === 0;
/** What goes through the VPN. */
const through = (s) => { const list = s.networks.filter((n) => /^[\d.]+\/\d+$/.test(n.cidr)).map((n) => rangeOf(n.cidr)); return s.mode === 'include' ? merged(list) : s.mode === 'exclude' ? without(ALL, list) : ALL; };

function split() {
  let v = null;
  try { v = JSON.parse(settings().get('split_tunnel_preset', '{}')); } catch { v = null; }
  const { mode = 'off', networks = [], locked = false } = v || {};
  return { mode, networks: (Array.isArray(networks) ? networks : []).map((n) => ({ cidr: String((n && n.cidr) || ''), label: String((n && n.label) || '') })), locked: !!locked };
}
/** "192.168.1.0/24 Zuhause, 10.0.0.0/8" */
const written = (networks) => networks.map((n) => [n.cidr, n.label].filter(Boolean).join(' ')).join(', ');
function networksIn(text, undo = false) {
  const out = listOf(text).map((x) => { const [cidr, ...label] = x.split(/\s+/); return { cidr, label: label.join(' ') }; });
  if (out.length > NETWORKS_MAX || out.some((n) => { const [ip, bits, more] = n.cidr.split('/'); return more !== undefined || !net.isIPv4(ip) || !/^(?:\d|[12]\d|3[0-2])$/.test(bits || '') || n.label.length > 100; })) throw no('networks', 'invalid');
  // back means exactly what a person had written
  if (undo) return out;
  // a name must not pass for a network of its own
  if (out.some((n) => names.looksLikeAddress(n.label) || /\/\d/.test(n.label))) throw no('networks', 'looks_like_address');
  return out.map((n) => { const [from] = rangeOf(n.cidr); return { ...n, cidr: `${[24, 16, 8, 0].map((s) => Math.floor(from / 2 ** s) % 256).join('.')}/${n.cidr.split('/')[1]}` }; });
}
const networkText = (n) => (n.label ? `${n.cidr} (${n.label})` : n.cidr);
const linesOf = (s, which) => [[`${which}_mode`, { word: `split_${s.mode}` }], ...(s.mode === 'off' ? [] : [...s.networks.map((n) => [`${which}_network`, networkText(n)]), [`${which}_locked`, { word: s.locked ? 'yes' : 'no' }]])];
/** What the change means, by what goes through the VPN before and after. */
function meaning(now, next) {
  const [before, after] = [through(now), through(next)];
  const less = without(before, after);
  const all = next.mode === 'exclude' && !after.length;
  const only = next.mode === 'include' && !covers(after, ALL);
  // networks somebody named that went through until now
  const gone = now.mode === 'include' && next.mode !== 'off' ? now.networks.filter((n) => /^[\d.]+\/\d+$/.test(n.cidr) && without([rangeOf(n.cidr)], after).length) : [];
  return {
    lines: gone.map((n) => ['leaves_vpn', networkText(n), 'warn']),
    warnings: [...(all ? ['split_all_past'] : []), ...(only && less.length ? ['split_only_these'] : []), ...(!all && !only && less.length ? ['split_these_past'] : []), ...(next.mode === 'off' ? ['split_own_choice'] : []), ...(now.locked && now.mode !== 'off' && (next.mode === 'off' || !next.locked) ? ['split_unlocked'] : [])],
  };
}

module.exports = {
  'network.dns': {
    route: 'PUT /settings/dns', area: 'server', effect: 'change', trial: 'vpn_dns',
    de: 'DNS-Server für alle Geräte ändern', en: 'Change the DNS servers for all devices',
    params: { servers: { type: 'text', max: 100, say: 'Up to three IPv4 addresses, separated by commas; empty: GateControl itself. Devices with DNS servers of their own keep them' } },
    clean(p, ctx) {
      const list = listOf(p.servers);
      if (!(ctx && ctx.undo) && (list.length > 3 || new Set(list).size !== list.length || list.some((x) => !net.isIPv4(x) || NOWHERE.includes(ipaddr.IPv4.parse(x).range())))) throw no('servers', 'invalid');
      return { servers: list.join(',') };
    },
    state: () => ({ servers: settings().get('custom_dns') || '' }),
    plan(p, now, ctx) {
      if (listOf(now.servers).join(',') === p.servers) throw new McpError('no_change');
      const list = listOf(p.servers);
      const pc = list.find((ip) => { const d = kindOf(ip) === 'vpn' ? deviceAt(ip) : null; return d && d.id === ctx.access.peer_id; });
      return {
        target: 'setting:vpn_dns', did: ['dns_changed', { to: (list.length ? list : config.wireguard.dns).join(', ') }],
        lines: [...serverLines('before', now.servers), ...serverLines('after', p.servers)],
        warnings: [...list.filter((ip) => kindOf(ip) === 'outside').map((ip) => ['dns_sees', { server: ip }]), ...(pc ? [['dns_sees_claude', { server: pc }]] : []),
          ...list.filter((ip) => kindOf(ip) === 'vpn' && !deviceAt(ip)).map((ip) => ['dns_nobody', { server: ip }]), ...list.filter((ip) => kindOf(ip) === 'home').map((ip) => ['dns_home', { server: ip }]), ...(list.some((ip) => !own(ip)) ? ['dns_names_gone'] : [])],
        undo: { function: 'network.dns', params: { servers: now.servers } },
      };
    },
    reached: (p, now) => now.servers === p.servers,
    call: (p) => ({ body: { dns: p.servers } }),
    out: () => ({ changed: true }),
  },
  'network.split_tunnel': {
    route: 'PUT /settings/split-tunnel', area: 'server', effect: 'change', trial: 'split_tunnel',
    de: 'Getrennten Tunnel der Android-Geräte ändern (Split-Tunnel)', en: 'Change the split tunnel of the Android devices',
    params: {
      mode: { type: 'choice', of: ['off', 'exclude', 'include'], say: 'off: every device as its person has set it; exclude: these networks go past the VPN; include: only these networks go through the VPN' },
      networks: { type: 'text', max: 6000, optional: true, say: 'Networks as "192.168.1.0/24 name", separated by commas; needed with exclude and include. The ones there now are in settings.split_tunnel. The network of the VPN itself always goes through it' },
      locked: { type: 'boolean', optional: true, say: 'true: people cannot change it in their app. Without it: as now' },
    },
    clean: (p, ctx) => ({ ...p, ...(p.networks === undefined ? {} : { networks: written(networksIn(p.networks, !!(ctx && ctx.undo))) }) }),
    state: split,
    plan(p, now, ctx) {
      const networks = p.networks === undefined ? now.networks : networksIn(p.networks, !!ctx.undo);
      if (p.mode !== 'off' && !networks.length) throw no('networks', 'missing');
      // the apps keep it in the VPN whatever stands here; written there it would only pass for something that works
      if (p.mode === 'exclude' && !ctx.undo && networks.some((n) => covers([rangeOf(config.wireguard.subnet)], [rangeOf(n.cidr)]))) throw no('networks', 'vpn_itself');
      const next = { mode: p.mode, networks, locked: p.locked === undefined ? now.locked : p.locked };
      if (JSON.stringify(next) === JSON.stringify(now)) throw new McpError('no_change');
      // it has to go back exactly as it stands there
      let back = null;
      try { back = networksIn(written(now.networks), true); } catch { back = null; }
      if (!back || JSON.stringify(back) !== JSON.stringify(now.networks) || plain.has(written(now.networks))) throw no('networks', 'no_way_back');
      const m = meaning(now, next);
      return {
        target: 'setting:split_tunnel', did: ['split_changed', { mode: p.mode }], lines: [...linesOf(now, 'before'), ...linesOf(next, 'after'), ...m.lines, ['for_whom', { word: 'android_only' }]], warnings: m.warnings,
        undo: { function: 'network.split_tunnel', params: { mode: now.mode, networks: written(now.networks), locked: now.locked } },
      };
    },
    reached: (p, now) => now.mode === p.mode && (p.networks === undefined || written(now.networks) === p.networks) && (p.locked === undefined || now.locked === p.locked),
    call: (p, now) => ({ body: { mode: p.mode, networks: p.networks === undefined ? now.networks : networksIn(p.networks, true), locked: p.locked === undefined ? now.locked : p.locked } }),
    out: () => ({ changed: true }),
  },
};
