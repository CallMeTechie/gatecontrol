'use strict';

// Web addresses whose access list is on and holds nobody (docs/groups.md): the web server lets nobody in, and somebody has to
// know. In „Probleme“ as long as it is so, at the address in the editor, and once as a notice to the administrators. The same
// for lists the update switched off, for they had kept nobody out (migration 192), until somebody says that this is meant.

const { getDb } = require('../db/connection');
const logger = require('../utils/logger');
const settings = require('./settings');

const TOLD = 'route_list_told'; // what the administrators were told of
const OFF = 'route_list_off'; // [id | { id, ok }]: switched off by the update; ok: meant like that, as long as the address is as it was then
const access = () => require('./groupAccess');
const parse = (key) => { try { const v = JSON.parse(settings.get(key, '[]')); return Array.isArray(v) ? v : []; } catch { return []; } };
const offs = () => parse(OFF).map((x) => (Number.isSafeInteger(x) ? { id: x } : x)).filter((x) => x && Number.isSafeInteger(x.id));
const nameOf = (r) => r.domain || r.label || `#${r.id}`;
const lists = () => getDb().prepare("SELECT * FROM routes WHERE enabled = 1 AND acl_enabled = 1 AND route_type <> 'l4' ORDER BY domain").all();

/** → [{ route, domain, kind }] — 'shut'; 'own': GateControl itself, its empty list does not count (groupAccess.isManagement); 'off' */
function list() {
  const out = lists().filter((r) => !access().aclRanges(r).ranges.length).map((r) => ({ route: r.id, domain: nameOf(r), kind: access().isManagement(r) ? 'own' : 'shut' }));
  for (const { id, ok } of offs()) {
    if (ok && ok === require('./routeGuard').stateOf(id)) continue;
    const r = getDb().prepare('SELECT id, domain, label FROM routes WHERE id = ? AND enabled = 1 AND acl_enabled = 0').get(id);
    if (r) out.push({ route: r.id, domain: nameOf(r), kind: 'off' });
  }
  return out;
}
/** Without these devices: → { closes, opens } names of what nobody reaches any more, and of GateControl's own when everybody would */
function without(peerIds) {
  const gone = new Set(peerIds.map(Number));
  const rows = lists().filter((r) => { const now = access().aclPeers(r); return now.length > 0 && now.every((p) => gone.has(p.peerId)); });
  const own = rows.filter((r) => access().isManagement(r));
  // … and of an IP filter that let in nothing else (deviceGrants.js)
  const closes = [...new Set([...rows.filter((r) => !own.includes(r)).map(nameOf), ...require('./deviceGrants').shutBy(peerIds.map(Number))])].sort();
  return { closes, opens: own.map(nameOf) };
}
/** „Ist so gewollt“, until who reaches it, its sign-in or its target change. → false: it is none of them */
function meant(routeId, userId = null) {
  const x = list().find((y) => y.kind === 'off' && y.route === routeId);
  if (!x) return false;
  settings.set(OFF, JSON.stringify(offs().map((y) => (y.id === routeId ? { id: y.id, ok: require('./routeGuard').stateOf(routeId) } : y))));
  require('./activity').log('route_list_off_ok', `Web address "${x.domain}": without a list of devices as intended`, { source: 'admin', severity: 'info', details: { routeId, domain: x.domain, userId } });
  return true;
}
/** A backup from before the rule: its lists mean what they meant then. ids: those that held no device in the file. */
function asBefore(db, ids) {
  const m = require('../db/migrationList').migrations.find((x) => x.name === 'route_list_off');
  db.exec(m.sql);
  m.run(db, new Set(ids));
}

const SAY = { shut: ['route_list_empty', 'Nobody gets in, the access list holds no device'], own: ['route_list_own', 'Everybody gets to the sign-in page of GateControl, the access list holds no device'],
  off: ['route_list_off', 'The access list kept nobody out and is switched off now'] };
/** At the start, after a backup was put in, and when a list may have become empty: what nobody was told of yet, one notice for each kind. Never throws. */
function report() {
  try {
    // switched on again, or gone: not one of the update any more, whatever becomes of it later
    const left = offs().filter((x) => getDb().prepare('SELECT 1 FROM routes WHERE id = ? AND acl_enabled = 0').get(x.id));
    if (left.length !== parse(OFF).length) settings.set(OFF, JSON.stringify(left));
    const now = list();
    const told = parse(TOLD);
    const key = (x) => `${x.kind}:${x.route}:${x.domain}`;
    for (const [kind, [type, message]] of Object.entries(SAY)) {
      const fresh = now.filter((x) => x.kind === kind && !told.includes(key(x)));
      if (fresh.length) require('./activity').log(type, `${message}: ${fresh.map((x) => x.domain).join(', ')}`, { source: 'system', severity: 'warning', details: { items: fresh.slice(0, 50).map((x) => ({ routeId: x.route, host: x.domain })), count: fresh.length } });
    }
    if (JSON.stringify(now.map(key)) !== JSON.stringify(told)) settings.set(TOLD, JSON.stringify(now.map(key)));
  } catch (err) { logger.warn({ err: err.message }, 'empty access lists not looked at'); }
}

module.exports = { list, without, meant, report, asBefore, TOLD, OFF };
