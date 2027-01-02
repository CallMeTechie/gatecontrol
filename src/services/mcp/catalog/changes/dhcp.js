'use strict';

// Who hands out the addresses at home (docs/feature-home-dhcp.md): the gateway instead of the home router. Prepare, switch on,
// switch off, its range, fixed addresses, and the gateways that stand by. Everything is checked by the service itself before
// somebody is asked. A DNS server of somebody's own is not here, as with the DNS filter: it would see every question.

const { getDb } = require('../../../../db/connection');
const { McpError } = require('../../errors');
const names = require('../../names');
const { GW, no, gateway, is, later, mayKnow, line, homeOf, marks } = require('./homekit');

const service = () => require('../../../homeDhcp');
const telemetry = (id) => { const f = require('../../../gatewayFeatures'); return f.telemetryOf(f.needGateway(id)); };
const FIELD = { range_required: 'range_start', range_outside: 'range_start', range_order: 'range_end', range_empty: 'range_start', self_in_range: 'range_start', router_in_range: 'range_start', exclude_outside: 'keep_free', duplicate_ip: 'address', reservation_outside: 'address', reservation_taken: 'address', reservation_gateway: 'address', reservation_house: 'address', gateway_in_range: 'range_start', house_in_range: 'range_start' };
/** What helps, where the word alone does not say it. */
const HELP = {
  ha_first_offline: 'The gateway that hands out the addresses is offline, and one that stands by does it now. It would stop at once, and nobody would hand out addresses. Wait until the first one is back. If it does not come back, the person gives the address assignment back to the home router (home.dhcp_stop) and sets it up anew on another gateway.',
  gateway_in_range: 'The fixed address of another gateway is in that range. Take another range, or name that address in keep_free.', house_in_range: 'The address of the house failover is in that range. Take another range, or name that address in keep_free.',
};
/** What the service would save for it. Throws params { field, reason: its own word }. */
function after(id, patch, field = null) {
  const s = service();
  const was = s.settingsOf(id);
  try {
    const next = { ...was };
    for (const [k, v] of Object.entries(patch)) next[k] = s.patchField(k, v);
    return s.finalize(id, was, next, patch, telemetry(id));
  } catch (e) { if (!e.code) throw e; throw new McpError('params', { field: field || FIELD[e.code] || 'gateway', reason: e.code, ...(HELP[e.code] ? { say: HELP[e.code] } : {}) }); }
}
const target = (now, piece) => `dhcp:${now.home[0]}:${piece}`;
const at = (g) => { const d = service().settingsOf(g); return { ...gateway(g), home: homeOf(g), stage: d.stage, other: (service().roleHolder(g) || { id: null }).id }; };
/** Devices at home depend on it while it is on: the way through the house as well. */
const houseOn = (g) => { const h = require('../../../homeFailover').houseOf(g); return !!h && h.settings.stage !== 'off'; };
const stage = ({ gateway: g }) => { const d = service().settingsOf(g); return { ...at(g), start: d.rangeStart, end: d.rangeEnd, partners: d.ha ? [d.ha.standby, d.ha.backup].filter(Boolean).map((m) => m.id) : [], house: houseOn(g) }; };
const rangeOf = (d) => (d.rangeStart ? `${d.rangeStart} – ${d.rangeEnd}` : '–');
const HOURS = (say) => ({ type: 'int', min: 1, max: 720, optional: true, say: `Hours ${say} keeps its address` });
const IP = (say) => ({ type: 'text', max: 15, optional: true, say });
const spansOf = (list) => list.map((x) => (x.start === x.end ? x.start : `${x.start}-${x.end}`)).join(', ');
const spans = (text) => text.split(',').map((x) => x.trim()).filter(Boolean).map((x) => { const [start, end = start] = x.split('-').map((y) => y.trim()); return { start, end }; });
const partner = (id) => (id ? { device: names.deviceOf(id) } : { word: 'dhcp_none' });

module.exports = {
  'home.dhcp_settings': later({
    route: 'PUT /gateways/:id/dhcp', partial: true, area: 'home', effect: 'change',
    de: 'Adressvergabe einstellen', en: 'Set up the address assignment',
    params: { gateway: GW, range_start: IP('First address that is handed out'), range_end: IP('Last address that is handed out'), keep_free: { type: 'text', max: 600, optional: true, say: 'All addresses inside that are not handed out, for example "192.168.1.150, 192.168.1.160-192.168.1.165"; empty: none' },
      known_hours: HOURS('a device somebody knows'), new_hours: HOURS('a new device'), dns: { type: 'choice', of: ['auto', 'router'], optional: true, say: 'auto: the DNS filter of the gateway when it is on, else the router. router: always the router' } },
    clean: (p) => { if (Object.keys(p).length < 2) throw no('range_start', 'missing'); return p; },
    state: ({ gateway: g }) => { const d = service().settingsOf(g); return { ...at(g), is: { rangeStart: d.rangeStart, rangeEnd: d.rangeEnd, excludes: d.excludes, leaseKnownH: d.leaseKnownH, leaseNewH: d.leaseNewH, dns: d.dns } }; },
    plan(p, now) {
      is(now);
      const next = after(p.gateway, patchOf(p));
      const was = now.is;
      const turns = (k) => JSON.stringify(next[k]) !== JSON.stringify(was[k]);
      if (!Object.keys(was).some(turns)) throw new McpError('no_change');
      const range = turns('rangeStart') || turns('rangeEnd');
      const filter = require('../../../homeDns').get(p.gateway).enabled;
      // back to DNS servers of their own only the person gets
      const back = !(turns('dns') && was.dns === 'custom');
      return {
        // whoever asks the home router goes past the filter, also when that is off right now
        unprotects: turns('dns') && was.dns === 'auto',
        target: target(now, 'settings'), did: ['dhcp_set', { device: now.name }],
        lines: [line(p.gateway), ...(range ? [['dhcp_range_was', rangeOf(was)], ['dhcp_range_is', rangeOf(next)]] : []), ...(turns('excludes') ? [['dhcp_free', spansOf(next.excludes) || { word: 'dhcp_none' }]] : []),
          ...(turns('leaseKnownH') ? [['dhcp_known_hours', { word: 'n_hours', n: next.leaseKnownH }]] : []), ...(turns('leaseNewH') ? [['dhcp_new_hours', { word: 'n_hours', n: next.leaseNewH }]] : []), ...(turns('dns') ? [['dhcp_dns', { word: `dhcp_dns_${next.dns}` }]] : [])],
        warnings: [...(now.stage === 'on' ? ['dhcp_now'] : ['dhcp_not_on']), ...(range && now.stage === 'on' ? ['dhcp_range_new'] : []), ...(turns('dns') && next.dns === 'router' && filter ? ['dhcp_dns_past_filter'] : []), ...(back ? [] : ['no_way_back'])],
        undo: back ? { function: 'home.dhcp_settings', params: { gateway: p.gateway, ...(range ? { range_start: was.rangeStart, range_end: was.rangeEnd } : {}), ...(turns('excludes') ? { keep_free: spansOf(was.excludes) } : {}), ...(turns('leaseKnownH') ? { known_hours: was.leaseKnownH } : {}), ...(turns('leaseNewH') ? { new_hours: was.leaseNewH } : {}), ...(turns('dns') ? { dns: was.dns } : {}) } } : null,
      };
    },
    reached: (p, now) => Object.entries(patchOf(p)).every(([k, v]) => JSON.stringify(now.is[k]) === JSON.stringify(v)),
    call: (p) => ({ params: { id: p.gateway }, body: patchOf(p) }), out: () => ({ changed: true }),
  }),
  'home.dhcp_fixed': later({
    route: 'PUT /gateways/:id/dhcp', partial: true, area: 'home', effect: 'change', right: 'home',
    de: 'Feste Adresse für ein Gerät im Heimnetz', en: 'Fixed address for a device at home',
    params: { gateway: GW, device: { type: 'id', say: 'Number of the device from home.devices' }, address: IP('The address it always gets; left out: none any more') }, clean: mayKnow,
    state({ gateway: g, device }) {
      const home = homeOf(g);
      const d = getDb().prepare(`SELECT mac, name, hostname, vendor, guest FROM netwatch_devices WHERE id = ? AND peer_id IN (${marks(home)})`).get(device, ...home);
      if (!d) throw new McpError('not_found', { field: 'device' });
      const mac = d.mac.toLowerCase();
      return { ...at(g), mac, label: d.name || null, own: d.hostname || d.vendor || d.mac, guest: d.guest === 1, is: service().settingsOf(g).reservations.find((r) => r.mac === mac) || null };
    },
    plan(p, now) {
      is(now);
      const want = p.address || null;
      if ((now.is ? now.is.ip : null) === want) throw new McpError('no_change');
      after(p.gateway, { reservations: reserved(p, now) }, 'address');
      const holder = want ? require('../../../homeFailover').holderOf(p.gateway, want, now.mac) : null;
      return {
        target: target(now, `fixed:${now.mac}`), claims: want ? [`dhcp-ip:${now.home[0]}:${want}`] : [], did: [want ? 'dhcp_fixed' : 'dhcp_fixed_gone', { device: now.label || now.own }],
        lines: [line(p.gateway), ['device', { device: names.inHome(`lan:${now.mac}`, 'home.rename_device', { label: now.label, own: now.own }) }], ['dhcp_address_was', now.is ? now.is.ip : { word: 'dhcp_any' }], ['dhcp_address_is', want || { word: 'dhcp_any' }],
          ...(holder ? [['dhcp_has_now', { device: names.inHome(`lan:${holder.mac}`, 'home.rename_device', { label: holder.name, own: holder.mac }) }, 'warn']] : [])],
        warnings: [...(holder ? ['dhcp_address_used'] : []), now.stage === 'on' ? 'dhcp_next_time' : 'dhcp_not_on'], undo: { function: 'home.dhcp_fixed', params: { gateway: p.gateway, device: p.device, ...(now.is ? { address: now.is.ip } : {}) } },
      };
    },
    reached: (p, now) => (now.is ? now.is.ip : null) === (p.address || null),
    call: (p, now) => ({ params: { id: p.gateway }, body: { reservations: reserved(p, now) } }), out: () => ({ changed: true }),
  }),
  'home.dhcp_prepare': later({
    route: 'POST /gateways/:id/dhcp/prepare', area: 'home', effect: 'change',
    de: 'Adressvergabe vorbereiten', en: 'Prepare the address assignment', params: { gateway: GW }, state: stage,
    plan(p, now) {
      is(now);
      if (now.stage !== 'off') throw new McpError('no_change');
      after(p.gateway, { stage: 'prepare' });
      return { target: target(now, 'stage'), did: ['dhcp_prepared', { device: now.name }], lines: [line(p.gateway), ['dhcp_range_is', `${now.start} – ${now.end}`]], warnings: ['dhcp_only_checks'], undo: { function: 'home.dhcp_stop', params: { gateway: p.gateway } } };
    },
    reached: (p, now) => now.stage === 'prepare',
    call: (p) => ({ params: { id: p.gateway } }), out: () => ({ prepared: true }),
  }),
  'home.dhcp_start': later({
    route: 'POST /gateways/:id/dhcp/start', area: 'home', effect: 'hard',
    de: 'Adressvergabe einschalten', en: 'Switch on the address assignment', params: { gateway: GW }, state: stage,
    plan(p, now) {
      is(now);
      if (now.stage === 'on') throw new McpError('no_change');
      // the service asks for the others only when it is prepared; two of them may have come together since
      if (now.other !== null) throw no('gateway', 'role_taken');
      after(p.gateway, { stage: 'on' });
      return { target: target(now, 'stage'), single: true, did: ['dhcp_on', { device: now.name }], lines: [line(p.gateway), ['dhcp_range_is', `${now.start} – ${now.end}`]], warnings: ['dhcp_router_off', 'dhcp_depends'], undo: { function: 'home.dhcp_stop', params: { gateway: p.gateway } } };
    },
    reached: (p, now) => now.stage === 'on',
    call: (p) => ({ params: { id: p.gateway } }), out: () => ({ on: true, say: 'The gateway begins as soon as the home router no longer hands out addresses. Look with home.dhcp.' }),
  }),
  'home.dhcp_stop': later({
    route: 'POST /gateways/:id/dhcp/stop', area: 'home', effect: 'hard',
    de: 'Adressvergabe ausschalten', en: 'Switch off the address assignment', params: { gateway: GW }, state: stage,
    plan(p, now) {
      if (now.stage === 'off') throw new McpError('no_change');
      // the devices on the way through the gateways get that way with their address
      if (now.house) throw new McpError('params', { field: 'gateway', reason: 'house_is_on', say: 'Devices go through the gateways (house failover). Switch that off first with home.house_off and wait until it has ended.' });
      const was = now.stage === 'on';
      return {
        target: target(now, 'stage'), single: was, did: ['dhcp_off', { device: now.name }], lines: [line(p.gateway), ...now.partners.map((id) => ['dhcp_partner_ends', { device: names.deviceOf(id) }, 'warn'])],
        warnings: was ? ['dhcp_nobody', 'no_way_back'] : [], undo: was ? null : { function: 'home.dhcp_prepare', params: { gateway: p.gateway } },
      };
    },
    reached: (p, now) => now.stage === 'off',
    call: (p) => ({ params: { id: p.gateway } }), out: () => ({ off: true }),
  }),
  'home.dhcp_partners': later({
    route: 'PUT /gateways/:id/dhcp/ha', area: 'home', effect: 'change',
    de: 'Adressvergabe: Gateways, die einspringen', en: 'Address assignment: gateways that stand by',
    params: { gateway: GW, standby: { type: 'id', optional: true, say: 'Number of the gateway that takes over by itself; left out: nobody' }, backup: { type: 'id', optional: true, say: 'Number of a third gateway that the person can switch in by hand' } },
    state: ({ gateway: g }) => { const h = service().settingsOf(g).ha; return { ...at(g), standby: h ? h.standby.id : null, backup: h && h.backup ? h.backup.id : null }; },
    plan(p, now) {
      is(now);
      const [s, b] = [p.standby ?? null, p.backup ?? null];
      if (s === now.standby && b === now.backup) throw new McpError('no_change');
      for (const [k, id] of [['standby', s], ['backup', b]]) if (id !== null) { try { gateway(id); } catch { throw new McpError('not_found', { field: k }); } }
      after(p.gateway, { ha: { standby: s, backup: b } }, s === null ? 'gateway' : 'standby');
      return {
        target: target(now, 'partners'), did: [s === null ? 'dhcp_alone' : 'dhcp_partners', { device: now.name }],
        lines: [line(p.gateway), ['dhcp_standby_was', partner(now.standby)], ['dhcp_standby_is', partner(s), ...(s === null ? ['warn'] : [])], ...(b === now.backup ? [] : [['dhcp_backup', partner(b)]])],
        warnings: s === null ? ['dhcp_alone_again'] : ['dhcp_partner_copy'], undo: { function: 'home.dhcp_partners', params: { gateway: p.gateway, ...(now.standby ? { standby: now.standby } : {}), ...(now.backup ? { backup: now.backup } : {}) } },
      };
    },
    reached: (p, now) => now.standby === (p.standby ?? null) && now.backup === (p.backup ?? null),
    call: (p) => ({ params: { id: p.gateway }, body: { standby: p.standby ?? null, backup: p.backup ?? null } }), out: () => ({ changed: true }),
  }),
  'home.dhcp_take_over': {
    route: 'POST /gateways/:id/dhcp/ha/activate-backup', area: 'home', effect: 'hard',
    de: 'Adressvergabe: drittes Gateway einspringen lassen', en: 'Address assignment: let the third gateway take over', params: { gateway: { ...GW, say: 'Number of the gateway that handed out the addresses until now' } },
    state: ({ gateway: g }) => { const d = service().settingsOf(g); return { ...at(g), standby: d.ha ? d.ha.standby.id : null, backup: d.ha && d.ha.backup ? d.ha.backup.id : null }; },
    plan(p, now) {
      const d = service().settingsOf(p.gateway);
      if (d.stage === 'off' || !d.ha) throw no('gateway', 'ha_off');
      const st = service().backupState(p.gateway, d);
      if (!st.canActivate) throw no('gateway', `ha_${st.why}`);
      return { target: target(now, 'stage'), claims: [target(now, 'partners')], single: true, did: ['dhcp_taken_over', { device: names.deviceOf(now.backup).name }], lines: [['dhcp_gives_now', partner(now.backup)], ['dhcp_standby_is', partner(p.gateway)], ['dhcp_backup', partner(now.standby)]], warnings: ['dhcp_roles_swap', 'no_way_back'] };
    },
    call: (p) => ({ params: { id: p.gateway } }), out: () => ({ taken_over: true }),
  },
};

function patchOf(p) {
  return { ...(p.range_start === undefined ? {} : { rangeStart: p.range_start }), ...(p.range_end === undefined ? {} : { rangeEnd: p.range_end }), ...(p.keep_free === undefined ? {} : { excludes: spans(p.keep_free) }),
    ...(p.known_hours === undefined ? {} : { leaseKnownH: p.known_hours }), ...(p.new_hours === undefined ? {} : { leaseNewH: p.new_hours }), ...(p.dns === undefined ? {} : { dns: p.dns }) };
}
/** All fixed addresses as they are after it: the endpoint takes the whole list. */
function reserved(p, now) {
  const rest = service().settingsOf(p.gateway).reservations.filter((r) => r.mac !== now.mac);
  return p.address ? [...rest, { mac: now.mac, ip: p.address, name: now.is ? now.is.name : now.label, guest: now.is ? now.is.guest : now.guest }] : rest;
}
