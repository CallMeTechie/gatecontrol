'use strict';

// The numbered events of a plan and who listens to them.

const store = require('./store');
const eventBus = require('../../eventBus');

const listeners = new Map(); // plan id → Set(fn)

/** type: created | approved | step | human | resume | stop | undo | ended */
function emit(id, type, n) {
  const e = store.addEvent(id, type, n);
  for (const fn of [...(listeners.get(id) || [])]) fn(e);
  const p = store.plan(id);
  eventBus.publish('assistant_plan', { id, state: p ? p.state : null });
  return e;
}

function listen(id, fn) {
  if (!listeners.has(id)) listeners.set(id, new Set());
  listeners.get(id).add(fn);
  return () => { const s = listeners.get(id); if (!s) return; s.delete(fn); if (!s.size) listeners.delete(id); };
}

module.exports = { emit, listen };
