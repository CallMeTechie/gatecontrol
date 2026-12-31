'use strict';

// „Rechner verbinden“ (docs/feature-linux-pairing.md): the QR code opens the page, the code is typed, what the computer says is
// shown as text, confirmed with „Bist du es?“ or declined. The computer is this test (start and poll like the agent).

const { startApp } = require('../assistant-app');

const ADMIN = { username: process.env.GC_ADMIN_USER || 'e2e_admin', password: process.env.GC_ADMIN_PASSWORD || 'E2eTest!Pass123' };

module.exports = (ctx) => {
  const { step, visible, shot } = ctx;
  return {
    async linuxpair(first) {
      const app = await startApp('localhost', 'app-setup.js'); // (its own app: the shared one is at the limit of its licence)
      step('linux pair: the app is up', app.up, app.up ? '' : app.log());
      if (!app.up) { await app.stop(); return; }
      const BASE = app.base;
      const browser = first.context().browser();
      const computer = await browser.newContext();
      const call = async (what, data, ip = null) => { const r = await computer.request.post(`${BASE}/api/v1/client/linux-pair/${what}`, { data, headers: ip ? { 'X-Forwarded-For': ip } : {} }); return { status: r.status(), body: await r.json().catch(() => ({})) }; };
      const start = async (more, ip) => (await call('start', { name: 'debian-werkstatt', account: 'demo', tmux: true, desktop: false, system: 'Debian 13', admin: true, ...more }, ip)).body;
      const poll = (s) => call('poll', { pairingId: s.pairingId, pollSecret: s.pollSecret });

      for (const [name, o] of Object.entries({ handy: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }, pc: { viewport: { width: 1280, height: 860 } } })) {
        for (const colorScheme of ['light', 'dark']) {
          const tag = `${name}-${colorScheme}`;
          const context = await browser.newContext({ ...o, colorScheme, locale: 'de-DE' });
          await context.addInitScript((m) => { try { localStorage.setItem('gc-theme-mode', m); } catch { /* ignore */ } }, colorScheme);
          const page = await context.newPage();
          const s = await start(tag === 'handy-light' ? { name: 'Büro & Werkstatt (2)' } : {});
          // the QR code on a phone nobody is signed in on: login, and from there to the page
          await page.goto(s.link.replace(/^https?:\/\/[^/]+/, BASE));
          await page.fill('input[name="username"]', ADMIN.username);
          await page.fill('input[name="password"]', ADMIN.password);
          await Promise.all([page.waitForNavigation(), page.click('button[type="submit"]')]);
          step(`linux pair ${tag}: the login leads to the page`, page.url() === `${BASE}/rechner-verbinden` && await visible(page, '#lp-ask'), page.url());
          step(`linux pair ${tag}: the code is not filled in`, (await page.inputValue('#lp-code')) === '');
          await page.evaluate(() => window.api.post('/api/settings/language', { language: 'de' }));
          await page.reload();
          await shot(page, `linux-pair-1-${tag}`, false);
          await page.fill('#lp-code', 'AAAA-AAAA');
          await page.click('#lp-next');
          step(`linux pair ${tag}: a wrong code is said`, await visible(page, '#lp-err') && /gilt nicht|not valid/.test(await page.textContent('#lp-err')));
          await page.fill('#lp-code', s.code.toLowerCase());
          await page.click('#lp-next');
          await visible(page, '#lp-show');
          const list = await page.textContent('#lp-list');
          step(`linux pair ${tag}: what the computer says, as text`, /demo/.test(list) && /Debian 13/.test(list), list);
          step(`linux pair ${tag}: it cannot be told where the computer is: a note in yellow, its address, since when`, await visible(page, '#lp-foreign.is-unknown') && /127\.0\.0\.1/.test(await page.textContent('#lp-ours')) && /gerade eben|vor \d+ Minute/.test(await page.textContent('#lp-ours')));
          step(`linux pair ${tag}: nothing is wider than the window`, await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
          await shot(page, `linux-pair-2-${tag}`, true);
          if (colorScheme === 'light') {
            await page.click('#lp-yes');
            step(`linux pair ${tag}: it asks who you are`, await visible(page, '#gcc-ok') && /VPN/.test(await page.textContent('.gcd-msg')));
            await shot(page, `linux-pair-3-${tag}`, false);
            await page.fill('.gcc-how input[type="password"]', ADMIN.password);
            await page.click('#gcc-ok');
            step(`linux pair ${tag}: confirmed`, await visible(page, '#lp-end') && /Bestätigt|Confirmed/.test(await page.textContent('#lp-end-title')));
            await shot(page, `linux-pair-4-${tag}`, false);
            const r = await poll(s);
            step(`linux pair ${tag}: the computer gets a code and what was shown`, r.body.status === 'approved' && r.body.order.account === 'demo' && /^([0-9A-F]{4}-){3}[0-9A-F]{4}$/.test(r.body.code), JSON.stringify(Object.keys(r.body)));
          } else {
            await page.click('#lp-no');
            step(`linux pair ${tag}: declined`, await visible(page, '#lp-end') && /Abgelehnt|Declined/.test(await page.textContent('#lp-end-title')));
            step(`linux pair ${tag}: the computer hears it`, (await poll(s)).body.status === 'declined');
          }
          await context.close();
        }
      }
      await computer.close();
      await app.stop();
    },
  };
};
