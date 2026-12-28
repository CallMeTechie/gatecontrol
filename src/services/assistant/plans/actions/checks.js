'use strict';

const { TIMES, gatewayRow, onlineGateway, poll, texts, ok } = require('./common');
const { PlanError } = require('../errors');

const GATEWAY = { gateway: { type: 'integer', minimum: 1 } };
const resolve = (a, t) => ({ gateway: t.gateway(a.gateway).id });
const read = ({ gateway }) => { const g = gatewayRow(gateway); return { gateway: g.id, name: g.name }; };

module.exports = [
  {
    id: 'selftest_run', area: 'checks', risk: 'low', reversible: 'not_needed', readArea: 'gateways', input: GATEWAY, resolve, read,
    hint: 'Selbsttest eines Gateways neu starten. gateway',
    prepare({ gateway }) {
      const g = onlineGateway(gateway);
      const v = require('../../../gatewayPlatform').view(g.id);
      if (!v.capable) throw new PlanError('unsupported');
      if (v.run.pending) throw new PlanError('busy');
      return { key: `gateway:${g.id}`, texts: texts('selftest_run', { gateway: g.name }, { before: { at: v.run.at ? { at: v.run.at } : { t: 'assistant.plan.never' } } }) };
    },
    apply({ gateway }, env) {
      const s = require('../../../gatewayFeatures').set(gateway, { platformCheck: { run: true } }, { user: env.label });
      return { asked: s.platformCheck.runAt };
    },
    reached({ gateway }, _state, { applied, since }) {
      const at = require('../../../gatewayPlatform').view(gateway).run.requestedAt;
      return !!at && (applied ? at >= applied.asked : at >= since);
    },
    async verify({ gateway }) {
      const platform = require('../../../gatewayPlatform');
      const v = await poll(() => { const x = platform.view(gateway); return x.run.pending ? null : x; }, TIMES.selftestMs);
      if (!v) throw new PlanError('no_result');
      const list = Object.values(v.checks).filter((c) => c.status === 'ok' || c.status === 'no');
      return ok('selftest', { good: list.filter((c) => c.status === 'ok').length, all: list.length });
    },
  },
  {
    id: 'zigbee_check', area: 'checks', risk: 'low', reversible: 'not_needed', readArea: 'gateways', input: GATEWAY, resolve, read,
    hint: 'Zigbee-Diagnose eines Gateways neu messen. gateway',
    prepare({ gateway }) {
      const g = onlineGateway(gateway);
      let last;
      try { last = require('../../../zigbeeDiag').lastDiagnosis(g.id); } catch { throw new PlanError('unsupported'); }
      return { key: `gateway:${g.id}`, texts: texts('zigbee_check', { gateway: g.name }, { before: { at: last ? { at: last.at } : { t: 'assistant.plan.never' } } }) };
    },
    async apply({ gateway }) {
      const d = await require('../../../zigbeeDiag').diagnosis(gateway, { refresh: true });
      return { score: d.score, findings: d.findings.length };
    },
    reached: ({ gateway }, _state, { applied, since }) => { if (applied) return true; const l = require('../../../zigbeeDiag').lastDiagnosis(gateway); return !!l && l.at >= since; },
    async verify(_params, applied) { return Number.isInteger(applied.score) ? ok('zigbee_check', applied) : ok('zigbee_check_plain', { findings: applied.findings }); },
  },
];
