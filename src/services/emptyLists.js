'use strict';

// Web addresses whose access list is on and holds nobody (docs/groups.md): the web server lets nobody in, and somebody has to
// know. In „Probleme“ as long as it is so, at the address in the editor, and once as a notice to the administrators.

const { getDb } = require('../db/connection');
const logger = require('../utils/logger');
const settings = require('./settings');

const TOLD = 'route_list_empty_told';
const OFF = 'route_list_off_told'; // ids of migration 192: switched off for they restricted nothing, not told yet
const lists = () => getDb().prepare("SELECT id, domain, label, acl_enabled, acl_people, user_ids, route_type FROM routes WHERE enabled = 1 AND acl_enabled = 1 AND route_type <> 'l4' ORDER BY domain").all();
const access = () => require('./groupAccess');
const isEmpty = (r) => !access().aclRanges(r).ranges.length;
const nameOf = (r) => r.domain || r.label || `#${r.id}`;

/** → [{ route, domain, shut }] — shut: false, it is the address of GateControl itself (groupAccess.isManagement) */
const list = () => lists().filter(isEmpty).map((r) => ({ route: r.id, domain: nameOf(r), shut: !access().isManagement(r) }));
/** What nobody would reach any more without these devices. → names */
function without(peerIds) {
  const gone = new Set(peerIds.map(Number));
  return lists().filter((r) => { const now = access().aclPeers(r); return now.length > 0 && now.every((p) => gone.has(p.peerId)) && !access().isManagement(r); }).map(nameOf);
}

const say = (type, message, rows) => require('./activity').log(type, `${message}: ${rows.map((x) => x.domain).join(', ')}`, {
  source: 'system', severity: 'warning', details: { items: rows.slice(0, 50).map((x) => ({ routeId: x.route, host: x.domain })), count: rows.length },
});
/** A backup from before the rule: its lists mean what they meant then. */
function asBefore(db) {
  const m = require('../db/migrationList').migrations.find((x) => x.name === 'route_list_off');
  db.exec(m.sql);
  m.run(db);
}

/** At the start, after a backup was put in and after devices were deleted: those nobody was told of yet, in one notice. Never throws. */
function report() {
  try {
    const now = list().filter((x) => x.shut);
    let told = [];
    try { told = JSON.parse(settings.get(TOLD, '[]')); } catch { told = []; }
    if (!Array.isArray(told)) told = [];
    const key = (x) => `${x.route}:${x.domain}`;
    const fresh = now.filter((x) => !told.includes(key(x)));
    if (fresh.length) {
      say('route_list_empty', 'Nobody gets in, the access list holds no device', fresh);
    }
    let off = [];
    try { off = JSON.parse(settings.get(OFF, '[]')); } catch { off = []; }
    if (Array.isArray(off) && off.length) {
      const rows = off.map((id) => getDb().prepare('SELECT id, domain, label FROM routes WHERE id = ? AND acl_enabled = 0').get(id)).filter(Boolean).map((r) => ({ route: r.id, domain: nameOf(r) }));
      if (rows.length) say('route_list_off', 'The access list restricted no device and is switched off now, everything else stays as it was', rows);
      settings.set(OFF, '[]');
    }
    const keys = JSON.stringify(now.map(key));
    if (keys !== JSON.stringify(told)) settings.set(TOLD, keys);
  } catch (err) { logger.warn({ err: err.message }, 'empty access lists not looked at'); }
}

module.exports = { list, without, report, asBefore, TOLD, OFF };
