'use strict';

// Searching in the file area (docs/feature-ssh-files.md, services/remote/files/find.js): from the magnifier, matches in
// the list with their folder, what was not searched, cancelling, and what one can do with a match; on PC and phone, light
// and dark. The page with a real sftp-server like in 49-ssh-files.js.

const fs = require('node:fs');
const path = require('node:path');
const files = require('../files-app');

module.exports = (ctx) => {
  const { step } = ctx;
  return {
    async sshfilesfind() {
      const { chromium } = require('playwright');
      const app = await files.start();
      const browser = await chromium.launch();
      const errors = [];
      const at = (...f) => path.join(app.home, ...f);
      const fill = () => {
        for (const f of fs.readdirSync(app.home)) fs.rmSync(at(f), { recursive: true, force: true });
        for (const d of ['bilder', 'webseite', 'webseite/css', 'webseite/kontakt', 'sicherung', 'sicherung/alt']) fs.mkdirSync(at(d));
        for (const [f, t] of [['index.html', 'x'], ['kontakte.csv', 'a;b'], ['webseite/kontakt.html', '<p>Hallo</p>\n'], ['webseite/kontakt/senden.php', 'x'], ['webseite/css/kontakt.css', 'a{}'], ['sicherung/alt/kontakt.html', 'alt'], ['.kontakt-verlauf', '']]) fs.writeFileSync(at(f), t);
      };
      async function open({ size = { width: 1100, height: 760 }, theme = 'light', lang = 'de', page = 'files' } = {}) {
        const c = await browser.newContext({ viewport: size, colorScheme: theme, hasTouch: size.width < 500 });
        const p = await c.newPage();
        p.setDefaultTimeout(8000);
        p.on('pageerror', (e) => errors.push(String(e)));
        p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
        await p.addInitScript((t) => { try { localStorage.setItem('gc-theme-mode', t); } catch (_) { /* ignore */ } }, theme);
        await p.goto(app.url(page, lang));
        if (page === 'term') { await p.getByText('demo@debian').first().waitFor(); await p.locator('#rterm-btn-files').click(); }
        await row(p, 'index.html').waitFor();
        return p;
      }
      const row = (p, name, where = null) => { const r = p.locator('.rf-row', { has: p.locator('.rf-nm b').and(p.getByText(name, { exact: true })) }); return where ? r.filter({ hasText: 'in ' + where }) : r; };
      const names = (p) => p.locator('.rf-row .rf-nm').evaluateAll((l) => l.map((x) => x.querySelector('b').textContent + ' ' + x.querySelector('small').textContent));
      const input = (p) => p.locator('.rf-find input');
      const note = (p) => p.locator('.rf-main .rf-gate');
      const seek = async (p, text) => { if (!(await input(p).count())) await p.locator('.rf-head').getByRole('button', { name: 'Suchen' }).click(); await input(p).fill(text); await input(p).press('Enter'); await p.locator('.rf-find').getByRole('button', { name: 'Suchen' }).waitFor(); };
      try {
        fill();
        const p = await open();
        await p.locator('.rf-head').getByRole('button', { name: 'Suchen' }).click();
        const focus = await input(p).evaluate((x) => x === document.activeElement);
        await ctx.shot(p, '65-find-empty', false);
        await seek(p, 'kontakt');
        const got = await names(p);
        const says = await note(p).textContent();
        await ctx.shot(p, '65-find-found', false);
        step('files find: matches with their folder, the near ones first', focus && got.join('|') === 'kontakte.csv in demo|kontakt in webseite|kontakt.html in webseite|kontakt.html in sicherung/alt|kontakt.css in webseite/css'.replace('in demo', 'in ' + path.basename(app.home)) && /^5 Treffer\. Versteckte Dateien sind nicht dabei\.$/.test(says), got.join('|') + ' ' + says);

        // what can be done with a match happens where it lies
        await row(p, 'kontakt.html', 'webseite').locator('.rf-open').click();
        const text = await p.locator('.rf-text').inputValue();
        await p.getByRole('button', { name: 'Zurück zur Liste' }).click();
        step('files find: a text opens from the matches and goes back to them', text === '<p>Hallo</p>\n' && (await names(p)).length === 5);
        await row(p, 'kontakt.html', 'sicherung/alt').getByRole('button', { name: 'Mehr zu' }).click();
        const menu = await p.getByRole('menuitem').allTextContents();
        await p.getByRole('menuitem', { name: 'Löschen' }).click();
        await p.locator('dialog.rf-dlg').getByRole('button', { name: 'Löschen' }).click();
        await row(p, 'kontakt.html', 'sicherung/alt').waitFor({ state: 'detached' });
        await p.locator('.rf-find').getByRole('button', { name: 'Suchen' }).waitFor();
        step('files find: deleted where it lies, the matches are looked up again', menu.includes('Ordner öffnen') && !fs.existsSync(at('sicherung/alt/kontakt.html')) && fs.existsSync(at('webseite/kontakt.html')) && (await names(p)).length === 4, menu.join('|'));
        await row(p, 'kontakt.css').getByRole('button', { name: 'Mehr zu' }).click();
        await p.getByRole('menuitem', { name: 'Ordner öffnen' }).click();
        await p.locator('.rf-crumbs b', { hasText: 'css' }).waitFor();
        step('files find: to the folder of a match', !(await input(p).count()) && (await names(p)).length === 1);

        // from there: only below; nothing found; back with Escape
        await seek(p, 'kontakt.html');
        await p.locator('.rf-main .rf-empty').getByText('Nichts gefunden.').waitFor();
        await ctx.shot(p, '65-find-none', false);
        await input(p).press('Escape');
        await p.locator('.rf-crumbs b', { hasText: 'css' }).waitFor();
        step('files find: below the open folder only; Escape goes back', (await names(p)).length === 1);
        await p.context().close();

        // not everything was searched: said above the matches, also when there are none
        const q = await open({ theme: 'dark', page: 'term', size: { width: 1280, height: 760 } });
        await q.route('**/do', async (r) => { if (r.request().postDataJSON().op !== 'find_go') { await r.fallback(); return; } const a = await r.fetch(); const b = await a.json(); await r.fulfill({ response: a, json: { ...b, over: b.done ? 'time' : b.over, left: { ...b.left, denied: 3 } } }); });
        await seek(q, 'kontakt');
        const part = await note(q).textContent();
        await ctx.shot(q, '65-find-part-dark', false);
        await seek(q, 'gibtsnicht');
        const none = await note(q).textContent();
        step('files find: what was not searched is said, also when nothing was found', /^Nicht alles wurde durchsucht\. 4 Treffer\. Nach 2 Minuten ist Schluss.*3 Ordner ließen sich nicht öffnen/.test(part) && /^Nicht alles wurde durchsucht\. Nichts gefunden\./.test(none) && await note(q).evaluate((x) => x.classList.contains('is-part')), part + ' / ' + none);
        await q.unroute('**/do');

        // cancelled in the middle
        let n = 0;
        let go;
        const held = new Promise((r) => { go = r; });
        const ops = [];
        await q.route('**/do', async (r) => { const { op } = r.request().postDataJSON(); ops.push(op); if (op === 'find_go' && !n++) { const a = await r.fetch(); await r.fulfill({ response: a, json: { ...await a.json(), done: false, over: null } }); return; } if (op === 'find_go') { await held; await r.abort(); return; } await r.fallback(); });
        await input(q).fill('kontakt');
        await input(q).press('Enter');
        await note(q).getByText('Es wird gesucht').waitFor();
        await row(q, 'kontakte.csv').waitFor();
        await ctx.shot(q, '65-find-running-dark', false);
        const until = await names(q); // over a slow line not all of them yet
        await q.locator('.rf-find').getByRole('button', { name: 'Abbrechen' }).click();
        await note(q).getByText('Die Suche wurde abgebrochen').waitFor();
        go();
        step('files find: cancelled — what was found stays, and it says that it is not everything', until.length > 0 && (await names(q)).join() === until.join() && (await note(q).textContent()).startsWith(`Nicht alles wurde durchsucht. ${until.length} Treffer. Die Suche wurde abgebrochen.`) && ops.includes('find_stop'), ops.join());
        await q.context().close();

        for (const theme of ['light', 'dark']) {
          const m = await open({ size: { width: 390, height: 844 }, theme });
          await seek(m, 'kontakt');
          await ctx.shot(m, `65-find-phone-${theme}`, false);
          const b = await m.locator('.rf-find button').boundingBox();
          step(`files find: phone (${theme})`, b.height >= 44 && b.x + b.width <= 390 && await m.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth) && (await names(m)).length === 4, JSON.stringify(b));
          await m.context().close();
        }
        const en = await open({ lang: 'en' });
        await en.locator('.rf-head').getByRole('button', { name: 'Search' }).click();
        await input(en).fill('kontakt');
        await input(en).press('Enter');
        await row(en, 'kontakte.csv').waitFor();
        step('files find: English', !/find_|remote\.files/.test(await en.locator('.rf').textContent()));
        step('files find: no errors in the console', !errors.length, errors.join(' | '));
      } finally {
        await browser.close();
        await app.close();
      }
    },
  };
};
