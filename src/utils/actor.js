'use strict';

// Who is acting (docs/feature-ki-assistent-plaene.md "Protokoll"). A step of an
// approved plan calls the ordinary services of the portal; they write "source:
// admin" into the activity log because so far only people called them. While
// run() is on, services/activity.js names the assistant and the person who
// approved instead. Outside of it current() is null and nothing changes.
//
// The context follows every await and timer started inside. So that a timer that
// outlives the step does not speak for the assistant for ever, it ends with fn.

const { AsyncLocalStorage } = require('node:async_hooks');

const storage = new AsyncLocalStorage();

// The access for Claude Code (docs/feature-mcp.md) acts the same way: { kind: 'claude', accessId, requestId, step,
// approvedBy } — approvedBy is null for what it may do alone.

/** @param {{ approvedBy: string, planId: string, planStep: number } | { kind: 'claude', accessId: number, requestId: string, step: number, approvedBy: string|null }} actor */
async function run(actor, fn) {
  const box = { actor: Object.freeze({ ...actor }), on: true };
  try { return await storage.run(box, fn); } finally { box.on = false; }
}

/** The actor of the running step, null for everybody else. */
function current() {
  const box = storage.getStore();
  return box && box.on ? box.actor : null;
}

module.exports = { run, current };
