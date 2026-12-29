'use strict';

// A step of the KI-Assistent opens or closes a web address (assistant/plans/actions/publish.js): while it is at it, nobody
// changes that route or its login by hand. In between lies the reload of the web server, and a login taken away in that
// moment would go out with an address that is just being opened. Only in memory: after a restart nothing is at work.

const held = new Map(); // route id → the key of who holds it

/** fn runs with the route for itself; key is for its own changes. */
async function hold(routeId, fn) {
  assertFree(routeId);
  const key = Symbol('route');
  held.set(Number(routeId), key);
  try { return await fn(key); } finally { held.delete(Number(routeId)); }
}

function assertFree(routeId, key) {
  const k = held.get(Number(routeId));
  if (k && k !== key) throw Object.assign(new Error('The AI assistant is changing this route right now'), { statusCode: 409, code: 'route_busy' });
}

/** Express: every change below /routes/:id, and those of several at once. */
function guard(req, res, next) {
  if (!held.size || req.method === 'GET' || req.method === 'HEAD') return next();
  const ids = /^\d+$/.test(String(req.params.id)) ? [req.params.id] : (req.body && Array.isArray(req.body.ids) ? req.body.ids : []);
  if (ids.some((id) => held.has(Number(id)))) return res.status(409).json({ ok: false, code: 'route_busy', error: req.t('error.route_busy') });
  return next();
}

module.exports = { hold, assertFree, guard, _resetForTest: () => held.clear() };
