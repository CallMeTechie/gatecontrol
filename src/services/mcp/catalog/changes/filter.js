'use strict';

// The DNS filter of a home (docs/feature-mcp.md „Werbefilter und Haushalt (F5a)“): on or off, where the questions go, what is
// never blocked, the rules for everybody, and the profiles of people and devices. Everything asks. What becomes looser is
// spelled out on the page, minute by minute. A DNS server of somebody's own is not here: it would see every question.

const { getDb } = require('../../../../db/connection');
const { McpError } = require('../../errors');
const names = require('../../names');
const plain = require('../../plain');
const times = require('./times');
const { GW, no, gateway, is, supports, later: laterAt, awayOnTrial, mayKnow, knows, line, homeOf, marks, mayLook } = require('./homekit');
const { MAX, looser, switched, wide, listsOf, timesOf } = require('./looser');

const dns = () => require('../../../homeDns');
const catalog = () => require('../../../homeDnsCatalog');
const LISTS = ['ads', 'malware', 'adult', 'gambling', 'ads_stevenblack'];
const PROVIDERS = ['quad9', 'cloudflare'];
/** One filter for a home: it has arrived when every gateway of it is there. */
const later = (e) => laterAt(e, { home: true });
const DOMAINS = (say) => ({ type: 'text', max: 2000, optional: true, say: `${say}: up to ${MAX} domains, separated by commas; *.example.com for everything below` });

/**
 * One filter for a home, whatever gateway is named. Whoever saves something writes the whole of it on every gateway
 * (homeDns.js changed()): while they differ in anything, that would undo what only the others have.
 */
function filterOf(g, piece) {
  const ids = homeOf(g);
  return { at: gateway(g), home: ids, differs: new Set(ids.map((id) => JSON.stringify(dns().get(id)))).size > 1, s: dns().get(g) };
}
// not alike: a person has to say which one holds, or it is only a moment
const alike = (now) => { if (now.differs) throw new McpError(require('../../../homeChoice').open(now.home[0]) ? 'home_choice' : 'home_differs'); };
const target = (now, piece) => `dns:${now.home[0]}:${piece}`;
/** What is true for every change of it: takes effect only when it is on, and goes for the whole home. */
const general = (g, now) => [...(dns().get(g).enabled ? [] : ['dns_is_off']), ...(now.home.length > 1 ? ['dns_whole_home'] : [])];
const begin = (p, now, ctx) => { is({ on: now.on }); alike(now); if (!ctx.undo && !supports(p.gateway, 'dns')) throw no('gateway', 'gateway_too_old'); };
const state = (g, piece, more = {}) => { const f = filterOf(g, piece); return { on: f.at.on, name: f.at.name, home: f.home, differs: f.differs, is: piece(f.s), ...more }; };
/**
 * Nothing would change. Said at once only to who may look at the filter (home.dns is personal); anybody else gets the answer
 * they always get: the person is asked, and sees that it is like that already.
 */
function nothing(f, p, now, ctx, piece, did) {
  if (knows(ctx)) throw new McpError('no_change');
  return { target: target(now, piece), did: [did, { device: now.name }], lines: [line(p.gateway), ['filter_stays', { word: 'like_that_already' }]], warnings: [], undo: { function: f, params: p } };
}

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
      lines.push(...timesOf('block_times_was', was.schedules), ...timesOf('block_times_is', next), ...lost.flatMap((x) => x.allowAlways.slice(0, MAX).map((d) => ['time_exception_gone', d])));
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
/** Do VPN devices on the road follow this profile as well? */
const sharedWithVpn = (g, id) => require('../../../vpnDns').homes().some((h) => h.gateways.some((y) => y.peerId === g) && h.profiles.some((y) => y.id === id && y.linkedTo));
/** A profile by its name; renamed, it is found by the new one: the way back is compared with that. */
function profile(g, name, next = null) {
  const s = dns().get(g);
  const x = named(s, name) || (next ? named(s, next) : null);
  if (!x) return { ...state(g, () => null), id: null };
  return { ...state(g, (y) => { const z = y.profiles.find((w) => w.id === x.id); return z ? pick(z) : null; }), id: x.id, label: x.name, shared: sharedWithVpn(g, x.id), standard: standard(s),
    // who is in another one: the first one counts
    elsewhere: s.profiles.slice(1).filter((y) => y.id !== x.id).map(({ name: n, users, devices }) => ({ name: n, users, devices })) };
}
const there = (now) => { if (now.id === null) throw new McpError('not_found', { field: 'profile' }); return now; };
const alsoVpn = (now) => (now.shared ? ['dns_shared_vpn'] : []);

module.exports = {
  'home.dns_switch': {
    route: 'PUT /gateways/:id/dns', partial: true, area: 'home', effect: 'change', trial: 'gateway_dns', notes: (p) => awayOnTrial(p, true),
    de: 'Werbefilter im Heimnetz ein- oder ausschalten', en: 'Switch the DNS filter of a home on or off', params: { gateway: GW, on: { type: 'boolean', say: 'true: on' } },
    state: ({ gateway: g }) => state(g, (s) => ({ on: s.enabled, lists: s.profiles[0].lists, profiles: s.profiles.slice(1).map((x) => ({ name: x.name, users: x.users, devices: x.devices, times: x.schedules.length })) }), { pauses: require('../../../homeInternet').runningOn(g).filter((x) => x.kind === 'pause').map((x) => x.name) }),
    plan(p, now, ctx) {
      is({ on: now.on });
      alike(now);
      if (now.is.on === p.on) throw new McpError('no_change');
      if (p.on) begin(p, now, ctx);
      const off = ['dns_off_names', ...(now.is.lists.length ? ['dns_off_lists'] : []), ...(now.is.profiles.length ? ['dns_off_profiles'] : []), ...(now.pauses.length ? ['dns_off_pauses'] : [])];
      return {
        // on trial, and so alone in its request: without names the phone at home may not get here any more
        target: target(now, 'on'), did: [p.on ? 'dns_on' : 'dns_off', { device: now.name }],
        lines: [line(p.gateway), ...(p.on ? [] : [...(now.is.lists.length ? [['no_longer_blocked', listsOf(now.is.lists), 'warn']] : []), ...now.is.profiles.map((x) => ['profile_ends', x.name, 'warn']), ...now.pauses.map((x) => ['pause_ends', x, 'warn'])])],
        warnings: [...(p.on ? ['dns_on_router'] : off), ...(now.home.length > 1 ? ['dns_whole_home'] : [])],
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
      if (!Object.values(set).some(Boolean)) return nothing('home.dns_settings', p, now, ctx, 'settings', 'dns_settings');
      const onOff = (v) => ({ word: v ? 'switched_on' : 'switched_off' });
      // back to a server of their own only the person gets
      const back = !(set.provider && w.provider === 'custom');
      const was = { provider: w.provider, fallback_router: w.fallback, record: w.record, vpn_names: w.vpn };
      return {
        target: target(now, 'settings'), did: ['dns_settings', { device: now.name }],
        lines: [line(p.gateway), ...(set.provider ? [['dns_provider_was', w.provider === 'custom' ? w.url : { word: `dns_${w.provider}` }], ['dns_provider_is', { word: `dns_${p.provider}` }]] : []),
          ...(set.fallback_router ? [['dns_fallback', onOff(p.fallback_router)]] : []), ...(set.record ? [['dns_record', onOff(p.record)]] : []), ...(set.vpn_names ? [['dns_vpn_names', onOff(p.vpn_names)]] : [])],
        warnings: [...(set.provider ? ['dns_provider_sees'] : []), ...(set.provider && w.provider === 'quad9' ? ['dns_quad9_blocks'] : []), ...(set.provider && w.provider === 'custom' ? ['dns_own_blocks'] : []), ...(set.record && p.record ? ['dns_records'] : []), ...(set.fallback_router ? [p.fallback_router ? 'dns_fallback_on' : 'dns_fallback_off'] : []), ...(set.vpn_names && !p.vpn_names ? ['dns_vpn_names_off'] : []), ...general(p.gateway, now), ...(back ? [] : ['no_way_back'])],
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
      if (!e.added.length && !e.removed.length) return nothing('home.dns_exceptions', p, now, ctx, 'exceptions', 'dns_exceptions');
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
    state: ({ gateway: g }) => state(g, standard, { shared: sharedWithVpn(g, dns().DEFAULT_ID) }),
    plan(p, now, ctx) {
      begin(p, now, ctx);
      const r = rules(p, now.is);
      if (same(now.is, r.after)) return nothing('home.dns_standard', p, now, ctx, 'default', 'dns_standard');
      const open = looser(now.is, r.after);
      return {
        target: target(now, 'default'), did: ['dns_standard', { device: now.name }], lines: [line(p.gateway), ...r.lines, ...open.lines],
        warnings: ['dns_standard_for', ...open.warnings, ...alsoVpn(now), ...general(p.gateway, now), ...(r.can ? [] : ['no_way_back'])],
        undo: r.can ? { function: 'home.dns_standard', params: { gateway: p.gateway, ...r.back } } : null,
      };
    },
    reached: (p, now) => same(now.is, rules(p, now.is).after),
    call: (p, now) => ({ params: { id: p.gateway, pid: dns().DEFAULT_ID }, body: body(now.is, rules(p, now.is).after) }), out: () => ({ changed: true }),
  }),
  'home.profile_add': later({
    route: 'POST /gateways/:id/dns/profiles', partial: true, area: 'home', effect: 'change', right: 'home',
    de: 'Werbefilter: Profil anlegen', en: 'DNS filter: make a profile', params: { gateway: GW, profile: { type: 'text', max: 40, say: 'Name, for example "Kinder"' }, block: RULES.block, safe_search: RULES.safe_search, times: RULES.times },
    clean: mayKnow, state: ({ gateway: g, profile: n }) => profile(g, n),
    plan(p, now, ctx) {
      begin(p, now, ctx);
      if (now.id !== null || dns().get(p.gateway).profiles[0].name.toLowerCase() === p.profile.toLowerCase()) throw no('profile', 'taken');
      if (dns().get(p.gateway).profiles.length >= 16) throw no('profile', 'too_many');
      const { after } = rules(p, EMPTY(p.profile));
      return {
        target: target(now, `new:${names.fold(p.profile)}`), did: ['profile_added', { name: p.profile }],
        lines: [line(p.gateway), ['profile', p.profile], ['blocked_is', listsOf(after.lists)], ['safe_search', { word: after.safeSearch ? 'switched_on' : 'switched_off' }], ...timesOf('block_times_is', after.schedules)],
        warnings: ['profile_empty', ...general(p.gateway, now)], undo: { function: 'home.profile_delete', params: { gateway: p.gateway, profile: p.profile } },
      };
    },
    reached: (p, now) => now.id !== null,
    call: (p) => { const { after } = rules(p, EMPTY(p.profile)); return { params: { id: p.gateway }, body: { name: p.profile, lists: after.lists, safeSearch: after.safeSearch, schedules: after.schedules } }; }, out: () => ({ made: true }),
  }),
  'home.profile_change': later({
    route: 'PUT /gateways/:id/dns/profiles/:pid', partial: true, area: 'home', effect: 'change', right: 'home',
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
      // whose profile changes may get looser rules, whatever happens to the profile itself
      const s = dns().get(p.gateway);
      const turns = turned(now, s, { ...s, profiles: s.profiles.map((x) => (x.id === now.id ? { ...x, ...m.after } : x)) }, { in: m.people.in, out: m.people.out, rules: m.after });
      const name = p.name !== undefined && p.name !== now.is.name;
      return {
        target: target(now, now.id), claims: name ? [`profile:${now.home[0]}:${names.fold(p.name)}`] : [], did: ['profile_changed', { name: now.is.name }],
        lines: uniq([line(p.gateway), ['profile', profileNamed(now)], ...(name ? [['new_name', p.name]] : []), ...m.lines, ...r.lines, ...open.lines, ...turns.lines]),
        warnings: [...new Set([...open.warnings, ...turns.warnings, ...(same(now.is, { ...m.after, name: now.is.name, users: now.is.users, devices: now.is.devices }) ? [] : ['profile_for_members']), ...alsoVpn(now), ...general(p.gateway, now), ...(r.can ? [] : ['no_way_back'])])],
        undo: r.can ? { function: 'home.profile_change', params: { gateway: p.gateway, profile: name ? p.name : now.is.name, ...(name ? { name: now.is.name } : {}), ...r.back, ...m.back } } : null,
      };
    },
    reached: (p, now) => now.id !== null && same(now.is, moved(p, { ...now, elsewhere: [] }, rules(p, now.is).after).after),
    call: (p, now) => ({ params: { id: p.gateway, pid: now.id }, body: body(now.is, moved(p, now, rules(p, now.is).after).after) }), out: () => ({ changed: true }),
  }),
  'home.profile_delete': later({
    route: 'DELETE /gateways/:id/dns/profiles/:pid', area: 'home', effect: 'hard', deletes: true, right: 'home',
    de: 'Werbefilter: Profil löschen', en: 'DNS filter: delete a profile', params: { gateway: GW, profile: PROFILE }, clean: mayKnow, state: (p) => profile(p.gateway, p.profile),
    plan(p, now) {
      is({ on: now.on });
      alike(now);
      there(now);
      const open = looser(now.is, now.standard);
      const s = dns().get(p.gateway);
      const turns = turned(now, s, { ...s, profiles: s.profiles.filter((x) => x.id !== now.id) }, { in: [], out: now.is.users, rules: now.is });
      return {
        target: target(now, now.id), did: ['profile_deleted', { name: now.is.name }], lines: uniq([line(p.gateway), ['profile', profileNamed(now)], ...members(now.is), ...open.lines, ...turns.lines]),
        warnings: [...new Set([...turns.warnings, ...open.warnings])].concat([ ...(now.shared ? ['dns_shared_ends'] : []), ...general(p.gateway, now), 'no_way_back']),
      };
    },
    call: (p, now) => ({ params: { id: p.gateway, pid: now.id } }), out: () => ({ deleted: true }),
  }),
  // ─── One page for an hour, on a VPN device of this person (services/vpnDnsPages.js) ───
  'home.dns_page': {
    route: 'POST /system/dns/pages', area: 'home', effect: 'change', always: true, private: { 'mcp.line.dns_page': 'mcp.word.a_page' }, // like the activity log of the DNS protection
    de: 'DNS-Schutz: eine Seite eine Stunde erlauben', en: 'DNS protection: allow one page for an hour',
    params: { device: { type: 'id', say: 'Number of a VPN device of the person themselves, from peers.list' }, domain: { type: 'text', max: 253, say: 'The blocked page, like example.com; everything below it opens, too. Always for one hour' } },
    clean: pageClean, state: (p, ctx) => pageState(p, ctx),
    async plan(p, now) {
      if (now.page !== null) throw new McpError('no_change');
      if (now.is !== 'filtered') throw no('device', 'not_filtered');
      let q;
      try { q = await pages().check(p.domain, { peerId: p.device }); } catch (e) { throw pageError(e); }
      // never laid before the person: a page somebody is lured to would only need one tap
      if (q.danger === null) throw new McpError('failed', { reason: 'ERR_UNAVAILABLE' });
      if (q.danger) throw no('domain', 'dangerous');
      if (q.denied) throw no('domain', 'always_blocked');
      if (q.action !== 'block') throw new McpError('no_change');
      return {
        target: `dnspage:${p.device}:${p.domain}`, did: ['dns_page', { device: now.name }],
        lines: [['device', { device: names.deviceOf(p.device) }], ['dns_page', p.domain, 'warn'], ['dns_page_time', { word: 'hours_1' }]],
        warnings: ['dns_page_below', 'dns_page_stronger'], undo: { function: 'home.dns_page_end', params: p },
      };
    },
    reached: (p, now) => now.page !== null, isOver: (p) => !pages().running(p.device, p.domain),
    call: (p) => ({ body: { peerId: p.device, domain: p.domain } }),
    out: (b) => ({ allowed: true, until: b.page.until, ...(b.page.stronger ? { still_blocked_by: b.page.stronger } : {}) }),
  },
  'home.dns_page_end': {
    route: 'DELETE /system/dns/pages/:id', area: 'home', effect: 'change', always: true, private: { 'mcp.line.dns_page_shut': 'mcp.word.a_page' },
    de: 'DNS-Schutz: eine erlaubte Seite wieder sperren', en: 'DNS protection: block an allowed page again',
    params: { device: { type: 'id', say: 'Number of a VPN device of the person themselves, from peers.list' }, domain: { type: 'text', max: 253, say: 'The page as it was allowed' } },
    clean: pageClean, state: (p, ctx) => pageState(p, ctx),
    plan(p, now) {
      if (now.page === null) throw new McpError('no_change');
      return { target: `dnspage:${p.device}:${p.domain}`, did: ['dns_page_end', { device: now.name }], lines: [['device', { device: names.deviceOf(p.device) }], ['dns_page_shut', p.domain]] };
    },
    call: (p, now) => ({ params: { id: now.page } }), out: () => ({ blocked_again: true }),
  },
};

const pages = () => require('../../../vpnDnsPages');
/** What the service refuses, in the words of the answer. */
function pageError(e) {
  if (!e || typeof e.code !== 'string' || !e.code.startsWith('ERR_')) return e;
  if (e.code === 'ERR_NOT_FOUND') return new McpError('not_found', { field: 'device' });
  if (e.code === 'ERR_INVALID' || e.code === 'ERR_PAGE_SUFFIX') return no('domain', e.code === 'ERR_INVALID' ? 'invalid' : 'whole_ending');
  return new McpError('failed', { reason: e.code });
}
function pageClean(p, ctx) {
  mayLook(p, ctx);
  try { return { ...p, domain: pages().domainOf(p.domain) }; } catch (e) { throw pageError(e); }
}
/** Somebody else's device, a child's and none at all: one answer. No time in it: it would change between question and answer. */
function pageState(p, ctx) {
  try {
    const d = pages().ownDevice(ctx.userId, p.device);
    const g = pages().running(p.device, p.domain);
    return { name: d.name, is: d.state, page: g ? g.id : null };
  } catch (e) { throw pageError(e); }
}

function EMPTY(name) { return { name, lists: [], safeSearch: false, allow: [], deny: [], schedules: [], users: [], devices: [] }; }
function uniq(lines) { const seen = new Set(); return lines.filter((l) => { const k = JSON.stringify(l); if (seen.has(k)) return false; seen.add(k); return true; }); }
/**
 * Who follows other rules afterwards: every device at home, compared profile with profile as the gateways do it. Somebody
 * whose devices are not known yet is compared with the standard profile. → { lines, warnings }
 */
function turned(now, before, after, { in: inn, out, rules: own }) {
  const lines = [];
  const warnings = new Set();
  const compare = (a, b) => { const o = looser(a, b); lines.push(...o.lines); o.warnings.forEach((x) => warnings.add(x)); };
  for (const d of switched(now.home, before, after)) {
    // into another profile than the one it is about, or out of one: said with the name of the device
    if (d.from.id !== now.id && d.from.id !== dns().DEFAULT_ID) lines.push(['profile_so_far', { device: nameOf(d), rest: d.from.name }]);
    if (d.to.id !== now.id && d.to.id !== dns().DEFAULT_ID) lines.push(['profile_then', { device: nameOf(d), rest: d.to.name }]);
    if (d.to.id === dns().DEFAULT_ID) warnings.add('profile_member_standard');
    compare(d.from, d.to);
  }
  for (const u of inn) if (!hasDevices(u, now.home)) compare(now.standard, own);
  for (const u of out) { warnings.add('profile_member_standard'); if (!hasDevices(u, now.home)) compare(now.is, now.standard); }
  return { lines: lines.slice(0, 100).concat(lines.length > 100 ? [['profile_then', { word: 'more', n: lines.length - 100 }, 'warn']] : []), warnings: [...warnings] };
}
const nameOf = (d) => (d.id ? lan(d.id).device : { name: d.mac });
const hasDevices = (user, home) => !!getDb().prepare(`SELECT 1 FROM netwatch_devices WHERE owner_user_id = ? AND peer_id IN (${marks(home)})`).get(user, ...home);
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
  const people = { in: [], out: [] };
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
      if (what === 'person') people.in.push(inn);
    }
    if (out !== undefined && after[list].includes(out)) {
      after[list] = after[list].filter((x) => x !== out);
      lines.push(['profile_leaves', show(out), 'warn']);
      back[`add_${what}`] = out;
      if (what === 'person') people.out.push(out);
    }
  }
  return { after, lines, back, people };
}
function exists(what, id, home) {
  return what === 'person' ? !!getDb().prepare('SELECT 1 FROM users WHERE id = ? AND enabled = 1 AND system_account IS NULL').get(id) : !!getDb().prepare(`SELECT 1 FROM netwatch_devices WHERE id = ? AND peer_id IN (${marks(home)})`).get(id, ...home);
}
