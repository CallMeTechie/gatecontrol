'use strict';

// Card „Haus-Failover“ (public/js/gateway-house.js, gateway-house-kit.js, docs/feature-house-failover.md): tag, member
// line, checklist, device list (guests hidden), the quick check of the router address, the fallback line; every text
// in German and English, every API error code with a text, no innerHTML, the page loads the scripts and the strings,
// the tab mounts the card, the handbook topic exists. Addresses from RFC 5737 only.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const K = require('../public/js/gateway-house-kit');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const de = JSON.parse(read('src/i18n/de.json'));
const en = JSON.parse(read('src/i18n/en.json'));

function view(o = {}) {
  return {
    capable: true, supported: true, me: 1,
    settings: { stage: 'off', vip: '', members: [], devices: [], allowGuests: false, limitMb: 2048, dayLimitMb: 300, rateKbit: 2048 },
    net: { subnet: '198.51.100.0/24', router: '198.51.100.1', range: { start: '198.51.100.100', end: '198.51.100.199' }, dhcpOn: true, primary: { id: 1, name: 'NAS eins' } },
    ready: { ok: false, problems: ['members_required', 'vip_required', 'devices_required'], members: [] },
    devices: [], candidates: [], status: null, drain: null,
    ...o,
  };
}

describe('gateway-house-kit', () => {
  it('tag: off, on, over LTE, nobody holds, two hold, fallback', () => {
    assert.equal(K.statusTag(view()).key, 'ghf.tag.off');
    const on = (st) => view({ settings: { ...view().settings, stage: 'on' }, status: st });
    assert.equal(K.statusTag(on({ holder: { id: 1 }, path: 'lan' })).key, 'ghf.tag.on');
    assert.deepEqual(K.statusTag(on({ holder: { id: 1 }, path: 'lte' })), { tone: 'amber', key: 'ghf.tag.lte' });
    assert.equal(K.statusTag(on({ holder: null })).key, 'ghf.tag.no_holder');
    assert.equal(K.statusTag(on({ holder: { id: 1 }, split: true })).tone, 'red');
    assert.equal(K.statusTag(view({ settings: { ...view().settings, stage: 'drain' } })).key, 'ghf.tag.drain');
  });

  it('member line: offline, update, problem, holds (LTE), ready, fault', () => {
    const m = (o) => K.memberLine({ online: true, capable: true, state: 'active', ...o });
    assert.equal(m({ online: false }).key, 'ghf.m.offline');
    assert.equal(m({ capable: false }).key, 'ghf.m.update');
    assert.equal(m({ state: 'unsupported' }).key, 'ghf.m.unsupported');
    assert.deepEqual(m({ state: 'error', problem: 'forward_off' }).params, { problem: 'forward_off' });
    assert.equal(m({ holds: true, path: 'lan' }).key, 'ghf.m.holds');
    assert.equal(m({ holds: true, path: 'lte' }).key, 'ghf.m.holds_lte');
    assert.equal(m({ role: 'backup' }).key, 'ghf.m.ready');
    assert.equal(m({ role: 'fault' }).tone, 'red');
  });

  it('checklist: DHCP, gateways (with the reason of the first one that cannot), address, devices, DNS filter', () => {
    const rows = K.checklist(view({ net: { ...view().net, dhcpOn: false }, ready: { ok: false, problems: ['dhcp_needed', 'member_not_ready', 'vip_in_range', 'dns_filter_needed'], members: [{ id: 2, name: 'Pi', ok: false, reasons: ['no_vip'] }] } }));
    assert.deepEqual(rows.map((r) => r.ok), [false, false, false, true, false]);
    assert.equal(rows[0].key, 'ghf.check.dhcp');
    assert.deepEqual([rows[1].key, rows[1].params.reason], ['ghf.check.member_bad', 'ghf.why.no_vip']);
    assert.equal(rows[2].key, 'ghf.err.vip_in_range');
    const ok = K.checklist(view({ ready: { ok: true, problems: [], members: [{ id: 1, ok: true, reasons: [] }] }, settings: { ...view().settings, devices: [{ mac: 'x' }] } }));
    assert.ok(ok.every((r) => r.ok));
  });

  it('devices: guests only when asked (or already chosen); hints', () => {
    const v = view({ devices: [{ mac: 'a', selected: false, guest: false }, { mac: 'b', guest: true, selected: false }, { mac: 'c', guest: true, selected: true }] });
    assert.deepEqual(K.deviceRows(v, false).map((d) => d.mac), ['a', 'c']);
    assert.deepEqual(K.deviceRows(v, true).map((d) => d.mac), ['a', 'b', 'c']);
    assert.equal(K.deviceHint({ guest: true }), 'ghf.dev.hint.guest');
    assert.equal(K.deviceHint({ hint: 'stream' }), 'ghf.dev.hint.stream');
    assert.equal(K.deviceHint({ suggested: true }), 'ghf.dev.hint.suggested');
    assert.equal(K.deviceHint({ selected: true }), 'ghf.dev.hint.ipv4');
  });

  it('router address quick check: format, network, edges, DHCP range, home router', () => {
    const v = view();
    assert.equal(K.vipCheck(v, ''), 'ghf.err.vip_required');
    assert.equal(K.vipCheck(v, '198.51.100'), 'ghf.err.vip_format');
    assert.equal(K.vipCheck(v, '192.0.2.10'), 'ghf.err.vip_outside');
    assert.equal(K.vipCheck(v, '198.51.100.255'), 'ghf.err.vip_outside');
    assert.equal(K.vipCheck(v, '198.51.100.150'), 'ghf.err.vip_in_range');
    assert.equal(K.vipCheck(v, '198.51.100.1'), 'ghf.err.vip_taken');
    assert.equal(K.vipCheck(v, '198.51.100.10'), null);
  });

  it('fallback line and bytes', () => {
    assert.equal(K.drainLine(view()), null);
    assert.deepEqual(K.drainLine(view({ drain: { renewed: 1, total: 3, until: '2026-12-12T10:00:00.000Z' } })).params, { n: 1, m: 3, until: '2026-12-12T10:00:00.000Z' });
    assert.equal(K.bytes(5 * 1024 * 1024), '5 MB');
    assert.equal(K.bytes(2048 * 1024 * 1024), '2 GB');
  });
});

describe('gateway-house-kit: load balancing (step 6)', () => {
  const on = (st, o = {}) => view({ settings: { ...view().settings, stage: 'on', vip: '198.51.100.10', vipB: '198.51.100.11', lb: 'on', ...o }, status: st });
  it('tag: off → none; distributed; one holds both; nobody holds B; two hold B; fallback', () => {
    assert.equal(K.lbTag(view()), null);
    assert.deepEqual(K.lbTag(on({ holder: { id: 1 }, holderB: { id: 2 } })), { tone: 'green', key: 'ghf.lb.tag.on' });
    assert.deepEqual(K.lbTag(on({ holder: { id: 2 }, holderB: { id: 2 } })), { tone: 'amber', key: 'ghf.lb.tag.one' });
    assert.equal(K.lbTag(on({ holder: { id: 1 }, holderB: null })).key, 'ghf.lb.tag.no_b');
    assert.equal(K.lbTag(on({ holder: { id: 1 }, holderB: { id: 2 }, splitB: true })).tone, 'red');
    assert.equal(K.lbTag(on({}, { lb: 'drain' })).key, 'ghf.lb.tag.drain');
  });
  it('member line per address (null: the step-5 line)', () => {
    assert.equal(K.lbMemberLine({ online: true, holds: false, holdsB: false }), null);
    assert.equal(K.lbMemberLine({ online: false, holds: true }), null);
    assert.equal(K.lbMemberLine({ online: true, holds: true, holdsB: false }).key, 'ghf.lb.m.a');
    assert.equal(K.lbMemberLine({ online: true, holdsB: true, path: 'lte' }).key, 'ghf.lb.m.b_lte');
    assert.deepEqual(K.lbMemberLine({ online: true, holds: true, holdsB: true }), { tone: 'amber', key: 'ghf.lb.m.both' });
  });
  it('checklist: house on, two gateways, address B', () => {
    const rows = K.lbChecklist(view({ lb: { ready: { ok: false, problems: ['house_needed', 'lb_two_gateways', 'vip_in_range'] }, capable: [{ id: 1 }] } }));
    assert.deepEqual(rows.map((r) => [r.ok, r.key]), [[false, 'ghf.lb.check.house'], [false, 'ghf.err.lb_two_gateways'], [false, 'ghf.err.vip_in_range']]);
    const ok = K.lbChecklist(view({ lb: { ready: { ok: true, problems: [] }, capable: [{ id: 1 }, { id: 2 }] } }));
    assert.ok(ok.every((r) => r.ok));
    assert.equal(ok[1].params.n, 2);
  });
  it('rows: the address per device; the unsaved local choice wins and is marked; counts', () => {
    const v = on({}, { devices: [{ mac: 'a', ip: '198.51.100.50', via: 'A' }, { mac: 'b', ip: '198.51.100.51', via: 'B' }, { mac: 'c', ip: '198.51.100.52' }] });
    const rows = K.lbRows(v, { c: 'B' });
    assert.deepEqual(rows.map((r) => [r.mac, r.via, r.changed]), [['a', 'A', false], ['b', 'B', false], ['c', 'B', true]]);
    assert.deepEqual(K.lbCount(rows), { A: 1, B: 2 });
  });
  it('address B: the same quick check as A, and never A', () => {
    const v = on({});
    assert.equal(K.vipBCheck(v, ''), 'ghf.err.vip_b_required');
    assert.equal(K.vipBCheck(v, '198.51.100.150'), 'ghf.err.vip_in_range');
    assert.equal(K.vipBCheck(v, '192.0.2.11'), 'ghf.err.vip_outside');
    assert.equal(K.vipBCheck(v, '198.51.100.10'), 'ghf.lb.err.same');
    assert.equal(K.vipBCheck(v, '198.51.100.11'), null);
  });
  it('fallback line', () => {
    assert.equal(K.lbDrainLine(view()), null);
    assert.deepEqual(K.lbDrainLine(view({ lb: { drain: { renewed: 1, total: 2, until: '2026-12-12T10:00:00.000Z' } } })).params, { n: 1, m: 2, until: '2026-12-12T10:00:00.000Z' });
  });
  it('the card: the switch, the per-device choice, the off dialog with the lease hint; the log names the address', () => {
    const js = read('public/js/gateway-house.js');
    assert.match(js, /\/house\/lb\/enable/);
    assert.match(js, /\/house\/lb\/disable/);
    assert.match(js, /data-house-via/);
    assert.match(de['ghf.lb.off.s2'], /Lease-Verlängerung/);
    assert.match(de['ghf.lb.not_faster'], /nicht schneller/);
    for (const k of ['title.router_vip', 'title.router_back', 'body.router_vip', 'body.router_back', 'body.volume_shared', 'fact.address']) assert.ok(de['push.house.' + k] && en['push.house.' + k], k);
    const U = require('../public/js/gateway-uplink-kit');
    assert.deepEqual(U.eventLine({ kind: 'house_role', data: { role: 'master', vip: 'B' } }).parts[1], { key: 'gwu.log.house_vip', params: { vip: 'B' } });
    assert.ok(de['gwu.log.house_vip'] && en['gwu.log.house_vip']);
  });
});

describe('gateway-house.js: texts, safety, page', () => {
  it('every key the card and the kit use exists in German and English; ghf keys in the same order', () => {
    const js = read('public/js/gateway-house.js') + read('public/js/gateway-house-kit.js');
    const keys = new Set([...js.matchAll(/'(ghf\.[a-z0-9_.]*[a-z0-9])'(?!\s*\+)/g)].map((m) => m[1]));
    for (const r of ['not_capable', 'no_routing', 'no_vip', 'no_static', 'no_uplink', 'no_net', 'other_net']) keys.add('ghf.why.' + r);
    for (const h of ['forward_set', 'no_conntrack', 'no_throttle', 'no_uplink']) keys.add('ghf.hint.' + h);
    for (const k of ['vip_outside', 'vip_in_range', 'vip_taken']) keys.add('ghf.err.' + k);
    const missing = [...keys].filter((k) => !de[k] || !en[k]);
    assert.deepEqual(missing, []);
    assert.deepEqual(Object.keys(de).filter((k) => k.startsWith('ghf.')), Object.keys(en).filter((k) => k.startsWith('ghf.')));
    // every error code of the admin API has a text
    const route = read('src/routes/api/gatewayHouse.js');
    const codes = [...route.match(/const STATUS = \{([\s\S]*?)\};/)[1].matchAll(/([a-z_]+):/g)].map((m) => m[1]).filter((c) => c !== 'not_found');
    assert.deepEqual(codes.filter((c) => !de['ghf.err.' + c] || !en['ghf.err.' + c]), []);
    // the notices and their rows have texts
    for (const k of ['house_lte', 'house_normal', 'house_router', 'house_volume']) assert.ok(de['push.type.' + k] && en['push.type.' + k], k);
    for (const k of ['house_state', 'house_router', 'house_volume']) assert.ok(de['st.event.' + k] && en['st.event.' + k], k);
    for (const k of ['title.lte', 'title.normal', 'title.router', 'title.volume_warn', 'title.volume_exhausted', 'body.lte', 'body.normal', 'body.router',
      'body.volume_warn_month', 'body.volume_warn_day', 'body.volume_exhausted_month', 'body.volume_exhausted_day']) assert.ok(de['push.house.' + k] && en['push.house.' + k], k);
    for (const k of ['house_role', 'house_path', 'house_volume']) assert.ok(de['gwu.log.kind.' + k] && en['gwu.log.kind.' + k], k);
  });

  it('no innerHTML; the fallback explains the lease renewal; page and tab', () => {
    const js = read('public/js/gateway-house.js');
    assert.doesNotMatch(js, /\.innerHTML|insertAdjacentHTML|\.outerHTML/);
    assert.match(js, /\/house\/disable/);
    assert.match(de['ghf.disable.s2'], /Lease-Verlängerung/);
    const njk = read('templates/aurora/pages/gateways.njk');
    assert.match(njk, /gateway-dhcp\.js[\s\S]*gateway-house-kit\.js[\s\S]*gateway-house\.js[\s\S]*gateway-uplink\.js/);
    assert.match(njk, /data-prefixes="[^"]*\bghf\. /);
    assert.match(read('src/routes/index.js'), /'ghf\.'/);
    assert.match(read('public/js/gateway-uplink.js'), /HF\.card\(cur\.g\)/);
    // a ticked checkbox never holds the redraw of the tab back (its state is in the caches); the DHCP assistant's
    // "Erledigt" follows its tick at once (the regression of gatewaydhcp in the long browser run)
    assert.match(read('public/js/gateway-uplink.js'), /checkbox\|radio/);
    assert.match(read('public/js/gateway-dhcp.js'), /start\.disabled = s\.stage !== 'prepare' \|\| !e\.routerOff/);
  });

  it('the handbook topic feat.house points to chapter 10 in both languages, and the chapters exist', () => {
    const HB = require('../public/js/handbook');
    assert.ok(HB.url('feat.house', 'de').endsWith('10-haus-failover.md'));
    assert.ok(HB.url('feat.house', 'en').endsWith('10-house-failover.md'));
    assert.ok(fs.existsSync(path.join(root, 'docs/handbuch/10-haus-failover.md')));
    assert.ok(fs.existsSync(path.join(root, 'docs/guide/10-house-failover.md')));
  });

  it('the log of the backup line names the house events', () => {
    const U = require('../public/js/gateway-uplink-kit');
    assert.equal(U.eventLine({ kind: 'house_path', data: { path: 'lte' } }).kindKey, 'gwu.log.kind.house_path');
    assert.equal(U.eventLine({ kind: 'house_role', data: { role: 'master' } }).parts[0].key, 'gwu.log.house_role.master');
  });
});
