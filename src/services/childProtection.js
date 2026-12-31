'use strict';

// Do the times and blocks a child has at home hold in the VPN as well? There the DNS filter of the home is not asked
// (homeDns.js), only the DNS protection of the VPN devices (vpnDns.js). Two questions, one measure:
//
//   protection(userId)   for a device that is still to come: the KI-Assistent makes no plan when it does not hold
//                        (assistant/plans/actions/phones.js, docs/feature-ki-assistent-einrichten.md „Kinder“)
//   notices()            the devices that are there and switched on: what does not hold, per child and reason. Shown to
//                        administrators on the dashboard, under „Sicherheit“ and in „Gerät hinzufügen“. Nothing is locked or
//                        changed. Without the VPN nothing holds on the way at all, whatever is set here
//
// Child: the role in a family group (householdSignin.isChild). A short outage of the filter and a short suspension are no
// notice, the dashboard has its own for both (vpnDns.notice); „Internet pausieren“ is no lasting rule.

const crypto = require('node:crypto');
const { getDb } = require('../db/connection');
const settings = require('./settings');

const PAUSE_COUNTS_MS = 60 * 60000; // a suspension shorter than this is no notice
const DISMISSED_KEY = 'child_protection.dismissed';
const CATALOG_PLUGIN = 'gatecontrol-dns';

const within = (few, many) => few.every((x) => many.includes(x));
const minuteOf = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };
/** A time as minutes from the start of its day; over midnight it goes beyond 1440. */
function spanOf(x) { const from = minuteOf(x.from); const to = minuteOf(x.to); return { from, to: to > from ? to : to + 1440 }; }
/** Does the time v of the VPN block everything h does at home? */
function timeHolds(h, v) {
  const a = spanOf(h);
  const b = spanOf(v);
  return within(h.days, v.days) && b.from <= a.from && b.to >= a.to && (v.block === 'all' || (h.block === 'categories' && within(h.categories, v.categories))) && within(v.allowAlways, h.allowAlways);
}
/** Does the profile of the VPN hold everything one at home does, without an exception more? What cannot be told is a no. */
function holdsAll(h, home, v, vpn) {
  return within(h.lists, v.lists) && (!h.safeSearch || v.safeSearch) && within(h.deny, [...v.deny, ...vpn.deny]) && within([...v.allow, ...vpn.allow], [...h.allow, ...home.allowAll]) && h.schedules.every((x) => v.schedules.some((y) => timeHolds(x, y)));
}
const DEFAULT_LISTS = () => require('./homeDnsCatalog').LISTS.filter((l) => l.defaultOn).map((l) => l.id);
/** Does it restrict anything beyond the advertising and malware lists everybody has? */
const restricts = (p) => p.schedules.length > 0 || p.safeSearch || p.deny.length > 0 || p.lists.some((l) => !DEFAULT_LISTS().includes(l));

/** The profiles that hold for a person at a home: the one that names them (else the one for all), and those of their devices. */
function profilesAt(gateway, h, userId) {
  const home = require('./homeDns');
  const ids = new Set([home.profileOfUser(gateway, userId).id]);
  const homes = require('./homeNetwork').homeOf(gateway);
  const devs = getDb().prepare(`SELECT id, peer_id, mac, owner_user_id FROM netwatch_devices WHERE peer_id IN (${homes.map(() => '?').join(',')}) ORDER BY id`).all(...homes);
  const map = home.assignment(gateway, h, devs);
  for (const d of devs) if (d.owner_user_id === userId && map.has(d.mac)) ids.add(map.get(d.mac));
  return h.profiles.filter((p) => ids.has(p.id));
}

const contentOf = (p) => ({ lists: p.lists, safeSearch: p.safeSearch, allow: p.allow, deny: p.deny, schedules: p.schedules });

/** What holds for a person at home: { list: [{ home settings, profile }] } of every gateway with the DNS filter on. */
function rulesAtHome(userId) {
  const out = [];
  for (const g of getDb().prepare("SELECT id FROM peers WHERE peer_type = 'gateway' AND enabled = 1 ORDER BY id").all()) {
    const h = require('./homeDns').get(g.id);
    if (h.enabled) for (const p of profilesAt(g.id, h, userId).filter(restricts)) out.push({ home: h, profile: p });
  }
  return out;
}
/** Is there a filter in the VPN at all? */
const filterOn = (s) => { const vpn = require('./vpnDns'); return vpn.available() && s.enabled && require('../../config/default').dns.enabled; };
/** Do these DNS servers ask this server and nobody else? */
function asksUs(dns) { const ip = require('../../config/default').wireguard.gatewayIp; return dns.length > 0 && dns.every((x) => x === ip); }
/** The first rule at home the profile v of the VPN does not hold, null when it holds them all. */
const broken = (rules, v, vpn) => rules.find((r) => !holdsAll(r.profile, r.home, v, vpn)) || null;

/**
 * For a device of this person that is still to come. Content counts, not the name: a profile linked with the home's carries the same, any
 * other has to hold at least as much.
 * → { why: null (it holds) | 'off' | 'paused' | 'rules', home: the profile at home that does not hold, null: a pause of the internet, profile: what holds in the VPN | null, foreign: may another DNS be used? }
 * live: false leaves out whether the filter answers this very moment (a short outage is no change of a rule)
 */
function protection(userId, { live = true } = {}) {
  const vpn = require('./vpnDns');
  const s = vpn.get();
  const on = filterOn(s) && asksUs(require('./peerDns').of({}).split(',').map((x) => x.trim())) && (!live || vpn.status().state === 'filtering');
  const paused = vpn.pauses().some((x) => x.scope === 'all' || (x.scope === 'user' && x.id === userId));
  const mine = s.profiles.find((p) => p.id === vpn.profileOfUser(userId, s).profileId) || s.profiles[0];
  const rules = rulesAtHome(userId);
  const gap = broken(rules, mine, s);
  const stopped = !!require('./homeInternet').current(userId).pause;
  const holds = !gap && !(stopped && !s.homeInternet);
  const why = !rules.length && !stopped ? null : (!on ? 'off' : (paused ? 'paused' : (holds ? null : 'rules')));
  const named = gap || rules[0];
  return { why, home: named ? named.profile.name : null, profile: on && !paused && restricts(mine) ? mine.name : null, foreign: !s.blockForeignDns };
}

// ─── The devices that are there ─────────────────

const isChild = (id) => require('./householdSignin').isChild(id);
const nameOf = (u) => u.display_name || u.username;
const children = () => getDb().prepare('SELECT id, username, display_name FROM users WHERE enabled = 1 AND system_account IS NULL ORDER BY id').all().filter((u) => isChild(u.id));
const anyChild = () => children().length > 0;

/**
 * Everything that does not hold right now → [{ id, userId, name, why, home, devices: [names], since, sig }], one per child and reason.
 *   why   'off' no filter in the VPN | 'device' this device does not ask it (another DNS server, excluded) | 'paused' | 'rules'
 *   sig   what the notice says: hidden by an administrator it stays away only as long as this stays the same
 */
function notices(now = Date.now()) {
  const kids = children();
  const out = [];
  if (kids.length) {
    const vpn = require('./vpnDns');
    const s = vpn.get();
    const on = filterOn(s);
    const pauses = vpn.pauses().filter((x) => now - Date.parse(x.since) >= PAUSE_COUNTS_MS);
    const known = new Map(vpn.resolve(s).map((d) => [d.peerId, d]));
    for (const u of kids) {
      const rules = rulesAtHome(u.id);
      if (!rules.length) continue;
      const found = new Map();
      for (const p of getDb().prepare("SELECT id, name, dns FROM peers WHERE user_id = ? AND enabled = 1 AND (peer_type IS NULL OR peer_type = 'regular') ORDER BY name COLLATE NOCASE, id").all(u.id)) {
        const d = known.get(p.id) || {};
        const v = s.profiles.find((x) => x.id === d.profileId) || s.profiles[0];
        const pause = pauses.find((x) => x.scope === 'all' || (x.scope === 'user' && x.id === u.id) || (x.scope === 'peer' && x.id === p.id));
        const gap = broken(rules, v, s);
        const own = require('./peerDns').of(p).split(',').map((x) => x.trim()).filter(Boolean);
        const why = !on ? 'off' : (d.state === 'excluded' || !asksUs(own) ? 'device' : (pause ? 'paused' : (gap ? 'rules' : null)));
        if (!why) continue;
        if (!found.has(why)) found.set(why, { home: (gap || rules[0]).profile.name, since: why === 'paused' ? pause.since : null, devices: [], said: [] });
        const f = found.get(why);
        f.devices.push(p.name);
        f.said.push([p.id, why === 'rules' ? contentOf(v) : null]);
      }
      for (const [why, f] of found) {
        const said = [why, f.said, rules.map((r) => contentOf(r.profile)), why === 'rules' ? [s.allow, s.deny] : null];
        out.push({ id: `${u.id}:${why}`, userId: u.id, name: nameOf(u), why, home: f.home, devices: f.devices, since: f.since, sig: crypto.createHash('sha256').update(JSON.stringify(said)).digest('hex').slice(0, 24) });
      }
    }
  }
  forget(out);
  return out;
}

/** What is hidden, as a list [{ id, sig }]; anything else in the setting counts as nothing. */
function dismissed() {
  let v = null;
  try { v = JSON.parse(settings.get(DISMISSED_KEY, '[]') || '[]'); } catch { v = null; }
  return Array.isArray(v) ? v.filter((x) => x && typeof x.id === 'string' && typeof x.sig === 'string').map((x) => ({ id: x.id, sig: x.sig })) : [];
}
const isHidden = (list, n) => list.some((x) => x.id === n.id && x.sig === n.sig);
/** What is over or says something else now is hidden no longer. */
function forget(list) {
  const was = dismissed();
  const keep = was.filter((x) => isHidden(list, x));
  if (keep.length !== was.length) settings.set(DISMISSED_KEY, JSON.stringify(keep));
}
/** An administrator hides one notice of the dashboard, for everybody, as it is now. → false when it says something else meanwhile */
function dismiss(id, sig, { ip = null, userId = null } = {}) {
  const n = notices().find((x) => x.id === id && x.sig === sig);
  if (!n) return false;
  settings.set(DISMISSED_KEY, JSON.stringify([...dismissed().filter((x) => x.id !== n.id), { id: n.id, sig: n.sig }]));
  require('./activity').log('child_protection_dismissed', `Notice hidden: rules at home do not hold on VPN devices of "${n.name}"`, { source: 'admin', ipAddress: ip, severity: 'info', details: { userId: n.userId, reason: n.why, actorId: userId } });
  return true;
}
/** For the dashboard: without what was hidden. */
function open(now) { const list = notices(now); const hidden = dismissed(); return list.filter((n) => !isHidden(hidden, n)); }

/** Where it is put right: the plugin that runs the DNS protection, else its entry in the catalogue. */
function href() {
  let p = null;
  try { p = require('./vpnDns').installedPlugin(); } catch { p = null; }
  if (!p) return `/settings/plugins/catalog/${CATALOG_PLUGIN}`;
  return require('./vpnDns').available() ? `/plugins/${encodeURIComponent(p.id)}` : `/settings/plugins/manage/${encodeURIComponent(p.id)}`;
}

/** „Gerät hinzufügen“: null unless the person is a child, else what would hold on a new device. */
function forNewDevice(userId) {
  if (!isChild(userId)) return null;
  const g = protection(userId, { live: false });
  return { why: g.why, home: g.home, profile: g.profile, href: href() };
}

/** Of these devices, those the DNS protection of the VPN holds for now → { devices, children }; null when there is none. */
function protectedAmong(ids) {
  const vpn = require('./vpnDns');
  const s = vpn.get();
  if (!filterOn(s)) return null;
  const here = vpn.resolve(s).filter((d) => ids.includes(d.peerId) && d.state === 'filtered');
  return { devices: here.length, children: here.filter((d) => d.user && isChild(d.user.id)).length };
}

module.exports = { asksUs, protectedAmong, protection, anyChild, notices, open, dismiss, forNewDevice, href, PAUSE_COUNTS_MS, DISMISSED_KEY };
