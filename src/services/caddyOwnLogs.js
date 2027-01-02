'use strict';

// What people look for does not belong into a log. Requests to GateControl's own addresses (management, portal, their /api/) are
// logged without what follows the question mark — in the address, in the Referer and in the address of a redirect. The path, the
// status, the host, the client and the other headers stay: log pages, export, IP block and the counters read those
// (services/accessLog.js, ipBlock.js).
//
// The services of the person are logged as before; there the whole address helps to find a fault. Only a Referer that names one of
// GateControl's own addresses loses its query there too.
//
// How: a filter of Caddy sees one field and not the host beside it, so the own hosts get a logger name of their own
// (srv0.logs.logger_names) and with it
//   own        the same file access.log (Caddy opens a file once), its own encoder
//   own_errors http.log.error of these hosts → stderr, as the default log
// The warnings of http.handlers.reverse_proxy (an answer that broke off) carry no logger name per host. They are told apart by the
// path: below /api/v1/ with a first part that GateControl has (OWN_API), /portal, /plugins and /logs — the ones with a search. Other
// pages of the management keep their query there, and a service of the person with the very same path loses it.

const NAME = 'gc_own';
const QUERY = { regexp: '\\?.*$', value: '?REDACTED' };

// the routers of routes/api/index.js and routes/index.js below /api/v1 (tests/caddy_own_logs.test.js holds them together)
const OWN_API = ['access', 'ai', 'assistant', 'caddy', 'client', 'cloud-accounts', 'dashboard', 'directories', 'edge', 'egress-routes', 'enrollment', 'events', 'gateway',
  'gateway-locations', 'gateway-pools', 'gateway-ssh', 'gateways', 'groups', 'integrations/con10er', 'license', 'linux-pairing', 'logs', 'mcp', 'me', 'net-trial',
  'notify', 'peer-groups', 'peers', 'ping', 'plugin-catalog', 'plugins', 'portal', 'principals', 'profile', 'rdp', 'routes', 'security', 'settings', 'smtp',
  'storage-targets', 'support-bundles', 'system', 'tags', 'tls', 'tokens', 'users', 'waf', 'webhooks', 'wg'];
const OWN_PATH = { regexp: `^(?i)(/+(?:api/+v1/+(?:${OWN_API.join('|')})|portal|plugins|logs)(?:/[^?]*)?)\\?.*$`, value: '$1?REDACTED' };

const quote = (h) => h.replace(/[.\\+*?()|[\]{}^$]/g, '\\$&');
const multi = (operations) => ({ filter: 'multi_regexp', operations });

/**
 * Changes the generated config: the own hosts get their logger name and the two logs of it.
 * @param {object} cfg the Caddy config with logging.logs.access, .default and apps.http.servers.srv0
 * @param {string[]} hosts the names GateControl itself answers under
 */
function apply(cfg, hosts) {
  const { logs } = cfg.logging;
  const own = [...new Set((hosts || []).map((h) => String(h || '').toLowerCase()).filter(Boolean))].sort();
  const uriOps = logs.access.encoder.fields['request>uri'].operations;
  // the one-time links count in the container log as well
  logs.default.encoder.fields = { ...logs.default.encoder.fields, 'request>uri': multi([...uriOps, OWN_PATH]) };
  const srv = cfg.apps.http.servers.srv0;
  if (!own.length || !srv) return;

  const strict = {
    ...logs.access.encoder,
    fields: { ...logs.access.encoder.fields, 'request>uri': multi([...uriOps, QUERY]), 'request>headers>Referer': multi([QUERY]), 'resp_headers>Location': multi([QUERY]) },
  };
  logs.own = { ...logs.access, encoder: strict, include: [`http.log.access.${NAME}`] };
  logs.own_errors = { ...logs.default, encoder: strict, include: [`http.log.error.${NAME}`] };
  delete logs.own_errors.exclude;
  logs.access.exclude = [...(logs.access.exclude || []), `http.log.access.${NAME}`];
  logs.default.exclude = [...(logs.default.exclude || []), `http.log.error.${NAME}`];

  const referer = multi([{ regexp: `^(?i)(https?://(?:${own.map(quote).join('|')})(?::[0-9]+)?(?:/[^?]*)?)\\?.*$`, value: '$1?REDACTED' }]);
  for (const l of [logs.access, logs.default]) l.encoder = { ...l.encoder, fields: { ...l.encoder.fields, 'request>headers>Referer': referer } };

  srv.logs = { ...srv.logs, logger_names: { ...(srv.logs && srv.logs.logger_names), ...Object.fromEntries(own.map((h) => [h, [NAME]])) } };
}

module.exports = { apply, NAME, OWN_API };
