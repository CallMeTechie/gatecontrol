'use strict';

const { TIMES, gatewayRow, poll, texts, ok, open, readable } = require('./common');
const { PlanError } = require('../errors');
const hosts = require('./hosts');

const service = () => require('../../../homeDns');

function profileOf({ gateway, profile }) {
  const g = gatewayRow(gateway);
  const s = service().get(g.id);
  const p = s.profiles.find((x) => x.id === profile);
  if (!p) throw new PlanError('gone');
  return { g, s, p };
}

/** Only this one entry: other changes of the list neither stop the plan nor get lost. */
function read(params) {
  const { g, s, p } = profileOf(params);
  return { gateway: g.id, name: g.name, profile: p.id, profileName: p.name, page: params.page, on: s.enabled, denied: p.deny.includes(params.page), allowed: p.allow.includes(params.page) };
}

const base = (p) => p.replace(/^\*\./, '');
/** Does an entry of a list touch this page? A plain entry stands for everything below it as well. */
const holds = (list, page) => list.some((x) => base(page) === base(x) || base(page).endsWith(`.${base(x)}`));
/** Does an entry of a list settle it completely ("*.x.de" is only what is below x.de)? */
const covers = (list, page) => list.some((x) => x === page || base(page).endsWith(`.${base(x)}`) || (!x.startsWith('*.') && x === base(page)));
// "co.uk", "com.au": an ending under which everybody has names
const SHARED = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac', 'or', 'ne', 'go', 'gv', 'me', 'ltd', 'plc', 'sch', 'nhs']);

function pageOf(v) {
  const page = service().normPattern(v);
  if (!page) throw new PlanError('page_invalid');
  // never a whole ending like *.de or co.uk
  const labels = base(page).split('.');
  if (labels.length < 2 || (labels.length === 2 && labels[1].length === 2 && SHARED.has(labels[0]))) throw new PlanError('page_too_wide');
  return page;
}

/** One list with one entry more or less, on what it holds right now. */
function change(params, list, add) {
  const { p } = profileOf(params);
  const without = p[list].filter((x) => x !== params.page);
  service().updateProfile(params.gateway, params.profile, { [list]: add ? [...without, params.page] : without }, { user: params.label });
}

/** Ask the gateway itself, as a device of this profile. → 'block' | 'allow' | null (cannot be asked) */
async function ask(params) {
  const { g, s, p } = profileOf(params);
  if (g.alive !== 1 || !s.enabled) return null;
  if (require('../../../homeInternet').runningOn(g.id).length) return null; // a pause or an extension answers something else
  let deviceId;
  if (p.id !== service().DEFAULT_ID) {
    const d = service().view(g.id).devices.find((x) => x.profileId === p.id);
    if (!d) return null;
    deviceId = d.id;
  }
  try { return (await service().test(g.id, { domain: params.page.startsWith('*.') ? `www.${base(params.page)}` : params.page, ...(deviceId ? { deviceId } : {}) })).action; } catch { return null; }
}

const action = (id, block, hint) => ({
  id, area: 'dns', risk: block ? 'low' : 'medium', reversible: 'yes', readArea: 'homenet', hint,
  input: { gateway: { type: 'integer', minimum: 1 }, profile: { type: 'string', maxLength: 100 }, page: { type: 'string', maxLength: 260 } },
  resolve(a, t) {
    t.area('homenet');
    const g = t.gateway(a.gateway);
    const profiles = service().get(g.id).profiles;
    if (!a.profile && profiles.length > 1) throw new PlanError('profile_unknown');
    const p = a.profile ? t.profile(a.profile, profiles) : profiles[0];
    const v = t.value(a.page, 'page_invalid');
    return { gateway: g.id, profile: p.id, page: pageOf(v.value), ...(v.by ? { by: v.by } : {}) };
  },
  read,
  mark(params) { const { gateway, profile, page, denied, allowed } = read(params); return { gateway, profile, page, denied, allowed }; },
  prepare(params, env) {
    const { g, s, p } = profileOf(params);
    if (!s.enabled) throw new PlanError('dns_off');
    pageOf(params.page);
    const now = read(params);
    if (block) {
      if (now.denied) throw new PlanError('already');
      if (hosts.own(env).some((h) => holds([params.page], h))) throw new PlanError('page_own');
      // "allow" wins on the gateway: the entry would do nothing
      if (holds([...p.allow, ...s.allowAll], params.page)) throw new PlanError('page_allowed');
    } else if (!now.denied && covers([...p.allow, ...s.allowAll], params.page)) throw new PlanError('already');
    const full = service().LIMITS.patterns;
    if ((block ? p.deny : p.allow).length >= full && !(!block && now.denied)) throw new PlanError('list_full');
    const home = service().view(g.id).gateway.home;
    let vpn = false;
    try { vpn = require('../../../vpnDns').get().profiles.some((x) => x.home && x.home.profile === p.id && [g.id, ...home.map((h) => h.id)].includes(x.home.gateway)); } catch { vpn = false; }
    return { key: `dns:${g.id}:${p.id}:${params.page}`, texts: texts(id, { profile: p.name, page: params.page, gateway: g.name }, {
      ...(!block && !now.denied ? { before: { page: params.page } } : {}),
      warnings: [params.by && ['assistant_value', { value: params.page }], readable(params.page), !block && !now.denied && 'allow_wins', params.page.startsWith('*.') && ['page_all', { page: base(params.page) }], home.length > 0 && 'home_too', vpn && 'vpn_too', g.alive !== 1 && 'offline'],
    }) };
  },
  apply(params, env) {
    const p = { ...params, label: env.label };
    if (block) { change(p, 'deny', true); return { list: 'deny' }; }
    const list = read(params).denied ? 'deny' : 'allow';
    change(p, list, list === 'allow');
    return { list };
  },
  // "not blocked" alone may have been so before: then it takes the exception
  reached: (_p, s, { was }) => (block ? s.denied : !s.denied && (s.allowed || !!(was && was.denied))),
  async verify(params) {
    const want = block ? 'block' : 'allow';
    let last = null;
    const hit = await poll(async () => { last = await ask(params); return last === want || last === null ? { last } : null; }, TIMES.dnsMs);
    if (hit) return hit.last === null ? open('dns_stored') : ok(block ? 'dns_blocked' : 'dns_allowed', { page: params.page });
    // allowed here, but a list of the filter still blocks it: the entry did what was approved
    if (!block) return open('dns_other_list', { page: params.page });
    throw new PlanError('dns_no_effect');
  },
  undo(params, before, _applied, env) {
    const p = { ...params, label: env.label };
    const now = read(params);
    if (now.denied !== before.denied) change(p, 'deny', before.denied);
    if (now.allowed !== before.allowed) change(p, 'allow', before.allowed);
  },
});

module.exports = [
  action('dns_block', true, 'Seite in einem Profil des DNS-Filters im Heimnetz sperren. gateway, profile: Name des Profils, wie der Administrator ihn nennt, page: Domain (mit „*.“ davor alle Unterseiten)'),
  action('dns_allow', false, 'Seite in einem Profil des DNS-Filters erlauben. gateway, profile, page wie bei dns_block'),
];
