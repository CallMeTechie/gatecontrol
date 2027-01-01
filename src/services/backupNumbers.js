'use strict';

// Numbers of people and groups after a backup of another server was put in. That server may have gone on after the backup, with people
// and groups this one knows nothing of: their numbers are on storage targets and in the apps. New ones here begin far above, at the
// seconds since 2020, so that none of them is given twice. On the same server the database goes on counting by itself.

const START = Date.UTC(2020, 0, 1);
const MAX = 2000000000; // no clock makes them longer than 31 bits
const TABLES = ['users', 'groups'];

/**
 * Is the backup of another server? own: the secret this one had, file: the one in the file (services/installation.js). A file from
 * before it was in there: of another one when nobody in it is somebody of today. today, people: [{ id | user_ref, created_at }]
 */
function elsewhere({ own, file, today, people }) {
  if (file) return file !== own;
  const here = new Set(today.map((u) => `${u.id} ${u.created_at}`));
  return !(people || []).some((u) => u && here.has(`${u.user_ref} ${u.created_at}`));
}

/** Inside the restore, after the last row. */
function goOn(db, now = Date.now()) {
  const from = Math.min(MAX, Math.floor((now - START) / 1000) || 0);
  for (const t of TABLES) {
    if (db.prepare('UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = ?').run(from, t).changes) continue;
    db.prepare(`INSERT INTO sqlite_sequence (name, seq) SELECT ?, MAX(?, COALESCE(MAX(id), 0)) FROM ${t}`).run(t, from);
  }
}

module.exports = { elsewhere, goOn, TABLES };
