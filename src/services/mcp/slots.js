'use strict';

// How many reading calls of Claude Code work at the same time. Some go through the whole log, and all of them share one
// thread with everybody else who uses GateControl. A place is free again only when its endpoint has really finished, not
// when somebody stopped waiting for it.

const { McpError } = require('./errors');
const logger = require('../../utils/logger');

const PER_ACCESS = 2;
const ALL = 4;
const WAIT_MS = 5000;
const STUCK_MS = 10 * 60000; // an endpoint that never answers must not keep its place for ever

const taken = new Map(); // accessId → how many
let total = 0;

function take(accessId) {
  const n = taken.get(accessId) || 0;
  if (total >= ALL || n >= PER_ACCESS) return null;
  total += 1;
  taken.set(accessId, n + 1);
  let free = false;
  const release = () => {
    if (free) return;
    free = true;
    clearTimeout(timer);
    total -= 1;
    const left = taken.get(accessId) - 1;
    if (left) taken.set(accessId, left); else taken.delete(accessId);
  };
  const timer = setTimeout(() => { logger.warn({ accessId }, 'mcp: an endpoint did not finish, its place is given away'); release(); }, STUCK_MS);
  timer.unref();
  return release;
}

/** → release(), to be called when the endpoint has finished. Throws McpError 'busy' after a short wait. */
async function place(accessId, ms = WAIT_MS) {
  const end = Date.now() + ms;
  for (;;) {
    const release = take(accessId);
    if (release) return release;
    if (Date.now() >= end) throw new McpError('busy');
    await new Promise((r) => { setTimeout(r, 50); });
  }
}

module.exports = { place, PER_ACCESS, ALL, WAIT_MS, _used: () => total };
