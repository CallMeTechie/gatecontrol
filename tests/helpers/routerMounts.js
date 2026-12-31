'use strict';

// The endpoints of a router as they are, without calling one: every router remembers what it was mounted under. Load
// this BEFORE the routers.

const Router = require('router');
const use = Router.prototype.use;
Router.prototype.use = function remember(first, ...rest) {
  const before = this.stack.length;
  const out = use.call(this, first, ...rest);
  const plain = typeof first === 'function' || (Array.isArray(first) && typeof first[0] === 'function');
  for (const l of this.stack.slice(before)) l.gcMount = plain ? '' : first;
  return out;
};

/** → ['GET /peers/:id', …] below `router`, each once, sorted. */
function endpointsOf(router) {
  const out = new Set();
  (function walk(r, prefix) {
    for (const l of r.stack) {
      if (l.route) {
        for (const p of [].concat(l.route.path)) {
          for (const m of Object.keys(l.route.methods)) out.add(`${m === '_all' ? 'ALL' : m.toUpperCase()} ${(prefix + p).replace(/(.)\/$/, '$1')}`);
        }
      } else if (l.handle && l.handle.stack) {
        for (const p of [].concat(l.gcMount || '')) walk(l.handle, (prefix + p).replace(/\/+$/, ''));
      }
    }
  }(router, ''));
  return [...out].sort();
}

module.exports = { endpointsOf };
