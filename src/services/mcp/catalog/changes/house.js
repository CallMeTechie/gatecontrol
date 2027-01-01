'use strict';

// The way out for chosen devices at home when the line fails (docs/feature-home-failover.md): they go through the gateways, which
// have a backup router. One setting for a home, whatever gateway is named. The service checks it before somebody is asked.

const { getDb } = require('../../../../db/connection');
const { McpError } = require('../../errors');
const names = require('../../names');
const { GW, no, gateway, is, later: laterAt, mayKnow, knows, line, homeOf, marks } = require('./homekit');

const service = () => require('../../../homeFailover');
const later = (e) => laterAt(e, { home: true });
/** Runs it as the service would, without saving; its own word is the reason. */
const checked = (field, fn) => { try { return fn(); } catch (e) { if (!e.code || e instanceof McpError) throw e; throw no(field, e.code); } };
/**
 * These words tell which devices are at home. Without the right to know that, the person is asked as always, and the page says
 * that it cannot work like this; it is refused only then.
 */
const TELLS = { vip_taken: 'house_address_used', device_address: 'house_address_used', guest_device: 'house_guest_inside', device_unknown: 'house_address_used' };
/** → [] or the warning instead of the refusal. Throws params. */
const allowed = (field, ctx, reasons) => {
  const open = reasons.filter((x) => knows(ctx) || !TELLS[x]);
  if (open.length) throw no(field, open[0]);
  return [...new Set(reasons.map((x) => TELLS[x]))];
};
const owned = (g) => { const h = service().houseOf(g); return { owner: h ? h.owner : Number(g), s: h ? h.settings : service().normalizeSettings(null) }; };
const at = (g) => { const { owner, s } = owned(g); const me = gateway(g); return { name: me.name, up: me.on, home: homeOf(g), owner, on: s.stage === 'on', s }; };
const target = (now, piece) => `house:${now.home[0]}:${piece}`;
const MB = (say) => ({ type: 'int', min: 0, max: 1000000, optional: true, say: `${say}; 0: no limit` });
const most = (v) => (v === 0 ? Infinity : v);
const amount = (word, n) => (n === 0 ? { word: 'no_limit' } : { word, n });
const devicesOf = (s) => s.devices.map((d) => ({ mac: d.mac, name: d.name || null, via: d.via }));
const named = (d, word, kind) => [word, { device: names.inHome(`lan:${d.mac}`, 'home.rename_device', { label: d.name, own: d.mac }) }, ...(kind ? [kind] : [])];
const ready = (g, s, ctx) => { const r = service().readiness(g, s, service().homeNet(g)); return allowed('gateway', ctx, r.problems); };
const SETTINGS = ['vip', 'vipB', 'members', 'allowGuests', 'limitMb', 'dayLimitMb', 'rateKbit'];
const settings = (s) => Object.fromEntries(SETTINGS.map((k) => [k, s[k]]));

const switchOf = (g) => { const { s, ...rest } = at(g); return { ...rest, vip: s.vip, members: s.members, devices: devicesOf(s), lb: s.lb === 'on' }; };

module.exports = {
  'home.house_settings': later({
    route: 'PUT /gateways/:id/house', partial: true, area: 'home', effect: 'change',
    de: 'Haus-Ausfallschutz einstellen', en: 'Set up the failover of the house',
    params: { gateway: GW, address: { type: 'text', max: 15, optional: true, say: 'The address at home that the chosen devices use as their router; free and outside what is handed out' }, second_address: { type: 'text', max: 15, optional: true, say: 'A second one, for sharing the load; empty: none' },
      add_gateway: { type: 'id', optional: true, say: 'Number of a gateway that may hold the address' }, remove_gateway: { type: 'id', optional: true, say: 'Number of a gateway that no longer does' }, guests: { type: 'boolean', optional: true, say: 'true: devices of guests may be chosen as well' },
      month_mb: MB('Megabytes a month over the backup router'), day_mb: MB('Megabytes a day for each device'), speed_kbit: MB('Most speed for each device in kbit/s') },
    clean: (p) => { if (Object.keys(p).length < 2) throw no('address', 'missing'); return p; },
    state: ({ gateway: g }) => { const { s, ...rest } = at(g); return { ...rest, is: settings(s) }; },
    plan(p, now, ctx) {
      is({ on: now.up });
      const patch = patchOf(p, now.is);
      const was = now.is;
      const turned = Object.keys(patch).filter((k) => JSON.stringify(patch[k]) !== JSON.stringify(was[k]));
      if (!turned.length) throw new McpError('no_change');
      // everything that is wrong, not only the first: else it would show whether something before it was wrong as well
      const found = [];
      checked(FIELD[turned[0]], () => service().planned(p.gateway, patch, Date.now(), found));
      const hidden = allowed(FIELD[turned[0]], ctx, found);
      const t = (k) => turned.includes(k);
      const more = ['limitMb', 'dayLimitMb', 'rateKbit'].some((k) => t(k) && most(patch[k]) > most(was[k]));
      return {
        target: target(now, 'settings'), did: ['house_set', { device: now.name }],
        lines: [line(p.gateway), ...(t('vip') ? [['house_address_was', was.vip || '–'], ['house_address_is', patch.vip || '–']] : []), ...(t('vipB') ? [['house_second', patch.vipB || '–']] : []),
          ...(t('members') ? patch.members.filter((x) => !was.members.includes(x)).map((x) => ['house_gateway_in', { device: names.deviceOf(x) }]) : []), ...(t('members') ? was.members.filter((x) => !patch.members.includes(x)).map((x) => ['house_gateway_out', { device: names.deviceOf(x) }, 'warn']) : []),
          ...(t('allowGuests') ? [['house_guests', { word: patch.allowGuests ? 'switched_on' : 'switched_off' }]] : []), ...(t('limitMb') ? [['house_month', amount('megabytes', patch.limitMb)]] : []), ...(t('dayLimitMb') ? [['house_day', amount('megabytes', patch.dayLimitMb)]] : []), ...(t('rateKbit') ? [['house_speed', amount('kbit', patch.rateKbit)]] : [])],
        warnings: [...hidden, ...(now.on ? ['house_now'] : ['house_not_on']), ...(t('vip') && now.on ? ['house_address_new'] : []), ...(more ? ['house_more_data'] : []), 'house_one'],
        undo: { function: 'home.house_settings', params: { gateway: p.gateway, ...backOf(p, patch, was, turned) } },
      };
    },
    reached: (p, now) => Object.entries(patchOf(p, now.is)).every(([k, v]) => JSON.stringify(now.is[k]) === JSON.stringify(v)),
    call: (p, now) => ({ params: { id: p.gateway }, body: patchOf(p, now.is) }), out: () => ({ changed: true }),
  }),
  'home.house_devices': later({
    route: 'PUT /gateways/:id/house', partial: true, area: 'home', effect: 'change', right: 'personal',
    de: 'Haus-Ausfallschutz: Gerät aufnehmen oder herausnehmen', en: 'Failover of the house: put a device in or take it out',
    params: { gateway: GW, device: { type: 'id', say: 'Number of the device from home.devices' }, on: { type: 'boolean', say: 'true: it goes through the gateways' } }, clean: mayKnow,
    state({ gateway: g, device }) {
      const { s, ...rest } = at(g);
      const d = getDb().prepare(`SELECT mac, name, hostname, vendor FROM netwatch_devices WHERE id = ? AND peer_id IN (${marks(rest.home)})`).get(device, ...rest.home);
      if (!d) throw new McpError('not_found', { field: 'device' });
      return { ...rest, mac: d.mac.toLowerCase(), label: d.name || null, own: d.hostname || d.vendor || d.mac, inside: s.devices.some((x) => x.mac === d.mac.toLowerCase()) };
    },
    plan(p, now) {
      is({ on: now.up });
      if (now.inside === p.on) throw new McpError('no_change');
      checked('device', () => service().planned(p.gateway, { devices: list(p, now) }));
      return {
        target: target(now, `device:${now.mac}`), did: [p.on ? 'house_device_in' : 'house_device_out', { device: now.label || now.own }],
        lines: [line(p.gateway), ['device', { device: names.inHome(`lan:${now.mac}`, 'home.rename_device', { label: now.label, own: now.own }) }]],
        warnings: [...(now.on ? ['dhcp_next_time'] : ['house_not_on']), ...(p.on ? ['house_more_data'] : ['house_device_without'])], undo: { function: 'home.house_devices', params: { gateway: p.gateway, device: p.device, on: now.inside } },
      };
    },
    reached: (p, now) => now.inside === p.on,
    call: (p, now) => ({ params: { id: p.gateway }, body: { devices: list(p, now) } }), out: () => ({ changed: true }),
  }),
  'home.house_on': later({
    route: 'POST /gateways/:id/house/enable', area: 'home', effect: 'hard',
    de: 'Haus-Ausfallschutz einschalten', en: 'Switch on the failover of the house', params: { gateway: GW }, state: ({ gateway: g }) => switchOf(g),
    plan(p, now, ctx) {
      is({ on: now.up });
      if (now.on) throw new McpError('no_change');
      const hidden = ready(p.gateway, owned(p.gateway).s, ctx);
      return { target: target(now, 'on'), single: true, did: ['house_on', { device: now.name }], lines: [line(p.gateway), ['house_address_is', now.vip], ...now.members.map((x) => ['house_gateway_in', { device: names.deviceOf(x) }]), ...now.devices.map((d) => named(d, 'house_device'))], warnings: [...hidden, 'house_way', 'house_more_data', 'house_one'], undo: { function: 'home.house_off', params: { gateway: p.gateway } } };
    },
    reached: (p, now) => now.on,
    call: (p) => ({ params: { id: p.gateway } }), out: () => ({ on: true }),
  }),
  'home.house_off': later({
    route: 'POST /gateways/:id/house/disable', area: 'home', effect: 'hard',
    de: 'Haus-Ausfallschutz ausschalten', en: 'Switch off the failover of the house', params: { gateway: GW, at_once: { type: 'boolean', optional: true, say: 'true: without waiting until every device has its old way back' } }, state: ({ gateway: g }) => switchOf(g),
    plan(p, now) {
      const stage = owned(p.gateway).s.stage;
      if (stage === 'off' || (stage === 'drain' && !p.at_once)) throw new McpError('no_change');
      return { target: target(now, 'on'), single: true, did: ['house_off', { device: now.name }], lines: [line(p.gateway), ...now.devices.map((d) => named(d, 'house_device_out', p.at_once ? 'warn' : null))], warnings: [p.at_once ? 'house_off_at_once' : 'house_off_slow', 'house_device_without', ...(now.lb ? ['house_share_ends'] : [])],
        undo: now.on && !(now.lb && p.at_once) ? { function: 'home.house_on', params: { gateway: p.gateway } } : null };
    },
    reached: (p, now) => !now.on,
    call: (p) => ({ params: { id: p.gateway }, body: { now: p.at_once === true } }), out: () => ({ off: true }),
  }),
  'home.house_share_on': later({
    route: 'POST /gateways/:id/house/lb/enable', area: 'home', effect: 'change',
    de: 'Haus-Ausfallschutz: Last auf zwei Gateways verteilen', en: 'Failover of the house: share the load between two gateways', params: { gateway: GW }, state: ({ gateway: g }) => switchOf(g),
    plan(p, now, ctx) {
      is({ on: now.up });
      if (now.lb) throw new McpError('no_change');
      const { s } = owned(p.gateway);
      const r = service().lbReadiness(p.gateway, s, service().homeNet(p.gateway));
      const hidden = allowed('gateway', ctx, r.problems);
      return { target: target(now, 'on'), single: true, did: ['house_share_on', { device: now.name }], lines: [line(p.gateway), ['house_second', s.vipB], ...now.members.slice(0, 2).map((x) => ['house_gateway_in', { device: names.deviceOf(x) }])], warnings: [...hidden, 'dhcp_next_time'], undo: { function: 'home.house_share_off', params: { gateway: p.gateway } } };
    },
    reached: (p, now) => now.lb,
    call: (p) => ({ params: { id: p.gateway } }), out: () => ({ on: true }),
  }),
  'home.house_share_off': later({
    route: 'POST /gateways/:id/house/lb/disable', area: 'home', effect: 'change',
    de: 'Haus-Ausfallschutz: Last nicht mehr verteilen', en: 'Failover of the house: no longer share the load', params: { gateway: GW, at_once: { type: 'boolean', optional: true, say: 'true: without waiting for the devices' } }, state: ({ gateway: g }) => switchOf(g),
    plan(p, now) {
      const { s } = owned(p.gateway);
      if (s.lb === 'off' || (s.lb === 'drain' && !p.at_once)) throw new McpError('no_change');
      return { target: target(now, 'on'), single: true, did: ['house_share_off', { device: now.name }], lines: [line(p.gateway), ['house_second', s.vipB]], warnings: [p.at_once ? 'house_off_at_once' : 'dhcp_next_time'], undo: now.lb ? { function: 'home.house_share_on', params: { gateway: p.gateway } } : null };
    },
    reached: (p, now) => !now.lb,
    call: (p) => ({ params: { id: p.gateway }, body: { now: p.at_once === true } }), out: () => ({ off: true }),
  }),
};

const KEY = { vip: 'address', vipB: 'second_address', allowGuests: 'guests', limitMb: 'month_mb', dayLimitMb: 'day_mb', rateKbit: 'speed_kbit' };
const FIELD = { ...KEY, members: 'add_gateway' };
function patchOf(p, was) {
  const out = Object.fromEntries(Object.entries(KEY).filter(([, k]) => p[k] !== undefined).map(([k, x]) => [k, p[x]]));
  if (p.add_gateway !== undefined || p.remove_gateway !== undefined) {
    if (p.add_gateway === p.remove_gateway) throw no('add_gateway', 'twice');
    const rest = was.members.filter((x) => x !== p.remove_gateway);
    out.members = p.add_gateway === undefined || rest.includes(p.add_gateway) ? rest : [...rest, p.add_gateway];
  }
  return out;
}
function backOf(p, patch, was, turned) {
  const out = Object.fromEntries(turned.filter((k) => k !== 'members').map((k) => [KEY[k], was[k]]));
  if (turned.includes('members')) {
    const [inn, gone] = [patch.members.find((x) => !was.members.includes(x)), was.members.find((x) => !patch.members.includes(x))];
    if (inn !== undefined) out.remove_gateway = inn;
    if (gone !== undefined) out.add_gateway = gone;
  }
  return out;
}
/** Every chosen device after it: the endpoint takes the whole list. */
const list = (p, now) => { const rest = owned(p.gateway).s.devices.map((d) => d.mac).filter((m) => m !== now.mac); return p.on ? [...rest, now.mac] : rest; };
