'use strict';

// The home network behind a gateway, everyday things (docs/feature-mcp.md „Heimnetz (F4)“): names, measuring, the radio, the
// cache. A search or a measurement answers only that it began, or numbers: who is at home is read elsewhere, with its own switch.

const { getDb } = require('../../../../db/connection');
const { McpError } = require('../../errors');
const names = require('../../names');
const plain = require('../../plain');

const GW = { type: 'id', say: 'Number of the gateway (peer_id) from gateways.list' };
const IEEE = /^(?:0x)?[0-9a-f]{16}$|^[0-9a-f]{2}(?::[0-9a-f]{2}){7}$/;
const MAC = /^[0-9A-F]{2}(?::[0-9A-F]{2}){5}$/;
const no = (field, reason) => new McpError('params', { field, reason });

function gateway(id) {
  const g = getDb().prepare("SELECT p.id, p.name, p.enabled FROM peers p JOIN gateway_meta gm ON gm.peer_id = p.id WHERE p.id = ? AND p.peer_type = 'gateway'").get(id);
  if (!g) throw new McpError('not_found', { field: 'gateway' });
  return { name: g.name, on: g.enabled === 1 };
}
const features = (id) => require('../../../gatewayFeatures').get(id);
const is = (g) => { if (!g.on) throw no('gateway', 'off'); };
/** What the gateway itself says it can do. Checked before a person is asked. */
const can = (id, cap) => { const f = require('../../../gatewayFeatures'); const c = f.telemetryOf(f.needGateway(id)).capabilities; return Array.isArray(c) && c.includes('radio') && c.includes(cap); };
const line = (id) => ['gateway', { device: names.deviceOf(id) }];

// ─── Asks the gateway to do something that leaves everything as it is ───

// however many accesses ask, and by a clock that does not jump: function and gateway → when
const began = new Map();
const left = (key, ms) => (began.has(key) ? began.get(key) + ms - performance.now() : 0);
/**
 * route, word, every: seconds between two · alone: why it runs without a question, else it is asked · uses(features): the switch
 * it needs · cap: what the gateway has to know · body · out(answer) · warnings
 */
const ask = (e) => {
  const { word, every, alone, uses, cap, body, warnings, ...rest } = e;
  return {
    area: 'home', effect: 'change', ...(alone ? { always: false, why: alone } : {}), params: { gateway: GW },
    state: ({ gateway: id }) => ({ ...gateway(id), ...(uses ? { ready: !!uses(features(id)) } : {}) }),
    plan({ gateway: id }, now) {
      is(now);
      if (cap && !can(id, cap)) throw no('gateway', 'gateway_too_old');
      if (now.ready === false) throw no('gateway', 'switched_off_there');
      const wait = left(`${word}:${id}`, every * 1000);
      if (wait > 0) throw new McpError('too_soon', { seconds: Math.ceil(wait / 1000) });
      return { target: `peer:${id}`, did: [word, { device: now.name }], lines: [line(id)], warnings: warnings || [] };
    },
    async run({ gateway: id }, now, ctx) { began.set(`${word}:${id}`, performance.now()); return e.out(await ctx.call(e.route, { params: { id }, body: body || {} })); },
    ...rest,
  };
};
const started = (where) => (b) => ({ started: true, ...(b.busy === true ? { was_running: true } : {}), result: where });

// ─── Names ──────────────────────────────────────────────────────────────

const NAME = { type: 'text', optional: true, say: 'New name; without it the one it has by itself' };
const one = (v) => (v === undefined ? null : v.replace(/\s+/g, ' ').trim() || null);
/** As the person gave it: could Claude give it back exactly like this? */
const same = (v, max) => v === null || (v.length <= max && v.isWellFormed() && !plain.has(v) && one(v) === v);
function named(p, now, max) {
  const next = one(p.name);
  if (next === (now.label || null)) throw new McpError('no_change');
  if (next && names.looksLikeAddress(next)) throw no('name', 'like_an_address');
  const back = same(now.label, max);
  return { next, back };
}
/** One device of the home network, on every gateway of this home the same (netwatch.js). */
function device({ gateway: g, device: id }) {
  const at = gateway(g);
  const d = getDb().prepare('SELECT id, mac, ip, vendor, hostname, name, owner_user_id, status, guest FROM netwatch_devices WHERE id = ? AND peer_id = ?').get(id, g);
  if (!d) throw new McpError('not_found', { field: 'device' });
  return { at: at.name, mac: d.mac, label: d.name || null, own: d.hostname || d.vendor || null, owner: d.owner_user_id, status: d.status, guest: d.guest === 1 };
}
function sensor({ gateway: g, sensor: mac }) {
  const at = gateway(g);
  const s = getDb().prepare('SELECT label, adv_name, accepted, encrypted FROM gateway_ble_sensors WHERE peer_id = ? AND mac = ?').get(g, mac);
  if (!s) throw new McpError('not_found', { field: 'sensor' });
  return { at: at.name, label: s.label || null, own: s.adv_name || null, taken: s.accepted === 1 };
}
const called = (now, mac) => now.label || now.own || mac;
const DEVICE = { type: 'id', say: 'Number of the device from home.devices' };
const SENSOR = { type: 'text', max: 17, say: 'Address of the sensor from home.radio, for example A4:C1:38:00:00:01' };
const cleanSensor = (p) => { const mac = p.sensor.toUpperCase(); if (!MAC.test(mac)) throw no('sensor', 'invalid'); return { ...p, sensor: mac }; };
const cleanLamp = (p) => { const lamp = p.lamp.toLowerCase(); if (!IEEE.test(lamp)) throw no('lamp', 'invalid'); return { ...p, lamp }; };

// ─── Switches and the cache ─────────────────────────────────────────────

/** word → [read, write]. Only what stays in this home and is put back the same way; everything else of a gateway has its own function. */
const SWITCHES = {
  network_watch: [(f) => f.netwatch.enabled, (on) => ({ netwatch: { enabled: on } })],
  port_check: [(f) => f.netwatch.portscan, (on) => ({ netwatch: { portscan: on } })],
  internet_quality: [(f) => f.inetq.enabled, (on) => ({ inetq: { enabled: on } })],
  printing: [(f) => f.print.enabled, (on) => ({ print: { enabled: on } })],
};
const GB = 1024 ** 3;
const cacheOf = (id) => { const s = require('../../../homeCache').get(id); return { on: s.enabled === true, bytes: s.maxBytes }; };
const gigabytes = (bytes) => Math.round(bytes / GB * 10) / 10;

const wizard = () => require('../../../gatewayWizard');
/** The address Phoscon has or gets, in the VPN only. */
function phoscon(id) {
  const row = wizard().gatewayRow(id);
  if (!row) throw new McpError('not_found', { field: 'gateway' });
  const route = wizard().findDeconzRoute(id, row.lan_ip);
  return { address: route ? route.domain : wizard().suggestDeconzDomain(row), there: !!route };
}

module.exports = {
  'home.scan': ask({
    route: 'POST /gateways/:id/netwatch/scan', word: 'home_scanned', every: 60, alone: 'Only looks who is in the home network of this gateway; it takes no target and names nobody.', uses: (f) => f.netwatch.enabled,
    de: 'Heimnetz nach Geräten durchsuchen', en: 'Look for devices in the home network', out: started('home.devices, in a minute'),
  }),
  'home.find_printers': ask({
    route: 'POST /gateways/:id/print/discover', word: 'home_printers', every: 60, alone: 'Only looks for printers and scanners in the home network of this gateway; it takes no target.', uses: (f) => f.print.enabled,
    de: 'Drucker und Scanner im Heimnetz suchen', en: 'Look for printers and scanners in the home network', out: started('on the page of the gateway, in a minute'),
  }),
  'home.map_zigbee': ask({
    route: 'POST /gateways/:id/radio/zigbee/netmap', word: 'home_mapped', cap: 'radio-netmap', every: 600, alone: 'Only asks the Zigbee devices who hears whom.',
    de: 'Zigbee-Funkkarte neu aufnehmen', en: 'Record the Zigbee map anew', out: started('home.zigbee_map, in a few minutes'),
  }),
  'home.channel_advice': ask({
    route: 'POST /gateways/:id/radio/zigbee/channel/plan', word: 'home_channel', cap: 'radio-channel', every: 30, alone: 'Only reckons which Zigbee channel would be best; it changes none.',
    de: 'Besten Zigbee-Kanal vorschlagen', en: 'Suggest the best Zigbee channel', out: (b) => ({ current: b.plan.current, best: b.plan.best, scores: b.plan.scores.map((s) => ({ channel: s.ch, score: s.score, why: s.why })), locked: b.lock || null }),
  }),
  'home.channel_job': ask({
    route: 'POST /gateways/:id/radio/zigbee/channel/status', word: 'home_channel_job', cap: 'radio-channel', every: 5, alone: 'Only reads how a change of the channel goes.',
    de: 'Kanalwechsel: wie weit er ist', en: 'Change of the channel: how far it is', out: ({ job: j }) => ({ job: j && { state: j.state, step: j.step, from: j.from, to: j.to, error: j.error && j.error.code } }),
  }),
  'home.radio_check': ask({
    route: 'POST /gateways/:id/radio/zigbee/diag', body: { refresh: true }, word: 'home_radio_checked', cap: 'radio-diag', every: 60, alone: 'Only measures how well the Zigbee radio works.',
    de: 'Zigbee-Funk prüfen', en: 'Check the Zigbee radio', out: ({ diag: d }) => ({ score: d.score, grade: d.grade, findings: d.findings.length, more: 'home.radio' }),
  }),
  'home.measure_wifi': ask({
    route: 'POST /gateways/:id/radio/zigbee/diag/wifi', body: { rescan: true }, word: 'home_wifi', cap: 'radio-diag', every: 60, alone: 'Only measures how full the Wi-Fi channels are, without names of networks.', slow: () => true,
    de: 'WLAN-Kanäle in der Umgebung messen', en: 'Measure the Wi-Fi channels around', out: ({ wifi: w }) => ({ channels: ((w && w.perChannel) || []).map((c) => ({ channel: c.ch, networks: c.count, strongest: c.strongest, width: c.width })) }),
  }),
  'home.radio_firmware': ask({
    route: 'POST /gateways/:id/radio/zigbee/firmware/status', word: 'home_firmware', cap: 'radio-firmware', every: 30, alone: 'Only reads the version of the radio module.',
    de: 'Firmware des Zigbee-Moduls: Stand', en: 'Firmware of the Zigbee module: state', out: ({ firmware: w }) => ({ installed: (w && w.installed) || null, latest: (w && w.latest) || null, update_available: !!w && w.available, job: w && w.job ? { state: w.job.state, step: w.job.step } : null }),
  }),
  'home.speedtest': ask({
    route: 'POST /gateways/:id/inetq/speedtest', word: 'home_speed', every: 600, uses: (f) => f.inetq.enabled, warnings: ['speedtest_uses'],
    de: 'Internet-Geschwindigkeit messen', en: 'Measure the internet speed', out: started('home.internet, in a minute'),
  }),
  'home.test_uplink': ask({
    route: 'POST /gateways/:id/uplink/test', word: 'home_uplink', every: 600, uses: (f) => f.uplink.enabled, warnings: ['uplink_uses'],
    de: 'Notleitung testen', en: 'Test the backup line', out: started('home.uplink, in a minute'),
  }),
  'home.reconnect_zigbee': ask({
    route: 'POST /gateways/:id/radio/zigbee/retry', word: 'home_zigbee_again', cap: 'radio', every: 60, warnings: ['zigbee_key'],
    de: 'Gateway neu mit dem Zigbee-Dienst verbinden', en: 'Connect the gateway to the Zigbee service again', out: started('home.radio'),
  }),
  'home.search_lamps': ask({
    route: 'POST /gateways/:id/radio/zigbee/touchlink/scan', word: 'home_lamps', cap: 'radio-touchlink', every: 60, warnings: ['lamps_nearby'],
    de: 'Lampen in der Nähe suchen (Touchlink)', en: 'Look for lamps nearby (Touchlink)', out: started('home.touchlink, in a minute'),
  }),
  'home.open_for_alexa': ask({
    route: 'POST /gateways/:id/radio/zigbee/unlock', word: 'home_alexa', cap: 'radio', every: 60, effect: 'hard', warnings: ['zigbee_open', 'no_way_back'],
    de: 'Alexa koppeln: Zigbee-Dienst für neue Apps öffnen', en: 'Pair Alexa: open the Zigbee service for new apps', out: () => ({ open_for_seconds: 60 }),
  }),
  'home.blink_lamp': {
    route: 'POST /gateways/:id/radio/zigbee/touchlink/identify', area: 'home', effect: 'change',
    de: 'Eine gefundene Lampe blinken lassen', en: 'Let a lamp that was found blink', params: { gateway: GW, lamp: { type: 'text', max: 23, say: 'Address (ieee) of the lamp from home.touchlink' } }, clean: cleanLamp,
    state: ({ gateway: id }) => gateway(id),
    plan(p, now) { is(now); if (!can(p.gateway, 'radio-touchlink')) throw no('gateway', 'gateway_too_old'); return { target: `peer:${p.gateway}`, did: ['home_blinked', { device: now.name, name: p.lamp }], lines: [line(p.gateway), ['lamp', p.lamp]], warnings: ['lamps_nearby'] }; },
    call: (p) => ({ params: { id: p.gateway }, body: { ieee: p.lamp } }), out: () => ({ blinks: true }),
  },
  'home.check_domain': {
    route: 'POST /gateways/:id/dns/test', partial: true, area: 'home', effect: 'change',
    de: 'Prüfen, ob der Werbefilter eine Domain sperrt', en: 'Check whether the DNS filter blocks a domain', params: { gateway: GW, domain: { type: 'text', max: 253, say: 'For example example.com' } },
    clean: (p) => { const d = p.domain.toLowerCase(); if (require('../../../../utils/validate').validateDomain(d)) throw no('domain', 'invalid'); return { ...p, domain: d }; },
    state: ({ gateway: id }) => ({ ...gateway(id), ready: require('../../../homeDns').get(id).enabled === true }),
    plan(p, now) { is(now); if (!now.ready) throw no('gateway', 'switched_off_there'); return { target: `peer:${p.gateway}`, did: ['home_domain', { device: now.name, name: p.domain }], lines: [line(p.gateway), ['domain_checked', p.domain]] }; },
    call: (p) => ({ params: { id: p.gateway }, body: { domain: p.domain } }), out: ({ result: r }) => ({ domain: r.domain, blocked: r.action === 'block', list: r.list, category: r.category }),
  },
  'home.rename_device': {
    route: 'PUT /gateways/:id/netwatch/devices/:deviceId', partial: true, area: 'home', effect: 'change', always: false, why: 'The name is only shown and is put back at once; at a device that is new, watched or belongs to somebody it asks.',
    de: 'Gerät im Heimnetz umbenennen', en: 'Rename a device in the home network', params: { gateway: GW, device: DEVICE, name: { ...NAME, max: 80 } },
    state: device,
    plan(p, now) {
      const { next, back } = named(p, now, 80);
      // a new name must not make somebody take a strange device for a known one
      const strange = now.status !== 'known';
      return {
        target: `lan:${now.mac}`, did: ['home_device_named', { from: called(now, now.mac), to: next || now.own || now.mac }],
        lines: [line(p.gateway), ['home_device', called(now, now.mac)], ['mac', now.mac], ['old_name', now.label || '–'], ['new_name', next || '–']],
        warnings: [...(strange ? [now.status === 'new' ? 'device_is_new' : 'device_is_watched'] : []), ...(back ? [] : ['no_way_back'])], always: strange || now.owner !== null || !back,
        undo: back ? { function: 'home.rename_device', params: { gateway: p.gateway, device: p.device, ...(now.label ? { name: now.label } : {}) } } : null,
      };
    },
    reached: (p, now) => (now.label || null) === one(p.name),
    call: (p) => ({ params: { id: p.gateway, deviceId: p.device }, body: { name: one(p.name) } }), out: () => ({ renamed: true }),
  },
  'home.rename_sensor': {
    route: 'PUT /gateways/:id/radio/sensors/:mac', partial: true, area: 'home', effect: 'change', always: false, why: 'The name of a sensor is only shown and is put back at once.',
    de: 'Bluetooth-Sensor umbenennen', en: 'Rename a Bluetooth sensor', params: { gateway: GW, sensor: SENSOR, name: { ...NAME, max: 60 } }, clean: cleanSensor,
    state: sensor,
    plan(p, now) {
      if (!now.taken) throw no('sensor', 'not_taken_over');
      const { next, back } = named(p, now, 60);
      return {
        target: `ble:${p.gateway}:${p.sensor}`, did: ['home_sensor_named', { from: called(now, p.sensor), to: next || now.own || p.sensor }],
        lines: [line(p.gateway), ['sensor', p.sensor], ['old_name', now.label || '–'], ['new_name', next || '–']],
        warnings: back ? [] : ['no_way_back'], always: !back,
        undo: back ? { function: 'home.rename_sensor', params: { gateway: p.gateway, sensor: p.sensor, ...(now.label ? { name: now.label } : {}) } } : null,
      };
    },
    reached: (p, now) => (now.label || null) === one(p.name),
    call: (p) => ({ params: { id: p.gateway, mac: p.sensor }, body: { name: one(p.name) } }), out: () => ({ renamed: true }),
  },
  'home.forget_device': {
    route: 'DELETE /gateways/:id/netwatch/devices/:deviceId', area: 'home', effect: 'hard', deletes: true,
    de: 'Gerät im Heimnetz vergessen', en: 'Forget a device in the home network', params: { gateway: GW, device: DEVICE },
    state: device,
    plan: (p, now) => ({
      target: `lan:${now.mac}`, did: ['home_device_forgotten', { name: called(now, now.mac) }], lines: [line(p.gateway), ['home_device', called(now, now.mac)], ['mac', now.mac]],
      warnings: ['device_comes_back', ...(now.owner !== null ? ['device_of_somebody'] : []), 'no_way_back'],
    }),
    call: (p) => ({ params: { id: p.gateway, deviceId: p.device } }), out: () => ({ forgotten: true }),
  },
  'home.forget_sensor': {
    route: 'DELETE /gateways/:id/radio/sensors/:mac', area: 'home', effect: 'hard', deletes: true,
    de: 'Bluetooth-Sensor vergessen', en: 'Forget a Bluetooth sensor', params: { gateway: GW, sensor: SENSOR }, clean: cleanSensor,
    state: sensor,
    plan: (p, now) => ({
      target: `ble:${p.gateway}:${p.sensor}`, did: ['home_sensor_forgotten', { name: called(now, p.sensor) }], lines: [line(p.gateway), ['sensor', called(now, p.sensor)], ['mac', p.sensor]],
      warnings: [...(now.taken ? ['sensor_in_use'] : []), 'no_way_back'],
    }),
    call: (p) => ({ params: { id: p.gateway, mac: p.sensor } }), out: () => ({ forgotten: true }),
  },
  'home.switch': {
    route: 'PUT /gateways/:id/features', partial: true, area: 'home', effect: 'change',
    de: 'Funktion eines Gateways ein- oder ausschalten', en: 'Switch a function of a gateway on or off',
    params: { gateway: GW, feature: { type: 'choice', of: Object.keys(SWITCHES), say: 'network_watch: devices in the home network, port_check: their open ports, internet_quality: line and outages, printing: printers and scanners' }, on: { type: 'boolean', say: 'true: on' } },
    state: (p) => ({ ...gateway(p.gateway), feature: SWITCHES[p.feature][0](features(p.gateway)) === true }),
    plan(p, now) {
      is(now);
      if (now.feature === p.on) throw new McpError('no_change');
      return {
        target: `feature:${p.gateway}:${p.feature}`, did: [`home_${p.feature}_${p.on ? 'on' : 'off'}`, { device: now.name }], lines: [line(p.gateway)],
        warnings: p.on ? { network_watch: ['home_sees_devices'], port_check: ['home_checks_ports'] }[p.feature] || [] : [`home_off_${p.feature}`],
        undo: { function: 'home.switch', params: { gateway: p.gateway, feature: p.feature, on: now.feature } },
      };
    },
    reached: (p, now) => now.feature === p.on,
    call: (p) => ({ params: { id: p.gateway }, body: SWITCHES[p.feature][1](p.on) }), out: () => ({ changed: true }),
  },
  'home.set_cache': {
    route: 'PUT /gateways/:id/cache', partial: true, area: 'home', effect: 'change',
    de: 'Heim-Zwischenspeicher einstellen', en: 'Set up the home cache', params: { gateway: GW, on: { type: 'boolean', optional: true, say: 'true: on; without it as now' }, gigabytes: { type: 'int', min: 1, max: 4096, optional: true, say: 'How much it may use; without it as now' } },
    clean: (p) => { if (p.on === undefined && p.gigabytes === undefined) throw no('on', 'missing'); return p; },
    state: ({ gateway: id }) => ({ ...gateway(id), cache: cacheOf(id) }),
    plan(p, now) {
      is(now);
      const c = now.cache;
      const next = { on: p.on ?? c.on, bytes: p.gigabytes === undefined ? c.bytes : p.gigabytes * GB };
      if (next.on === c.on && next.bytes === c.bytes) throw new McpError('no_change');
      const back = next.bytes === c.bytes || Number.isInteger(c.bytes / GB);
      return {
        target: `cache:${p.gateway}`, did: ['home_cache_set', { device: now.name }],
        lines: [line(p.gateway), ['cache_was', { word: c.on ? 'cache_on' : 'cache_off', n: gigabytes(c.bytes) }], ['cache_is', { word: next.on ? 'cache_on' : 'cache_off', n: gigabytes(next.bytes) }]],
        warnings: [...(next.bytes < c.bytes ? ['cache_smaller'] : []), ...(back ? [] : ['no_way_back'])],
        undo: back ? { function: 'home.set_cache', params: { gateway: p.gateway, on: c.on, ...(next.bytes === c.bytes ? {} : { gigabytes: c.bytes / GB }) } } : null,
      };
    },
    reached: (p, now) => (p.on === undefined || now.cache.on === p.on) && (p.gigabytes === undefined || now.cache.bytes === p.gigabytes * GB),
    call: (p) => ({ params: { id: p.gateway }, body: { ...(p.on === undefined ? {} : { enabled: p.on }), ...(p.gigabytes === undefined ? {} : { maxBytes: p.gigabytes * GB }) } }), out: () => ({ changed: true }),
  },
  'home.clear_cache': {
    route: 'POST /gateways/:id/cache/clear', area: 'home', effect: 'hard', deletes: true,
    de: 'Heim-Zwischenspeicher leeren', en: 'Empty the home cache', params: { gateway: GW },
    state: ({ gateway: id }) => ({ ...gateway(id), ready: cacheOf(id).on }),
    plan(p, now) { is(now); if (!now.ready) throw no('gateway', 'switched_off_there'); return { target: `cache:${p.gateway}`, did: ['home_cache_emptied', { device: now.name }], lines: [line(p.gateway)], warnings: ['cache_fills_again', 'no_way_back'] }; },
    call: (p) => ({ params: { id: p.gateway } }), out: () => ({ emptied: true }),
  },
  'home.connect_smarthome': {
    route: 'POST /gateways/:id/smarthome', area: 'home', effect: 'hard', slow: () => true,
    de: 'Zigbee eines Gateways mit Smart Home verbinden', en: 'Connect the Zigbee of a gateway to Smart Home', params: { gateway: GW },
    state: ({ gateway: id }) => ({ ...gateway(id), phoscon: phoscon(id) }),
    plan(p, now) {
      is(now);
      const { plugin, decl } = wizard().smarthomePlugin();
      if (!plugin || !decl || plugin.enabled === false) throw no('gateway', 'smart_home_not_there');
      return { target: `peer:${p.gateway}`, claims: [`name:${now.phoscon.address}`], did: ['home_smarthome', { device: now.name }], lines: [line(p.gateway), [now.phoscon.there ? 'address_used' : 'address_made', now.phoscon.address]], warnings: [...(now.phoscon.there ? [] : ['phoscon_in_vpn']), 'zigbee_open', 'no_way_back'] };
    },
    call: (p, now) => ({ params: { id: p.gateway }, body: { domain: now.phoscon.address } }), out: (b) => ({ connected: !!b.smarthome && b.smarthome.state === 'connected', by_hand: !!b.smarthome && b.smarthome.state === 'manual' }),
  },
  'home.alarm_seen': {
    route: 'POST /gateways/:id/wlan/ack', area: 'home', effect: 'hard',
    de: 'WLAN-Alarm als gesehen markieren', en: 'Mark a Wi-Fi alarm as seen', params: { gateway: GW, kind: { type: 'choice', of: ['attack', 'sensor'], say: 'attack: devices were cut off; sensor: the radio sensor is down' } },
    state(p) {
      const at = p.kind === 'sensor' ? p.gateway : require('../../../wlanGuard').watcherOf(p.gateway);
      return { ...gateway(p.gateway), alarm: getDb().prepare('SELECT id, started_at AS since FROM wlan_incidents WHERE peer_id = ? AND kind = ? AND ended_at IS NULL AND acked_at IS NULL ORDER BY id DESC').get(at, p.kind) || null };
    },
    plan(p, now) {
      if (!now.alarm) throw new McpError('no_change');
      return { target: `alarm:${p.gateway}:${p.kind}`, did: ['home_alarm_seen', { device: now.name }], lines: [line(p.gateway), ['alarm', { word: `alarm_${p.kind}` }], ['since', { word: 'at', at: new Date(now.alarm.since).toISOString() }]], warnings: ['alarm_goes_on', 'no_way_back'] };
    },
    call: (p) => ({ params: { id: p.gateway }, body: { kind: p.kind } }), out: () => ({ seen: true }),
  },
};
