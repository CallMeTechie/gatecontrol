'use strict';

// How often an access looked something up: per hour and function, never what it saw. More than PER_HOUR and it waits
// for the next hour — far above what work needs, but it bounds how much of the network can be carried off.

const { getDb } = require('../../db/connection');
const notices = require('./notices');
const { McpError } = require('./errors');

const PER_HOUR = 600;
const HOUR = 3600000;
const KEEP = 90 * 24;

const sum = (accessId, hour) => getDb().prepare('SELECT COALESCE(SUM(n), 0) AS n FROM mcp_reads WHERE access_id = ? AND hour = ?').get(accessId, hour).n;

/** Counted before it is looked up. Throws too_many_reads. */
function count(accessId, id, now = Date.now()) {
  const hour = Math.floor(now / HOUR);
  const n = sum(accessId, hour);
  if (n >= PER_HOUR) throw new McpError('too_many_reads', { again: new Date((hour + 1) * HOUR).toISOString() });
  getDb().prepare('INSERT INTO mcp_reads (access_id, hour, function, n) VALUES (?, ?, ?, 1) ON CONFLICT(access_id, hour, function) DO UPDATE SET n = n + 1').run(accessId, hour, id);
  if (n + 1 === PER_HOUR) notices.log('mcp_reads_paused', 'Claude Code looked up very much this hour and waits for the next', { accessId, reads: PER_HOUR }, { source: 'claude', severity: 'warning' });
  if (n === 0) getDb().prepare('DELETE FROM mcp_reads WHERE hour < ?').run(hour - KEEP);
}

/** For the log: per hour, newest first. → [{ at, functions: [{ id, n }] }] */
function list(accessId, hours = 100) {
  const out = new Map();
  for (const r of getDb().prepare(`SELECT hour, function, n FROM mcp_reads WHERE access_id = ? AND hour IN (SELECT DISTINCT hour FROM mcp_reads WHERE access_id = ? ORDER BY hour DESC LIMIT ?)
    ORDER BY hour DESC, n DESC, function`).all(accessId, accessId, hours)) {
    if (!out.has(r.hour)) out.set(r.hour, { at: new Date(r.hour * HOUR).toISOString(), functions: [] });
    out.get(r.hour).functions.push({ id: r.function, n: r.n });
  }
  return [...out.values()];
}

module.exports = { count, list, PER_HOUR };
