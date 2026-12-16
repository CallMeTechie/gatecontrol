'use strict';

// Gateways › detail › tab "Funk" (public/js/gateway-radio.js, phase 3c step 2)
// and the row "Funk (Zigbee, Bluetooth, Thread)" in "Geräte im Heimnetz".
//
// No mocks: the seeded gateway "e2e-gw-home" gets a known gateway token and
// reports like a real gateway — first as 1.24.0 without the capability
// `radio` ("Gateway zu alt – ab 1.25.0"), then as 1.25.0 with a ConBee II
// (deCONZ running, 14 devices, a device just paired), a ZBT-1 (Thread: "kommt
// später") and built-in Bluetooth. Bluetooth is switched on with a real PUT,
// the gateway reports two sensors, one is taken over with a name ("Übernehmen")
// and then shows its values. Light/dark, 390 px without sideways scroll.
// Then the follow-ups as a gateway with the capability radio-stacks: "zigbee2mqtt" chosen with
// a real click (MQTT off → "Edge und MQTT einschalten", a real PUT), the
// devices it reports, Thread switched on with the border router running
// (network data, IPv6 hint, Matter readiness), an encrypted Bluetooth sensor
// taken over together with its key (the config pull names only the stand, the
// gateway gets the key from /radio/ble/keys).
// Then the sticks set by hand: locked with the version hint on a gateway without
// radio-stick-assign, then per stick "Automatisch (Standard) / Zigbee / Thread /
// nicht verwenden" with real changes (the config pull carries features.radio.sticks),
// an unplugged chosen stick ("nicht eingesteckt", zigbee2mqtt "Stick fehlt"), and
// back to automatic.
// Then the firmware of the radio module and Touchlink (capabilities radio-firmware, radio-touchlink):
// an older gateway says "ab Gateway 1.62.0"; a newer one with an offered firmware shows the row
// "Firmware-Update verfügbar", the badge "Zigbee-Update" in the gateway list and both buttons; the
// confirm dialog (facts, about 2 minutes, backup, the box to tick) — sent for real, the stub gateway
// does not answer; with the home alarm armed the dialog is locked; a running job shows its steps
// ("Fenster schließen ist gefahrlos"), a finished one its result (channel/network, devices back,
// backup download), a failed one the hint; Touchlink: preparing, the search (no answer → message).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function withDb(fn) {
  const file = process.env.GC_DB_PATH || path.join(process.env.GC_DATA_DIR || '.', 'gatecontrol.db');
  if (!fs.existsSync(file)) return null;
  const Database = require('better-sqlite3');
  const db = new Database(file);
  try { db.pragma('busy_timeout = 5000'); return fn(db); } finally { db.close(); }
}

const CAPS = ['netwatch', 'inetq', 'presence', 'ups', 'dns', 'cache', 'storage', 'timezone', 'print'];

function radioTel(now, ble) {
  return {
    enabled: true,
    sticks: [{ kind: 'zigbee', model: 'ConBee II', bus: 'usb', tty: 'ttyACM0', deconz: true }, { kind: 'multi', model: 'Home Assistant Connect ZBT-1', bus: 'usb', tty: 'ttyUSB0', deconz: false },
      { kind: 'bluetooth', model: null, bus: 'builtin', tty: 'hci0', deconz: false }],
    zigbee: { mode: 'auto', want: true, service: 'managed', state: 'running', model: 'ConBee II', device: 'ttyACM0', firmware: '0x26780700', channel: 15, devices: 14, permitUntil: null,
      recent: [{ mac: '00:15:8d:00:0a:0b:0c:0d', type: 'sensor', name: 'Temperature 9', model: 'Aqara Temperatursensor', manufacturer: 'LUMI', at: new Date(now).toISOString() }], error: null },
    ble: { enabled: !!ble, state: ble ? 'running' : 'off', mode: ble ? 'legacy' : null, adapter: { name: 'hci0', bus: 'builtin', model: null }, sensors: ble ? 2 : 0, lastAt: null, error: null },
    thread: { sticks: 1, models: ['Home Assistant Connect ZBT-1'], otbr: false },
  };
}

module.exports = (ctx) => {
  const { BASE, FIXTURES, step, shot, api, loadFresh } = ctx;
  const until = (page, fn, arg, ms = 12000) => page.waitForFunction(fn, arg, { timeout: ms }).then(() => true).catch(() => false);
  const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  const theme = async (page, mode) => {
    await page.evaluate((m) => { try { localStorage.setItem('gc-theme-mode', m); } catch (_) { /* ignore */ } document.documentElement.setAttribute('data-theme', m); }, mode);
    await page.waitForTimeout(150);
  };
  const goTab = async (page, id, tab) => {
    await page.evaluate(([i, tb]) => { location.hash = '#gw/' + i + '/' + tb; }, [id, tab]);
    return until(page, (tb) => { const b = document.getElementById('gwe-tab-' + tb); return b && b.getAttribute('aria-selected') === 'true' && !document.querySelector('#gwe-tabpanel .gwe-loading'); }, tab);
  };
  const fresh = (page) => page.evaluate(() => {
    for (const k of ['GCGatewayHome', 'GCGatewayNet']) {
      const c = window[k] && window[k]._cache;
      if (c) Object.keys(c).forEach((x) => { Object.keys(c[x]).forEach((y) => delete c[x][y]); });
    }
    const r = window.GCGatewayRadio && window.GCGatewayRadio._cache;
    if (r) Object.keys(r).forEach((x) => delete r[x]);
  });
  const view = async (page, name, height) => {
    const vp = page.viewportSize();
    await page.setViewportSize({ width: vp.width, height: height || 1500 });
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(200);
    await shot(page, name, false);
    await page.setViewportSize(vp);
  };
  const row = '.gwn-features [data-feature="radio"]';

  return {
    async gatewayradio(page) {
      const GW = FIXTURES.gateways.home;
      const ping = await page.request.fetch(BASE + '/api/v1/ping');
      if (ping.status() !== 200) await ctx.login(page);
      await page.setViewportSize({ width: 1440, height: 1000 });

      const token = 'gc_gw_' + crypto.randomBytes(32).toString('hex');
      const hash = 'sha256:' + crypto.createHash('sha256').update(token).digest('hex');
      const old = withDb((db) => {
        db.prepare("UPDATE peers SET enabled = 1 WHERE id = ? AND peer_type = 'gateway'").run(GW);
        const r = db.prepare('SELECT api_token_hash, last_health, last_seen_at, first_seen_at, alive FROM gateway_meta WHERE peer_id = ?').get(GW);
        const f = db.prepare('SELECT settings FROM gateway_features WHERE peer_id = ?').get(GW);
        db.prepare('UPDATE gateway_meta SET api_token_hash = ? WHERE peer_id = ?').run(hash, GW);
        db.prepare('DELETE FROM gateway_ble_sensors WHERE peer_id = ?').run(GW);
        db.prepare('DELETE FROM gateway_zigbee_devices WHERE peer_id = ?').run(GW);
        const e = db.prepare('SELECT edge_enabled, mqtt_enabled FROM gateway_edge WHERE peer_id = ?').get(GW);
        return r ? { ...r, features: f ? f.settings : null, edge: e || null } : null;
      });
      step('radio: seeded gateway prepared with a known token', !!(old && old.api_token_hash));
      const gw = async (p, body) => (await page.request.fetch(BASE + '/api/v1/gateway' + p, { method: 'POST', data: body, headers: { Authorization: 'Bearer ' + token } })).status();
      const heartbeat = (version, caps, radio) => gw('/heartbeat', { uptime_s: 3600, telemetry: {
        gateway_version: version, node_version: 'v20.19.0', cpu_cores: 4, mem_total: 4 * 1024 ** 3, mem_used: 1024 ** 3,
        hardware: { model: 'Raspberry Pi 4 Model B Rev 1.4', cpu_cores: 4, mem_total: 4 * 1024 ** 3, storage: { total: 64e9, free: 40e9 }, radios: [], platform: 'rpi-image', image_version: version },
        lan_ip: '192.168.1.23', default_gateway_ip: '192.168.1.1', state_dir_writable: true, capabilities: caps,
        features: radio ? { radio } : {},
      } });
      await page.goto(BASE + '/gateways');
      const lang0 = await page.evaluate(() => document.documentElement.lang || 'en');
      const langSet = await api(page, 'POST', '/api/v1/settings/language', { language: 'de' });
      step('radio: page in German for the run', langSet.status === 200, 'status ' + langSet.status);
      try {
        // ── an older gateway: no capability `radio` ──
        step('radio: heartbeat of a 1.24.0 gateway (no capability radio)', await heartbeat('1.24.0', CAPS, null) === 200);
        await loadFresh(page, `${BASE}/gateways#gw/${GW}/features`);
        await theme(page, 'dark');
        await goTab(page, GW, 'features');
        step('radio: the row "Funk (Zigbee, Bluetooth, Thread)" in "Geräte im Heimnetz", after "Drucken & Scannen", "Kameras" and "Lokale KI"', await until(page, () => {
          const g = document.querySelector('[data-fgroup="devices"]');
          if (!g) return false;
          const keys = [...g.querySelectorAll('[data-feature]')].map((x) => x.getAttribute('data-feature'));
          // phase 3c, step 4: the row "Kameras" sits between printing and the local AI, „Videos umwandeln“ after it
          const prev = ['transcode', 'cameras', 'print'].find((k) => keys.indexOf(k) >= 0);
          return keys.indexOf('radio') === keys.indexOf('ai') + 1 && keys.indexOf('ai') === keys.indexOf(prev) + 1 && /Funk \(Zigbee, Bluetooth, Thread\)/.test(g.textContent)
            && !document.querySelector('[data-fgroup="ext"] [data-feature="zigbee"]');
        }));
        step('radio: too old → "Gateway zu alt – ab 1.25.0", switch disabled', await page.evaluate((sel) => {
          const r = document.querySelector(sel);
          const sw = r && r.querySelector('[role="switch"]');
          const hint = r && r.querySelector('[data-radio-old]');
          return !!sw && sw.disabled && !!hint && /Gateway zu alt – ab 1\.25\.0/.test(hint.textContent);
        }, row));
        step('radio: the row links to the handbook inside the app (chapter 5, "Funk")', await page.evaluate((sel) => {
          const a = document.querySelector(sel + ' a[data-guide="feat.radio"]');
          return !!a && /\/gateways#gw\/\d+\/handbook\/funk-zigbee-bluetooth-thread$/.test(a.href) && a.target === '_blank';
        }, row));
        step('radio: the tab "Funk" sits between "Zwischenspeicher" and "WLAN-Wächter"', await page.evaluate(() => {
          const ids = [...document.querySelectorAll('.gwe-tabs [data-tab]')].map((b) => b.getAttribute('data-tab'));
          return ids.indexOf('radio') === ids.indexOf('cache') + 1 && ids.indexOf('wlan') === ids.indexOf('radio') + 1
            && /Funk/.test(document.getElementById('gwe-tab-radio').textContent);
        }));
        await goTab(page, GW, 'radio');
        step('radio: tab of an old gateway says what it needs', await until(page, () => /Funk braucht Gateway 1\.25\.0/.test(document.getElementById('gwe-tabpanel').textContent)));

        // ── 1.25.0 with radio: ConBee running, ZBT-1, built-in Bluetooth ──
        step('radio: heartbeat of a 1.25.0 gateway with radio', await heartbeat('1.25.0', [...CAPS, 'radio'], radioTel(Date.now(), false)) === 200);
        await fresh(page);
        await page.reload();
        await goTab(page, GW, 'radio');
        step('radio: Zigbee "läuft · 14 Geräte", ConBee II (USB) · Firmware · Kanal 15, Anlernen', await until(page, () => {
          const c = document.querySelector('[data-radio="zigbee"]');
          if (!c) return false;
          const st = c.querySelector('[data-radio-state]');
          return st && st.getAttribute('data-radio-state') === 'running' && /läuft · 14 Geräte/.test(st.textContent)
            && /ConBee II \(USB\) · Firmware 26780700 · Kanal 15/.test(c.textContent) && /Anlernen starten/.test(c.textContent)
            && c.querySelector('[role="switch"]').getAttribute('aria-checked') === 'true';
        }, null, 20000));
        step('radio: the device just paired, with the way to Smart Home', await page.evaluate(() => {
          const r = document.querySelector('[data-radio-recent="00:15:8d:00:0a:0b:0c:0d"]');
          return !!r && /neu/.test(r.textContent) && /Aqara Temperatursensor/.test(r.textContent) && /gerade eben angelernt/.test(r.textContent) && !!r.querySelector('a, button');
        }));
        step('radio: Thread on a 1.25.0 gateway: "Gateway-Update nötig" with the ZBT-1', await page.evaluate(() => {
          const c = document.querySelector('[data-radio="thread"]');
          return !!c && /Gateway-Update nötig/.test(c.textContent) && /Home Assistant Connect ZBT-1/.test(c.textContent) && /nach 1\.31\.0/.test(c.textContent);
        }));
        step('radio: zigbee2mqtt needs a newer gateway (choice disabled, hint)', await page.evaluate(() => {
          const b = document.querySelector('[data-radio="zigbee"] [data-stack="zigbee2mqtt"]');
          return !!b && b.disabled && !!document.querySelector('[data-radio-stack-old]');
        }));
        // Bluetooth on (real PUT)
        await page.click('[data-radio="ble"] [role="switch"]');
        step('radio: Bluetooth switched on (real PUT)', await until(page, () => {
          const sw = document.querySelector('[data-radio="ble"] [role="switch"]');
          return sw && sw.getAttribute('aria-checked') === 'true';
        }));
        const cfg = await (await page.request.fetch(BASE + '/api/v1/gateway/config', { headers: { Authorization: 'Bearer ' + token } })).json();
        step('radio: the config pull carries features.radio', !!(cfg.features && cfg.features.radio && cfg.features.radio.ble === true && cfg.features.radio.zigbee === null));
        const now = Date.now();
        step('radio: heartbeat with Bluetooth running', await heartbeat('1.25.0', [...CAPS, 'radio'], radioTel(now, true)) === 200);
        step('radio: the gateway reports two Bluetooth sensors', await gw('/radio/ble', { scannedAt: new Date(now).toISOString(), adapter: { name: 'hci0', bus: 'builtin' }, sensors: [
          { mac: '7C:C6:B6:00:11:22', format: 'bthome', encrypted: false, name: 'SBHT-003C', values: { battery: 100, humidity: 71, temperature: 14.2 }, rssi: -60, firstSeen: new Date(now - 600000).toISOString(), seenAt: new Date(now).toISOString() },
          { mac: 'A4:C1:38:11:22:33', format: 'pvvx', encrypted: false, name: null, values: { temperature: 8.9, humidity: 64, battery: 82 }, rssi: -75, firstSeen: new Date(now - 120000).toISOString(), seenAt: new Date(now).toISOString() },
        ] }) === 200);
        await fresh(page);
        await page.reload();
        await goTab(page, GW, 'radio');
        step('radio: unknown sensors with "Übernehmen"', await until(page, () => {
          const r = document.querySelector('[data-radio-sensor="A4:C1:38:11:22:33"]');
          return !!r && /unbekannt · A4:C1:38:…/.test(r.textContent) && /sendet seit 2 Min\./.test(r.textContent) && /Übernehmen/.test(r.textContent);
        }, null, 20000));
        await page.click('[data-radio-sensor="A4:C1:38:11:22:33"] button');
        await page.fill('#gwr-sname', 'Gartenhaus');
        await page.click('[data-fk="gwr-sname-ok"]');
        step('radio: taken over → name, values "8,9 °C · 64 %", "Batterie 82 %"', await until(page, () => {
          const r = document.querySelector('[data-radio-sensor="A4:C1:38:11:22:33"]');
          return !!r && /Gartenhaus/.test(r.textContent) && /8,9 °C · 64 %/.test(r.textContent) && /Batterie 82 %/.test(r.textContent) && !/Übernehmen/.test(r.textContent);
        }, null, 20000));
        step('radio: Bluetooth "1 Sensor", eingebaut im Pi', await page.evaluate(() => {
          const c = document.querySelector('[data-radio="ble"]');
          return !!c && /1 Sensor/.test(c.querySelector('[data-radio-state]').textContent) && /eingebaut im Pi · hört nur zu/.test(c.textContent);
        }));
        step('radio: the tab badge says what is new', await until(page, () => /neu/.test((document.querySelector('#gwe-tab-radio .gwe-tab-badge') || {}).textContent || '')));
        await view(page, 'gwradio-dark');
        await theme(page, 'light');
        await view(page, 'gwradio-light');
        await page.setViewportSize({ width: 390, height: 900 });
        await page.waitForTimeout(400);
        const o = await overflow(page);
        step('radio: 390 px, tab Funk: no sideways scroll', o <= 0, 'overflow ' + o);
        await view(page, 'gwradio-390-light', 2600);
        await page.setViewportSize({ width: 1440, height: 1000 });
        // the row in "Funktionen": found sticks, on, memory
        await goTab(page, GW, 'features');
        step('radio: the row names the sticks, is on and shows the memory', await until(page, (sel) => {
          const r = document.querySelector(sel);
          const f = r && r.querySelector('[data-radio-found]');
          return !!f && /ConBee II \(USB\)/.test(f.textContent) && r.querySelector('[role="switch"]').getAttribute('aria-checked') === 'true' && !!r.querySelector('.gwn-fr-mem');
        }, row));
        await view(page, 'gwradio-features-light');
        await theme(page, 'dark');

        // ── follow-ups: a gateway with radio-stacks (zigbee2mqtt, Thread, keys) ──
        const NEW = '1.32.0';
        const z2mTel = (state, extra = {}) => ({
          ...radioTel(Date.now(), true),
          stack: 'zigbee2mqtt',
          sticks: [{ kind: 'multi', model: 'Sonoff ZBDongle-E', bus: 'usb', tty: 'ttyACM1', deconz: false, z2m: 'ember', thread: true, use: state === 'off' ? null : 'zigbee2mqtt' },
            { kind: 'multi', model: 'Home Assistant Connect ZBT-1', bus: 'usb', tty: 'ttyUSB0', deconz: false, z2m: 'ember', thread: true, use: extra.thread ? 'thread' : null },
            { kind: 'bluetooth', model: null, bus: 'builtin', tty: 'hci0', deconz: false, z2m: null, thread: false, use: null }],
          zigbee: { stack: 'zigbee2mqtt', mode: 'off', want: false, service: 'managed', state: 'off', recent: [], error: null },
          zigbee2mqtt: { want: true, service: 'managed', state, broker: state === 'mqtt_off' ? 'mqtt_off' : 'ok', model: 'Sonoff ZBDongle-E', device: 'ttyACM1', adapter: 'ember',
            version: '2.14.2', firmware: '7.4.4.0', channel: 15, devices: state === 'running' ? 3 : null, permitUntil: null, recent: [], error: null },
          thread: extra.thread
            ? { sticks: 2, models: ['Sonoff ZBDongle-E', 'Home Assistant Connect ZBT-1'], otbr: true, want: true, service: 'managed', state: 'running', role: 'leader', model: 'Home Assistant Connect ZBT-1',
              device: 'ttyUSB0', infra: 'eth0', network: { name: 'GateControl', channel: 25, panId: 4660, extPanId: 'dead00beef00cafe' }, routers: 1, forwarding: false, error: null }
            : { sticks: 2, models: ['Sonoff ZBDongle-E', 'Home Assistant Connect ZBT-1'], otbr: false, want: false, service: 'missing', state: 'off', role: null, network: null, error: null },
        });
        step('radio: heartbeat of a gateway with the capability radio-stacks', await heartbeat(NEW, [...CAPS, 'radio', 'radio-stacks'], z2mTel('off')) === 200);
        await fresh(page);
        await page.reload();
        await goTab(page, GW, 'radio');
        step('radio: the Zigbee service can be chosen: deCONZ | zigbee2mqtt', await until(page, () => {
          const b = document.querySelector('[data-radio="zigbee"] [data-stack="zigbee2mqtt"]');
          return !!b && !b.disabled && document.querySelector('[data-radio="zigbee"] [data-stack="deconz"]').getAttribute('aria-pressed') === 'true';
        }, null, 20000));
        step('radio: the stick list says what fits ("passt zu zigbee2mqtt", one stick one radio)', await page.evaluate(() => {
          const l = document.querySelector('[data-radio-sticks]');
          return !!l && /Sonoff ZBDongle-E \(USB\)/.test(l.textContent) && /passt zu zigbee2mqtt/.test(l.textContent) && /Ein Stick bedient immer nur einen Funk/.test(l.parentNode.textContent);
        }));
        await page.click('[data-radio="zigbee"] [data-stack="zigbee2mqtt"]');
        step('radio: zigbee2mqtt chosen (real PUT) → config pull with stack', await until(page, () => {
          const b = document.querySelector('[data-radio="zigbee"] [data-stack="zigbee2mqtt"]');
          return !!b && b.getAttribute('aria-pressed') === 'true';
        }, null, 15000) && (await (await page.request.fetch(BASE + '/api/v1/gateway/config', { headers: { Authorization: 'Bearer ' + token } })).json()).features.radio.stack === 'zigbee2mqtt');
        step('radio: heartbeat: zigbee2mqtt waits for MQTT', await heartbeat(NEW, [...CAPS, 'radio', 'radio-stacks'], z2mTel('mqtt_off')) === 200);
        await fresh(page);
        await page.reload();
        await goTab(page, GW, 'radio');
        step('radio: "MQTT aus" with "Edge und MQTT einschalten"', await until(page, () => {
          const c = document.querySelector('[data-radio="zigbee"]');
          return !!c && c.querySelector('[data-radio-state]').getAttribute('data-radio-state') === 'mqtt_off' && !!c.querySelector('[data-radio-mqtt-off]') && /Edge und MQTT einschalten/.test(c.textContent);
        }, null, 20000));
        await page.click('[data-fk="gwr-mqtt-on"]');
        const edgeOn = await until(page, () => !document.querySelector('[data-radio-mqtt-off]') || /eingeschaltet/.test(document.body.textContent), null, 15000);
        const es = withDb((db) => db.prepare('SELECT edge_enabled, mqtt_enabled FROM gateway_edge WHERE peer_id = ?').get(GW));
        step('radio: edge and MQTT switched on (real PUT)', edgeOn && !!es && es.edge_enabled === 1 && es.mqtt_enabled === 1, JSON.stringify(es));
        // zigbee2mqtt runs, reports its devices; Thread switched on and running
        step('radio: heartbeat: zigbee2mqtt running', await heartbeat(NEW, [...CAPS, 'radio', 'radio-stacks'], z2mTel('running')) === 200);
        const seen = new Date().toISOString();
        step('radio: the gateway reports its zigbee2mqtt devices', await gw('/radio/zigbee', { stack: 'zigbee2mqtt', devices: [
          { ieee: '00:17:88:01:0b:2c:3d:4e', name: 'Wohnzimmer Decke', model: '9290012573A', vendor: 'Philips', kind: 'light', caps: { bri: true, ct: true, color: 'xy' }, values: { on: true, bri: 50 }, type: 'router', supported: true, interview: 'done', seenAt: seen },
          { ieee: '00:0d:6f:ff:fe:1a:2b:3c', name: 'Steckdose Kaffee', model: 'E1603', vendor: 'IKEA', kind: 'plug', caps: {}, values: { on: false }, type: 'router', supported: true, interview: 'done', seenAt: seen },
          { ieee: '00:15:8d:00:01:a2:b3:c4', name: 'Bad Klima', model: 'WSDCGQ11LM', vendor: 'Aqara', kind: 'sensor', caps: { battery: true }, values: { temperature: 21.4, humidity: 55, battery: 100 }, type: 'end_device', power: 'Battery', supported: true, interview: 'done', seenAt: seen },
        ] }) === 200);
        await fresh(page);
        await page.reload();
        await goTab(page, GW, 'radio');
        step('radio: zigbee2mqtt "läuft · 3 Geräte", the devices with values and "Entfernen"', await until(page, () => {
          const c = document.querySelector('[data-radio="zigbee"]');
          if (!c) return false;
          const st = c.querySelector('[data-radio-state]');
          const bulb = c.querySelector('[data-radio-device="00:17:88:01:0b:2c:3d:4e"]');
          const klima = c.querySelector('[data-radio-device="00:15:8d:00:01:a2:b3:c4"]');
          return st.getAttribute('data-radio-state') === 'running' && /läuft · 3 Geräte/.test(st.textContent) && /zigbee2mqtt 2\.14\.2/.test(c.textContent)
            && !!bulb && /Wohnzimmer Decke/.test(bulb.textContent) && /an 50 %/.test(bulb.textContent) && /Entfernen/.test(bulb.textContent)
            && !!klima && /21,4 °C · 55 %/.test(klima.textContent) && /Anlernen starten/.test(c.textContent);
        }, null, 20000));
        await page.click('[data-radio="thread"] [role="switch"]');
        step('radio: Thread switched on (real PUT)', await until(page, () => {
          const sw = document.querySelector('[data-radio="thread"] [role="switch"]');
          return sw && sw.getAttribute('aria-checked') === 'true';
        }, null, 15000));
        const cfg2 = await (await page.request.fetch(BASE + '/api/v1/gateway/config', { headers: { Authorization: 'Bearer ' + token } })).json();
        step('radio: the config pull carries thread', cfg2.features.radio.thread === true, JSON.stringify(cfg2.features.radio));
        step('radio: heartbeat: border router running', await heartbeat(NEW, [...CAPS, 'radio', 'radio-stacks'], z2mTel('running', { thread: true })) === 200);
        // an encrypted Bluetooth sensor (BTHome with key)
        const n2 = Date.now();
        step('radio: the gateway reports an encrypted sensor without a key', await gw('/radio/ble', { scannedAt: new Date(n2).toISOString(), adapter: { name: 'hci0', bus: 'builtin' }, sensors: [
          { mac: '54:48:E6:8F:80:A5', format: 'bthome', encrypted: true, keyState: 'no_key', name: 'SBHT-003C', values: {}, rssi: -60, firstSeen: new Date(n2 - 300000).toISOString(), seenAt: new Date(n2).toISOString() },
        ] }) === 200);
        await fresh(page);
        await page.reload();
        await goTab(page, GW, 'radio');
        step('radio: Thread "läuft · Leader", network data, IPv6 hint, Matter not ready yet', await until(page, () => {
          const c = document.querySelector('[data-radio="thread"]');
          return !!c && /läuft · Leader/.test(c.querySelector('[data-radio-state]').textContent) && /Netz „GateControl“ · Kanal 25 · PAN 0x1234/.test(c.textContent)
            && !!c.querySelector('[data-radio-forwarding]') && c.querySelector('[data-radio-matter]').getAttribute('data-radio-matter') === 'not_ready' && /Datensatz anzeigen/.test(c.textContent);
        }, null, 20000));
        step('radio: the encrypted sensor says "verschlüsselt – Schlüssel fehlt"', await page.evaluate(() => {
          const r = document.querySelector('[data-radio-sensor="54:48:E6:8F:80:A5"]');
          return !!r && /verschlüsselt – Schlüssel fehlt/.test(r.textContent);
        }));
        await page.click('[data-radio-sensor="54:48:E6:8F:80:A5"] button');
        await page.fill('#gwr-sname', 'Bad oben');
        await page.fill('#gwr-skey', 'zu kurz');
        await page.click('[data-fk="gwr-sname-ok"]');
        const refused = await until(page, () => /Der Schlüssel hat 32 Zeichen/.test(document.body.textContent));
        step('radio: a key that is no key is refused in the dialog', refused, refused ? '' : await page.evaluate(() => JSON.stringify({ errs: [...document.querySelectorAll('.gwe-err')].map((e) => [e.hidden, e.textContent]), keys: document.querySelectorAll('#gwr-skey').length, oks: document.querySelectorAll('[data-fk="gwr-sname-ok"]').length })));
        await page.fill('#gwr-skey', '23:1D:39:C1:D7:CC:1A:B1:AE:E2:24:CD:09:6D:B9:32');
        await page.click('[data-fk="gwr-sname-ok"]');
        step('radio: taken over with the key → "Schlüssel gespeichert – wartet auf das nächste Paket"', await until(page, () => {
          const r = document.querySelector('[data-radio-sensor="54:48:E6:8F:80:A5"]');
          return !!r && /Bad oben/.test(r.textContent) && /Schlüssel gespeichert/.test(r.textContent) && /Schlüssel ändern/.test(r.textContent);
        }, null, 20000));
        const cfg3 = await (await page.request.fetch(BASE + '/api/v1/gateway/config', { headers: { Authorization: 'Bearer ' + token } })).json();
        const keys = await (await page.request.fetch(BASE + '/api/v1/gateway/radio/ble/keys', { headers: { Authorization: 'Bearer ' + token } })).json();
        step('radio: config pull names only the stand; the gateway gets the key separately', /^[0-9a-f]{32}$/.test(cfg3.features.radio.bleKeys || '') && !/231d39c1/.test(JSON.stringify(cfg3))
          && keys.keys && keys.keys['54:48:E6:8F:80:A5'] === '231d39c1d7cc1ab1aee224cd096db932', JSON.stringify(cfg3.features.radio));
        await view(page, 'gwradio-z2m-thread-dark', 2400);
        await theme(page, 'light');
        await view(page, 'gwradio-z2m-thread-light', 2400);
        await page.setViewportSize({ width: 390, height: 900 });
        await page.waitForTimeout(400);
        const o2 = await overflow(page);
        step('radio: 390 px with zigbee2mqtt and Thread: no sideways scroll', o2 <= 0, 'overflow ' + o2);
        await view(page, 'gwradio-z2m-390-light', 3600);
        await page.setViewportSize({ width: 1440, height: 1000 });
        await theme(page, 'dark');

        // ── sticks set by hand ("Automatisch (Standard) / Zigbee / Thread / nicht verwenden") ──
        step('radio: a gateway without radio-stick-assign: choice locked, hint with the version', await page.evaluate(() => {
          const box = document.querySelector('[data-radio="sticks"]');
          const sel = box && box.querySelectorAll('select');
          const old = box && box.querySelector('[data-radio-assign-old]');
          return !!sel && sel.length === 2 && [...sel].every((x) => x.disabled) && !!old && /nach 1\.33\.1/.test(old.textContent);
        }));
        const ASSIGN = '1.34.0';
        const SID = { e: 'usb-ITEAD_SONOFF_Zigbee_3.0_USB_Dongle_Plus_V2_' + '20240123-if00', zbt: 'usb-Nabu_Casa_Home_Assistant_Connect_ZBT-1_' + '9e2adbd75b8beb11-if00-port0' };
        const assignTel = ({ zbt = true, choice = {}, use = {} } = {}) => {
          const t = z2mTel('running', { thread: true });
          const [e, z, bt] = t.sticks;
          t.sticks = [{ ...e, id: SID.e, idKind: 'serial', choice: choice.e || 'auto', use: use.e || 'zigbee2mqtt', note: null }];
          if (zbt) t.sticks.push({ ...z, id: SID.zbt, idKind: 'serial', choice: choice.zbt || 'auto', use: use.zbt || 'thread', note: null });
          t.sticks.push(bt);
          t.missing = zbt ? [] : [{ id: SID.zbt, use: choice.zbt || 'zigbee' }];
          if (!zbt) t.zigbee2mqtt = { ...t.zigbee2mqtt, state: 'stick_missing', model: null, device: null, devices: null };
          return t;
        };
        const ASSIGN_CAPS = [...CAPS, 'radio', 'radio-stacks', 'radio-stick-assign'];
        step('radio: heartbeat of a gateway with radio-stick-assign (stable ids per stick)', await heartbeat(ASSIGN, ASSIGN_CAPS, assignTel()) === 200);
        await fresh(page);
        await page.reload();
        await goTab(page, GW, 'radio');
        const rowSel = (id) => '[data-radio="sticks"] [data-radio-stick="' + id + '"]';
        step('radio: per stick "Automatisch (Standard) / Zigbee / Thread / nicht verwenden", default automatic, the id shown', await until(page, (sel) => {
          const r = document.querySelector(sel);
          const x = r && r.querySelector('select');
          return !!x && !x.disabled && x.value === 'auto' && [...x.options].map((o) => o.textContent).join('|') === 'Automatisch (Standard)|Zigbee|Thread|nicht verwenden'
            && /Kennung usb-Nabu_Casa/.test(r.textContent) && /bedient Thread/.test(r.textContent) && !document.querySelector('[data-radio-assign-old]');
        }, rowSel(SID.zbt), 20000));
        await page.selectOption(rowSel(SID.zbt) + ' select', 'zigbee');
        step('radio: ZBT-1 set to Zigbee (real PUT) → "Multi-Stick" firmware hint', await until(page, (sel) => {
          const r = document.querySelector(sel);
          return !!r && r.getAttribute('data-radio-choice') === 'zigbee' && !!r.querySelector('[data-radio-stick-hint="firmware"]');
        }, rowSel(SID.zbt), 15000));
        await page.selectOption(rowSel(SID.e) + ' select', 'thread');
        step('radio: ZBDongle-E set to Thread (real PUT)', await until(page, (sel) => {
          const r = document.querySelector(sel);
          return !!r && r.getAttribute('data-radio-choice') === 'thread';
        }, rowSel(SID.e), 15000));
        const cfg4 = await (await page.request.fetch(BASE + '/api/v1/gateway/config', { headers: { Authorization: 'Bearer ' + token } })).json();
        step('radio: the config pull carries the assignment (features.radio.sticks)', JSON.stringify(cfg4.features.radio.sticks) === JSON.stringify([{ id: SID.zbt, use: 'zigbee' }, { id: SID.e, use: 'thread' }]), JSON.stringify(cfg4.features.radio));
        step('radio: heartbeat: the gateway swapped the sticks', await heartbeat(ASSIGN, ASSIGN_CAPS, assignTel({ choice: { zbt: 'zigbee', e: 'thread' }, use: { zbt: 'zigbee2mqtt', e: 'thread' } })) === 200);
        await fresh(page);
        await page.reload();
        await goTab(page, GW, 'radio');
        step('radio: the list says what serves what now', await until(page, ([a, b]) => {
          const z = document.querySelector(a);
          const e = document.querySelector(b);
          return !!z && !!e && /bedient zigbee2mqtt/.test(z.textContent) && /bedient Thread/.test(e.textContent);
        }, [rowSel(SID.zbt), rowSel(SID.e)], 20000));
        // the ZBT-1 is unplugged: zigbee2mqtt waits for it, the row stays with a hint
        step('radio: heartbeat: the stick chosen for Zigbee is unplugged', await heartbeat(ASSIGN, ASSIGN_CAPS, assignTel({ zbt: false, choice: { zbt: 'zigbee', e: 'thread' }, use: { e: 'thread' } })) === 200);
        await fresh(page);
        await page.reload();
        await goTab(page, GW, 'radio');
        step('radio: "nicht eingesteckt" with the hint, zigbee2mqtt "Stick fehlt" (waits, takes no other stick)', await until(page, (sel) => {
          const r = document.querySelector(sel);
          const c = document.querySelector('[data-radio="zigbee"]');
          return !!r && r.getAttribute('data-radio-present') === 'false' && /nicht eingesteckt/.test(r.textContent) && !!r.querySelector('[data-radio-stick-hint="missing"]')
            && !!c && c.querySelector('[data-radio-state]').getAttribute('data-radio-state') === 'stick_missing' && /Stick fehlt/.test(c.textContent) && !!c.querySelector('[data-radio-stick-missing="zigbee"]');
        }, rowSel(SID.zbt), 20000));
        await view(page, 'gwradio-sticks-dark', 2600);
        await theme(page, 'light');
        await view(page, 'gwradio-sticks-light', 2600);
        await page.setViewportSize({ width: 390, height: 900 });
        await page.waitForTimeout(400);
        const o3 = await overflow(page);
        step('radio: 390 px with the stick choice: no sideways scroll', o3 <= 0, 'overflow ' + o3);
        await view(page, 'gwradio-sticks-390-light', 4000);
        await page.setViewportSize({ width: 1440, height: 1000 });
        // back to automatic: the unplugged stick is forgotten, the config pull has no sticks
        await page.selectOption(rowSel(SID.zbt) + ' select', 'auto');
        step('radio: the unplugged stick set to "Automatisch" is forgotten', await until(page, (sel) => !document.querySelector(sel), rowSel(SID.zbt), 15000));
        await page.selectOption(rowSel(SID.e) + ' select', 'auto');
        await until(page, (sel) => { const r = document.querySelector(sel); return !!r && r.getAttribute('data-radio-choice') === 'auto'; }, rowSel(SID.e), 15000);
        const cfg5 = await (await page.request.fetch(BASE + '/api/v1/gateway/config', { headers: { Authorization: 'Bearer ' + token } })).json();
        step('radio: all automatic again → no sticks in the config pull', cfg5.features.radio.sticks === undefined, JSON.stringify(cfg5.features.radio));
        // ── firmware of the radio module and Touchlink ──
        const FW_OLD_CAPS = [...CAPS, 'radio', 'radio-stacks', 'radio-stick-assign'];
        const FW_CAPS = [...FW_OLD_CAPS, 'radio-touchlink', 'radio-firmware'];
        const stackDeconz = await api(page, 'PUT', '/api/v1/gateways/' + GW + '/features', { radio: { stack: 'deconz', zigbee: null, thread: false } });
        step('radio/fw: back to deCONZ (real PUT)', stackDeconz.status === 200, 'status ' + stackDeconz.status);
        const fwTel = (fw, extra = {}) => {
          const t = radioTel(Date.now(), false);
          t.sticks = [{ kind: 'zigbee', model: 'RaspBee II', bus: 'uart', tty: 'ttyAMA0', deconz: true, use: 'deconz' }, t.sticks[2]];
          t.zigbee = { ...t.zigbee, model: 'RaspBee II', device: 'ttyAMA0', devices: 9, recent: [], ...(fw ? { firmwareUpdate: fw } : {}), ...extra };
          return t;
        };
        const offer = (over = {}) => ({ module: 'RaspBee II', installed: '0x26780700', latest: '0x26800700', available: true, checkedAt: new Date(Date.now() - 2 * 3600e3).toISOString(),
          canUpdate: true, reason: null, job: null, backups: 1, lastBackupAt: new Date(Date.now() - 86400e3).toISOString(), ...over });
        const fwJob = (state, over = {}) => ({ id: 'a1b2c3d4e5f6', state, step: state === 'running' ? 'flash' : 'check', progress: state === 'running' ? 62 : null, attempt: 1,
          module: 'RaspBee II', from: '0x26780700', to: '0x26800700', startedAt: new Date(Date.now() - 110e3).toISOString(), finishedAt: state === 'running' ? null : new Date().toISOString(),
          backup: '20261215-100000-a1b2c3', error: null, result: state === 'done' ? { version: '0x26800700', channel: 15, sameChannel: true, sameNetwork: true, devicesBack: 7, devicesTotal: 9, durationS: 108 } : null, ...over });
        const zcard = '[data-radio="zigbee"]';
        const reloadRadio = async () => { await fresh(page); await page.reload(); await goTab(page, GW, 'radio'); };

        step('radio/fw: heartbeat of a gateway without radio-firmware / radio-touchlink', await heartbeat('1.61.1', FW_OLD_CAPS, fwTel(null)) === 200);
        await reloadRadio();
        step('radio/fw: a Pi with an older image → no buttons, "Neues Pi-Image nötig" (image 1.61.1, no update promised) with the handbook 6.5', await until(page, (sel) => {
          const c = document.querySelector(sel);
          const o = c && c.querySelector('[data-radio-fw-old="image"]');
          const n = o && o.closest('.gwe-note');
          const a = n && n.querySelector('a[data-guide="update.pi_image"]');
          return !!o && /Neues Pi-Image nötig/.test(n.textContent) && /Teile ab 1\.62\.0 \(Image auf dem Pi: 1\.61\.1\)/.test(n.textContent) && /mit keinem Update/.test(n.textContent)
            && !/nächsten/.test(n.textContent) && !!a && /\/handbook\/6-5-raspberry-pi-neues-image-flashen$/.test(a.href) && !c.querySelector('[data-radio-fw-actions]');
        }, zcard, 20000));
        step('radio/fw: without the host updater the retrofit command to copy (no download, gateway update first)', await page.evaluate((sel) => {
          const r = document.querySelector(sel + ' [data-host-parts="retrofit"]');
          const cmd = r && r.querySelector('[data-host-parts-cmd]');
          return !!cmd && /^sudo docker run --rm --pull never --network none /.test(cmd.textContent) && !/curl|wget|https?:/.test(cmd.textContent)
            && !!r.querySelector('[data-host-parts-first]') && !!r.querySelector('button.gwe-copy');
        }, zcard));

        step('radio/fw: heartbeat with radio-firmware, radio-touchlink and an offered firmware', await heartbeat('1.62.0', FW_CAPS, fwTel(offer())) === 200);
        await reloadRadio();
        step('radio/fw: "Firmware-Update verfügbar", installed / available / checked, both buttons', await until(page, (sel) => {
          const c = document.querySelector(sel);
          const row = c && c.querySelector('[data-radio-fw="update"]');
          const btns = c ? [...c.querySelectorAll('[data-radio-fw-actions] button')].map((b) => b.textContent) : [];
          return !!row && /Firmware-Update verfügbar/.test(row.textContent) && /Installiert 0x26780700 · verfügbar 0x26800700 \(geprüft vor 2 h\)/.test(row.textContent)
            && btns.join('|') === 'Firmware aktualisieren …|Lampe zurücksetzen (Touchlink) …' && !c.querySelector('[data-radio-fw-old]');
        }, zcard, 20000));
        await view(page, 'gwradio-fw-card-dark', 1800);

        await page.click(zcard + ' [data-fk="gwr-fw"]');
        step('radio/fw: confirm dialog — module, installed, new, checksum, about 2 minutes, backup; "Jetzt aktualisieren" only after the tick', await until(page, () => {
          const d = document.querySelector('[data-radio-fw-dialog]');
          const ok = d && d.querySelector('[data-radio-fw-ok]');
          return !!d && d.getAttribute('data-view') === 'confirm' && /Firmware des RaspBee II aktualisieren/.test(d.textContent) && /ttyAMA0/.test(d.textContent)
            && /0x26780700/.test(d.querySelector('[data-radio-fw-installed]').textContent) && /0x26800700/.test(d.querySelector('[data-radio-fw-latest]').textContent)
            && /SHA-256/.test(d.textContent) && /etwa 2 Minuten/.test(d.textContent) && /Sicherung des Zigbee-Netzes/.test(d.textContent) && !!ok && ok.disabled;
        }));
        await view(page, 'gwradio-fw-confirm-dark', 1000);
        await theme(page, 'light');
        await view(page, 'gwradio-fw-confirm-light', 1000);
        await page.click('[data-radio-fw-ack]');
        step('radio/fw: the tick unlocks "Jetzt aktualisieren"', await until(page, () => { const b = document.querySelector('[data-radio-fw-ok]'); return !!b && !b.disabled; }));
        await page.click('[data-radio-fw-ok]');
        step('radio/fw: sent for real — the stub gateway does not answer → message in the dialog, nothing else', await until(page, () => {
          const d = document.querySelector('[data-radio-fw-dialog]');
          const e = d && d.querySelector('.gwe-err');
          return !!e && !e.hidden && /Gateway antwortet gerade nicht/.test(e.textContent) && d.getAttribute('data-view') === 'confirm';
        }, null, 20000));
        ctx.allow((p) => p.kind === 'http' && p.status === 502 && /\/radio\/zigbee\//.test(p.url), (p) => p.kind === 'console' && /status of 502/.test(p.text));
        await page.keyboard.press('Escape');
        await page.setViewportSize({ width: 390, height: 900 });
        await page.waitForTimeout(300);
        const o4 = await overflow(page);
        step('radio/fw: 390 px with the firmware row: no sideways scroll', o4 <= 0, 'overflow ' + o4);
        await page.setViewportSize({ width: 1440, height: 1000 });

        // the badge "Zigbee-Update" in the gateway list (links to the tab "Funk")
        await loadFresh(page, BASE + '/gateways');
        step('radio/fw: gateway list: badge "Zigbee-Update" with the versions, links to the tab "Funk"', await until(page, (id) => {
          const b = document.querySelector('.gw.unit[data-id="' + id + '"] .gw-zbupdate');
          return !!b && /Zigbee-Update/.test(b.textContent) && /0x26780700 → 0x26800700/.test(b.title) && b.getAttribute('href') === '#gw/' + id + '/radio';
        }, GW, 20000));

        // the home alarm armed → locked with a clear message
        const feat0 = withDb((db) => { const r = db.prepare('SELECT settings FROM gateway_features WHERE peer_id = ?').get(GW); return r ? r.settings : null; });
        withDb((db) => {
          const st = JSON.parse(feat0 || '{}');
          st.wlanguard = { ...(st.wlanguard || {}), enabled: true };
          db.prepare('UPDATE gateway_features SET settings = ? WHERE peer_id = ?').run(JSON.stringify(st), GW);
        });
        await loadFresh(page, `${BASE}/gateways#gw/${GW}/radio`);
        await goTab(page, GW, 'radio');
        await until(page, (sel) => !!document.querySelector(sel + ' [data-fk="gwr-fw"]'), zcard, 20000);
        await page.click(zcard + ' [data-fk="gwr-fw"]');
        step('radio/fw: home alarm armed → "Update nicht möglich", disarm first, link to the WLAN-Wächter', await until(page, (id) => {
          const d = document.querySelector('[data-radio-fw-dialog]');
          const l = d && d.querySelector('[data-radio-fw-alarm-link]');
          return !!d && d.getAttribute('data-view') === 'locked' && /Update nicht möglich/.test(d.textContent) && /Hausalarm \(WLAN-Wächter\) ist scharf/.test(d.textContent)
            && /unscharf/.test(d.textContent) && !!l && l.getAttribute('href') === '#gw/' + id + '/wlan' && !d.querySelector('[data-radio-fw-ok]');
        }, GW));
        await view(page, 'gwradio-fw-locked-light', 900);
        await page.keyboard.press('Escape');
        const locked = await api(page, 'POST', '/api/v1/gateways/' + GW + '/radio/zigbee/firmware/update', { version: '0x26800700' });
        step('radio/fw: the server refuses too (409 alarm_armed)', locked.status === 409 && locked.body && locked.body.code === 'alarm_armed', JSON.stringify(locked.body));
        ctx.allow((p) => p.kind === 'http' && p.status === 409 && /\/radio\/zigbee\/firmware\/update/.test(p.url));
        withDb((db) => db.prepare('UPDATE gateway_features SET settings = ? WHERE peer_id = ?').run(feat0, GW));
        await theme(page, 'dark');

        // a running job: the steps from the gateway; closing is harmless
        step('radio/fw: heartbeat: the firmware is being written (62 %)', await heartbeat('1.62.0', FW_CAPS, fwTel(offer({ job: fwJob('running') }), { state: 'updating' })) === 200);
        await reloadRadio();
        step('radio/fw: card: "Firmware wird aktualisiert", state "Firmware wird aktualisiert", no Touchlink meanwhile', await until(page, (sel) => {
          const c = document.querySelector(sel);
          return !!c && !!c.querySelector('[data-radio-fw="running"]') && /Firmware schreiben · 62 %/.test(c.textContent)
            && c.querySelector('[data-radio-state]').getAttribute('data-radio-state') === 'updating' && !c.querySelector('[data-fk="gwr-tl"]');
        }, zcard, 20000));
        await page.click(zcard + ' [data-fk="gwr-fw"]');
        step('radio/fw: progress: steps done / running / waiting, 62 %, "nicht ausschalten", "Fenster schließen" is harmless', await until(page, () => {
          const d = document.querySelector('[data-radio-fw-dialog]');
          if (!d || d.getAttribute('data-view') !== 'progress') return false;
          const st = [...d.querySelectorAll('.gwr-step')].map((x) => x.getAttribute('data-state')).join(',');
          const bar = d.querySelector('.gwr-bar');
          return st === 'done,done,done,run,wait,wait' && !!bar && bar.getAttribute('aria-valuenow') === '62' && /nicht ausschalten/.test(d.textContent)
            && /Du kannst das Fenster schließen/.test(d.querySelector('[data-radio-fw-closeok]').textContent);
        }));
        await view(page, 'gwradio-fw-progress-dark', 1000);
        await page.keyboard.press('Escape');

        // finished: the result with the backup
        step('radio/fw: heartbeat: done (7 of 9 devices back, 1:48)', await heartbeat('1.62.0', FW_CAPS, fwTel(offer({ installed: '0x26800700', available: false, job: fwJob('done') }), { firmware: '0x26800700' })) === 200);
        await reloadRadio();
        step('radio/fw: card: "Firmware 0x26800700 · aktuell" and the outcome with "Details"', await until(page, (sel) => {
          const c = document.querySelector(sel);
          return !!c && /Firmware 0x26800700 · aktuell/.test(c.textContent) && !!c.querySelector('[data-radio-fw-done]') && !c.querySelector('[data-fk="gwr-fw"]');
        }, zcard, 20000));
        await page.click(zcard + ' [data-fk="gwr-fw-details"]');
        step('radio/fw: result: runs with 0x26800700, channel 15 unchanged, 7 of 9 back, 1:48, backup download', await until(page, (id) => {
          const d = document.querySelector('[data-radio-fw-dialog]');
          const a = d && d.querySelector('[data-radio-backup]');
          return !!d && d.getAttribute('data-view') === 'result' && /RaspBee II läuft mit 0x26800700/.test(d.textContent) && /15 · unverändert/.test(d.textContent)
            && /7 von 9/.test(d.textContent) && /1:48/.test(d.textContent) && !!a && a.getAttribute('href') === '/api/v1/gateways/' + id + '/radio/zigbee/backups/20261215-100000-a1b2c3';
        }, GW));
        await view(page, 'gwradio-fw-result-dark', 1000);
        await page.keyboard.press('Escape');

        // failed: the hint of the gateway
        step('radio/fw: heartbeat: failed (module does not answer)', await heartbeat('1.62.0', FW_CAPS, fwTel(offer({ job: fwJob('failed', { step: 'flash', error: { code: 'module_not_responding', hint: 'power_cycle_then_retry' } }) }))) === 200);
        await reloadRadio();
        await until(page, (sel) => !!document.querySelector(sel + ' [data-radio-fw-failed]'), zcard, 20000);
        await page.click(zcard + ' [data-fk="gwr-fw-details"]');
        step('radio/fw: failed: what happened and what to do (10 s without power, then again)', await until(page, () => {
          const d = document.querySelector('[data-radio-fw-dialog]');
          return !!d && d.getAttribute('data-view') === 'result' && /Update fehlgeschlagen/.test(d.textContent) && /antwortet nicht mehr/.test(d.textContent)
            && d.querySelector('[data-radio-fw-hint]').getAttribute('data-radio-fw-hint') === 'power_cycle_then_retry' && /10 Sekunden stromlos/.test(d.textContent);
        }));
        await page.keyboard.press('Escape');

        // Touchlink
        step('radio/tl: heartbeat: offered firmware again, Zigbee running', await heartbeat('1.62.0', FW_CAPS, fwTel(offer())) === 200);
        await reloadRadio();
        await until(page, (sel) => !!document.querySelector(sel + ' [data-fk="gwr-tl"]'), zcard, 20000);
        await page.click(zcard + ' [data-fk="gwr-tl"]');
        step('radio/tl: prepare: 50 cm, switch on, others off, "Suchen" (about 15 s), which lamps', await until(page, () => {
          const d = document.querySelector('[data-radio-tl-dialog]');
          return !!d && d.getAttribute('data-view') === 'prepare' && /50 cm/.test(d.textContent) && /etwa 15 Sekunden/.test(d.textContent)
            && /Philips Hue, IKEA/.test(d.textContent) && !!d.querySelector('[data-radio-tl-scan]');
        }));
        await view(page, 'gwradio-tl-prepare-dark', 900);
        await page.click('[data-radio-tl-scan]');
        step('radio/tl: "Suchen" sent for real — the stub gateway does not answer → message, back to "Suchen"', await until(page, () => {
          const d = document.querySelector('[data-radio-tl-dialog]');
          const e = d && d.querySelector('.gwe-err');
          const b = d && d.querySelector('[data-radio-tl-scan]');
          return !!e && !e.hidden && /Gateway antwortet gerade nicht/.test(e.textContent) && !!b && !b.disabled;
        }, null, 20000));
        ctx.allow((p) => p.kind === 'http' && p.status === 502 && /\/radio\/zigbee\//.test(p.url), (p) => p.kind === 'console' && /status of 502/.test(p.text));
        await page.keyboard.press('Escape');
        // the whole flow with a gateway that answers (page.route stands in for the gateway's management API):
        // search → list (own lamp hidden, strongest first) → blink → reset → "sucht jetzt ein Netz, Anlernen läuft"
        const LAMP = '00:17:88:01:0a:0b:0c:4f';
        const IKEA = '90:fd:9f:ff:fe:01:02:21';
        const tl = { state: 'idle', scannedAt: null, results: [], own: 0, last: null, error: null, polls: 0, calls: [] };
        const json = (route, body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
        await page.route('**/api/v1/gateways/' + GW + '/radio/zigbee/touchlink**', async (route) => {
          const req = route.request();
          const u = new URL(req.url());
          if (req.method() === 'GET') {
            tl.polls += 1;
            if (tl.state === 'scanning' && tl.polls >= 2) {
              Object.assign(tl, { state: 'idle', scannedAt: new Date().toISOString(), own: 1, results: [
                { ieee: IKEA, channel: 11, rssi: -80, signal: 'weak', panId: 4660, factoryNew: false, own: false, manufacturer: 'IKEA', model: 'TRADFRI bulb E27', name: null },
                { ieee: LAMP, channel: 11, rssi: -52, signal: 'strong', panId: 6699, factoryNew: false, own: false, manufacturer: 'Philips', model: 'LCA001', name: null }] });
            } else if (tl.state === 'resetting' && tl.polls >= 2) {
              Object.assign(tl, { state: 'idle', last: { action: 'reset', ieee: LAMP, ok: true, at: new Date(Date.now() + 1000).toISOString(), error: null } });
            }
            const { polls, calls, ...out } = tl;
            return json(route, { ok: true, touchlink: out });
          }
          const action = u.pathname.split('/').pop();
          tl.calls.push([action, req.postDataJSON ? req.postDataJSON() : null]);
          tl.polls = 0;
          if (action === 'scan') tl.state = 'scanning';
          if (action === 'reset') tl.state = 'resetting';
          return json(route, { ok: true, accepted: true });
        });
        await page.click(zcard + ' [data-fk="gwr-tl"]');
        await until(page, () => !!document.querySelector('[data-radio-tl-scan]'));
        await page.click('[data-radio-tl-scan]');
        step('radio/tl: search → "Gefunden: 2 Lampen", strongest first, own lamp hidden (counted), blink and reset per lamp', await until(page, ([a, b]) => {
          const d = document.querySelector('[data-radio-tl-dialog]');
          if (!d || d.getAttribute('data-view') !== 'list') return false;
          const rows = [...d.querySelectorAll('[data-radio-tl-hit]')].map((x) => x.getAttribute('data-radio-tl-hit'));
          const first = d.querySelector('[data-radio-tl-hit]');
          return /Gefunden: 2 Lampen/.test(d.textContent) && rows.join(',') === [a, b].join(',') && /Philips · LCA001/.test(first.textContent)
            && /00:17:88:01:…:4f · Signal stark · anderes Netz/.test(first.textContent) && !!first.querySelector('[data-radio-tl-identify]') && !!first.querySelector('[data-radio-tl-reset]')
            && d.querySelector('[data-radio-tl-own]').getAttribute('data-radio-tl-own') === '1' && /Erst „Blinken lassen“/.test(d.textContent);
        }, [LAMP, IKEA], 20000));
        await view(page, 'gwradio-tl-list-dark', 1000);
        await page.click('[data-radio-tl-identify="' + LAMP + '"]');
        await page.waitForTimeout(600);
        step('radio/tl: "Blinken lassen" sends the address of the lamp', tl.calls.some(([a, b]) => a === 'identify' && b && b.ieee === LAMP), JSON.stringify(tl.calls));
        await page.click('[data-radio-tl-reset="' + LAMP + '"]');
        step('radio/tl: reset → "Philips · LCA001 sucht jetzt ein Netz", pairing runs (countdown), "Weitere Lampe" / "Fertig"', await until(page, () => {
          const d = document.querySelector('[data-radio-tl-dialog]');
          const left = d && d.querySelector('[data-radio-tl-left]');
          return !!d && d.getAttribute('data-view') === 'done' && /Philips · LCA001 sucht jetzt ein Netz/.test(d.textContent) && !!left && /Das Anlernen läuft schon \(noch \d+ s\)/.test(left.textContent)
            && !!d.querySelector('[data-radio-tl-more]');
        }, null, 20000));
        step('radio/tl: the reset named the lamp for the activity log', tl.calls.some(([a, b]) => a === 'reset' && b && b.ieee === LAMP && b.name === 'Philips · LCA001'), JSON.stringify(tl.calls));
        await view(page, 'gwradio-tl-done-dark', 900);
        await page.keyboard.press('Escape');
        await page.unroute('**/api/v1/gateways/' + GW + '/radio/zigbee/touchlink**');

        // the update with a gateway that answers: confirm → progress (steps from job.step) → result
        const fw = { job: null, polls: 0, sent: null };
        await page.route('**/api/v1/gateways/' + GW + '/radio/zigbee/firmware/**', async (route) => {
          const req = route.request();
          if (/\/update$/.test(req.url())) {
            fw.sent = req.postDataJSON();
            fw.job = fwJob('running', { step: 'backup', progress: null });
            return json(route, { ok: true, accepted: true, version: fw.sent.version });
          }
          fw.polls += 1;
          if (fw.job && fw.polls === 2) fw.job = fwJob('running', { step: 'flash', progress: 40 });
          if (fw.job && fw.polls >= 4) fw.job = fwJob('done');
          return json(route, { ok: true, firmware: { ...offer(), job: fw.job, backupList: [] }, alarm: { armed: false, gatewayId: GW, gateway: null } });
        });
        await page.click(zcard + ' [data-fk="gwr-fw"]');
        await until(page, () => !!document.querySelector('[data-radio-fw-ack]'));
        await page.click('[data-radio-fw-ack]');
        await page.click('[data-radio-fw-ok]');
        step('radio/fw: "Jetzt aktualisieren" sends exactly the offered version, the dialog shows the steps', await until(page, () => {
          const d = document.querySelector('[data-radio-fw-dialog]');
          return !!d && d.getAttribute('data-view') === 'progress' && !!d.querySelector('.gwr-step[data-state="run"]');
        }, null, 15000) && !!fw.sent && fw.sent.version === '0x26800700', JSON.stringify(fw.sent));
        step('radio/fw: writing shows its progress, then the result', await until(page, () => {
          const d = document.querySelector('[data-radio-fw-dialog]');
          return !!d && d.getAttribute('data-view') === 'result' && /RaspBee II läuft mit 0x26800700/.test(d.textContent);
        }, null, 30000));
        await page.keyboard.press('Escape');
        await page.unroute('**/api/v1/gateways/' + GW + '/radio/zigbee/firmware/**');
        await theme(page, 'dark');
      } finally {
        await api(page, 'POST', '/api/v1/settings/language', { language: lang0 }).catch(() => {});
        withDb((db) => {
          if (old) {
            db.prepare('UPDATE gateway_meta SET api_token_hash = ?, last_health = ?, last_seen_at = ?, first_seen_at = ?, alive = ? WHERE peer_id = ?')
              .run(old.api_token_hash, old.last_health, old.last_seen_at, old.first_seen_at, old.alive, GW);
            if (old.features) db.prepare('UPDATE gateway_features SET settings = ? WHERE peer_id = ?').run(old.features, GW);
            else db.prepare('DELETE FROM gateway_features WHERE peer_id = ?').run(GW);
          }
          db.prepare('DELETE FROM gateway_ble_sensors WHERE peer_id = ?').run(GW);
          db.prepare('DELETE FROM gateway_zigbee_devices WHERE peer_id = ?').run(GW);
          if (old && old.edge) db.prepare('UPDATE gateway_edge SET edge_enabled = ?, mqtt_enabled = ? WHERE peer_id = ?').run(old.edge.edge_enabled, old.edge.mqtt_enabled, GW);
          else db.prepare('DELETE FROM gateway_edge WHERE peer_id = ?').run(GW);
        });
      }
    },
  };
};
