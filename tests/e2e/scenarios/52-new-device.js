'use strict';

// A device in a person's name (services/newDeviceNotice.js): the inbox of the portal after an own device (quiet) and
// after one an administrator set up. The server side is the real one; the portal is opened like in 08-portal.js.

const { startApp } = require('../assistant-app');

module.exports = (ctx) => {
  const { step, shot } = ctx;
  return {
    async newdevice(first) {
      const app = await startApp('localhost', 'app-setup.js');
      step('new device: the app is up', app.up, app.up ? '' : app.log());
      if (!app.up) { await app.stop(); return; }
      const HOST = `home.${process.env.GC_DNS_DOMAIN || 'gc.internal'}`;
      const PORTAL = `http://${HOST}:${new URL(app.base).port}`;
      const browser = await first.context().browser().browserType().launch({ args: [`--host-resolver-rules=MAP ${HOST} 127.0.0.1`] });
      const world = async (b) => { const r = await (await fetch(app.base + '/__setup', { method: 'POST', body: JSON.stringify(b) })).json(); if (r.error) throw new Error(r.error); return r; };
      const errors = [];
      try {
        await world({ init: true, people: true });
        const { device } = await world({ device: { name: 'Mias Handy', own: true } });
        await world({ device: { name: 'Wohnzimmer-Tablet', own: false } });
        const link = await (await fetch(app.base + '/api/v1/client/portal-link', { method: 'POST', headers: { Authorization: `Bearer ${device.token}`, 'Content-Type': 'application/json' }, body: '{}' })).json();
        let session;
        for (const width of [1280, 390]) {
          const context = await browser.newContext({ viewport: { width, height: 800 }, bypassCSP: true, locale: 'de-DE', colorScheme: 'light', ...(session ? { storageState: session } : {}) });
          await context.route((u) => u.hostname === HOST, (r) => r.continue({ headers: { ...r.request().headers(), 'x-gc-portal-peer-ip': device.ip } }));
          const p = await context.newPage();
          p.on('pageerror', (e) => errors.push(String(e).slice(0, 200)));
          if (!session) { const u = new URL(link.url); await p.goto(PORTAL + u.pathname + u.search); session = await context.storageState(); }
          await p.goto(PORTAL + '/portal#mitteilungen');
          await p.waitForFunction(() => document.querySelectorAll('#pt-inbox .pt-inbox-item').length >= 2, null, { timeout: 9000 });
          const items = await p.$$eval('#pt-inbox .pt-inbox-item', (l) => l.map((n) => n.textContent));
          step(`new device: both stand in the inbox, once each (${width})`, items.length === 2 && items[0].includes('Wohnzimmer-Tablet') && items[1].includes('Mias Handy'), items.join(' | ').slice(0, 400));
          step(`new device: nothing sticks out (${width})`, await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
          await shot(p, `newdevice-${width}-light`, false);
          await p.emulateMedia({ colorScheme: 'dark' });
          await p.evaluate(() => { document.documentElement.setAttribute('data-theme', 'dark'); });
          await p.waitForTimeout(400);
          await shot(p, `newdevice-${width}-dark`, false);
          await context.close();
        }
        step('new device: no errors in the pages', errors.length === 0, errors.join(' | '));
      } catch (e) {
        step('new device: the scenario ran through', false, String(e && e.stack).slice(0, 600));
      } finally {
        await browser.close();
        await app.stop();
      }
    },
  };
};
