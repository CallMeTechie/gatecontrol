'use strict';

// Address assignment (DHCP), house failover and backup line from a backup, for a person to decide on the page of the gateway (tab
// „Notleitung & DHCP“). A restore only puts them down here (backupHome.js apply()); what runs at home goes on as it is. Nothing here
// switches anything on or off.
//
//   note(peerId, at, { dhcp, house, uplink })    put down; at: when the backup was made
//   view(peerId)     → { at, parts: [{ kind, changes, was_on, cannot?, trial? }] } | null
//   adopt(peerId, kind, digest, who)   digest: what was shown; something else by now → shown_changed. As if the person had typed it in, with the same checks. The backup line runs on trial while it is on
//                               (netTrial.js); for the other two a trial would prove nothing: devices keep an address for hours
//   discard(peerId, kind, digest)
//
// Kept in settings `home_from_backup`, with names and MAC addresses as in the file: who they are is looked up when it is shown.

const { getDb } = require('../db/connection');
const logger = require('../utils/logger');

const KEY = 'home_from_backup';
const KINDS = Object.freeze(['dhcp', 'house', 'uplink']);
/** The part a request names, as one of ours; anything else is refused. */
function kindOf(x) {
  switch (x) {
    case 'dhcp': return 'dhcp';
    case 'house': return 'house';
    case 'uplink': return 'uplink';
    default: throw new ProposalError('unknown_kind');
  }
}
const MAX = 200000; // of one part, as text
const DHCP = ['rangeStart', 'rangeEnd', 'excludes', 'leaseKnownH', 'leaseNewH', 'dns', 'dnsServers'];
const LINE = ['router', 'prefix', 'address', 'addressAuto'];
const LIMITS = ['testIntervalMin', 'limitMb'];

class ProposalError extends Error { constructor(code, more = {}) { super(code); this.code = code; Object.assign(this, more); } }

const features = () => require('./gatewayFeatures');
const list = (x, n = 1000) => (Array.isArray(x) ? x.slice(0, n).filter((y) => y && typeof y === 'object') : []);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const idsOf = (name) => getDb().prepare("SELECT id FROM peers WHERE name = ? AND peer_type = 'gateway'").all(name).map((r) => r.id);

function stored() {
  let v = null;
  try { v = JSON.parse(require('./settings').get(KEY, '') || '[]'); } catch { v = null; }
  const there = new Set(getDb().prepare("SELECT id FROM peers WHERE peer_type = 'gateway'").all().map((r) => r.id));
  return list(v).filter((x) => there.has(x.peer_id));
}
function store(items) { require('./settings').set(KEY, JSON.stringify(items.filter((x) => KINDS.some((k) => x[k])))); }
function note(peerId, at, parts) {
  const id = Number(peerId);
  const item = { peer_id: id, at: typeof at === 'string' && at.length < 40 && Number.isFinite(Date.parse(at)) ? at : null };
  for (const k of KINDS) if (parts[k] && typeof parts[k] === 'object' && !Array.isArray(parts[k]) && JSON.stringify(parts[k]).length <= MAX) item[k] = parts[k];
  store([...stored().filter((x) => x.peer_id !== id), item]);
}
/** Nothing of an earlier backup is to be decided there any more. */
function forget(peerId) { const l = stored(); if (l.some((x) => x.peer_id === Number(peerId))) store(l.filter((x) => x.peer_id !== Number(peerId))); }
function drop(peerId, kind) { store(stored().map((x) => { if (x.peer_id !== Number(peerId)) return x; const { [kind]: _, [`${kind}_trial`]: __, ...rest } = x; return rest; })); }

// ─── What it would be ───────────────────────────────────────────────────

const given = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined && o[k] !== null).map((k) => [k, o[k]]));
/** → { patch, changes, cannot } — cannot: { code, names? }: it does not fit what is there today */
function dhcpPart(id, p) {
  const service = require('./homeDhcp');
  const now = service.settingsOf(id);
  const next = service.normalizeSettings({ ...given(p, DHCP), reservations: list(p.reservations) });
  const changes = [];
  if (next.rangeStart !== now.rangeStart || next.rangeEnd !== now.rangeEnd) changes.push({ key: 'range', is: [next.rangeStart, next.rangeEnd], was: now.rangeStart ? [now.rangeStart, now.rangeEnd] : null });
  if (!same(next.excludes, now.excludes)) changes.push({ key: 'excludes', n: next.excludes.length });
  if (next.leaseKnownH !== now.leaseKnownH || next.leaseNewH !== now.leaseNewH) changes.push({ key: 'lease', known: next.leaseKnownH, fresh: next.leaseNewH });
  if (next.dns !== now.dns || !same(next.dnsServers, now.dnsServers)) changes.push({ key: 'dns', mode: next.dns, servers: next.dnsServers });
  const label = (r) => `${r.name || r.mac} (${r.ip})`;
  const fixed = (a, b) => a.filter((r) => !b.some((x) => x.mac === r.mac && x.ip === r.ip)).map(label);
  if (fixed(next.reservations, now.reservations).length) changes.push({ key: 'fixed', names: fixed(next.reservations, now.reservations) });
  if (now.reservations.some((r) => !next.reservations.some((x) => x.mac === r.mac))) changes.push({ key: 'fixed_gone', names: now.reservations.filter((r) => !next.reservations.some((x) => x.mac === r.mac)).map(label) });
  const patch = { ...Object.fromEntries(DHCP.map((k) => [k, next[k]])), reservations: next.reservations };
  const tel = features().telemetryOf(features().needGateway(id));
  const net = service.netOf(tel) || now.net;
  const cannot = () => {
    const other = service.roleHolder(id);
    if (other) return { code: 'other_gateway', names: [other.name] };
    if (!net) return { code: 'not_seen' };
    if (p.subnet && p.subnet !== net.subnet) return { code: 'other_net' };
    try { service.finalize(id, now, { ...now, ...patch }, patch, tel); } catch (e) { return { code: 'refused', reason: e.code }; }
    return null;
  };
  return { patch, changes, cannot: cannot(), runs: now.stage === 'on', hours: now.stage === 'on' ? Math.max(now.leaseKnownH, now.leaseNewH) : null, partners: [p.standby, p.backup].filter((n) => typeof n === 'string' && n) };
}
function housePart(id, p) {
  const service = require('./homeFailover');
  const h = service.houseOf(id);
  const now = h ? h.settings : service.normalizeSettings(null);
  const names = (Array.isArray(p.members) ? p.members.slice(0, 16) : []).filter((n) => typeof n === 'string');
  const members = names.map((n) => { const x = idsOf(n); return x.length === 1 ? x[0] : null; });
  const next = service.normalizeSettings({ ...p, stage: 'off', lb: 'off', members: members.filter(Boolean), devices: list(p.devices) });
  const gone = names.filter((n, i) => !members[i]);
  const label = (d) => d.name || d.mac;
  const changes = [];
  if (next.vip !== now.vip) changes.push({ key: 'vip', is: next.vip, was: now.vip || null });
  if (next.vipB !== now.vipB) changes.push({ key: next.vipB ? 'vip_b' : 'vip_b_gone', is: next.vipB });
  if (!same(next.members, now.members)) changes.push({ key: 'members', names });
  const added = next.devices.filter((d) => !now.devices.some((x) => x.mac === d.mac));
  const less = now.devices.filter((d) => !next.devices.some((x) => x.mac === d.mac));
  if (added.length) changes.push({ key: 'devices', names: added.map(label) });
  if (less.length) changes.push({ key: 'devices_gone', names: less.map(label) });
  if (next.allowGuests !== now.allowGuests) changes.push({ key: next.allowGuests ? 'guests' : 'guests_not' });
  if (['limitMb', 'dayLimitMb', 'rateKbit'].some((k) => next[k] !== now[k])) changes.push({ key: 'limits', month: next.limitMb, day: next.dayLimitMb });
  const patch = { vip: next.vip, members: next.members, devices: next.devices.map((d) => d.mac), allowGuests: next.allowGuests, limitMb: next.limitMb, dayLimitMb: next.dayLimitMb, rateKbit: next.rateKbit, ...(next.vipB !== now.vipB ? { vipB: next.vipB } : {}) };
  const cannot = () => {
    if (gone.length) return { code: 'gateway_gone', names: gone };
    const found = [];
    try { service.planned(id, patch, Date.now(), found); } catch (e) { found.push(e.code); }
    return found.length ? { code: found.includes('not_in_home') ? 'not_in_home' : found.includes('vip_outside') ? 'other_net' : 'refused', reason: found[0] } : null;
  };
  return { patch, changes, cannot: cannot(), runs: now.stage === 'on' };
}
function uplinkPart(id, p) {
  const service = require('./uplinkFailover');
  const now = service.settingsOf(id);
  const next = service.normalizeSettings({ ...given(p, [...LINE, ...LIMITS]) });
  if (next.addressAuto) next.address = next.router === now.router && next.prefix === now.prefix ? now.address : '';
  const changes = [];
  if (next.router !== now.router || next.prefix !== now.prefix) changes.push({ key: 'router', is: `${next.router}/${next.prefix}`, was: now.router ? `${now.router}/${now.prefix}` : null });
  if (next.addressAuto !== now.addressAuto || (!next.addressAuto && next.address !== now.address)) changes.push({ key: next.addressAuto ? 'address_auto' : 'address', is: next.address });
  if (next.testIntervalMin !== now.testIntervalMin) changes.push({ key: 'every', n: next.testIntervalMin });
  if (next.limitMb !== now.limitMb) changes.push({ key: next.limitMb ? 'limit' : 'limit_none', n: next.limitMb });
  const line = changes.some((c) => ['router', 'address', 'address_auto'].includes(c.key));
  const patch = { ...(line ? { router: next.router, prefix: next.prefix, address: next.addressAuto ? '' : next.address } : {}), ...Object.fromEntries(LIMITS.filter((k) => next[k] !== now[k]).map((k) => [k, next[k]])) };
  const tel = features().telemetryOf(features().needGateway(id));
  const cannot = () => {
    if (!next.router) return { code: 'refused', reason: 'router_required' };
    // its way to the server right now: a change would cut it off
    if (require('./netTrialGateway').onBackupLine([`gateway:uplink:${id}:router`])) return { code: 'on_backup_line' };
    try { service.finalize(id, now, { ...now, ...patch, ...(line ? { addressAuto: next.addressAuto } : {}) }, patch, tel); } catch (e) { return { code: 'refused', reason: e.code }; }
    return null;
  };
  return { patch, changes, cannot: cannot(), runs: now.enabled, on_trial: now.enabled && line };
}
/** kind: one of KINDS */
function partOf(kind, id, p) {
  switch (kind) {
    case 'dhcp': return dhcpPart(id, p);
    case 'house': return housePart(id, p);
    default: return uplinkPart(id, p);
  }
}

/** Which parts of a gateway of the file would be something to decide about today → [kind] */
function open(peerId, parts) {
  return KINDS.filter((k) => { if (!parts[k] || typeof parts[k] !== 'object') return false; try { return partOf(k, Number(peerId), parts[k]).changes.length > 0; } catch { return false; } });
}
/** Is the change of this part still on trial, and how did it end? */
function trialOf(item, kind) {
  const id = item[`${kind}_trial`];
  if (!id) return null;
  const t = getDb().prepare('SELECT id, state FROM net_trials WHERE id = ?').get(id);
  return t ? { id: t.id, state: t.state } : { id, state: 'over' };
}

function view(peerId) {
  const item = stored().find((x) => x.peer_id === Number(peerId));
  if (!item) return null;
  const parts = [];
  for (const kind of KINDS) {
    if (!item[kind]) continue;
    const trial = trialOf(item, kind);
    if (trial && ['applying', 'trial', 'returning'].includes(trial.state)) { parts.push({ kind, changes: [], trial: trial.id }); continue; }
    // „Passt so“: done
    if (trial && trial.state === 'kept') { drop(peerId, kind); continue; }
    try {
      const part = partOf(kind, Number(peerId), item[kind]);
      const { changes, cannot, runs, hours, partners, on_trial } = part;
      if (!changes.length) continue;
      parts.push({ kind, digest: digestOf(item, kind, part), changes, was_on: item[kind].on === true, runs, ...(cannot ? { cannot } : {}), ...(hours ? { hours } : {}), ...(partners && partners.length ? { partners } : {}), ...(on_trial ? { on_trial } : {}) });
    } catch (e) { logger.warn({ err: e.message, kind }, 'settings from a backup cannot be shown'); }
  }
  return parts.length ? { at: item.at, parts } : null;
}

/** What is shown of a part: what it changes, what stands against it, and what is there now */
function digestOf(item, kind, p) {
  return require('node:crypto').createHash('sha256').update(JSON.stringify([item.at, kind, p.patch, p.changes, p.cannot || null, !!p.runs, !!p.on_trial])).digest('hex').slice(0, 24);
}
/** The part that is put down; not while it is on trial. */
function need(peerId, kind) {
  const item = stored().find((x) => x.peer_id === Number(peerId));
  if (!item || !item[kind]) throw new ProposalError('not_found');
  const t = trialOf(item, kind);
  if (t && ['applying', 'trial', 'returning'].includes(t.state)) throw new ProposalError('on_trial');
  return item;
}
/** who: { userId, ip, user } → { trial: id | null } */
async function adopt(peerId, name, digest, { userId, ip, user } = {}) {
  const kind = kindOf(name);
  const id = Number(peerId);
  const item = need(id, kind);
  const part = partOf(kind, id, item[kind]);
  const { patch, changes, cannot, on_trial } = part;
  if (digest !== digestOf(item, kind, part)) throw new ProposalError('shown_changed');
  if (cannot) throw new ProposalError('cannot', { cannot });
  const meta = { ip, user };
  if (!changes.length) { drop(id, kind); return { trial: null }; }
  if (kind === 'house') require('./homeFailover').save(id, patch, meta);
  else if (!on_trial) features().set(id, kind === 'dhcp' ? { dhcp: patch } : { uplink: patch }, meta);
  else {
    let begun = null;
    await require('./netTrial').run({ place: 'gateway_uplink', gateway: id, userId, source: 'admin', change: async () => { features().set(id, { uplink: patch }, meta); },
      begun: (t) => { begun = t; store(stored().map((x) => (x.peer_id === id ? { ...x, uplink_trial: t } : x))); } });
    if (begun) return { trial: begun };
  }
  drop(id, kind);
  return { trial: null };
}
function discard(peerId, name, digest) {
  const kind = kindOf(name);
  const item = need(peerId, kind);
  if (digest !== digestOf(item, kind, partOf(kind, Number(peerId), item[kind]))) throw new ProposalError('shown_changed');
  drop(peerId, kind);
}

module.exports = { ProposalError, KINDS, note, forget, open, view, adopt, discard };
