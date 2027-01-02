'use strict';

// The software of a gateway, and how GateControl reaches it (docs/feature-mcp.md „Verbünde und Gateway-Update (F6)“).

const { getDb } = require('../../../../db/connection');
const { McpError } = require('../../errors');
const names = require('../../names');
const { no, gateway, is, online } = require('./homekit');
const served = require('./served');

const ID = { type: 'id', say: 'Number of the gateway (peer_id) from gateways.list' };
const meta = (id) => getDb().prepare('SELECT kind, last_health, proxy_port, api_port, update_failure, update_request_id, update_requested_at, update_target_version FROM gateway_meta WHERE peer_id = ?').get(id);
const telemetry = (m) => { try { return (JSON.parse(m.last_health || '{}') || {}).telemetry || {}; } catch { return {}; } };
const gateways = () => require('../../../gateways');
const latest = () => gateways()._normalizeTargetVersion(require('../../../gatewayRelease').getLatestVersion());
const failed = (id) => { const m = meta(id); return !!m.update_failure || gateways()._deriveUpdateState(m, telemetry(m)).state === 'failed'; };
const line = (id) => ['gateway', { device: names.deviceOf(id) }];
const settings = () => require('../../../settings');

module.exports = {
  'gateways.update': {
    route: 'POST /gateways/:id/update', area: 'devices', effect: 'hard',
    de: 'Software eines Gateways aktualisieren', en: 'Update the software of a gateway', params: { id: ID },
    state({ id }) { const g = gateway(id); const m = meta(id); const t = telemetry(m); return { name: g.name, on: g.on, kind: m.kind || null, version: t.gateway_version || null, to: latest(), able: t.state_dir_writable === true, does: require('../../../gatewayGoesOn').goesOn(id), partners: require('../../../gatewayUpdateOrder').partnersOf(id) }; },
    plan(p, now) {
      is({ on: now.on });
      if (!require('../../../license').hasFeature('gateway_fleet')) throw new McpError('license_limit');
      if (now.kind === 'container') throw no('id', 'managed');
      if (!now.able) throw no('id', 'by_hand_first');
      if (!now.to) throw no('id', 'version_unknown');
      if (now.version && require('../../../../utils/version').compareVersions(now.version, now.to) >= 0) throw new McpError('no_change');
      const o = require('../../../gatewayUpdateOrder');
      if (o.updating(p.id)) throw no('id', 'updating');
      // one after the other, whoever began it
      if (o.busyPartner(p.id)) throw no('id', 'partner_updating');
      const home = now.does.some((x) => x !== 'wlan');
      return {
        target: `gateway_update:${p.id}`, single: true, did: ['gateway_update', { device: now.name, to: now.to }],
        lines: [line(p.id), ['version_was', now.version || { word: 'not_known' }], ['version_is', now.to], ...now.partners.map((id) => ['update_partner', { device: names.deviceOf(id) }])],
        warnings: ['update_away', ...(now.does.includes('dhcp') ? ['update_dhcp'] : []), ...(home ? ['update_internet'] : []), ...(now.partners.length ? ['update_one_by_one'] : ['update_alone'])],
      };
    },
    // it may be at it all the same, and that is not in state()
    unseen: (e) => !e || e.code === 'gateway_no_answer',
    notes(p) {
      const others = require('../../../gatewayUpdateOrder').partnersOf(p.id);
      return [...(online(p.id) ? [] : ['update_offline']), ...(others.length && !others.some(online) ? ['update_no_reserve'] : [])];
    },
    async run({ id }, now, ctx) {
      const b = await ctx.call('POST /gateways/:id/update', { params: { id } });
      if (b.reason === 'no_answer') throw new McpError('gateway_no_answer');
      if (b.queued !== true) throw new McpError('failed', { reason: b.reason === 'cooldown' ? 'cooldown' : 'unreachable' });
      return { started: true, to: now.to, result: 'gateways.list (update_state), in a few minutes. Until it is done, no gateway of the same group or home can be updated.' };
    },
  },
  'gateways.update_seen': {
    route: 'DELETE /gateways/:id/update-failure', area: 'devices', effect: 'change',
    de: 'Meldung eines gescheiterten Updates verwerfen', en: 'Discard the message of an update that failed', params: { id: ID },
    state({ id }) { const g = gateway(id); return { name: g.name, failed: failed(id), what: require('./place').sum(meta(id).update_failure || null) }; },
    plan(p, now) {
      if (!now.failed) throw new McpError('no_change');
      return { target: `gateway_update:${p.id}`, did: ['update_seen', { device: now.name }], lines: [line(p.id)], warnings: ['update_seen'] };
    },
    call: (p) => ({ params: { id: p.id } }), out: () => ({ discarded: true }),
  },
  'gateways.down_after': {
    route: 'PUT /settings/gateway-failover', area: 'devices', effect: 'change',
    de: 'Einstellen, ab wann ein Gateway als ausgefallen gilt', en: 'Set when a gateway counts as down',
    params: { seconds: { type: 'int', min: 30, max: 600, say: 'Seconds without a sign of life; for all gateways' } },
    state: () => { const n = parseInt(settings().get('gateway_down_threshold_s', '90'), 10); return { seconds: Number.isFinite(n) ? n : 90 }; },
    plan(p, now) {
      if (now.seconds === p.seconds) throw new McpError('no_change');
      return { target: 'setting:gateway_down', did: ['down_after', { n: p.seconds }], lines: [['down_was', { word: 'seconds_n', n: now.seconds }], ['down_is', { word: 'seconds_n', n: p.seconds }]], warnings: [p.seconds > now.seconds ? 'down_later' : 'down_sooner'], undo: { function: 'gateways.down_after', params: { seconds: now.seconds } } };
    },
    reached: (p, now) => now.seconds === p.seconds,
    call: (p) => ({ body: { gateway_down_threshold_s: p.seconds } }), out: () => ({ changed: true }),
  },
  'gateways.port': {
    route: 'PATCH /peers/:id/proxy-port', area: 'devices', effect: 'hard',
    de: 'Port ändern, über den GateControl ein Gateway erreicht', en: 'Change the port GateControl reaches a gateway at',
    params: { id: ID, port: { type: 'int', min: 1, max: 65535, say: 'The port the gateway itself is set to; GateControl cannot change it there' } },
    state({ id }) { const g = gateway(id); return { name: g.name, port: meta(id).proxy_port, behind: require('./behind').behind(id).routes }; },
    plan(p, now) {
      if (now.port === p.port) throw new McpError('no_change');
      const not = require('../../../gatewayPort').refusal(p.port, meta(p.id).api_port);
      if (not) throw no('port', not);
      const n = now.behind.length;
      const { openOf, warnOpen } = require('./behind');
      const open = openOf(now.behind);
      return {
        opens: open.length > 0, target: `gateway_port:${p.id}`, did: ['gateway_port', { device: now.name, n: p.port }], lines: [line(p.id), ['port_was', String(now.port ?? '–')], ['port_is', String(p.port)], ...(n ? [['behind', { word: n === 1 ? 'addresses_1' : 'addresses_n', n }, 'warn']] : [])], warnings: [...warnOpen(open), 'port_gets_all', 'port_both'], undo: now.port ? { function: 'gateways.port', params: { id: p.id, port: now.port } } : null };
    },
    reached: (p, now) => now.port === p.port,
    async run(p, now, ctx) { const b = await ctx.call('PATCH /peers/:id/proxy-port', { params: { id: p.id }, body: { proxy_port: p.port } }); if (now.behind.length) await served(); return { port: b.proxy_port }; },
  },
};
