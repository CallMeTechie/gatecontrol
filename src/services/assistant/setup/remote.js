'use strict';

// The way on to the remote access: its page „Linux-Gerät mit Agent“ belongs to
// the plugin „Fernzugriff“. Here only whether it can be used and where to go.

const i18n = require('../../notify/text');

const PLUGIN = 'gatecontrol-remote';
const SINCE = '1.8.0'; // „Linux-Gerät mit Agent“

/** Its page: 'ready' | 'missing' | 'disabled' | 'old' | 'license' | 'unavailable' */
function state() {
  const plugins = require('../../plugins');
  let p = null;
  try { p = plugins.get(PLUGIN); } catch { p = null; }
  if (!p || !p.manifest) return 'missing';
  const ev = plugins.evaluate(p);
  if (!ev.run) return ['disabled', 'license'].includes(ev.reason) ? ev.reason : 'unavailable';
  return require('../../plugins/semver').compare(p.version, SINCE) < 0 ? 'old' : 'ready';
}

const HREF = { step: `/plugins/${PLUGIN}`, https: `/plugins/${PLUGIN}`, area_off: '/settings/ki-assistent', ready: `/plugins/${PLUGIN}`, missing: `/settings/plugins/catalog/${PLUGIN}` };

/** as: what the plan can do with it ('step', 'area_off', 'https'), null: what holds for its page. */
function view(lang, as = null) {
  const s = as || state();
  return { state: s, text: i18n.t(lang, `assistant.setup.remote.${s}`), href: HREF[s] || `/settings/plugins/manage/${PLUGIN}` };
}

module.exports = { state, view, PLUGIN };
