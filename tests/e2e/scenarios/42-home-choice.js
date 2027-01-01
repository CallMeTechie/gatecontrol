'use strict';

// Gateways › detail › tab "DNS-Filter": two gateways come together in one home and were set up differently (services/homeChoice.js,
// public/js/gateway-home.js): the question, both sides, saving before the answer, bringing back. 390 px and wide.

const path = require('node:path');

module.exports = (ctx) => {
  const { BASE, FIXTURES, step, shot, api, loadFresh } = ctx;
  const until = (page, fn, arg, ms = 8000) => page.waitForFunction(fn, arg, { timeout: ms }).then(() => true).catch(() => false);
  const withDb = (fn) => { const db = new (require('better-sqlite3'))(process.env.GC_DB_PATH || path.join(process.env.GC_DATA_DIR || '.', 'gatecontrol.db')); try { db.pragma('busy_timeout = 5000'); return fn(db); } finally { db.close(); } };
  return {
    async homechoice(page) {
      const [A, B] = [FIXTURES.gateways.home, FIXTURES.gateways.nas];
      if ((await page.request.fetch(BASE + '/api/v1/ping')).status() !== 200) await ctx.login(page);
      await page.setViewportSize({ width: 390, height: 900 });
      await page.goto(BASE + '/gateways');
      const lang0 = await page.evaluate(() => document.documentElement.lang || 'en');
      await api(page, 'POST', '/api/v1/settings/language', { language: 'de' });
      const gw = (id, method, rest, body) => api(page, method, `/api/v1/gateways/${id}/dns${rest}`, body);
      const kept = withDb((db) => db.prepare('SELECT * FROM gateway_dns WHERE peer_id IN (?, ?)').all(A, B));
      const names = withDb((db) => [A, B].map((id) => db.prepare('SELECT name FROM peers WHERE id = ?').get(id).name));
      const clean = () => withDb((db) => {
        db.prepare("DELETE FROM gateway_pools WHERE name = 'e2e-choice'").run();
        db.prepare('DELETE FROM gateway_pool_members WHERE peer_id IN (?, ?)').run(A, B);
        db.prepare('DELETE FROM gateway_dns WHERE peer_id IN (?, ?)').run(A, B);
        db.prepare("DELETE FROM netwatch_devices WHERE mac IN ('02:00:00:00:00:71', '02:00:00:00:00:72')").run();
        db.prepare("DELETE FROM settings WHERE key = 'home_choice'").run();
      });
      clean();
      const off = withDb((db) => db.prepare('SELECT id, enabled FROM peers WHERE id IN (?, ?)').all(A, B));
      const health = withDb((db) => db.prepare('SELECT peer_id, alive, last_seen_at, last_health FROM gateway_meta WHERE peer_id IN (?, ?)').all(A, B));
      withDb((db) => {
        db.prepare('UPDATE peers SET enabled = 1 WHERE id IN (?, ?)').run(A, B);
        for (const [id, ip] of [[A, '198.51.100.20'], [B, '198.51.100.21']]) db.prepare('UPDATE gateway_meta SET alive = 1, last_seen_at = ?, last_health = ? WHERE peer_id = ?').run(Date.now(), JSON.stringify({ telemetry: { gateway_version: '9.9.9', lan_ip: ip,
          capabilities: ['netwatch', 'inetq', 'dns', 'cache'], features: { dns: { enabled: true, running: true, state: 'running', listen: [ip], lastError: null } } } }), id);
      });
      const open = async (id) => {
        await loadFresh(page, `${BASE}/gateways#gw/${id}/dns`);
        return until(page, () => !!document.querySelector('#gwe-tabpanel .gwh-status, #gwe-tabpanel .gwe-big'));
      };
      try {
        const made = [
          await gw(A, 'PUT', '', { enabled: true, allowAll: ['schule.example.com'] }),
          await gw(A, 'POST', '/profiles', { name: 'Kinder', lists: ['ads', 'malware', 'adult'], schedules: [{ days: [1, 2, 3, 4, 5], from: '20:00', to: '07:00', block: 'all' }], users: [FIXTURES.users.member] }),
          await gw(B, 'PUT', '', { enabled: true, allowAll: ['lernen.example.com'] }),
          await gw(B, 'PUT', '/profiles/default', { lists: ['ads', 'malware', 'gambling'] }),
          await gw(B, 'POST', '/profiles', { name: 'Gäste', lists: [] }),
        ];
        step('home-choice: both gateways set up, each for itself', made.every((r) => r.status === 200), made.map((r) => r.status + JSON.stringify(r.body).slice(0, 120)).join());
        withDb((db) => {
          const pool = db.prepare("INSERT INTO gateway_pools (name, mode, failback_cooldown_s) VALUES ('e2e-choice', 'failover', 60)").run().lastInsertRowid;
          for (const id of [A, B]) db.prepare('INSERT INTO gateway_pool_members (pool_id, peer_id) VALUES (?, ?)').run(pool, id);
          const dev = db.prepare("INSERT INTO netwatch_devices (peer_id, mac, ip, name, owner_user_id, guest, status, decided_at, first_seen, last_seen, created_at) VALUES (?, ?, ?, ?, ?, ?, 'known', 1, 1, 1, 1)");
          dev.run(A, '02:00:00:00:00:71', '198.51.100.71', 'Tablet Kind', FIXTURES.users.member, 0);
          dev.run(B, '02:00:00:00:00:71', '198.51.100.71', 'Tablet Kind', null, 1);
        });
        await open(A);
        step('home-choice: one home now: the page asks which settings hold', await until(page, () => /Welche Einstellungen gelten zu Hause/.test((document.querySelector('[data-home-choice]') || {}).textContent || '')));
        await page.evaluate(() => window.scrollTo(0, 0));
        await shot(page, 'homechoice-1-frage-390', false);

        // saving before the answer
        await page.click('[data-fk="gwh-log"]');
        step('home-choice: saving asks first and says what the other one loses', await until(page, () => { const d = document.querySelector('.gwh-saveall'); return d && /Glücksspiel ist nicht mehr gesperrt/.test(d.textContent) && /Profil „Gäste“ fällt weg/.test(d.textContent); }));
        await page.waitForTimeout(300);
        await shot(page, 'homechoice-2-speichern-390', false);
        await page.locator('.gwh-saveall button:has-text("Abbrechen")').click();
        step('home-choice: left: the switch is off again, nothing saved', await until(page, () => document.querySelector('[data-fk="gwh-log"]').getAttribute('aria-checked') === 'false') && (await gw(A, 'GET', '')).body.settings.logQueries === false);

        // the server asking back is no fault of the page
        ctx.allow((p) => p.scenario === 'homechoice' && (p.status === 409 || /409/.test(p.text || '')));
        await page.click('[data-fk="gwh-choice"]');
        step('home-choice: both sides, nothing chosen', await until(page, () => document.querySelectorAll('.gwh-side').length === 2 && !document.querySelector('.gwh-side input:checked') && document.querySelector('[data-fk="gwh-choice-ok"]').disabled));
        await page.waitForTimeout(400);
        const top = () => page.evaluate(() => { let n = document.querySelector('.gwh-sides'); const out = []; for (; n; n = n.parentElement) if (n.scrollHeight > n.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(n).overflowY)) out.push(n.scrollTop); return Math.max(0, ...out.slice(0, 1)); });
        step('home-choice: the dialog begins at its first sentence', await top() === 0 && await page.isVisible('.gwh-choicedlg .gwe-intro'), String(await top()));
        await shot(page, 'homechoice-3-anfang-390', false);
        await page.click('.gwh-side >> nth=0');
        const said = await page.textContent('.gwh-choicedlg');
        step('home-choice: chosen: what changes at the other one', /Tablet Kind ist nicht mehr Gast und gehört/.test(said) && /Ausnahme lernen\.example\.com fällt weg/.test(said), said.slice(-500));
        for (const [name, w, hh] of [['homechoice-3-wahl-390', 390, 1700], ['homechoice-3-wahl', 1280, 1000]]) { await page.setViewportSize({ width: w, height: hh }); await page.evaluate(() => document.querySelector('.gwh-choicedlg .gwe-intro').scrollIntoView({ block: 'center' })); await page.waitForTimeout(300); await shot(page, name, false); }
        await page.setViewportSize({ width: 390, height: 900 });
        step('home-choice: 390 px without sideways scroll', await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth) <= 1);
        await page.click('[data-fk="gwh-choice-ok"]');
        step('home-choice: it holds for both, and says until when the other one is kept', await until(page, () => /aufgehoben/.test((document.querySelector('[data-home-replaced]') || {}).textContent || '')) && JSON.stringify((await gw(B, 'GET', '')).body.settings) === JSON.stringify((await gw(A, 'GET', '')).body.settings));
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.waitForTimeout(300);
        await shot(page, 'homechoice-4-danach-390', false);

        await page.click('[data-home-replaced] button');
        const box = page.locator('[role="dialog"]:visible, [role="alertdialog"]:visible').last();
        await box.waitFor({ timeout: 6000 });
        await page.waitForTimeout(300);
        await shot(page, 'homechoice-5-zurueck-390', false);
        step('home-choice: bringing back says what goes then', /Profil „Kinder“ fällt weg/.test(await box.textContent()));
        await box.locator('button:has-text("Zurückholen")').click();
        step('home-choice: brought back for both', await until(page, (n) => (document.querySelector('[data-home-replaced]') || { textContent: '' }).textContent.includes(n), `Der Stand von ${names[1]} gilt`) && (await gw(A, 'GET', '')).body.settings.allowAll.join() === 'lernen.example.com');
      } finally {
        clean();
        withDb((db) => { for (const m of health) db.prepare('UPDATE gateway_meta SET alive = ?, last_seen_at = ?, last_health = ? WHERE peer_id = ?').run(m.alive, m.last_seen_at, m.last_health, m.peer_id); for (const p of off) db.prepare('UPDATE peers SET enabled = ? WHERE id = ?').run(p.enabled, p.id); });
        withDb((db) => { for (const r of kept) db.prepare(`INSERT INTO gateway_dns (${Object.keys(r).join(', ')}) VALUES (${Object.keys(r).map(() => '?').join(', ')})`).run(...Object.values(r)); });
        await api(page, 'POST', '/api/v1/settings/language', { language: lang0 === 'de' ? 'de' : 'en' });
      }
    },
  };
};
