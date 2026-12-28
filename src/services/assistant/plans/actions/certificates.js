'use strict';

const { TIMES, poll, texts, ok, open, readable } = require('./common');
const { PlanError } = require('../errors');

const service = () => require('../../../tlsGuard');
const HEALTHY_DAYS = 30;
const DAY = 86400000;

function status(host) {
  const s = service().statusFor([host])[0];
  // only public certificates of a route: the wildcard of the VPN names belongs to the VPN
  if (!s || s.kind !== 'acme' || s.route_id == null) throw new PlanError('gone');
  return s;
}
const reason = (code) => ({ t: `tls.err.${['dns', 'caa', 'rate_limited', 'account', 'preflight'].includes(String(code || '').split(':')[0]) ? String(code).split(':')[0] : 'other'}` });

module.exports = [{
  id: 'cert_retry', area: 'routes', risk: 'low', reversible: 'no', readArea: 'domains', input: { route: { type: 'string', maxLength: 260 } },
  hint: 'gescheitertes oder angehaltenes Zertifikat einer Domain neu anfordern. route: Domain',
  resolve: (a, t) => ({ host: t.host(a.route, service().listStatus().hosts.filter((h) => h.kind === 'acme' && h.route_id != null).map((h) => h.host)) }),
  read({ host }) { const s = status(host); return { host: s.host, state: s.state, until: s.not_after }; },
  async prepare({ host }, env) {
    const s = status(host);
    if (s.state === 'issued' && (s.days_left == null || s.days_left > HEALTHY_DAYS)) throw new PlanError('cert_ok');
    // the authority locks a name after too many tries
    if (require('../store').ran('cert_retry', env.now - DAY, env).some((x) => x.params.host === host)) throw new PlanError('cert_today');
    const pre = await service().preflight(host);
    if (!pre.ok) throw new PlanError('cert_preflight', { why: { t: `assistant.plan.preflight.${['a_mismatch', 'aaaa_mismatch', 'aaaa_without_ipv6', 'no_records', 'caa_blocks'].includes(pre.code) ? pre.code : 'other'}` } });
    const before = s.last_error_code ? { why: reason(s.last_error_code), until: s.not_after ? { at: Date.parse(s.not_after) } : { t: 'assistant.plan.none' } } : { why: { t: `assistant.plan.cert.${s.state === 'issued' ? 'expiring' : 'pending'}` }, until: s.not_after ? { at: Date.parse(s.not_after) } : { t: 'assistant.plan.none' } };
    return { key: `cert:${host}`, texts: texts('cert_retry', { domain: host }, { before, warnings: [readable(host)] }) };
  },
  async apply({ host }) {
    // the date of the certificate there is now: only a later one is the new one
    const old = status(host).not_after || null;
    try { await service().retryHost(host); } catch (e) { if (e && e.code === 'PREFLIGHT_FAILED') throw new PlanError('cert_preflight', { why: { t: 'assistant.plan.preflight.other' } }); throw e; }
    return { old };
  },
  reached: (_p, s) => s.state === 'issued' || s.state === 'pending',
  async verify({ host }, { old }) {
    const fresh = (x) => x.state === 'issued' && (!old || (!!x.not_after && Date.parse(x.not_after) > Date.parse(old)));
    const s = await poll(() => { const x = status(host); return fresh(x) || ['failed', 'paused'].includes(x.state) ? x : null; }, TIMES.certMs);
    if (!s) return open('cert_pending', { domain: host });
    if (s.state === 'issued') return ok('cert', { domain: host, until: s.not_after ? { at: Date.parse(s.not_after) } : { t: 'assistant.plan.none' } });
    throw new PlanError('cert_failed', { why: reason(s.last_error_code) });
  },
}];
