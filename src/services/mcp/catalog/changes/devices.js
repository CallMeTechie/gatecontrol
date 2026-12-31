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

const TAGS_MAX = 20;
const TAG = /^[\p{L}\p{N}][\p{L}\p{N} ._+#/-]{0,63}$/u;
/** Comma separated, one spelling: no doubles, no blanks around. */
function tagsOf(v) {
  const list = [...new Map(String(v || '').split(',').map((t) => t.trim()).filter(Boolean).map((t) => [t.toLowerCase(), t])).values()];
  if (list.length > TAGS_MAX || list.some((t) => !TAG.test(t))) throw new McpError('params', { field: 'tags', reason: 'invalid' });
  return list.join(', ');
}
/** A device with everything that counts for whoever sees it named. */
function deviceState(id, more = () => ({})) {
  const p = getDb().prepare('SELECT * FROM peers WHERE id = ?').get(id);
  if (!p) throw new McpError('not_found', { field: 'id' });
  return { name: p.name, gateway: p.peer_type === 'gateway', owner: p.user_id, sum: place.sum(DEVICE.map((k) => p[k] ?? null)), ...more(p) };
}
const ownerName = (id) => { const u = id === null ? null : getDb().prepare('SELECT username, display_name FROM users WHERE id = ?').get(id); return u ? u.display_name || u.username : null; };
/** Not at a device of the person, nor at the computer Claude works on: that would be its own access. */
const notOwn = (id, now, ctx) => { if ((now.owner !== null && now.owner === ctx.userId) || id === ctx.access.peer_id) throw new McpError('refused'); };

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
  'peers.tag': {
    route: 'PUT /peers/:id', partial: true, area: 'devices', effect: 'change', always: false, why: 'Tags only sort the list; nobody gets access by one.',
    de: 'Tags eines Geräts setzen', en: 'Set the tags of a device',
    params: { id: { type: 'id', say: 'Number of the device from peers.list' }, tags: { type: 'text', max: 500, say: `All tags it should have, separated by commas, at most ${TAGS_MAX}; empty removes them. The ones it has now are in peers.get` } },
    clean: (p) => ({ ...p, tags: tagsOf(p.tags) }),
    state: ({ id }) => deviceState(id, (p) => ({ tags: p.tags || '' })),
    plan(p, now, ctx) {
      if (p.tags === now.tags) throw new McpError('no_change');
      return {
        target: `peer:${p.id}`, did: ['tagged', { device: now.name }],
        lines: [['device', { device: names.deviceOf(p.id) }], ['old_tags', now.tags || '–'], ['new_tags', p.tags || '–']],
        always: now.owner !== null && now.owner === ctx.userId,
        undo: { function: 'peers.tag', params: { id: p.id, tags: now.tags } },
      };
    },
    reached: (p, now) => now.tags === p.tags,
    call: ({ id, tags }) => ({ params: { id }, body: { tags } }),
    out: (b) => ({ id: b.peer.id, tags: b.peer.tags || '' }),
  },
  'peers.hostname': {
    route: 'PATCH /peers/:id/hostname', area: 'devices', effect: 'change',
    de: 'Name eines Geräts im VPN ändern (DNS)', en: 'Change the name of a device in the VPN (DNS)',
    params: { id: { type: 'id', say: 'Number of the device from peers.list' }, hostname: { type: 'text', max: 63, say: 'Lower case letters, digits and hyphens; empty removes it' } },
    clean: (p) => ({ ...p, hostname: p.hostname.toLowerCase() }),
    state: ({ id }) => deviceState(id, (p) => ({ hostname: p.hostname || '', source: p.hostname_source || null })),
    plan(p, now, ctx) {
      if (p.hostname === now.hostname.toLowerCase()) throw new McpError('no_change');
      // said now, not after somebody confirmed it. Nothing is written: the reservation has nothing to do
      if (p.hostname) {
        const dns = require('../../../dns');
        try { dns.reserveUniqueHostname(p.hostname, p.id, () => {}, { onClash: 'reject' }); } catch (e) {
          const taken = e instanceof dns.HostnameUnavailableError;
          throw new McpError('params', { field: 'hostname', reason: !taken ? 'invalid' : (require('../../accesses').areasOf(ctx.access).read === 'off' ? 'not_possible' : 'taken') });
        }
      }
      return {
        target: `peer:${p.id}`, claims: p.hostname ? [`hostname:${p.hostname}`] : [], did: ['hostname', { device: now.name, to: p.hostname || '–' }],
        lines: [['device', { device: names.deviceOf(p.id) }], ['old_hostname', now.hostname || '–'], ['new_hostname', p.hostname || '–']],
        warnings: ['hostname_moves'],
        undo: { function: 'peers.hostname', params: { id: p.id, hostname: now.hostname } },
      };
    },
    reached: (p, now) => now.hostname === p.hostname,
    call: ({ id, hostname }) => ({ params: { id }, body: { hostname: hostname || null } }),
    out: (b) => ({ id: b.peer.id, hostname: b.peer.hostname || null }),
  },
  'peers.switch': {
    route: 'PUT /peers/:id/toggle', area: 'devices', effect: 'change',
    de: 'Gerät oder Gateway ein- oder ausschalten', en: 'Switch a device or gateway on or off',
    params: { id: { type: 'id', say: 'Number of the device from peers.list' }, on: { type: 'boolean', say: 'true: it may connect to the VPN, false: it may not' } },
    state: ({ id }) => deviceState(id, (p) => ({ enabled: p.enabled === 1, address: String(p.allowed_ips).split(',')[0].trim().split('/')[0], ownerName: ownerName(p.user_id),
      // what is not reachable without it
      behind: getDb().prepare('SELECT COUNT(*) AS n FROM routes WHERE enabled = 1 AND (peer_id = ? OR target_peer_id = ?)').get(id, id).n })),
    plan(p, now, ctx) {
      notOwn(p.id, now, ctx);
      if (now.enabled === p.on) throw new McpError('no_change');
      return {
        target: `peer:${p.id}`, did: [p.on ? 'device_on' : 'device_off', { device: now.name }],
        lines: [['device', { device: names.deviceOf(p.id), rest: now.address }], ...(now.ownerName ? [['belongs_to', now.ownerName]] : []), ...(now.behind ? [['behind', { word: now.behind === 1 ? 'addresses_1' : 'addresses_n', n: now.behind }, ...(p.on ? [] : ['warn'])]] : [])],
        warnings: p.on ? ['device_gets_in'] : [now.gateway ? 'gateway_goes' : 'device_goes'],
        undo: { function: 'peers.switch', params: { id: p.id, on: now.enabled } },
      };
    },
    reached: (p, now) => now.enabled === p.on,
    // the endpoint turns it over, whatever it is: looked at once more right before
    async run(p, before, ctx) {
      if (deviceState(p.id, (x) => ({ enabled: x.enabled === 1 })).enabled === p.on) throw new McpError('no_change');
      const b = await ctx.call('PUT /peers/:id/toggle', { params: { id: p.id } });
      return { id: p.id, on: b.peer.enabled === 1 };
    },
  },
};
