'use strict';

// One change of a home network (services/homeChoice.js losses()) in a whole sentence, for pages that get finished text from the server.
// The gateway page makes the same ones by itself (public/js/gateway-home.js goneText()): both take the words of gwh.gone.*.

const kit = require('../../public/js/gateway-home-kit');

/** t(key, params) */
function sentence(x, t) {
  const word = (key, other) => { const s = t(key); return s === key ? other : s; };
  const when = x.time ? kit.scheduleTitle(x.time, t('gwh.days.short').split(','), t('gwh.days.every'), t('gwh.sched.all_day')) : '';
  const provider = !x.provider ? '' : x.provider === 'custom' ? t('gwh.up.custom_short', { url: x.url || '—' }) : t(`gwh.up.provider.${x.provider}`);
  const key = x.key === 'dev_owner' && !x.from ? 'dev_to' : x.key;
  const text = t(`gwh.gone.${key}`, { ...x, list: x.list ? word(`gwh.list.${x.list}.name`, x.list) : '', provider, when, category: x.category ? word(`gwh.cat.${x.category}`, '') : '' });
  if (x.who && x.key !== 'moves') return t('gwh.gone.who', { who: x.who, text });
  return x.profile && !['profile', 'vpn'].includes(x.key) ? t('gwh.gone.prefix', { profile: x.profile, text }) : text;
}

module.exports = { sentence };
