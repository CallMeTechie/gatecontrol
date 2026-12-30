'use strict';

// The card „Neuen Server einrichten“ (docs/feature-ki-assistent-einrichten.md).
//
//   ask_setup   the model opens it: a template and which placeholder belongs into which field, nothing else. A value
//               counts only when the person typed it in this conversation (Redactor.written()).
//   the person  fills it in, may have a look at the common ports, and gets a plan the server makes without the model.
//
// It lives in the encrypted data of its run: only the owner of the conversation reads it, and it goes with the
// conversation. What is in it never reaches the model, forHistory() knows the state alone.

const net = require('node:net');
const { domainToASCII } = require('node:url');
const { getDb } = require('../../../db/connection');
const { validateDomain } = require('../../../utils/validate');
const schemaLib = require('../../ai/schema');
const { PlanError } = require('../plans/errors');
const { ACTIONS } = require('../plans/actions');
const pluginActions = require('../plans/actions/plugin');
const { planError } = require('../plans/actions/common');
const place = require('../plans/actions/place');
const publish = require('../plans/actions/publish');
const phones = require('../plans/actions/phones');
const policy = require('../plans/policy');
const planSettings = require('../plans/settings');
const planStore = require('../plans/store');
const propose = require('../plans/propose');
const text = require('../plans/text');
const i18n = require('../../notify/text');
const store = require('../store');
const remote = require('./remote');

const NAME = 'ask_setup';
const TEMPLATES = Object.freeze({ server_web: { remote: false }, server_web_remote: { remote: true }, web_publish: { remote: false, publish: true }, phone: { remote: false, phone: true } });
const ACTION = ACTIONS.get('host_create');
const WITH_LOGIN = ACTIONS.get('host_create_login');
const PUBLISH = ACTIONS.get('host_publish');
const PHONE = ACTIONS.get('phone_add');
// what programs on a server listen on most; asked for only when a person presses the button
const PORTS = Object.freeze([80, 443, 3000, 5000, 8000, 8080, 8443, 9000]);
const FIELDS = Object.freeze(['domain', 'address', 'port', 'access', 'name', 'account', 'user', 'open', 'email', 'person', 'kind', 'rights']);
const ACCOUNT_RE = /^[a-z_][a-z0-9_-]{0,31}$/; // the rule of the agent
const DEFAULT_ACCOUNT = 'gcwartung';
const NAME_MAX = 60;

class SetupError extends Error {
  constructor(code, extra) { super(code); this.code = code; this.extra = extra || {}; }
}

// ─── The tool of the model ──────────────────────

const SAID = Object.freeze({ server_web: 'neue Webadresse', server_web_remote: 'neue Webadresse und Fernzugriff', web_publish: 'eine vorhandene Webadresse aus dem Internet erreichbar machen, mit Anmeldung (nur domain)', phone: 'das Handy einer Person ins VPN bringen (nur person)' });
const inputOf = (templates) => ({
  type: 'object', required: ['template'],
  properties: {
    ...(templates.includes('phone') ? { person: { type: 'string', maxLength: 100, description: 'Wem das Handy gehört, der Platzhalter genau wie erhalten, z. B. [Person-n]' } } : {}),
    template: { type: 'string', enum: templates, description: templates.map((t) => `${t}: ${SAID[t]}`).join('; ') },
    domain: { type: 'string', maxLength: 260, description: 'Webadresse aus der Frage, der Platzhalter genau wie erhalten, z. B. [Domain-n]' },
    address: { type: 'string', maxLength: 100, description: 'Adresse des Servers im Heimnetz aus der Frage, der Platzhalter genau wie erhalten, z. B. [Adresse-intern-n]' },
  },
});

const mayDo = (action, actor) => policy.decide({ action, trigger: 'chat', tainted: false, actor }) === 'ask';
/** Why this card can lead to no plan right now, null when it can. */
function barrier(actor, template) {
  if (planSettings.stopped()) return 'stopped';
  return mayDo(TEMPLATES[template].phone ? PHONE : (TEMPLATES[template].publish ? PUBLISH : ACTION), actor) ? null : 'area_off';
}
/** Why „Aus dem Internet, mit Anmeldung“ is no choice for a new address, null when it is. */
const loginOff = (actor) => (mayDo(WITH_LOGIN, actor) ? publish.missing() : 'area_off');

/** What the model is offered, null when nothing may be set up. */
function tool(actor) {
  const templates = Object.keys(TEMPLATES).filter((t) => !barrier(actor, t));
  if (!templates.length) return null;
  return { name: NAME, input: inputOf(templates),
    description: 'Eine Karte öffnen, wenn der Administrator einen neuen Server oder Dienst in seinem Heimnetz unter einer Webadresse erreichbar machen möchte oder eine vorhandene Webadresse aus dem Internet, oder wenn das Handy einer Person ins VPN soll. Ändert nichts. Der Administrator trägt dort ein, was fehlt (zum Beispiel Port, Zugriff, Name), und bekommt vom Server einen Plan. Frage diese Angaben nicht selbst ab.' };
}

const asDomain = (v) => { const d = domainToASCII(String(v || '').trim().toLowerCase().replace(/\.$/, '')); return d && !validateDomain(d) && d.includes('.') && !net.isIP(d) ? d : ''; };
const asAddress = (v) => (net.isIPv4(String(v || '').trim()) ? String(v).trim() : '');

const EMPTY = Object.freeze({ domain: '', address: '', port: '', access: 'vpn', name: '', account: 'new', user: '', open: '', email: '' });
const EMPTY_PHONE = Object.freeze({ person: '', name: '', kind: 'android', rights: '' });
const emptyOf = (s) => (TEMPLATES[s.template].phone ? EMPTY_PHONE : EMPTY);

/** The account behind the placeholder of a person, as text; '' when it is not exactly one a device can be for. */
function personIn(redactor, word) {
  const e = redactor.byToken.get(String(word).trim());
  const m = e && /^u(\d+)$/.exec(String(e.key));
  return m && phones.personOf(Number(m[1])) ? m[1] : '';
}

/** One call of the model. originals: what the person wrote in this conversation. → what is kept with the run */
function open({ args, redactor, originals, actor }) {
  const offer = tool(actor);
  if (!offer) throw new PlanError('off');
  const v = schemaLib.validate(offer.input, args && typeof args === 'object' && !Array.isArray(args) ? args : {});
  if (!v.ok) throw new PlanError('bad_input');
  const typed = (word) => { const w = word ? redactor.written(word, originals) : null; return w && w.typed ? w.value : ''; };
  if (TEMPLATES[v.value.template].phone) return { v: 1, template: 'phone', state: 'open', planId: null, values: { ...EMPTY_PHONE, person: typed(v.value.person) ? personIn(redactor, v.value.person) : '' } };
  return { v: 1, template: v.value.template, state: 'open', planId: null, values: { ...EMPTY, domain: asDomain(typed(v.value.domain)), address: TEMPLATES[v.value.template].publish ? '' : asAddress(typed(v.value.address)) } };
}

/** The action that takes a Linux computer into the remote access, as a plugin offers it now; null: by hand on its page. */
const linuxAction = () => pluginActions.offered().find((a) => a.id === `${remote.PLUGIN}.linux_device`) || null;
/** What the card says about the remote access, and whether it is a step of the plan. */
function remoteOf(s, actor, lang) {
  if (!TEMPLATES[s.template].remote) return null;
  const action = linuxAction();
  const on = action && policy.decide({ action, trigger: 'chat', tainted: false, actor }) === 'ask';
  return remote.view(lang, action ? (on ? (require('../../remote/agentScript').origin() ? 'step' : 'https') : 'area_off') : null);
}

const ACCEPTED_PUBLISH = 'Geöffnet: Der Administrator sieht jetzt eine Karte und trägt dort selbst ein, was fehlt. Noch ist nichts geändert. Was er einträgt, erfährst du nicht. Danach zeigt ihm der Server einen Plan, den er freigibt: Zuerst kommt eine Anmeldung davor, erst dann wird geöffnet. Schreibe nur ein oder zwei Sätze dazu.';
const ACCEPTED_PHONE = 'Geöffnet: Der Administrator sieht jetzt eine Karte und wählt dort selbst Person, Namen und Art des Handys. Noch ist nichts geändert. Was er einträgt, erfährst du nicht. Danach zeigt ihm der Server einen Plan, den er freigibt. Den Code zum Einrichten zeigt erst der Plan, nur ihm; du bekommst ihn nie. Schreibe nur ein oder zwei Sätze dazu.';
const ACCEPTED = 'Geöffnet: Der Administrator sieht jetzt eine Karte mit Feldern und trägt dort selbst ein, was fehlt. Noch ist nichts geändert. Was er einträgt, erfährst du nicht. Danach zeigt ihm der Server einen Plan, den er freigibt. Schreibe nur ein oder zwei Sätze dazu, ohne Port, Zugriff oder Namen zu erfragen. Einen Zugang zum neuen Server hat GateControl nicht: Was dort zu tun ist, macht der Administrator selbst.';

/** What the model reads about it in later questions: the state, never what was filled in. */
function forHistory(s) {
  if (!s) return '';
  const p = s.planId ? latest(s.planId) : null;
  const said = s.state === 'canceled' ? 'abgebrochen' : (s.state === 'open' ? 'wartet auf Angaben' : `Angaben vollständig, Plan mit ${p ? planStore.steps(p.id).length : 1} Schritt(en) vorgelegt – ${p ? propose.stateWord(p.state) : 'nicht mehr da'}`);
  return `\n[${TEMPLATES[s.template].phone ? 'Karte zum Einrichten eines Handys' : (TEMPLATES[s.template].publish ? 'Karte zum Öffnen einer Webadresse' : 'Karte zum Einrichten eines Servers')} gezeigt: ${said}]`;
}

// ─── The card of a person ───────────────────────

/** The plan as it goes on: the one laid out again from it, and again. */
function latest(id) {
  let p = planStore.plan(id);
  for (let i = 0; p && p.renewed_as && i < 50; i++) { const next = planStore.plan(p.renewed_as); if (!next) break; p = next; }
  return p;
}
/** Something of its plan runs, holds, or nobody knows: then the card stays as it is. */
function bound(s) {
  const p = s.planId ? latest(s.planId) : null;
  return !!p && (p.state === 'running' || p.state === 'waiting_human' || planStore.steps(p.id).some((x) => ['ok', 'running', 'attention'].includes(x.state)));
}

/** The run with its card, only for its owner. */
function load(userId, runId) {
  const row = store.run(userId, runId);
  const data = row && store.open(row.data_encrypted);
  if (!data || !data.setup) throw new SetupError('not_found');
  return { row, data, setup: data.setup };
}
function save(row, data) {
  store.saveRun(row.id, { state: row.state, errorCode: row.error_code, lookups: row.lookups, tainted: !!row.tainted, micro: row.cost_microcents, estimated: !!row.estimated, endedAt: row.ended_at }, data);
}

/** Domain and gateway a web address belongs to, null while that is not clear. */
function placeOf(domain) {
  const zones = require('../../domainZones');
  const z = domain ? zones.resolveZone(domain) : null;
  const row = z && getDb().prepare('SELECT * FROM domains WHERE id = ?').get(z.domain_id);
  const target = row && zones.zoneTarget(row);
  return target && target.kind !== 'peer' ? { zone: z.domain, gateway: text.clean(place.nameOf(target)) } : null;
}

function view(userId, runId, lang) {
  const { row, setup: s } = load(userId, runId);
  const actor = policy.admin(userId);
  const why = barrier(actor, s.template);
  const phone = !!TEMPLATES[s.template].phone;
  const off = phone ? null : (TEMPLATES[s.template].publish ? publish.missing() : loginOff(actor));
  const free = s.state !== 'canceled' && row.state !== 'running' && !bound(s);
  const last = s.planId ? latest(s.planId) : null;
  return {
    runId, template: s.template, state: s.state, planId: last ? last.id : s.planId, values: { ...s.values }, place: placeOf(s.values.domain), access: phone || TEMPLATES[s.template].publish ? [] : [{ id: 'vpn' }, ...(off ? [] : [{ id: 'login' }])], later: [],
    loginOff: off ? { code: off, text: text.render(text.make(`assistant.setup.login_off.${off}`), lang).text } : null, existing: existingOf(s),
    people: phone ? phones.people().map((u) => ({ id: String(u.id), name: text.clean(u.name), child: u.child })) : null,
    remote: remoteOf(s, actor, lang), blocked: why ? { code: why, text: text.render(text.make(`assistant.setup.api.${why}`), lang).text } : null,
    can: { submit: free && !why, cancel: s.state === 'open' && row.state !== 'running' },
  };
}

/** What the card of a web address that is there already can say about it: does the login it has stay? */
function existingOf(s) {
  if (!TEMPLATES[s.template].publish || !s.values.domain) return null;
  try { return { keeps: publish.keeps(publish.find(s.values.domain)) }; } catch { return null; }
}

const field = (name, reason) => new SetupError('field', { field: name, reason });

/** Domain and address as typed → { zone (row id), sub, target, lan }; throws. */
function whereOf(values, env) {
  const domain = asDomain(values.domain);
  if (!domain) throw field('domain', String(values.domain || '').trim() ? 'domain' : 'domain_empty');
  const lan = asAddress(values.address);
  if (!lan) throw field('address', String(values.address || '').trim() ? 'address' : 'address_empty');
  const zones = require('../../domainZones');
  const z = zones.resolveZone(domain);
  if (!z) throw new PlanError('host_domain_missing', { domain });
  const target = zones.zoneTarget(getDb().prepare('SELECT * FROM domains WHERE id = ?').get(z.domain_id));
  if (!target) throw new PlanError('host_zone_no_gateway', { zone: z.domain });
  if (target.kind === 'peer') throw new PlanError('host_zone_peer', { zone: z.domain });
  place.check(target, lan, env);
  return { zone: z.domain_id, sub: z.subdomain, target, lan, domain };
}

const ROOM = ['too_many', 'too_many_all'];
const AT = { ...Object.fromEntries(['phone_person', 'phone_limit', 'phone_https', 'phone_child_rules', 'phone_child_off', 'phone_child_paused'].map((k) => [k, 'person'])), host_net: 'address', host_net_missing: 'address', host_own: 'address' };
/** An error of the plan as the card says it: what is wrong, what holds, what helps. */
function told(e) {
  if (e instanceof SetupError) return e;
  const p = planError(e);
  if (p.code === 'off') return new SetupError(planSettings.stopped() ? 'stopped' : 'area_off');
  if (ROOM.includes(p.code)) return new SetupError('room');
  return new SetupError('not_ready', { field: AT[p.code] || (e.remote ? 'name' : 'domain'), reason: p.code, params: p.params, text: p.text });
}

function values(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).some((k) => !FIELDS.includes(k))) throw new SetupError('invalid', { field: 'values' });
  const out = {};
  for (const k of FIELDS) {
    const v = b[k] === undefined ? '' : b[k];
    if (typeof v !== 'string' && !(k === 'port' && Number.isSafeInteger(v))) throw new SetupError('invalid', { field: k });
    out[k] = String(v).trim().slice(0, 300);
  }
  return out;
}

const working = new Set(); // runs whose card is being worked on
async function alone(key, fn) {
  if (working.has(key)) throw new SetupError('busy');
  working.add(key);
  try { return await fn(); } finally { working.delete(key); }
}
const envOf = (who) => ({ hosts: [who.host].filter(Boolean), now: Date.now(), planId: null, n: 0, label: '' });

/** The card may be worked on now → { row, data, setup }; throws. */
function workable(who, runId, actor) {
  const x = load(who.userId, runId);
  if (x.row.state === 'running') throw new SetupError('busy');
  if (x.setup.state === 'canceled' || bound(x.setup)) throw new SetupError('closed');
  const why = barrier(actor, x.setup.template);
  if (why) throw new SetupError(why);
  return x;
}

/** The plan of a card, stored in one go with the card. → its id */
function lay({ row, data, setup }, who, actor, runId, steps, kept) {
  propose.checkRoom(actor.id, (p) => p.conversation_id !== row.conversation_id);
  return getDb().transaction(() => {
    const made = propose.save({ actor, trigger: 'chat', tainted: store.runsOf(row.conversation_id).some((r) => r.tainted === 1), host: who.host || null, conversationId: row.conversation_id, runId, session: planStore.sessionHash(who.sid) }, steps);
    Object.assign(setup, { state: 'planned', planId: made.id, values: { ...emptyOf(setup), ...kept } });
    save(row, data);
    return made.id;
  })();
}

/** A web address that is there already: only its name and, without a login of its own, where the code goes. */
async function planPublish(runId, v, who, actor, env) {
  const domain = asDomain(v.domain);
  if (!domain) throw field('domain', v.domain ? 'domain' : 'domain_empty');
  const route = publish.find(domain);
  const keeps = publish.keeps(route);
  const email = keeps ? null : publish.address(v.email);
  if (!keeps && !email) throw field('email', 'email');
  if (!place.mayLook(who.userId)) throw new SetupError('rate_limit');
  const step = await propose.build(PUBLISH, { route, email }, env);
  const x = workable(who, runId, policy.admin(who.userId));
  return { planId: lay(x, who, actor, runId, [step], { domain, email: email || '' }) };
}

/** The phone of a person: who, its name, which kind, what it may. */
async function planPhone(runId, v, who, actor, env) {
  const person = /^\d{1,9}$/.test(v.person) ? phones.personOf(Number(v.person)) : null;
  if (!person) throw field('person', v.person ? 'person' : 'person_empty');
  if (!Object.hasOwn(phones.KINDS, v.kind)) throw new SetupError('invalid', { field: 'kind' });
  if (v.rights && !Object.hasOwn(phones.RIGHTS, v.rights)) throw new SetupError('invalid', { field: 'rights' });
  // the app WireGuard knows nothing but the VPN
  const rights = v.kind === 'iphone' ? 'vpn' : v.rights || (person.child ? 'vpn' : 'app');
  const name = text.clean(v.name, NAME_MAX) || text.clean(i18n.t(who.lang || 'de', 'assistant.plan.phone.name', { person: person.name }), NAME_MAX);
  if (!place.mayLook(who.userId)) throw new SetupError('rate_limit');
  const step = await propose.build(PHONE, { user: person.id, name, kind: v.kind, rights }, env);
  const x = workable(who, runId, policy.admin(who.userId));
  return { planId: lay(x, who, actor, runId, [step], { person: v.person, name, kind: v.kind, rights: v.kind === 'iphone' ? v.rights : rights }) };
}

/** „Plan erstellen“. who: { userId, sid, host } → { planId } */
function plan(runId, body, who) {
  return alone(`plan:${runId}`, async () => {
    const actor = policy.admin(who.userId);
    workable(who, runId, actor);
    const v = values(body);
    const env = envOf(who);
    try {
      const before = load(who.userId, runId).setup;
      if (TEMPLATES[before.template].phone) return await planPhone(runId, v, who, actor, env);
      if (TEMPLATES[before.template].publish) return await planPublish(runId, v, who, actor, env);
      const login = v.access === 'login';
      if (!['vpn', 'login'].includes(v.access) || (login && loginOff(actor))) throw field('access', 'access');
      const email = login ? publish.address(v.email) : '';
      if (email === null) throw field('email', 'email');
      const port = /^\d{1,5}$/.test(v.port) ? Number(v.port) : 0;
      const name = text.clean(v.name, NAME_MAX);
      const second = (remoteOf(before, actor, 'de') || {}).state === 'step' ? linuxAction() : null;
      const own = v.account !== 'existing';
      if (v.account && !['new', 'existing'].includes(v.account)) throw new SetupError('invalid', { field: 'account' });
      if (!['', 'yes'].includes(v.open)) throw new SetupError('invalid', { field: 'open' });
      if (port < 1 || port > 65535) throw field('port', 'port');
      if (second && !name) throw field('name', 'name');
      if (second && !own && !v.user) throw field('user', 'user_empty');
      if (second && !own && v.user === 'root') throw field('user', 'user_root');
      if (second && !own && !ACCOUNT_RE.test(v.user)) throw field('user', 'user');
      const at = whereOf(v, env);
      // making a plan looks at one port as well
      if (!place.mayLook(who.userId)) throw new SetupError('rate_limit');
      const step = await propose.build(login ? WITH_LOGIN : ACTION, { zone: at.zone, sub: at.sub, lan: at.lan, port, ...(login ? { email } : {}) }, env);
      const steps = [step];
      if (second) { try { steps.push(await propose.build(second, { name, account: own ? DEFAULT_ACCOUNT : v.user, open: v.open === 'yes' }, env)); } catch (e) { throw Object.assign(e, { remote: true }); } }
      // that took a while: still wanted, still the same card?
      const { row, data, setup } = workable(who, runId, policy.admin(who.userId));
      if (second && (remoteOf(setup, policy.admin(who.userId), 'de') || {}).state !== 'step') throw new SetupError('area_off');
      if (login && loginOff(policy.admin(who.userId))) throw new SetupError('area_off');
      return { planId: lay({ row, data, setup }, who, actor, runId, steps, { domain: at.domain, address: at.lan, port: String(port), access: login ? 'login' : 'vpn', name, account: own ? 'new' : 'existing', user: own ? '' : v.user, open: v.open, email }) };
    } catch (e) { throw told(e); }
  });
}

/** „Nachsehen, was antwortet“: the common ports of one address, through the gateway of its domain. */
function ports(runId, body, who) {
  return alone(`ports:${who.userId}`, async () => {
    workable(who, runId, policy.admin(who.userId));
    if (!body || typeof body !== 'object' || ['publish', 'phone'].some((k) => TEMPLATES[load(who.userId, runId).setup.template][k])) throw new SetupError('invalid');
    const v = values({ domain: body.domain, address: body.address });
    try {
      const env = envOf(who);
      const at = whereOf(v, env);
      if (!place.mayLook(who.userId)) throw new SetupError('rate_limit');
      await place.checkNames(at.lan, env);
      const list = [...PORTS];
      const open = [];
      let asked = false;
      const one = async () => { for (let p = list.shift(); p; p = list.shift()) { const r = await place.probe(at.target, at.lan, p); if (r !== null) asked = true; if (r) open.push(p); } };
      await Promise.all([one(), one(), one(), one()]);
      return { ports: open.sort((a, b) => a - b), asked };
    } catch (e) { throw told(e); }
  });
}

function cancel(runId, who) {
  const { row, data, setup } = load(who.userId, runId);
  if (row.state === 'running' || working.has(`plan:${runId}`)) throw new SetupError('busy');
  if (setup.state !== 'open') throw new SetupError('closed');
  Object.assign(setup, { state: 'canceled', values: { ...emptyOf(setup) } });
  save(row, data);
}

const accepted = (s) => (TEMPLATES[s.template].phone ? ACCEPTED_PHONE : TEMPLATES[s.template].publish ? ACCEPTED_PUBLISH : ACCEPTED);

module.exports = { NAME, ACCEPTED, ACCEPTED_PUBLISH, accepted, PORTS, SetupError, tool, open, forHistory, latest, view, plan, ports, cancel, _resetForTest: () => { place._resetForTest(); working.clear(); } };
