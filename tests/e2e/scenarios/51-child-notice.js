'use strict';

// Rules a child has at home do not hold on its VPN device (services/childProtection.js): the row on the dashboard with its way
// out and „Ausblenden“, the check under „Sicherheit“, the note in „Gerät hinzufügen“. The server side is the real one.

const { startApp } = require('../assistant-app');

const PASSWORD = () => process.env.GC_ADMIN_PASSWORD || 'E2eTest!Pass123';

module.exports = (ctx) => {
  const { step, shot, visible } = ctx;
  return {
    async childnotice(first) {
      const app = await startApp('localhost', 'app-setup.js');
      step('child: the app is up', app.up, app.up ? '' : app.log());
      if (!app.up) { await app.stop(); return; }
      const B = app.base;
      const context = await first.context().browser().newContext({ viewport: { width: 1280, height: 900 }, colorScheme: 'light' });
      const errors = [];
      const watch = (p) => { p.on('pageerror', (e) => errors.push(String(e).slice(0, 200))); return p; };
      const page = watch(await context.newPage());
      const world = async (b) => { const r = await (await fetch(B + '/__setup', { method: 'POST', body: JSON.stringify(b || {}) })).json(); if (r.error) throw new Error(r.error); return r; };
      const theme = (p, m) => p.evaluate((x) => { localStorage.setItem('gc-theme-mode', x); document.documentElement.setAttribute('data-theme', x); }, m).then(() => p.waitForTimeout(400));
      const both = async (p, name) => { await shot(p, name + '-light', false); await theme(p, 'dark'); await shot(p, name + '-dark', false); await theme(p, 'light'); };
      const text = (p, s) => p.evaluate((x) => { const n = document.querySelector(x); return n ? n.textContent : ''; }, s);
      const wide = (p) => p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
      // found and shown in one go: the page draws its list anew while it loads the rest, and an element held on to would be gone
      const show = (p, sel, has = '') => p.evaluate(([x, y]) => { const n = [...document.querySelectorAll(x)].filter((e) => e.textContent.includes(y)).pop(); if (!n) throw new Error(`not there: ${x} ${y}`); n.scrollIntoView({ block: 'center' }); }, [sel, has]);
      const ROW = '.db-prow[data-kind="child_vpn"]';
      try {
        await page.goto(B + '/login');
        await page.fill('input[name="username"]', process.env.GC_ADMIN_USER || 'e2e_admin');
        await page.fill('input[name="password"]', PASSWORD());
        await Promise.all([page.waitForNavigation(), page.click('button[type="submit"]')]);
        await world({ init: true, people: true, rules: true, childDevice: true });
        await page.evaluate(() => window.api.post('/api/settings/language', { language: 'de' }));

        await page.goto(B + '/dashboard');
        await visible(page, ROW);
        const row = await text(page, ROW);
        step('child: the dashboard says who, which device, why, what helps, and that it needs the VPN', /gelten im VPN nicht voll für Ben Beispiel/.test(row) && /Bens-Tablet/.test(row) && /wird nichts gefiltert/.test(row) && /Schalte den DNS-Schutz ein/.test(row) && /Ist das VPN aus/.test(row), row);
        await show(page, ROW);
        await both(page, 'child-1280-dashboard');

        const small = watch(await (await first.context().browser().newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, colorScheme: 'light', storageState: await context.storageState() })).newPage());
        await small.goto(B + '/dashboard');
        await visible(small, ROW);
        await show(small, ROW);
        const fits = await wide(small);
        await both(small, 'child-390-dashboard');

        await page.goto(B + '/security');
        await page.waitForFunction(() => /Regeln für Kinder im VPN/.test(document.getElementById('sc-checks').textContent), null, { timeout: 9000 });
        const sec = await text(page, '#sc-checks');
        step('child: „Sicherheit“ has it as a check, with the reason', /Ben Beispiel: Bens-Tablet – nichts wird gefiltert/.test(sec));
        await show(page, '#sc-checks *', 'Regeln für Kinder im VPN');
        await both(page, 'child-1280-security');
        await small.goto(B + '/security');
        await small.waitForFunction(() => /Regeln für Kinder im VPN/.test(document.getElementById('sc-checks').textContent), null, { timeout: 9000 });
        await show(small, '#sc-checks *', 'Regeln für Kinder im VPN');
        step('child: the phone: nothing sticks out', fits && await wide(small));
        await both(small, 'child-390-security');

        const wizard = async (p, name) => {
          const id = await p.evaluate(async (n) => (await window.api.get('/api/v1/users')).users.find((u) => u.display_name === n).id, name);
          await p.goto(B + '/users/' + id);
          await p.getByRole('button', { name: 'Gerät hinzufügen' }).first().click();
          await visible(p, '#us-wz-owner');
          await p.waitForTimeout(500);
          return p.evaluate(() => { const n = document.getElementById('us-wz-child'); return n.hidden ? null : n.textContent; });
        };
        const kid = await wizard(page, 'Ben Beispiel');
        await both(page, 'child-1280-wizard');
        await wizard(small, 'Ben Beispiel');
        await both(small, 'child-390-wizard');
        const adult = await wizard(page, 'Mia Muster');
        step('child: „Gerät hinzufügen“ says it for a child and for nobody else', /Ben Beispiel ist als Kind eingetragen/.test(kid || '') && /käme an ihnen vorbei/.test(kid || '') && adult === null, String(kid));

        await page.goto(B + '/dashboard');
        await visible(page, ROW);
        await page.locator(ROW).getByRole('button', { name: 'Ausblenden' }).click();
        const gone = await page.waitForFunction((s) => !document.querySelector(s), ROW, { timeout: 9000 }).then(() => true).catch(() => false);
        await page.reload();
        await page.waitForTimeout(1500);
        step('child: hidden, also after loading again', gone && !(await page.locator(ROW).count()));
        await small.context().close();
        step('child: no errors in the pages', errors.length === 0, errors.join(' | '));
      } catch (e) {
        step('child: the scenario ran through', false, String(e && e.stack).slice(0, 600));
        await shot(page, 'child-broken', false).catch(() => {});
      } finally {
        await context.close();
        await app.stop();
      }
    },
  };
};
