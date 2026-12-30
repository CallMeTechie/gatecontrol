'use strict';

// The cursor goes into the first field of a dialog a moment after it opened (public/js/focus-later.js). On a busy computer that
// moment is late: whoever types in another field already must stay there — a password must not go on in a name in the open.
// Here the moment is made late on purpose. (The storage dialog has the same step in 13-storage.js.)

const DIALOGS = [
  { name: 'user', url: '/users', open: '#us-btn-add', field: '#us-c-email' },
  { name: 'group', url: '/groups', open: '#grp-btn-add', field: '#grp-create-desc', first: '#grp-create-name' },
  { name: 'company directory, its password', url: '/directory', open: '#dir-btn-add', field: '#dir-f-secret', first: '#dir-f-name' },
  { name: 'gateway', url: '/gateways', open: '#btn-add-gateway', field: '#gwz-location', first: '#gwz-name' },
];

module.exports = (ctx) => {
  const { BASE, step, waitIdle } = ctx;
  return {
    async cursor(page) {
      await page.context().clearCookies();
      await ctx.login(page);
      for (const d of DIALOGS) {
        const open = async () => {
          await page.goto(BASE + d.url);
          await waitIdle(page);
          await page.evaluate(() => { const real = window.setTimeout; window.setTimeout = (fn, ms, ...a) => real(fn, (ms || 0) < 60 ? 500 : ms, ...a); });
          await page.click(d.open);
          await page.waitForSelector(d.field, { state: 'visible' });
        };
        await open();
        const select = await page.$eval(d.field, (n) => n.tagName === 'SELECT');
        await page.focus(d.field);
        if (!select) await page.keyboard.type('Geheim');
        await page.waitForTimeout(800);
        if (!select) await page.keyboard.type('12');
        const r = await page.evaluate((x) => {
          const n = document.querySelector(x.field);
          const others = [...n.closest('.modal').querySelectorAll('input,textarea')].filter((i) => i !== n && /Geheim|12$/.test(i.value) && i.id !== 'us-c-password');
          return { here: document.activeElement === n, value: n.value, others: others.map((i) => i.id) };
        }, d);
        step(`cursor: ${d.name}: it stays in the field somebody is typing in`, r.here && (select || r.value === 'Geheim12') && !r.others.length, JSON.stringify(r));
        if (!d.first) continue;
        await open();
        await page.waitForTimeout(800);
        step(`cursor: ${d.name}: untouched, the first field gets it`, await page.evaluate((s) => document.activeElement === document.querySelector(s), d.first), await page.evaluate(() => document.activeElement && document.activeElement.id));
      }
      await page.goto(BASE + '/dashboard');
    },
  };
};
