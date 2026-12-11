'use strict';

// Gateways › detail › tab "Notleitung & DHCP" › card "DHCP" (public/js/gateway-dhcp.js, docs/feature-home-dhcp.md).
//
// No mocks: the seeded gateway "e2e-gw-home" gets a known gateway token and reports like a real gateway through
// the gateway API (heartbeat with the self-test, the DHCP state, the network watch, events and leases). The admin
// side works with the real admin API: the guided switch-over step by step — without a fixed address the guide for
// the platform, then the range suggestion, reservations from the network watch (a guest included), "vorbereiten"
// with the counter-check (home router seen), "Heimrouter aus" → features.dhcp mode on in the config pull, the
// gateway reports "running" and leases → the lease list, the fallback dialog → stage off, features.dhcp gone.
// The weak point is always shown. Light/dark, 390 px without sideways scroll. Addresses from RFC 5737 only, MACs from
// the documentation range 00:00:5e:00:53:xx (RFC 7042; globally administered, so not "random").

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
const NET = { lan_ip: '198.51.100.20', default_gateway_ip: '198.51.100.1', lan_subnets: [{ iface: 'eth0', cidr: '198.51.100.0/24', primary: true }] };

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
    const el = await page.$('[data-dhcp]');
    if (el) await el.screenshot({ path: path.join(process.env.E2E_OUT || path.join(process.env.GC_DATA_DIR || '.', 'e2e-out'), name + '.png') }).catch(() => {});
    else await shot(page, name, false);
  };
  // the gateway reported something new: fresh data and a redraw (the tab polls every 10 s anyway)
  const reload = (page, id) => page.evaluate((i) => window.GCGatewayDhcp.refresh(i), id);

  return {
    async gatewaydhcp(page) {
      const GW = FIXTURES.gateways.home;
      const ping = await page.request.fetch(BASE + '/api/v1/ping');
      if (ping.status() !== 200) await ctx.login(page);
      await page.setViewportSize({ width: 1440, height: 1000 });

      const token = 'gc_gw_' + crypto.randomBytes(32).toString('hex');
      const hash = 'sha256:' + crypto.createHash('sha256').update(token).digest('hex');
      const ok = withDb((db) => {
        db.prepare("UPDATE peers SET enabled = 1 WHERE id = ? AND peer_type = 'gateway'").run(GW);
        db.prepare('UPDATE gateway_meta SET api_token_hash = ?, platform = ? WHERE peer_id = ?').run(hash, 'synology', GW);
        for (const t of ['netwatch_devices', 'gateway_features', 'dhcp_events', 'dhcp_leases']) db.prepare(`DELETE FROM ${t} WHERE peer_id = ?`).run(GW);
        return true;
      });
      step('dhcp: seeded gateway prepared with a known token', !!ok);
      const gw = async (p, body) => (await page.request.fetch(BASE + '/api/v1/gateway' + p, { method: 'POST', data: body, headers: { Authorization: 'Bearer ' + token } })).status();
      const pullCfg = async () => (await page.request.fetch(BASE + '/api/v1/gateway/config', { headers: { Authorization: 'Bearer ' + token } })).json();
      const heartbeat = (address, dhcp) => gw('/heartbeat', { uptime_s: 3600, telemetry: {
        gateway_version: '1.56.0', node_version: 'v24.0.0', runtime: 'container', cpu_cores: 2, mem_total: 2 * 1024 ** 3, mem_used: 600 * 1024 ** 2, state_dir_writable: true, ...NET,
        capabilities: ['netwatch', 'failover-uplink', 'platform-check', 'dhcp'],
        platformCheck: {
          failoverUplink: { ok: true, reason: null, counter: 'iptables' },
          routing: { ok: true, reason: null, hints: [], backend: 'legacy', forward: 'on', policy: true },
          vip: { ok: true, reason: null, hints: [], keepalived: true, multicast: true },
          dhcp: { ok: true, reason: null, hints: [], port67: 'free', kea: true },
          dhcpServers: { ok: true, reason: null, hints: [], method: 'inform', servers: [{ router: true, vendor: null }], count: 1 },
          address,
        },
        platformCheckRun: { at: Date.now() - MIN, durationMs: 4000, trigger: 'start', handled: 0, running: false, skipped: [] },
        dhcp: { service: 'ready', mode: 'off', gen: 0, applied: 0, problem: null, state: 'idle', kea: { version: '2.6.5', running: false }, ...dhcp },
      } });
      const NOSTATIC = { ok: false, reason: 'dhcp_client', hints: [], mode: 'dhcp_client', evidence: ['client_port'] };
      const STATIC = { ok: true, reason: null, hints: [], mode: 'static', evidence: ['permanent'] };

      await page.goto(BASE + '/gateways');
      const lang0 = await page.evaluate(() => document.documentElement.lang || 'en');
      const langSet = await api(page, 'POST', '/api/v1/settings/language', { language: 'de' });
      step('dhcp: page in German for the run', langSet.status === 200, 'status ' + langSet.status);
      try {
        const now = Date.now();
        step('dhcp: heartbeat without a fixed address (DHCP client on port 68)', await heartbeat(NOSTATIC, {}) === 200);
        const d = (mac, ip, hostname) => ({ mac, ip, vendor: null, hostname, randomMac: false, online: true, firstSeen: now - 30 * 24 * 60 * MIN, lastSeen: now - MIN, ports: [] });
        step('dhcp: the devices of the network watch', await gw('/netwatch', { scanAt: now - 5 * MIN, full: true, devices: [
          d('00:00:5e:00:53:51', '198.51.100.51', 'tv'), d('00:00:5e:00:53:52', '198.51.100.52', 'printer'), d('00:00:5e:00:53:53', '198.51.100.53', 'tablet-guest'),
        ] }) === 200);
        const list = (await api(page, 'GET', `/api/v1/gateways/${GW}/netwatch`)).body.devices;
        const set = (mac, body) => api(page, 'PUT', `/api/v1/gateways/${GW}/netwatch/devices/${list.find((x) => x.mac === mac).id}`, body);
        const named = await Promise.all([set('00:00:5e:00:53:51', { name: 'Fernseher', status: 'known' }), set('00:00:5e:00:53:52', { name: 'Drucker', status: 'known' }), set('00:00:5e:00:53:53', { name: 'Tablet Besuch', guest: true })]);
        step('dhcp: names and a guest in the network watch', named.every((r) => r.status === 200));

        await loadFresh(page, `${BASE}/gateways#gw/${GW}/lte`);
        step('dhcp: the card "DHCP" replaces the greyed card', await until(page, () => !!document.querySelector('[data-dhcp] .gdh-card, [data-dhcp]') && !document.querySelector('[data-platform="house"]')));
        step('dhcp: off by default, the weak point is shown', await until(page, () => {
          const c = document.querySelector('[data-dhcp]');
          return !!c && /aus/.test(c.querySelector('.gwe-top').textContent) && /EINEM Gateway/.test(c.textContent);
        }));
        step('dhcp: "Feste Adresse im Heimnetz" in "Was dieses Gateway kann": geht nicht', await until(page, () => {
          const r = document.querySelector('[data-platform-check="address"]');
          return r && r.getAttribute('data-status') === 'no';
        }));
        await page.click('[data-fk="gdh-setup"]');
        step('dhcp: assistant step 1 with the missing fixed address and the DSM guide first', await until(page, () => {
          const w = document.querySelector('[data-dhcp-wizard]');
          const row = document.querySelector('[data-dhcp-ready="address"]');
          const g = document.querySelector('[data-dhcp-guide="static"] details[open] summary');
          return w && w.getAttribute('data-dhcp-wizard') === '1' && row && row.getAttribute('data-ok') === '0' && g && /Synology/.test(g.textContent);
        }));
        await cardShot(page, 'gatewaydhcp-1-feste-adresse');
        const r0 = await api(page, 'POST', `/api/v1/gateways/${GW}/dhcp/prepare`);
        step('dhcp: the API refuses to prepare without a fixed address (409 no_static)', r0.status === 409 && r0.body.code === 'no_static');
        ctx.allow((p) => /\/dhcp\/prepare/.test(p.url || '') && p.status === 409);

        // ── fixed address now: step 2 ──
        await heartbeat(STATIC, {});
        await reload(page, GW);
        step('dhcp: with a fixed address step 2 (range) is next', await until(page, () => document.querySelector('[data-dhcp-wizard]') && document.querySelector('[data-dhcp-wizard]').getAttribute('data-dhcp-wizard') === '2'));
        await page.click('[data-fk="gdh-suggest"]');
        step('dhcp: the suggestion fills …100 – …199', await until(page, () => document.getElementById('gdh-f-rangeStart').value === '198.51.100.100' && document.getElementById('gdh-f-rangeEnd').value === '198.51.100.199'));
        await page.fill('#gdh-f-excludes', '198.51.100.150-198.51.100.159');
        await page.click('[data-fk="gdh-save"]');
        step('dhcp: range saved → step 3 (reservations)', await until(page, () => document.querySelector('[data-dhcp-wizard]').getAttribute('data-dhcp-wizard') === '3'));

        // ── step 3: reservations from the network watch, the guest included ──
        await page.click('[data-fk="gdh-res-watch"]');
        step('dhcp: three devices from the network watch, the guest marked', await until(page, () => document.querySelectorAll('[data-dhcp-res]').length === 3 && /Gast/.test(document.querySelector('[data-dhcp-res="00:00:5e:00:53:53"]').textContent)));
        await cardShot(page, 'gatewaydhcp-3-reservierungen');
        await page.click('[data-fk="gdh-res-save"]');
        step('dhcp: reservations checked → step 4 (prepare)', await until(page, () => document.querySelector('[data-dhcp-wizard]').getAttribute('data-dhcp-wizard') === '4'));
        const res = (await api(page, 'GET', `/api/v1/gateways/${GW}/dhcp`)).body.dhcp.settings.reservations;
        step('dhcp: the guest is a reservation too', res.length === 3 && res.some((r) => r.guest));

        // ── step 4: prepare → features.dhcp mode prepare; the gateway sees the home router ──
        await page.click('[data-fk="gdh-prepare"]');
        await until(page, () => /vorbereitet/.test(document.querySelector('[data-dhcp] .gwe-top').textContent));
        const c1 = await pullCfg();
        step('dhcp: config pull: features.dhcp mode prepare with range and reservations', c1.features && c1.features.dhcp && c1.features.dhcp.mode === 'prepare' && c1.features.dhcp.reservations.length === 3);
        await heartbeat(STATIC, { mode: 'prepare', gen: c1.features.dhcp.gen, applied: c1.features.dhcp.gen, state: 'prepared', reason: 'foreign_seen', foreign: { seen: true, alarm: false, count: 1, servers: [{ ip: '198.51.100.1', router: true }] } });
        await reload(page, GW);
        step('dhcp: prepared, home router seen → step 5 with the router guide', await until(page, () => document.querySelector('[data-dhcp-wizard]').getAttribute('data-dhcp-wizard') === '5' && !!document.querySelector('[data-dhcp-guide="router-off"]')));
        await cardShot(page, 'gatewaydhcp-5-heimrouter');

        // ── step 5: the home router is off → mode on ──
        step('dhcp: "Erledigt" only after the tick', await page.evaluate(() => document.querySelector('[data-fk="gdh-start"]').disabled));
        await page.check('#gdh-router-off');
        await page.click('[data-fk="gdh-start"]');
        await until(page, () => document.querySelector('[data-dhcp-wizard]') && Number(document.querySelector('[data-dhcp-wizard]').getAttribute('data-dhcp-wizard')) >= 6);
        const c2 = await pullCfg();
        step('dhcp: config pull: mode on', c2.features.dhcp && c2.features.dhcp.mode === 'on');
        await heartbeat(STATIC, { mode: 'on', gen: c2.features.dhcp.gen, applied: c2.features.dhcp.gen, state: 'waiting_foreign', reason: 'foreign_seen', foreign: { seen: true, alarm: false, count: 1, servers: [{ ip: '198.51.100.1', router: true }] } });
        await reload(page, GW);
        step('dhcp: waiting for the home router (amber)', await until(page, () => /wartet/.test(document.querySelector('[data-dhcp] .gwe-top').textContent)));

        // ── the gateway runs and devices get addresses ──
        const t = Date.now();
        step('dhcp: events and leases (gateway API)', await gw('/dhcp', { events: [{ id: 'e2e-1', kind: 'started', at: t - 4000, gen: c2.features.dhcp.gen }], leases: { at: t, startedAt: t - 5000, list: [
          { ip: '198.51.100.51', mac: '00:00:5e:00:53:51', hostname: 'tv', expires: t + 259000 * 1000, cltt: t - 1000 },
          { ip: '198.51.100.101', mac: '00:00:5e:00:53:99', hostname: 'laptop', expires: t + 43000 * 1000, cltt: t - 500 },
        ] } }) === 200);
        await heartbeat(STATIC, { mode: 'on', gen: c2.features.dhcp.gen, applied: c2.features.dhcp.gen, state: 'running', startedAt: t - 5000, startedOnce: true, foreign: { seen: false, alarm: false, count: 0, servers: [] }, kea: { version: '2.6.5', running: true }, leases: { active: 2, sinceStart: 2, at: t } });
        await reload(page, GW);
        step('dhcp: "DHCP läuft", assistant done, leases with name and "reserviert"', await until(page, () => {
          const c = document.querySelector('[data-dhcp]');
          const l = document.querySelector('[data-dhcp-lease="198.51.100.51"]');
          return /DHCP läuft/.test(c.querySelector('.gwe-top').textContent) && !document.querySelector('[data-dhcp-wizard]') && l && /Fernseher/.test(l.textContent) && /reserviert/.test(l.textContent);
        }));
        await cardShot(page, 'gatewaydhcp-7-laeuft');
        await theme(page, 'dark');
        await cardShot(page, 'gatewaydhcp-7-laeuft-dunkel');
        await theme(page, 'light');
        await page.setViewportSize({ width: 390, height: 900 });
        await page.waitForTimeout(300);
        step('dhcp: 390 px without sideways scroll', (await overflow(page)) <= 1, 'overflow ' + (await overflow(page)));
        const wide = await page.evaluate(() => {
          const c = document.querySelector('[data-dhcp]');
          const right = c.getBoundingClientRect().right;
          return [...c.querySelectorAll('*')].filter((e) => e.getBoundingClientRect().right > right + 1 && !e.closest('.gwl-log-wrap')).slice(0, 5)
            .map((e) => e.tagName.toLowerCase() + (e.className ? '.' + String(e.className).split(' ')[0] : '') + ':' + Math.round(e.getBoundingClientRect().right - right));
        });
        step('dhcp: 390 px: nothing of the card sticks out (tables scroll in their own box)', wide.length === 0, wide.join(' '));
        await cardShot(page, 'gatewaydhcp-390');
        await page.setViewportSize({ width: 1440, height: 1000 });

        // ── fallback ──
        await page.click('[data-fk="gdh-back"]');
        step('dhcp: the fallback dialog with the steps and the router guide', await until(page, () => {
          const b = document.querySelector('.gdh-back-dlg');
          return b && /Heimrouter/.test(b.textContent) && !!b.querySelector('[data-dhcp-guide="router-on"]');
        }));
        await page.waitForTimeout(600);
        await shot(page, 'gatewaydhcp-rueckfall', false);
        await page.click('[data-fk="gdh-back-ok"]');
        await until(page, () => !document.querySelector('.gdh-back-dlg'));
        const c3 = await pullCfg();
        step('dhcp: after the fallback features.dhcp is gone', !(c3.features && c3.features.dhcp));
        const v = (await api(page, 'GET', `/api/v1/gateways/${GW}/dhcp`)).body.dhcp;
        step('dhcp: stage off', v.settings.stage === 'off');
      } finally {
        await api(page, 'POST', '/api/v1/settings/language', { language: lang0 === 'de' ? 'de' : 'en' });
      }
    },
  };
};
