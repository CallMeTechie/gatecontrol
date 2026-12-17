'use strict';

// Gateways › detail › tab "Funk" › "Zigbee-Diagnose" (public/js/gateway-radio-diag.js, the approved draft
// "Zigbee-Diagnose"). The seeded gateway "e2e-gw-home" reports like a real gateway — first as 1.66.0 without the
// capability radio-diag (the section says "braucht Gateway 1.67.0"), then as 1.67.0 with radio-diag and
// radio-channel. The gateway itself is a stub that does not answer management calls, so the answers of the server
// API for the diagnosis are mocked with page.route (the server side is covered by tests/gateway_radio_diag.test.js):
// the score with its word and figures, the findings red first with recommendation and buttons ("Kette öffnen" into the
// Smart Home plugin), the room view (a room without a permanent router dashed), the device list with filter and the
// 7-day history, the channels 11–26 with the Wi-Fi above them, the sources of interference; the change of the channel:
// locked while the home alarm is armed, the plan (box to tick, "tonight at 03:00" → planned, cancelled), "now" →
// progress → check with the device that did not follow, "Neu koppeln …" (pairing opened) and "Zurück auf Kanal 15";
// zigbee2mqtt: the network map with lines by LQI and only the recommendation. Light/dark, 390 px without sideways scroll.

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

const CAPS = ['netwatch', 'inetq', 'presence', 'ups', 'dns', 'cache', 'storage', 'timezone', 'print', 'radio', 'radio-stacks', 'radio-stick-assign', 'radio-touchlink', 'radio-firmware'];
const LAMP1 = '00:17:88:01:0a:0b:0c:01';
const LAMP2 = '00:17:88:01:0a:0b:0c:02';
const MOTION = '00:15:8d:00:0a:0b:0c:03';
const SWITCH = '00:15:8d:00:0a:0b:0c:04';
const KITCHEN = '00:17:88:01:0a:0b:0c:05';
const COORD = '00:21:2e:ff:ff:00:00:01';

function radioTel() {
  return {
    enabled: true, stack: 'deconz',
    sticks: [{ kind: 'zigbee', model: 'RaspBee II', bus: 'uart', tty: 'ttyAMA0', deconz: true, use: 'deconz' }],
    zigbee: { stack: 'deconz', mode: 'auto', want: true, service: 'managed', state: 'running', model: 'RaspBee II', device: 'ttyAMA0', firmware: '0x26800700', channel: 15, devices: 5,
      permitUntil: null, recent: [], error: null, firmwareUpdate: { module: 'RaspBee II', installed: '0x26800700', latest: null, available: false, canUpdate: false, reason: null, job: null, backups: 1 },
      diag: { score: 58, findings: 6, worst: 'bad', at: new Date().toISOString() } },
    ble: { enabled: false, state: 'off', sensors: 0 },
    thread: { sticks: 0, models: [], otbr: false },
  };
}

function hist(nightly) {
  let s = '';
  for (let d = 0; d < 7; d += 1) for (let h = 0; h < 24; h += 1) s += nightly && (h >= 22 || h < 6) ? '0' : '1';
  return s;
}

function diag(stack) {
  const now = Date.now();
  const iso = (ms) => new Date(now - ms).toISOString();
  return {
    at: iso(4 * 60e3), stack, score: 58, grade: 'fair', rooms: true, channelSupported: stack === 'deconz', netmapSupported: stack === 'zigbee2mqtt', job: null,
    findings: [
      { id: 'n', code: 'router_nightly', severity: 'bad', devices: [LAMP1, LAMP2], params: { from: '22:30', days: 7 } },
      { id: 'room', code: 'no_router_room', severity: 'bad', devices: [MOTION], params: { room: 'Wintergarten' }, server: true },
      { id: 'chain', code: 'server_chain', severity: 'warn', devices: [], params: { chain: 'Wintergarten Licht bei Bewegung' }, server: true, path: '/rules?focus=chain:12' },
      { id: 'wifi', code: 'wifi_overlap', severity: 'warn', devices: [], params: { wifi: 3, zigbee: 15, best: 25 } },
      { id: 'usb', code: 'usb3', severity: 'info', devices: [], params: { name: 'USB-Festplatte' } },
      { id: 'b', code: 'backup_restored', severity: 'info', devices: [], params: { from: '2026-11-06T00:00:00.000Z', at: '2026-12-14T00:00:00.000Z' } },
    ],
    devices: [
      { mac: COORD, name: 'Gateway', kind: 'coordinator', power: 'mains', state: 'ok', reasons: [] },
      { mac: MOTION, name: 'Bewegungsmelder Wintergarten', room: 'Wintergarten', kind: 'end', power: 'battery', lastSeen: iso(47 * 60e3), reachable: true, flaps24h: 6, battery: 64, lqi: stack === 'zigbee2mqtt' ? 41 : null, parent: stack === 'zigbee2mqtt' ? LAMP1 : null, state: 'bad', reasons: ['no_router'], interval: 3000, history: hist(false).replace(/1{5}$/, '00000') },
      { mac: LAMP1, name: 'Lampe Wintergarten 1', room: 'Wintergarten', kind: 'router', power: 'mains', lastSeen: iso(3 * 3600e3), reachable: false, flaps24h: 1, battery: null, lqi: stack === 'zigbee2mqtt' ? 74 : null, state: 'bad', reasons: ['nightly'], history: hist(true) },
      { mac: LAMP2, name: 'Lampe Wintergarten 2', room: 'Wintergarten', kind: 'router', power: 'mains', lastSeen: iso(3 * 3600e3), reachable: false, flaps24h: 1, battery: null, state: 'bad', reasons: ['nightly'], history: hist(true) },
      { mac: SWITCH, name: 'Schalter Küche', room: 'Küche', kind: 'end', power: 'battery', lastSeen: iso(2 * 3600e3), reachable: true, flaps24h: 1, battery: 18, lqi: stack === 'zigbee2mqtt' ? 150 : null, parent: stack === 'zigbee2mqtt' ? KITCHEN : null, state: 'warn', reasons: ['battery_low'] },
      { mac: KITCHEN, name: 'Küchenlicht', room: 'Küche', kind: 'router', power: 'mains', lastSeen: iso(60e3), reachable: true, flaps24h: 0, battery: null, lqi: stack === 'zigbee2mqtt' ? 196 : null, state: 'ok', reasons: [] },
    ],
    host: { usb3: [{ name: 'USB-Festplatte' }], undervoltage: { now: false, count: 3 }, wifiUsed: false, bluetooth: 'passive', rfConnected: true, rfSince: iso(54 * 3600e3),
      firmware: '0x26800700', firmwareCurrent: true, backupRestored: { from: '2026-11-06T00:00:00.000Z', at: '2026-12-14T00:00:00.000Z' } },
    channel: { current: 15, best: 25, allowed: [11, 15, 20, 25] },
    wifi: { at: iso(6 * 60e3), iface: 'wlan0', source: 'builtin', own: null, perChannel: [{ ch: 1, count: 1, strongest: -71, width: 20 }, { ch: 3, count: 1, strongest: -45, width: 20 }, { ch: 6, count: 2, strongest: -80, width: 20 }, { ch: 11, count: 1, strongest: -66, width: 20 }] },
    restarts: { count7d: 2, last: iso(50 * 3600e3), lastReason: 'rf_lost', upSince: iso(54 * 3600e3) },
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
    return until(page, (tb) => { const b = document.getElementById('gwe-tab-' + tb); return b && b.getAttribute('aria-selected') === 'true' && !document.querySelector('#gwe-tabpanel > .gwe-loading'); }, tab);
  };
  const fresh = (page) => page.evaluate(() => {
    for (const k of ['GCGatewayRadio', 'GCGatewayRadioDiag']) {
      const c = window[k] && window[k]._cache;
      if (c) Object.keys(c).forEach((x) => delete c[x]);
    }
  });
  const json = (route, body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  const sec = '[data-radio="diag"]';

  return {
    async gatewayradiodiag(page) {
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
        return r ? { ...r, features: f ? f.settings : null } : null;
      });
      step('diag: seeded gateway prepared with a known token', !!(old && old.api_token_hash));
      const gw = async (p, body) => (await page.request.fetch(BASE + '/api/v1/gateway' + p, { method: 'POST', data: body, headers: { Authorization: 'Bearer ' + token } })).status();
      const heartbeat = (version, caps) => gw('/heartbeat', { uptime_s: 3600, telemetry: {
        gateway_version: version, node_version: 'v20.19.0', cpu_cores: 4, mem_total: 4 * 1024 ** 3, mem_used: 1024 ** 3,
        hardware: { model: 'Raspberry Pi 4 Model B Rev 1.4', cpu_cores: 4, mem_total: 4 * 1024 ** 3, storage: { total: 64e9, free: 40e9 }, radios: [], platform: 'rpi-image', image_version: version },
        lan_ip: '192.168.1.23', default_gateway_ip: '192.168.1.1', state_dir_writable: true, capabilities: caps, features: { radio: radioTel() },
      } });
      await page.goto(BASE + '/gateways');
      const lang0 = await page.evaluate(() => document.documentElement.lang || 'en');
      const langSet = await api(page, 'POST', '/api/v1/settings/language', { language: 'de' });
      step('diag: page in German for the run', langSet.status === 200, 'status ' + langSet.status);
      const base = '**/api/v1/gateways/' + GW + '/radio/zigbee/';
      try {
        // ── an older gateway: the section says what it needs ──
        step('diag: heartbeat of a 1.66.0 gateway without radio-diag', await heartbeat('1.66.0', CAPS) === 200);
        await loadFresh(page, `${BASE}/gateways#gw/${GW}/radio`);
        await goTab(page, GW, 'radio');
        step('diag: older gateway → "braucht Gateway 1.67.0" with the versions', await until(page, (s) => {
          const n = document.querySelector(s + ' [data-diag-old]');
          return !!n && /Die Zigbee-Diagnose braucht Gateway 1\.67\.0 \(dieses hat 1\.66\.0\)/.test(n.textContent);
        }, sec, 20000));

        // ── 1.67.0 with radio-diag and radio-channel (the answers of the server API mocked) ──
        const st = { diagCalls: 0, refresh: 0, stack: 'deconz', lock: 'alarm_armed', job: null, change: [], pair: 0, wifi: 0, statusPolls: 0, cancel: 0 };
        await page.route(base + '**', async (route) => {
          const req = route.request();
          const u = req.url();
          const body = req.method() === 'POST' ? (req.postDataJSON() || {}) : {};
          if (/\/diag\/wifi$/.test(u)) { st.wifi += 1; return json(route, { ok: true, wifi: { ...diag(st.stack).wifi, at: new Date().toISOString(), perChannel: [{ ch: 6, count: 2, strongest: -70, width: 20 }] } }); }
          if (/\/diag$/.test(u)) { st.diagCalls += 1; if (body.refresh) st.refresh += 1; return json(route, { ok: true, diag: { ...diag(st.stack), job: st.job && st.job.state === 'scheduled' ? st.job : null } }); }
          if (/\/channel\/plan$/.test(u)) {
            return json(route, { ok: true, plan: { current: 15, best: 25, scores: [{ ch: 25, score: 92, why: ['free'] }] }, stack: st.stack, lock: st.lock,
              alarm: { armed: st.lock === 'alarm_armed', gatewayId: GW, gateway: null }, job: null });
          }
          if (/\/channel\/status$/.test(u)) {
            st.statusPolls += 1;
            if (st.job && st.job.state === 'running' && st.statusPolls >= 3) st.job = { ...st.job, state: 'checking', step: 'verify', followed: [LAMP1, LAMP2, KITCHEN, SWITCH], missing: [MOTION] };
            else if (st.job && st.job.state === 'running') st.job = { ...st.job, step: 'switch', followed: [KITCHEN] };
            return json(route, { ok: true, job: st.job });
          }
          if (/\/channel\/change$/.test(u)) {
            st.change.push(body);
            st.statusPolls = 0;
            st.job = body.at === 'night'
              ? { id: null, state: 'scheduled', at: new Date(Date.now() + 8 * 3600e3).toISOString(), from: 15, to: body.channel, followed: [], missing: [] }
              : { id: 'job-1', state: 'running', step: 'backup', from: 15, to: body.channel, followed: [], missing: [] };
            return json(route, { ok: true, accepted: true, job: st.job });
          }
          if (/\/channel\/cancel$/.test(u)) { st.cancel += 1; const j = st.job; st.job = null; return json(route, { ok: true, cancelled: true, job: j }); }
          if (/\/pair$/.test(u)) { st.pair += 1; return json(route, { ok: true, accepted: true }); }
          if (/\/netmap$/.test(u)) {
            return json(route, { ok: true, netmap: { state: 'done', at: new Date(Date.now() - 2 * 60e3).toISOString(),
              nodes: [{ ieee: COORD, name: 'Coordinator', kind: 'coordinator' }, { ieee: LAMP1, name: 'Lampe Wintergarten', kind: 'router' }, { ieee: KITCHEN, name: 'Küchenlicht', kind: 'router' },
                { ieee: MOTION, name: 'Bewegung', kind: 'end' }, { ieee: SWITCH, name: 'Schalter', kind: 'end' }],
              links: [{ source: LAMP1, target: COORD, lqi: 74 }, { source: KITCHEN, target: COORD, lqi: 196 }, { source: MOTION, target: LAMP1, lqi: 31 }, { source: SWITCH, target: KITCHEN, lqi: 160 }] } });
          }
          return route.continue();
        });
        step('diag: heartbeat of a 1.67.0 gateway with radio-diag and radio-channel', await heartbeat('1.67.0', [...CAPS, 'radio-diag', 'radio-channel']) === 200);
        await fresh(page);
        await page.reload();
        await goTab(page, GW, 'radio');
        await theme(page, 'light');
        step('diag: the score "58 · Mäßig", the summary and the figures', await until(page, (s) => {
          const n = document.querySelector(s);
          if (!n) return false;
          const sc = n.querySelector('[data-diag-score]');
          const sum = n.querySelector('[data-diag-summary]');
          const k = (x) => (n.querySelector('[data-diag-kpi="' + x + '"]') || {}).textContent || '';
          return !!sc && sc.textContent === '58' && /Mäßig/.test(n.querySelector('[data-diag-grade]').textContent)
            && /2 Befunde mit Handlungsbedarf, 4 Hinweise\. Am stärksten betroffen: Wintergarten\./.test(sum.textContent)
            && /3 \/ 5/.test(k('reachable')) && /^9/.test(k('flaps')) && /Kanal · Vorschlag 25/.test(k('channel')) && /^2/.test(k('restarts'))
            && /geprüft vor 4 Min\./.test(n.querySelector('[data-diag-at]').textContent);
        }, sec, 25000));
        step('diag: findings red first, each with its recommendation; "Kette öffnen" into the Smart Home plugin', await page.evaluate((s) => {
          const fs = [...document.querySelectorAll(s + ' [data-diag-finding]')];
          const codes = fs.map((f) => f.getAttribute('data-diag-finding'));
          const night = fs[0];
          const chain = document.querySelector(s + ' [data-diag-finding="server_chain"] a[data-diag-chain]');
          const backup = document.querySelector(s + ' [data-diag-finding="backup_restored"]');
          return codes.join(',') === 'router_nightly,no_router_room,server_chain,wifi_overlap,usb3,backup_restored'
            && /Router jeden Tag zur gleichen Zeit weg/.test(night.textContent) && /„Lampe Wintergarten 1, Lampe Wintergarten 2“ ist seit 7 Tagen jeden Tag ab etwa 22:30/.test(night.textContent)
            && /Empfehlung: Wandschalter der Lampen anlassen/.test(night.textContent)
            && /Kein fester Router in „Wintergarten“/.test(fs[1].textContent)
            && !!chain && chain.getAttribute('href') === '/plugins/gatecontrol-smarthome/rules?focus=chain:12'
            && /Sicherung vom 06\.11\.2026 wurde am 14\.12\.2026 eingespielt/.test(backup.textContent) && !/\{\{/.test(document.querySelector(s).textContent);
        }, sec));
        step('diag: room view — gateway, rooms from Smart Home, "R" for routers, Wintergarten without a permanent router', await page.evaluate((s) => {
          const wg = document.querySelector(s + ' [data-diag-room="Wintergarten"]');
          const k = document.querySelector(s + ' [data-diag-room="Küche"]');
          return !!wg && !!k && /Gateway \(Pi\)/.test(document.querySelector(s + ' [data-diag-rooms]').textContent)
            && /Lampe Wintergarten 1 · R/.test(wg.textContent) && k.getAttribute('data-router') === 'yes' && wg.getAttribute('data-router') === 'no'
            && wg.querySelector('[data-diag-chip="' + '00:15:8d:00:0a:0b:0c:03' + '"]').getAttribute('data-state') === 'bad';
        }, sec));
        step('diag: device list sorted by state, deCONZ shows no signal ("—")', await page.evaluate((s) => {
          const rows = [...document.querySelectorAll(s + ' [data-diag-device]')];
          return rows.length === 5 && rows.slice(0, 3).every((r) => r.getAttribute('data-state') === 'bad') && rows[4].getAttribute('data-state') === 'ok'
            && /6 Aussetzer \/ 24 h/.test(rows.find((r) => r.getAttribute('data-diag-device') === '00:15:8d:00:0a:0b:0c:03').textContent)
            && rows[0].querySelectorAll('td')[5].getAttribute('title') === 'zeigt deCONZ nicht';
        }, sec));
        await page.click(sec + ' [data-diag-chip="' + LAMP1 + '"] button');
        step('diag: a device in the room view opens its 7-day history in the list (7 × 24 hours, the nights red)', await until(page, ([s, mac]) => {
          const h = document.querySelector(s + ' [data-diag-history="' + mac + '"]');
          if (!h) return false;
          const cells = [...h.querySelectorAll('.gwr-dg-hist .gwr-dg-hist-c')];
          return cells.length === 168 && cells[23].getAttribute('data-h') === 'down' && cells[12].getAttribute('data-h') === 'up'
            && document.querySelector(s + ' [data-diag-device="' + mac + '"] button').getAttribute('aria-expanded') === 'true';
        }, [sec, LAMP1]));
        await page.selectOption(sec + ' [data-fk="gwr-dg-room"]', 'Küche');
        step('diag: the filter by room', await until(page, (s) => [...document.querySelectorAll(s + ' [data-diag-device]')].length === 2, sec));
        await page.selectOption(sec + ' [data-fk="gwr-dg-room"]', '');
        step('diag: channels 11–26 with the Wi-Fi above them: 15 now and disturbed, 25 proposed, no network names', await page.evaluate((s) => {
          const svg = document.querySelector(s + ' .gwr-dg-chsvg');
          const bars = [...svg.querySelectorAll('.gwr-dg-zb')];
          const by = (c) => bars.find((b) => b.getAttribute('data-ch') === String(c)).getAttribute('data-state');
          return bars.length === 16 && by(15) === 'current-bad' && by(25) === 'best' && by(16) === 'off' && by(20) === 'ok'
            && svg.querySelectorAll('[data-diag-wifi]').length === 4 && /WLAN 3 · −45/.test(svg.textContent)
            && /WLAN gemessen vor 6 Min\. · eingebautes WLAN des Pi/.test(document.querySelector(s + ' [data-diag-wifi-at]').textContent);
        }, sec));
        step('diag: sources of interference at the gateway', await page.evaluate((s) => {
          const c = (k) => document.querySelector(s + ' [data-diag-check="' + k + '"]');
          return c('usb3').getAttribute('data-ok') === 'no' && /USB-Festplatte an einer blauen Buchse/.test(c('usb3').textContent)
            && c('undervoltage').getAttribute('data-ok') === 'no' && /Seit dem Start 3-mal/.test(c('undervoltage').textContent)
            && c('wifi').getAttribute('data-ok') === 'yes' && /deCONZ neu gestartet: 2-mal in 7 Tagen/.test(c('restarts').textContent) && /Funkmodul getrennt/.test(c('restarts').textContent)
            && /Bluetooth an, nur Mithören/.test(c('bluetooth').textContent) && /Zurückgespielte Sicherung vom 06\.11\.2026/.test(c('backup').textContent);
        }, sec));
        await shot(page, 'gwdiag-light', true);
        await page.click(sec + ' [data-fk="gwr-dg-wifi"]');
        step('diag: "WLAN neu messen" asks the gateway (rescan) and redraws the channels', await until(page, (s) => document.querySelectorAll(s + ' [data-diag-wifi]').length === 1, sec) && st.wifi === 1);
        await page.click(sec + ' [data-fk="gwr-dg-refresh"]');
        await page.waitForTimeout(800);
        step('diag: "Neu prüfen" asks with refresh', st.refresh === 1, 'refresh ' + st.refresh);

        // ── the change of the channel ──
        await page.click(sec + ' [data-fk="gwr-dg-change"]');
        step('diag/chg: locked while the home alarm is armed, with the way to the alarm', await until(page, () => {
          const d = document.querySelector('[data-diag-channel-dialog]');
          return !!d && d.getAttribute('data-view') === 'locked' && !!d.querySelector('[data-diag-locked="alarm_armed"]') && /Hausalarm ist scharf/.test(d.textContent) && !!d.querySelector('a[href$="/wlan"]');
        }));
        await page.keyboard.press('Escape');
        st.lock = null;
        await page.click(sec + ' [data-fk="gwr-dg-change"]');
        step('diag/chg: the plan — now 15 under Wi-Fi, new 25 free, affected routers and battery devices, the tip about the Wi-Fi router', await until(page, () => {
          const d = document.querySelector('[data-diag-channel-dialog]');
          return !!d && d.getAttribute('data-view') === 'plan' && /15 · WLAN darüber \(−45 dBm\)/.test(d.querySelector('[data-diag-from]').textContent)
            && /25 · frei/.test(d.querySelector('[data-diag-to]').textContent) && /3 Router · 2 Batteriegeräte/.test(d.textContent)
            && /von Kanal 3 auf 1, 6 oder 11/.test(d.querySelector('[data-diag-tip]').textContent)
            && d.querySelector('[data-diag-backup]').checked && d.querySelector('[data-diag-backup]').disabled && d.querySelector('[data-diag-plan-ok]').disabled;
        }));
        await view(page, 'gwdiag-plan-light');
        await page.click('[data-diag-when="night"]');
        await page.click('[data-diag-ack]');
        await page.click('[data-diag-plan-ok]');
        step('diag/chg: "tonight at 03:00" → planned, sent with confirm', await until(page, () => {
          const d = document.querySelector('[data-diag-channel-dialog]');
          return !!d && d.getAttribute('data-view') === 'scheduled' && /Kanal 25 ist für/.test(d.textContent);
        }) && JSON.stringify(st.change[0]) === JSON.stringify({ channel: 25, at: 'night', confirm: true }), JSON.stringify(st.change));
        await page.click('[data-diag-cancel]');
        step('diag/chg: the planned change cancelled', await until(page, () => !document.querySelector('[data-diag-channel-dialog]')) && st.cancel === 1);
        await page.click(sec + ' [data-fk="gwr-dg-change"]');
        await until(page, () => { const d = document.querySelector('[data-diag-channel-dialog]'); return !!d && d.getAttribute('data-view') === 'plan'; });
        await page.click('[data-diag-ack]');
        await page.click('[data-diag-plan-ok]');
        step('diag/chg: now → the steps of the job', await until(page, () => {
          const d = document.querySelector('[data-diag-channel-dialog]');
          return !!d && d.getAttribute('data-view') === 'progress' && d.querySelectorAll('[data-diag-steps] .gwr-step').length === 4;
        }) && st.change[1] && st.change[1].at === 'now');
        step('diag/chg: the check — one device did not follow, "Neu koppeln …" and "Zurück auf Kanal 15"', await until(page, (mac) => {
          const d = document.querySelector('[data-diag-channel-dialog]');
          return !!d && d.getAttribute('data-view') === 'check' && /Kanal 25 · 1 Gerät fehlt noch/.test(d.textContent)
            && !!d.querySelector('[data-diag-missing="' + mac + '"]') && /Batterie 64 %/.test(d.textContent) && /meldet sonst alle 50 min/.test(d.textContent)
            && !!d.querySelector('[data-diag-back-to="15"]');
        }, MOTION, 25000));
        await view(page, 'gwdiag-check-light');
        await page.click('[data-diag-missing="' + MOTION + '"] button');
        await until(page, () => !!document.querySelector('[data-diag-repair-go]'));
        await page.click('[data-diag-repair-go]');
        step('diag/chg: "Neu koppeln" opens the network for 3 minutes', await until(page, () => /3 Minuten offen/.test((document.querySelector('[data-diag-repair-status]') || {}).textContent || '')) && st.pair === 1);
        await page.keyboard.press('Escape');
        await page.keyboard.press('Escape');
        await until(page, () => !document.querySelector('[data-diag-channel-dialog]'));

        // ── dark, 390 px ──
        await theme(page, 'dark');
        await shot(page, 'gwdiag-dark', true);
        await page.setViewportSize({ width: 390, height: 900 });
        await page.waitForTimeout(400);
        step('diag: 390 px without sideways scroll', (await overflow(page)) <= 1, 'overflow ' + await overflow(page));
        // nothing of the section sticks out to the right (the device table scrolls in its own box)
        const out = await page.evaluate((s) => [...document.querySelectorAll(s + ' .gwr-dg-part, ' + s + ' .gwr-dg-top, ' + s + ' .gwr-dg-f, ' + s + ' .gwr-dg-tablewrap, ' + s + ' .gwr-dg-chbox')]
          .filter((n) => n.getBoundingClientRect().right > window.innerWidth + 1).map((n) => n.className), sec);
        step('diag: 390 px — every part of the section fits the screen', out.length === 0, JSON.stringify(out.slice(0, 5)));
        await shot(page, 'gwdiag-390-dark', true);
        await page.setViewportSize({ width: 1440, height: 1000 });

        // ── zigbee2mqtt: network map, only the recommendation ──
        const put = await api(page, 'PUT', '/api/v1/gateways/' + GW + '/features', { radio: { stack: 'zigbee2mqtt' } });
        step('diag/z2m: zigbee2mqtt chosen (real PUT)', put.status === 200, 'status ' + put.status);
        await heartbeat('1.67.0', [...CAPS, 'radio-diag', 'radio-channel', 'radio-netmap']);
        withDb((db) => {
          const r = db.prepare('SELECT last_health FROM gateway_meta WHERE peer_id = ?').get(GW);
          const h = JSON.parse(r.last_health);
          h.telemetry.features.radio.zigbee2mqtt = { want: true, service: 'managed', state: 'running', broker: 'ok', model: 'Sonoff ZBDongle-E', adapter: 'ember', channel: 15, devices: 5, recent: [] };
          db.prepare('UPDATE gateway_meta SET last_health = ? WHERE peer_id = ?').run(JSON.stringify(h), GW);
        });
        st.stack = 'zigbee2mqtt';
        await fresh(page);
        await page.reload();
        await goTab(page, GW, 'radio');
        await theme(page, 'light');
        step('diag/z2m: the network map — Pi in the middle, lines by LQI, end devices dashed at their router', await until(page, (s) => {
          const m = document.querySelector(s + ' [data-diag-netmap] svg');
          if (!m) return false;
          const links = [...m.querySelectorAll('.gwr-dg-link')];
          return m.querySelectorAll('[data-diag-node]').length === 5 && links.length === 4
            && links.filter((l) => l.getAttribute('stroke-dasharray')).length === 2 && links.some((l) => l.getAttribute('data-tone') === 'weak') && links.some((l) => l.getAttribute('data-tone') === 'good');
        }, sec, 25000));
        step('diag/z2m: LQI in the list, the router "Über wen", only the recommendation for the channel', await page.evaluate(([s, mac]) => {
          const row = document.querySelector(s + ' [data-diag-device="' + mac + '"]');
          return /LQI 41 · schwach$/.test(row.querySelectorAll('td')[2].textContent) && /Lampe Wintergarten 1/.test(row.querySelectorAll('td')[5].textContent)
            && !document.querySelector(s + ' [data-fk="gwr-dg-change"]') && /Empfehlung: Kanal 25/.test(document.querySelector(s + ' [data-diag-z2m-channel]').textContent);
        }, [sec, MOTION]));
        await shot(page, 'gwdiag-z2m-light', true);
      } finally {
        await page.unroute(base + '**').catch(() => {});
        await api(page, 'POST', '/api/v1/settings/language', { language: lang0 }).catch(() => {});
        withDb((db) => {
          if (old) {
            db.prepare('UPDATE gateway_meta SET api_token_hash = ?, last_health = ?, last_seen_at = ?, first_seen_at = ?, alive = ? WHERE peer_id = ?')
              .run(old.api_token_hash, old.last_health, old.last_seen_at, old.first_seen_at, old.alive, GW);
            if (old.features) db.prepare('UPDATE gateway_features SET settings = ? WHERE peer_id = ?').run(old.features, GW);
            else db.prepare('DELETE FROM gateway_features WHERE peer_id = ?').run(GW);
          }
        });
      }

      async function view(p, name) {
        await shot(p, name, false);
      }
    },
  };
};
