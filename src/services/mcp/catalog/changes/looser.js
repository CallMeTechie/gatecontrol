'use strict';

// Two sets of rules of a DNS filter (a profile, at home or for the VPN devices): what is open with the second that was not with
// the first, spelled out for the page. And which rules a device gets when a profile or its members change.

const times = require('./times');

const MAX = 20; // domains named one by one
// "co.uk", "com.au": an ending under which everybody has names
const ENDINGS = new Set(['co', 'com', 'net', 'org', 'gov', 'gob', 'gouv', 'edu', 'ac', 'or', 'ne', 'go', 'gv', 'me', 'ltd', 'plc', 'sch', 'nhs', 'nom']);
/** „*.de“, „*.co.uk“: more than the pages of one owner. */
const wide = (list) => list.some((x) => { const l = x.replace(/^\*\./, '').split('.'); return l.length < 2 || (l.length === 2 && l[1].length === 2 && ENDINGS.has(l[0])); });
const listsOf = (ids) => (ids.length ? { word: 'dns_what', what: ids } : { word: 'dns_nothing' });
const timeOf = (x) => ({ word: x.block === 'all' || x.what === 'all' ? 'time_all' : 'time_some', days: x.days, to: `${x.from}–${x.to}`, what: x.what && x.what !== 'all' ? [x.what] : x.categories || [] });
const timesOf = (word, list) => (list.length ? list.map((x) => [word, timeOf(x)]) : [[word, { word: 'time_none' }]]);

/** Is `after` looser than `before` anywhere? Two sets of rules → { lines, warnings } for the page */
function looser(before, after) {
  const lists = before.lists.filter((l) => !after.lists.includes(l));
  const free = times.freed(before.schedules, after.schedules);
  const sites = times.freedSites(before.schedules, after.schedules);
  const deny = before.deny.filter((d) => !after.deny.includes(d));
  const allow = after.allow.filter((d) => !before.allow.includes(d));
  const more = (word, n) => (n > 0 ? [[word, { word: 'more', n }, 'warn']] : []);
  const lines = [...(lists.length ? [['no_longer_blocked', listsOf(lists), 'warn']] : []), ...(before.safeSearch && !after.safeSearch ? [['no_longer_blocked', { word: 'safe_search' }, 'warn']] : []),
    ...free.map((x) => ['free_then', { ...timeOf(x), word: x.what === 'all' ? 'time_free' : 'time_free_some' }, 'warn']),
    ...sites.slice(0, MAX).map((x) => ['free_then', { word: 'time_free_site', days: x.days, to: `${x.from}–${x.to}: ${x.site}` }, 'warn']), ...more('free_then', sites.length - MAX),
    ...deny.slice(0, MAX).map((d) => ['no_longer_blocked', d, 'warn']), ...more('no_longer_blocked', deny.length - MAX),
    ...allow.slice(0, MAX).map((d) => ['always_open', d, 'warn']), ...more('always_open', allow.length - MAX)];
  return { lines, warnings: [...(lines.length ? ['dns_looser'] : []), ...(allow.length ? ['dns_open_in_pause'] : []), ...(wide(allow) ? ['dns_wide'] : [])] };
}

/**
 * Which devices of a home get another profile when its settings become `after`? By the same rule the gateways get it
 * (homeDns.assignment): a device counts more than its person, the first profile wins.
 * → [{ mac, id, from, to }], from and to: profiles of `before` and `after`
 */
function switched(gateways, before, after) {
  const dns = require('../../../homeDns');
  const out = new Map();
  for (const g of gateways) {
    const devs = dns.devicesOf(g);
    const [was, is] = [dns.assignment(g, before, devs), dns.assignment(g, after, devs)];
    for (const mac of new Set([...was.keys(), ...is.keys()])) {
      const [a, b] = [was.get(mac) || dns.DEFAULT_ID, is.get(mac) || dns.DEFAULT_ID];
      if (a === b || out.has(mac)) continue;
      out.set(mac, { mac, id: (devs.find((d) => d.mac === mac) || {}).id || null, from: before.profiles.find((x) => x.id === a), to: after.profiles.find((x) => x.id === b) });
    }
  }
  return [...out.values()].sort((a, b) => (a.mac < b.mac ? -1 : 1));
}

module.exports = { MAX, looser, switched, wide, listsOf, timesOf };
