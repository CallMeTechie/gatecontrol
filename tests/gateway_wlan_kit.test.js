'use strict';

// Gateway tab "WLAN-Wächter" (Hausalarm): the pure rules of public/js/gateway-wlan-kit.js, the badge
// "WLAN-Wache" of the fleet card (gateway-pool-kit.js wlanBadge) and the static contract of the views:
// every text in German and English with the same placeholders, no innerHTML, the tab is wired.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const K = require('../public/js/gateway-wlan-kit');
const PK = require('../public/js/gateway-pool-kit');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const de = JSON.parse(read('src/i18n/de.json'));
const en = JSON.parse(read('src/i18n/en.json'));

describe('gateway-wlan-kit', () => {
  it('state tags', () => {
    assert.deepEqual(K.levelTag('high'), { tone: 'red', key: 'gwl.level.high' });
    assert.deepEqual(K.levelTag('medium'), { tone: 'amber', key: 'gwl.level.medium' });
    assert.deepEqual(K.levelTag('quiet'), { tone: 'green', key: 'gwl.level.quiet' });
  });

  it('the line under a device: vendor, MAC address (a private one can change), learning day', () => {
    assert.deepEqual(K.metaLine({ name: 'Ring Einfahrt', vendor: 'Ring', mac: 'aa:bb:cc:00:00:11', learnDay: 1 }, 7), [
      { text: 'Ring' }, { mac: 'aa:bb:cc:00:00:11' }, { key: 'gwl.dev.learn_day', params: { d: 1, n: 7 } }]);
    assert.deepEqual(K.metaLine({ name: null, vendor: 'Ring', mac: 'aa:bb:cc:00:00:12', randomMac: true }, 7), [
      { mac: 'aa:bb:cc:00:00:12' }, { key: 'gwl.dev.random', params: {} }]);
    assert.deepEqual(K.metaLine({}, 7), []);
    assert.match(de['gwl.dev.random'], /kann sich ändern/);
    assert.match(en['gwl.dev.random'], /may change/);
  });

  it('device rows: gone, learning with dropouts, the long tolerance, unwatched has no tag', () => {
    assert.equal(K.deviceTag({ watched: false, state: 'up' }), null);
    assert.equal(K.deviceTag({ watched: true, state: 'down', since: 'x' }).tone, 'red');
    assert.deepEqual(K.deviceTag({ watched: true, state: 'up', learning: true, dropouts: 2 }), { tone: 'amber', key: 'gwl.dev.learning_n', params: { n: 2 } });
    assert.equal(K.deviceTag({ watched: true, state: 'up', learning: true, dropouts: 1 }).key, 'gwl.dev.learning_one');
    assert.equal(K.deviceTag({ watched: true, state: 'up', longTolerance: true }).key, 'gwl.dev.up_long');
    assert.equal(K.deviceTag({ watched: true, state: 'up' }).key, 'gwl.dev.up');
    assert.equal(K.deviceTag({ watched: true, learning: true }).key, 'gwl.dev.learning');
  });

  it('"Alarm ab" offers 2, 3 and all — only what the watched devices allow', () => {
    assert.deepEqual(K.minDownChoices(4), [2, 3, 'all']);
    assert.deepEqual(K.minDownChoices(3), [2, 'all']);
    assert.deepEqual(K.minDownChoices(2), ['all']);
    assert.deepEqual(K.minDownChoices(0), ['all']);
  });

  it('the device list for PUT: tick, untick, tolerance', () => {
    const list = [{ mac: 'aa:bb:cc:00:00:11', tolerance: 'auto' }];
    assert.deepEqual(K.withDevice(list, 'aa:bb:cc:00:00:12', true), [{ mac: 'aa:bb:cc:00:00:11', tolerance: 'auto' }, { mac: 'aa:bb:cc:00:00:12', tolerance: 'auto' }]);
    assert.deepEqual(K.withDevice(list, 'aa:bb:cc:00:00:11', true, 'long'), [{ mac: 'aa:bb:cc:00:00:11', tolerance: 'long' }]);
    assert.deepEqual(K.withDevice(list, 'aa:bb:cc:00:00:11', false), []);
    assert.deepEqual(list, [{ mac: 'aa:bb:cc:00:00:11', tolerance: 'auto' }], 'the input stays as it was');
  });

  it('log lines', () => {
    const a = K.eventLine({ kind: 'alarm', level: 'medium', at: '2026-12-08T18:00:54Z', end_at: null, data: { ever: [{ name: 'Kamera Einfahrt' }], watched: 4, maxDown: 3, routerDown: true, cause: 'router_or_power' } });
    assert.equal(a.kindKey, 'gwl.kind.outage');
    assert.equal(a.levelTone, 'amber');
    assert.deepEqual(a.parts.map((p) => p.key), ['gwl.ev.of', 'gwl.ev.gone', 'gwl.ev.router_down', 'gwl.cause.router_or_power', 'gwl.ev.running']);
    assert.equal(K.eventLine({ kind: 'alarm', level: 'high', data: { deauth: { frames: 412, broadcast: 380 }, ever: [{ name: 'x' }] } }).kindKey, 'gwl.kind.attack');
    const dev = K.eventLine({ kind: 'device', level: 'info', at: '2026-12-05T22:40:13Z', end_at: '2026-12-05T22:44:13Z', data: { name: 'Kamera Haustür' } });
    assert.deepEqual(dev.parts[1], { key: 'gwl.ev.for', params: { dur: { key: 'gwl.dur.ms', params: { m: 4, s: 0 } } } });
    assert.equal(K.eventLine({ kind: 'clear', level: 'ok', data: { duration_ms: 110000 } }).levelTone, 'green');
    assert.deepEqual(K.duration(110000), { key: 'gwl.dur.ms', params: { m: 1, s: 50 } });
    assert.deepEqual(K.duration(3 * 3600 * 1000 + 60000), { key: 'gwl.dur.hm', params: { h: 3, m: 1 } });
  });

  it('tab badge: alarm, armed, nothing while off', () => {
    assert.equal(K.badge(null), null);
    assert.equal(K.badge({ settings: { enabled: false }, state: { level: 'quiet' } }), null);
    assert.deepEqual(K.badge({ settings: { enabled: true }, state: { level: 'quiet' } }), { tone: 'green', key: 'gwl.badge.armed' });
    assert.deepEqual(K.badge({ settings: { enabled: true }, state: { level: 'high' } }), { tone: 'red', key: 'gwl.badge.alarm' });
  });
});

describe('radio sensor (stage 2) on the page', () => {
  it('the stick: chip, band, monitor mode, then interface, driver, watchdog — no address', () => {
    const s = K.sensorStick({ state: 'ready', chip: 'MT7601U', bands: '2.4', monitor: true, iface: 'wlan1', driver: 'kernel', driverName: 'mt7601u', since: '2026-12-02T10:00:00Z' });
    assert.deepEqual(s.lead.map((p) => p.key), ['gwl.sensor.stick', 'gwl.sensor.chip', 'gwl.sensor.bands_24', 'gwl.sensor.monitor_yes']);
    assert.deepEqual(s.meta.map((p) => p.key), ['gwl.sensor.iface', 'gwl.sensor.driver_in', 'gwl.sensor.watchdog', 'gwl.sensor.since']);
    const bad = K.sensorStick({ state: 'unsuitable', chip: 'RTL8811AU', bands: '2.4+5', monitor: false, driver: 'external', driverName: '88xxau' });
    assert.deepEqual(bad.lead.map((p) => p.key).slice(2), ['gwl.sensor.bands_both', 'gwl.sensor.no_monitor']);
    assert.equal(bad.meta.find((p) => /driver/.test(p.key)).key, 'gwl.sensor.driver_out');
  });

  it('a network by name and band; hidden; cameras; signal with a real minus', () => {
    const l = K.networkLine({ key: '2.4|Heimnetz', ssid: 'Heimnetz', band: '2.4', channels: [1, 6], rssi: -48, devices: 3 });
    assert.deepEqual(l.name, { key: 'gwl.sensor.net_name', params: { name: 'Heimnetz' } });
    assert.deepEqual(l.meta.map((p) => p.key), ['gwl.sensor.bands_24', 'gwl.sensor.net_channel', 'gwl.sensor.net_rssi']);
    assert.equal(l.meta[1].params.ch, '1, 6');
    assert.equal(l.meta[2].params.dbm, '\u221248');
    assert.deepEqual(l.devices, { key: 'gwl.sensor.net_dev_n', params: { n: 3 } });
    assert.equal(K.networkLine({ band: '5', devices: 0 }).name.key, 'gwl.sensor.net_hidden');
    assert.equal(K.networkLine({ band: '5', devices: 1 }).devices.key, 'gwl.sensor.net_dev_one');
  });

  it('channel choices, sensitivity text, choosing networks', () => {
    assert.deepEqual(K.channelChoices({ channel: 6, settings: { channel: 'follow' } }).map((c) => [c.value, c.key]), [['follow', 'gwl.sensor.ch_follow'], ['6', 'gwl.sensor.ch_fixed']]);
    assert.deepEqual(K.channelChoices({ channel: null, settings: { channel: 'follow' } }).map((c) => c.value), ['follow'], 'fixed only with a known channel');
    assert.deepEqual(K.channelChoices({ channel: 1, settings: { channel: 11 } }).map((c) => c.value), ['follow', '11']);
    assert.deepEqual(K.sensitivityText('medium').params, { level: { key: 'gwl.sensor.sens.medium' }, frames: 20, bcast: 5 });
    assert.equal(K.sensitivityText('high').params.frames, 8);
    assert.equal(K.sensitivityText('quatsch').params.frames, 20);
    const nets = [{ key: 'a', selected: true }, { key: 'b', selected: false }];
    assert.deepEqual(K.withNetwork(nets, 'b', true), ['a', 'b']);
    assert.deepEqual(K.withNetwork(nets, 'a', false), [], 'none left = automatic');
    for (const v of K.SENSITIVITIES) assert.ok(de['gwl.sensor.sens.' + v] && en['gwl.sensor.sens.' + v], v);
    assert.equal(de['gwl.sensor.state.off'], 'aus');
  });

  it('the page never prints a BSSID: the sensor part works with keys (name and band)', () => {
    const src = read('public/js/gateway-wlan.js');
    assert.doesNotMatch(src, /\.bssid\b/);
    assert.match(src, /networks: keys\.length \? keys : 'auto'/);
  });
});

describe('badge "WLAN-Wache" of the fleet card', () => {
  it('red / green / grey from wlan_guard; no badge without the capability', () => {
    assert.equal(PK.wlanBadge(null), null);
    assert.equal(PK.wlanBadge({ state: 'other' }), null);
    assert.deepEqual(PK.wlanBadge({ state: 'alarm' }), { tone: 'red', key: 'gwp.card.wlan_guard', hint: 'gwp.card.wlan_guard_alarm' });
    assert.deepEqual(PK.wlanBadge({ state: 'sensor' }), { tone: 'green', key: 'gwp.card.wlan_guard', hint: 'gwp.card.wlan_guard_sensor' });
    assert.deepEqual(PK.wlanBadge({ state: 'watch' }), { tone: 'grey', key: 'gwp.card.wlan_guard', hint: 'gwp.card.wlan_guard_watch' });
    assert.equal(de['gwp.card.wlan_guard'], 'WLAN-Wache');
    assert.equal(en['gwp.card.wlan_guard'], 'Wi-Fi guard');
    assert.match(read('public/js/gateways.js'), /PK\.wlanBadge\(g\.wlan_guard\)/);
  });

  it('the check in "Zustand" and the row in "Heimnetz im Blick"', () => {
    const base = { health: { telemetry: {}, config_hash: 'x' } };
    const find = (g) => PK.healthChecks({ ...base, ...g }, { status: 'online' }).find((c) => /wlan/.test(c.key));
    assert.equal(find({}), undefined);
    assert.equal(find({ wlan_guard: { state: 'watch', armed: false } }), undefined, 'not armed: no check');
    assert.deepEqual(find({ wlan_guard: { state: 'sensor', armed: true, watched: 3, sensor: 'ready' } }), { tone: 'ok', key: 'gwp.state.wlan_sensor', params: { n: 3 }, link: 'wlan' });
    assert.equal(find({ wlan_guard: { state: 'watch', armed: true, watched: 3, sensor: 'none' } }).key, 'gwp.state.wlan_watch');
    assert.equal(find({ wlan_guard: { state: 'alarm', armed: true } }).tone, 'bad');
    assert.equal(PK.groupOf('wlan'), 'home');
    assert.deepEqual(PK.FEATURE_GROUPS.find((g) => g.key === 'home').features, ['netwatch', 'presence', 'wlan', 'lan']);
    assert.ok(PK.featureStates({ features: {}, wlan: { supported: true, enabled: true } }).some((x) => x.key === 'wlan' && x.on));
    assert.match(read('public/js/gateway-net.js'), /rows\.set\('wlan', wlanRow\)/);
    assert.match(read('public/js/gateway-wlan.js'), /'data-feature': 'wlan'/);
    assert.match(read('public/js/gateways.js'), /gw-wlan-head/, 'the badge in the head of the detail page');
    assert.match(read('public/js/gateway-radio.js'), /data-radio-wlan-stick/, 'the stick row in the tab "Funk"');
    assert.ok(de['gwp.fname.wlan'] && en['gwp.fname.wlan']);
    for (const k of ['gwp.state.wlan_alarm', 'gwp.state.wlan_sensor', 'gwp.state.wlan_watch', 'gwr.stick.wlan', 'gwr.stick.wlan_note']) assert.ok(de[k] && en[k], k);
  });

  it('the tab "WLAN-Wächter" is off while the guard is off', () => {
    assert.equal(PK.tabOff({ features: { wlanguard: { enabled: false } } }, 'wlan'), true);
    assert.equal(PK.tabOff({ features: { wlanguard: { enabled: true } } }, 'wlan'), false);
    assert.equal(PK.tabOff({ features: { wlanguard: { enabled: false, sensor: { enabled: true } } } }, 'wlan'), false, 'the radio sensor alone');
  });
});

describe('static contract', () => {
  it('every gwl.* and push.wlan.* string in German and English with the same placeholders', () => {
    const keys = Object.keys(de).filter((k) => /^(gwl\.|push\.wlan\.|gwp\.card\.wlan_guard)/.test(k)).sort();
    assert.deepEqual(keys, Object.keys(en).filter((k) => /^(gwl\.|push\.wlan\.|gwp\.card\.wlan_guard)/.test(k)).sort());
    const ph = (s) => (String(s).match(/\{\{\w+\}\}/g) || []).sort().join(',');
    for (const k of keys) assert.equal(ph(de[k]), ph(en[k]), k);
  });

  it('every key the tab and the kit use exists', () => {
    const src = read('public/js/gateway-wlan.js') + read('public/js/gateway-wlan-kit.js');
    const used = new Set((src.match(/'gwl\.[a-z0-9_.]+'/g) || []).map((s) => s.slice(1, -1)).filter((k) => !k.endsWith('.')));
    for (const k of used) assert.ok(de[k] !== undefined && en[k] !== undefined, k);
    for (const f of K.FILTERS) assert.ok(de['gwl.log.f.' + f], f);
    for (const tol of K.TOLERANCES) assert.ok(de['gwl.tol.' + tol], tol);
    for (const st of ['none', 'unsuitable', 'off', 'down', 'ready']) assert.ok(de['gwl.sensor.state.' + st] && en['gwl.sensor.state.' + st], st);
    assert.match(de['gwl.sensor.recommend'], /MT7601U/);
  });

  it('each device row prints its MAC address with "Kopieren" and has "Umbenennen" (the netwatch name)', () => {
    const js = read('public/js/gateway-wlan.js');
    assert.match(js, /h\('code', \{ class: 'gwe-mono gwl-mac', 'data-wlan-mac': p\.mac, text: p\.mac \}\), ' ', U\.copyBtn\(\(\) => p\.mac/);
    assert.match(js, /actBtn\(t\('gwl\.dev\.rename'\), 'gwl-rn-' \+ dev\.mac/);
    assert.match(js, /U\.api\('PUT', url\(id, '\/wlan\/devices\/' \+ encodeURIComponent\(dev\.mac\) \+ '\/name'\), \{ name \}\)/);
    assert.match(js, /maxLength: 80/, 'the length of the network watch');
    assert.match(js, /'data-wlan-match'/);
    assert.match(read('public/js/gateway-edge.js'), /const ui = \{[^}]*\bcopyBtn\b/);
    assert.match(de['gwl.watch.match_hint'], /MAC-Adresse/);
    assert.match(en['gwl.watch.match_hint'], /MAC address/);
  });

  it('no innerHTML; the scripts are loaded in order and the tab is wired', () => {
    for (const f of ['public/js/gateway-wlan.js', 'public/js/gateway-wlan-kit.js']) assert.doesNotMatch(read(f), /\.innerHTML|\.outerHTML|insertAdjacentHTML/, f);
    const tpl = read('templates/aurora/pages/gateways.njk');
    const order = ['gateway-edge.js', 'gateway-wlan-kit.js', 'gateway-wlan.js', 'gateways.js'].map((f) => tpl.indexOf('/js/' + f));
    assert.ok(order.every((x, i) => x > 0 && (i === 0 || x > order[i - 1])), order.join(','));
    assert.match(read('public/js/gateway-edge.js'), /window\.GCGatewayWlan\.mount\(box, g, tab/);
    assert.equal(de['gwe.tabs.wlan'], 'WLAN-Wächter');
  });
});
