'use strict';

const { when, FILTER_EMPTY } = require('./common');

const MAX = 80;

module.exports = [
  {
    name: 'vpn_devices', level: 'read', risk: 'none', area: 'people', foreignText: true,
    description: 'VPN-Geräte mit Besitzer, ob sie verbunden sind, letztem Kontakt und ob die App veraltet ist. filter schränkt auf Gerätenamen ein, die den Text enthalten, oder mit einem Platzhalter wie [Person-n] auf einen Besitzer.',
    input: { type: 'object', properties: { filter: { type: 'string', maxLength: 100 } } },
    async run({ filter }, ctx) {
      const updates = require('../../clientUpdates');
      const policy = updates.getPolicy();
      const rows = (await require('../../peers').getAll({ limit: 2000, type: 'client' })).filter((p) => ctx.fits(filter, () => [ctx.name(p.name), ctx.person(p.user_id) || '']));
      const list = rows.slice(0, MAX).map((p) => {
        const d = updates.decoratePeer(p, policy);
        return {
          Gerät: ctx.name(p.name), Besitzer: ctx.person(p.user_id) || 'niemand', eingeschaltet: p.enabled === 1, Zustand: p.isOnline ? 'verbunden' : 'getrennt',
          'Letzter Kontakt': when(p.latestHandshake) || 'nie', 'App-Version': p.client_version ? (d.client_update_available || d.client_below_min ? `veraltet (${ctx.version(p.client_version) || '?'})` : 'aktuell') : undefined,
        };
      });
      return { data: { Geräte: list.length ? list : (filter ? FILTER_EMPTY : 'keine'), 'Weitere Geräte': rows.length > MAX ? rows.length - MAX : undefined }, sources: [{ kind: 'tool', target: { id: 'peers' } }] };
    },
  },
];
