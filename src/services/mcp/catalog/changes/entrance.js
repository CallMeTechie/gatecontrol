'use strict';

// Who gets in at a web address of the person: the sign-in in front of it, the devices it is for, the times it is there, guest
// links, and what everybody else gets to see (docs/feature-mcp.md „Wer hineinkommt (F3)“). Everything asks. What lets more
// people in than before at an address on the internet stands alone in its request and says who comes in afterwards.
// A secret never goes through here: a password, or the key of an app for codes, can stay as it is, but not be made or seen.

const { getDb } = require('../../../../db/connection');
const { McpError } = require('../../errors');
const names = require('../../names');
const place = require('./place');
const served = require('./served');
const leads = require('./leads');
const { same } = require('../../store');
const { routeState, isPublic, linesOf, nameOf, titleOf } = require('./webstate');
const { mayTouch, inside, openWarnings, placeName } = require('./addresses')._parts;

const { no } = leads;
const ID = { type: 'id', say: 'Number of the web address from routes.list' };
const row = (id) => getDb().prepare('SELECT * FROM routes WHERE id = ?').get(id);
const settings = () => require('../../../settings');
const licensed = (feature) => { if (!require('../../../license').hasFeature(feature)) throw new McpError('license_limit'); };
const portOf = (id) => { const x = leads.asParams(row(id)); return x && x.port; };
const web = (now) => { if (now.port !== null) throw no('id', 'only_web'); };
/** More people, or at more times than before: a request of its own, also where only the VPN gets there. */
const opening = (next, wider) => ({ effect: isPublic(next) && wider ? 'outward' : 'change', single: wider });
/** No sign-in any more: who comes in then, said as it is. A list of devices holds for everybody, so does the VPN. */
const noSignIn = (next) => (next.login ? [] : [isPublic(next) && next.access === 'internet' ? 'open_to_all_now' : 'no_sign_in_then']);
const list = (text) => String(text || '').split(/[,\s]+/).filter(Boolean);

// ─── Sign-in ───

const auth = (id) => getDb().prepare('SELECT * FROM route_auth WHERE route_id = ?').get(id) || null;
const SECOND = ['none', 'mail', 'app'];
const METHOD = { mail: 'email_code', app: 'totp' };
const TYPE = { mail: 'email_code', password: 'email_password', app: 'totp' };
const wordOf = (o, v) => Object.keys(o).find((k) => o[k] === v) || null;
/** The sign-in as the page shows it, without its secrets: only whether they are there. */
function signIn(id) {
  const a = auth(id);
  if (!a) return null;
  return { by: wordOf(TYPE, a.auth_type), kind: a.auth_type, email: a.email || '', second: a.two_factor_enabled ? wordOf(METHOD, a.two_factor_method) || 'none' : 'none', minutes: a.session_max_age / 60000, apps: a.app_login === 1, has: { password: !!a.password_hash, app: !!a.totp_secret_encrypted } };
}
const stayWord = (m) => (m % 1440 === 0 ? { word: m === 1440 ? 'days_1' : 'days_n', n: m / 1440 } : (m % 60 === 0 ? { word: m === 60 ? 'hours_1' : 'hours_n', n: m / 60 } : { word: 'minutes_n', n: Math.round(m) }));
// without `by`: guest links only, or one that a program asked for and nobody set up (dashboardProblems.js signInProblems)
const signLines = (s) => (!s.by ? [['sign_in', { word: s.kind === 'share' ? 'sign_share' : 'sign_not_set_up' }]] : [['sign_in', { word: `sign_${s.by}`, ...(s.by === 'app' ? {} : { to: s.email }) }], ['second', { word: `second_${s.second}` }], ['stays', stayWord(s.minutes)], ['apps_too', { word: s.apps ? 'yes' : 'no' }]]);
const before = (lines) => lines.map(([k, ...x]) => [`${k}_was`, ...x]);
/** The same as parameters, null when they cannot say it. */
const asParams = (id, s) => (s && s.by && (s.by === 'password' ? s.has.password : s.second === 'none') && (s.has.app || (s.by !== 'app' && s.second !== 'app')) && Number.isInteger(s.minutes) && s.minutes >= 5 && s.minutes <= 525600 ? { id, by: s.by, ...(s.by === 'app' ? {} : { email: s.email }), second: s.second, minutes: s.minutes, apps: s.apps } : null);
/** One call of its endpoint, and the web server has it. */
const through = (route, call, out) => async (p, now, ctx) => { const b = await ctx.call(route, call(p, now)); await served(); return out(b); };
/** Nobody gets in without one of these once the sign-in is gone. */
const without = (id, now) => { const r = row(id); return { ...now, login: r.basic_auth_enabled ? 'basic' : (r.mtls_enabled ? 'mtls' : null) }; };
const bodyOf = (n) => ({ auth_type: TYPE[n.by], ...(n.by === 'app' ? {} : { email: n.email }), two_factor_enabled: n.second !== 'none', two_factor_method: n.second === 'none' ? null : METHOD[n.second], session_max_age: n.minutes * 60000, app_login: n.apps });
/** How many people see the address in their app and are signed in by it; null: everybody with the app. */
function inApps(id) {
  const g = require('../../../groupAccess');
  const x = { persons: g.parseIdList(row(id).user_ids), groups: g.routeGroupIds(id) };
  return g.isRestricted(x.persons, x.groups) ? g.effectiveUsers(x).size : null;
}
/** With a list of devices or a certificate in front the look from outside never gets to the sign-in. */
const canLook = (id, now) => now.enabled && now.devices === null && !row(id).mtls_enabled;

// ─── Times ───

const RULE = {
  mode: { type: 'choice', of: ['allow', 'block'], say: 'allow: only at these times; block: not at these times. A block wins' },
  times: { type: 'text', max: 400, say: 'Days and times of the server, for example "Mo-Fr 08:00-18:00"; several with ";". Days: Mo Di Mi Do Fr Sa So. "Mo 22:00-06:00" goes on into Tuesday' },
  from: { type: 'text', max: 10, optional: true, say: 'First day it holds, as 2026-08-01' }, until: { type: 'text', max: 10, optional: true, say: 'Last day it holds' },
  label: { type: 'text', max: 60, optional: true, say: 'Short name of the rule' },
};
const rulesOf = (id) => require('../../../accessRules').listRules('route', id).map((r) => ({ id: r.id, mode: r.mode, times: r.schedule, from: r.valid_from || '', until: r.valid_until || '', label: r.label || '', on: r.enabled === 1 }));
const day = (v, field) => { if (!v) return ''; const d = new Date(`${v}T00:00:00Z`); if (!/^\d{4}-\d\d-\d\d$/.test(v) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) throw no(field, 'invalid'); return v; };
const QUOTES = /["\u201c-\u201f\u00ab\u00bb\u2039\u203a\u300c-\u300f\u301d-\u301f\uff02\u275d\u275e]/g;
function ruleIn(p, undo = true) {
  const x = require('../../../rdpMaintenance').parseSchedule(p.times);
  if (x.errors.length || !x.windows.length) throw no('times', 'invalid');
  const r = { mode: p.mode, times: p.times.split(/[\n;]+/).map((l) => l.trim().replace(/\s+/g, ' ')).filter(Boolean).join('; '), from: day(p.from, 'from'), until: day(p.until, 'until'), label: p.label || '' };
  if (!undo && r.until && r.until < localDay()) throw no('until', 'over');
  if (r.from && r.until && r.from > r.until) throw no('until', 'before_from');
  // the page puts it in quotation marks: it may not close them. One the person wrote goes back as it was
  if (!undo && r.label.search(QUOTES) >= 0) throw no('label', 'quotation_marks');
  return r;
}
const bare = ({ mode, times, from, until, label }) => ({ mode, times, from, until, label });
const ruleLine = (word, r, ...kind) => [word, { word: `times_${r.mode}${r.on === false ? '_off' : ''}`, to: [r.times, r.from || r.until ? `(${r.from || '…'} – ${r.until || '…'})` : '', r.label ? `„${r.label.replace(QUOTES, "'")}“` : ''].filter(Boolean).join(' ') }, ...kind];
const stored = (r) => ({ mode: r.mode, schedule: r.times, valid_from: r.from || null, valid_until: r.until || null, label: r.label || null });
const givenRule = (r) => Object.fromEntries(Object.entries(bare(r)).filter(([, v]) => v !== ''));
const timesState = ({ id }) => ({ ...routeState(id), rules: rulesOf(id) });
const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
/** What all functions about times say in the same way. next: the rules afterwards; wider: can somebody come in at more times? */
function timesPlan(p, now, next, wider, x) {
  licensed('access_windows');
  mayTouch(p.id, now, { away: true });
  const today = localDay();
  const holds = (r) => r.on && !(r.until && r.until < today);
  const always = !next.some(holds);
  // „only at these times“ for some days: on all the others nothing of it holds, and the address is open all day
  const only = next.filter((r) => holds(r) && r.mode === 'allow');
  const someDays = only.length > 0 && only.every((r) => r.from || r.until);
  return {
    target: `route:${p.id}`, claims: placeName(now), ...opening(now, wider), ...x,
    lines: [['address', titleOf(now)], ...x.lines, ...next.filter((r) => !x.shown.includes(r)).map((r) => ruleLine(!r.on || holds(r) ? 'times_other' : 'times_idle', r)), ...inside(now)],
    warnings: [...(always ? ['times_always'] : ['server_clock']), ...(someDays ? ['times_some_days'] : []), ...(wider ? openWarnings(now, portOf(p.id)) : []), ...(x.undo ? [] : ['no_way_back'])],
  };
}
/** Is it closed at this very moment, once it is so? Moves with the clock, so it is said beside what is confirmed. */
const closedNow = (next) => (p) => { const now = timesState(p); return now.enabled && require('../../../accessRules').decide(next(p, now).filter((r) => r.on).map(stored)).state === 'denied' ? ['closed_now'] : []; };
const RULE_ID = { type: 'id', say: 'Number of the rule from routes.access_rules' };
const oneRule = (p, now) => {
  const r = p.rule !== undefined ? now.rules.find((x) => x.id === p.rule) : [...now.rules].reverse().find((x) => same(bare(x), ruleIn(p)));
  if (!r) throw new McpError('not_found', { field: 'rule' });
  return r;
};

const added = (p, now) => [...now.rules, { ...ruleIn(p), on: true }];
const altered = (p, now) => now.rules.map((x) => (x.id === p.rule ? { ...ruleIn(p), id: p.rule, on: x.on } : x));
const left = (p, now) => { const r = oneRule(p, now); return now.rules.filter((x) => x !== r); };

// ─── Devices ───

const listed = (id) => getDb().prepare('SELECT peer_id FROM route_peer_acl WHERE route_id = ? ORDER BY peer_id').all(id).map((r) => r.peer_id);
const devicesIn = (text) => {
  const ids = list(text).map(Number);
  if (ids.length > 50 || ids.some((n) => !Number.isSafeInteger(n) || n < 1)) throw no('devices', 'invalid');
  return [...new Set(ids)].sort((a, b) => a - b);
};
/** Devices that come in because of the persons and groups of the address, beside the listed ones. */
const byPerson = (id) => require('../../../groupAccess').aclPeers(row(id)).filter((d) => d.via === 'person').map((d) => d.peerId);

// ─── Defaults ───

const GUARD = {
  access: { type: 'choice', of: ['internet', 'vpn'], optional: true, say: 'Where a new address can be reached when nobody says so' }, firewall: { type: 'boolean', optional: true, say: 'New web pages get the web firewall' },
  countries: { type: 'choice', of: ['all', 'de', 'dach', 'de_eu'], optional: true, say: 'New web pages answer only to these countries' }, limit: { type: 'int', min: 0, max: 100000, optional: true, say: 'Calls per minute and visitor for new web pages; 0: no limit' },
  same_key: { type: 'choice', of: ['warn', 'block', 'off'], optional: true, say: 'One VPN key used in two places' }, new_country: { type: 'choice', of: ['warn', 'off'], optional: true, say: 'A device comes from a country it never came from' },
};
function guards() {
  const d = require('../../../routeGuard').getDefaults();
  const v = require('../../../vpnGuard').getConfig();
  return { access: d.access, firewall: d.waf, countries: d.countries, limit: d.rate_limit, same_key: v.two_places, new_country: v.new_country };
}
const guardWord = (k, v) => (k === 'limit' ? { word: v ? 'guard_limit_n' : 'guard_limit_0', n: v } : { word: `guard_${k}_${v}` });
/** Does the new value guard less than the old one? */
const looser = (k, was, is) => ({ access: is === 'internet', firewall: is === false, countries: is === 'all' || (was !== 'all' && ['de', 'dach', 'de_eu'].indexOf(is) > ['de', 'dach', 'de_eu'].indexOf(was)), limit: is === 0 || (was !== 0 && is > was), same_key: ['off', 'warn', 'block'].indexOf(is) < ['off', 'warn', 'block'].indexOf(was), new_country: is === 'off' })[k];

/** Is this name one GateControl shows only within the VPN? */
function onlyInside(name) {
  const rows = getDb().prepare("SELECT id, domain, external_enabled FROM routes WHERE route_type <> 'l4' AND domain IS NOT NULL").all();
  return rows.some((r) => r.external_enabled !== 1 && (r.domain.toLowerCase() === name || routeState(r.id).names.some((x) => x.toLowerCase() === name)));
}
/**
 * What stands there now. An address that is stored but not taken (unusedRedirects.js) is never said, not even here: only that
 * there is one. Everybody gets „not found“ instead. It counts in the sum, so that a change of it is noticed.
 */
function refusal() {
  const raw = String(settings().get('route_external_block_redirect_url', '')).trim();
  const body = settings().get('route_external_block_body', '');
  const url = require('../../../caddyValidators').fixedUrl(raw) || '';
  return { show: { not_found: 'not_found', empty: 'nothing', redirect: 'elsewhere', custom: 'own_page' }[settings().get('route_external_block_action', 'not_found')] || 'not_found', url, unused: !!raw && !url, page: !!body.trim(), sum: place.sum([raw, body]) };
}
/** The same as parameters, null when they would not be taken any more. */
function refusalAsParams(now) {
  if (now.show === 'own_page') return now.page ? { show: 'own_page' } : null;
  if (now.show !== 'elsewhere') return { show: now.show };
  if (!now.url || now.url.length > URL_MAX || require('../../plain').has(now.url)) return null;
  try { return urlIn({ show: 'elsewhere', url: now.url }, true); } catch { return null; }
}
const URL_MAX = 500;
/** Where to, in one spelling. undo: as it stood there before, also without https. */
function urlIn(p, undo) {
  if (!require('../../../caddyValidators').fixedUrl(p.url)) throw no('url', 'invalid');
  const u = new URL(p.url);
  if ((!undo && u.protocol !== 'https:') || u.username || u.password) throw no('url', 'invalid');
  return { show: p.show, url: undo ? p.url : u.href };
}
const SHOW = { not_found: 'not_found', nothing: 'empty', elsewhere: 'redirect', own_page: 'custom' };

const risky = (id) => require('../../../routeGuard').overview().routes.find((r) => r.id === id);
const accept = (on) => ({
  route: `${on ? 'POST' : 'DELETE'} /settings/route-guard/routes/:id/ack`, area: 'outward', effect: 'change', params: { id: ID },
  ...(on ? { de: 'Warnung des Routenschutzes zu einer Webadresse als gewollt bestätigen', en: 'Confirm a warning of the route guard about a web address as wanted' } : { de: 'Bestätigung „Ist Absicht“ zurücknehmen, GateControl warnt wieder', en: 'Take back “This is wanted”: GateControl warns again' }),
  state({ id }) { const s = routeState(id); const r = risky(id); return { ...s, risk: r ? r.risk : null, reasons: r ? r.reasons : [] }; },
  plan({ id }, now) {
    mayTouch(id, now);
    if (on ? !['high', 'check'].includes(now.risk) : now.risk !== 'ack') throw new McpError('no_change');
    return {
      target: `route:${id}`, claims: placeName(now), did: [on ? 'risk_accepted' : 'risk_open', { address: nameOf(now) }],
      lines: [...linesOf(now), ...inside(now), ...now.reasons.map((r) => ['risk', { word: `risk_${r}` }, ...(now.risk === 'high' ? ['warn'] : [])])],
      warnings: on ? [...openWarnings(now, portOf(id)), 'no_more_warning'] : [], undo: { function: on ? 'routes.warn_again' : 'routes.accept_risk', params: { id } },
    };
  },
  reached: (p, now) => (now.risk === 'ack') === on,
  call: ({ id }) => ({ params: { id } }), out: () => ({ warns: !on }),
});

module.exports = {
  'routes.set_sign_in': {
    route: 'POST /routes/:id/auth', partial: true, area: 'outward', effect: 'change',
    de: 'Anmeldung vor eine Webadresse stellen oder ändern', en: 'Put a sign-in in front of a web address, or change it',
    params: {
      id: ID, by: { type: 'choice', of: Object.keys(TYPE), optional: true, say: 'mail: a code to an e-mail address. password and app only where the person has set them up before; without it: as now, else mail' },
      email: { type: 'text', max: 254, optional: true, say: 'Address the code goes to; whoever reads it comes in. Without it: as now, else the one of the person' },
      second: { type: 'choice', of: SECOND, optional: true, say: 'A second factor, only with by password. app only where the person has set it up' }, minutes: { type: 'int', min: 5, max: 525600, optional: true, say: 'How long somebody stays signed in; without it: as now, else a day' },
      apps: { type: 'boolean', optional: true, say: 'true: the GateControl apps sign their person in by themselves' },
    },
    state: ({ id }) => ({ ...routeState(id), sign: signIn(id) }),
    plan(p, now, ctx) {
      licensed('route_auth');
      mayTouch(p.id, now, { away: true });
      web(now);
      const r = row(p.id);
      // its password would be gone, and nobody could put it back
      if (r.basic_auth_enabled) throw no('id', 'has_password_already');
      const was = now.sign && now.sign.by ? now.sign : null;
      const next = this.next(p, now, ctx);
      const kind = TYPE[next.by];
      if (next.by !== 'app' && !require('../../../assistant/plans/actions/publish').address(next.email)) throw no('email', next.email ? 'invalid' : 'missing');
      if (next.by !== 'password' && next.second !== 'none') throw no('second', 'only_with_password');
      if (next.by === 'password' && !(now.sign && now.sign.has.password)) throw no('by', 'not_set_up');
      if ((next.by === 'app' || next.second === 'app') && !(now.sign && now.sign.has.app)) throw no(next.by === 'app' ? 'by' : 'second', 'not_set_up');
      if ((next.by === 'mail' || next.second === 'mail') && !require('../../../email').isSmtpConfigured()) throw no('by', 'no_mail_server');
      const already = !!was && same(next, { by: was.by, email: was.by === 'app' ? '' : was.email, second: was.second, minutes: was.minutes, apps: was.apps });
      // with an address named Claude would hear whether it guessed right: only the person sees that it is so already
      if (already && p.email === undefined) throw new McpError('no_change');
      const mine = (getDb().prepare('SELECT email FROM users WHERE id = ?').get(ctx.access.owner_user_id) || {}).email || '';
      const after = { ...now, login: 'route' };
      const links = require('../../../shareLinks').listShareLinks(p.id).length;
      // guests stay signed in (routeAuth.js endSessions), and with guest links only there is nobody else
      const again = was ? require('../../../routeAuth').endedBy(auth(p.id), bodyOf(next)) : null;
      const other = next.by !== 'app' && next.email.toLowerCase() !== mine.toLowerCase();
      const who = next.apps ? inApps(p.id) : null;
      const undo = now.sign ? asParams(p.id, now.sign) : { id: p.id };
      return {
        // where nobody was asked before it can only get narrower
        target: `route:${p.id}`, claims: placeName(now), ...opening(after, now.login !== null), did: [now.sign ? 'sign_changed' : 'sign_made', { address: nameOf(now) }],
        lines: [['address', titleOf(now)], ...(now.sign ? before(signLines(now.sign).filter((l) => !signLines({ ...next, kind }).some((x) => same(x, l)))) : [['sign_in_was', { word: `login_${now.login || 'none'}` }]]), ...signLines({ ...next, kind }), ...(links ? [['guest_links', { word: links === 1 ? 'links_1' : 'links_n', n: links }]] : []), ...inside(after).filter(([k]) => k !== 'login')],
        warnings: [...(already ? ['nothing_new'] : []), ...(other ? (next.by === 'mail' ? ['sign_other_mail'] : ['sign_other_name', ...(next.second === 'mail' ? ['sign_other_second'] : [])]) : []), ...(was && was.second !== 'none' && next.second === 'none' ? ['guards_less'] : []), ...(next.apps && !(was && was.apps) ? [who === null ? 'sign_apps_all' : ['sign_apps_n', { n: who }]] : []), ...(again === 'all' ? ['sign_again'] : (again === 'apps' ? ['sign_again_apps'] : [])), ...(links ? [links === 1 ? 'guest_stays' : 'guests_stay'] : []), ...(canLook(p.id, after) ? [] : ['sign_not_looked']), ...(undo ? [] : ['no_way_back'])],
        undo: undo ? { function: now.sign ? 'routes.set_sign_in' : 'routes.remove_sign_in', params: undo } : null,
      };
    },
    /** The sign-in afterwards: what is not named stays. */
    next(p, now, ctx) {
      const was = now.sign && now.sign.by ? now.sign : null;
      const by = p.by || (was ? was.by : 'mail');
      const mine = () => (getDb().prepare('SELECT email FROM users WHERE id = ?').get(ctx.access.owner_user_id) || {}).email || '';
      return { by, email: by === 'app' ? '' : (p.email || (was && was.email) || mine()).trim(), second: p.second || (was ? was.second : 'none'), minutes: p.minutes || (was ? was.minutes : 1440), apps: p.apps === undefined ? !!(was && was.apps) : p.apps };
    },
    reached(p, now, was, ctx) {
      const s = now.sign;
      if (!s || !s.by) return false;
      const want = { ...(was.sign && was.sign.by ? was.sign : { by: 'mail', second: 'none', minutes: 1440, apps: false }), ...p };
      // not named and none before: the one of the person (next)
      if (!want.email) want.email = this.next(p, was, ctx).email;
      return ['by', 'second', 'minutes', 'apps', ...(s.by === 'app' ? [] : ['email'])].every((k) => s[k] === want[k]);
    },
    slow: () => true, // it looks whether the sign-in holds
    async run(p, now, ctx) {
      const next = this.next(p, now, ctx);
      await ctx.call('POST /routes/:id/auth', { params: { id: p.id }, body: bodyOf(next) });
      await served();
      if (canLook(p.id, now)) {
        try { await require('../../../assistant/plans/actions/loginGate').check(p.id, { open: now.external }); } catch { throw new McpError('login_not_sure'); }
      }
      return { id: p.id, signs_in_by: next.by, looked_at: canLook(p.id, now) };
    },
  },
  'routes.remove_sign_in': {
    route: 'DELETE /routes/:id/auth', area: 'outward', effect: 'change',
    de: 'Anmeldung vor einer Webadresse entfernen', en: 'Remove the sign-in in front of a web address', params: { id: ID },
    state: ({ id }) => ({ ...routeState(id), sign: signIn(id) }),
    plan({ id }, now) {
      mayTouch(id, now);
      if (!now.sign) throw new McpError('no_change');
      const next = without(id, now);
      // a password or the key of an app goes with it
      const back = now.sign.by === 'mail' && now.sign.second !== 'app' && !now.sign.has.password && !now.sign.has.app ? asParams(id, now.sign) : null;
      return {
        target: `route:${id}`, claims: placeName(now), ...opening(next, true), did: ['sign_removed', { address: nameOf(now) }],
        lines: [...linesOf(now), ...before(signLines(now.sign)), ...inside(next)],
        warnings: [...openWarnings(next, portOf(id)).filter((x) => x !== 'open_to_all'), ...noSignIn(next), ...(back ? [] : ['no_way_back'])],
        undo: back ? { function: 'routes.set_sign_in', params: back } : null,
      };
    },
    reached: (p, now) => !now.sign,
    async run({ id }, now, ctx) { await ctx.call('DELETE /routes/:id/auth', { params: { id } }); await served(); return { removed: true }; },
  },
  'routes.allow_devices': {
    route: 'PUT /routes/:id', partial: true, area: 'outward', effect: 'change',
    de: 'Festlegen, welche Geräte eine Webadresse erreichen (Zugriffsliste)', en: 'Say which devices reach a web address (access list)',
    params: { id: ID, devices: { type: 'text', max: 400, say: 'Numbers from peers.list, separated by commas: only these, through the VPN. Empty: no list any more' } },
    clean: (p) => ({ ...p, devices: devicesIn(p.devices).join(',') }),
    state: ({ id }) => ({ ...routeState(id), list: !!(row(id) || {}).acl_enabled, listed: listed(id), people: byPerson(id) }),
    plan(p, now, ctx) {
      licensed('peer_acl');
      mayTouch(p.id, now, { away: true });
      web(now);
      const ids = devicesIn(p.devices);
      const on = ids.length > 0;
      if (on ? now.list && same(ids, now.listed) : !now.list) throw new McpError('no_change');
      for (const id of ids) if (!getDb().prepare('SELECT 1 FROM peers WHERE id = ?').get(id)) throw new McpError('not_found', { field: 'devices' });
      const people = on ? now.people.filter((x) => !ids.includes(x)) : [];
      const was = now.devices === null ? null : [...new Set([...now.listed, ...now.people])];
      const added = on ? ids.filter((x) => !was || !was.includes(x)) : [];
      const gone = was && on ? was.filter((x) => !ids.includes(x) && !people.includes(x)) : [];
      const next = { ...now, access: on ? 'peers' : (now.external ? 'internet' : 'vpn'), devices: on ? ids.length + people.length : null };
      // a list with nobody on it, or only with persons, cannot be said with numbers of devices
      const back = !now.list || now.listed.length > 0;
      const device = (id) => ({ device: names.deviceOf(id) });
      const switchedOff = [...ids, ...people].filter((id) => !getDb().prepare('SELECT enabled FROM peers WHERE id = ?').get(id).enabled).map((id) => names.deviceOf(id).name);
      return {
        target: `route:${p.id}`, claims: placeName(now), ...opening(next, was !== null && (!on || added.length > 0)), did: [on ? 'list_set' : 'list_off', { address: nameOf(now) }],
        lines: [...linesOf(now), ...(on ? [...ids.map((x) => [added.includes(x) && was ? 'device_new' : 'device_in', device(x)]), ...people.map((x) => ['device_by_person', device(x)])] : []), ...gone.map((x) => ['device_out', device(x), 'warn']), ...inside(next)],
        warnings: [...(on ? ['only_these_devices', ...(switchedOff.length ? [['devices_off', { names: switchedOff.join(', ') }]] : [])] : [...(was ? ['list_gone'] : []), ...openWarnings(next, portOf(p.id))]), ...(on && [...ids, ...people].includes(ctx.access.peer_id) ? ['list_has_claude'] : []), ...(back ? [] : ['no_way_back'])],
        undo: back ? { function: 'routes.allow_devices', params: { id: p.id, devices: now.list ? now.listed.join(',') : '' } } : null,
      };
    },
    reached: (p, now) => (p.devices ? now.list && same(now.listed, devicesIn(p.devices)) : !now.list),
    run: through('PUT /routes/:id', (p) => ({ params: { id: p.id }, body: p.devices ? { acl_enabled: true, acl_peers: devicesIn(p.devices) } : { acl_enabled: false } }), () => ({ changed: true })),
  },
  'routes.add_times': {
    route: 'POST /routes/:id/access-rules', area: 'outward', effect: 'change',
    de: 'Zugriffszeit für eine Webadresse anlegen', en: 'Add an access time for a web address', params: { id: ID, ...RULE },
    clean: (p, ctx) => ({ id: p.id, ...givenRule(ruleIn(p, !ctx || ctx.undo || !!ctx.requestId)) }),
    state: timesState,
    plan(p, now) {
      const r = { ...ruleIn(p), on: true };
      if (now.rules.some((x) => x.on && same(bare(x), bare(r)))) throw new McpError('no_change');
      // the first „only at these times“ closes the rest of the day, each further one opens a piece of it
      const wider = r.mode === 'allow' && now.rules.some((x) => x.on && x.mode === 'allow');
      return timesPlan(p, now, [...now.rules, r], wider, { shown: [r], did: ['times_made', { address: nameOf(now) }], lines: [ruleLine('times_new', r)], undo: { function: 'routes.remove_times', params: { id: p.id, ...givenRule(r) } } });
    },
    reached: (p, now, was) => now.rules.length === was.rules.length + 1 && same(bare(now.rules.at(-1)), ruleIn(p)),
    notes: closedNow(added),
    run: through('POST /routes/:id/access-rules', ({ id, ...p }) => ({ params: { id }, body: stored(ruleIn(p)) }), (b) => ({ rule: b.id })),
  },
  'routes.change_times': {
    route: 'PUT /routes/:id/access-rules/:ruleId', area: 'outward', effect: 'change',
    de: 'Zugriffszeit einer Webadresse ändern', en: 'Change an access time of a web address', params: { id: ID, rule: RULE_ID, ...RULE },
    clean: (p, ctx) => ({ id: p.id, rule: p.rule, ...givenRule(ruleIn(p, !ctx || ctx.undo || !!ctx.requestId)) }),
    state: timesState,
    plan(p, now) {
      const was = oneRule({ rule: p.rule }, now);
      const r = { ...ruleIn(p), id: p.rule, on: was.on };
      if (same(bare(was), bare(r))) throw new McpError('no_change');
      const wider = !(same({ ...bare(was), label: '' }, { ...bare(r), label: '' }));
      return timesPlan(p, now, now.rules.map((x) => (x.id === p.rule ? r : x)), wider, { shown: [r], did: ['times_changed', { address: nameOf(now) }], lines: [ruleLine('times_was', was), ruleLine('times_new', r)], undo: { function: 'routes.change_times', params: { id: p.id, rule: p.rule, ...givenRule(was) } } });
    },
    reached: (p, now) => { const r = now.rules.find((x) => x.id === p.rule); return !!r && same(bare(r), ruleIn(p)); },
    notes: closedNow(altered),
    run: through('PUT /routes/:id/access-rules/:ruleId', ({ id, rule, ...p }) => ({ params: { id, ruleId: rule }, body: stored(ruleIn(p)) }), () => ({ changed: true })),
  },
  'routes.remove_times': {
    route: 'DELETE /routes/:id/access-rules/:ruleId', area: 'outward', effect: 'change',
    de: 'Zugriffszeit einer Webadresse entfernen', en: 'Remove an access time of a web address',
    params: { id: ID, rule: { ...RULE_ID, optional: true, say: `${RULE_ID.say}. Either this or the rule as it is` }, ...Object.fromEntries(Object.entries(RULE).map(([k, t]) => [k, { ...t, optional: true }])) },
    clean(p) { if ((p.rule === undefined) === (p.times === undefined || p.mode === undefined)) throw no('rule', p.rule === undefined ? 'missing' : 'only_one'); return p.rule === undefined ? { id: p.id, ...givenRule(ruleIn(p)) } : { id: p.id, rule: p.rule }; },
    state: timesState,
    plan(p, now) {
      const r = oneRule(p, now);
      const next = now.rules.filter((x) => x !== r);
      // the last „only at these times“ gone, or a block: open at more times. One of several „only“: fewer. One that holds for
      // some days only does not count as left: on the others the address would be open all day
      const wider = r.on && (r.mode === 'block' || !next.some((x) => x.on && x.mode === 'allow' && !x.from && !x.until));
      return timesPlan(p, now, next, wider, { shown: [], did: ['times_removed', { address: nameOf(now) }], lines: [ruleLine('times_was', r)], undo: r.on ? { function: 'routes.add_times', params: { id: p.id, ...givenRule(r) } } : null });
    },
    reached: (p, now, was) => now.rules.length === was.rules.length - 1,
    notes: closedNow(left),
    run: through('DELETE /routes/:id/access-rules/:ruleId', (p, now) => ({ params: { id: p.id, ruleId: oneRule(p, now).id } }), () => ({ removed: true })),
  },
  'routes.end_guest_link': {
    route: 'DELETE /routes/:id/share-links/:linkId', area: 'outward', effect: 'hard',
    de: 'Freigabe-Link einer Webadresse beenden', en: 'End a share link of a web address', params: { id: ID, link: { type: 'id', say: 'Number of the link from routes.guest_links' } },
    state(p) { const s = routeState(p.id); const all = require('../../../shareLinks').listShareLinks(p.id); const l = all.find((x) => x.id === p.link); return { ...s, last: all.length === 1 && (auth(p.id) || {}).auth_type === 'share', link: l ? { label: l.label || '', until: l.expires_at } : null }; },
    plan(p, now) {
      licensed('share_links');
      mayTouch(p.id, now);
      if (!now.link) throw new McpError('not_found', { field: 'link' });
      return { target: `route:${p.id}`, claims: placeName(now), did: ['guest_ended', { address: nameOf(now) }], lines: [['address', titleOf(now)], ['guest_link', now.link.label || '–'], ['ran_until', { word: 'until', at: now.link.until }]], warnings: ['guest_out', ...(now.last ? ['last_guest'] : []), 'no_way_back'] };
    },
    reached: (p, now) => !now.link,
    call: (p) => ({ params: { id: p.id, linkId: p.link } }), out: () => ({ ended: true }),
  },
  'routes.end_guest_links': {
    route: 'POST /routes/:id/share-links/disable', area: 'outward', effect: 'hard',
    de: 'Alle Freigabe-Links einer Webadresse beenden', en: 'End all share links of a web address', params: { id: ID },
    state: ({ id }) => ({ ...routeState(id), links: require('../../../shareLinks').listShareLinks(id).length, gate: (auth(id) || {}).auth_type === 'share' }),
    plan({ id }, now) {
      licensed('share_links');
      mayTouch(id, now);
      if (!now.links && !now.gate) throw new McpError('no_change');
      // where only guest links let somebody in, ending them takes the door away as well
      const next = now.gate ? without(id, now) : now;
      return {
        target: `route:${id}`, claims: placeName(now), effect: isPublic(next) && now.gate ? 'outward' : 'hard', single: now.gate, did: ['guests_ended', { address: nameOf(now) }],
        lines: [['address', titleOf(now)], ['guest_links', { word: now.links === 1 ? 'links_1' : 'links_n', n: now.links }], ...inside(next)],
        warnings: [...(now.links ? [now.links === 1 ? 'guest_out' : 'guests_out'] : []), ...(now.gate ? [...openWarnings(next, portOf(id)).filter((x) => x !== 'open_to_all'), ...noSignIn(next)] : []), 'no_way_back'],
      };
    },
    reached: (p, now) => !now.links && !now.gate,
    async run({ id }, now, ctx) { await ctx.call('POST /routes/:id/share-links/disable', { params: { id } }); if (now.gate) await served(); return { ended: true }; },
  },
  'routes.refusal': {
    route: 'PUT /settings/route-block-default', partial: true, area: 'outward', effect: 'change',
    de: 'Festlegen, was jemand von außen an einer Webadresse sieht, die nur im VPN gilt', en: 'Say what somebody from outside sees at a web address that is only for the VPN',
    params: { show: { type: 'choice', of: Object.keys(SHOW), say: 'not_found: an error page; nothing: an empty answer; elsewhere: another page (url); own_page: the page the person wrote before' }, url: { type: 'text', max: URL_MAX, optional: true, say: 'Only with elsewhere: address of the page, with https://' } },
    clean(p, ctx) {
      if ((p.show === 'elsewhere') !== !!p.url) throw no('url', p.url ? 'only_elsewhere' : 'missing');
      return p.url ? urlIn(p, !!(ctx && ctx.undo)) : { show: p.show };
    },
    state: refusal,
    plan(p, now, ctx) {
      if (p.show === now.show && (p.show !== 'elsewhere' || p.url === now.url)) throw new McpError('no_change');
      if (p.show === 'own_page' && !now.page) throw no('show', 'not_set_up');
      // sent there, somebody from outside would be sent there again and again
      if (p.show === 'elsewhere' && !ctx.undo && onlyInside(new URL(p.url).hostname.replace(/\.$/, ''))) throw no('url', 'blocked_itself');
      const word = (x) => (x.show === 'elsewhere' && !x.url ? { word: x.unused ? 'refuse_unused' : 'refuse_nothing' } : { word: `refuse_${x.show}`, ...(x.show === 'elsewhere' ? { to: x.url } : {}) });
      const back = refusalAsParams(now);
      return {
        target: 'setting:refusal', effect: p.show === 'elsewhere' ? 'outward' : 'change', single: p.show === 'elsewhere', did: ['refusal_set', {}], lines: [['outside_sees_was', word(now)], ['outside_sees', word(p), ...(p.show === 'elsewhere' ? ['warn'] : [])]],
        warnings: [...(p.show === 'elsewhere' ? ['sends_elsewhere'] : []), 'refusal_default', ...(back ? [] : ['no_way_back'])], undo: back ? { function: 'routes.refusal', params: back } : null,
      };
    },
    reached: (p, now) => p.show === now.show && (p.show !== 'elsewhere' || p.url === now.url),
    async run(p, now, ctx) {
      await ctx.call('PUT /settings/route-block-default', { body: { action: SHOW[p.show], ...(p.show === 'elsewhere' ? { redirect_url: p.url } : {}), ...(p.show === 'own_page' ? { body: settings().get('route_external_block_body', '') } : {}) } });
      await served();
      return { changed: true };
    },
  },
  'routes.new_defaults': {
    route: 'PUT /settings/route-guard', area: 'outward', effect: 'change',
    de: 'Vorgaben des Routenschutzes für neue Webadressen, Warnungen bei VPN-Missbrauch', en: 'Defaults of the route guard for new web addresses, warnings about misuse of the VPN', params: GUARD,
    state: guards,
    plan(p, now) {
      const keys = Object.keys(GUARD).filter((k) => p[k] !== undefined && p[k] !== now[k]);
      if (!keys.length) throw new McpError('no_change');
      const g = require('../../../routeGuard').overview();
      if (keys.includes('firewall') && p.firewall && !g.licensed.waf) throw new McpError('license_limit');
      if (keys.includes('limit') && p.limit && !g.licensed.rate_limiting) throw new McpError('license_limit');
      if (keys.includes('countries') && p.countries !== 'all') { if (!g.licensed.ip_access_control) throw new McpError('license_limit'); if (!g.geoKey) throw no('countries', 'no_geo_key'); }
      const open = keys.includes('access') && p.access === 'internet';
      return {
        target: 'setting:route_guard', effect: open ? 'outward' : 'change', single: open || (keys.includes('countries') && looser('countries', now.countries, p.countries)), did: ['guard_set', {}],
        lines: keys.flatMap((k) => [[`guard_${k}_was`, guardWord(k, now[k])], [`guard_${k}`, guardWord(k, p[k]), ...(looser(k, now[k], p[k]) ? ['warn'] : [])]]),
        warnings: [...(open ? ['new_ones_open'] : []), ...(keys.some((k) => k !== 'access' && looser(k, now[k], p[k])) ? ['guards_less'] : []), ...(p.same_key === 'block' && keys.includes('same_key') ? ['may_block_device'] : []), ...(keys.some((k) => !['same_key', 'new_country'].includes(k)) ? ['only_new_ones'] : [])],
        undo: { function: 'routes.new_defaults', params: Object.fromEntries(keys.map((k) => [k, now[k]])) },
      };
    },
    reached: (p, now) => Object.keys(p).every((k) => p[k] === now[k]),
    call(p) {
      const d = { ...(p.access === undefined ? {} : { access: p.access }), ...(p.firewall === undefined ? {} : { waf: p.firewall }), ...(p.countries === undefined ? {} : { countries: p.countries }), ...(p.limit === undefined ? {} : { rate_limit: p.limit }) };
      const v = { ...(p.same_key === undefined ? {} : { two_places: p.same_key }), ...(p.new_country === undefined ? {} : { new_country: p.new_country }) };
      return { body: { ...(Object.keys(d).length ? { defaults: d } : {}), ...(Object.keys(v).length ? { vpn: v } : {}) } };
    },
    out: () => ({ changed: true }),
  },
  'routes.accept_risk': accept(true),
  'routes.warn_again': accept(false),
};
