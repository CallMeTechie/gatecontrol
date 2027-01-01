'use strict';

// Counters of GateControl's own database after a backup was put in. Somebody outside keeps these numbers: an app the last notification it
// got (lower ones do not reach it), a plugin the accesses and places it knows and how far it read the changes of its files. On another
// server they would begin anew. So they go on at the seconds since 2020, never lower than they are. People and groups: backupNumbers.js.

const { floor } = require('./counterFloor');

const TABLES = Object.freeze(['notification_deliveries', 'notifications', 'api_tokens', 'user_places', 'plugin_media_changes']);

/** Inside the restore, after the last row. */
function goOn(db, now = Date.now()) {
  const from = floor(now);
  for (const t of TABLES) {
    if (!db.prepare('UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = ?').run(from, t).changes) db.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run(t, from);
  }
}

module.exports = { goOn, TABLES };
