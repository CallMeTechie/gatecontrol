'use strict';

// The history of the assistant (migration 176: assistant_conversations,
// assistant_runs). Only for the person who asked: every read and every delete
// filters by the account. What is stored is the wording that went out, the
// question as the person wrote it (without passwords) and the mapping back — all encrypted with the server key
// (utils/crypto). Never part of a backup (services/backup.js, db/preMigrationBackup.js).

const crypto = require('node:crypto');
const { getDb } = require('../../db/connection');
const { encrypt, decrypt } = require('../../utils/crypto');
const logger = require('../../utils/logger');

const db = () => getDb();
const newId = (prefix) => `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
const ID_RE = /^(?:conv|run)_[0-9a-f]{24}$/;
const isId = (v) => typeof v === 'string' && ID_RE.test(v);

function seal(v) { return encrypt(JSON.stringify(v)); }
/** null when the row cannot be read (other server key, damaged). */
function open(v) {
  if (!v) return null;
  try { return JSON.parse(decrypt(v)); } catch { logger.warn('assistant: a history entry cannot be read'); return null; }
}

// ─── Conversations ──────────────────────────────

function createConversation(userId, now = Date.now()) {
  const id = newId('conv');
  db().prepare('INSERT INTO assistant_conversations (id, user_id, created_at, updated_at) VALUES (?, ?, ?, ?)').run(id, userId, now, now);
  return id;
}

function conversation(userId, id) {
  if (!isId(id)) return null;
  return db().prepare('SELECT * FROM assistant_conversations WHERE id = ? AND user_id = ?').get(id, userId) || null;
}

/** title: the first question, as it was written; map: the mapping of the redactor. */
function saveConversation(id, { title, map }, now = Date.now()) {
  if (title !== undefined) db().prepare('UPDATE assistant_conversations SET title_encrypted = COALESCE(title_encrypted, ?) WHERE id = ?').run(seal(title), id);
  db().prepare('UPDATE assistant_conversations SET map_encrypted = ?, updated_at = ? WHERE id = ?').run(seal(map), now, id);
}

function conversations(userId, limit = 50) {
  return db().prepare(`SELECT c.*, (SELECT COUNT(*) FROM assistant_runs r WHERE r.conversation_id = c.id) AS runs,
      (SELECT COUNT(*) FROM assistant_runs r WHERE r.conversation_id = c.id AND r.state = 'running') AS running
    FROM assistant_conversations c WHERE c.user_id = ? ORDER BY c.updated_at DESC, c.rowid DESC LIMIT ?`).all(userId, limit);
}

function latestConversation(userId) {
  return conversations(userId, 1)[0] || null;
}

function deleteConversation(userId, id) {
  if (!isId(id)) return 0;
  return db().prepare('DELETE FROM assistant_conversations WHERE id = ? AND user_id = ?').run(id, userId).changes;
}

function deleteAll(userId) {
  return db().prepare('DELETE FROM assistant_conversations WHERE user_id = ?').run(userId).changes;
}

// ─── Runs ───────────────────────────────────────

function createRun(r, data, now = Date.now()) {
  const id = newId('run');
  db().prepare(`INSERT INTO assistant_runs (id, conversation_id, user_id, "trigger", state, provider, model, effort, data_encrypted, created_at)
    VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)`).run(id, r.conversationId, r.userId, r.trigger, r.provider, r.model, r.effort || null, seal(data), now);
  return id;
}

function saveRun(id, f, data) {
  db().prepare(`UPDATE assistant_runs SET state = ?, error_code = ?, lookups = ?, tainted = ?, cost_microcents = ?, estimated = ?, ended_at = ?, data_encrypted = ? WHERE id = ?`)
    .run(f.state, f.errorCode || null, f.lookups, f.tainted ? 1 : 0, f.micro, f.estimated ? 1 : 0, f.endedAt || null, seal(data), id);
}

function run(userId, id) {
  if (!isId(id)) return null;
  return db().prepare('SELECT * FROM assistant_runs WHERE id = ? AND user_id = ?').get(id, userId) || null;
}

function runsOf(conversationId) {
  return db().prepare('SELECT * FROM assistant_runs WHERE conversation_id = ? ORDER BY created_at, rowid').all(conversationId);
}

/** Runs of a server that is gone: nothing keeps them alive. → their rows */
function interrupted(exceptIds = []) {
  return db().prepare("SELECT * FROM assistant_runs WHERE state = 'running'").all().filter((r) => !exceptIds.includes(r.id));
}

/** Runs older than the setting go, conversations without a run with them. */
function prune(days, now = Date.now()) {
  const n = db().prepare("DELETE FROM assistant_runs WHERE created_at < ? AND state <> 'running'").run(now - days * 86400000).changes;
  db().prepare('DELETE FROM assistant_conversations WHERE created_at < ? AND NOT EXISTS (SELECT 1 FROM assistant_runs r WHERE r.conversation_id = assistant_conversations.id)').run(now - 3600000);
  return n;
}

/** A restored backup may give the numbers of the accounts to others: no history survives it. */
function wipe() {
  try { return db().prepare('DELETE FROM assistant_conversations').run().changes; } catch { return 0; }
}

module.exports = { isId, open, createConversation, conversation, saveConversation, conversations, latestConversation, deleteConversation, deleteAll, createRun, saveRun, run, runsOf, interrupted, prune, wipe };
