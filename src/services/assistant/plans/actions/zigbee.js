'use strict';

const { gatewayRow, onlineGateway, texts, ok, planError } = require('./common');
const { PlanError } = require('../errors');

const service = () => require('../../../zigbeeDiag');

function now(gateway) {
  const g = gatewayRow(gateway);
  const t = require('../../../homeRadio').telemetryRadio(require('../../../gatewayFeatures').telemetryOf(require('../../../gatewayFeatures').needGateway(g.id)));
  return { g, channel: (t && t.zigbee && t.zigbee.channel) || null, plan: service().planned(g.id) };
}

module.exports = [{
  id: 'zigbee_channel', area: 'zigbee', risk: 'medium', reversible: 'until', readArea: 'gateways',
  input: { gateway: { type: 'integer', minimum: 1 }, channel: { type: 'integer', minimum: 11, maximum: 26 } },
  hint: 'Zigbee-Kanal in der nächsten Nacht um 03:00 wechseln. gateway, channel: 11, 15, 20 oder 25, am besten der empfohlene aus zigbee_diagnosis',
  resolve(a, t) {
    const g = t.gateway(a.gateway);
    if (!service().DECONZ_CHANNELS.includes(a.channel)) throw new PlanError('channel_invalid');
    let best = null;
    try { const l = service().lastDiagnosis(g.id); best = l ? l.diag.channel.best : null; } catch { best = null; }
    return { gateway: g.id, channel: a.channel, ...(best === a.channel || t.typedNumber(a.channel) ? {} : { by: 'assistant' }) };
  },
  read({ gateway }) { const s = now(gateway); return { gateway: s.g.id, name: s.g.name, channel: s.channel, planned: s.plan ? { to: s.plan.to, at: s.plan.at } : null, night: service().nextNight() }; },
  // the one thing the step makes: which change is set for the night, and by which plan
  mark: ({ gateway }) => ({ planned: service().plannedChange(gateway) }),
  prepare({ gateway, channel, by }) {
    onlineGateway(gateway);
    const s = now(gateway);
    if (s.plan) throw new PlanError('channel_planned');
    try { service().checkChange(gateway, channel); } catch (e) { throw planError(e); }
    return { key: `channel:${gateway}`, texts: texts('zigbee_channel', { gateway: s.g.name, from: s.channel || '?', to: channel, at: { at: service().nextNight() } }, { warnings: ['repair', by && ['assistant_value', { value: String(channel) }]] }) };
  },
  async apply({ gateway, channel }, env) {
    const r = await service().channelChangeLogged(gateway, { channel, at: 'night', confirm: true }, { user: env.label, plan: env.planId });
    return { at: r.job.at };
  },
  reached: ({ channel }, s) => !!s.planned && s.planned.to === channel,
  async verify(_p, applied) { return ok('channel_planned', { at: { at: Date.parse(applied.at) } }); },
  // from 03:00 on nothing is planned any more: then only a new change helps
  undo({ gateway }, _before, _applied, env) { if (!service().callOffAssistant(gateway, env.planId, { user: env.label })) throw new PlanError('changed'); },
}];
