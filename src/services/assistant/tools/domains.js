'use strict';

const { when, say, code } = require('./common');

const CERT = { issued: 'gültig', pending: 'wird beantragt', failed: 'gescheitert', paused: 'angehalten nach mehreren Fehlern', internal: 'intern', none: 'keins nötig' };
const MAX = 80;

module.exports = [
  {
    name: 'routes_and_certificates', level: 'read', risk: 'none', area: 'domains', foreignText: true,
    description: 'Alle Weiterleitungen (Domains) mit an/aus und Ziel-Gateway und die Zertifikate mit Ablauf und Fehlerart. filter schränkt auf Domains ein, die den Text enthalten.',
    input: { type: 'object', properties: { filter: { type: 'string', maxLength: 100, description: 'Teil einer Domain, auch ein Platzhalter wie [Domain-n]' } } },
    async run({ filter }, ctx) {
      const f = String(filter || '').trim().toLowerCase();
      const fits = (d) => !f || String(d || '').toLowerCase().includes(f);
      const routes = require('../../routes').getAll({ limit: 1000 }).filter((r) => fits(r.domain));
      const tls = require('../../tlsGuard').listStatus().hosts.filter((h) => fits(h.host) && h.kind !== 'none');
      const cert = (h) => ({
        Zustand: CERT[h.state] || code(h.state), 'Gültig bis': when(h.not_after), 'Tage übrig': h.days_left,
        Fehler: h.last_error_code ? say(ctx.lang, `tls.err.${code(h.last_error_code)}`, code(h.last_error_code)) : undefined, 'Letzter Versuch': h.last_error_code ? when(h.last_attempt_at) : undefined,
      });
      // what needs attention first, then the shortest time left
      const rank = (h) => (h.state === 'failed' || h.state === 'paused' ? -1 : (h.days_left == null ? 9999 : h.days_left));
      return {
        data: {
          Weiterleitungen: routes.length ? routes.slice(0, MAX).map((r) => ({
            Domain: r.domain || `ohne Domain (Eintrag ${r.id})`, Art: r.route_type === 'l4' ? 'TCP/UDP' : 'Web', an: r.enabled === 1,
            Ziel: r.target_kind === 'gateway' ? (r.target_peer_name ? `Gateway ${ctx.name(r.target_peer_name)}` : 'Gateway-Verbund') : 'VPN-Gerät oder Server',
          })) : 'keine',
          'Weitere Weiterleitungen': routes.length > MAX ? routes.length - MAX : undefined,
          Zertifikate: tls.length ? tls.sort((a, b) => rank(a) - rank(b)).slice(0, MAX).map((h) => ({ Domain: h.host, ...cert(h) })) : 'keine',
        },
        sources: [{ kind: 'tool', target: { id: tls.some((h) => rank(h) < 0) ? 'certificates' : 'routes' } }],
      };
    },
  },
];
