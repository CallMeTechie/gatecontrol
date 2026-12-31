'use strict';

// Pictures in the file area (docs/feature-ssh-files.md, public/js/remote-files.js showPicture): shown by a click, what is
// none is not, an SVG is text; on PC and phone, light and dark. The page with a real sftp-server like in 49-ssh-files.js.

const fs = require('node:fs');
const path = require('node:path');
const files = require('../files-app');

module.exports = (ctx) => {
  const { step } = ctx;
  return {
    async sshfilespictures() {
      const { chromium } = require('playwright');
      const app = await files.start();
      const browser = await chromium.launch();
      const errors = [];
      const at = (...f) => path.join(app.home, ...f);
      async function open({ size = { width: 1100, height: 760 }, theme = 'light', page = 'files' } = {}) {
        const c = await browser.newContext({ viewport: size, colorScheme: theme, hasTouch: size.width < 500 });
        const p = await c.newPage();
        p.setDefaultTimeout(8000);
        p.on('pageerror', (e) => errors.push(String(e)));
        p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
        await p.addInitScript((t) => { try { localStorage.setItem('gc-theme-mode', t); } catch (_) { /* ignore */ } }, theme);
        await p.goto(app.url(page));
        if (page === 'term') { await p.getByText('demo@debian').first().waitFor(); await p.locator('#rterm-btn-files').click(); }
        await row(p, 'logo.png').waitFor();
        return p;
      }
      /** A line is written when the last byte is through, the page may be ahead of it. */
      const logged = async (p, n) => { for (let i = 0; i < 400 && app.log.length < n; i++) await p.waitForTimeout(20); };
      const row = (p, name) => p.locator('.rf-row', { has: p.locator('.rf-nm b').and(p.getByText(name, { exact: true })) });
      const click = (p, name) => row(p, name).locator('.rf-open').click();
      const state = (p) => p.locator('.rf-state');
      const back = async (p) => { await p.getByRole('button', { name: 'Zurück zur Liste' }).click(); await p.locator('.rf-edit').waitFor({ state: 'hidden' }); };

      try {
        const paint = await browser.newPage({ viewport: { width: 900, height: 600 } });
        await paint.setContent('<body style="margin:0;background:linear-gradient(135deg,#14b8a6,#1d4ed8);height:600px"><div style="position:absolute;inset:150px;border-radius:60px;background:#fff;opacity:.85"></div>');
        const png = await paint.screenshot();
        await paint.close();
        for (const [f, b] of [['logo.png', png], ['foto.jpg', png], ['falsch.png', '<html><script>window.boese=1</script>'], ['kaputt.png', png.subarray(0, 20)], ['zeichen.svg', '<svg xmlns="http://www.w3.org/2000/svg" onload="window.boese=1"/>'], ['notizen.txt', 'n']]) fs.writeFileSync(at(f), b);
        fs.writeFileSync(at('riesig.png'), '');
        fs.truncateSync(at('riesig.png'), 31 * 1024 * 1024);

        const p = await open();
        await click(p, 'logo.png');
        await state(p).getByText('900 × 600').waitFor();
        const box = await p.locator('.rf-stage img').boundingBox();
        const stage = await p.locator('.rf-stage').boundingBox();
        await ctx.shot(p, '63-picture', false);
        step('files pictures: shown whole, with its size', box.width / box.height > 1.49 && box.width / box.height < 1.51 && box.width <= stage.width && box.height <= stage.height && await p.locator('.rf-stage img').getAttribute('alt') === 'logo.png', JSON.stringify([box, stage]));
        const [d] = await Promise.all([p.waitForEvent('download'), p.locator('.rf-edit').getByRole('button', { name: 'Herunterladen' }).click()]);
        const url = await p.locator('.rf-stage img').getAttribute('src');
        await p.keyboard.press('Escape');
        await p.locator('.rf-edit').waitFor({ state: 'hidden' });
        const gone = await p.evaluate((u) => fetch(u).then(() => false, () => true), url);
        step('files pictures: downloaded from there, Escape goes back and lets go of it', fs.readFileSync(await d.path()).equals(png) && gone);
        errors.length = 0; // the fetch above is refused, that is what it asks

        await logged(p, 2);
        const log = app.log.map(([a, x]) => a + ' ' + path.basename(x.path || '')).join();
        step('files pictures: the log tells looking from downloading', log === 'open logo.png,download logo.png', log);

        // the name says nothing: the bytes do
        await click(p, 'foto.jpg');
        await state(p).getByText('900 × 600').waitFor();
        await back(p);
        const says = [];
        for (const n of ['falsch.png', 'kaputt.png']) { await click(p, n); if (n === 'kaputt.png') { await p.locator('.rf-stage').getByText('nennt die Abmessungen').waitFor(); await p.getByRole('button', { name: 'Trotzdem anzeigen' }).click(); } await p.locator('.rf-stage').getByText('nicht anzeigen').waitFor(); says.push(n); await back(p); }
        await logged(p, 5);
        const before = app.log.length;
        await click(p, 'riesig.png');
        await p.locator('.rf-stage').getByText('zu groß zum Anzeigen').waitFor();
        await back(p);
        step('files pictures: what is none, broken or too large is not shown', says.length === 2 && app.log.length === before && !(await p.evaluate(() => window.boese)));
        // a small file, but 90 million pixels
        const crc = (b) => { let c = -1; for (const x of b) { c ^= x; for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0); } return (c ^ -1) >>> 0; };
        const chunk = (kind, data) => { const k = Buffer.concat([Buffer.from(kind), data]); const n = Buffer.alloc(4); n.writeUInt32BE(data.length); const x = Buffer.alloc(4); x.writeUInt32BE(crc(k)); return Buffer.concat([n, k, x]); };
        const head = Buffer.alloc(13); head.writeUInt32BE(10000, 0); head.writeUInt32BE(9000, 4); head[8] = 1;
        fs.writeFileSync(at('plan.png'), Buffer.concat([png.subarray(0, 8), chunk('IHDR', head), chunk('IDAT', require('node:zlib').deflateSync(Buffer.alloc(1251 * 9000, 0))), chunk('IEND', Buffer.alloc(0))]));
        await p.getByRole('button', { name: 'Neu laden' }).click();
        await click(p, 'plan.png');
        await p.locator('.rf-stage').getByText('Sehr großes Bild').waitFor();
        const told = await p.locator('.rf-stage').innerText();
        const drawn = await p.locator('.rf-stage img').count();
        await ctx.shot(p, '63-picture-huge', false);
        const [big] = await Promise.all([p.waitForEvent('download'), p.locator('.rf-stage').getByRole('button', { name: 'Herunterladen' }).click()]);
        await p.getByRole('button', { name: 'Trotzdem anzeigen' }).click();
        await state(p).getByText('10000 × 9000').waitFor();
        step('files pictures: very large — asked first, by what its beginning says', /10\.000 × 9\.000/.test(told) && !drawn && big.suggestedFilename() === 'plan.png', told);
        await back(p);
        await click(p, 'zeichen.svg');
        await p.locator('.rf-text').waitFor();
        step('files pictures: an SVG is text, it does not run', /onload/.test(await p.locator('.rf-text').inputValue()) && !(await p.evaluate(() => window.boese)));
        await back(p);

        // the access ends
        app.end('access_revoked');
        await click(p, 'logo.png');
        await p.locator('.rf-stage [role="alert"]').waitFor();
        step('files pictures: access withdrawn — nothing is shown', !(await p.locator('.rf-stage img').count()));
        await p.context().close();
        app.renew();

        const t = await open({ page: 'term', theme: 'dark', size: { width: 1280, height: 760 } });
        await click(t, 'logo.png');
        await state(t).getByText('900 × 600').waitFor();
        await ctx.shot(t, '63-picture-term-dark', false);
        await t.context().close();
        for (const theme of ['light', 'dark']) {
          const m = await open({ size: { width: 390, height: 844 }, theme });
          await click(m, 'logo.png');
          await state(m).getByText('900 × 600').waitFor();
          await ctx.shot(m, `63-picture-phone-${theme}`, false);
          const b = await m.locator('.rf-stage img').boundingBox();
          step(`files pictures: phone (${theme})`, b.x >= 0 && b.x + b.width <= 390 && b.width > 300 && await m.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), JSON.stringify(b));
          await back(m);
          await click(m, 'plan.png');
          await m.locator('.rf-stage').getByText('Sehr großes Bild').waitFor();
          await ctx.shot(m, `63-picture-huge-phone-${theme}`, false);
          const q = await m.getByRole('button', { name: 'Trotzdem anzeigen' }).boundingBox();
          step(`files pictures: the question on the phone (${theme})`, q.height >= 42 && await m.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), JSON.stringify(q));
          await m.context().close();
        }
        step('files pictures: no errors in the console', !errors.length, errors.join(' | '));
      } finally {
        await browser.close();
        await app.close();
      }
    },
  };
};
