'use strict';

// The Wi-Fi guard of a home (docs/feature-wlan-guard.md): it watches whether chosen devices fall out of the Wi-Fi all at once.
// It only watches: nothing here can cut anybody off. Which of the radio networks are their own the person says in GateControl.

const { getDb } = require('../../../../db/connection');
const { McpError } = require('../../errors');
const names = require('../../names');
const { GW, no, gateway, is, later, mayKnow, line, homeOf, marks } = require('./homekit');

const service = () => require('../../../wlanGuard');
const settings = (g) => require('../../../gatewayFeatures').get(g).wlanguard;
const MOST = 16;
const can = (g, what) => { const t = service().gatewayTelemetry(g); return !Object.keys(t).length || (Array.isArray(t.capabilities) && t.capabilities.includes(what)); };

module.exports = {
  'home.wlan_guard_switch': later({
    route: 'PUT /gateways/:id/wlan', partial: true, area: 'home', effect: 'change',
    de: 'WLAN-Wächter ein- oder ausschalten', en: 'Switch the Wi-Fi guard on or off',
    params: { gateway: GW, on: { type: 'boolean', optional: true, say: 'true: on' }, alarm_from: { type: 'int', min: 1, max: MOST, optional: true, say: 'So many of the watched devices have to be gone for an alarm' } },
    clean: (p) => { if (p.on === undefined && p.alarm_from === undefined) throw no('on', 'missing'); return p; },
    state({ gateway: g }) { const s = settings(g); const me = gateway(g); return { name: me.name, switched: s.enabled, from: s.minDown, gatewayOn: me.on, others: homeOf(g).filter((x) => x !== g && settings(x).enabled) }; },
    plan(p, now, ctx) {
      is({ on: now.gatewayOn });
      const on = p.on ?? now.switched;
      const from = p.alarm_from ?? now.from;
      if (on === now.switched && from === now.from) throw new McpError('no_change');
      if (p.on && !ctx.undo && !can(p.gateway, 'wlanguard')) throw no('gateway', 'gateway_too_old');
      const turns = on !== now.switched;
      // one watches for a home: the service switches the other one off
      const others = turns && on ? now.others : [];
      const back = !others.length && (from === now.from || Number.isInteger(now.from));
      return {
        target: `wlanguard:${homeOf(p.gateway)[0]}`, did: [turns ? (on ? 'wlan_on' : 'wlan_off') : 'wlan_set', { device: now.name }],
        lines: [line(p.gateway), ...(from === now.from ? [] : [['wlan_from', { word: 'n_devices', n: from }]]), ...others.map((x) => ['wlan_other_off', { device: names.deviceOf(x) }, 'warn'])],
        warnings: [...(turns && !on ? ['wlan_no_alarm'] : []), ...(back ? [] : ['no_way_back'])],
        undo: back ? { function: 'home.wlan_guard_switch', params: { gateway: p.gateway, ...(turns ? { on: now.switched } : {}), ...(from === now.from ? {} : { alarm_from: now.from }) } } : null,
      };
    },
    reached: (p, now) => (p.on === undefined || now.switched === p.on) && (p.alarm_from === undefined || now.from === p.alarm_from),
    call: (p) => ({ params: { id: p.gateway }, body: { ...(p.on === undefined ? {} : { enabled: p.on }), ...(p.alarm_from === undefined ? {} : { minDown: p.alarm_from }) } }), out: () => ({ changed: true }),
  }),
  'home.wlan_guard_device': later({
    route: 'PUT /gateways/:id/wlan', partial: true, area: 'home', effect: 'change', right: 'personal',
    de: 'WLAN-Wächter: Gerät beobachten', en: 'Wi-Fi guard: watch a device', params: { gateway: GW, device: { type: 'id', say: 'Number of the device from home.devices' }, on: { type: 'boolean', say: 'true: it is watched' } }, clean: mayKnow,
    state({ gateway: g, device }) {
      const home = homeOf(g);
      const d = getDb().prepare(`SELECT mac, name, hostname, vendor FROM netwatch_devices WHERE id = ? AND peer_id IN (${marks(home)})`).get(device, ...home);
      if (!d) throw new McpError('not_found', { field: 'device' });
      const mac = d.mac.toLowerCase();
      return { ...gateway(g), mac, label: d.name || null, own: d.hostname || d.vendor || d.mac, watched: settings(g).devices.find((x) => x.mac === mac) || null };
    },
    plan(p, now) {
      is(now);
      if (!!now.watched === p.on) throw new McpError('no_change');
      if (p.on && settings(p.gateway).devices.length >= MOST) throw no('device', 'too_many');
      // put back it would be learned anew: what it has learned is gone
      return { target: `wlanguard:${p.gateway}:${now.mac}`, did: [p.on ? 'wlan_device_in' : 'wlan_device_out', { device: now.label || now.own }], lines: [line(p.gateway), ['device', { device: names.inHome(`lan:${now.mac}`, 'home.rename_device', { label: now.label, own: now.own }) }]], warnings: p.on ? ['wlan_learns'] : ['no_way_back'],
        undo: p.on ? { function: 'home.wlan_guard_device', params: { gateway: p.gateway, device: p.device, on: false } } : null };
    },
    reached: (p, now) => !!now.watched === p.on,
    call: (p, now) => { const rest = settings(p.gateway).devices.filter((x) => x.mac !== now.mac).map(({ mac, tolerance }) => ({ mac, tolerance })); return { params: { id: p.gateway }, body: { devices: p.on ? [...rest, { mac: now.mac }] : rest } }; }, out: () => ({ changed: true }),
  }),
  'home.wlan_sensor': later({
    route: 'PUT /gateways/:id/wlan', partial: true, area: 'home', effect: 'change',
    de: 'WLAN-Wächter: Funksensor einstellen', en: 'Wi-Fi guard: set up the radio sensor',
    params: { gateway: { ...GW, say: 'Number of the gateway with the radio stick' }, on: { type: 'boolean', optional: true, say: 'true: on' }, sensitivity: { type: 'choice', of: ['low', 'medium', 'high'], optional: true, say: 'How easily it gives an alarm' }, channel: { type: 'int', min: 0, max: 177, optional: true, say: 'A fixed channel; 0: it follows the Wi-Fi' } },
    clean: (p) => { if (Object.keys(p).length < 2) throw no('on', 'missing'); return p; },
    state: ({ gateway: g }) => { const s = settings(g).sensor; return { ...gateway(g), is: { enabled: s.enabled, sensitivity: s.sensitivity, channel: s.channel } }; },
    plan(p, now, ctx) {
      is(now);
      const patch = sensorOf(p);
      const turned = Object.keys(patch).filter((k) => patch[k] !== now.is[k]);
      if (!turned.length) throw new McpError('no_change');
      if (p.on && !ctx.undo && !can(p.gateway, 'wlanguard-sensor')) throw no('gateway', 'gateway_too_old');
      try { service().patchField('sensor', patch, settings(p.gateway)); } catch (e) { if (!e.code) throw e; throw no('channel', 'invalid'); }
      const t = (k) => turned.includes(k);
      return {
        target: `wlansensor:${p.gateway}`, did: ['wlan_sensor', { device: now.name }],
        lines: [line(p.gateway), ...(t('enabled') ? [['wlan_sensor', { word: patch.enabled ? 'switched_on' : 'switched_off' }]] : []), ...(t('sensitivity') ? [['wlan_sensitivity', { word: `wlan_${patch.sensitivity}` }]] : []), ...(t('channel') ? [['wlan_channel', patch.channel === 'follow' ? { word: 'wlan_follow' } : String(patch.channel)]] : [])],
        warnings: t('enabled') && !patch.enabled ? ['wlan_no_radio'] : [],
        undo: { function: 'home.wlan_sensor', params: { gateway: p.gateway, ...(t('enabled') ? { on: now.is.enabled } : {}), ...(t('sensitivity') ? { sensitivity: now.is.sensitivity } : {}), ...(t('channel') ? { channel: now.is.channel === 'follow' ? 0 : now.is.channel } : {}) } },
      };
    },
    reached: (p, now) => Object.entries(sensorOf(p)).every(([k, v]) => now.is[k] === v),
    call: (p) => ({ params: { id: p.gateway }, body: { sensor: sensorOf(p) } }), out: () => ({ changed: true }),
  }),
};
function sensorOf(p) { return { ...(p.on === undefined ? {} : { enabled: p.on }), ...(p.sensitivity === undefined ? {} : { sensitivity: p.sensitivity }), ...(p.channel === undefined ? {} : { channel: p.channel === 0 ? 'follow' : p.channel }) }; }
