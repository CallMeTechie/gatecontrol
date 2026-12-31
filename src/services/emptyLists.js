'use strict';

// Web addresses whose access list is on and holds nobody (docs/groups.md): the web server lets nobody in, and somebody has to
// know. In „Probleme“ as long as it is so, at the address in the editor, and once as a notice to the administrators.

const { getDb } = require('../db/connection');
const logger = require('../utils/logger');
const settings = require('./settings');

const TOLD = 'route_list_empty_told';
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
      require('./activity').log('route_list_empty', `Nobody gets in, the access list holds no device: ${fresh.map((x) => x.domain).join(', ')}`, {
        source: 'system', severity: 'warning', details: { items: fresh.slice(0, 50).map((x) => ({ routeId: x.route, host: x.domain })), count: fresh.length },
      });
    }
    const keys = JSON.stringify(now.map(key));
    if (keys !== JSON.stringify(told)) settings.set(TOLD, keys);
  } catch (err) { logger.warn({ err: err.message }, 'empty access lists not looked at'); }
}

module.exports = { list, without, report, TOLD };
