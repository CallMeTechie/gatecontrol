'use strict';

// The counters of a plugin's database (AUTOINCREMENT). Apps, widgets and other plugins keep the numbers of a plugin's entries. A database
// that was put in from a backup, or begins anew, has forgotten which ones it had given out since: before its plugin starts, every counter
// goes up to the seconds since 2020, so that a number never means another entry. Never down, and in no other case.
//
// How it is known: a restore says so (due), a new file knows it itself (dbWorker.js), and both this database and the plugin's count the
// starts — a file somebody copied back is behind. What could not be done is done before the next start; until then the plugin stays off.

const fs = require('node:fs');
const path = require('node:path');
const logger = require('../../utils/logger');
const { dbDir } = require('./constants');
const { floor } = require('../counterFloor');

// lists that devices read on from their last number, and that an older version of the plugin has without `_gaps` (dbWorker.js counters)
const FOLLOW = { 'gatecontrol-drive': ['changes'] };
const KEY = 'plugins.counters.';
const keyOf = (id) => `${KEY}${id}`;
/** Of this server and the databases that lie here: in no backup, and a restore leaves it as it is (services/backup.js). */
const ofHere = (key) => String(key).startsWith(KEY);

const settings = () => require('../settings');
function read(id) {
  try { const v = JSON.parse(settings().get(keyOf(id), '{}')); return { runs: Number.isSafeInteger(v.runs) ? v.runs : 0, due: v.due === true }; } catch { return { runs: 0, due: false }; }
}
const write = (id, v) => settings().set(keyOf(id), JSON.stringify(v));

const followed = (id) => FOLLOW[id] || [];

/** The database of plugin `id` is about to be replaced by one of a backup. */
const due = (id) => write(id, { ...read(id), due: true });
/** Its data is gone for good. */
const forget = (id) => require('../../db/connection').getDb().prepare('DELETE FROM settings WHERE key = ?').run(keyOf(id));

/** Before every start of plugin `id`. Throws when a counter that has to go up does not. */
async function ready(id) {
  const st = read(id);
  // no database: nothing to count
  if (!st.due && !fs.existsSync(path.join(dbDir(id), 'plugin.db'))) return;
  const registry = require('./registry');
  let r;
  try { r = await require('./storage').forPlugin(id).call('counters', { ...st, floor: floor(), follow: followed(id) }); } catch (e) {
    registry.addLog(id, 'error', `not started: the counters of its database could not be checked (${String(e.message).slice(0, 200)}) — tried again at the next start`);
    throw e;
  }
  write(id, { runs: r.runs, due: false });
  if (r.raised) {
    registry.addLog(id, 'info', `new entries get numbers from ${r.floor} on (${r.raised} tables, the database was restored or is new)`);
    logger.info({ plugin: id, tables: r.raised, from: r.floor }, 'plugin counters raised');
  }
}

module.exports = { followed, due, forget, ready, ofHere };
