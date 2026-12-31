'use strict';

const { buildDefenderConfig, literal } = require('./caddyValidators');
const { buildCustomHeaderHandlers } = require('./caddyCustomHeaders');
const { buildRateLimitHandler } = require('./caddyRateLimit');
const { buildMirrorHandler } = require('./caddyMirror');
const { appUpstream } = require('./caddyAppUpstream');

/**
 * Auth-subroute helpers for routes that delegate access checks to
 * GateControl's own /route-auth/verify endpoint (forward-auth pattern).
 *
 * Three building blocks:
 *
 *   1. buildRouteAuthProxy() — a sibling Caddy route that intercepts
 *      /route-auth/* URLs (login page + its static assets) and proxies
 *      them to the local Node app on 127.0.0.1:3000. Sibling, NOT a
 *      handler in the main chain — so the legacy upstream's own /css,
 *      /js, /fonts, /branding paths stay untouched and aren't 404'd
 *      by Node after login (Speedport, TR-064, old Synology panels).
 *
 *   2. buildForwardAuthSubrequest(domain) — the reverse_proxy handler
 *      that calls /route-auth/verify with X-Route-Domain etc., then
 *      either passes through (2xx via `vars` no-op) or 302-redirects
 *      to the login page (anything else).
 *
 *   3. buildAuthHandlerChain({ route, reverseProxy, customHeaders,
 *      mirrorTargets, wafHandler, basicAuth }) — assembles the full handler array for the
 *      auth-protected route in the documented order:
 *
 *        bot_blocker (unshift) → trace (unshift) → forward_auth →
 *        basic auth → custom request headers → rate_limit → mirror → encode →
 *        cookie strip → request_body → waf → reverseProxy
 */

function buildRouteAuthProxy() {
  return {
    match: [{ path: ['/route-auth/*'] }],
    handle: [{
      handler: 'reverse_proxy',
      ...appUpstream(),
    }],
  };
}

function buildForwardAuthSubrequest(domain) {
  return {
    handler: 'reverse_proxy',
    ...appUpstream(),
    rewrite: { method: 'GET', uri: '/route-auth/verify' },
    headers: {
      request: {
        set: {
          'X-Route-Domain': [domain],
          'X-Forwarded-Method': ['{http.request.method}'],
          'X-Forwarded-Uri': ['{http.request.uri}'],
        },
      },
    },
    handle_response: [
      {
        match: { status_code: [2] },
        routes: [{ handle: [{ handler: 'vars' }] }],
      },
      {
        routes: [{
          handle: [{
            handler: 'static_response',
            status_code: 302,
            headers: {
              'Location': [`/route-auth/login?route=${domain}&redirect={http.request.uri}`],
            },
          }],
        }],
      },
    ],
  };
}

// Request size limit (docs/feature-security-options.md §D): routes.max_body_mb
// (0 = unlimited) → Caddy's request_body handler, placed right before the
// proxy handler in both handler chains. HTTP routes only.
function buildRequestBodyHandler(route) {
  const mb = Number(route && route.max_body_mb);
  if (!route || route.route_type === 'l4' || !Number.isFinite(mb) || mb <= 0) return null;
  return { handler: 'request_body', max_size: Math.floor(mb) * 1048576 };
}

/** The password prompt of the web server for a route, null without one. */
function buildBasicAuthHandler(route) {
  if (!route.basic_auth_enabled || !route.basic_auth_user || !route.basic_auth_password_hash) return null;
  return {
    handler: 'authentication',
    providers: { http_basic: { accounts: [{ username: literal(route.basic_auth_user), password: literal(route.basic_auth_password_hash) }] } },
  };
}

// Whatever the plain chain of caddyConfig.js holds has to be here as well:
// tests/caddy_route_chain.test.js builds every setting both ways and compares.
function buildAuthHandlerChain({ route, reverseProxy, customHeaders, mirrorTargets, wafHandler, basicAuth }) {
  const handlers = [buildForwardAuthSubrequest(route.domain)];
  // The IP filter first, then the password: both have to be passed.
  if (basicAuth) handlers.push(basicAuth);

  if (route.debug_enabled) {
    handlers.unshift({
      handler: 'trace',
      tag: `route-${route.id}`,
      response_debug_enabled: true,
    });
  }
  if (route.bot_blocker_enabled) {
    handlers.unshift(buildDefenderConfig(route));
  }
  // Request headers (set/remove) and deferred response removals.
  if (customHeaders) handlers.push(...buildCustomHeaderHandlers(customHeaders));
  if (route.rate_limit_enabled) {
    handlers.push(buildRateLimitHandler(route));
  }
  if (mirrorTargets && Array.isArray(mirrorTargets) && mirrorTargets.length > 0) {
    handlers.push(buildMirrorHandler(mirrorTargets));
  }
  if (route.compress_enabled) {
    handlers.push({ handler: 'encode', encodings: { zstd: {}, br: {}, gzip: {} } });
  }

  // Strip GateControl's own route-auth session cookie (gc.route.sid) from the
  // request before it reaches the upstream. forward_auth above has already used
  // it for verification, and the upstream app has no business seeing it. Crucially,
  // some upstreams (e.g. the Speedport router UI) CLEAR cookies they don't
  // recognize by replying `Set-Cookie: gc.route.sid=deleted; Expires=<past>` — that
  // deleted the guest's session mid-session and bounced them back to the login page.
  // Leaves all other cookies intact.
  handlers.push({
    handler: 'headers',
    request: {
      replace: {
        Cookie: [{ search_regexp: 'gc\\.route\\.sid=[^;]*;?\\s*', replace: '' }],
      },
    },
  });

  const bodyLimit = buildRequestBodyHandler(route);
  if (bodyLimit) handlers.push(bodyLimit);
  // WAF (docs/feature-waf.md): built by caddyConfig (engine check there),
  // right after request_body and before the proxy — same as the plain chain.
  if (wafHandler) handlers.push(wafHandler);
  handlers.push(reverseProxy);
  return handlers;
}

module.exports = {
  buildRouteAuthProxy,
  buildForwardAuthSubrequest,
  buildAuthHandlerChain,
  buildBasicAuthHandler,
  buildRequestBodyHandler,
};
