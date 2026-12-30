'use strict';

// A web server for tests: answers a request by the configuration GateControl made (services/caddyConfig.js), as far as the web
// addresses with and without a login need it. Whoever gets past the login here would get past it in the real one.

/**
 * @param {object} live  the configuration
 * @param {{ via: string, name: string, path: string }} q  via: the address asked, 10.8.… counts as inside the VPN
 * @param {(domain: string) => boolean} asks  is there a login for this name (/route-auth/verify)?
 * → { status, location, empty, target }: target: it was the page itself
 */
function serve(live, { via, name, path }, asks) {
  const bare = path.split('?')[0];
  const inVpn = via.startsWith('10.8.');
  const hits = (r) => !Array.isArray(r.match) || !r.match.length || r.match.some((m) => (!m.host || m.host.includes(name)) && (!m.remote_ip || inVpn) && (!m.path || m.path.some((p) => (p.endsWith('*') ? bare.startsWith(p.slice(0, -1)) : bare === p))) && !m.protocol);
  const run = (routes) => {
    for (const r of routes || []) {
      if (!hits(r)) continue;
      for (const h of r.handle || []) {
        if (h.handler === 'static_response') return { status: h.status_code, location: (h.headers && h.headers.Location && h.headers.Location[0]) || '', empty: !h.body };
        if (h.handler === 'subroute') { const a = run(h.routes); if (a) return a; }
        if (h.handler === 'reverse_proxy') {
          if (h.rewrite && h.rewrite.uri === '/route-auth/verify') {
            const d = h.headers.request.set['X-Route-Domain'][0];
            if (asks(d)) return { status: 302, location: `/route-auth/login?route=${d}&redirect=${path}`, empty: true };
            continue;
          }
          return { status: 200, location: '', empty: false, target: !JSON.stringify(h.upstreams).includes('127.0.0.1:3000') };
        }
      }
      if (r.terminal) return { status: 200, location: '', empty: true };
    }
    return null;
  };
  for (const s of Object.values(live.apps.http.servers)) { const a = run(s.routes); if (a) return a; }
  return { status: 200, location: '', empty: true };
}

/** asks() from the database, like routes/routeAuth.js. */
const fromDb = (db) => (d) => !!db.prepare('SELECT ra.id FROM route_auth ra JOIN routes r ON r.id = ra.route_id WHERE r.domain = ? AND r.enabled = 1').get(d);

module.exports = { serve, fromDb };
