'use strict';

// A change that is stored, but not in the web server yet, says so in its answer: `web_server` is 'pending' or
// 'other_instance' (services/caddySync.js, public/js/app.js). One that was refused says 'putting_back' as long as the web server
// may still run it (services/routesSync.js).

const { AsyncLocalStorage } = require('node:async_hooks');

const asked = new AsyncLocalStorage();

/** What became of the last sync of the request at work, null: it is there. Outside of a request nobody waits for it. */
function say(state) { const box = asked.getStore(); if (box) box.state = state; }

function webServerState(req, res, next) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
  const box = { state: null };
  const { json } = res;
  res.json = function told(body) { return json.call(this, box.state && (res.statusCode < 400 || box.state === 'putting_back') && body && typeof body === 'object' && !Array.isArray(body) ? { ...body, web_server: box.state } : body); };
  return asked.run(box, next);
}

module.exports = { webServerState, say };
