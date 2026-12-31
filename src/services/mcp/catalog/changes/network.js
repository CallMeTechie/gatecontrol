'use strict';

// The network of the VPN itself. A change here can cut the way to GateControl: it runs on trial (docs/feature-net-trial.md)
// and goes back after three minutes unless the person says „Passt so“ from a device that works with it already.

const net = require('node:net');
const config = require('../../../../../config/default');
const { McpError } = require('../../errors');
const plain = require('../../plain');

const settings = () => require('../../../settings');
const no = (field, reason) => new McpError('params', { field, reason });
const NETWORKS_MAX = 50;

const listOf = (text) => String(text || '').split(',').map((x) => x.trim()).filter(Boolean);
/** What the devices get: the ones somebody entered, or GateControl itself. */
const servers = (stored) => (stored ? listOf(stored).join(', ') : { word: 'dns_own', to: config.wireguard.dns.join(', ') });

function split() {
  let v = null;
  try { v = JSON.parse(settings().get('split_tunnel_preset', '{}')); } catch { v = null; }
  const { mode = 'off', networks = [], locked = false } = v || {};
  return { mode, networks: (Array.isArray(networks) ? networks : []).map((n) => ({ cidr: String((n && n.cidr) || ''), label: String((n && n.label) || '') })), locked: !!locked };
}
/** "192.168.1.0/24 Zuhause, 10.0.0.0/8" */
const written = (networks) => networks.map((n) => [n.cidr, n.label].filter(Boolean).join(' ')).join(', ');
function networksIn(text) {
  const out = listOf(text).map((x) => { const [cidr, ...label] = x.split(/\s+/); return { cidr, label: label.join(' ') }; });
  if (out.length > NETWORKS_MAX || out.some((n) => { const [ip, bits, more] = n.cidr.split('/'); return more !== undefined || !net.isIPv4(ip) || !/^(?:\d|[12]\d|3[0-2])$/.test(bits || '') || n.label.length > 100; })) throw no('networks', 'invalid');
  return out;
}
const linesOf = (s, which) => [[`${which}_mode`, { word: `split_${s.mode}` }], ...(s.mode === 'off' ? [] : s.networks.map((n) => [`${which}_network`, [n.cidr, n.label].filter(Boolean).join(' ')])), [`${which}_locked`, { word: s.locked ? 'yes' : 'no' }]];

module.exports = {
  'network.dns': {
    route: 'PUT /settings/dns', area: 'server', effect: 'change', trial: 'vpn_dns',
    de: 'DNS-Server für alle Geräte ändern', en: 'Change the DNS servers for all devices',
    params: { servers: { type: 'text', max: 100, say: 'Up to three IPv4 addresses, separated by commas; empty: GateControl itself. Devices with DNS servers of their own keep them' } },
    clean(p, ctx) {
      const list = listOf(p.servers);
      if (!(ctx && ctx.undo) && (list.length > 3 || new Set(list).size !== list.length || list.some((x) => !net.isIPv4(x)))) throw no('servers', 'invalid');
      return { servers: list.join(',') };
    },
    state: () => ({ servers: settings().get('custom_dns') || '' }),
    plan(p, now) {
      if (listOf(now.servers).join(',') === p.servers) throw new McpError('no_change');
      const own = listOf(p.servers).some((x) => x === config.wireguard.gatewayIp);
      return {
        target: 'setting:vpn_dns', did: ['dns_changed', { to: p.servers ? listOf(p.servers).join(', ') : config.wireguard.dns.join(', ') }],
        lines: [['before', servers(now.servers)], ['after', servers(p.servers)]],
        warnings: p.servers && !own ? ['dns_names_gone'] : [],
        undo: { function: 'network.dns', params: { servers: now.servers } },
      };
    },
    reached: (p, now) => now.servers === p.servers,
    call: (p) => ({ body: { dns: p.servers } }),
    out: () => ({ changed: true }),
  },
  'network.split_tunnel': {
    route: 'PUT /settings/split-tunnel', area: 'server', effect: 'change', trial: 'split_tunnel',
    de: 'Getrennten Tunnel für alle Geräte ändern (Split-Tunnel)', en: 'Change the split tunnel for all devices',
    params: {
      mode: { type: 'choice', of: ['off', 'exclude', 'include'], say: 'off: everything as each device has it; exclude: these networks go past the VPN; include: only these networks go through the VPN' },
      networks: { type: 'text', max: 6000, optional: true, say: 'Networks as "192.168.1.0/24 name", separated by commas; needed with exclude and include. The ones there now are in settings.split_tunnel' },
      locked: { type: 'boolean', optional: true, say: 'true: people cannot change it in their app. Without it: as now' },
    },
    clean: (p) => ({ ...p, ...(p.networks === undefined ? {} : { networks: written(networksIn(p.networks)) }) }),
    state: split,
    plan(p, now) {
      const networks = p.networks === undefined ? now.networks : networksIn(p.networks);
      if (p.mode !== 'off' && !networks.length) throw no('networks', 'missing');
      const next = { mode: p.mode, networks, locked: p.locked === undefined ? now.locked : p.locked };
      if (JSON.stringify(next) === JSON.stringify(now)) throw new McpError('no_change');
      // it has to go back exactly as it stands there
      let back = null;
      try { back = networksIn(written(now.networks)); } catch { back = null; }
      if (!back || JSON.stringify(back) !== JSON.stringify(now.networks) || plain.has(written(now.networks))) throw no('networks', 'no_way_back');
      return {
        target: 'setting:split_tunnel', did: ['split_changed', { mode: p.mode }], lines: [...linesOf(now, 'before'), ...linesOf(next, 'after')],
        warnings: p.mode === 'include' && now.mode !== 'include' ? ['split_only_these'] : [],
        undo: { function: 'network.split_tunnel', params: { mode: now.mode, networks: written(now.networks), locked: now.locked } },
      };
    },
    reached: (p, now) => now.mode === p.mode && (p.networks === undefined || written(now.networks) === p.networks) && (p.locked === undefined || now.locked === p.locked),
    call: (p, now) => ({ body: { mode: p.mode, networks: p.networks === undefined ? now.networks : networksIn(p.networks), locked: p.locked === undefined ? now.locked : p.locked } }),
    out: () => ({ changed: true }),
  },
};
