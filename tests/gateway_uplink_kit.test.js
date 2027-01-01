'use strict';

// Tab "Notleitung" (docs/feature-uplink-failover.md): the pure rules of public/js/gateway-uplink-kit.js —
// badges of the list and the tab, state rows, the test line, the volume, "Was dieses Gateway kann", the
// log lines, the strip of a home network on the backup line, the settings form — and the static contract of
// the view (tab after "Internet", scripts on the page, no innerHTML, addresses only in the settings fields).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const K = require('../public/js/gateway-uplink-kit');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const MB = 1024 * 1024;

describe('gateway uplink kit: badges', () => {
  it('list badge per state; null while switched off', () => {
    assert.equal(K.listBadge(null), null);
    assert.deepEqual(K.listBadge({ state: 'backup' }), { tone: 'amber', key: 'gwp.card.uplink_backup', hint: 'gwp.card.uplink_backup_hint', dot: true });
    assert.equal(K.listBadge({ state: 'backup', exhausted: true }).hint, 'gwp.card.uplink_backup_exhausted_hint');
    assert.equal(K.listBadge({ state: 'ready' }).key, 'gwp.card.uplink_ready');
    assert.equal(K.listBadge({ state: 'ready' }).tone, 'green');
    assert.equal(K.listBadge({ state: 'down' }).tone, 'red');
    assert.equal(K.listBadge({ state: 'unsupported' }).tone, 'amber');
    assert.equal(K.listBadge({ state: 'unknown' }).tone, 'grey');
  });
  it('tab badge only while switched on', () => {
    assert.equal(K.tabBadge(null), null);
    assert.equal(K.tabBadge({ settings: { enabled: false }, badge: { state: 'ready' } }), null);
    assert.deepEqual(K.tabBadge({ settings: { enabled: true }, badge: { state: 'backup' } }), { tone: 'amber', key: 'gwu.tab.backup' });
    assert.deepEqual(K.tabBadge({ settings: { enabled: true }, badge: { state: 'ready' } }), { tone: 'green', key: 'gwu.tab.ready' });
  });
});

describe('gateway uplink kit: state, router, test, volume', () => {
  it('state rows', () => {
    assert.equal(K.stateRow({ settings: { enabled: false } }).key, 'gwu.state.off');
    assert.equal(K.stateRow({ settings: { enabled: true }, badge: { state: 'backup' }, status: { unstable: true } }).key, 'gwu.state.backup_unstable');
    assert.equal(K.stateRow({ settings: { enabled: true }, badge: { state: 'backup' }, status: { exhausted: true } }).key, 'gwu.state.backup_exhausted');
    assert.equal(K.stateRow({ settings: { enabled: true }, badge: { state: 'ready' } }).tone, 'green');
    assert.equal(K.stateRow({ settings: { enabled: true }, badge: { state: 'down' } }).key, 'gwu.state.down');
  });
  it('router and test lines from the last test', () => {
    assert.equal(K.routerRow({}).key, 'gwu.router.unknown');
    assert.equal(K.routerRow({ backup: { lastTestAt: 1, lastTestOk: true } }).key, 'gwu.router.answers');
    assert.equal(K.routerRow({ backup: { lastTestAt: 1, lastTestOk: false, reason: 'router' } }).key, 'gwu.router.silent');
    assert.equal(K.routerRow({ backup: { lastTestAt: 1, lastTestOk: false, reason: 'server' } }).key, 'gwu.router.answers_server_not');
    assert.deepEqual(K.testRow({ backup: { lastTestAt: 5, lastTestOk: true, lastTestMs: 410 } }), { key: 'gwu.test.ok', params: { at: 5, ms: 410 } });
    assert.deepEqual(K.testRow({ backup: { lastTestAt: 5, lastTestOk: false, reason: 'router' } }).params.reason, { key: 'gwu.reason_backup.router' });
    assert.equal(K.testRow({}).key, 'gwu.test.never');
  });
  it('volume "12 MB von 500 MB" with a warning from 80 %; without limit', () => {
    const v = K.volume({ bytes: { month: 12 * MB }, limitBytes: 500 * MB }, 'de');
    assert.deepEqual(v.params, { used: '12 MB', limit: '500 MB' });
    assert.equal(v.pct, 2);
    assert.equal(v.warn, false);
    assert.equal(K.volume({ bytes: { month: 410 * MB }, limitBytes: 500 * MB }, 'de').warn, true);
    assert.equal(K.volume({ bytes: { month: 3 * MB }, limitBytes: 0 }, 'de').key, 'gwu.volume.no_limit');
    assert.equal(K.fmtBytes(1.46 * 1024 * MB, 'de'), '1,5 GB');
    assert.equal(K.fmtBytes(2.5 * MB, 'en'), '2.5 MB');
  });
});

describe('gateway uplink kit: capabilities, log, strip, form', () => {
  it('"Was dieses Gateway kann": ok, too old, the reason of the self-test, the later steps', () => {
    assert.deepEqual(K.capRows({ capable: true, supported: true, platform: { ok: true, counter: 'iptables' } }).map((r) => [r.ok, r.key]),
      [[true, 'gwu.cap.uplink'], [true, 'gwu.cap.counter_full'], [null, 'gwu.cap.later']]);
    assert.equal(K.capRows({ capable: false, supported: false, minGateway: '1.54.0' })[0].key, 'gwu.cap.uplink_old');
    const no = K.capRows({ capable: false, supported: true, platform: { ok: false, reason: 'no_policy_routing' } })[0];
    assert.deepEqual(no.params.reason, { key: 'gwu.reason.no_policy_routing' });
    assert.equal(K.reasonKey('evil<script>'), 'gwu.reason.unknown');
  });
  it('log lines', () => {
    assert.equal(K.eventLine({ kind: 'failover', data: { cause: 'router' } }).parts[0].key, 'gwu.cause.router');
    const r = K.eventLine({ kind: 'restored', data: { durationMs: 46 * 60000, bytes: 112 * MB, unstable: true } });
    assert.deepEqual(r.parts.map((p) => p.key), ['gwu.log.duration', 'gwu.log.used', 'gwu.log.was_unstable']);
    assert.equal(r.tone, 'green');
    assert.equal(K.eventLine({ kind: 'volume', data: { level: 'exhausted' } }).tone, 'red');
    assert.equal(K.eventLine({ kind: 'test', data: { ok: false, reason: 'server' } }).parts[1].key, 'gwu.reason_backup.server');
    assert.equal(K.eventLine({ kind: 'weird' }).kindKey, 'gwu.log.kind.other');
  });
  it('strips: one per home network on the backup line, earliest times, count', () => {
    const s = K.strips([
      { peer_id: 1, name: 'A', uplink: { state: 'backup', home: 1, lostAt: 200, since: 230 } },
      { peer_id: 2, name: 'B', uplink: { state: 'backup', home: 1, lostAt: 190, since: 240 } },
      { peer_id: 3, name: 'C', uplink: { state: 'ready', home: 1 } },
      { peer_id: 4, name: 'D', uplink: null },
    ]);
    assert.deepEqual(s, [{ home: '1', lostAt: 190, since: 230, n: 2, names: ['A', 'B'] }]);
    assert.deepEqual(K.strips([]), []);
  });
  it('form: router, prefix, own address in the network, interval, limit', () => {
    const ok = { router: '192.0.2.1', prefix: 24, address: '', testIntervalMin: 30, limitMb: 500 };
    assert.equal(K.checkForm(ok), null);
    assert.equal(K.checkForm({ ...ok, router: 'x' }).field, 'router');
    assert.equal(K.checkForm({ ...ok, prefix: 31 }).field, 'prefix');
    assert.equal(K.checkForm({ ...ok, address: '198.51.100.2' }).key, 'gwu.form.err_address_net');
    assert.equal(K.checkForm({ ...ok, address: '192.0.2.1' }).key, 'gwu.form.err_address_net');
    assert.equal(K.checkForm({ ...ok, address: '192.0.2.250' }), null);
    assert.equal(K.checkForm({ ...ok, testIntervalMin: 2 }).field, 'testIntervalMin');
    assert.equal(K.checkForm({ ...ok, limitMb: -1 }).field, 'limitMb');
  });
});

describe('gateway uplink view: static contract', () => {
  const view = read('public/js/gateway-uplink.js');
  it('the tab "lte" after "Internet", on the page, in the tab bar and the routing', () => {
    const EK = require('../public/js/gateway-edge-kit');
    assert.equal(EK.TABS.indexOf('lte'), EK.TABS.indexOf('inet') + 1);
    const page = read('templates/aurora/pages/gateways.njk');
    assert.ok(page.indexOf('/js/gateway-uplink-kit.js') > 0 && page.indexOf('/js/gateway-uplink-kit.js') < page.indexOf('/js/gateways.js'));
    assert.ok(page.includes('/js/gateway-uplink.js'));
    const edge = read('public/js/gateway-edge.js');
    assert.match(edge, /tab === 'lte' && window\.GCGatewayUplink/);
    assert.match(edge, /which === 'lte'/);
    assert.ok(read('src/routes/index.js').includes("'gwu.'"));
  });
  it('no innerHTML; the addresses are shown in the settings card only', () => {
    assert.ok(!/\.innerHTML\s*=|insertAdjacentHTML/.test(view));
    const i = view.indexOf('function settingsCard');
    const j = view.indexOf('// ═══ Card "Heimnetz"');
    assert.ok(i > 0 && j > i);
    const outside = view.slice(0, i) + view.slice(j);
    // outside the settings card the router is only asked whether it is set (switch), the address never
    assert.ok(!/\.address\b/.test(outside), 'no address outside the settings');
    assert.deepEqual([...outside.matchAll(/settings\.router/g)].length, 1);
  });
  it('every key the kit and the view use exists in de and en', () => {
    const de = require('../src/i18n/de.json');
    const en = require('../src/i18n/en.json');
    const keys = new Set();
    for (const src of [view, read('public/js/gateway-uplink-kit.js')]) for (const m of src.matchAll(/'((?:gwu|gwp\.card\.uplink|gwp\.uplink)\.[a-z0-9_.]+)'/g)) keys.add(m[1]);
    for (const k of keys) {
      if (/\.$/.test(k)) continue; // prefixes like 'gwu.err.'
      assert.ok(de[k] != null, 'de ' + k);
      assert.ok(en[k] != null, 'en ' + k);
    }
    for (const r of ['no_ip_tool', 'no_permission', 'no_policy_routing', 'no_lan', 'no_tunnel', 'not_tested', 'unknown']) assert.ok(de['gwu.reason.' + r] && en['gwu.reason.' + r], r);
    for (const r of ['router', 'server', 'lost', 'error']) assert.ok(de['gwu.reason_backup.' + r] && en['gwu.reason_backup.' + r], r);
    for (const k of K.EVENT_KINDS.concat('other')) assert.ok(de['gwu.log.kind.' + k] && en['gwu.log.kind.' + k], k);
  });
});

describe('a lower limit on the backup line', () => {
  it('says when the tunnel would pause at once', () => {
    const view = { settings: { limitMb: 500 }, status: { active: 'backup', bytes: { month: 400 * 1048576 } } };
    assert.deepEqual(K.usedUp(view, 300), { used: 400 * 1048576, now: true });
    for (const mb of [0, 401, 500]) assert.equal(K.usedUp(view, mb), null, String(mb));
    assert.equal(K.usedUp({ ...view, settings: { limitMb: 100 } }, 50), null, 'it pauses already');
    assert.equal(K.usedUp({ ...view, status: { ...view.status, active: 'lan' } }, 300).now, false, 'as soon as the line is needed');
  });
});
