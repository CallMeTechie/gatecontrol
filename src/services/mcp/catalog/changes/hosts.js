'use strict';

// Hosts: one name below a domain with everything it answers to (a web page, ports, other names), and all of it leads to one
// device. Same rules as in addresses.js. A new host is always only for the VPN; each address is opened by itself with
// routes.visible, so that nobody opens five things with one look.

const { getDb } = require('../../../../db/connection');
const { McpError } = require('../../errors');
const place = require('./place');
const web = require('../../web');
const leads = require('./leads');
const served = require('./served');
const { same } = require('../../store');
const { routeState, isPublic, linesOf, nameOf, written, to } = require('./webstate');
const { mayTouch, inside, then, openWarnings, find, freePort, leadsHere, nameGoes, placeName, asMade, NOTE, ADDRESS } = require('./addresses')._parts;

const { no } = leads;
const hosts = () => require('../../../hosts');
const zones = () => require('../../../domainZones');
const ID = { type: 'id', say: 'Number of the host from routes.zones' };
const LAN = { type: 'text', max: 253, optional: true, say: 'IPv4 address of the device in the home network; only where the domain leads to a gateway' };
const LABEL = /^(?:@|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)$/;
const lower = (d) => (d ? d.toLowerCase() : null);
const bundle = (id) => getDb().prepare('SELECT * FROM service_bundles WHERE id = ?').get(id);
const entriesOf = (id) => getDb().prepare('SELECT * FROM routes WHERE bundle_id = ? ORDER BY id').all(id);
const zoneOf = (id) => (id == null ? null : getDb().prepare('SELECT * FROM domains WHERE id = ?').get(id) || null);
const listOf = (text) => (text ? text.split(', ') : []);
const anyOf = (list) => [...new Set(list)];

/** A host with all it answers to, and the domain above it: that one says where new entries lead. */
function stateOf(id) {
  const h = bundle(id);
  if (!h) return null;
  return {
    id, name: h.name, domain: h.domain || null, sub: h.subdomain || null, note: h.description || '', aliases: zones().parseAliases(h.aliases), serve: h.alias_mode === 'serve', apart: h.gateway_override === 1,
    entries: entriesOf(id).map((r) => ({ id: r.id, ...routeState(r.id) })), sum: place.sum({ host: place.strip('service_bundles', h), zone: place.strip('domains', zoneOf(h.domain_id)) }),
  };
}
const need = (id) => { const s = stateOf(id); if (!s) throw new McpError('not_found', { field: 'id' }); return s; };
/** The place „host of this name“, for making and deleting alike. */
function byName(p) {
  const h = p.id !== undefined ? bundle(p.id) : getDb().prepare('SELECT * FROM service_bundles WHERE LOWER(domain) = ? ORDER BY id').get(p.address);
  return { is: h ? stateOf(h.id) : null };
}
/** All of it belongs to the person, and GateControl does not hang on it. */
const touchAll = (h, opt) => h.entries.forEach((e) => mayTouch(e.id, e, opt));
const anyOpen = (h) => h.entries.some(isPublic);
const claimsOf = (h) => anyOf([...h.entries.flatMap(placeName), ...h.entries.map((e) => `route:${e.id}`), ...(h.domain ? [`address:${lower(h.domain)}`] : [])]);
/** Every entry with where it leads and who gets in. */
const everything = (h) => h.entries.flatMap((e) => [...linesOf(e), ...inside(e)]);
const portOf = (e) => Number(String(e.targets[0].at).split(':').pop());
const warnings = (h) => anyOf(h.entries.flatMap((e) => openWarnings(e, portOf(e))));
const titleOf = (h) => (h.domain ? written(h.domain) : h.name);
/** Main name first, then the others. */
function namesOf(sub, zone, others) { const f = zones().fqdnOf(sub, zone.domain); return [f, ...zones().aliasFqdns(f, others)].map(lower); }

/** What the service says before it writes, as a field. */
function said(fn, ctx) {
  try { return fn(); } catch (e) {
    if (e instanceof McpError || !e.statusCode) throw e;
    const field = { ZONE_NO_GATEWAY: 'domain', LAN_HOST_REQUIRED: 'host', UDP_VIA_GATEWAY: 'domain' }[e.code] || (/template/i.test(e.message) ? 'template' : 'name');
    const reason = e.statusCode === 409 ? (leads.canRead(ctx) ? 'taken' : 'not_possible') : { ZONE_NO_GATEWAY: 'leads_nowhere', LAN_HOST_REQUIRED: 'missing', UDP_VIA_GATEWAY: 'gateway_too_old', DOMAIN_COLLISION: 'domain_collision', DOMAIN_UNVERIFIED: 'public_domain_use_verified', DEVICE_NAME: 'device_name' }[e.code] || 'invalid';
    throw no(field, reason);
  }
}
/** Where a domain or host leads (a target of domainZones.js), judged like any other target. */
function leadOf(...x) {
  try { return leadAt(...x); } catch (e) { if (e instanceof McpError && e.extra.field === 'device') throw no('domain', e.extra.reason); throw e; }
}
const leadAt = (t, host, port, ctx) => leads.leadsTo(t.kind === 'peer' ? { device: t.peer_id, port } : { ...(t.kind === 'pool' ? { group: t.pool_id } : { gateway: t.peer_id }), ...(host ? { host } : {}), port }, ctx);
const entry = (e) => (e.type === 'http' ? { word: e.backend_https ? 'entry_https' : 'entry_http', n: e.target_port } : { word: `entry_${e.type}`, n: Number(e.listen_port), to: String(e.target_port) });

/** Everything about a new host as it would be made now. */
function newHost(p, ctx) {
  const zone = zoneOf(p.domain);
  if (!zone) throw new McpError('not_found', { field: 'domain' });
  const t = zones().zoneTarget(zone);
  if (!t) throw no('domain', 'leads_nowhere');
  const entries = said(() => hosts().resolveEntries(p.template ? { template: p.template } : { entries: [{ type: 'http', target_port: p.port, backend_https: p.https === true }] }), ctx);
  if (t.kind === 'peer' && p.host) throw no('host', 'only_home');
  const lead = leadOf(t, p.host, entries[0].target_port, ctx);
  const body = { subdomain: p.name, ...(p.host ? { lan_host: p.host } : {}), entries, external_enabled: false, ...(p.note ? { description: p.note } : {}) };
  return { entries, body, lead, fqdn: lower(said(() => hosts().checkCreate(zone.id, body), ctx).fqdn) };
}
/** Ports at the device behind a host as it would be made. */
const newPorts = (p) => { try { return hosts().resolveEntries(p.template ? { template: p.template } : { entries: [{ type: 'http', target_port: p.port }] }).map((e) => e.target_port); } catch { return [p.port]; } };
const newName = (p) => { const z = zoneOf(p.domain); return z && LABEL.test(p.name) ? lower(zones().fqdnOf(p.name, z.domain)) : null; };

/** What hosts.change makes of a host: names, targets, and which of it really moves. */
function changed(p, now, ctx) {
  const rows = entriesOf(p.id);
  const home = rows.filter((r) => r.target_kind === 'gateway');
  const was = anyOf(home.map((r) => r.target_lan_host || '–'));
  const zone = zoneOf(bundle(p.id).domain_id);
  const named = !!zone && !!now.sub;
  const others = p.aliases === undefined ? now.aliases : listOf(p.aliases);
  const serve = p.serve === undefined ? now.serve : p.serve;
  const x = {
    zone, home, was, others, serve, note: p.note !== undefined && p.note !== now.note, moves: p.name !== undefined && p.name !== now.sub,
    list: !same(others, now.aliases), mode: serve !== now.serve, device: p.host !== undefined && !(was.length === 1 && was[0] === p.host),
    before: named ? namesOf(now.sub, zone, now.aliases) : [], after: named ? namesOf(p.name === undefined ? now.sub : p.name, zone, others) : [],
  };
  if (p.host !== undefined && !home.length) throw no('host', 'only_home');
  if ((x.moves || x.list || x.mode) && !named) throw no(x.moves ? 'name' : 'aliases', 'no_domain');
  x.leads = x.device ? home.map((r) => { const g = leads.asParams({ ...r, target_lan_host: p.host }); if (!g) throw no('id', 'leads_nowhere'); return leads.leadsTo(g, ctx); }) : [];
  x.next = { ...now, entries: now.entries.map((e) => {
    const i = x.device ? home.findIndex((r) => r.id === e.id) : -1;
    return { ...e, ...(e.domain && x.moves ? { domain: x.after[0] } : {}), ...(e.port === null ? { names: serve ? x.after.slice(1) : [] } : {}), ...(i < 0 ? {} : { targets: [x.leads[i].target] }) };
  }) };
  return x;
}

module.exports = {
  'hosts.create': {
    route: 'POST /domains/:id/hosts', partial: true, area: 'outward', effect: 'change',
    de: 'Host unter einer Domain anlegen, auch nach Vorlage (nur im VPN)', en: 'Make a host below a domain, also from a template (VPN only)',
    params: {
      domain: { type: 'id', say: 'Number of the domain from routes.zones; the host leads where the domain leads' }, name: { type: 'text', max: 200, say: 'What stands in front of the domain, for example "nas"; "@" is the domain itself' }, host: LAN,
      port: { type: 'int', min: 1, max: 65535, optional: true, say: 'Port of its web page. Either this or template' }, https: { type: 'boolean', optional: true, say: 'Only with port: true when the service itself speaks https' },
      template: { type: 'text', max: 50, optional: true, say: 'Several entries at once: id from routes.templates' }, note: NOTE,
    },
    clean(p) {
      if ((p.port === undefined) === (p.template === undefined)) throw no('port', p.port === undefined ? 'missing' : 'only_one');
      if (p.template !== undefined && p.https !== undefined) throw no('https', 'only_web');
      return { ...p, name: p.name.toLowerCase() };
    },
    state(p) { const address = newName(p); return address ? byName({ address }) : { is: null }; },
    plan(p, { is }, ctx) {
      if (is) throw no('name', leads.canRead(ctx) ? 'taken' : 'not_possible');
      const x = newHost(p, ctx);
      return {
        target: `host:${x.fqdn}`, claims: [`address:${x.fqdn}`, ...x.entries.filter((e) => e.type !== 'http').map((e) => `port:${e.type}:${e.listen_port}`)], did: ['host_made', { address: written(x.fqdn) }],
        lines: [['address', written(x.fqdn)], ...x.entries.map((e) => ['entry', entry(e)]), ...leads.lines({ ...x.lead, target: { ...x.lead.target, at: x.lead.target.at.replace(/:\d+$/, '') } }), ['who', { word: 'who_vpn' }], ...(p.note ? [['new_note', p.note]] : [])],
        warnings: [...x.lead.warnings, ...(web.listed(x.fqdn) ? ['name_listed'] : [])],
        undo: { function: 'hosts.delete', params: { address: x.fqdn } },
      };
    },
    isOver(p) { const address = newName(p); return !address || !byName({ address }).is; },
    reached(p, { is }) {
      if (!is || !is.entries.length || is.entries.some((e) => e.external)) return false;
      const t = zones().zoneTarget(zoneOf(p.domain));
      return is.entries.every((e) => same(e.targets, [leadOf(t, p.host, p.port === undefined ? portOf(e) : p.port, { undo: true, access: {} }).target]));
    },
    notes: (p, x) => leads.ownNotes(p, x, newPorts(p)),
    async run(p, now, ctx) {
      await leads.notOwn(p.host, ctx);
      const x = newHost(p, ctx);
      const b = await ctx.call('POST /domains/:id/hosts', { params: { id: p.domain }, body: x.body });
      await served();
      return { id: b.host.id, address: x.fqdn, visible: 'vpn', entries: x.entries.map((e) => ({ type: e.type, port: e.target_port, ...(e.listen_port ? { listen: Number(e.listen_port) } : {}) })) };
    },
  },
  'hosts.change': {
    route: 'PUT /hosts/:id', area: 'outward', effect: 'change',
    de: 'Host ändern: Name, weitere Namen, Adresse im Heimnetz, Notiz', en: 'Change a host: name, other names, address in the home network, note',
    params: {
      id: ID, name: { type: 'text', max: 200, optional: true, say: 'New name in front of the domain' }, host: { ...LAN, say: 'New IPv4 address of the device in the home network, for all entries' }, note: NOTE,
      aliases: { type: 'text', max: 700, optional: true, say: 'All other names it should have, separated by commas, at most 10; empty removes them' }, serve: { type: 'boolean', optional: true, say: 'Other names: true shows the same page there, false sends to the main name' },
    },
    clean(p, ctx) {
      const list = p.aliases === undefined ? [] : anyOf(p.aliases.toLowerCase().split(',').map((x) => x.trim()).filter(Boolean));
      if (list.length > 10 || list.some((x) => x === '@' || !LABEL.test(x))) throw no('aliases', 'invalid');
      const name = p.name === undefined ? undefined : p.name.toLowerCase();
      if (name !== undefined && !LABEL.test(name) && !(ctx && ctx.undo)) throw no('name', 'invalid');
      return { ...p, ...(name === undefined ? {} : { name }), ...(p.aliases === undefined ? {} : { aliases: list.join(', ') }) };
    },
    state: ({ id }) => need(id),
    plan(p, now, ctx) {
      const x = changed(p, now, ctx);
      const real = x.moves || x.list || x.mode || x.device;
      if (!real && !x.note) throw new McpError('no_change');
      touchAll(now, { away: real });
      if (x.others.length && !now.entries.some((e) => e.port === null)) throw no('aliases', 'only_web');
      const fresh = x.after.filter((n) => !x.before.includes(n));
      // another host of this name, also one with ports only: GateControl keeps them apart
      for (const n of fresh) if (getDb().prepare('SELECT 1 FROM service_bundles WHERE LOWER(domain) = ? AND id <> ?').get(n, p.id)) throw no(n === x.after[0] ? 'name' : 'aliases', leads.canRead(ctx) ? 'taken' : 'not_possible');
      for (const n of fresh) nameGoes(n, now.entries.some((e) => e.external), ctx, { hostId: p.id, field: n === x.after[0] ? 'name' : 'aliases' });
      if (x.device && x.home.some((r) => r.original_peer_id)) throw no('id', 'stand_in');
      // entries that led to different devices would all come back to one
      const back = !x.device || x.was.length === 1;
      const { next } = x;
      return {
        target: `host:${p.id}`, claims: anyOf([...claimsOf(now), ...x.after.map((n) => `address:${n}`)]), effect: real && anyOpen(next) ? 'outward' : 'change', single: anyOpen(next) && fresh.length > 0,
        did: ['host_changed', { address: titleOf(now) }],
        lines: [
          ...(x.moves ? [['old_address', written(x.before[0])], ['new_address', written(x.after[0])]] : [['host', titleOf(now)]]),
          ...(x.list || x.mode || (x.moves && x.others.length) ? [...x.before.slice(1).map((n) => ['old_name_also', written(n)]), ...x.after.slice(1).map((n) => ['new_name_also', written(n)]), ...(x.others.length ? [['names_do', { word: x.serve ? 'names_serve' : 'names_redirect' }]] : [])] : []),
          ...(x.device ? x.was.map((l) => ['led_to', l]) : []),
          ...(x.note ? [['old_note', now.note || '–'], ['new_note', p.note || '–']] : []),
          ...(real ? (x.device ? then : (l) => l)(everything({ ...next, entries: next.entries.map((e) => ({ ...e, names: [] })) })) : []),
        ],
        warnings: anyOf([...(real ? warnings(next) : []), ...x.leads.flatMap((y) => y.warnings), ...(x.device && anyOpen(next) ? ['open_elsewhere'] : []), ...(x.before.some((n) => !x.after.includes(n)) ? ['address_moves'] : []), ...(fresh.some((n) => web.listed(n)) ? ['name_listed'] : []),
          ...(x.device && x.home.some((r) => r.wol_enabled) ? ['wakes_other'] : []), ...(x.device && x.home.some((r) => r.backend_tls_fingerprint) ? ['pinned_other'] : []), ...(back ? [] : ['no_way_back'])]),
        undo: back ? { function: 'hosts.change', params: { id: p.id, ...(x.moves ? { name: now.sub } : {}), ...(x.list ? { aliases: now.aliases.join(', ') } : {}), ...(x.mode ? { serve: now.serve } : {}), ...(x.device ? { host: x.was[0] } : {}), ...(x.note ? { note: now.note } : {}) } } : null,
      };
    },
    reached: (p, now) => (p.name === undefined || now.sub === p.name) && (p.note === undefined || now.note === p.note) && (p.aliases === undefined || now.aliases.join(', ') === p.aliases) && (p.serve === undefined || now.serve === p.serve)
      && (p.host === undefined || entriesOf(p.id).filter((r) => r.target_kind === 'gateway').every((r) => r.target_lan_host === p.host)),
    notes: (p, x) => leads.ownNotes(p, x, entriesOf(p.id).map((r) => r.target_lan_port || r.target_port)),
    async run(p, now, ctx) {
      const x = changed(p, now, ctx);
      if (x.device) await leads.notOwn(p.host, ctx);
      if (anyOpen(x.next)) for (const n of x.after.filter((y) => !x.before.includes(y))) await leadsHere(n);
      await ctx.call('PUT /hosts/:id', { params: { id: p.id }, body: { ...(x.moves ? { subdomain: p.name } : {}), ...(x.device ? { lan_host: p.host } : {}), ...(x.note ? { description: p.note } : {}), ...(x.list ? { aliases: x.others } : {}), ...(x.mode ? { alias_mode: x.serve ? 'serve' : 'redirect' } : {}) } });
      await served();
      return { id: p.id, changed: true };
    },
  },
  'hosts.switch': {
    route: 'PUT /hosts/:id/toggle', area: 'outward', effect: 'change',
    de: 'Host mit allen Einträgen ein- oder ausschalten', en: 'Switch a host with all its entries on or off',
    params: { id: ID, on: { type: 'boolean', say: 'true: on, false: off' } },
    state: ({ id }) => need(id),
    plan(p, now) {
      if (!now.entries.length) throw no('id', 'empty');
      if (now.entries.every((e) => e.enabled === p.on)) throw new McpError('no_change');
      // half of them on: taking it back would leave them all alike
      if (now.entries.some((e) => e.enabled === p.on)) throw no('id', 'use_routes_switch');
      touchAll(now, { away: !p.on });
      const next = { ...now, entries: now.entries.map((e) => ({ ...e, enabled: p.on })) };
      const open = anyOpen(next);
      return {
        target: `host:${p.id}`, claims: claimsOf(now), effect: open ? 'outward' : 'change', single: open, did: [p.on ? (open ? 'host_opened' : 'host_on') : 'host_off', { address: titleOf(now) }],
        lines: [['host', titleOf(now)], ...(p.on ? everything(next) : now.entries.flatMap(linesOf))], warnings: warnings(next),
        undo: { function: 'hosts.switch', params: { id: p.id, on: !p.on } },
      };
    },
    reached: (p, now, before) => same(now.entries.map((e) => ({ ...e, sum: 0 })), before.entries.map((e) => ({ ...e, sum: 0, enabled: p.on }))),
    async run({ id, on }, now, ctx) { await ctx.call('PUT /hosts/:id/toggle', { params: { id }, body: { enabled: on } }); await served(); return { changed: true }; },
  },
  'hosts.follow_domain': {
    route: 'PUT /hosts/:id/gateway-override', area: 'outward', effect: 'change',
    de: 'Host wieder dahin führen, wohin seine Domain führt', en: 'Lead a host again to where its domain leads', params: { id: ID },
    state: ({ id }) => need(id),
    plan(p, now, ctx) {
      if (!now.apart) throw new McpError('no_change');
      touchAll(now, { away: true });
      const t = zones().zoneTarget(zoneOf(bundle(p.id).domain_id));
      if (!t) throw no('id', 'leads_nowhere');
      const rows = entriesOf(p.id).filter((r) => !hosts().isRdpOwned(getDb(), r));
      if (t.kind !== 'peer' && rows.some((r) => !r.target_lan_host)) throw no('id', 'only_home');
      const x = rows.map((r) => leadOf(t, t.kind === 'peer' ? null : r.target_lan_host, r.target_lan_port || r.target_port, ctx));
      const next = { ...now, entries: now.entries.map((e) => { const i = rows.findIndex((r) => r.id === e.id); return i < 0 ? e : { ...e, targets: [x[i].target], group: x[i].group }; }) };
      return {
        target: `host:${p.id}`, claims: claimsOf(now), effect: anyOpen(next) ? 'outward' : 'change', did: ['host_follows', { address: titleOf(now) }],
        lines: [['host', titleOf(now)], ...now.entries.map((e) => ['led_to', to(e.targets[0])]), ...then(everything(next))],
        warnings: anyOf([...warnings(next), ...x.flatMap((y) => y.warnings), ...(anyOpen(next) ? ['open_elsewhere'] : []), 'no_way_back']),
      };
    },
    async run({ id }, now, ctx) { await ctx.call('PUT /hosts/:id/gateway-override', { params: { id }, body: { override: false } }); await served(); return { changed: true }; },
  },
  'hosts.add_entry': {
    route: 'POST /hosts/:id/entries', partial: true, area: 'outward', effect: 'change',
    de: 'Eintrag zu einem Host hinzufügen: Webseite oder Port', en: 'Add an entry to a host: a web page or a port',
    params: {
      id: ID, kind: { type: 'choice', of: ['web', 'tcp', 'udp'], say: 'web: its web page, tcp or udp: one more port' }, port: leads.PARAMS.port, listen: { type: 'int', min: 1, max: 65535, optional: true, say: 'Only with tcp and udp: port GateControl listens on' },
      https: { type: 'boolean', optional: true, say: 'Only with web: true when the service itself speaks https' }, note: NOTE,
    },
    clean(p) {
      if ((p.kind === 'web') !== (p.listen === undefined)) throw no('listen', p.kind === 'web' ? 'only_port' : 'missing');
      if (p.kind !== 'web' && p.https !== undefined) throw no('https', 'only_web');
      return p;
    },
    state(p) { const h = need(p.id); return find(p.kind === 'web' ? { address: lower(h.domain) || '' } : { protocol: p.kind, listen: p.listen }); },
    plan(p, { is }, ctx) {
      const h = need(p.id);
      touchAll(h);
      const page = p.kind === 'web';
      if (page && !h.domain) throw no('id', 'no_domain');
      if (page && (is || h.entries.some((e) => e.port === null))) throw no('kind', leads.canRead(ctx) ? 'taken' : 'not_possible');
      if (!page) freePort({ protocol: p.kind, listen: p.listen }, ctx);
      const x = whereTo(p, ctx);
      if (p.kind === 'udp') leads.udpGoes(x.body);
      // GateControl takes this from the domain, the entry cannot say it
      const zone = zoneOf(bundle(p.id).domain_id);
      const external = zone ? zone.default_external_enabled === 1 : (h.entries[0] || {}).external === true;
      const s = { domain: page ? h.domain : null, port: page ? null : p.listen, udp: p.kind === 'udp', enabled: true, access: external ? 'internet' : 'vpn', external, login: null, devices: null };
      return {
        target: placeName(s)[0], claims: [`host:${p.id}`], effect: external ? 'outward' : 'change', single: external, did: [external ? 'entry_made_open' : 'entry_made', { address: nameOf(s) }],
        lines: [['host', titleOf(h)], ['entry', entry({ type: page ? 'http' : p.kind, target_port: p.port, listen_port: p.listen, backend_https: p.https })], ...leads.lines(x), ...inside(s), ...(p.note ? [['new_note', p.note]] : [])],
        warnings: [...openWarnings(s, p.port), ...(external ? ['domain_opens'] : []), ...x.warnings, ...(page && web.listed(h.domain) ? ['name_listed'] : [])],
        undo: { function: 'routes.delete', params: page ? { address: lower(h.domain) } : { protocol: p.kind, listen: p.listen } },
      };
    },
    isOver: (p) => p.kind !== 'web' && !find({ protocol: p.kind, listen: p.listen }).is,
    reached: (p, { is }) => !!is && asMade({ visible: is.external ? 'internet' : 'vpn' }, whereTo(p, { undo: true, access: {} }), is) && (getDb().prepare('SELECT bundle_id FROM routes WHERE id = ?').get(is.id) || {}).bundle_id === p.id,
    async run(p, now, ctx) {
      const b = await ctx.call('POST /hosts/:id/entries', { params: { id: p.id }, body: { type: p.kind === 'web' ? 'http' : p.kind, target_port: p.port, ...(p.kind === 'web' ? { backend_https: p.https === true } : { listen_port: String(p.listen), tls_mode: 'none' }), ...(p.note ? { description: p.note } : {}) } });
      await served();
      return { id: b.entry.id };
    },
  },
  'hosts.delete': {
    route: 'DELETE /hosts/:id', area: 'outward', effect: 'hard', deletes: true,
    de: 'Host mit allen Einträgen löschen', en: 'Delete a host with all its entries',
    params: { id: { ...ID, optional: true, say: `${ID.say}. Either this or address` }, address: { ...ADDRESS, optional: true } },
    clean(p) {
      if ((p.id === undefined) === (p.address === undefined)) throw no('id', p.id === undefined ? 'missing' : 'only_one');
      if (p.id !== undefined) return p;
      const address = web.clean(p.address);
      if (!address) throw no('address', 'invalid');
      return { address };
    },
    state: byName,
    plan(p, { is }) {
      if (!is) throw new McpError('not_found', { field: p.id === undefined ? 'address' : 'id' });
      touchAll(is, { away: true });
      return {
        target: `host:${is.id}`, claims: claimsOf(is), did: ['host_deleted', { address: titleOf(is) }],
        lines: [['host', titleOf(is)], ...(is.domain ? zones().aliasFqdns(is.domain, is.aliases).map((n) => ['also_address', written(n)]) : []), ...everything({ ...is, entries: is.entries.map((e) => ({ ...e, names: [] })) })], warnings: ['all_goes', 'no_way_back'],
      };
    },
    async run(p, { is }, ctx) { const b = await ctx.call('DELETE /hosts/:id', { params: { id: is.id } }); if (!b.pending) await served(); return { deleted: titleOf(is), ...(b.pending ? { not_finished: true } : {}) }; },
    reached: (p, now) => !now.is,
  },
};

/** New entries lead where the host does (services/hosts.js entryTarget): the way the domain says, unless the host goes its own. */
function whereTo(p, ctx) {
  const t = hosts().effectiveTarget(p.id);
  if (!t || (t.kind !== 'pool' && !t.peer_id)) throw no('id', 'leads_nowhere');
  const lead = entriesOf(p.id).find((r) => r.target_kind === 'gateway' && r.target_lan_host && !hosts().isRdpOwned(getDb(), r));
  if (t.kind !== 'peer' && !lead) throw no('id', 'only_home');
  return leadOf(t, lead && t.kind !== 'peer' ? lead.target_lan_host : null, p.port, ctx);
}
