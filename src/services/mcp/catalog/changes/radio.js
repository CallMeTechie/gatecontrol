'use strict';

// Zigbee devices and the channel of their network (docs/feature-mcp.md „Zigbee (F5c)“). Everything here asks every time: it opens the
// network, or devices may have to be paired by hand afterwards. Firmware, Touchlink reset and Thread stay with the person.

const { McpError } = require('../../errors');
const { GW, no, gateway, features, is, online, line } = require('./homekit');

const diag = () => require('../../../zigbeeDiag');
const radio = () => require('../../../homeRadio');
const telemetry = (id) => { const f = require('../../../gatewayFeatures'); return f.telemetryOf(f.needGateway(id)); };
const stackOf = (id) => (features(id).radio.stack === 'zigbee2mqtt' ? 'zigbee2mqtt' : 'deconz');
const unreachable = (x) => !x || !x.extra || x.extra.reason === 'gateway_unreachable';
const PAIR_MINUTES = 3;

/** Runs the Zigbee service there, and does the gateway answer? Checked before a person is asked. */
function works(id, now) {
  is(now);
  const tel = telemetry(id);
  if (!radio().supported(tel)) throw no('gateway', 'gateway_too_old');
  if (!online(id)) throw no('gateway', 'gateway_offline');
  const t = radio().telemetryRadio(tel);
  const part = t && (now.stack === 'zigbee2mqtt' ? t.zigbee2mqtt : t.zigbee);
  if (!part || part.state !== 'running') throw no('gateway', 'zigbee_not_running');
}

// ─── The channel ────────────────────────────────────────────────────────

/** What is set, and for when. The same for both functions: one leads back from the other. */
function channel({ gateway: id }) {
  const t = radio().telemetryRadio(telemetry(id));
  const p = diag().plannedChange(id);
  return { ...gateway(id), channel: (t && t.zigbee && t.zigbee.channel) || null, planned: p ? { to: p.to, at: p.at } : null };
}
// GateControl knows no kind of these devices: by what they are called, and by the models that are known for it
const ALARM = /smoke|rauch|feuer|fire|hitzemeld|heat.?alarm|gas.?(?:meld|sens|leak|alarm)|co.?(?:meld|alarm)|kohlenmonoxid|water.?leak|leak|wasser.?(?:meld|sens|alarm)|flood|einbruch|sirene|siren|wleak|smszb|flszb|hs[123]wl|ts0205|ts0207/i;
const MANY = 5;
/** Whom it hits, from the last look at the radio (at most some minutes old), else asked now. */
async function affected(id) {
  let d;
  try { const l = diag().lastDiagnosis(id); d = l ? l.diag : await diag().diagnosis(id); } catch { throw no('gateway', 'radio_not_known'); }
  const list = d.devices.filter((x) => x.kind !== 'coordinator').sort((a, b) => (a.mac < b.mac ? -1 : 1));
  const battery = list.filter((x) => x.power === 'battery' || (!x.power && x.kind === 'end')).length;
  return { counts: { mains: list.length - battery, battery }, alarms: list.filter((x) => ALARM.test(`${x.name || ''} ${x.model || ''}`)).map((x) => x.name || x.model), best: d.channel.best, disturbed: d.findings.some((f) => f.code === 'wifi_overlap') };
}
const night = (at) => ({ word: 'at_zone', at: new Date(at).toISOString(), zone: require('../../../notify/router').serverTz() });
/** The locks of the service itself, in words the model can pass on. */
function open(id, to) {
  try { diag().checkChange(id, to); } catch (e) {
    if (e.code === 'same') throw new McpError('no_change');
    throw no(e.code === 'invalid' ? 'channel' : 'gateway', { gateway_unsupported: 'gateway_too_old', not_running: 'zigbee_not_running' }[e.code] || e.code || 'failed');
  }
}

// ─── Devices of zigbee2mqtt ─────────────────────────────────────────────

const IEEE = /^(?:0x)?[0-9a-f]{16}$|^[0-9a-f]{2}(?::[0-9a-f]{2}){7}$/;
const DAY = 86400000;
const seenLine = (at) => {
  if (!at) return ['zb_seen', { word: 'zb_never' }];
  return ['zb_seen', Date.now() - Date.parse(at) < DAY ? { word: 'zb_today' } : { word: 'at', at: new Date(at).toISOString() }];
};
const find = (p) => radio().zigbeeDevicesOf(p.gateway).find((x) => x.ieee === p.device);

module.exports = {
  'home.pair_zigbee': {
    route: 'POST /gateways/:id/radio/zigbee/pair', partial: true, area: 'home', effect: 'hard', always: true, unseen: unreachable,
    de: 'Neues Zigbee-Gerät anlernen (Netz 3 Minuten öffnen)', en: 'Pair a new Zigbee device (opens the network for 3 minutes)', params: { gateway: GW },
    state: ({ gateway: id }) => ({ ...gateway(id), stack: stackOf(id) }),
    plan(p, now) {
      works(p.gateway, now);
      return { target: `zigbee:${p.gateway}`, did: ['zb_pair', { device: now.name }], lines: [line(p.gateway), ['zb_open', { word: 'minutes_n', n: PAIR_MINUTES }], ['zb_then', { word: 'zb_then_button' }]], warnings: ['zb_anyone'] };
    },
    call: (p) => ({ params: { id: p.gateway }, body: { seconds: PAIR_MINUTES * 60 } }), out: () => ({ open_for_seconds: PAIR_MINUTES * 60, say: 'The person now presses the pairing button of the device. Afterwards look at home.radio.' }),
  },
  'home.remove_zigbee': {
    route: 'POST /gateways/:id/radio/zigbee/remove', area: 'home', effect: 'hard', always: true, deletes: true, unseen: unreachable,
    de: 'Zigbee-Gerät entfernen (nur mit zigbee2mqtt)', en: 'Remove a Zigbee device (only with zigbee2mqtt)',
    params: { gateway: GW, device: { type: 'text', max: 23, say: 'Address (ieee) of the device from home.radio, for example 00:15:8d:00:00:00:00:01. With deCONZ devices cannot be removed in GateControl' } },
    clean: (p) => { const a = p.device.toLowerCase(); if (!IEEE.test(a)) throw no('device', 'invalid'); return { ...p, device: a.replace(/^0x|:/g, '').match(/../g).join(':') }; },
    state(p) {
      const g = { ...gateway(p.gateway), stack: stackOf(p.gateway) };
      if (g.stack !== 'zigbee2mqtt') return g;
      const d = find(p);
      if (!d) throw new McpError('not_found', { field: 'device' });
      return { ...g, device: d.name || null, model: [d.vendor, d.model].filter(Boolean).join(' ') || null, kind: d.type || null, power: d.power || null };
    },
    plan(p, now) {
      if (now.stack !== 'zigbee2mqtt') throw no('gateway', 'only_zigbee2mqtt');
      works(p.gateway, now);
      const router = /router/i.test(now.kind || '');
      return {
        target: `zigbee:${p.gateway}:${p.device}`, did: ['zb_remove', { device: now.name, name: now.device || p.device }],
        lines: [line(p.gateway), ['zb_device', now.device || p.device], ...(now.model ? [['zb_model', now.model]] : []), ['zb_kind', { word: router ? 'zb_router' : 'zb_end' }], seenLine((find(p) || {}).seenAt)],
        warnings: ['zb_gone', ...(router ? ['zb_router_gone'] : [])],
      };
    },
    call: (p) => ({ params: { id: p.gateway }, body: { ieee: p.device } }), out: () => ({ removed: true }),
  },
  'home.plan_channel': {
    route: 'POST /gateways/:id/radio/zigbee/channel/change', partial: true, area: 'home', effect: 'hard', always: true,
    de: 'Zigbee-Kanal in der nächsten Nacht um 03:00 wechseln (nur mit deCONZ)', en: 'Change the Zigbee channel in the next night at 03:00 (only with deCONZ)',
    params: { gateway: GW, channel: { type: 'int', min: 11, max: 25, say: '11, 15, 20 or 25, best the one home.channel_advice names. It is always changed at night' } },
    clean: (p) => { if (!diag().DECONZ_CHANNELS.includes(p.channel)) throw no('channel', 'one_of_11_15_20_25'); return p; },
    state: channel,
    async plan(p, now) {
      is(now);
      if (stackOf(p.gateway) === 'zigbee2mqtt') throw no('gateway', 'only_deconz');
      if (!diag().channelSupported(telemetry(p.gateway))) throw no('gateway', 'gateway_too_old');
      if (!online(p.gateway)) throw no('gateway', 'gateway_offline');
      if (now.planned) throw no('gateway', 'planned_already');
      open(p.gateway, p.channel);
      const a = await affected(p.gateway);
      const names = a.alarms.slice(0, MANY).join(', ');
      return {
        target: `channel:${p.gateway}`, did: ['zb_channel', { device: now.name, from: now.channel || '?', to: p.channel }],
        lines: [line(p.gateway), ['zb_now', now.channel ? { word: a.disturbed ? 'zb_busy' : 'zb_plain', n: now.channel } : '–'], ['zb_new', { word: a.best === p.channel ? 'zb_best' : 'zb_plain', n: p.channel }], ['zb_when', night(diag().nextNight())],
          ['zb_hit', { word: 'zb_counts', counts: a.counts }], ...(a.alarms.length ? [['zb_alarms', a.alarms.length > MANY ? { word: 'zb_and_more', to: names, n: a.alarms.length - MANY } : names, 'warn']] : []),
          ['zb_backup', { word: 'zb_before' }], ['zb_not_if', { word: 'zb_checks' }]],
        warnings: [...(a.best && a.best !== p.channel ? [['zb_other_better', { n: String(a.best) }]] : []), 'zb_silent', 'zb_again', 'zb_lamps', 'zb_module', 'zb_back'],
        undo: { function: 'home.cancel_channel', params: { gateway: p.gateway } },
      };
    },
    reached: (p, now) => !!now.planned && now.planned.to === p.channel,
    // what the person was shown: another night, or a change somebody else has set meanwhile, is refused there
    call: (p) => ({ params: { id: p.gateway }, body: { channel: p.channel, at: 'night', nightOf: new Date(diag().nextNight()).toISOString(), confirm: true } }),
    out: (b) => ({ planned: true, at: b.job.at, to: b.job.to, say: 'It is checked once more at that time. home.channel_job says how it goes.' }),
  },
  'home.cancel_channel': {
    route: 'POST /gateways/:id/radio/zigbee/channel/cancel', area: 'home', effect: 'change', always: true,
    de: 'Geplanten Wechsel des Zigbee-Kanals abbrechen', en: 'Cancel the planned change of the Zigbee channel', params: { gateway: GW },
    state: channel,
    plan(p, now) {
      if (!now.planned) throw new McpError('no_change');
      return { target: `channel:${p.gateway}`, did: ['zb_cancel', { device: now.name, to: now.planned.to }], lines: [line(p.gateway), ['zb_planned', night(now.planned.at)], ['zb_new', { word: 'zb_plain', n: now.planned.to }], ...(now.channel ? [['zb_stays', { word: 'zb_channel', n: now.channel }]] : [])], warnings: [] };
    },
    call: (p) => ({ params: { id: p.gateway } }), out: () => ({ canceled: true }),
  },
};
