'use strict';

const { when, version } = require('./common');
const { getDb } = require('../../../db/connection');

const MAX = 80;

module.exports = [
  {
    name: 'vpn_devices', level: 'read', risk: 'none', area: 'people', foreignText: true,
    description: 'VPN-Geräte mit Besitzer, ob sie verbunden sind, letztem Kontakt und ob die App veraltet ist. filter schränkt auf Geräte oder Besitzer ein, die den Text enthalten (auch ein Platzhalter wie [Person-n]).',
    input: { type: 'object', properties: { filter: { type: 'string', maxLength: 100 } } },
    async run({ filter }, ctx) {
      const f = String(filter || '').trim().toLowerCase();
      const users = new Map(getDb().prepare('SELECT id, username, display_name FROM users').all().map((u) => [u.id, u]));
      const updates = require('../../clientUpdates');
      const policy = updates.getPolicy();
      const rows = (await require('../../peers').getAll({ limit: 2000, type: 'client' })).filter((p) => {
        if (!f) return true;
        const u = users.get(p.user_id);
        return [p.name, u && u.display_name, u && u.username].some((x) => String(x || '').toLowerCase().includes(f));
      });
      const list = rows.slice(0, MAX).map((p) => {
        const u = users.get(p.user_id);
        const d = updates.decoratePeer(p, policy);
        return {
          Gerät: ctx.name(p.name), Besitzer: u ? u.display_name || u.username : 'niemand', eingeschaltet: p.enabled === 1, Zustand: p.isOnline ? 'verbunden' : 'getrennt',
          'Letzter Kontakt': when(p.latestHandshake) || 'nie', 'App-Version': p.client_version ? (d.client_update_available || d.client_below_min ? `veraltet (${version(p.client_version) || '?'})` : 'aktuell') : undefined,
        };
      });
      return { data: { Geräte: list.length ? list : 'keine gefunden', 'Weitere Geräte': rows.length > MAX ? rows.length - MAX : undefined }, sources: [{ kind: 'tool', target: { id: 'peers' } }] };
    },
  },
];
