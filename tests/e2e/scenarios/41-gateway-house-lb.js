'use strict';

// Gateways › detail › tab "Notleitung & DHCP" › card „Haus-Failover“ › „Lastverteilung (zwei Router-Adressen)“ (step 6;
// public/js/gateway-house.js, docs/feature-house-failover.md §10).
//
// No mocks: the two seeded gateways become one home network and report like real gateways (with the capability
// house-lb) through the gateway API. Step 3 and the backup line are written directly, step 5 is switched on through the
// admin API. The admin then sets up the load balancing in the portal: address B inside the DHCP range is refused, the
// suggestion is free; the switch → features.house.b with crossed priorities, DHCP option 3 per device (proposal
// alternating); one device moved to B — the choice survives a redraw; the heartbeats show who holds A and B; "nas" gone →
// "home" holds both → „Adresse B übernommen von …“; back → „wieder bei …“; light/dark, 390 px; „Lastverteilung aus“ with
// the lease hint → fallback (DHCP all on A, B stays). Addresses from RFC 5737 only.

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

const MIN = 60 * 1000;
const DEV = { cam: '00:00:5e:00:53:71', gong: '00:00:5e:00:53:72', hub: '00:00:5e:00:53:73', alarm: '00:00:5e:00:53:74' };

module.exports = (ctx) => {
  const { BASE, FIXTURES, step, shot, api, loadFresh } = ctx;
  const until = (page, fn, arg, ms = 8000) => page.waitForFunction(fn, arg, { timeout: ms }).then(() => true).catch(() => false);
  const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  const theme = async (page, mode) => {
    await page.evaluate((m) => { try { localStorage.setItem('gc-theme-mode', m); } catch (_) { /* ignore */ } document.documentElement.setAttribute('data-theme', m); }, mode);
    await page.waitForTimeout(150);
  };
  const cardShot = async (page, name) => {
    await page.waitForTimeout(250);
    const el = await page.$('[data-house]');
    if (el) await el.screenshot({ path: path.join(process.env.E2E_OUT || path.join(process.env.GC_DATA_DIR || '.', 'e2e-out'), name + '.png') }).catch(() => {});
    else await shot(page, name, false);
  };
  const reload = (page, id) => page.evaluate((i) => window.GCGatewayHouse.refresh(i), id);

  return {
    async gatewayhouselb(page) {
      const P = FIXTURES.gateways.home;
      const S = FIXTURES.gateways.nas;
      const ping = await page.request.fetch(BASE + '/api/v1/ping');
      if (ping.status() !== 200) await ctx.login(page);
      await page.setViewportSize({ width: 1440, height: 1000 });

      const tokens = {};
      const IPS = { [P]: '198.51.100.20', [S]: '198.51.100.21' };
      const VIP = '198.51.100.10';
      const ok = withDb((db) => {
        const now = Date.now();
        for (const id of [P, S]) {
          tokens[id] = 'gc_gw_' + crypto.randomBytes(32).toString('hex');
          db.prepare("UPDATE peers SET enabled = 1 WHERE id = ? AND peer_type = 'gateway'").run(id);
          db.prepare('UPDATE gateway_meta SET api_token_hash = ?, platform = ?, alive = 1, last_seen_at = ? WHERE peer_id = ?').run('sha256:' + crypto.createHash('sha256').update(tokens[id]).digest('hex'), 'synology', now, id);
          for (const t of ['gateway_features', 'gateway_dns', 'dhcp_events', 'dhcp_leases', 'dhcp_ha_certs', 'uplink_events', 'netwatch_devices', 'gateway_pool_members']) db.prepare(`DELETE FROM ${t} WHERE peer_id = ?`).run(id);
        }
        db.prepare("INSERT OR IGNORE INTO gateway_pools (name, mode, failback_cooldown_s) VALUES ('e2e-house-lb', 'failover', 60)").run();
        const pool = db.prepare("SELECT id FROM gateway_pools WHERE name = 'e2e-house-lb'").get().id;
        for (const id of [P, S]) db.prepare('INSERT OR IGNORE INTO gateway_pool_members (pool_id, peer_id) VALUES (?, ?)').run(pool, id);
        const dhcp = { stage: 'on', rangeStart: '198.51.100.100', rangeEnd: '198.51.100.199', excludes: [], leaseKnownH: 72, leaseNewH: 12, dns: 'auto', dnsServers: [],
          reservations: [{ mac: DEV.gong, ip: '198.51.100.51', name: 'Türgong', guest: false }], reservationsChecked: true,
          net: { subnet: '198.51.100.0/24', router: '198.51.100.1', self: IPS[P] }, gen: 3, stageAt: now - 60 * MIN, ha: null };
        const uplink = (addr) => ({ enabled: true, router: '192.0.2.1', prefix: 24, address: addr, addressAuto: true, testIntervalMin: 30, limitMb: 500, testAt: 0 });
        db.prepare('INSERT INTO gateway_features (peer_id, settings, updated_at) VALUES (?, ?, ?)').run(P, JSON.stringify({ dhcp, uplink: uplink('192.0.2.254') }), now);
        db.prepare('INSERT INTO gateway_features (peer_id, settings, updated_at) VALUES (?, ?, ?)').run(S, JSON.stringify({ uplink: uplink('192.0.2.253') }), now);
        db.prepare('INSERT INTO gateway_dns (peer_id, settings, updated_at) VALUES (?, ?, ?)').run(P, JSON.stringify({ enabled: true }), now);
        const add = (mac, ip, name) => db.prepare(`INSERT INTO netwatch_devices (peer_id, mac, ip, name, status, guest, online, first_seen, last_seen, created_at)
          VALUES (?, ?, ?, ?, 'known', 0, 1, ?, ?, ?)`).run(P, mac, ip, name, now - 86400000, now, now);
        add(DEV.cam, '198.51.100.50', 'Kamera Einfahrt');
        add(DEV.gong, '198.51.100.51', 'Türgong');
        add(DEV.hub, '198.51.100.52', 'Smart-Home-Zentrale');
        add(DEV.alarm, '198.51.100.53', 'Alarmanlage');
        return true;
      });
      step('house lb: two seeded gateways in one home network, DHCP and backup line on', !!ok);
      const gw = async (id, p, body) => (await page.request.fetch(BASE + '/api/v1/gateway' + p, { method: 'POST', data: body, headers: { Authorization: 'Bearer ' + tokens[id] } })).status();
      const pullCfg = async (id) => (await page.request.fetch(BASE + '/api/v1/gateway/config', { headers: { Authorization: 'Bearer ' + tokens[id] } })).json();
      const heartbeat = (id, house = null) => gw(id, '/heartbeat', { uptime_s: 3600, telemetry: {
        gateway_version: '1.59.0', node_version: 'v24.0.0', runtime: 'container', cpu_cores: 2, mem_total: 2 * 1024 ** 3, mem_used: 600 * 1024 ** 2, state_dir_writable: true,
        lan_ip: IPS[id], default_gateway_ip: '198.51.100.1', lan_subnets: [{ iface: 'eth0', cidr: '198.51.100.0/24', primary: true }],
        capabilities: ['netwatch', 'failover-uplink', 'platform-check', 'dhcp', 'dhcp-ha', 'house-failover', 'house-lb'],
        platformCheck: {
          failoverUplink: { ok: true, reason: null, counter: 'iptables' },
          routing: { ok: true, reason: null, hints: [], backend: 'legacy', forward: 'on', policy: true },
          vip: { ok: true, reason: null, hints: [], keepalived: true, multicast: true },
          dhcp: { ok: true, reason: null, hints: [], port67: id === P ? 'own' : 'free', kea: true },
          address: { ok: true, reason: null, hints: [], mode: 'static', evidence: ['permanent'] },
        },
        platformCheckRun: { at: Date.now() - MIN, durationMs: 4000, trigger: 'start', handled: 0, running: false, skipped: [] },
        uplink: { enabled: true, state: 'standby', active: 'lan', backup: { state: 'ok', lastTestOk: true }, bytes: { gwToday: 0, gwMonth: 0 }, limitBytes: 500 * 1024 * 1024 },
        dhcp: { service: 'ready', mode: id === P ? 'on' : 'off', gen: 3, applied: 3, problem: null, state: id === P ? 'running' : 'idle', kea: { version: '2.6.5', running: id === P },
          address: { ok: true, mode: 'static', evidence: ['permanent'], at: Date.now() } },
        ...(house ? { house } : {}),
      } });
      const houseTel = (a, b, o = {}) => ({ enabled: true, mode: 'on', gen: 2, state: 'active', role: a ? 'master' : 'backup', holds: a, path: 'lan', devices: 4, devBytes: [0, 0, 0, 0], bytes: { today: 0, month: 0 },
        keepalived: { running: true, restarts: 0 }, hints: [], problem: null, lb: true, vips: [{ name: 'A', role: a ? 'master' : 'backup', holds: a }, { name: 'B', role: b ? 'master' : 'backup', holds: b }], ...o });

      await page.goto(BASE + '/gateways');
      const lang0 = await page.evaluate(() => document.documentElement.lang || 'en');
      await api(page, 'POST', '/api/v1/settings/language', { language: 'de' });
      try {
        step('house lb: heartbeats of both gateways', (await heartbeat(P)) === 200 && (await heartbeat(S)) === 200);
        // step 5 on through the admin API (its own scenario covers the form)
        const put = await api(page, 'PUT', `/api/v1/gateways/${P}/house`, { vip: VIP, members: [P, S], devices: [DEV.cam, DEV.gong, DEV.hub, DEV.alarm] });
        const en = await api(page, 'POST', `/api/v1/gateways/${P}/house/enable`);
        step('house lb: the house failover is on (step 5)', put.status === 200 && en.status === 200, `${put.status}/${en.status}`);
        await loadFresh(page, `${BASE}/gateways#gw/${P}/lte`);
        step('house lb: the section is offered (two capable gateways online), the switch waits for address B', await until(page, () => {
          const s = document.querySelector('[data-house-lb]');
          const sw = document.querySelector('[data-house-lb-switch]');
          return s && s.getAttribute('data-house-lb-offered') === '1' && /Lastverteilung \(zwei Router-Adressen\)/.test(s.textContent) && sw && sw.disabled && /nicht schneller/.test(s.textContent);
        }));
        await page.fill('#ghf-vip-b', '198.51.100.150');
        step('house lb: address B in the DHCP range is refused right away', await until(page, () => /DHCP-Bereich/.test((document.querySelector('[data-house-vip-b-msg]') || {}).textContent || '')));
        await page.fill('#ghf-vip-b', VIP);
        step('house lb: address B = address A is refused', await until(page, () => /unterscheiden/.test((document.querySelector('[data-house-vip-b-msg]') || {}).textContent || '')));
        await page.click('[data-fk="ghf-vip-b-take"]');
        const vipB = await page.inputValue('#ghf-vip-b');
        step('house lb: the suggestion is free, outside the range and not A', /^198\.51\.100\.\d+$/.test(vipB) && vipB !== VIP && !(Number(vipB.split('.')[3]) >= 100 && Number(vipB.split('.')[3]) <= 199), vipB);
        await page.click('[data-fk="ghf-vip-b-save"]');
        step('house lb: saved → the checklist is green, the switch is free', await until(page, () => {
          const r = document.querySelector('[data-house-lb-ready]');
          const sw = document.querySelector('[data-house-lb-switch]');
          return r && r.getAttribute('data-house-lb-ready') === '1' && sw && !sw.disabled;
        }));
        await cardShot(page, 'gatewayhouselb-1-einrichten');
        await page.click('[data-house-lb-switch]');
        await page.click('.gcd-ok');
        step('house lb: switched on; the proposal alternates A, B, A, B', await until(page, () => {
          const s = document.querySelector('[data-house-lb]');
          const c = document.querySelector('[data-house-lb-count]');
          return s && s.getAttribute('data-house-lb') === 'on' && c && c.getAttribute('data-house-lb-count') === '2/2';
        }));
        const cp = await pullCfg(P);
        const cs = await pullCfg(S);
        step('house lb: config pull: crossed priorities (A 150/100, B 100/150), the same VRID for B, DHCP option 3 per device',
          cp.features.house.b && cs.features.house.b && cp.features.house.priority === 150 && cp.features.house.b.priority === 100 && cs.features.house.priority === 100 && cs.features.house.b.priority === 150
          && cp.features.house.b.vrid === cs.features.house.b.vrid && cp.features.house.b.vip === vipB && cp.features.dhcp.house.routerB === vipB
          && cp.features.dhcp.house.devices.map((d) => d.via).join('') === 'ABAB', JSON.stringify(cp.features.dhcp.house && cp.features.dhcp.house.devices.map((d) => d.via)));

        // move the hub to B — the unsaved choice survives a redraw (a heartbeat refreshes the card)
        await page.selectOption(`[data-house-via="${DEV.hub}"]`, 'B');
        await reload(page, P);
        step('house lb: the unsaved choice survives a redraw', await until(page, (m) => {
          const sel = document.querySelector(`[data-house-via="${m}"]`);
          return sel && sel.value === 'B' && /nicht gespeichert/.test(document.querySelector(`[data-house-lb-device="${m}"]`).textContent);
        }, DEV.hub));
        await page.click('[data-fk="ghf-lb-dist-save"]');
        step('house lb: saved — A 1 device, B 3 devices; the DHCP gives the hub address B', await until(page, () => (document.querySelector('[data-house-lb-count]') || {}).getAttribute && document.querySelector('[data-house-lb-count]').getAttribute('data-house-lb-count') === '1/3')
          && (await pullCfg(P)).features.dhcp.house.devices.find((d) => d.mac === DEV.hub).via === 'B');

        // the heartbeats: "home" holds A, "nas" holds B
        await heartbeat(P, houseTel(true, false));
        await heartbeat(S, houseTel(false, true));
        await reload(page, P);
        step('house lb: "home" holds A, "nas" holds B; tag „verteilt“', await until(page, (ids) => {
          const a = document.querySelector('[data-house-holder]');
          const b = document.querySelector('[data-house-holder-b]');
          const tag = document.querySelector('[data-house-lb-tag]');
          return a && b && a.getAttribute('data-house-holder') === String(ids[0]) && b.getAttribute('data-house-holder-b') === String(ids[1]) && tag && tag.getAttribute('data-house-lb-tag') === 'ghf.lb.tag.on';
        }, [P, S]));
        await cardShot(page, 'gatewayhouselb-2-verteilt');

        // "nas" is gone: "home" holds both
        const T = Date.now();
        await gw(P, '/uplink', { events: [{ id: 'e2e-lb-1', kind: 'house_role', role: 'master', path: 'lan', vip: 'A', at: T - 60000 }] });
        await gw(S, '/uplink', { events: [{ id: 'e2e-lb-2', kind: 'house_role', role: 'master', path: 'lan', vip: 'B', at: T - 50000 }] });
        await gw(P, '/uplink', { events: [{ id: 'e2e-lb-3', kind: 'house_role', role: 'master', path: 'lan', vip: 'B', at: T - 20000 }] });
        await heartbeat(P, houseTel(true, true));
        withDb((db) => db.prepare('UPDATE gateway_meta SET alive = 0, last_seen_at = ? WHERE peer_id = ?').run(Date.now() - 5 * MIN, S));
        await loadFresh(page, `${BASE}/gateways#gw/${P}/lte`);
        step('house lb: "home" holds A and B; tag „ein Gateway hält beide“', await until(page, (p) => {
          const b = document.querySelector('[data-house-holder-b]');
          const tag = document.querySelector('[data-house-lb-tag]');
          return b && b.getAttribute('data-house-holder-b') === String(p) && tag && tag.getAttribute('data-house-lb-tag') === 'ghf.lb.tag.one';
        }, P, 12000));
        const notice = () => withDb((db) => db.prepare("SELECT details FROM activity_log WHERE event_type = 'house_router' ORDER BY id DESC LIMIT 1").get()) || null;
        const moved = notice();
        step('house lb: notice „Adresse B übernommen von …“ (without an address)', !!moved && /Adresse B übernommen von/.test(moved.details) && !/198\.51\.100\.|192\.0\.2\./.test(JSON.parse(moved.details).push.body));
        await theme(page, 'dark');
        await cardShot(page, 'gatewayhouselb-3-beide-dunkel');
        await theme(page, 'light');

        // "nas" back: takes B back after the waiting time
        withDb((db) => db.prepare('UPDATE gateway_meta SET alive = 1, last_seen_at = ? WHERE peer_id = ?').run(Date.now(), S));
        await gw(S, '/uplink', { events: [{ id: 'e2e-lb-4', kind: 'house_role', role: 'master', path: 'lan', vip: 'B', at: Date.now() }] });
        await heartbeat(P, houseTel(true, false));
        await heartbeat(S, houseTel(false, true));
        const back = notice();
        step('house lb: notice „Adresse B wieder bei …“', !!back && /Adresse B wieder bei/.test(back.details));
        await reload(page, P);
        await page.setViewportSize({ width: 390, height: 900 });
        await page.waitForTimeout(300);
        step('house lb: 390 px without sideways scroll', (await overflow(page)) <= 1, 'overflow ' + (await overflow(page)));
        await cardShot(page, 'gatewayhouselb-390');
        await page.setViewportSize({ width: 1440, height: 1000 });

        // the fallback „Lastverteilung aus“
        await page.click('[data-house-lb-switch]');
        step('house lb: the off dialog explains the lease renewal', await until(page, () => {
          const b = document.querySelector('.ghf-lb-off-dlg');
          return b && /Lease-Verlängerung/.test(b.textContent);
        }));
        await page.click('[data-fk="ghf-lb-off-ok"]');
        step('house lb: the fallback runs (0 of 3 devices on B)', await until(page, () => {
          const s = document.querySelector('[data-house-lb]');
          return s && s.getAttribute('data-house-lb') === 'drain' && /0 von 3 Geräten an Adresse B/.test(s.textContent);
        }));
        const cd = await pullCfg(P);
        step('house lb: DHCP gives every device A again, the gateways keep B for now', !cd.features.dhcp.house.routerB && cd.features.dhcp.house.devices.every((d) => !d.via) && !!cd.features.house.b);
        await cardShot(page, 'gatewayhouselb-4-rueckfall');
      } finally {
        withDb((db) => {
          db.prepare('UPDATE gateway_meta SET alive = 1, last_seen_at = ? WHERE peer_id IN (?, ?)').run(Date.now(), P, S);
          for (const id of [P, S]) for (const t of ['gateway_features', 'gateway_dns', 'uplink_events', 'netwatch_devices', 'gateway_pool_members', 'dhcp_leases']) db.prepare(`DELETE FROM ${t} WHERE peer_id = ?`).run(id);
          db.prepare("DELETE FROM gateway_pools WHERE name = 'e2e-house-lb'").run();
        });
        await api(page, 'POST', '/api/v1/settings/language', { language: lang0 === 'de' ? 'de' : 'en' });
      }
    },
  };
};
