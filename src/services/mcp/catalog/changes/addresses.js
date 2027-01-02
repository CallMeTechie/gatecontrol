'use strict';

// Web addresses of the person, whoever made them (docs/feature-mcp.md „Webadressen und Hosts (F2)“). Everything here asks:
// they belong to somebody. What is open to the internet afterwards counts as opening it, whatever was changed about it, and
// opening itself stands alone in its request. An address Claude made with an end stays with routes.create and routes.close:
// pointed elsewhere, it would take that end with it.

const { getDb } = require('../../../../db/connection');
const { McpError } = require('../../errors');
const web = require('../../web');
const leads = require('./leads');
const served = require('./served');
const logger = require('../../../../utils/logger');
const { same } = require('../../store');
const { routeState, isPublic, linesOf, whoOf, nameOf, titleOf, written } = require('./webstate');

const { no } = leads;
const ID = { type: 'id', say: 'Number of the route from routes.list' };
const ADDRESS = { type: 'text', max: 253, say: 'Full name, for example "fotos.example.com"' };
const NOTE = { type: 'text', max: 255, optional: true, say: 'Note, only seen by people who manage GateControl; empty removes it' };
const VISIBLE = { type: 'choice', of: ['vpn', 'internet'], say: 'vpn: only devices of the VPN; internet: everybody' };

const row = (id) => getDb().prepare('SELECT * FROM routes WHERE id = ?').get(id);
const lower = (d) => (d ? d.toLowerCase() : null);
const addressIn = (p) => {
  const address = web.clean(p.address);
  if (!address) throw no('address', 'invalid');
  return { ...p, address };
};

/** Changed only by its own program; or it is Claude's with an end; or GateControl itself hangs on it. */
function mayTouch(id, now, { away = false } = {}) { // away: the way there changes, also to whom it is open
  if (now.managed) throw new McpError('managed', { by: 'CON10ER' });
  const r = row(id);
  if (r.claude_ref) throw new McpError('made_by_claude');
  // the person confirms, and takes back, over the way that would be gone
  const ways = require('../../../assistant/plans/actions/routes');
  if (away && ways.carriesUs(ways.row(id), {})) throw new McpError('own_way');
  return r;
}
/** What everybody gets to see who may come in afterwards. s: the state then */
const inside = (s) => [...whoOf(s), ['login', { word: `login_${s.login || 'none'}` }, ...(isPublic(s) && !s.login ? ['warn'] : [])], ...(s.enabled ? [] : [['state', { word: 'is_off' }]])];
/** What has to be said about what stands on the internet afterwards. */
function openWarnings(s, port) {
  if (!s.enabled && s.external) return ['opens_when_on'];
  if (!isPublic(s) || s.access !== 'internet') return [];
  return [...(s.login ? [] : [s.port ? 'port_to_all' : 'open_to_all']), ...(s.port && leads.REMOTE.includes(port) ? ['remote_port'] : [])];
}
/** Beside where it led: where it leads afterwards. */
const then = (lines) => lines.map(([k, ...x]) => [k === 'leads_to' ? 'leads_then' : k, ...x]);
const placeName = (s) => (s.domain ? [`address:${lower(s.domain)}`] : [`port:${s.udp ? 'udp' : 'tcp'}:${s.port}`]);
const effectOf = (s) => (isPublic(s) ? 'outward' : 'change');
/** Everything but the sums, which move with every change. */
const but = (s, more = {}) => ({ ...s, sum: 0, ...more });

/** The place „what stands under this name or port“, for making and deleting alike: the way back is compared with it. */
function find(p) {
  let r = null;
  if (p.id !== undefined) r = row(p.id);
  else if (p.address !== undefined) r = getDb().prepare("SELECT * FROM routes WHERE LOWER(domain) = ? AND (route_type IS NULL OR route_type <> 'l4')").get(p.address);
  else r = getDb().prepare("SELECT * FROM routes WHERE route_type = 'l4' AND l4_protocol = ? AND l4_listen_port = ? AND COALESCE(l4_tls_mode, 'none') = 'none' ORDER BY enabled DESC, id").get(p.protocol, String(p.listen));
  return { is: r ? { id: r.id, ...routeState(r.id) } : null };
}

/** A domain without a gateway of its own takes the first one led somewhere below it as the rule for all later ones. */
function setsRule(address) {
  const z = require('../../../domainZones').resolveZone(address);
  const d = z && getDb().prepare('SELECT gateway_kind FROM domains WHERE id = ?').get(z.domain_id);
  return !!d && !d.gateway_kind;
}
const listens = { protocol: { type: 'choice', of: ['tcp', 'udp'], say: 'tcp or udp' }, listen: { type: 'int', min: 1, max: 65535, say: 'Port GateControl listens on' } };
function freePort(p, ctx) {
  if (require('../../../../utils/validate').isPortBlocked(p.listen) || require('../../../assistant/plans/actions/hosts').ownPorts().has(p.listen)) throw no('listen', 'reserved');
  // also one that is switched off, and ranges a person had written
  const { parsePortRange } = require('../../../../utils/validate');
  const hit = getDb().prepare("SELECT l4_listen_port AS l, l4_protocol AS u FROM routes WHERE route_type = 'l4'").all().some((r) => { const x = parsePortRange(String(r.l || '')); return r.u === p.protocol && !!x && p.listen >= x.start && p.listen <= x.end; });
  if (hit) throw no('listen', leads.canRead(ctx) ? 'taken' : 'not_possible');
}
/** Free, and allowed by the policy of GateControl. hostId: the host it is for, whose own names do not stand in the way */
function nameGoes(address, open, ctx, { hostId = 0, field = 'address' } = {}) {
  const zones = require('../../../domainZones');
  const others = getDb().prepare('SELECT domain, aliases FROM service_bundles WHERE id <> ? AND domain IS NOT NULL AND aliases IS NOT NULL').all(hostId);
  if (getDb().prepare("SELECT 1 FROM routes WHERE LOWER(domain) = ? AND (route_type IS NULL OR route_type <> 'l4') AND COALESCE(bundle_id, -1) <> ?").get(address, hostId)
    || others.some((b) => zones.aliasFqdns(b.domain, zones.parseAliases(b.aliases)).map(lower).includes(address))) throw no(field, leads.canRead(ctx) ? 'taken' : 'not_possible');
  const zone = zones.resolveZone(address);
  const policy = require('../../../routeDomainPolicy').checkDomainPolicy(address);
  const verified = zone && (getDb().prepare('SELECT status FROM domains WHERE id = ?').get(zone.domain_id) || {}).status === 'verified';
  if (policy.error && !(policy.error === 'public_domain_use_verified' && verified)) throw no(field, policy.error);
  if (open && policy.internalOnly) throw no(field, 'only_vpn');
}
async function leadsHere(address) { try { await require('../../../assistant/plans/actions/publish').reachable(address); } catch { throw new McpError('name_leads_elsewhere'); } }
const open = (ctx, id, on) => ctx.call('POST /routes/bulk', { body: { ids: [id], set: { external_enabled: on } } });

/**
 * Made closed, and opened only when everything in front of it stands. Until then it is marked like an address of Claude with
 * an end: what does not get that far is over from that moment, not served again, and removed as often as it takes.
 */
async function make(p, body, ctx) {
  await leads.notOwn(p.host, ctx);
  const on = p.visible === 'internet';
  if (on && p.address) await leadsHere(p.address);
  const mark = p.address ? web.begin({ accessId: ctx.access.id, domain: p.address, targetIp: body.target_kind === 'gateway' ? body.target_ip : ipOf(body.peer_id), port: p.port, https: p.https, internet: on, login: p.login, hours: 1 }) : null;
  const done = mark ? web.busyWith(mark) : () => {};
  let late = null;
  try {
    const x = await makeIt(p, body, ctx, mark);
    if (mark) web.handOver(mark);
    await served(); // it stays: hers already, and GateControl goes on trying
    return x;
  } catch (e) {
    late = e.finished || null;
    // GateControl is through with it later: finished as wanted it is hers, else it has to go
    if (late && mark) late.then(() => { const { is } = find({ address: p.address }); if (is && !p.login && asMade(p, leads.leadsTo(p, { undo: true, access: {} }), is)) web.handOver(mark); else web.due(mark); }).catch((x) => logger.warn({ err: x.message }, 'mcp: late web address not looked at'));
    throw e;
  } finally { if (late) late.then(done); else done(); }
}
const ipOf = (id) => String(getDb().prepare('SELECT allowed_ips FROM peers WHERE id = ?').get(id).allowed_ips).split('/')[0];
async function makeIt(p, body, ctx, mark) {
  let r;
  try { r = await ctx.call('POST /routes', { body: { ...body, external_enabled: false, ...(p.note ? { description: p.note } : {}) } }); } catch (e) { if (mark && !e.finished) web.forget(mark); throw e; }
  const { id } = r.route;
  if (mark) web.link(mark, id);
  if (p.visible === 'internet') {
    try {
      if (p.login) {
        const may = () => { if (require('../../accesses').problemOf(require('../../store').access(ctx.access.id))) throw new McpError('no_access'); };
        await require('../../../assistant/plans/actions/publish').guard(id, { email: web.loginEmail(ctx.userId), env: { may }, note: () => {}, mine: () => ({ ...routeState(id), login: null }) });
      } else await open(ctx, id, true);
    } catch (e) {
      // GateControl may still be at it: nobody can say what holds
      if (e.finished) throw e;
      if (mark) web.due(mark);
      try { await require('../../../routes').remove(id); if (mark) web.forget(mark); } catch (x) {
        logger.error({ err: x.message, routeId: id }, 'mcp: web address that could not be opened as wanted not removed yet');
        throw mark ? new McpError('not_closed') : e;
      }
      if (e instanceof McpError) throw e;
      throw e.code === 'publish_cert' ? new McpError('no_certificate') : new McpError('login_not_held');
    }
  }
  return { id, ...(p.address ? { url: `https://${p.address}` } : { port: p.listen, protocol: p.protocol }), visible: p.visible, ...(r.tls ? { certificate: r.tls.state } : {}) };
}
const asMade = (p, x, is) => !!is && is.enabled && is.external === (p.visible === 'internet') && same(is.targets, [x.target]);

const PICTURE = { logo: 'branding_logo', background: 'branding_bg_image' };
const without = (what, route, de, en) => ({
  route, area: 'outward', effect: 'hard', deletes: true, de, en, params: { id: ID },
  state: ({ id }) => ({ ...routeState(id), has: !!(row(id) || {})[PICTURE[what]] }),
  plan({ id }, now) {
    mayTouch(id, now);
    if (!now.has) throw new McpError('no_change');
    return { target: `route:${id}`, claims: placeName(now), did: [`web_no_${what}`, { address: nameOf(now) }], lines: [['address', titleOf(now)]], warnings: ['no_way_back'] };
  },
  call: (p) => ({ params: { id: p.id } }), out: () => ({ removed: true }),
});

module.exports = {
  'routes.add': {
    route: 'POST /routes', partial: true, area: 'outward', effect: 'change',
    de: 'Webadresse für ein Gerät anlegen, im VPN oder Heimnetz', en: 'Make a web address for a device in the VPN or a home network',
    params: { address: ADDRESS, ...leads.PARAMS, https: { type: 'boolean', optional: true, say: 'true when the service itself speaks https' }, visible: VISIBLE, login: { type: 'boolean', optional: true, say: 'Only with visible=internet: a code by mail to the person in front of it' }, note: NOTE },
    clean(p) {
      if (p.login && p.visible !== 'internet') throw no('login', 'only_internet');
      return addressIn({ ...p, https: p.https === true, login: p.login === true });
    },
    state: (p) => find({ address: p.address }),
    plan(p, _now, ctx) {
      const on = p.visible === 'internet';
      nameGoes(p.address, on, ctx);
      const x = leads.leadsTo(p, ctx);
      const email = p.login ? web.loginEmail(ctx.userId) : null;
      if (p.login && !email) throw no('login', 'not_possible');
      return {
        target: `address:${p.address}`, effect: on ? 'outward' : 'change', single: on, did: [on ? 'web_made_open' : 'web_made', { address: written(p.address) }],
        lines: [['address', written(p.address)], ...leads.lines(x), ['who', { word: on ? 'who_internet' : 'who_vpn' }], ...(on ? [email ? ['login', { word: 'login_mail', to: email }] : ['login', { word: 'login_none' }, 'warn']] : []), ...(p.note ? [['new_note', p.note]] : []), ['ends', { word: 'never' }]],
        warnings: [...(on && !email ? ['open_to_all'] : []), ...x.warnings, ...(web.listed(p.address) ? ['name_listed'] : []), ...(setsRule(p.address) ? ['sets_rule'] : [])],
        undo: { function: 'routes.delete', params: { address: p.address } },
      };
    },
    notes: leads.ownNotes,
    slow: (p) => p.visible === 'internet',
    behindSignIn: (p) => (p.visible === 'internet' && !p.login ? { ...p, login: true } : null),
    isOver: (p) => !find({ address: p.address }).is,
    // without an answer nobody saw the login hold
    reached(p, { is }) { return !p.login && asMade(p, leads.leadsTo(p, { undo: true, access: {} }), is); },
    run: (p, now, ctx) => make(p, { domain: p.address, route_type: 'http', https_enabled: true, backend_https: p.https, ...leads.leadsTo(p, ctx).body }, ctx),
  },
  'routes.add_port': {
    route: 'POST /routes', partial: true, area: 'outward', effect: 'change',
    de: 'Port weiterleiten (TCP oder UDP)', en: 'Forward a port (TCP or UDP)',
    params: { ...listens, ...leads.PARAMS, visible: VISIBLE, note: NOTE },
    state: (p) => find({ protocol: p.protocol, listen: p.listen }),
    plan(p, _now, ctx) {
      const on = p.visible === 'internet';
      freePort(p, ctx);
      const x = leads.leadsTo(p, ctx);
      if (p.protocol === 'udp') leads.udpGoes(x.body);
      const title = nameOf({ port: p.listen, udp: p.protocol === 'udp' });
      return {
        target: `port:${p.protocol}:${p.listen}`, effect: on ? 'outward' : 'change', single: on, did: [on ? 'port_made_open' : 'port_made', { address: title }],
        lines: [['address', title], ...leads.lines(x), ['who', { word: on ? 'who_internet' : 'who_vpn' }], ...(on ? [['login', { word: 'login_none' }, 'warn']] : []), ...(p.note ? [['new_note', p.note]] : []), ['ends', { word: 'never' }]],
        warnings: [...(on ? ['port_to_all', ...(leads.REMOTE.includes(p.port) ? ['remote_port'] : [])] : []), ...x.warnings],
        undo: { function: 'routes.delete', params: { protocol: p.protocol, listen: p.listen } },
      };
    },
    notes: leads.ownNotes,
    isOver: (p) => !find({ protocol: p.protocol, listen: p.listen }).is,
    reached: (p, { is }) => asMade(p, leads.leadsTo(p, { undo: true, access: {} }), is),
    run: (p, now, ctx) => make(p, { route_type: 'l4', l4_protocol: p.protocol, l4_listen_port: String(p.listen), l4_tls_mode: 'none', https_enabled: false, ...leads.leadsTo(p, ctx).body }, ctx),
  },
  'routes.point': {
    route: 'PUT /routes/:id', partial: true, area: 'outward', effect: 'change',
    de: 'Webadresse woanders hinführen (Ziel wechseln)', en: 'Lead a web address elsewhere (change its target)',
    params: { id: ID, ...leads.PARAMS, https: { type: 'boolean', optional: true, say: 'Does the service itself speak https? Without it: as before' } },
    state: ({ id }) => ({ ...routeState(id), https: !!(row(id) || {}).backend_https }),
    plan(p, now, ctx) {
      const r = mayTouch(p.id, now, { away: true });
      if (now.targets.length > 1 || (now.port === null && JSON.parse(r.backends || '[]').length)) throw no('id', 'several_targets');
      // a gateway stands in for another one: the next change back would undo this
      if (r.original_peer_id) throw no('id', 'stand_in');
      if (p.https !== undefined && now.port !== null) throw no('https', 'only_web');
      const x = leads.leadsTo(p, ctx);
      if (now.udp) leads.udpGoes(x.body);
      const https = p.https === undefined ? now.https : p.https;
      const next = { ...now, targets: [x.target], group: x.group };
      if (same([next.targets, next.group, https], [now.targets, now.group, now.https])) throw new McpError('no_change');
      const back = leads.asParams(r);
      const kind = (r.target_kind === 'gateway') !== (x.body.target_kind === 'gateway');
      // what belongs to a device in the home network goes when it leads out of there
      const lost = kind && !!(r.wol_enabled || r.wol_mac || r.backend_tls_fingerprint);
      return {
        target: `route:${p.id}`, claims: placeName(now), effect: effectOf(next), did: ['web_pointed', { address: nameOf(now) }],
        lines: [['address', titleOf(now)], ...linesOf(now).slice(1 + now.names.length).filter(([k]) => k === 'leads_to' || k === 'via_group').map(([k, v]) => [k === 'leads_to' ? 'led_to' : 'was_via_group', v]), ...then(linesOf(next).slice(1)), ...(https === now.https ? [] : [['speaks', { word: https ? 'speaks_https' : 'speaks_http' }]]), ...inside(next)],
        warnings: [...openWarnings(next, p.port), ...x.warnings, ...(isPublic(next) ? ['open_elsewhere'] : []), ...(!lost && r.wol_enabled ? ['wakes_other'] : []), ...(!lost && r.backend_tls_fingerprint ? ['pinned_other'] : []), ...(!back || lost ? ['no_way_back'] : [])],
        undo: back && !lost ? { function: 'routes.point', params: { id: p.id, ...back, ...(now.port === null ? { https: now.https } : {}) } } : null,
      };
    },
    reached(p, now, before) { const x = leads.leadsTo(p, { undo: true, access: {} }); return same(but(now), but(before, { targets: [x.target], group: x.group, https: p.https === undefined ? before.https : p.https })); },
    notes: leads.ownNotes,
    async run(p, now, ctx) {
      await leads.notOwn(p.host, ctx);
      const { body } = leads.leadsTo(p, ctx);
      await ctx.call('PUT /routes/:id', { params: { id: p.id }, body: { ...body, ...(p.https === undefined ? {} : { backend_https: p.https }) } });
      await served();
      return { id: p.id, changed: true };
    },
  },
  'routes.visible': {
    route: 'POST /routes/bulk', partial: true, area: 'outward', effect: 'change',
    de: 'Webadresse ins Internet stellen oder nur im VPN zeigen', en: 'Open a web address to the internet or keep it in the VPN',
    params: { id: ID, visible: VISIBLE },
    state: ({ id }) => routeState(id),
    plan(p, now) {
      const on = p.visible === 'internet';
      mayTouch(p.id, now, { away: true });
      if (now.external === on) throw new McpError('no_change');
      if (on && now.domain && require('../../../routeDomainPolicy').internalOnlyDomain(now.domain)) throw no('visible', 'only_vpn');
      const next = { ...now, external: on, access: now.access === 'peers' ? 'peers' : p.visible };
      const port = leads.asParams(row(p.id));
      return {
        target: `route:${p.id}`, claims: placeName(now), effect: on ? 'outward' : 'change', single: on, did: [on ? 'web_opened' : 'web_inside', { address: nameOf(now) }],
        lines: [...linesOf(now), ...inside(next)],
        // switched off it is not open yet, but the next switch would open it
        warnings: on ? [...openWarnings({ ...next, enabled: true }, port && port.port), ...(now.enabled ? [] : ['opens_when_on']), ...(now.domain && web.listed(now.domain) ? ['name_listed'] : [])] : ['gone_outside'],
        undo: { function: 'routes.visible', params: { id: p.id, visible: now.external ? 'internet' : 'vpn' } },
      };
    },
    reached: (p, now, before) => same(but(now, { access: 0 }), but(before, { access: 0, external: p.visible === 'internet' })),
    async run(p, now, ctx) {
      if (p.visible === 'internet' && now.domain && now.port === null) await leadsHere(now.domain);
      await open(ctx, p.id, p.visible === 'internet');
      await served();
      return { id: p.id, visible: p.visible };
    },
  },
  'routes.rename': {
    route: 'PUT /routes/:id', partial: true, area: 'outward', effect: 'change',
    de: 'Name einer Webadresse ändern (Domain)', en: 'Change the name of a web address (domain)',
    params: { id: ID, address: ADDRESS }, clean: addressIn,
    state: ({ id }) => routeState(id),
    plan(p, now, ctx) {
      const r = mayTouch(p.id, now, { away: true });
      if (now.port !== null || !now.domain) throw no('id', 'only_web');
      const was = web.clean(now.domain);
      if (p.address === was) throw new McpError('no_change');
      // its other names and ports hang on the host: hosts.change moves all of them together
      if (now.names.length || (r.bundle_id && (getDb().prepare('SELECT COUNT(*) AS n FROM routes WHERE bundle_id = ?').get(r.bundle_id).n > 1 || (getDb().prepare('SELECT aliases FROM service_bundles WHERE id = ?').get(r.bundle_id) || {}).aliases))) throw no('id', 'use_hosts_change');
      nameGoes(p.address, now.external, ctx, { hostId: r.bundle_id || 0 });
      // there is a host of this name already, with ports only: it becomes part of it, and out of there it does not come by itself
      const joins = !!getDb().prepare('SELECT 1 FROM service_bundles WHERE LOWER(domain) = ? AND id <> ?').get(p.address, r.bundle_id || 0);
      return {
        target: `route:${p.id}`, claims: [...placeName(now), `address:${p.address}`], effect: effectOf(now), did: ['web_renamed', { from: now.domain, to: written(p.address) }],
        lines: [['old_address', titleOf(now)], ['new_address', written(p.address)], ...linesOf(now).slice(1), ...inside(now)],
        warnings: [...openWarnings(now), 'address_moves', ...(web.listed(p.address) ? ['name_listed'] : []), ...(setsRule(p.address) ? ['sets_rule'] : []), ...(joins ? ['joins_host', 'no_way_back'] : [])],
        undo: was && !joins ? { function: 'routes.rename', params: { id: p.id, address: was } } : null,
      };
    },
    reached: (p, now, before) => same(but(now), but(before, { domain: p.address })),
    async run(p, now, ctx) {
      if (isPublic(now)) await leadsHere(p.address);
      const b = await ctx.call('PUT /routes/:id', { params: { id: p.id }, body: { domain: p.address } });
      await served();
      return { id: p.id, address: b.route.domain, ...(b.tls ? { certificate: b.tls.state } : {}) };
    },
  },
  'routes.note': {
    route: 'PUT /routes/:id', partial: true, area: 'outward', effect: 'change',
    de: 'Notiz oder Bezeichnung einer Webadresse ändern', en: 'Change the note or the label of a web address',
    params: { id: ID, note: NOTE, label: { type: 'text', max: 64, optional: true, say: 'Name people read in their app beside the address; empty removes it' } },
    state: ({ id }) => { const s = routeState(id); const r = row(id); return { ...s, note: r.description || '', label: r.label || '' }; },
    plan(p, now, ctx) {
      mayTouch(p.id, now);
      const note = p.note !== undefined && p.note !== now.note;
      const label = p.label !== undefined && p.label !== now.label;
      if (!note && !label) throw new McpError('no_change');
      if (label && !ctx.undo && require('../../names').looksLikeAddress(p.label)) throw no('label', 'looks_like_address');
      return {
        target: `route:${p.id}`, claims: placeName(now), did: ['web_noted', { address: nameOf(now) }],
        lines: [['address', titleOf(now)], ...(label ? [['old_label', now.label || '–'], ['new_label', p.label || '–']] : []), ...(note ? [['old_note', now.note || '–'], ['new_note', p.note || '–']] : [])],
        undo: { function: 'routes.note', params: { id: p.id, ...(note ? { note: now.note } : {}), ...(label ? { label: now.label } : {}) } },
      };
    },
    reached: (p, now) => (p.note === undefined || now.note === p.note) && (p.label === undefined || now.label === p.label),
    call: (p) => ({ params: { id: p.id }, body: { ...(p.note === undefined ? {} : { description: p.note }), ...(p.label === undefined ? {} : { label: p.label }) } }),
    out: (b) => ({ id: b.route.id, note: b.route.description || '', label: b.route.label || '' }),
  },
  'routes.watch': {
    route: 'POST /routes/bulk', partial: true, area: 'outward', effect: 'change',
    de: 'Überwachung einer Webadresse ein- oder ausschalten', en: 'Switch the monitoring of a web address on or off',
    params: { id: ID, on: { type: 'boolean', say: 'true: GateControl looks regularly whether it answers' } },
    state: ({ id }) => ({ ...routeState(id), watched: !!(row(id) || {}).monitoring_enabled }),
    plan(p, now) {
      mayTouch(p.id, now);
      if (now.watched === p.on) throw new McpError('no_change');
      return { target: `route:${p.id}`, claims: placeName(now), did: [p.on ? 'web_watched' : 'web_unwatched', { address: nameOf(now) }], lines: [['address', titleOf(now)]], warnings: p.on ? [] : ['nobody_told'], undo: { function: 'routes.watch', params: { id: p.id, on: now.watched } } };
    },
    reached: (p, now) => now.watched === p.on,
    call: (p) => ({ body: { ids: [p.id], set: { monitoring_enabled: p.on } } }),
    out: (b) => ({ changed: b.changed }),
  },
  'routes.delete': {
    route: 'DELETE /routes/:id', area: 'outward', effect: 'hard', deletes: true,
    de: 'Webadresse oder Weiterleitung löschen', en: 'Delete a web address or a forwarding',
    params: { id: { ...ID, optional: true, say: `${ID.say}. Either this, address, or protocol and listen` }, address: { ...ADDRESS, optional: true }, protocol: { ...listens.protocol, optional: true }, listen: { ...listens.listen, optional: true } },
    clean(p) {
      if ((p.protocol === undefined) !== (p.listen === undefined)) throw no(p.listen === undefined ? 'listen' : 'protocol', 'missing');
      if ([p.id, p.address, p.listen].filter((x) => x !== undefined).length !== 1) throw no('id', 'only_one');
      return p.address === undefined ? p : addressIn(p);
    },
    state: find,
    plan(p, { is }, ctx) {
      if (!is) throw new McpError('not_found', { field: p.id !== undefined ? 'id' : (p.address !== undefined ? 'address' : 'listen') });
      if (is.managed) throw new McpError('managed', { by: 'CON10ER' });
      const r = row(is.id);
      const own = r.claude_ref && web.openOf(ctx.access.id, lower(r.domain));
      if (own) throw new McpError('made_by_claude');
      if (!r.claude_ref) mayTouch(is.id, is, { away: true });
      return { target: `route:${is.id}`, claims: placeName(is), did: ['web_deleted', { address: nameOf(is) }], lines: [...linesOf(is), ...inside(is)], warnings: ['all_goes', 'no_way_back'] };
    },
    async run(p, { is }, ctx) { const b = await ctx.call('DELETE /routes/:id', { params: { id: is.id } }); if (!b.pending) await served(); return { deleted: nameOf(is), ...(b.pending ? { not_finished: true } : {}) }; },
    reached: (p, now) => !now.is,
  },
  'routes.remove_logo': without('logo', 'DELETE /routes/:id/branding/logo', 'Logo von einer Anmeldeseite entfernen', 'Remove the logo from a sign-in page'),
  'routes.remove_background': without('background', 'DELETE /routes/:id/branding/bg-image', 'Hintergrundbild von einer Anmeldeseite entfernen', 'Remove the background picture from a sign-in page'),
  'routes.check': {
    route: 'POST /routes/:id/check', area: 'outward', effect: 'change', always: false, why: 'Only asks the service behind an address that is there whether it answers.',
    de: 'Prüfen, ob eine Webadresse antwortet', en: 'Check whether a web address answers', params: { id: ID },
    state: ({ id }) => routeState(id),
    plan({ id }, now, ctx) {
      // whether it answers says whether the device is there, allowed or not
      if (require('../../presence').others(ctx.userId).routes.has(id)) throw new McpError('not_shown');
      // GateControl asks a device of the VPN; into a home network it does not look this way and would call it gone
      if (row(id).target_kind === 'gateway') throw no('id', 'not_through_gateway');
      return { target: `route:${id}`, claims: placeName(now), did: ['web_checked', { address: nameOf(now) }], lines: [['address', titleOf(now)], ...linesOf(now).filter(([k]) => k === 'leads_to')], warnings: row(id).circuit_breaker_enabled ? ['check_counts'] : [] };
    },
    call: ({ id }) => ({ params: { id } }),
    out: (b) => ({ answers: b.up === true, ...(Number.isFinite(b.responseTime) ? { milliseconds: b.responseTime } : {}) }),
  },
  'routes.reset_breaker': {
    route: 'POST /routes/:id/circuit-breaker/reset', area: 'outward', effect: 'change',
    de: 'Notabschaltung einer Webadresse aufheben (Circuit Breaker)', en: 'Lift the emergency cut-off of a web address (circuit breaker)', params: { id: ID },
    state: ({ id }) => { const s = routeState(id); const r = row(id); return { ...s, cut: r.circuit_breaker_enabled ? r.circuit_breaker_status !== 'closed' && !!r.circuit_breaker_status : null }; },
    plan({ id }, now) {
      if (now.cut === null) throw no('id', 'no_breaker');
      if (!now.cut) throw new McpError('no_change');
      return { target: `route:${id}`, claims: placeName(now), effect: effectOf(now), did: ['web_uncut', { address: nameOf(now) }], lines: [...linesOf(now), ...inside(now)], warnings: openWarnings(now) };
    },
    call: ({ id }) => ({ params: { id } }), out: () => ({ working: true }),
  },
  'routes.certificate_retry': {
    route: 'POST /tls/:host/retry', partial: true, area: 'outward', effect: 'change',
    de: 'Zertifikat einer Webadresse noch einmal anfordern', en: 'Ask for the certificate of a web address once more', params: { address: { ...ADDRESS, say: 'Name from routes.certificates' } }, clean: addressIn,
    state({ address }) {
      if (!known(address)) throw new McpError('not_found', { field: 'address' });
      const s = require('../../../tlsGuard').statusFor([address])[0];
      return { state: s ? s.state : null, open: openAt(address) };
    },
    plan({ address }, now) {
      if (!['failed', 'paused'].includes(now.state)) throw new McpError('no_change');
      // it paused for want of one: with it the address answers again
      return { target: `certificate:${address}`, effect: now.open ? 'outward' : 'change', did: ['certificate_asked', { address: written(address) }], lines: [['address', written(address)]], warnings: ['certificate_few'] };
    },
    call: ({ address }) => ({ params: { host: address } }),
    out: (b) => ({ state: b.status ? b.status.state : null }),
  },
  'routes.check_name': {
    route: 'POST /routes/check-dns', area: 'outward', effect: 'change', always: false, why: 'Only looks up where a name leads that GateControl serves already; no other name can be asked for.',
    de: 'Prüfen, ob der Name einer Webadresse hierher führt (DNS)', en: 'Check whether the name of a web address leads here (DNS)', params: { address: ADDRESS }, clean: addressIn,
    state({ address }) { if (!known(address)) throw new McpError('not_found', { field: 'address' }); return { address }; },
    plan: ({ address }) => ({ target: `name:${address}`, did: ['name_checked', { address: written(address) }], lines: [['address', written(address)]] }),
    call: ({ address }) => ({ body: { domain: address } }), out: (b) => ({ leads_here: b.resolves === true }),
  },
};

/** Does anything under this name stand on the internet: an address, a port forward, or the host it is a further name of? */
function openAt(address) {
  const zones = require('../../../domainZones');
  const name = lower(address);
  return getDb().prepare('SELECT r.id, r.domain, b.aliases FROM routes r LEFT JOIN service_bundles b ON b.id = r.bundle_id WHERE r.domain IS NOT NULL').all()
    .filter((r) => lower(r.domain) === name || zones.aliasFqdns(lower(r.domain), zones.parseAliases(r.aliases)).map(lower).includes(name))
    .some((r) => isPublic(routeState(r.id)));
}
/** Only names that are here: whoever may ask for any name could say something with it to whoever answers for it. */
function known(address) {
  const zones = require('../../../domainZones');
  return getDb().prepare('SELECT 1 FROM routes WHERE LOWER(domain) = ?').get(address) !== undefined
    || getDb().prepare('SELECT domain, aliases FROM service_bundles WHERE aliases IS NOT NULL AND domain IS NOT NULL').all().some((b) => zones.aliasFqdns(b.domain, zones.parseAliases(b.aliases)).map(lower).includes(address));
}
Object.defineProperty(module.exports, '_parts', { value: { mayTouch, inside, then, openWarnings, find, freePort, nameGoes, leadsHere, placeName, asMade, NOTE, ADDRESS }, enumerable: false });
