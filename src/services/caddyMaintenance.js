'use strict';

const nunjucks = require('nunjucks');
const nodePath = require('node:path');

// Render the gateway-offline maintenance page. Nunjucks-based so i18n
// keys are resolved via the t() helper. This page is rendered server-side at
// config-build time (no request-scoped t() available): it speaks the default
// language of the instance (GC_DEFAULT_LANGUAGE). Where the locales are not
// loaded (the boot export) the texts come straight from the file.
function renderMaintenancePage(ctx) { return render('gateway_offline_', ctx); }

/** An address whose gateway did not answer Caddy, and nobody knows yet that it is offline: instead of an empty page. */
function renderUnreachablePage() { return render('service_unreachable_', {}); }

function render(texts, ctx) {
  const tmplDir = nodePath.join(__dirname, '..', '..', 'templates');
  const env = nunjucks.configure(tmplDir, { autoescape: true, noCache: false });
  let lang = 'de';
  let t = (key) => key;
  try {
    lang = require('../../config/default').i18n.defaultLanguage || lang;
    const { translate } = require('../middleware/i18n');
    t = (key) => { const s = translate(lang, key); return s !== key ? s : (require(`../i18n/${lang === 'en' ? 'en' : 'de'}.json`)[key] || key); };
  } catch { /* identity fallback above */ }
  env.addGlobal('t', t);
  return env.render('gateway-offline.njk', { lang, texts, ...ctx });
}

/** srv0 `errors` route: 502/504 of these hosts, for a browser only — a program keeps the bare answer. null without hosts. */
function unreachableErrorRoute(hosts) {
  const list = [...new Set((hosts || []).map((h) => String(h || '').trim().toLowerCase()).filter(Boolean))];
  if (!list.length) return null;
  return {
    '@id': 'gc_unreachable_page',
    match: [{ host: list, header: { Accept: ['*text/html*'] }, expression: '{http.error.status_code} in [502, 504]' }],
    handle: [{ handler: 'static_response', status_code: '{http.error.status_code}', headers: { 'Content-Type': ['text/html; charset=utf-8'], 'Cache-Control': ['no-store'] }, body: renderUnreachablePage() }],
    terminal: true,
  };
}

module.exports = { renderMaintenancePage, unreachableErrorRoute };
