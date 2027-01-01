'use strict';

// Gateways › detail › tab "Notleitung & DHCP" › card "DHCP" › section „Ausfallschutz“ (step 4, DHCP-HA;
// public/js/gateway-dhcp.js, docs/feature-home-dhcp.md).
//
// No mocks: the two seeded gateways become one home network (one pool) and report like real gateways through the
// gateway API. Gateway "home" already hands out the addresses (step 3, written directly); the admin picks gateway
// "nas" as standby in the portal (only gateways with `dhcp-ha`, a passed self-test and a fixed address can be
// chosen), both report their certificates → features.dhcp with `ha` for both, the standby only after the primary
// runs with the hook; both hot-standby → "Ausfallschutz aktiv" instead of the weak point; the primary gone →
// "Adressvergabe übernommen von …" and the warning is back; light/dark, 390 px. Addresses from RFC 5737 only.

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
const CERTS = require('../../fixtures/dhcp-ha-certs.json');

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
  const reload = (page, id) => page.evaluate((i) => window.GCGatewayDhcp.refresh(i), id);

  return {
    async gatewaydhcpha(page) {
      const P = FIXTURES.gateways.home;
      const S = FIXTURES.gateways.nas;
      const ping = await page.request.fetch(BASE + '/api/v1/ping');
      if (ping.status() !== 200) await ctx.login(page);
      await page.setViewportSize({ width: 1440, height: 1000 });

      const tokens = {};
      const ok = withDb((db) => {
        for (const id of [P, S]) {
          tokens[id] = 'gc_gw_' + crypto.randomBytes(32).toString('hex');
          db.prepare("UPDATE peers SET enabled = 1 WHERE id = ? AND peer_type = 'gateway'").run(id);
          db.prepare('UPDATE gateway_meta SET api_token_hash = ?, platform = ? WHERE peer_id = ?').run('sha256:' + crypto.createHash('sha256').update(tokens[id]).digest('hex'), 'synology', id);
          for (const t of ['gateway_features', 'dhcp_events', 'dhcp_leases', 'dhcp_ha_certs', 'gateway_pool_members']) db.prepare(`DELETE FROM ${t} WHERE peer_id = ?`).run(id);
        }
        // one home network: the same gateway pool
        db.prepare("INSERT OR IGNORE INTO gateway_pools (name, mode, failback_cooldown_s) VALUES ('e2e-ha', 'failover', 60)").run();
        const pool = db.prepare("SELECT id FROM gateway_pools WHERE name = 'e2e-ha'").get().id;
        for (const id of [P, S]) db.prepare('INSERT OR IGNORE INTO gateway_pool_members (pool_id, peer_id) VALUES (?, ?)').run(pool, id);
        // step 3 is done on "home": it hands out the addresses
        const dhcp = { stage: 'on', rangeStart: '198.51.100.100', rangeEnd: '198.51.100.199', excludes: [], leaseKnownH: 72, leaseNewH: 12, dns: 'auto', dnsServers: [],
          reservations: [{ mac: '00:00:5e:00:53:51', ip: '198.51.100.51', name: 'Fernseher', guest: false }], reservationsChecked: true,
          net: { subnet: '198.51.100.0/24', router: '198.51.100.1', self: '198.51.100.20' }, gen: 3, stageAt: Date.now() - 60 * MIN, ha: null };
        db.prepare('INSERT INTO gateway_features (peer_id, settings, updated_at) VALUES (?, ?, ?)').run(P, JSON.stringify({ dhcp }), Date.now());
        return true;
      });
      step('dhcp-ha: two seeded gateways in one home network, "home" hands out (step 3)', !!ok);
      const gw = async (id, p, body) => (await page.request.fetch(BASE + '/api/v1/gateway' + p, { method: 'POST', data: body, headers: { Authorization: 'Bearer ' + tokens[id] } })).status();
      const pullCfg = async (id) => (await page.request.fetch(BASE + '/api/v1/gateway/config', { headers: { Authorization: 'Bearer ' + tokens[id] } })).json();
      const IPS = { [P]: '198.51.100.20', [S]: '198.51.100.21' };
      const heartbeat = (id, dhcp = {}, extra = {}) => gw(id, '/heartbeat', { uptime_s: 3600, telemetry: {
        gateway_version: '1.57.0', node_version: 'v24.0.0', runtime: 'container', cpu_cores: 2, mem_total: 2 * 1024 ** 3, mem_used: 600 * 1024 ** 2, state_dir_writable: true,
        lan_ip: IPS[id], default_gateway_ip: '198.51.100.1', lan_subnets: [{ iface: 'eth0', cidr: '198.51.100.0/24', primary: true }],
        capabilities: ['netwatch', 'failover-uplink', 'platform-check', 'dhcp', 'dhcp-ha'],
        platformCheck: {
          failoverUplink: { ok: true, reason: null, counter: 'iptables' },
          routing: { ok: true, reason: null, hints: [], backend: 'legacy', forward: 'on', policy: true },
          vip: { ok: true, reason: null, hints: [], keepalived: true, multicast: true },
          dhcp: { ok: true, reason: null, hints: [], port67: id === P ? 'own' : 'free', kea: true },
          dhcpServers: { ok: true, reason: null, hints: [], method: 'inform', servers: [], count: 0 },
          address: { ok: true, reason: null, hints: [], mode: 'static', evidence: ['permanent'] },
          dhcpHa: { ok: true, reason: null, hints: [], hook: true, port: 'free', partner: 'none', clock: 'ok', clockSkewS: 0.3, clockSource: 'internet' },
        },
        platformCheckRun: { at: Date.now() - MIN, durationMs: 4000, trigger: 'start', handled: 0, running: false, skipped: [] },
        dhcp: { service: 'ready', mode: id === P ? 'on' : 'off', gen: 3, applied: 3, problem: null, state: id === P ? 'running' : 'idle', kea: { version: '2.6.5', running: id === P },
          address: { ok: true, mode: 'static', evidence: ['permanent'], at: Date.now() }, ...dhcp },
        ...extra,
      } });

      await page.goto(BASE + '/gateways');
      const lang0 = await page.evaluate(() => document.documentElement.lang || 'en');
      await api(page, 'POST', '/api/v1/settings/language', { language: 'de' });
      try {
        step('dhcp-ha: heartbeats of both gateways', (await heartbeat(P)) === 200 && (await heartbeat(S)) === 200);
        await loadFresh(page, `${BASE}/gateways#gw/${P}/lte`);
        step('dhcp-ha: one gateway: the weak point and "Ausfallschutz einrichten"', await until(page, () => {
          const c = document.querySelector('[data-dhcp]');
          return c && /EINEM Gateway/.test(c.textContent) && !!document.querySelector('[data-dhcp-ha="off"] [data-fk="gdh-ha-setup"]');
        }));
        step('dhcp-ha: self-test row "DHCP-Ausfallschutz" with hook, partner and clock', await until(page, () => {
          const r = document.querySelector('[data-platform-check="dhcpHa"]');
          return r && r.getAttribute('data-status') === 'ok' && r.querySelectorAll('[data-platform-detail]').length === 3 && !document.querySelector('[data-platform-later]');
        }));
        await page.click('[data-fk="gdh-ha-setup"]');
        step('dhcp-ha: the role form offers "nas" as standby', await until(page, (s) => !!document.querySelector(`#gdh-ha-standby option[value="${s}"]:not([disabled])`), S));
        await cardShot(page, 'gatewaydhcpha-1-einrichten');
        await page.selectOption('#gdh-ha-standby', String(S));
        await page.click('[data-fk="gdh-ha-save"]');
        step('dhcp-ha: saved → the members table with primary and standby', await until(page, () => document.querySelectorAll('[data-dhcp-ha-member]').length === 2));

        // certificates (public only) → primary complete; standby waits until the primary runs with the hook
        step('dhcp-ha: both report their certificate', (await gw(P, '/dhcp', { events: [], ha: { cert: CERTS.a } })) === 200 && (await gw(S, '/dhcp', { events: [], ha: { cert: CERTS.b } })) === 200);
        const cp = await pullCfg(P);
        const cs0 = await pullCfg(S);
        step('dhcp-ha: config pull: primary with ha complete, standby pending', cp.features.dhcp.ha && cp.features.dhcp.ha.pending === false && cs0.features.dhcp.ha.role === 'standby' && cs0.features.dhcp.ha.pending === true);
        const T = Date.now();
        await gw(P, '/dhcp', { events: [{ id: 'e2e-ha-1', kind: 'ha_state', at: T - 9000, state: 'partner-down', prev: 'waiting', role: 'primary' }] });
        const cs1 = await pullCfg(S);
        step('dhcp-ha: the primary runs with the hook → the standby may start', cs1.features.dhcp.ha.pending === false && cs1.features.dhcp.self === '198.51.100.21');

        // both hot-standby → protected
        const live = (role, state, extra = {}) => ({ mode: 'on', state: 'running', kea: { version: '2.6.5', running: true }, ha: { role, pending: false, active: true, state, serving: role === 'primary', since: T - 5000,
          partner: { state: 'hot-standby', inTouch: true, interrupted: false, age: 2 }, beat: { reachable: true, ok: true, error: null, skewS: role === 'primary' ? 0.2 : -0.2, at: T }, syncAt: T - 4000, ...extra } });
        await heartbeat(P, live('primary', 'hot-standby'));
        await heartbeat(S, live('standby', 'hot-standby'));
        await gw(S, '/dhcp', { events: [], leases: { at: T, startedAt: T - 5000, list: [{ ip: '198.51.100.51', mac: '00:00:5e:00:53:51', hostname: 'tv', expires: T + 259000 * 1000, cltt: T - 1000 }] } });
        await reload(page, P);
        step('dhcp-ha: "Ausfallschutz aktiv" instead of the weak point; sync ok', await until(page, () => {
          const c = document.querySelector('[data-dhcp]');
          return c && /Ausfallschutz aktiv/.test(c.textContent) && !/EINEM Gateway/.test(c.textContent) && document.querySelector('[data-dhcp-ha-sync]').getAttribute('data-dhcp-ha-sync') === 'ok';
        }));
        step('dhcp-ha: members: primary answers, standby receives every lease', await until(page, () => /antwortet/.test(document.querySelector('[data-dhcp-ha-member="primary"]').textContent) && /bekommt jede Lease/.test(document.querySelector('[data-dhcp-ha-member="standby"]').textContent)));
        await cardShot(page, 'gatewaydhcpha-2-aktiv');
        await theme(page, 'dark');
        await cardShot(page, 'gatewaydhcpha-2-aktiv-dunkel');
        await theme(page, 'light');

        // the standby's own card
        await loadFresh(page, `${BASE}/gateways#gw/${S}/lte`);
        step('dhcp-ha: the standby\'s card names its primary', await until(page, () => !!document.querySelector('[data-dhcp-ha="standby"]') && /Standby im Ausfallschutz/.test(document.querySelector('[data-dhcp]').textContent)));

        // the primary is gone → the standby took over
        await gw(S, '/dhcp', { events: [{ id: 'e2e-ha-2', kind: 'ha_state', at: Date.now(), state: 'partner-down', prev: 'hot-standby', role: 'standby' }] });
        await heartbeat(S, live('standby', 'partner-down', { serving: true, partner: { state: 'unavailable', inTouch: false, interrupted: true, age: 40 }, beat: { reachable: false, ok: false, error: 'timeout', skewS: null, at: Date.now() } }));
        withDb((db) => db.prepare('UPDATE gateway_meta SET alive = 0, last_seen_at = ? WHERE peer_id = ?').run(Date.now() - 2 * MIN, P));
        await loadFresh(page, `${BASE}/gateways#gw/${P}/lte`);
        step('dhcp-ha: "Adressvergabe übernommen von nas…", the warning "Nur noch ein Gateway" is back', await until(page, () => {
          const c = document.querySelector('[data-dhcp]');
          return c && /Adressvergabe übernommen von/.test(c.textContent) && /Nur noch ein Gateway vergibt/.test(c.textContent);
        }, null, 12000));
        step('dhcp-ha: no backup button without a backup gateway', !(await page.$('[data-fk="gdh-ha-backup"]')));
        await cardShot(page, 'gatewaydhcpha-3-uebernommen');
        await page.setViewportSize({ width: 390, height: 900 });
        await page.waitForTimeout(300);
        step('dhcp-ha: 390 px without sideways scroll', (await overflow(page)) <= 1, 'overflow ' + (await overflow(page)));
        await cardShot(page, 'gatewaydhcpha-390');

        // the partner does it: it can become the first gateway, here and before the old one is deleted
        const taken = () => withDb((db) => JSON.parse((db.prepare('SELECT settings FROM gateway_features WHERE peer_id = ?').get(S) || { settings: '{}' }).settings).dhcp);
        step('dhcp-ha: first one offline: the partner can become the first gateway', await until(page, () => /feste Adresse/.test((document.querySelector('#gwe-tabpanel > [data-dhcp-take]:first-child') || {}).textContent || '')));
        await page.evaluate(() => window.scrollTo(0, 0));
        await shot(page, 'gatewaydhcpha-uebernahme-390', false);
        await page.click('[data-fk="gdh-take-wait"]');
        step('dhcp-ha: "Warten" closes the note and changes nothing', await until(page, () => !document.querySelector('[data-dhcp-take]')) && (taken() || { stage: 'off' }).stage === 'off');
        await page.evaluate((id) => { window.GCGatewayManage.run('gm-delete', id); }, P);
        const who = await page.waitForSelector('.gwm-next', { timeout: 6000 }).then((n) => n.textContent()).catch((e) => String(e));
        step('dhcp-ha: deleting asks who does it afterwards, the partner is chosen', /übernimmt/.test(who) && /Heimrouter/.test(who) && /nicht wieder ein/.test(who) && await page.isChecked('input[name="gwm-next"][value="partner"]'), who);
        await page.waitForTimeout(300);
        await shot(page, 'gatewaydhcpha-loeschen-390', false);
        await page.locator('[role="dialog"]:visible').last().locator('button:has-text("Abbrechen")').click();
        await loadFresh(page, `${BASE}/gateways#gw/${P}/lte`);
        await page.click('[data-fk="gdh-take"]');
        step('dhcp-ha: taken over: range and fixed address moved along, the old one stands by', await until(page, () => !!document.querySelector('[data-dhcp-ha="standby"]') && !document.querySelector('[data-dhcp-take]')) && taken().stage === 'on' && taken().reservations.length === 1 && taken().ha.standby.id === P);

        // deleted while both are online: only after the old one has stopped and the other one does it (the DELETE itself is caught)
        withDb((db) => {
          const d = taken();
          const first = { ...d, hold: null, leaving: false, net: { ...d.net, self: '198.51.100.20' }, ha: { ...d.ha, standby: { id: S, self: '198.51.100.21' }, backup: null } };
          for (const [id, v] of [[P, first], [S, { ...first, stage: 'off', ha: null }]]) db.prepare("UPDATE gateway_features SET settings = json_set(settings, '$.dhcp', json(?)) WHERE peer_id = ?").run(JSON.stringify(v), id);
        });
        await heartbeat(P, live('primary', 'hot-standby'));
        await heartbeat(S, live('standby', 'hot-standby'));
        withDb((db) => db.prepare('UPDATE gateway_meta SET alive = 1, last_seen_at = ? WHERE peer_id IN (?, ?)').run(Date.now(), P, S));
        const deleted = [];
        const catchDelete = (route) => { if (route.request().method() !== 'DELETE') return route.fallback(); deleted.push(route.request().url()); return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }); };
        await page.route('**/api/v1/peers/*', catchDelete);
        await loadFresh(page, `${BASE}/gateways#gw/${P}`);
        await page.waitForFunction(() => !!window.GCGatewayManage, null, { timeout: 8000 });
        await page.evaluate((id) => { window.GCGatewayManage.run('gm-delete', id); }, P);
        await page.waitForSelector('#gwm-delete-ip', { timeout: 6000 });
        await page.fill('#gwm-delete-ip', await page.getAttribute('#gwm-delete-ip', 'placeholder'));
        await page.click('#gwm-delete-ok');
        step('dhcp-ha: deleting waits until the old one has stopped', await until(page, () => /hört auf/.test(document.querySelector('#gwm-delete-status').textContent)) && !deleted.length);
        await page.waitForTimeout(300);
        await shot(page, 'gatewaydhcpha-loeschen-wartet-390', false);
        await heartbeat(P, { mode: 'off', gen: 0, applied: 0, serviceGen: 0, state: 'idle', kea: { version: '2.6.5', running: false } });
        await page.waitForTimeout(4000);
        const early = deleted.length;
        await heartbeat(S, live('standby', 'partner-down', { serving: true }));
        for (let i = 0; i < 20 && !deleted.length; i++) await page.waitForTimeout(500);
        step('dhcp-ha: … and until the other one does it', early === 0 && deleted.length === 1, `${early} ${deleted.length}`);
        await page.unroute('**/api/v1/peers/*', catchDelete);

        // both hand out addresses: on already before they came into one home
        withDb((db) => {
          const own = JSON.parse(db.prepare('SELECT settings FROM gateway_features WHERE peer_id = ?').get(S).settings);
          own.dhcp.ha = null;
          own.dhcp.hold = null;
          own.dhcp.net.self = '198.51.100.20';
          const other = { ...own, dhcp: { ...own.dhcp, reservations: [], net: { ...own.dhcp.net, self: '198.51.100.21' } } };
          for (const [id, v] of [[P, own], [S, other]]) db.prepare('INSERT INTO gateway_features (peer_id, settings, updated_at) VALUES (?, ?, ?) ON CONFLICT(peer_id) DO UPDATE SET settings = excluded.settings').run(id, JSON.stringify(v), Date.now());
        });
        await heartbeat(P);
        await heartbeat(S, { mode: 'on', state: 'running' });
        withDb((db) => db.prepare('UPDATE gateway_meta SET alive = 0, last_seen_at = ? WHERE peer_id = ?').run(Date.now() - 10 * MIN, S));
        await loadFresh(page, `${BASE}/gateways#gw/${P}/lte`);
        step('dhcp-ha: two hand out addresses: said at the top, with the way to the other one', await until(page, (sid) => {
          const n = document.querySelector('#gwe-tabpanel > [data-dhcp-twice]:first-child');
          return n && /beide Adressen/.test(n.textContent) && !!n.querySelector(`a[href="#gw/${sid}/lte"]`);
        }, S));
        await page.evaluate(() => window.scrollTo(0, 0));
        await shot(page, 'gatewaydhcpha-zwei-390', false);
        await page.click('[data-fk="gdh-twice-off"]');
        const box = page.locator('[role="dialog"]:visible, [role="alertdialog"]:visible, dialog[open]:visible').last();
        await box.waitFor({ timeout: 6000 });
        const said = await box.textContent();
        step('dhcp-ha: switching off here says what is lost and that the other one is offline', /Eine feste Adresse/.test(said) && /nicht erreichbar/.test(said), said.slice(0, 300));
        await page.waitForTimeout(300);
        await shot(page, 'gatewaydhcpha-zwei-aus-390', false);
        await box.locator('.btn-danger').click();
        step('dhcp-ha: switched off here: the note is gone', await until(page, () => document.querySelector('[data-dhcp]') && !document.querySelector('[data-dhcp-twice]')));
        await page.setViewportSize({ width: 1440, height: 1000 });
      } finally {
        withDb((db) => {
          db.prepare('UPDATE gateway_meta SET alive = 1, last_seen_at = ? WHERE peer_id IN (?, ?)').run(Date.now(), P, S);
          for (const id of [P, S]) for (const t of ['gateway_features', 'dhcp_ha_certs', 'gateway_pool_members']) db.prepare(`DELETE FROM ${t} WHERE peer_id = ?`).run(id);
          db.prepare("DELETE FROM gateway_pools WHERE name = 'e2e-ha'").run();
        });
        await api(page, 'POST', '/api/v1/settings/language', { language: lang0 === 'de' ? 'de' : 'en' });
      }
    },
  };
};
