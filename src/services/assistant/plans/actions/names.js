'use strict';

const { texts, ok } = require('./common');
const { PlanError } = require('../errors');
const { getDb } = require('../../../../db/connection');
const { validatePeerName, sanitize } = require('../../../../utils/validate');

function read({ id }) {
  const p = getDb().prepare('SELECT id, name, peer_type FROM peers WHERE id = ?').get(id);
  if (!p) throw new PlanError('gone');
  return { id: p.id, name: p.name, gateway: p.peer_type === 'gateway' };
}

/** The rules of the portal, and no name that differs from another one only in upper and lower case. */
function checkName(id, name) {
  if (validatePeerName(name)) throw new PlanError('name_invalid');
  if (getDb().prepare('SELECT 1 FROM peers WHERE name = ? COLLATE NOCASE AND id <> ?').get(sanitize(name), id)) throw new PlanError('name_taken');
}

const action = (id, gateway, input, find, hint) => ({
  id, area: 'names', risk: 'low', reversible: 'yes', readArea: gateway ? 'gateways' : 'people', input: { ...input, name: { type: 'string', maxLength: 100 } }, hint, renames: true, read,
  resolve(a, t) {
    const target = find(a, t);
    const v = t.value(a.name, 'name_invalid');
    return { id: target.id, name: sanitize(v.value), ...(v.by ? { by: v.by } : {}) };
  },
  prepare(p) {
    const now = read(p);
    if (now.gateway !== gateway) throw new PlanError('gone');
    if (now.name === p.name) throw new PlanError('already');
    checkName(p.id, p.name);
    return { key: `${gateway ? 'gateway' : 'device'}:${p.id}`, texts: texts(id, { from: now.name, to: p.name }, { warnings: [p.by && ['assistant_value', { value: p.name }]] }) };
  },
  async apply(p) { await require('../../../peers').update(p.id, { name: p.name }); return {}; },
  reached: (p, s) => s.name === p.name,
  async verify(p) { return ok('renamed', { name: p.name }); },
  async undo(p, before) { checkName(p.id, before.name); await require('../../../peers').update(p.id, { name: before.name }); },
});

module.exports = [
  action('device_rename', false, { device: { type: 'string', maxLength: 200 } }, (a, t) => t.device(a.device), 'VPN-Gerät umbenennen. device: jetziger Name, name: neuer Name (Buchstaben ohne Umlaute, Ziffern, Leerzeichen, Punkt, Bindestrich)'),
  action('gateway_rename', true, { gateway: { type: 'integer', minimum: 1 } }, (a, t) => t.gateway(a.gateway), 'Gateway umbenennen. gateway, name: neuer Name'),
];
