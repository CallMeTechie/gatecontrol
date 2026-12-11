'use strict';

// Card „DHCP“ (public/js/gateway-dhcp.js, gateway-dhcp-kit.js, docs/feature-home-dhcp.md): the steps of the guided
// switch-over, the readiness rows, badge and state line, the exceptions field, every text in German and English,
// no innerHTML, the page loads the scripts, the handbook topic exists.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const K = require('../public/js/gateway-dhcp-kit');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const de = JSON.parse(read('src/i18n/de.json'));
const en = JSON.parse(read('src/i18n/en.json'));

const READY = { capable: true, platform: 'ok', address: 'static', service: 'ready', net: true, role: null, ready: true };
function view(o = {}) {
  return {
    capable: true, supported: true, readiness: READY, problems: [],
    settings: { stage: 'off', rangeStart: '', rangeEnd: '', excludes: [], reservations: [], reservationsChecked: false, leaseKnownH: 72, leaseNewH: 12, dns: 'auto' },
    status: { service: 'ready', state: 'idle' },
    ...o,
  };
}
const states = (v) => K.steps(v).map((s) => s.state).join(' ');

describe('gateway-dhcp-kit: the guided switch-over', () => {
  it('step 1 is current while something is missing (no fixed address)', () => {
    const v = view({ readiness: { ...READY, address: 'dhcp_client', ready: false } });
    assert.equal(K.current(v), 1);
    assert.equal(K.steps(v)[0].state, 'current');
    const row = K.readinessRows(v).find((r) => r.id === 'address');
    assert.deepEqual([row.ok, row.key, row.fixKey], [false, 'gdh.ready.address_dhcp_client', 'gdh.ready.address_fix']);
  });

  it('ready → range → reservations → prepare → router → start → check', () => {
    let v = view();
    assert.equal(K.current(v), 2);
    v.settings = { ...v.settings, rangeStart: '198.51.100.100', rangeEnd: '198.51.100.199' };
    assert.equal(K.current(v), 3);
    v.settings.reservationsChecked = true;
    assert.equal(K.current(v), 4);
    v.settings.stage = 'prepare';
    v.status = { service: 'ready', state: 'prepared', foreign: { seen: true } };
    assert.equal(K.current(v), 5);
    v.settings.stage = 'on';
    v.status = { service: 'ready', state: 'waiting_foreign', foreign: { seen: true } };
    assert.equal(K.current(v), 6);
    v.status = { service: 'ready', state: 'running', foreign: { seen: false }, leases: { active: 3, sinceStart: 0 } };
    assert.equal(K.current(v), 7);
    v.status.leases.sinceStart = 2;
    assert.equal(K.current(v), 8);
    assert.equal(states(v), 'done done done done done done done');
  });

  it('a range problem keeps step 2 open', () => {
    const v = view({ settings: { ...view().settings, rangeStart: '198.51.100.2', rangeEnd: '198.51.100.99', reservationsChecked: true }, problems: [{ code: 'self_in_range' }] });
    assert.equal(K.current(v), 2);
  });

  it('badge and state line', () => {
    assert.deepEqual(K.statusTag(view()), { tone: 'grey', key: 'gdh.tag.off' });
    assert.equal(K.statusTag(view({ settings: { stage: 'prepare' } })).key, 'gdh.tag.prepare');
    assert.equal(K.statusTag(view({ settings: { stage: 'on' }, status: { state: 'running', foreign: { alarm: false } } })).key, 'gdh.tag.running');
    assert.equal(K.statusTag(view({ settings: { stage: 'on' }, status: { state: 'running', foreign: { alarm: true } } })).key, 'gdh.tag.foreign');
    assert.equal(K.statusTag(view({ settings: { stage: 'on' }, status: { state: 'blocked_foreign' } })).tone, 'red');
    assert.equal(K.statusTag(view({ settings: { stage: 'on' }, status: { state: 'waiting_foreign' } })).tone, 'amber');
    assert.equal(K.stateLine(view({ settings: { stage: 'prepare' }, status: { service: 'ready', state: 'prepared', foreign: { seen: false } } })).key, 'gdh.state.prepared_unseen');
    assert.equal(K.stateLine(view({ settings: { stage: 'on' }, status: { service: 'stale', state: 'running' } })).key, 'gdh.state.service_stale');
    assert.equal(K.stateLine(view({ settings: { stage: 'on' }, status: { service: 'ready', problem: 'no_static' } })).key, 'gdh.problem.no_static');
  });

  it('exceptions field, guide order, hours', () => {
    assert.deepEqual(K.parseExcludes('198.51.100.150-198.51.100.159, 198.51.100.170'), [{ start: '198.51.100.150', end: '198.51.100.159' }, { start: '198.51.100.170', end: '198.51.100.170' }]);
    assert.deepEqual(K.parseExcludes(''), []);
    assert.equal(K.parseExcludes('198.51.100.1-x'), null);
    assert.equal(K.fmtExcludes([{ start: '198.51.100.150', end: '198.51.100.159' }, { start: '198.51.100.170', end: '198.51.100.170' }]), '198.51.100.150-198.51.100.159, 198.51.100.170');
    assert.deepEqual(K.guideOrder('rpi'), ['rpi', 'synology', 'linux', 'proxmox']);
    assert.deepEqual(K.guideOrder(null), ['synology', 'rpi', 'linux', 'proxmox']);
    assert.deepEqual(K.hours(72), { key: 'gdh.days', params: { n: 3 } });
    assert.deepEqual(K.hours(12), { key: 'gdh.hours', params: { n: 12 } });
  });
});

describe('gateway-dhcp.js: texts, safety, page', () => {
  it('every key the card and the kit use exists in German and English; gdh keys in the same order', () => {
    const js = read('public/js/gateway-dhcp.js') + read('public/js/gateway-dhcp-kit.js');
    const keys = new Set([...js.matchAll(/(?<!lines\()'(gdh\.[a-z0-9_.]*[a-z0-9])'(?!\s*\+)/g)].map((m) => m[1]));
    for (const s of K.STEPS) keys.add('gdh.step.' + s);
    for (const r of ['capable_ok', 'capable_no', 'platform_ok', 'platform_no', 'platform_untestable', 'platform_unknown', 'address_static', 'address_dhcp', 'address_dhcp_client', 'address_unknown',
      'service_ready', 'service_missing', 'service_stale', 'service_no_volume', 'net_ok', 'net_no', 'role_free', 'role_taken']) keys.add('gdh.ready.' + r);
    for (const s of ['off', 'idle', 'invalid', 'no_lan', 'guard_unavailable', 'prepared_seen', 'prepared_unseen', 'waiting_foreign', 'blocked_foreign', 'starting', 'running', 'running_foreign', 'failed', 'stopping', 'unknown', 'service_missing', 'service_stale', 'service_no_volume']) keys.add('gdh.state.' + s);
    for (const p of K.PLATFORMS) { keys.add(`gdh.static.${p}.title`); keys.add(`gdh.static.${p}.s1`); }
    for (const m of ['auto', 'router', 'custom']) keys.add('gdh.form.dns_' + m);
    for (const k of ['started', 'stopped', 'reconfigured', 'failed', 'invalid', 'foreign', 'foreign_clear', 'no_static', 'refused']) keys.add('gdh.log.' + k);
    const STATUS = require('../src/services/homeDhcp');
    assert.ok(STATUS.DhcpError);
    const missing = [...keys].filter((k) => !de[k] || !en[k]);
    assert.deepEqual(missing, []);
    const deK = Object.keys(de).filter((k) => k.startsWith('gdh.'));
    const enK = Object.keys(en).filter((k) => k.startsWith('gdh.'));
    assert.deepEqual(deK, enK);
    // every error code of the admin API has a text
    const route = read('src/routes/api/gatewayDhcp.js');
    const codes = [...route.match(/const STATUS = \{([\s\S]*?)\};/)[1].matchAll(/([a-z_]+):/g)].map((m) => m[1]).filter((c) => c !== 'not_found');
    assert.deepEqual(codes.filter((c) => !de['gdh.err.' + c] || !en['gdh.err.' + c]), []);
    // the notifications have their texts, none with an address
    for (const k of ['dhcp_foreign', 'dhcp_down', 'dhcp_ok', 'dhcp_no_static', 'dhcp_invalid', 'dhcp_started', 'dhcp_stopped']) assert.ok(de['push.type.' + k] && en['push.type.' + k], k);
    for (const k of ['dhcp_alarm', 'dhcp_warn', 'dhcp_state']) assert.ok(de['st.event.' + k] && en['st.event.' + k], k);
  });

  it('no innerHTML; the weak point and the fallback are always there; the page loads the scripts in order', () => {
    const js = read('public/js/gateway-dhcp.js');
    assert.doesNotMatch(js, /\.innerHTML|insertAdjacentHTML|\.outerHTML/);
    // the numbered guide lines exist (lines(prefix, n) keeps only existing keys)
    for (const k of ['gdh.back.s1', 'gdh.back.s5', 'gdh.router.off.g1', 'gdh.router.off.sp1', 'gdh.router.off.fb1', 'gdh.router.on.g1', 'gdh.router.on.sp1', 'gdh.router.on.fb1']) assert.ok(de[k] && en[k], k);
    assert.match(js, /gdh\.weak\.text/);
    assert.match(js, /\/dhcp\/stop/);
    const njk = read('templates/aurora/pages/gateways.njk');
    assert.match(njk, /gateway-platform\.js[\s\S]*gateway-dhcp-kit\.js[\s\S]*gateway-dhcp\.js[\s\S]*gateway-uplink\.js/);
    assert.match(njk, /data-prefixes="[^"]*\bgdh\. /);
    assert.match(read('public/js/gateway-uplink.js'), /DH\.card\(cur\.g\)/);
  });

  it('the handbook topic feat.dhcp points to chapter 9 in both languages', () => {
    const HB = require('../public/js/handbook');
    assert.ok(HB.url('feat.dhcp', 'de').endsWith('09-adressvergabe-dhcp.md'));
    assert.ok(HB.url('feat.dhcp', 'en').endsWith('09-address-assignment-dhcp.md'));
  });
});
