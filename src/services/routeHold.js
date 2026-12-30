'use strict';

// A step of the KI-Assistent opens or closes a web address (assistant/plans/actions/publish.js): while it is at it, nobody
// changes that route, its host, its domain or its login by hand. In between lies the reload of the web server, and a login
// taken away in that moment would go out with an address that is just being opened. The services ask (assertFree), so every
// way to them is covered; the step's own calls run inside hold(). Only in memory: after a restart nothing is at work.
//
// Also here, for every list of routes: which ones are not closed for sure yet (assistant/plans/closing.js).

const { AsyncLocalStorage } = require('node:async_hooks');
const { getDb } = require('../db/connection');

const held = new Map(); // route id → the key of who holds it
const mine = new AsyncLocalStorage();
const closing = new Set(); // route ids

const busy = () => Object.assign(new Error('The AI assistant is changing this web address right now'), { statusCode: 409, code: 'route_busy' });
const isHeld = (routeId) => { const k = held.get(Number(routeId)); return !!k && k !== mine.getStore(); };

/** fn runs with the route for itself. */
async function hold(routeId, fn) {
  if (isHeld(routeId)) throw busy();
  const id = Number(routeId);
  const key = Symbol('route');
  held.set(id, key);
  try { return await mine.run(key, fn); } finally { held.delete(id); }
}

function assertFree(...routeIds) { if (held.size && routeIds.flat().some(isHeld)) throw busy(); }
/** Every entry of a host / of the hosts of a domain. */
function assertHostFree(hostId) { if (held.size) assertFree(getDb().prepare('SELECT id FROM routes WHERE bundle_id = ?').all(hostId).map((r) => r.id)); }
function assertDomainFree(domainId) { if (held.size) assertFree(getDb().prepare('SELECT r.id FROM routes r JOIN service_bundles b ON b.id = r.bundle_id WHERE b.domain_id = ?').all(domainId).map((r) => r.id)); }

/**
 * Express, below /routes/:id: a number is written in digits. SQLite finds route 7 also for „7.0“ or „0x7“, everything in front of it does
 * not. And the answer to a held route in the language of the person, before anything is read or checked.
 */
function guard(req, res, next) {
  const id = String(req.params.id);
  const digits = /^\d+$/.test(id);
  if (!digits && (id.trim() === '' || Number.isFinite(Number(id)))) return res.status(400).json({ ok: false, code: 'invalid', error: req.t('error.routes.invalid_id') });
  if (digits && req.method !== 'GET' && req.method !== 'HEAD' && isHeld(id)) return refuse(req, res);
  return next();
}
const refuse = (req, res) => res.status(409).json({ ok: false, code: 'route_busy', error: req.t('error.route_busy') });

module.exports = {
  hold, isHeld, assertFree, assertHostFree, assertDomainFree, guard,
  setClosing: (routeId, on) => { if (on) closing.add(Number(routeId)); else closing.delete(Number(routeId)); }, isClosing: (routeId) => closing.has(Number(routeId)),
  _resetForTest: () => { held.clear(); closing.clear(); },
};
