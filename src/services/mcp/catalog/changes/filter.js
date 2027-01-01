'use strict';

// The DNS filter of a home (docs/feature-mcp.md „Werbefilter und Haushalt (F5a)“): on or off, where the questions go, what is
// never blocked, the rules for everybody, and the profiles of people and devices. Everything asks. What becomes looser is
// spelled out on the page, minute by minute. A DNS server of somebody's own is not here: it would see every question.

const { getDb } = require('../../../../db/connection');
const { McpError } = require('../../errors');
const names = require('../../names');
const plain = require('../../plain');
const times = require('./times');
const { GW, no, gateway, is, supports, later, awayOnTrial, mayKnow, line, homeOf, marks } = require('./homekit');

const dns = () => require('../../../homeDns');
const catalog = () => require('../../../homeDnsCatalog');
const LISTS = ['ads', 'malware', 'adult', 'gambling', 'ads_stevenblack'];
const PROVIDERS = ['quad9', 'cloudflare'];
const MAX = 20; // domains in one step: the page shows every one of them
const DOMAINS = (say) => ({ type: 'text', max: 2000, optional: true, say: `${say}: up to ${MAX} domains, separated by commas; *.example.com for everything below` });

/** One filter for a home, whatever gateway is named. Does every gateway of it have the same? They are made alike by themselves. */
function filterOf(g, piece) {
  const ids = homeOf(g);
  const all = ids.map((id) => JSON.stringify(piece(dns().get(id))));
  return { at: gateway(g), home: ids, differs: new Set(all).size > 1, s: dns().get(g), others: all };
}
const target = (now, piece) => `dns:${now.home[0]}:${piece}`;
/** What is true for every change of it: takes effect only when it is on, and goes for the whole home. */
const general = (g, now) => [...(dns().get(g).enabled ? [] : ['dns_is_off']), ...(now.home.length > 1 ? ['dns_whole_home'] : []), ...(now.differs ? ['dns_differs'] : [])];
const begin = (p, now, ctx) => { is({ on: now.on }); if (!ctx.undo && !supports(p.gateway, 'dns')) throw no('gateway', 'gateway_too_old'); };
const state = (g, piece, more = {}) => { const f = filterOf(g, piece); return { on: f.at.on, name: f.at.name, home: f.home, differs: f.differs, others: f.others, is: piece(f.s), ...more }; };

/** 'a.example.com, *.b.example' → in the spelling of the filter. Throws McpError params. */
function domains(field, v) {
  if (v === undefined) return [];
  const out = new Set();
  for (const x of v.split(/[\s,;]+/).filter(Boolean)) { const d = dns().normPattern(x); if (!d) throw new McpError('params', { field, reason: 'invalid', value: plain.shown(x).slice(0, 80) }); out.add(d); }
  if (!out.size || out.size > MAX) throw no(field, out.size ? 'too_many' : 'missing');
  return [...out].sort();
}
/** list with what is added and without what goes; only what really changes counts. Throws no_change, params. */
function edited(list, add, remove, field) {
  if (add.some((x) => remove.includes(x))) throw no(field, 'twice');
  const added = add.filter((x) => !list.includes(x));
  const removed = remove.filter((x) => list.includes(x));
  const after = [...list.filter((x) => !removed.includes(x)), ...added].sort();
  if (after.length > 200) throw no(field, 'too_many');
  return { added, removed, after };
}
/** „*.de“ or a whole top level: more than one page. */
const wide = (list) => list.some((x) => x.startsWith('*.') && x.slice(2).split('.').length < 2);
const listsOf = (ids) => (ids.length ? { word: 'dns_what', what: ids } : { word: 'dns_nothing' });
const timeOf = (x) => ({ word: x.block === 'all' || x.what === 'all' ? 'time_all' : 'time_some', days: x.days, to: `${x.from}–${x.to}`, what: x.what && x.what !== 'all' ? [x.what] : x.categories || [] });
const timesOf = (word, list) => (list.length ? list.map((x) => [word, timeOf(x)]) : [[word, { word: 'time_none' }]]);

/** Is `after` looser than `before` anywhere? Two sets of rules (a profile) → { lines, warnings } for the page */
function looser(before, after) {
  const lists = before.lists.filter((l) => !after.lists.includes(l));
  const free = times.freed(before.schedules, after.schedules);
  const deny = before.deny.filter((d) => !after.deny.includes(d));
  const allow = after.allow.filter((d) => !before.allow.includes(d));
  const lines = [...(lists.length ? [['no_longer_blocked', listsOf(lists), 'warn']] : []), ...(before.safeSearch && !after.safeSearch ? [['no_longer_blocked', { word: 'safe_search' }, 'warn']] : []),
    ...free.map((x) => ['free_then', { ...timeOf(x), word: x.what === 'all' ? 'time_free' : 'time_free_some' }, 'warn']),
    ...deny.slice(0, MAX).map((d) => ['no_longer_blocked', d, 'warn']), ...(deny.length > MAX ? [['no_longer_blocked', { word: 'more', n: deny.length - MAX }, 'warn']] : []),
    ...allow.slice(0, MAX).map((d) => ['always_open', d, 'warn']), ...(allow.length > MAX ? [['always_open', { word: 'more', n: allow.length - MAX }, 'warn']] : [])];
  return { lines, warnings: [...(lines.length ? ['dns_looser'] : []), ...(allow.length ? ['dns_open_in_pause'] : []), ...(wide(allow) ? ['dns_wide'] : [])] };
}

// ─── Rules: of the standard profile, and of the others ──────────────────

const RULES = {
  block: { type: 'text', max: 100, optional: true, say: `What is always blocked, all of it: some of ${LISTS.join(', ')}, separated by commas; "none" for nothing` },
  safe_search: { type: 'boolean', optional: true, say: 'true: search engines leave out what is not for children' },
  times: { type: 'text', max: 1000, optional: true, say: 'All times at which something is blocked, for example "mon-fri 20:00-07:00 all; sat,sun 22:00-08:00 social+games" (all, or social, games, video); "none" for no times' },
  allow_add: DOMAINS('Never blocked'), allow_remove: DOMAINS('No longer an exception'), deny_add: DOMAINS('Always blocked'), deny_remove: DOMAINS('No longer always blocked'),
};
const ANY = Object.keys(RULES);
const pick = ({ name, lists, safeSearch, allow, deny, schedules, users, devices }) => ({ name, lists, safeSearch, allow, deny, schedules, users, devices });
const standard = (s) => pick(s.profiles[0]);

/** What the rules are after it, what the page says, and the way back. */
function rules(p, was) {
  const after = { ...was };
  const lines = [];
  const back = {};
  let can = true;
  if (p.block !== undefined) {
    const ids = p.block.toLowerCase() === 'none' ? [] : p.block.toLowerCase().split(/[\s,]+/).filter(Boolean);
    if (ids.some((x) => !LISTS.includes(x)) || (!ids.length && p.block.toLowerCase() !== 'none')) throw no('block', 'invalid');
    after.lists = catalog().LIST_IDS.filter((l) => ids.includes(l));
    if (JSON.stringify(after.lists) !== JSON.stringify(was.lists)) { lines.push(['blocked_was', listsOf(was.lists)], ['blocked_is', listsOf(after.lists)]); back.block = was.lists.join(',') || 'none'; }
  }
  if (p.safe_search !== undefined && p.safe_search !== was.safeSearch) { after.safeSearch = p.safe_search; lines.push(['safe_search', { word: p.safe_search ? 'switched_on' : 'switched_off' }]); back.safe_search = was.safeSearch; }
  if (p.times !== undefined) {
    const old = new Map(was.schedules.map((x) => [times.key(x), x]));
    // a time with exceptions of its own keeps them while it stays the same; written anew they could not be given back
    const next = (p.times.toLowerCase() === 'none' ? [] : times.parse(p.times)).map((x) => ({ ...x, allowAlways: (old.get(times.key(x)) || {}).allowAlways || [] }));
    if (next.length > 12) throw no('times', 'too_many');
    if (JSON.stringify(next) !== JSON.stringify(was.schedules)) {
      const kept = new Set(next.map(times.key));
      const lost = was.schedules.filter((x) => x.allowAlways.length && !kept.has(times.key(x)));
      can = !lost.length;
      after.schedules = next;
      lines.push(...timesOf('times_was', was.schedules), ...timesOf('times_is', next), ...lost.flatMap((x) => x.allowAlways.slice(0, MAX).map((d) => ['time_exception_gone', d])));
      back.times = times.write(was.schedules) || 'none';
    }
  }
  for (const [list, word] of [['allow', 'always_open'], ['deny', 'always_blocked']]) {
    const e = edited(was[list], domains(`${list}_add`, p[`${list}_add`]), domains(`${list}_remove`, p[`${list}_remove`]), `${list}_add`);
    after[list] = e.after;
    // what opens is said by looser()
    if (list === 'deny') lines.push(...e.added.map((d) => [word, d]));
    else lines.push(...e.removed.map((d) => ['no_longer_open', d]));
    if (e.added.length) back[`${list}_remove`] = e.added.join(',');
    if (e.removed.length) back[`${list}_add`] = e.removed.join(',');
  }
  return { after, lines, back, can };
}
const body = (was, after) => Object.fromEntries(['name', 'lists', 'safeSearch', 'allow', 'deny', 'schedules', 'users', 'devices'].filter((k) => JSON.stringify(was[k]) !== JSON.stringify(after[k])).map((k) => [k, after[k]]));
const same = (a, b) => !Object.keys(body(a, b)).length;

// ─── Profiles ───────────────────────────────────────────────────────────

const PROFILE = { type: 'text', max: 40, say: 'Name of the profile from home.dns, not the standard one (home.dns_standard)' };
const named = (s, name) => s.profiles.slice(1).find((x) => x.name.toLowerCase() === name.trim().toLowerCase()) || null;
const person = (id) => { const u = getDb().prepare('SELECT username, display_name FROM users WHERE id = ?').get(id); return u ? u.display_name || u.username : `#${id}`; };
function lan(id) {
  const d = getDb().prepare('SELECT mac, name, hostname, vendor FROM netwatch_devices WHERE id = ?').get(id);
  return d ? { device: names.inHome(`lan:${d.mac}`, 'home.rename_device', { label: d.name || null, own: d.hostname || d.vendor || d.mac }) } : `#${id}`;
}
const members = (x, word = 'profile_member') => [...x.users.map((u) => [word, person(u)]), ...x.devices.map((d) => [word, lan(d)])];
/** With the name it had before Claude renamed it. */
const profileNamed = (now) => ({ device: names.inHome(`dns:${now.home[0]}:${now.id}`, 'home.profile_change', { label: now.is.name, own: now.is.name }) });
/** A profile by its name; renamed, it is found by the new one: the way back is compared with that. */
function profile(g, name, next = null) {
  const s = dns().get(g);
  const x = named(s, name) || (next ? named(s, next) : null);
  if (!x) return { ...state(g, () => null), id: null };
  const shared = require('../../../vpnDns').homes().some((h) => h.gateways.some((y) => y.peerId === g) && h.profiles.some((y) => y.id === x.id && y.linkedTo));
  return { ...state(g, (y) => { const z = y.profiles.find((w) => w.id === x.id); return z ? pick(z) : null; }), id: x.id, label: x.name, shared, standard: standard(s),
    // who is in another one: the first one counts
    elsewhere: s.profiles.slice(1).filter((y) => y.id !== x.id).map(({ name: n, users, devices }) => ({ name: n, users, devices })) };
}
const there = (now) => { if (now.id === null) throw new McpError('not_found', { field: 'profile' }); return now; };
const alsoVpn = (now) => (now.shared ? ['dns_shared_vpn'] : []);

module.exports = {
  'home.dns_switch': {
    route: 'PUT /gateways/:id/dns', partial: true, area: 'home', effect: 'change', trial: 'gateway_dns', notes: awayOnTrial,
    de: 'Werbefilter im Heimnetz ein- oder ausschalten', en: 'Switch the DNS filter of a home on or off', params: { gateway: GW, on: { type: 'boolean', say: 'true: on' } },
    state: ({ gateway: g }) => state(g, (s) => ({ on: s.enabled, lists: s.profiles[0].lists, profiles: s.profiles.slice(1).map((x) => ({ name: x.name, users: x.users, devices: x.devices, times: x.schedules.length })) }), { pauses: require('../../../homeInternet').runningOn(g).filter((x) => x.kind === 'pause').map((x) => x.name) }),
    plan(p, now, ctx) {
      is({ on: now.on });
      if (now.is.on === p.on) throw new McpError('no_change');
      if (p.on) begin(p, now, ctx);
      const off = ['dns_off_names', ...(now.is.lists.length ? ['dns_off_lists'] : []), ...(now.is.profiles.length ? ['dns_off_profiles'] : []), ...(now.pauses.length ? ['dns_off_pauses'] : [])];
      return {
        // on trial, and so alone in its request: without names the phone at home may not get here any more
        target: target(now, 'on'), did: [p.on ? 'dns_on' : 'dns_off', { device: now.name }],
        lines: [line(p.gateway), ...(p.on ? [] : [...(now.is.lists.length ? [['no_longer_blocked', listsOf(now.is.lists), 'warn']] : []), ...now.is.profiles.map((x) => ['profile_ends', x.name, 'warn']), ...now.pauses.map((x) => ['pause_ends', x, 'warn'])])],
        warnings: [...(p.on ? ['dns_on_router'] : off), ...(now.home.length > 1 ? ['dns_whole_home'] : []), ...(now.differs ? ['dns_differs'] : [])],
        undo: { function: 'home.dns_switch', params: { gateway: p.gateway, on: now.is.on } },
      };
    },
    reached: (p, now) => now.is.on === p.on,
    call: (p) => ({ params: { id: p.gateway }, body: { enabled: p.on } }), out: () => ({ changed: true }),
  },
  'home.dns_settings': later({
    route: 'PUT /gateways/:id/dns', partial: true, area: 'home', effect: 'change',
    de: 'Werbefilter: Anbieter, Aufzeichnung und VPN-Namen', en: 'DNS filter: provider, recording and VPN names',
    params: { gateway: GW, provider: { type: 'choice', of: PROVIDERS, optional: true, say: 'Who answers the questions. A server of their own only the person can enter, in GateControl' }, fallback_router: { type: 'boolean', optional: true, say: 'true: ask the router, unencrypted, when the provider does not answer' },
      record: { type: 'boolean', optional: true, say: 'true: the gateway writes down every question with the device that asked' }, vpn_names: { type: 'boolean', optional: true, say: 'true: names of VPN devices work at home' } },
    clean: (p) => { if (['provider', 'fallback_router', 'record', 'vpn_names'].every((k) => p[k] === undefined)) throw no('provider', 'missing'); return p; },
    state: ({ gateway: g }) => state(g, (s) => ({ provider: s.upstream.provider, url: s.upstream.url, fallback: s.upstream.fallbackRouter, record: s.logQueries, vpn: s.vpnNames })),
    plan(p, now, ctx) {
      begin(p, now, ctx);
      const w = now.is;
      const set = { provider: p.provider !== undefined && p.provider !== w.provider, fallback_router: p.fallback_router !== undefined && p.fallback_router !== w.fallback, record: p.record !== undefined && p.record !== w.record, vpn_names: p.vpn_names !== undefined && p.vpn_names !== w.vpn };
      if (!Object.values(set).some(Boolean)) throw new McpError('no_change');
      const onOff = (v) => ({ word: v ? 'switched_on' : 'switched_off' });
      // back to a server of their own only the person gets
      const back = !(set.provider && w.provider === 'custom');
      const was = { provider: w.provider, fallback_router: w.fallback, record: w.record, vpn_names: w.vpn };
      return {
        target: target(now, 'settings'), did: ['dns_settings', { device: now.name }],
        lines: [line(p.gateway), ...(set.provider ? [['dns_provider_was', w.provider === 'custom' ? w.url : { word: `dns_${w.provider}` }], ['dns_provider_is', { word: `dns_${p.provider}` }]] : []),
          ...(set.fallback_router ? [['dns_fallback', onOff(p.fallback_router)]] : []), ...(set.record ? [['dns_record', onOff(p.record)]] : []), ...(set.vpn_names ? [['dns_vpn_names', onOff(p.vpn_names)]] : [])],
        warnings: [...(set.provider ? ['dns_provider_sees'] : []), ...(set.record && p.record ? ['dns_records'] : []), ...(set.fallback_router ? [p.fallback_router ? 'dns_fallback_on' : 'dns_fallback_off'] : []), ...(set.vpn_names && !p.vpn_names ? ['dns_vpn_names_off'] : []), ...general(p.gateway, now), ...(back ? [] : ['no_way_back'])],
        undo: back ? { function: 'home.dns_settings', params: { gateway: p.gateway, ...Object.fromEntries(Object.keys(set).filter((k) => set[k]).map((k) => [k, was[k]])) } } : null,
      };
    },
    reached: (p, { is: w }) => (p.provider === undefined || w.provider === p.provider) && (p.fallback_router === undefined || w.fallback === p.fallback_router) && (p.record === undefined || w.record === p.record) && (p.vpn_names === undefined || w.vpn === p.vpn_names),
    call: (p) => ({ params: { id: p.gateway }, body: { ...(p.record === undefined ? {} : { logQueries: p.record }), ...(p.vpn_names === undefined ? {} : { vpnNames: p.vpn_names }),
      ...(p.provider === undefined && p.fallback_router === undefined ? {} : { upstream: { ...(p.provider === undefined ? {} : { provider: p.provider }), ...(p.fallback_router === undefined ? {} : { fallbackRouter: p.fallback_router }) } }) } }),
    out: () => ({ changed: true }),
  }),
  'home.dns_exceptions': later({
    route: 'PUT /gateways/:id/dns', partial: true, area: 'home', effect: 'change',
    de: 'Werbefilter: Ausnahmen für alle Profile', en: 'DNS filter: exceptions for every profile', params: { gateway: GW, add: DOMAINS('Never blocked, for anybody at home'), remove: DOMAINS('No longer an exception') },
    clean: (p) => { domains('add', p.add); domains('remove', p.remove); if (p.add === undefined && p.remove === undefined) throw no('add', 'missing'); return p; },
    state: ({ gateway: g }) => state(g, (s) => s.allowAll),
    plan(p, now, ctx) {
      begin(p, now, ctx);
      const e = edited(now.is, domains('add', p.add), domains('remove', p.remove), 'add');
      if (!e.added.length && !e.removed.length) throw new McpError('no_change');
      return {
        target: target(now, 'exceptions'), did: ['dns_exceptions', { device: now.name }], lines: [line(p.gateway), ...e.added.map((d) => ['always_open', d, 'warn']), ...e.removed.map((d) => ['no_longer_open', d])],
        warnings: [...(e.added.length ? ['dns_open_for_all'] : []), ...(wide(e.added) ? ['dns_wide'] : []), ...general(p.gateway, now)],
        undo: { function: 'home.dns_exceptions', params: { gateway: p.gateway, ...(e.removed.length ? { add: e.removed.join(',') } : {}), ...(e.added.length ? { remove: e.added.join(',') } : {}) } },
      };
    },
    reached: (p, now) => domains('add', p.add).every((x) => now.is.includes(x)) && domains('remove', p.remove).every((x) => !now.is.includes(x)),
    call: (p, now) => ({ params: { id: p.gateway }, body: { allowAll: edited(now.is, domains('add', p.add), domains('remove', p.remove), 'add').after } }), out: () => ({ changed: true }),
  }),
  'home.dns_standard': later({
    route: 'PUT /gateways/:id/dns/profiles/:pid', partial: true, area: 'home', effect: 'change',
    de: 'Werbefilter: Regeln des Standardprofils', en: 'DNS filter: rules of the standard profile', params: { gateway: GW, ...RULES },
    clean: (p) => { if (ANY.every((k) => p[k] === undefined)) throw no('block', 'missing'); return p; },
    state: ({ gateway: g }) => state(g, standard),
    plan(p, now, ctx) {
      begin(p, now, ctx);
      const r = rules(p, now.is);
      if (same(now.is, r.after)) throw new McpError('no_change');
      const open = looser(now.is, r.after);
      return {
        target: target(now, 'default'), did: ['dns_standard', { device: now.name }], lines: [line(p.gateway), ...r.lines, ...open.lines],
        warnings: ['dns_standard_for', ...open.warnings, ...general(p.gateway, now), ...(r.can ? [] : ['no_way_back'])],
        undo: r.can ? { function: 'home.dns_standard', params: { gateway: p.gateway, ...r.back } } : null,
      };
    },
    reached: (p, now) => same(now.is, rules(p, now.is).after),
    call: (p, now) => ({ params: { id: p.gateway, pid: dns().DEFAULT_ID }, body: body(now.is, rules(p, now.is).after) }), out: () => ({ changed: true }),
  }),
  'home.profile_add': later({
    route: 'POST /gateways/:id/dns/profiles', partial: true, area: 'home', effect: 'change', right: 'personal',
    de: 'Werbefilter: Profil anlegen', en: 'DNS filter: make a profile', params: { gateway: GW, profile: { type: 'text', max: 40, say: 'Name, for example "Kinder"' }, block: RULES.block, safe_search: RULES.safe_search, times: RULES.times },
    clean: mayKnow, state: ({ gateway: g, profile: n }) => profile(g, n),
    plan(p, now, ctx) {
      begin(p, now, ctx);
      if (now.id !== null || dns().get(p.gateway).profiles[0].name.toLowerCase() === p.profile.toLowerCase()) throw no('profile', 'taken');
      if (dns().get(p.gateway).profiles.length >= 16) throw no('profile', 'too_many');
      const { after } = rules(p, EMPTY(p.profile));
      return {
        target: target(now, `new:${names.fold(p.profile)}`), did: ['profile_added', { name: p.profile }],
        lines: [line(p.gateway), ['profile', p.profile], ['blocked_is', listsOf(after.lists)], ['safe_search', { word: after.safeSearch ? 'switched_on' : 'switched_off' }], ...timesOf('times_is', after.schedules)],
        warnings: ['profile_empty', ...general(p.gateway, now)], undo: { function: 'home.profile_delete', params: { gateway: p.gateway, profile: p.profile } },
      };
    },
    reached: (p, now) => now.id !== null,
    call: (p) => { const { after } = rules(p, EMPTY(p.profile)); return { params: { id: p.gateway }, body: { name: p.profile, lists: after.lists, safeSearch: after.safeSearch, schedules: after.schedules } }; }, out: () => ({ made: true }),
  }),
  'home.profile_change': later({
    route: 'PUT /gateways/:id/dns/profiles/:pid', partial: true, area: 'home', effect: 'change', right: 'personal',
    de: 'Werbefilter: Profil ändern', en: 'DNS filter: change a profile',
    params: { gateway: GW, profile: PROFILE, name: { type: 'text', max: 40, optional: true, say: 'New name' }, ...RULES,
      add_person: { type: 'id', optional: true, say: 'Number of a person from people.list: all their devices at home follow this profile' }, remove_person: { type: 'id', optional: true, say: 'Number of a person: their devices follow the standard profile again' },
      add_device: { type: 'id', optional: true, say: 'Number of a device from home.devices; counts more than its person' }, remove_device: { type: 'id', optional: true, say: 'Number of a device from home.devices' } },
    clean(p, ctx) { mayKnow(p, ctx); if (Object.keys(p).length < 3) throw no('name', 'missing'); return p; },
    state: (p) => profile(p.gateway, p.profile, p.name),
    plan(p, now, ctx) {
      begin(p, now, ctx);
      there(now);
      const r = rules(p, now.is);
      const m = moved(p, now, r.after);
      if (same(now.is, m.after)) throw new McpError('no_change');
      const open = looser(now.is, m.after);
      // who comes in or goes out may get looser rules, whatever happens to the profile itself
      const joins = m.added ? looser(now.standard, m.after) : { lines: [], warnings: [] };
      const leaves = m.removed ? looser(now.is, now.standard) : { lines: [], warnings: [] };
      const name = p.name !== undefined && p.name !== now.is.name;
      return {
        target: target(now, now.id), claims: name ? [`profile:${now.home[0]}:${names.fold(p.name)}`] : [], did: ['profile_changed', { name: now.is.name }],
        lines: uniq([line(p.gateway), ['profile', profileNamed(now)], ...(name ? [['new_name', p.name]] : []), ...m.lines, ...r.lines, ...open.lines, ...joins.lines, ...leaves.lines]),
        warnings: [...new Set([...(m.removed ? ['profile_member_standard'] : []), ...open.warnings, ...joins.warnings, ...leaves.warnings, ...(same(now.is, { ...m.after, name: now.is.name, users: now.is.users, devices: now.is.devices }) ? [] : ['profile_for_members']), ...alsoVpn(now), ...general(p.gateway, now), ...(r.can ? [] : ['no_way_back'])])],
        undo: r.can ? { function: 'home.profile_change', params: { gateway: p.gateway, profile: name ? p.name : now.is.name, ...(name ? { name: now.is.name } : {}), ...r.back, ...m.back } } : null,
      };
    },
    reached: (p, now) => now.id !== null && same(now.is, moved(p, { ...now, elsewhere: [] }, rules(p, now.is).after).after),
    call: (p, now) => ({ params: { id: p.gateway, pid: now.id }, body: body(now.is, moved(p, now, rules(p, now.is).after).after) }), out: () => ({ changed: true }),
  }),
  'home.profile_delete': later({
    route: 'DELETE /gateways/:id/dns/profiles/:pid', area: 'home', effect: 'hard', deletes: true, right: 'personal',
    de: 'Werbefilter: Profil löschen', en: 'DNS filter: delete a profile', params: { gateway: GW, profile: PROFILE }, clean: mayKnow, state: (p) => profile(p.gateway, p.profile),
    plan(p, now) {
      is({ on: now.on });
      there(now);
      const open = looser(now.is, now.standard);
      return {
        target: target(now, now.id), did: ['profile_deleted', { name: now.is.name }], lines: [line(p.gateway), ['profile', profileNamed(now)], ...members(now.is), ...open.lines],
        warnings: [...(now.is.users.length || now.is.devices.length ? ['profile_member_standard'] : []), ...open.warnings, ...(now.shared ? ['dns_shared_ends'] : []), ...general(p.gateway, now), 'no_way_back'],
      };
    },
    call: (p, now) => ({ params: { id: p.gateway, pid: now.id } }), out: () => ({ deleted: true }),
  }),
};

function EMPTY(name) { return { name, lists: [], safeSearch: false, allow: [], deny: [], schedules: [], users: [], devices: [] }; }
function uniq(lines) { const seen = new Set(); return lines.filter((l) => { const k = JSON.stringify(l); if (seen.has(k)) return false; seen.add(k); return true; }); }
/** Name and members after it. */
function moved(p, now, rest) {
  const after = { ...rest, users: now.is.users, devices: now.is.devices };
  const lines = [];
  const back = {};
  if (p.name !== undefined) {
    if (!p.name) throw no('name', 'invalid');
    if (now.elsewhere.some((x) => x.name.toLowerCase() === p.name.toLowerCase()) || (now.standard && now.standard.name.toLowerCase() === p.name.toLowerCase())) throw no('name', 'taken');
    after.name = p.name;
  }
  let added = false;
  let removed = false;
  for (const [what, list, show] of [['person', 'users', person], ['device', 'devices', lan]]) {
    const [inn, out] = [p[`add_${what}`], p[`remove_${what}`]];
    if (inn !== undefined && inn === out) throw no(`add_${what}`, 'twice');
    if (inn !== undefined && !after[list].includes(inn)) {
      if (!exists(what, inn, now.home)) throw new McpError('not_found', { field: `add_${what}` });
      const other = now.elsewhere.find((x) => x[list].includes(inn));
      if (other) throw new McpError('params', { field: `add_${what}`, reason: 'in_other_profile', profile: plain.shown(other.name) });
      after[list] = [...after[list], inn].sort((a, b) => a - b);
      lines.push(['profile_joins', show(inn)]);
      back[`remove_${what}`] = inn;
      added = true;
    }
    if (out !== undefined && after[list].includes(out)) {
      after[list] = after[list].filter((x) => x !== out);
      lines.push(['profile_leaves', show(out), 'warn']);
      back[`add_${what}`] = out;
      removed = true;
    }
  }
  return { after, lines, back, added, removed };
}
function exists(what, id, home) {
  return what === 'person' ? !!getDb().prepare('SELECT 1 FROM users WHERE id = ? AND enabled = 1 AND system_account IS NULL').get(id) : !!getDb().prepare(`SELECT 1 FROM netwatch_devices WHERE id = ? AND peer_id IN (${marks(home)})`).get(id, ...home);
}
