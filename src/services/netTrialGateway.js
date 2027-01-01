'use strict';

// Settings of a gateway for a network change on trial (netTrial.js): exactly these fields, each under a key of its own, and
// nothing else of what stands in the same row. What somebody changes beside them meanwhile stays.
//
//   key   'gateway:<kind>:<peer id>:<field>' → the value as JSON, null when the gateway is gone

const { getDb } = require('../db/connection');
const logger = require('../utils/logger');

const KINDS = Object.freeze({
  // one filter for a home: every gateway of it
  dns: { fields: ['enabled'], gateways: (id) => require('./homeNetwork').homeOf(id), get: (id) => require('./homeDns').get(id), put: (id, v) => require('./homeDns').putBack(id, v) },
  uplink: { fields: ['enabled', 'router', 'prefix', 'address', 'addressAuto'], gateways: (id) => [Number(id)], get: (id) => require('./gatewayFeatures').get(id).uplink, put: (id, v) => require('./gatewayFeatures').putBack(id, 'uplink', v) },
});
/**
 * Does one of these gateways reach the server over its backup line now? Then the old settings of that line must not go there:
 * with a router that does not work it would be cut off until the main line is back. By its last switch or by what it last said.
 */
function onBackupLine(keys) {
  return gatewaysOf(keys.filter((k) => (parse(k) || {}).kind === 'uplink')).some((id) => {
    if (!there(id)) return false;
    const [line, f] = [require('./uplinkFailover'), require('./gatewayFeatures')];
    const said = line.statusOf(f.telemetryOf(f.needGateway(id)));
    return line.lineOf(id).active === 'backup' || (!!said && said.active === 'backup');
  });
}
const RE = /^gateway:([a-z]+):(\d+):([A-Za-z]+)$/;
const is = (key) => key.startsWith('gateway:');
function parse(key) {
  const m = RE.exec(key);
  return m && Object.hasOwn(KINDS, m[1]) && KINDS[m[1]].fields.includes(m[3]) ? { kind: m[1], id: Number(m[2]), field: m[3] } : null;
}
const there = (id) => !!getDb().prepare("SELECT 1 FROM peers WHERE id = ? AND peer_type = 'gateway'").get(id);

const keysOf = (kind, id) => KINDS[kind].gateways(id).flatMap((g) => KINDS[kind].fields.map((f) => `gateway:${kind}:${g}:${f}`));
const gatewaysOf = (keys) => [...new Set(keys.map(parse).filter(Boolean).map((k) => k.id))];
function read(key) {
  const k = parse(key);
  return k && there(k.id) ? JSON.stringify(KINDS[k.kind].get(k.id)[k.field] ?? null) : null;
}
/** values: { key: JSON | null } — the fields of one gateway in one go */
function write(values) {
  const rows = new Map();
  for (const [key, v] of Object.entries(values)) {
    const k = parse(key);
    if (!k || v === null || !there(k.id)) continue;
    const at = `${k.kind}:${k.id}`;
    rows.set(at, { ...k, fields: { ...(rows.get(at) || {}).fields, [k.field]: JSON.parse(v) } });
  }
  for (const r of rows.values()) KINDS[r.kind].put(r.id, r.fields);
}
/** The same values by gateway: '<kind>:<peer id>' → { field: value } */
function fieldsOf(values) {
  const out = Object.create(null);
  for (const [key, v] of Object.entries(values)) { const k = parse(key); if (k && v !== null) (out[`${k.kind}:${k.id}`] ||= Object.create(null))[k.field] = JSON.parse(v); }
  return out;
}
/** The gateways fetch their settings; one that is away does it when it is back. Nothing here is worth a second try. */
function tell(keys) { for (const id of gatewaysOf(keys)) { try { require('./gatewayFeatures').notifyGateway(id); } catch (e) { logger.debug({ err: e.message, id }, 'net trial: gateway not told'); } } }
/** Somebody has written settings of a gateway: what of it a trial may be about, and has changed. (netTrial.js wrote) */
function changed(kind, id, before, after) {
  return KINDS[kind].fields.filter((f) => JSON.stringify(before[f]) !== JSON.stringify(after[f])).map((f) => [`gateway:${kind}:${Number(id)}:${f}`, JSON.stringify(after[f] ?? null)]);
}

module.exports = { KINDS, fieldsOf, is, keysOf, gatewaysOf, onBackupLine, read, write, tell, changed };
