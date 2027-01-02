'use strict';

// How often an access looked something up: per hour and function, never what it saw. More than PER_HOUR and it waits
// for the next hour — far above what work needs, but it bounds how much of the network can be carried off.

const { getDb } = require('../../db/connection');
const notices = require('./notices');
const { McpError } = require('./errors');

const PER_HOUR = 600;
const PER_HOUR_CLOUD = 200; // what goes out of the house for good
const mostOf = (accessId) => { const a = require('./store').access(accessId); return a && a.kind === 'cloud' ? PER_HOUR_CLOUD : PER_HOUR; };
const HOUR = 3600000;
const KEEP = 90 * 24;

const sum = (accessId, hour) => getDb().prepare('SELECT COALESCE(SUM(n), 0) AS n FROM mcp_reads WHERE access_id = ? AND hour = ?').get(accessId, hour).n;

/** Counted before it is looked up. Throws too_many_reads. */
function count(accessId, id, now = Date.now()) {
  const hour = Math.floor(now / HOUR);
  const n = sum(accessId, hour);
  const most = mostOf(accessId);
  if (n >= most) throw new McpError('too_many_reads', { again: new Date((hour + 1) * HOUR).toISOString() });
  getDb().prepare('INSERT INTO mcp_reads (access_id, hour, function, n, first_at) VALUES (?, ?, ?, 1, ?) ON CONFLICT(access_id, hour, function) DO UPDATE SET n = n + 1').run(accessId, hour, id, now);
  if (n + 1 === most) notices.log('mcp_reads_paused', 'Claude Code looked up very much this hour and waits for the next', { accessId, reads: most }, { source: 'claude', severity: 'warning' });
  if (n === 0) getDb().prepare('DELETE FROM mcp_reads WHERE hour < ?').run(hour - KEEP);
}

/** For the log: per hour, newest first. at: the first time in that hour. → [{ at, functions: [{ id, n }] }] */
function list(accessId, hours = 100) {
  const out = new Map();
  for (const r of getDb().prepare(`SELECT hour, function, n, first_at FROM mcp_reads WHERE access_id = ? AND hour IN (SELECT DISTINCT hour FROM mcp_reads WHERE access_id = ? ORDER BY hour DESC LIMIT ?)
    ORDER BY hour DESC, n DESC, function`).all(accessId, accessId, hours)) {
    if (!out.has(r.hour)) out.set(r.hour, { first: r.first_at, functions: [] });
    const h = out.get(r.hour);
    h.first = Math.min(h.first, r.first_at);
    h.functions.push({ id: r.function, n: r.n });
  }
  return [...out.values()].map((h) => ({ at: new Date(h.first).toISOString(), functions: h.functions }));
}

module.exports = { count, list, PER_HOUR, PER_HOUR_CLOUD };
