'use strict';

// Devices and gateways.

const ipaddr = require('ipaddr.js');
const { getDb } = require('../../../../db/connection');
const config = require('../../../../../config/default');
const { McpError } = require('../../errors');
const names = require('../../names');
const place = require('./place');
const { validatePeerName } = require('../../../../utils/validate');

const NAME = { type: 'text', max: 63, say: 'New name: letters, digits, spaces, hyphens, underscores; not like an address and not like another device' };

/** A name like the one GateControl is opened with: people would take the device for it. */
function likeGateControl(name) {
  let host = '';
  try { host = new URL(config.app.baseUrl || '').hostname.toLowerCase(); } catch { host = ''; }
  const n = name.toLowerCase().replace(/[\s_]+/g, '-');
  return n === 'gatecontrol' || (!!host && (n === host || n === host.split('.')[0]));
}

const TAGS_MAX = 20;
const TAG = /^[\p{L}\p{N}][\p{L}\p{N} ._+#/-]{0,63}$/u;
const TAGS_LONG = 2000; // more than anybody has: longer ones could not be put back
/** Comma separated, one spelling: no doubles, no blanks around. */
function tagsOf(v) {
  const list = [...new Map(String(v || '').split(',').map((t) => t.trim()).filter(Boolean).map((t) => [t.toLowerCase(), t])).values()];
  if (list.length > TAGS_MAX || list.some((t) => !TAG.test(t))) throw new McpError('params', { field: 'tags', reason: 'invalid' });
  return list.join(', ');
}
/** Names other programs look for by themselves, or people take for a service: not for Claude, whatever the person may do. */
const NOT_FOR_CLAUDE = new Set(['proxy', 'webproxy', 'autoconfig', 'autodiscover', 'mta-sts', 'gc', 'gatecontrol', 'portal', 'login', 'signin', 'sso', 'account', 'konto', 'accounts', 'www', 'web', 'update', 'updates', 'ntp', 'time', 'ldap', 'kerberos', 'smtp', 'imap', 'pop', 'mx', 'ftp', 'fritz', 'speedport', 'internet', 'config', 'setup', 'security', 'support', 'bank', 'passkey', 'claude']);
const FREED_MS = 7 * 86400000;
/** Who had this name in the VPN in the last days? People, saved links and programs still mean that device. → { name, at } | null */
function hadName(hostname, exceptId) {
  const since = new Date(Date.now() - FREED_MS).toISOString().slice(0, 19).replace('T', ' ');
  for (const r of getDb().prepare("SELECT event_type, details, created_at FROM activity_log WHERE event_type IN ('peer_hostname_changed', 'peer_deleted', 'batch_peers_deleted') AND created_at > ? ORDER BY id DESC").all(since)) {
    const d = parse(r.details) || {};
    const list = r.event_type === 'batch_peers_deleted' ? d.hostnames || [] : [{ peerId: d.peerId, name: d.name, hostname: r.event_type === 'peer_deleted' ? d.hostname : d.previous }];
    const it = list.find((x) => x && x.hostname && String(x.hostname).toLowerCase() === hostname && Number(x.peerId) !== exceptId);
    if (!it) continue;
    const p = getDb().prepare('SELECT name FROM peers WHERE id = ?').get(Number(it.peerId));
    return { name: p ? p.name : it.name || `#${it.peerId}`, at: `${r.created_at.replace(' ', 'T')}Z` };
  }
  return null;
}
const parse = (v) => { try { return JSON.parse(v || 'null'); } catch { return null; } };

/** A device with everything that counts for whoever sees it named. */
function deviceState(id, more = () => ({})) {
  const p = getDb().prepare('SELECT * FROM peers WHERE id = ?').get(id);
  if (!p) throw new McpError('not_found', { field: 'id' });
  return { name: p.name, gateway: p.peer_type === 'gateway', owner: p.user_id, sum: place.deviceSum(id), ...more(p) };
}
const ownerName = (id) => { const u = id === null ? null : getDb().prepare('SELECT username, display_name FROM users WHERE id = ?').get(id); return u ? u.display_name || u.username : null; };
/** Not at a device of the person, nor at the computer Claude works on: that would be its own access. */
const notOwn = (id, now, ctx) => { if ((now.owner !== null && now.owner === ctx.userId) || id === ctx.access.peer_id) throw new McpError('refused'); };

const OFF_EVENTS = ['peer_disabled', 'peer_expired', 'peer_license_disabled', 'batch_peers_disabled', 'peer_updated'];
/** Whoever switched it on later: what was before that does not explain why it is off now. */
const ON_EVENTS = ['peer_enabled', 'batch_peers_enabled', 'peer_license_restored'];
const nameOf = (userId) => { const u = Number.isSafeInteger(userId) ? getDb().prepare('SELECT username, display_name FROM users WHERE id = ?').get(userId) : null; return u ? u.display_name || u.username : null; };
/** Why is a device off, since when and by whom? What nobody can say is said as well. → { why, by?, at? } */
function offBecause(p) {
  let e = null;
  for (const r of getDb().prepare(`SELECT event_type, source, details, created_at FROM activity_log WHERE event_type IN (${[...OFF_EVENTS, ...ON_EVENTS].map(() => '?').join(',')}) ORDER BY id DESC LIMIT 5000`).all(...OFF_EVENTS, ...ON_EVENTS)) {
    const d = parse(r.details) || {};
    const it = r.event_type.startsWith('peer_license_') ? d.id : d.peerId;
    if (r.event_type.startsWith('batch_') ? !(d.peerIds || []).map(Number).includes(p.id) : Number(it) !== p.id || (r.event_type === 'peer_updated' && typeof d.enabled !== 'boolean')) continue;
    if (ON_EVENTS.includes(r.event_type) || d.enabled === true) break;
    e = { type: r.event_type, source: r.source, d, at: `${r.created_at.replace(' ', 'T')}Z` };
    break;
  }
  const at = e ? { at: e.at } : {};
  if (p.license_disabled) return { why: 'license', ...at };
  if (p.expires_at && Date.parse(p.expires_at) <= Date.now()) return { why: 'expired', at: new Date(Date.parse(p.expires_at)).toISOString() };
  const owner = p.user_id === null ? null : getDb().prepare('SELECT enabled FROM users WHERE id = ?').get(p.user_id);
  if (p.off_reason === 'access') return { why: 'access', ...at };
  if ((owner && !owner.enabled) || p.off_reason === 'account') return { why: 'owner', ...at };
  if (!e) return { why: 'unknown' };
  if (e.source === 'claude' || e.source === 'assistant') return { why: e.source, by: e.d.approvedBy || null, ...at };
  const by = nameOf(e.d.userId);
  return by ? { why: 'person', by, ...at } : { why: 'unknown', ...at };
}
const WARN_OFF = { license: 'off_license', expired: 'off_expired', owner: 'off_owner', person: 'off_on_purpose', unknown: 'off_unknown' };

/** What is not reachable without it: every forwarding that leads to it, also as one of several or through a group. By number: one more or another one counts. */
function behind(id) {
  const has = (json) => { const l = parse(json); return Array.isArray(l) && l.some((t) => t && t.peer_id === id); };
  const pools = getDb().prepare('SELECT g.id, g.name FROM gateway_pools g JOIN gateway_pool_members m ON m.pool_id = g.id WHERE m.peer_id = ? ORDER BY g.id').all(id)
    .map((g) => ({ ...g, others: getDb().prepare('SELECT p.id FROM gateway_pool_members m JOIN peers p ON p.id = m.peer_id WHERE m.pool_id = ? AND m.peer_id <> ? AND p.enabled = 1 ORDER BY p.id').all(g.id, id).map((x) => x.id) }));
  const routes = getDb().prepare('SELECT id, peer_id, target_peer_id, original_peer_id, target_pool_id, backends, mirror_targets FROM routes WHERE enabled = 1 ORDER BY id').all()
    .filter((r) => [r.peer_id, r.target_peer_id, r.original_peer_id].includes(id) || pools.some((g) => g.id === r.target_pool_id) || has(r.backends) || has(r.mirror_targets)).map((r) => r.id);
  return { routes, pools };
}

/** The address a device comes from on the internet, null when nobody knows. */
async function homes() {
  try { const { peers } = await require('../../../wireguard').getStatus(); return new Map(peers.filter((x) => x.endpoint).map((x) => [x.publicKey, String(x.endpoint).replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1')])); } catch { return new Map(); }
}
const INSIDE = ['private', 'carrierGradeNat', 'linkLocal', 'loopback', 'uniqueLocal', 'unspecified', 'multicast', 'broadcast'];
/** The connection an address belongs to: with IPv6 every device has its own, the first 64 bits are the home. Behind a private one can be any. → text | null */
function connection(ip) {
  let a;
  try { a = ipaddr.process(ip); } catch { return null; }
  if (INSIDE.includes(a.range())) return null;
  return a.kind() === 'ipv6' ? `6:${a.parts.slice(0, 4).join(':')}` : `4:${a}`;
}
/** true, false, or null: nobody can tell. IPv4 of one and IPv6 of the other says nothing. */
function sameHome(a, b) { const [x, y] = [connection(a), connection(b)]; return x && y && x[0] === y[0] ? x === y : null; }

module.exports = {
  'peers.rename': {
    route: 'PUT /peers/:id', partial: true, area: 'devices', effect: 'change', always: false, why: 'A name and a note change nobody\'s access and are taken back at once. It asks when a device at home has the name: the remote access takes both for one then.',
    de: 'Name oder Notiz eines Geräts ändern', en: 'Change the name or the note of a device',
    params: { id: { type: 'id', say: 'Number of the device from peers.list' }, name: { ...NAME, optional: true }, description: { type: 'text', max: 255, optional: true, say: 'Note; empty removes it' } },
    state({ id }) {
      const p = getDb().prepare("SELECT * FROM peers WHERE id = ?").get(id);
      if (!p) throw new McpError('not_found', { field: 'id' });
      return { name: p.name, description: p.description || '', gateway: p.peer_type === 'gateway', owner: p.user_id, sum: place.deviceSum(id) };
    },
    plan(p, now, ctx) {
      const no = (reason) => new McpError('params', { field: 'name', reason });
      if (p.name !== undefined && p.name !== now.name) {
        if (validatePeerName(p.name)) throw no('invalid');
        // back to the name it had is always allowed
        if (!ctx.undo && names.looksLikeAddress(p.name)) throw no('looks_like_address');
        if (ctx.undo ? getDb().prepare('SELECT 1 FROM peers WHERE name = ? AND id <> ?').get(p.name, p.id) : names.twin(p.name, p.id)) throw no(require('../../accesses').areasOf(ctx.access).read === 'off' ? 'not_possible' : 'taken'); // no way to find out names one may not look at
      }
      const name = p.name !== undefined && p.name !== now.name;
      const note = p.description !== undefined && p.description !== now.description;
      if (!name && !note) throw new McpError('no_change');
      const like = name && names.atHome(p.name);
      return {
        target: `peer:${p.id}`,
        claims: name ? [`name:${names.fold(p.name)}`] : [],
        lines: [['device', { device: names.deviceOf(p.id) }], ...(name ? [['new_name', p.name]] : []), ...(note ? [['old_note', now.description || '–'], ['new_note', p.description || '–']] : [])],
        did: name ? ['renamed', { from: now.name, to: p.name }] : ['noted', { device: now.name }],
        // of the person the access belongs to: always asked; and a name that could be taken for GateControl
        always: (now.owner !== null && now.owner === ctx.userId) || (name && likeGateControl(p.name)) || like,
        warnings: like ? ['name_like_home'] : [],
        undo: { function: 'peers.rename', params: { id: p.id, ...(name ? { name: now.name } : {}), ...(note ? { description: now.description } : {}) } },
      };
    },
    reached: (p, now) => (p.name === undefined || now.name === p.name) && (p.description === undefined || now.description === p.description),
    call: ({ id, ...body }) => ({ params: { id }, body }),
    out: (b) => ({ id: b.peer.id, name: b.peer.name, description: b.peer.description }),
  },
  'peers.tag': {
    route: 'PUT /peers/:id', partial: true, area: 'devices', effect: 'change', always: false, why: 'Tags only sort the list; nobody gets access by one.',
    de: 'Tags eines Geräts setzen', en: 'Set the tags of a device',
    params: { id: { type: 'id', say: 'Number of the device from peers.list' }, tags: { type: 'text', max: TAGS_LONG, say: `All tags it should have, separated by commas, at most ${TAGS_MAX}; empty removes them. The ones it has now are in peers.get` } },
    // back means exactly what was there, however a person had written it
    clean: (p, ctx) => (ctx && ctx.undo ? p : { ...p, tags: tagsOf(p.tags) }),
    state: ({ id }) => deviceState(id, (p) => ({ tags: p.tags || '' })),
    plan(p, now, ctx) {
      if (p.tags === now.tags) throw new McpError('no_change');
      if (now.tags.length > TAGS_LONG || now.tags !== now.tags.trim() || require('../../plain').has(now.tags)) throw new McpError('params', { field: 'tags', reason: 'no_way_back' });
      return {
        target: `peer:${p.id}`, did: ['tagged', { device: now.name }],
        lines: [['device', { device: names.deviceOf(p.id) }], ['old_tags', now.tags || '–'], ['new_tags', p.tags || '–']],
        always: now.owner !== null && now.owner === ctx.userId,
        undo: { function: 'peers.tag', params: { id: p.id, tags: now.tags } },
      };
    },
    reached: (p, now) => now.tags === p.tags,
    call: ({ id, tags }) => ({ params: { id }, body: { tags } }),
    out: (b) => ({ id: b.peer.id, tags: b.peer.tags || '' }),
  },
  'peers.hostname': {
    route: 'PATCH /peers/:id/hostname', area: 'devices', effect: 'change',
    de: 'Name eines Geräts im VPN ändern (DNS)', en: 'Change the name of a device in the VPN (DNS)',
    params: { id: { type: 'id', say: 'Number of the device from peers.list' }, hostname: { type: 'text', max: 63, say: 'Lower case letters, digits and hyphens; empty removes it' } },
    clean: (p) => ({ ...p, hostname: p.hostname.toLowerCase() }),
    state: ({ id }) => deviceState(id, (p) => ({ hostname: p.hostname || '', source: p.hostname_source || null })),
    plan(p, now, ctx) {
      if (p.hostname === now.hostname.toLowerCase()) throw new McpError('no_change');
      // said now, not after somebody confirmed it. Nothing is written: the reservation has nothing to do
      if (p.hostname) {
        if (!ctx.undo && (NOT_FOR_CLAUDE.has(p.hostname) || p.hostname.startsWith('xn--') || likeGateControl(p.hostname))) throw new McpError('params', { field: 'hostname', reason: 'reserved' });
        const dns = require('../../../dns');
        try { dns.reserveUniqueHostname(p.hostname, p.id, () => {}, { onClash: 'reject' }); } catch (e) {
          const taken = e instanceof dns.HostnameUnavailableError;
          throw new McpError('params', { field: 'hostname', reason: !taken ? 'invalid' : (require('../../accesses').areasOf(ctx.access).read === 'off' ? 'not_possible' : 'taken') });
        }
      }
      const had = p.hostname ? hadName(p.hostname, p.id) : null;
      return {
        target: `peer:${p.id}`, claims: p.hostname ? [`hostname:${p.hostname}`] : [], did: ['hostname', { device: now.name, to: p.hostname || '–' }],
        lines: [['device', { device: names.deviceOf(p.id) }], ['old_hostname', now.hostname || '–'], ['new_hostname', p.hostname || '–'], ...(had ? [['hostname_had', { word: 'had_until', to: had.name, at: had.at }, 'warn']] : [])],
        warnings: [...(had ? ['hostname_was_other'] : []), ...(now.hostname ? ['hostname_moves'] : []), ...(p.hostname && names.atHome(p.hostname) ? ['name_like_home'] : [])],
        undo: { function: 'peers.hostname', params: { id: p.id, hostname: now.hostname } },
      };
    },
    reached: (p, now) => now.hostname === p.hostname,
    call: ({ id, hostname }) => ({ params: { id }, body: { hostname: hostname || null } }),
    out: (b) => ({ id: b.peer.id, hostname: b.peer.hostname || null }),
  },
  'peers.switch': {
    route: 'PUT /peers/:id/toggle', area: 'devices', effect: 'change',
    de: 'Gerät oder Gateway ein- oder ausschalten', en: 'Switch a device or gateway on or off',
    params: { id: { type: 'id', say: 'Number of the device from peers.list' }, on: { type: 'boolean', say: 'true: it may connect to the VPN, false: it may not' } },
    state: ({ id }) => deviceState(id, (p) => ({ enabled: p.enabled === 1, newKeys: p.new_keys === 1, claude: !!getDb().prepare('SELECT 1 FROM mcp_accesses WHERE peer_id = ? AND revoked_at IS NULL').get(id), address: String(p.allowed_ips).split(',')[0].trim().split('/')[0], ownerName: ownerName(p.user_id), behind: behind(id), off: p.enabled === 1 ? null : offBecause(p) })),
    plan(p, now, ctx) {
      notOwn(p.id, now, ctx);
      if (now.enabled === p.on) throw new McpError('no_change');
      const { routes, pools } = now.behind;
      const last = pools.filter((g) => !g.others.length);
      return {
        target: `peer:${p.id}`, did: [p.on ? 'device_on' : 'device_off', { device: now.name }],
        lines: [['device', { device: names.deviceOf(p.id), rest: now.address }], ['belongs_to', now.ownerName || { word: 'nobody' }],
          ...(p.on ? [['off_since', now.off.at ? { word: 'at', at: now.off.at } : { word: 'not_known' }], ['off_why', { word: `off_${now.off.why}`, ...(now.off.by ? { to: now.off.by } : { to: '–' }) }, ...(WARN_OFF[now.off.why] ? ['warn'] : [])]] : []),
          ...(routes.length ? [['behind', { word: routes.length === 1 ? 'addresses_1' : 'addresses_n', n: routes.length }, ...(p.on ? [] : ['warn'])]] : []),
          ...pools.map((g) => ['in_group', g.name, ...(!p.on && !g.others.length ? ['warn'] : [])])],
        warnings: p.on ? [now.newKeys ? 'device_new_keys' : 'device_gets_in', ...(WARN_OFF[now.off.why] ? [WARN_OFF[now.off.why]] : [])] : [now.gateway ? 'gateway_goes' : 'device_goes', ...(now.gateway ? require('../../../gatewayGoesOn').goesOn(p.id).map((x) => `gateway_on_${x}`) : []), ...(now.claude ? ['claude_rests'] : []), ...(last.length ? ['group_empty'] : []), ...(now.owner === null && !now.gateway ? ['off_nobodys'] : [])],
        undo: { function: 'peers.switch', params: { id: p.id, on: now.enabled } },
      };
    },
    // whoever confirms from this device, or through this gateway, would cut off the way to take it back
    notFrom: (p) => (p.on ? [] : [p.id]),
    /** Of this moment and for whoever looks: is this gateway the way of the person or of Claude's computer? Not part of what is confirmed. */
    async notes(p, { access, who }) {
      if (p.on) return [];
      const d = getDb().prepare('SELECT public_key, peer_type FROM peers WHERE id = ?').get(p.id);
      if (!d) return [];
      const at = await homes();
      const here = at.get(d.public_key) || null;
      const accesses = require('../../accesses');
      const via = getDb().prepare('SELECT public_key, allowed_ips FROM peers').all().find((x) => accesses.sameComputer(who.ip, x));
      const plain = String(who.ip || '').replace(/^::ffff:/i, '') || null;
      if (d.peer_type !== 'gateway') {
        // through the VPN it is known who it is (notFrom); past it, it may be this one
        if (via || !here || !plain) return [];
        const same = here === plain || sameHome(here, plain);
        return same ? ['maybe_this_device'] : (same === null ? ['device_not_known'] : []);
      }
      const pc = getDb().prepare('SELECT public_key FROM peers WHERE id = ?').get(access.peer_id);
      const claude = sameHome(here, pc ? at.get(pc.public_key) : null);
      const person = sameHome(here, via ? at.get(via.public_key) : plain);
      return [...(claude ? ['home_of_claude'] : []), ...(person ? ['home_of_you'] : []), ...(claude === null || person === null ? ['home_not_known'] : [])];
    },
    reached: (p, now) => now.enabled === p.on,
    // the endpoint turns it over, whatever it is: looked at right before, and at what came of it
    async run(p, before, ctx) {
      const is = () => getDb().prepare('SELECT enabled FROM peers WHERE id = ?').get(p.id).enabled === 1;
      if (is() === p.on) throw new McpError('no_change');
      const b = await ctx.call('PUT /peers/:id/toggle', { params: { id: p.id } });
      if ((b.peer.enabled === 1) !== p.on) throw new McpError('other_way');
      return { id: p.id, on: p.on };
    },
  },
};
