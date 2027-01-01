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

describe('gateway-dhcp-kit: Ausfallschutz (step 4)', () => {
  const member = (o) => ({ id: 1, name: 'NAS eins', role: 'primary', online: true, active: true, state: 'hot-standby', pending: false, ...o });
  const ha = (o = {}) => view({ settings: { ...view().settings, stage: 'on' }, ha: { role: 'primary', configured: true, protected: false, members: [], candidates: [], ...o } });

  it('weak point: protected with both partners, "one left" when one is missing, the old warning without failover, a note on a member', () => {
    assert.equal(K.weakNote(view()), 'weak');
    assert.equal(K.weakNote(ha({ protected: true })), 'protected');
    assert.equal(K.weakNote(ha({ protected: false })), 'one_left');
    assert.equal(K.weakNote(view({ ha: { role: 'standby', configured: true } })), 'member');
    assert.equal(K.weakNote(view({ ha: { role: 'primary', configured: false } })), 'weak');
  });

  it('member line: answers / receives every lease / copy / took over / syncing / pending with reason / offline / split', () => {
    assert.equal(K.haMemberLine(member()).key, 'gdh.ha.m.answers');
    assert.equal(K.haMemberLine(member({ role: 'standby' })).key, 'gdh.ha.m.standby');
    assert.equal(K.haMemberLine(member({ role: 'backup', state: 'backup' })).key, 'gdh.ha.m.backup');
    assert.deepEqual(K.haMemberLine(member({ role: 'standby', state: 'partner-down' })), { tone: 'amber', key: 'gdh.ha.m.partner_down', params: {} });
    assert.equal(K.haMemberLine(member({ state: 'syncing' })).key, 'gdh.ha.m.syncing');
    assert.equal(K.haMemberLine(member({ pending: true, why: 'service_update' })).key, 'gdh.ha.m.pending_service_update');
    assert.equal(K.haMemberLine(member({ pending: true, why: 'nonsense' })).key, 'gdh.ha.m.pending_server');
    assert.equal(K.haMemberLine(member({ online: false })).tone, 'red');
    assert.equal(K.haMemberLine(member({ split: true })).key, 'gdh.ha.m.split');
    assert.equal(K.haMemberLine(member({ state: 'terminated' })).key, 'gdh.ha.m.terminated');
  });

  it('sync line and notices: "Adressvergabe übernommen von …", "Abgleich gestört", both gone', () => {
    assert.equal(K.haSyncLine(view()).key, 'gdh.ha.sync.off');
    const ok = K.haSyncLine(ha({ sync: { state: 'ok', at: '2026-12-11T01:00:00.000Z', contactAgeS: 2, skewS: -0.24 } }));
    assert.deepEqual([ok.tone, ok.key, ok.params.age, ok.params.skew], ['green', 'gdh.ha.sync.ok', '2', '0,2 s']);
    assert.equal(K.haSyncLine(ha({ sync: { state: 'partner_down' } })).tone, 'amber');
    const n = K.haNotices(ha({ members: [member({ online: false, state: 'hot-standby' }), member({ id: 2, name: 'NAS zwei', role: 'standby', state: 'partner-down' })] }));
    assert.deepEqual(n.map((x) => x.key), ['gdh.ha.n.takeover']);
    assert.deepEqual(n[0].params, { name: 'NAS zwei', partner: 'NAS eins' });
    assert.deepEqual(K.haNotices(ha({ members: [member({ trouble: 'tls' })] })).map((x) => x.key), ['gdh.ha.n.trouble_tls']);
    assert.deepEqual(K.haNotices(ha({ members: [member({ split: true })], backup: { canActivate: true } })).map((x) => x.key), ['gdh.ha.n.trouble_split', 'gdh.ha.n.both_gone']);
    assert.deepEqual(K.haNotices(view()), []);
  });

  it('options: suitable gateways selectable, the others with their reason; the current partner stays selected', () => {
    const v = ha({ members: [member(), member({ id: 7, role: 'standby' })], candidates: [{ id: 7, name: 'NAS zwei', ok: false, reasons: ['no_service'] }, { id: 9, name: 'Pi', ok: false, reasons: ['no_static'] }, { id: 11, name: 'Mini', ok: true, reasons: [] }] });
    assert.deepEqual(K.haOptions(v, 'standby').map((o) => [o.id, o.ok, o.selected, o.reasonKey]), [[7, true, true, 'gdh.ha.why.no_service'], [9, false, false, 'gdh.ha.why.no_static'], [11, true, false, null]]);
    assert.equal(K.skew(null), '—');
    assert.equal(K.skew(42.4), '42 s');
  });

  it('every key the failover can produce exists in German and English', () => {
    const keys = [];
    ['offline', 'split', 'terminated', 'answers', 'standby', 'backup', 'partner_down', 'syncing', 'ready', 'waiting', 'unknown',
      'pending_cert_unknown', 'pending_peer_cert', 'pending_no_hook', 'pending_no_volume', 'pending_server', 'pending_service_update'].forEach((k) => keys.push('gdh.ha.m.' + k));
    ['off', 'ok', 'syncing', 'pending', 'partner_down', 'broken', 'unknown'].forEach((k) => keys.push('gdh.ha.sync.' + k));
    ['takeover', 'alone', 'trouble_tls', 'trouble_clock', 'trouble_terminated', 'trouble_split', 'trouble_other', 'both_gone', 'swapped'].forEach((k) => keys.push('gdh.ha.n.' + k));
    ['ok', 'partners_online', 'too_soon', 'backup_offline'].forEach((k) => keys.push('gdh.ha.backup.why_' + k));
    ['primary', 'standby', 'backup'].forEach((k) => keys.push('gdh.ha.role.' + k));
    ['standby', 'backup'].forEach((k) => keys.push('gdh.ha.member_' + k));
    const dhcp = require('../src/services/homeDhcp');
    assert.equal(dhcp.HA_PORT, 8647);
    ['ha_not_in_home', 'ha_same', 'ha_not_capable', 'ha_platform', 'no_static', 'no_service', 'no_net', 'ha_other_net', 'ha_self_in_range', 'ha_self_reserved', 'role_taken', 'other'].forEach((k) => keys.push('gdh.ha.why.' + k));
    ['ha_state', 'ha_trouble', 'ha_ok', 'ha_split', 'ha_split_clear'].forEach((k) => keys.push('gdh.log.' + k));
    ['dhcp_ha_takeover', 'dhcp_ha_back', 'dhcp_ha_trouble', 'dhcp_ha_ok', 'dhcp_ha_backup'].forEach((k) => keys.push('push.type.' + k));
    ['tls', 'clock', 'terminated', 'split', 'channel', 'other'].forEach((k) => keys.push('push.dhcp.body.ha_trouble_' + k));
    ['ha_takeover', 'ha_back', 'ha_trouble', 'ha_ok', 'ha_backup'].forEach((k) => keys.push('push.dhcp.title.' + k));
    keys.push('st.event.dhcp_ha');
    assert.deepEqual(keys.filter((k) => !de[k] || !en[k]), []);
    // never an address in the push texts of the failover
    assert.ok(keys.filter((k) => k.startsWith('push.')).every((k) => !/\d+\.\d+\.\d+\.\d+/.test(de[k] + en[k])));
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
    for (const k of ['pending_', 'why.', 'sync.', 'n.trouble_', 'backup.why_', 'role.', 'member_']) keys.delete('gdh.ha.' + k.replace(/[._]$/, ''));
    const missing = [...keys].filter((k) => !de[k] || !en[k]);
    assert.deepEqual(missing, []);
    const deK = Object.keys(de).filter((k) => k.startsWith('gdh.'));
    const enK = Object.keys(en).filter((k) => k.startsWith('gdh.'));
    assert.deepEqual(deK, enK);
    // every error code of the admin API has a text
    const codes = Object.keys(require('../src/services/homeDhcp').HTTP_STATUS).filter((c) => c !== 'not_found');
    assert.ok(codes.length > 30);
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

describe('a reservation for an address another device has', () => {
  it('names it; a reservation that was there already does not count', () => {
    const view = { settings: { reservations: [{ mac: 'a', ip: '192.0.2.5' }] }, leases: { list: [{ ip: '192.0.2.5', mac: 'x' }, { ip: '192.0.2.6', mac: 'y', name: 'Kamera' }, { ip: '192.0.2.7', mac: 'z', expires: '2020-01-01T00:00:00Z' }] } };
    assert.deepEqual(K.usedByOthers(view, [{ mac: 'a', ip: '192.0.2.5' }, { mac: 'b', ip: '192.0.2.6' }, { mac: 'y', ip: '192.0.2.6' }, { mac: 'c', ip: '192.0.2.7' }]), [{ ip: '192.0.2.6', name: 'Kamera' }]);
  });
});

describe('two gateways hand out addresses: what is said before one of them stops', () => {
  const view = (more) => ({ twice: [{ id: 2, name: 'pi-dachboden', online: true }], settings: { reservations: [] }, ha: { members: [] }, ...more });
  const keys = (v) => K.twiceLines(v, 'pi-keller').map((x) => x.key);
  it('only what is true there', () => {
    assert.deepEqual(keys(view()), ['gdh.twice.then']);
    assert.deepEqual(keys(view({ settings: { reservations: [{}] } })), ['gdh.twice.then', 'gdh.twice.fixed_one']);
    assert.deepEqual(keys(view({ settings: { reservations: [{}, {}] }, ha: { members: [{ role: 'primary', name: 'pi-keller' }, { role: 'standby', name: 'nas' }] } })), ['gdh.twice.then', 'gdh.twice.fixed', 'gdh.twice.partners']);
  });
  it('the other one cannot be reached: perhaps nobody does it then', () => {
    assert.deepEqual(keys(view({ twice: [{ id: 2, name: 'a', online: false }] })), ['gdh.twice.then', 'gdh.twice.offline']);
    assert.deepEqual(keys(view({ twice: [{ id: 2, name: 'a', online: false }, { id: 3, name: 'b', online: true }] })), ['gdh.twice.then_more']);
  });
  it('the other one reports a fault, or this one is offline itself', () => {
    const other = (x) => view({ twice: [{ id: 2, name: 'a', online: true, ...x }] });
    assert.deepEqual(keys(other({ trouble: true })), ['gdh.twice.then', 'gdh.twice.trouble']);
    assert.deepEqual(keys({ ...other({}), online: false }), ['gdh.twice.then', 'gdh.twice.me_offline']);
  });
  it('every sentence is there in both languages', () => {
    for (const k of ['me_offline', 'trouble', 'disabled', 'sent_later', 'title', 'title_more', 'text', 'text_more', 'here', 'to', 'ask', 'then', 'then_more', 'fixed', 'fixed_one', 'partners', 'offline', 'ok', 'sent']) assert.ok(de['gdh.twice.' + k] && en['gdh.twice.' + k], k);
  });
});
