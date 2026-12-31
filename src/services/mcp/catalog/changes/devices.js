'use strict';

// Devices and gateways.

const { getDb } = require('../../../../db/connection');
const config = require('../../../../../config/default');
const { McpError } = require('../../errors');
const names = require('../../names');
const place = require('./place');
const { validatePeerName } = require('../../../../utils/validate');

const NAME = { type: 'text', max: 63, say: 'New name: letters, digits, spaces, hyphens, underscores; not like an address and not like another device' };
/** Counts for whoever sees the device named here: what it is and where. Not when it was last there. */
const DEVICE = ['name', 'description', 'allowed_ips', 'enabled', 'peer_type', 'user_id', 'group_id', 'hostname', 'tags', 'expires_at'];

/** A name like the one GateControl is opened with: people would take the device for it. */
function likeGateControl(name) {
  let host = '';
  try { host = new URL(config.app.baseUrl || '').hostname.toLowerCase(); } catch { host = ''; }
  const n = name.toLowerCase().replace(/[\s_]+/g, '-');
  return n === 'gatecontrol' || (!!host && (n === host || n === host.split('.')[0]));
}

module.exports = {
  'peers.rename': {
    route: 'PUT /peers/:id', partial: true, area: 'devices', effect: 'change', always: false, why: 'A name and a note change nobody\'s access and are taken back at once.',
    de: 'Name oder Notiz eines Geräts ändern', en: 'Change the name or the note of a device',
    params: { id: { type: 'id', say: 'Number of the device from peers.list' }, name: { ...NAME, optional: true }, description: { type: 'text', max: 255, optional: true, say: 'Note; empty removes it' } },
    state({ id }) {
      const p = getDb().prepare("SELECT * FROM peers WHERE id = ?").get(id);
      if (!p) throw new McpError('not_found', { field: 'id' });
      return { name: p.name, description: p.description || '', gateway: p.peer_type === 'gateway', owner: p.user_id, sum: place.sum(DEVICE.map((k) => p[k] ?? null)) };
    },
    plan(p, now, ctx) {
      const no = (reason) => new McpError('params', { field: 'name', reason });
      if (p.name !== undefined && p.name !== now.name) {
        if (validatePeerName(p.name)) throw no('invalid');
        // back to the name it had is always allowed
        if (!ctx.undo && names.looksLikeAddress(p.name)) throw no('looks_like_address');
        if (ctx.undo ? getDb().prepare('SELECT 1 FROM peers WHERE name = ? AND id <> ?').get(p.name, p.id) : names.twin(p.name, p.id)) throw no(require('../../accesses').areasOf(ctx.access).read === 'off' ? 'not_possible' : 'taken'); // no way to find out names one may not look at
      }
      const name = p.name !== undefined && p.name !== now.name;
      const note = p.description !== undefined && p.description !== now.description;
      if (!name && !note) throw new McpError('no_change');
      return {
        target: `peer:${p.id}`,
        claims: name ? [`name:${names.fold(p.name)}`] : [],
        lines: [['device', { device: names.deviceOf(p.id) }], ...(name ? [['new_name', p.name]] : []), ...(note ? [['old_note', now.description || '–'], ['new_note', p.description || '–']] : [])],
        did: name ? ['renamed', { from: now.name, to: p.name }] : ['noted', { device: now.name }],
        // of the person the access belongs to: always asked; and a name that could be taken for GateControl
        always: (now.owner !== null && now.owner === ctx.userId) || (name && likeGateControl(p.name)),
        undo: { function: 'peers.rename', params: { id: p.id, ...(name ? { name: now.name } : {}), ...(note ? { description: now.description } : {}) } },
      };
    },
    reached: (p, now) => (p.name === undefined || now.name === p.name) && (p.description === undefined || now.description === p.description),
    call: ({ id, ...body }) => ({ params: { id }, body }),
    out: (b) => ({ id: b.peer.id, name: b.peer.name, description: b.peer.description }),
  },
};
