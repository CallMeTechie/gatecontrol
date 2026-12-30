'use strict';

// „Handy für eine Person einrichten“ (docs/feature-ki-assistent-einrichten.md „Paket 6a“). Made only from a card a person
// filled in, and it waits like the step of a plugin does (plugin.js): nothing exists before the administrator who approved
// asks for the code.
//
//   params   { user, name, kind, rights }   rights: 'app' | 'vpn', what „Benutzer › Gerät hinzufügen“ offers as well
//   applied  { ticket, expiresAt, at, over?, redeemedAt?, token?, peer?, vpnAt?, hint?, platform?, key? } — never the code
//
// Two ways, one interface each (WAYS): the app redeems a setup code (clientEnrollment.js), an iPhone gets the configuration
// for the app WireGuard (peers.js), because GateControl has no app there. Another kind of device is another line in KINDS.
//
// The person is only read: no account, right, group or profile changes. What closes is this one device.

const crypto = require('node:crypto');
const { texts, ok, planError } = require('./common');
const text = require('../text');
const { make } = text;
const { PlanError } = require('../errors');
const { getDb } = require('../../../../db/connection');
const logger = require('../../../../utils/logger');
const qrcode = require('../../../qrcode');

const ISSUER = '#assistant'; // no id a plugin could have: its codes are read by nobody else
const CODE_MS = 10 * 60000;
const NO_HANDSHAKE_MS = 120000;
const NAME_MAX = 60;
const KINDS = Object.freeze({ android: Object.freeze({ way: 'code', platforms: Object.freeze(['android']) }), iphone: Object.freeze({ way: 'wireguard' }) });
const RIGHTS = Object.freeze({ app: null, vpn: Object.freeze(['client']) }); // null: what the app gets by default

const peers = () => require('../../../peers');
const enrollment = () => require('../../../remote/enrollment');
const agent = () => require('../../../remote/agentScript');

// ─── The person ─────────────────────────────────

/** People a device can be for: enabled accounts of people, never the household account. */
function people() {
  const child = require('../../../householdSignin').isChild;
  return getDb().prepare("SELECT id, COALESCE(NULLIF(display_name, ''), username) AS name FROM users WHERE enabled = 1 AND system_account IS NULL ORDER BY lower(COALESCE(NULLIF(display_name, ''), username)), id").all().map((u) => ({ id: u.id, name: u.name, child: child(u.id) }));
}
function personOf(id) {
  const u = getDb().prepare("SELECT id, role, enabled, system_account, COALESCE(NULLIF(display_name, ''), username) AS name FROM users WHERE id = ?").get(id);
  return u && u.enabled === 1 && !u.system_account ? { id: u.id, name: u.name, role: u.role, child: require('../../../householdSignin').isChild(u.id) } : null;
}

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
const DEFAULT_LISTS = () => require('../../../homeDnsCatalog').LISTS.filter((l) => l.defaultOn).map((l) => l.id);
/** Does it restrict anything beyond the advertising and malware lists everybody has? */
const restricts = (p) => p.schedules.length > 0 || p.safeSearch || p.deny.length > 0 || p.lists.some((l) => !DEFAULT_LISTS().includes(l));

/** The profiles that hold for a person at a home: the one that names them (else the one for all), and those of their devices. */
function profilesAt(gateway, h, userId) {
  const home = require('../../../homeDns');
  const ids = new Set([home.profileOfUser(gateway, userId).id]);
  const homes = require('../../../homeNetwork').homeOf(gateway);
  const devs = getDb().prepare(`SELECT id, peer_id, mac, owner_user_id FROM netwatch_devices WHERE peer_id IN (${homes.map(() => '?').join(',')}) ORDER BY id`).all(...homes);
  const map = home.assignment(gateway, h, devs);
  for (const d of devs) if (d.owner_user_id === userId && map.has(d.mac)) ids.add(map.get(d.mac));
  return h.profiles.filter((p) => ids.has(p.id));
}

/**
 * The times and blocks of a child at home, and whether they hold in the VPN: there the DNS filter of the home is not asked.
 * Content counts, not the name: a profile linked with the home's carries the same, any other has to hold at least as much.
 * → { why: null (it holds) | 'off' | 'paused' | 'rules', home: the profile at home that does not hold, null: a pause of the internet, profile: what holds in the VPN | null, foreign: may another DNS be used? }
 * live: false leaves out whether the filter answers this very moment (a short outage is no change of a rule)
 */
function protection(userId, { live = true } = {}) {
  const vpn = require('../../../vpnDns');
  const cfg = require('../../../../../config/default');
  const s = vpn.get();
  const dns = cfg.wireguard.dns || [];
  // the filter runs, and the phone asks this server and nobody else
  const on = vpn.available() && s.enabled && cfg.dns.enabled && dns.length > 0 && dns.every((x) => x === cfg.wireguard.gatewayIp) && (!live || vpn.status().state === 'filtering');
  const paused = vpn.pauses().some((x) => x.scope === 'all' || (x.scope === 'user' && x.id === userId));
  const mine = s.profiles.find((p) => p.id === vpn.profileOfUser(userId, s).profileId) || s.profiles[0];
  let rules = false;
  let holds = true;
  let home = null; // the first that does not hold, else the first one
  for (const g of getDb().prepare("SELECT id FROM peers WHERE peer_type = 'gateway' AND enabled = 1 ORDER BY id").all()) {
    const h = require('../../../homeDns').get(g.id);
    if (!h.enabled) continue;
    for (const p of profilesAt(g.id, h, userId).filter(restricts)) {
      const held = holdsAll(p, h, mine, s);
      if (!rules || (holds && !held)) home = p.name;
      rules = true;
      if (!held) holds = false;
    }
  }
  if (require('../../../homeInternet').current(userId).pause) { rules = true; if (!s.homeInternet) holds = false; }
  const why = !rules ? null : (!on ? 'off' : (paused ? 'paused' : (holds ? null : 'rules')));
  return { why, home, profile: on && !paused && restricts(mine) ? mine.name : null, foreign: !s.blockForeignDns };
}

/** May a device be for this person now? → { person, guard }; throws. */
function allowed(p, live = true) {
  const person = personOf(p.user);
  if (!person) throw new PlanError('phone_person');
  const guard = person.child ? protection(person.id, { live }) : null;
  // going around what holds at home is nothing the assistant prepares
  if (guard && guard.why) throw new PlanError(`phone_child_${guard.why}`, { person: person.name, what: { t: `assistant.plan.phone.${guard.home ? 'home_profile' : 'home_pause'}` }, from: guard.home || '' });
  return { person, guard };
}
/** Everything that needs no waiting, before something is made → { person, guard }; throws. */
function check(p) {
  const known = allowed(p);
  if (!Object.hasOwn(KINDS, p.kind) || !Object.hasOwn(RIGHTS, p.rights) || !p.name || p.name.length > NAME_MAX) throw new PlanError('bad_input');
  if (!require('../../../license').isWithinLimit('vpn_peers', getDb().prepare('SELECT COUNT(*) AS n FROM peers').get().n)) throw new PlanError('phone_limit');
  if (KINDS[p.kind].way === 'code' && !agent().origin()) throw new PlanError('phone_https');
  return known;
}

// ─── The two ways ───────────────────────────────

const deviceRow = (id) => (id ? getDb().prepare('SELECT id, name, user_id, enabled, public_key, latest_handshake FROM peers WHERE id = ?').get(id) : null) || null;
const keyOf = (row) => crypto.createHash('sha256').update(String(row.public_key)).digest('hex').slice(0, 32);
const quiet = (promise) => Promise.resolve(promise).catch((e) => { logger.error({ err: e && e.message }, 'assistant plan: a device not taken out of the VPN interface'); throw e; });

/** The app: a setup code like „Gerät hinzufügen“ makes one. */
const byCode = {
  async begin(p, { person }) {
    const made = enrollment().issue(ISSUER, { userId: p.user, name: p.name, scopes: RIGHTS[p.rights] || undefined, machineBinding: true, actorId: person.id });
    try {
      const link = `gatecontrol://enroll?url=${encodeURIComponent(agent().origin())}&code=${made.code}`;
      return { applied: { ticket: made.ticket, expiresAt: made.expiresAt, at: Date.now() }, command: { kind: 'app', code: made.code, link, qr: await qrcode.toDataUrl(link), expiresAt: made.expiresAt } };
    } catch (e) { enrollment().close(ISSUER, { ticket: made.ticket }); throw e; }
  },
  status(a) { try { return enrollment().look(ISSUER, a); } catch { return null; } },
  used(a) { const st = this.status(a); return !!st && (st.state === 'redeemed' || enrollment().busy(ISSUER, a.ticket)); },
  look(a) {
    const st = this.status(a);
    if (!st || st.state === 'expired' || st.state === 'revoked') return { over: true };
    return { over: false, used: st.state === 'redeemed', token: st.tokenDeviceId, peer: st.peerId, platform: st.platform, handshake: !!st.handshakeAt };
  },
  access(a) { const st = this.status(a); return st && st.state === 'redeemed' && st.tokenDeviceId ? { token: st.tokenDeviceId, peer: deviceRow(st.peerId) } : null; },
  shut: (a) => enrollment().close(ISSUER, a),
};

/** A name the VPN takes: letters and digits, free. */
function vpnName(name) {
  const base = name.replace(/ß/g, 'ss').replace(/[äöüÄÖÜ]/g, (c) => ({ ä: 'ae', ö: 'oe', ü: 'ue', Ä: 'Ae', Ö: 'Oe', Ü: 'Ue' })[c]).normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^A-Za-z0-9 ._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 55).trim() || 'iPhone';
  let n = base;
  for (let i = 2; getDb().prepare('SELECT 1 FROM peers WHERE name = ?').get(n); i++) n = `${base}-${i}`;
  return n;
}

/**
 * The app WireGuard: the QR code is the configuration with its key. It cannot expire by itself, so the device behind it goes
 * when it was not used in time, and with every new code. Until the first handshake it has an end of its own (peers.expires_at):
 * that holds without this plan as well, for a device out of a backup or one the server made right before it crashed.
 */
const byConfig = {
  async begin(p, { person }) {
    const at = Date.now();
    const expiresAt = new Date(at + CODE_MS).toISOString();
    const made = await peers().create({ name: vpnName(p.name), description: 'iPhone (WireGuard)', tags: 'mobile-client', userId: p.user, expiresAt, actorId: person.id });
    const row = deviceRow(made.id);
    const applied = { ticket: `wg_${crypto.randomBytes(8).toString('hex')}`, expiresAt, at, peer: row.id, key: keyOf(row) };
    try {
      const conf = await peers().getClientConfig(row.id);
      if (/<[A-Z_]+>/.test(conf)) throw new Error('the configuration has a gap');
      return { applied, command: { kind: 'wireguard', qr: await qrcode.toDataUrl(conf), file: { name: `${row.name.replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 15)}.conf`, text: conf }, expiresAt } };
    } catch (e) { this.shut(applied).closed.catch(() => {}); throw e; }
  },
  /** Only the very device of this step: after a restored backup its number may be another one's. */
  row(a) { const r = deviceRow(a.peer); return r && keyOf(r) === a.key ? r : null; },
  seen: (r, a) => !!r && Number(r.latest_handshake) * 1000 >= a.at - 5000,
  /** Switched off it lets nobody in, whatever it did before: a new code is possible then. */
  used(a) { const r = this.row(a); return this.seen(r, a) && r.enabled === 1; },
  look(a) {
    const r = this.row(a);
    if (!r || r.enabled !== 1) return { over: true };
    const up = this.seen(r, a);
    if (!up && Date.now() >= Date.parse(a.expiresAt)) { this.shut(a).closed.catch(() => {}); return { over: true }; }
    if (up) getDb().prepare('UPDATE peers SET expires_at = NULL WHERE id = ? AND expires_at = ?').run(r.id, a.expiresAt); // in use: it stays
    return { over: false, used: up, token: null, peer: r.id, platform: null, handshake: up };
  },
  access(a) { const r = this.row(a); return this.seen(r, a) || (r && a.vpnAt) ? { token: null, peer: r } : null; },
  shut(a) {
    const r = this.row(a);
    if (!r) return { made: false, closed: Promise.resolve() };
    // never used, or ran out before the plan had seen it: nobody misses it. Used: locked, not deleted
    if (!a.vpnAt && (r.enabled !== 1 || !this.seen(r, a))) {
      // off first: should removing it fail, the old code does not come back to life
      getDb().prepare('UPDATE peers SET enabled = 0 WHERE id = ?').run(r.id);
      return { made: false, closed: quiet(peers().remove(r.id)) };
    }
    return { made: true, closed: r.enabled === 1 ? quiet(peers().toggle(r.id)) : Promise.resolve() };
  },
};
const WAYS = Object.freeze({ code: byCode, wireguard: byConfig });
const wayOf = (p) => WAYS[KINDS[p.kind].way];

// ─── The action ─────────────────────────────────

const LIVE = Object.freeze({ code: Object.freeze(['code', 'redeemed', 'vpn']), wireguard: Object.freeze(['code', 'vpn']) });

const action = {
  id: 'phone_add', area: 'phones', risk: 'medium', reversible: 'yes', readArea: 'people', hint: '', input: {},
  card: true, confirm: 'always', notes: true, waits: true,
  resolve() { throw new PlanError('bad_input'); },
  async prepare(p) {
    const { person, guard } = check(p);
    const n = getDb().prepare("SELECT COUNT(*) AS n FROM peers WHERE user_id = ? AND peer_type = 'regular'").get(p.user).n;
    const v = { person: person.name, name: p.name, n, kind: { t: `assistant.plan.phone.kind_${p.kind}` }, may: { t: `assistant.plan.phone.may_${p.kind === 'iphone' ? 'wireguard' : p.rights}` } };
    return { key: `phone:${p.user}:${p.name.toLowerCase()}`, texts: texts('phone_add', v, { warnings: [
      person.child && ['phone_child', v], person.child && (guard.profile ? ['phone_child_dns', { profile: guard.profile }] : ['phone_child_free', v]), person.child && guard.profile && guard.foreign && 'phone_child_foreign',
      ['phone_hand', v], p.kind === 'iphone' && 'phone_key'] }) };
  },
  read(p) { const person = personOf(p.user); return { person, guard: person && person.child ? { ...protection(person.id, { live: false }), home: undefined } : null, ready: KINDS[p.kind].way !== 'code' || !!agent().origin() }; },
  /** The access the step made: the token of the app (it counts although the VPN device is off already), else the VPN device that is on. */
  mark(p, applied) {
    const a = applied && applied.ticket ? wayOf(p).access(applied) : null;
    if (!a || !a.peer || (a.peer.enabled !== 1 && !a.token)) return { access: null };
    // numbers, key and owner: a new name or address does not make it another phone
    return { access: { token: a.token, peer: { id: a.peer.id, owner: a.peer.user_id, key: keyOf(a.peer) } } };
  },
  reached: () => false,
  async apply() { return {}; },

  /** „Code anzeigen“ → { applied, command }: only for this one answer. */
  async human(p, { person, still }) {
    check(p);
    let made;
    try { made = await wayOf(p).begin(p, { person }); } catch (e) { logger.warn({ err: e && e.message }, 'assistant plan: no code for a phone'); throw e instanceof PlanError ? e : planError(e); }
    // that took a moment. Nobody has seen it, and nobody will
    let owner;
    try { still(); owner = allowed(p).person; } catch (e) { this.shut(p, made.applied).closed.catch(() => {}); throw e; }
    // whose phone it is: opened on the own one, the code of somebody else would replace what is set up there
    return { ...made, command: { ...made.command, owner: { self: owner.id === person.id, name: text.clean(owner.name) } } };
  },
  async look(p, applied) {
    const a = { ...applied };
    const r = wayOf(p).look(a);
    const t = Date.now();
    if (r.over) return { applied: { ...a, over: true }, registered: false };
    delete a.over;
    if (!r.used) return { applied: a, registered: false };
    Object.assign(a, { redeemedAt: a.redeemedAt || t, token: a.token || r.token, peer: a.peer || r.peer, platform: a.platform || r.platform });
    // the wrong kind of device is not waited for: verify() says no and it closes
    const { platforms } = KINDS[p.kind];
    if (platforms && !platforms.includes(a.platform)) return { applied: { ...a, hint: null }, registered: true };
    if (!r.handshake) return { applied: { ...a, hint: t - a.redeemedAt > NO_HANDSHAKE_MS ? 'phone_quiet' : null }, registered: false };
    return { applied: { ...a, vpnAt: a.vpnAt || t, hint: null }, registered: true };
  },
  live(p, applied) {
    const a = applied || {};
    const list = LIVE[KINDS[p.kind].way];
    const at = a.vpnAt ? list.length : (a.redeemedAt ? list.indexOf('vpn') : (a.ticket && !a.over ? 1 : 0));
    const phase = a.vpnAt ? 'vpn' : (a.redeemedAt ? 'redeemed' : (a.ticket ? (a.over ? 'expired' : 'code') : 'idle'));
    return { ask: p.kind, phase, expiresAt: phase === 'code' ? a.expiresAt : null, hint: a.hint || null,
      steps: list.map((key, i) => ({ key, state: i < at ? 'done' : (i === at && at > 0 ? 'run' : 'open'), text: make(`assistant.plan.live.phone_${key}${i === at && at > 0 ? '_run' : ''}`) })) };
  },
  used: (applied) => !!applied && !!applied.ticket && (applied.key ? byConfig : byCode).used(applied),
  /** Whatever it is by now, it closes: this device alone. → { made, closed } */
  shut(_p, applied) {
    if (!applied || !applied.ticket) return { made: false, closed: Promise.resolve() };
    return (applied.key ? byConfig : byCode).shut(applied);
  },

  /** It is the device of this person, of the kind in the plan, and it is in the VPN. */
  async verify(p, applied) {
    const a = wayOf(p).access(applied);
    if (!a || !a.peer || a.peer.enabled !== 1) throw new PlanError('phone_gone');
    const { person } = allowed(p, false);
    const token = a.token ? getDb().prepare('SELECT user_id, peer_id FROM api_tokens WHERE id = ?').get(a.token) : null;
    const { platforms, way } = KINDS[p.kind];
    if (platforms && !platforms.includes(applied.platform)) throw new PlanError('phone_kind');
    if (a.peer.user_id !== p.user || (way === 'code' && (!token || token.user_id !== p.user || token.peer_id !== a.peer.id))) throw new PlanError('phone_owner', { person: person.name });
    return ok('phone', { name: p.name, person: person.name, device: a.peer.name });
  },
  async recheck(p, applied) { return this.verify(p, applied); },
  async undo(p, _before, applied) { await this.shut(p, applied).closed; },
  undone: () => make('assistant.plan.ok.phone_undone'),
  /** It cannot be taken back any more: how to lock it by hand. */
  byHand(p, applied) {
    const a = applied && applied.ticket ? wayOf(p).access(applied) : null;
    const v = { name: p.name, device: a && a.peer ? a.peer.name : p.name };
    if (a && a.token) return make('assistant.plan.api.undo_phone_app', v);
    return make(a && a.peer && a.peer.enabled !== 1 ? 'assistant.plan.api.undo_phone_off' : 'assistant.plan.api.undo_phone', v);
  },
};

module.exports = [action];
Object.assign(module.exports, { KINDS, RIGHTS, NAME_MAX, people, personOf, protection });
