'use strict';

// Redirects of the page for blocked addresses that are stored but not taken (caddyValidators.fixedUrl): the web server never
// gets them, it answers „not found“ (caddyConfig buildExternalBlockHandler). Said once in the log and, as long as it is so,
// in the settings and at the web address. What is stored is never given out.

const { getDb } = require('../db/connection');
const logger = require('../utils/logger');
const settings = require('./settings');
const { fixedUrl } = require('./caddyValidators');

const TOLD = 'route_external_block_unused_told';
const refused = (url) => !!String(url || '').trim() && !fixedUrl(url);

/** Is the default for all addresses one? */
const inSettings = () => refused(settings.get('route_external_block_redirect_url', ''));
const byDefault = () => settings.get('route_external_block_action', 'not_found') === 'redirect';
/** Would the route send somebody elsewhere? */
const redirects = (action, inherited) => action === 'redirect' || (inherited && (!action || action === 'inherit'));
/** A route for an answer: without such a redirect, and with the word that there is one, where it would be used. */
const shown = (r) => (r && refused(r.external_block_redirect_url) ? { ...r, external_block_redirect_url: null, ...(redirects(r.external_block_action, byDefault()) ? { external_block_redirect_unused: true } : {}) } : r);

/** Those that would be used: → [{ route: id | null (the default), domain }] */
function list() {
  const inherited = byDefault();
  const rows = getDb().prepare("SELECT id, domain, external_block_action AS a, external_block_redirect_url AS u FROM routes WHERE route_type <> 'l4' AND external_enabled = 0").all().filter((r) => redirects(r.a, inherited));
  // one without an address of its own takes the default
  const out = inSettings() && (inherited || rows.some((r) => !String(r.u || '').trim())) ? [{ route: null, domain: null }] : [];
  for (const r of rows) if (refused(r.u)) out.push({ route: r.id, domain: r.domain });
  return out;
}
/** At the start and after a backup was put in: each one stands in the log once. Never throws. */
function report() {
  try {
    const now = list();
    let told = [];
    try { told = JSON.parse(settings.get(TOLD, '[]')); } catch { told = []; }
    if (!Array.isArray(told)) told = [];
    const key = (x) => (x.route === null ? 'default' : `${x.route}:${x.domain}`);
    for (const x of now.filter((y) => !told.includes(key(y)))) {
      require('./activity').log('route_block_redirect_unused', `A redirect for blocked addresses is not used: ${x.route === null ? 'default for all web addresses' : x.domain}. Enter a fixed address.`, { source: 'system', severity: 'warning', details: x.route === null ? {} : { routeId: x.route, domain: x.domain } });
    }
    const keys = JSON.stringify(now.map(key));
    if (keys !== JSON.stringify(told)) settings.set(TOLD, keys);
  } catch (err) { logger.warn({ err: err.message }, 'unused redirects not looked at'); }
}

module.exports = { list, report, shown, inSettings, TOLD };
