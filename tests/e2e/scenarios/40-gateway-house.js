'use strict';

// Gateways › detail › tab "Notleitung & DHCP" › card „Haus-Failover“ (step 5; public/js/gateway-house.js,
// docs/feature-house-failover.md).
//
// No mocks: the two seeded gateways become one home network (one pool) and report like real gateways through the
// gateway API. Gateway "home" hands out the addresses (step 3, written directly), both have the backup line on, the
// DNS filter is on. The admin sets the card up in the portal: a router address inside the DHCP range is refused, the
// suggestion is free; "home" main gateway, "nas" reserve; a camera and the doorbell (the guest is hidden, the TV is
// "nicht empfohlen") → switch on → features.house for both, features.dhcp.house for the DHCP gateway; the heartbeats
// show who holds the address; "home" switches to LTE → „über LTE“ and the notice; "home" gone → "nas" holds it →
// „Router-Adresse gewechselt zu …“; „Haus-Failover ausschalten“ → the fallback; light/dark, 390 px. Addresses from
// RFC 5737 only.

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
const DEV = { cam: '00:00:5e:00:53:61', gong: '00:00:5e:00:53:62', tv: '00:00:5e:00:53:63', guest: '00:00:5e:00:53:64' };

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
    async gatewayhouse(page) {
      const P = FIXTURES.gateways.home;
      const S = FIXTURES.gateways.nas;
      const ping = await page.request.fetch(BASE + '/api/v1/ping');
      if (ping.status() !== 200) await ctx.login(page);
      await page.setViewportSize({ width: 1440, height: 1000 });

      const tokens = {};
      const IPS = { [P]: '198.51.100.20', [S]: '198.51.100.21' };
      const ok = withDb((db) => {
        const now = Date.now();
        for (const id of [P, S]) {
          tokens[id] = 'gc_gw_' + crypto.randomBytes(32).toString('hex');
          db.prepare("UPDATE peers SET enabled = 1 WHERE id = ? AND peer_type = 'gateway'").run(id);
          db.prepare('UPDATE gateway_meta SET api_token_hash = ?, platform = ?, alive = 1, last_seen_at = ? WHERE peer_id = ?').run('sha256:' + crypto.createHash('sha256').update(tokens[id]).digest('hex'), 'synology', now, id);
          for (const t of ['gateway_features', 'gateway_dns', 'dhcp_events', 'dhcp_leases', 'dhcp_ha_certs', 'uplink_events', 'netwatch_devices', 'gateway_pool_members']) db.prepare(`DELETE FROM ${t} WHERE peer_id = ?`).run(id);
        }
        db.prepare("INSERT OR IGNORE INTO gateway_pools (name, mode, failback_cooldown_s) VALUES ('e2e-house', 'failover', 60)").run();
        const pool = db.prepare("SELECT id FROM gateway_pools WHERE name = 'e2e-house'").get().id;
        for (const id of [P, S]) db.prepare('INSERT OR IGNORE INTO gateway_pool_members (pool_id, peer_id) VALUES (?, ?)').run(pool, id);
        // step 3 done on "home", the backup line on both, the DNS filter on
        const dhcp = { stage: 'on', rangeStart: '198.51.100.100', rangeEnd: '198.51.100.199', excludes: [], leaseKnownH: 72, leaseNewH: 12, dns: 'auto', dnsServers: [],
          reservations: [{ mac: DEV.gong, ip: '198.51.100.51', name: 'Türgong', guest: false }], reservationsChecked: true,
          net: { subnet: '198.51.100.0/24', router: '198.51.100.1', self: IPS[P] }, gen: 3, stageAt: now - 60 * MIN, ha: null };
        const uplink = (addr) => ({ enabled: true, router: '192.0.2.1', prefix: 24, address: addr, addressAuto: true, testIntervalMin: 30, limitMb: 500, testAt: 0 });
        db.prepare('INSERT INTO gateway_features (peer_id, settings, updated_at) VALUES (?, ?, ?)').run(P, JSON.stringify({ dhcp, uplink: uplink('192.0.2.254') }), now);
        db.prepare('INSERT INTO gateway_features (peer_id, settings, updated_at) VALUES (?, ?, ?)').run(S, JSON.stringify({ uplink: uplink('192.0.2.253') }), now);
        db.prepare('INSERT INTO gateway_dns (peer_id, settings, updated_at) VALUES (?, ?, ?)').run(P, JSON.stringify({ enabled: true }), now);
        // network watch: a camera, the doorbell, a TV, a guest's phone
        const add = (mac, ip, name, guest = 0) => db.prepare(`INSERT INTO netwatch_devices (peer_id, mac, ip, name, status, guest, online, first_seen, last_seen, created_at)
          VALUES (?, ?, ?, ?, 'known', ?, 1, ?, ?, ?)`).run(P, mac, ip, name, guest, now - 86400000, now, now);
        add(DEV.cam, '198.51.100.50', 'Kamera Einfahrt');
        add(DEV.gong, '198.51.100.51', 'Türgong');
        add(DEV.tv, '198.51.100.52', 'Fernseher');
        add(DEV.guest, '198.51.100.120', 'Handy Besuch', 1);
        return true;
      });
      step('house: two seeded gateways in one home network, "home" hands out the addresses, backup line on both', !!ok);
      const gw = async (id, p, body) => (await page.request.fetch(BASE + '/api/v1/gateway' + p, { method: 'POST', data: body, headers: { Authorization: 'Bearer ' + tokens[id] } })).status();
      const pullCfg = async (id) => (await page.request.fetch(BASE + '/api/v1/gateway/config', { headers: { Authorization: 'Bearer ' + tokens[id] } })).json();
      const heartbeat = (id, house = null, extra = {}) => gw(id, '/heartbeat', { uptime_s: 3600, telemetry: {
        gateway_version: '1.58.0', node_version: 'v24.0.0', runtime: 'container', cpu_cores: 2, mem_total: 2 * 1024 ** 3, mem_used: 600 * 1024 ** 2, state_dir_writable: true,
        lan_ip: IPS[id], default_gateway_ip: '198.51.100.1', lan_subnets: [{ iface: 'eth0', cidr: '198.51.100.0/24', primary: true }],
        capabilities: ['netwatch', 'failover-uplink', 'platform-check', 'dhcp', 'dhcp-ha', 'house-failover'],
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
        ...extra,
      } });
      const houseTel = (o) => ({ enabled: true, mode: 'on', gen: 1, state: 'active', role: 'backup', holds: false, path: 'lan', devices: 2, devBytes: [0, 0], bytes: { today: 0, month: 0 }, keepalived: { running: true, restarts: 0 }, hints: [], problem: null, ...o });

      await page.goto(BASE + '/gateways');
      const lang0 = await page.evaluate(() => document.documentElement.lang || 'en');
      await api(page, 'POST', '/api/v1/settings/language', { language: 'de' });
      try {
        step('house: heartbeats of both gateways', (await heartbeat(P)) === 200 && (await heartbeat(S)) === 200);
        await loadFresh(page, `${BASE}/gateways#gw/${P}/lte`);
        step('house: the card is active (not the greyed one) and off', await until(page, () => {
          const c = document.querySelector('[data-house]');
          return c && c.getAttribute('data-house') === 'off' && /Haus-Failover/.test(c.textContent) && !!document.querySelector('[data-fk="ghf-setup"]') && !document.querySelector('.gpc-off[data-gpc="house"]');
        }));
        await page.click('[data-fk="ghf-setup"]');
        step('house: the form: devices from the network watch, the guest hidden, the TV "nicht empfohlen"', await until(page, () => {
          const f = document.querySelector('[data-house-form]');
          return f && !!f.querySelector('[data-house-device="00:00:5e:00:53:61"]') && !f.querySelector('[data-house-device="00:00:5e:00:53:64"]')
            && /nicht empfohlen/.test(f.querySelector('[data-house-device="00:00:5e:00:53:63"]').textContent);
        }));
        // a router address inside the DHCP range: the card says why
        await page.fill('#ghf-vip', '198.51.100.150');
        step('house: an address in the DHCP range is refused right away', await until(page, () => /DHCP-Bereich/.test((document.querySelector('[data-house-vip-msg]') || {}).textContent || '')));
        await page.click('[data-fk="ghf-vip-take"]');
        const vip = await page.inputValue('#ghf-vip');
        step('house: the suggestion is outside the range', /^198\.51\.100\.\d+$/.test(vip) && !(Number(vip.split('.')[3]) >= 100 && Number(vip.split('.')[3]) <= 199), vip);
        await page.selectOption('#ghf-main', String(P));
        await page.check(`[data-house-reserve="${S}"]`);
        await page.check('[data-house-pick="00:00:5e:00:53:61"]');
        await page.check('[data-house-pick="00:00:5e:00:53:62"]');
        await cardShot(page, 'gatewayhouse-1-einrichten');
        await page.click('[data-fk="ghf-save"]');
        step('house: saved → the checklist is green', await until(page, () => document.querySelector('[data-house-ready]') && document.querySelector('[data-house-ready]').getAttribute('data-house-ready') === '1'));
        await page.click('[data-fk="ghf-enable"]');
        await page.click('.gcd-ok');
        step('house: switched on', await until(page, () => document.querySelector('[data-house]') && document.querySelector('[data-house]').getAttribute('data-house') === 'on'));
        const cp = await pullCfg(P);
        const cs = await pullCfg(S);
        step('house: config pull: features.house for both (150 / 100), the same password, dhcp.house on the DHCP gateway', cp.features.house && cs.features.house
          && cp.features.house.priority === 150 && cs.features.house.priority === 100 && cp.features.house.auth === cs.features.house.auth
          && cp.features.dhcp.house && cp.features.dhcp.house.router === vip && cp.features.dhcp.house.devices.length === 2);
        step('house: the password is not on the page', await page.evaluate((a) => !document.body.innerHTML.includes(a), cp.features.house.auth));

        // the heartbeats: "home" holds the address
        await heartbeat(P, houseTel({ role: 'master', holds: true }));
        await heartbeat(S, houseTel());
        await reload(page, P);
        step('house: "home" holds the address, way: landline', await until(page, (p) => {
          const h = document.querySelector('[data-house-holder]');
          const w = document.querySelector('[data-house-path]');
          return h && h.getAttribute('data-house-holder') === String(p) && w && w.getAttribute('data-house-path') === 'lan';
        }, P));
        await cardShot(page, 'gatewayhouse-2-aktiv');

        // the landline is gone: "home" goes over LTE
        const T = Date.now();
        await gw(P, '/uplink', { events: [{ id: 'e2e-house-1', kind: 'house_role', role: 'master', path: 'lan', at: T - 60000 }, { id: 'e2e-house-2', kind: 'house_path', path: 'lte', master: true, at: T - 30000 }] });
        await heartbeat(P, houseTel({ role: 'master', holds: true, path: 'lte', pathSince: T - 30000, devBytes: [300000, 120000], bytes: { today: 420000, month: 420000 } }));
        await reload(page, P);
        step('house: "über LTE" with the volume of the devices', await until(page, () => {
          const c = document.querySelector('[data-house]');
          return c && document.querySelector('[data-house-path]').getAttribute('data-house-path') === 'lte' && /über LTE/.test(c.textContent);
        }));
        const notice = (type) => withDb((db) => db.prepare('SELECT details FROM activity_log WHERE event_type = ? ORDER BY id DESC LIMIT 1').get(type)) || null;
        const lte = notice('house_lte');
        step('house: notice „Haus-Failover aktiv über LTE“ (without an address)', !!lte && /Haus-Failover aktiv über LTE/.test(lte.details) && !/198\.51\.100\.|192\.0\.2\./.test(JSON.parse(lte.details).push.body));
        await theme(page, 'dark');
        await cardShot(page, 'gatewayhouse-3-lte-dunkel');
        await theme(page, 'light');

        // "home" is gone: "nas" holds the address
        await gw(S, '/uplink', { events: [{ id: 'e2e-house-3', kind: 'house_role', role: 'master', path: 'lte', at: Date.now() }] });
        await heartbeat(S, houseTel({ role: 'master', holds: true, path: 'lte' }));
        withDb((db) => db.prepare('UPDATE gateway_meta SET alive = 0, last_seen_at = ? WHERE peer_id = ?').run(Date.now() - 5 * MIN, P));
        await loadFresh(page, `${BASE}/gateways#gw/${P}/lte`);
        step('house: "nas" holds the address, "home" offline', await until(page, (s) => {
          const h = document.querySelector('[data-house-holder]');
          return h && h.getAttribute('data-house-holder') === String(s) && /offline/.test(document.querySelector(`[data-house-member]`).textContent);
        }, S, 12000));
        const moved = notice('house_router');
        step('house: notice „Router-Adresse gewechselt zu …“', !!moved && /Router-Adresse gewechselt zu/.test(moved.details));
        await cardShot(page, 'gatewayhouse-4-gewechselt');
        await page.setViewportSize({ width: 390, height: 900 });
        await page.waitForTimeout(300);
        step('house: 390 px without sideways scroll', (await overflow(page)) <= 1, 'overflow ' + (await overflow(page)));
        await cardShot(page, 'gatewayhouse-390');
        await page.setViewportSize({ width: 1440, height: 1000 });

        // the fallback
        await page.click('[data-fk="ghf-disable"]');
        step('house: the fallback dialog explains the lease renewal', await until(page, () => {
          const b = document.querySelector('.ghf-back-dlg');
          return b && /Lease-Verlängerung/.test(b.textContent);
        }));
        await page.click('[data-fk="ghf-disable-ok"]');
        step('house: the fallback runs (0 of 2 devices), the address stays', await until(page, () => {
          const c = document.querySelector('[data-house]');
          return c && c.getAttribute('data-house') === 'drain' && /0 von 2 Geräten/.test(c.textContent);
        }));
        const cd = await pullCfg(P);
        step('house: DHCP names the home router again, the gateways keep the address (drain)', !cd.features.dhcp.house && cd.features.house && cd.features.house.mode === 'drain');
        await cardShot(page, 'gatewayhouse-5-rueckfall');
      } finally {
        withDb((db) => {
          db.prepare('UPDATE gateway_meta SET alive = 1, last_seen_at = ? WHERE peer_id IN (?, ?)').run(Date.now(), P, S);
          for (const id of [P, S]) for (const t of ['gateway_features', 'gateway_dns', 'uplink_events', 'netwatch_devices', 'gateway_pool_members']) db.prepare(`DELETE FROM ${t} WHERE peer_id = ?`).run(id);
          db.prepare("DELETE FROM gateway_pools WHERE name = 'e2e-house'").run();
        });
        await api(page, 'POST', '/api/v1/settings/language', { language: lang0 === 'de' ? 'de' : 'en' });
      }
    },
  };
};
