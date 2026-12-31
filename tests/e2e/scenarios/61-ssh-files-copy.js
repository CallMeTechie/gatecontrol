'use strict';

// Copying and moving in the file area (docs/feature-ssh-files.md, public/js/remote-files.js, services/remote/files/
// copy.js): the menu, the choice of a folder, a name that is taken, how far it is and stopping, on PC and phone, light
// and dark. The page with a real sftp-server like in 49-ssh-files.js, in a folder of the test.

const fs = require('node:fs');
const path = require('node:path');
const files = require('../files-app');

module.exports = (ctx) => {
  const { step } = ctx;
  return {
    async sshfilescopy() {
      const { chromium } = require('playwright');
      const app = await files.start();
      const browser = await chromium.launch();
      const errors = [];
      const at = (...f) => path.join(app.home, ...f);
      const text = (...f) => fs.readFileSync(at(...f), 'utf8');
      const fill = () => {
        for (const f of fs.readdirSync(app.home)) fs.rmSync(at(f), { recursive: true, force: true });
        for (const d of ['bilder', 'css', 'sicherung', 'sicherung/alt', 'webseite']) fs.mkdirSync(at(d));
        for (const [f, t] of [['index.html', 'neu'], ['notizen.txt', 'n'], ['logo.png', 'x'.repeat(88000)], ['sicherung/index.html', 'alt'], ['css/a.css', 'a']]) fs.writeFileSync(at(f), t);
      };
      async function open({ size = { width: 1100, height: 760 }, theme = 'light', lang = 'de' } = {}) {
        const c = await browser.newContext({ viewport: size, colorScheme: theme, hasTouch: size.width < 500 });
        const p = await c.newPage();
        p.setDefaultTimeout(8000);
        p.on('pageerror', (e) => errors.push(String(e)));
        p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
        await p.addInitScript((t) => { try { localStorage.setItem('gc-theme-mode', t); } catch (_) { /* ignore */ } }, theme);
        await p.goto(app.url('files', lang));
        await row(p, 'index.html').waitFor();
        return p;
      }
      const row = (p, name) => p.locator('.rf-row', { has: p.locator('.rf-nm b').and(p.getByText(name, { exact: true })) });
      const dlg = (p) => p.locator('dialog.rf-dlg');
      const menu = async (p, name, item) => { await row(p, name).getByRole('button', { name: 'Mehr zu' }).click(); await p.getByRole('menuitem', { name: item }).click(); };
      const into = async (p, ...names) => { for (const n of names) await dlg(p).locator('.rf-pick').getByRole('button', { name: n, exact: true }).click(); };
      const tick = (p, name) => row(p, name).locator('input').click();
      const wide = (p) => p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      /** Click, and wait until the server says that it is through. */
      const run = async (p, button, meanwhile = async () => {}) => {
        const end = p.waitForResponse(async (r) => r.url().endsWith('/do') && r.request().postDataJSON().op === 'paste_go' && (await r.json().catch(() => ({}))).state === 'done', { timeout: 20000 });
        await dlg(p).getByRole('button', { name: button }).click();
        await meanwhile();
        const r = await (await end).json();
        await p.locator('.rf-up.is-run').waitFor({ state: 'detached' });
        return r;
      };

      try {
        fill();
        const p = await open();
        await row(p, 'index.html').getByRole('button', { name: 'Mehr zu' }).click();
        const items = await p.getByRole('menuitem').allTextContents();
        await ctx.shot(p, '61-copy-menu', false);
        await p.keyboard.press('Escape');
        step('files copy: the menu of a file', items.join('|') === 'Bearbeiten|Herunterladen|Kopieren nach …|Verschieben nach …|Umbenennen|Rechte ändern|Löschen', items.join('|'));

        // one file into a folder two steps away
        await menu(p, 'notizen.txt', 'Kopieren nach');
        await dlg(p).locator('.rf-pick button').first().waitFor();
        const shown = await dlg(p).locator('.rf-pick button').allTextContents();
        await ctx.shot(p, '61-copy-where', false);
        await into(p, 'sicherung', 'alt');
        await dlg(p).getByText('keine weiteren Ordner').waitFor();
        await run(p, 'Hierhin kopieren');
        step('files copy: folders to choose from, copied into the one that was opened', shown.join('|') === 'bilder|css|sicherung|webseite' && text('sicherung', 'alt', 'notizen.txt') === 'n' && text('notizen.txt') === 'n', shown.join('|'));

        // back by the path, cancelled: nothing
        await menu(p, 'notizen.txt', 'Kopieren nach');
        await into(p, 'sicherung');
        await dlg(p).locator('.rf-crumbs button').last().click();
        await dlg(p).locator('.rf-pick').getByRole('button', { name: 'webseite' }).waitFor();
        await dlg(p).getByRole('button', { name: 'Abbrechen' }).click();
        step('files copy: back by the path, cancelled is nothing', !fs.readdirSync(at('sicherung')).includes('notizen.txt') && !fs.readdirSync(at('webseite')).length);

        // several, moved; one name is taken there
        for (const n of ['css', 'index.html', 'logo.png']) await tick(p, n);
        await ctx.shot(p, '61-copy-selected', false);
        await p.locator('.rf-sel').getByRole('button', { name: 'Mehr' }).click();
        const many = await p.getByRole('menuitem').allTextContents();
        await p.getByRole('menuitem', { name: 'Verschieben nach' }).click();
        await into(p, 'sicherung');
        await dlg(p).locator('.rf-crumbs b', { hasText: 'sicherung' }).waitFor();
        await run(p, 'Hierhin verschieben', async () => {
          await dlg(p).getByText('gibt es schon').waitFor();
          await ctx.shot(p, '61-copy-taken', false);
          await dlg(p).getByRole('button', { name: 'Ersetzen' }).click();
        });
        await row(p, 'logo.png').waitFor({ state: 'detached' });
        const bin = fs.readdirSync(at('.local/share/Trash/files'));
        step('files move: several at once, the one that was there lies in the bin', many.join('|') === 'Als ZIP herunterladen|Kopieren nach …|Verschieben nach …' && text('sicherung', 'index.html') === 'neu' && bin.length === 1 && text('sicherung', 'css', 'a.css') === 'a' && !fs.existsSync(at('css')), JSON.stringify([many, bin]));

        // into itself: said in words
        await menu(p, 'sicherung', 'Kopieren nach');
        await into(p, 'sicherung', 'alt');
        await dlg(p).locator('.rf-crumbs b', { hasText: 'alt' }).waitFor();
        await dlg(p).getByRole('button', { name: 'Hierhin kopieren' }).click();
        await dlg(p).getByText('passt nicht in sich selbst').waitFor();
        await dlg(p).getByRole('button', { name: 'Schließen' }).click();

        // some belong to somebody else than their folder: said in words
        await p.route('**/do', async (r) => { if (r.request().postDataJSON().op !== 'paste_go') { await r.continue(); return; } const a = await r.fetch(); await r.fulfill({ response: a, json: { ...await a.json(), tight: 2 } }); });
        await menu(p, 'notizen.txt', 'Kopieren nach');
        await into(p, 'bilder');
        await dlg(p).locator('.rf-crumbs b', { hasText: 'bilder' }).waitFor();
        await dlg(p).getByRole('button', { name: 'Hierhin kopieren' }).click();
        await dlg(p).getByText('Bei 2 Dateien und Ordnern').waitFor();
        await ctx.shot(p, '61-copy-tight', false);
        const said = await dlg(p).textContent();
        await dlg(p).getByRole('button', { name: 'Schließen' }).click();
        await p.unroute('**/do');
        step('files copy: copies only their owner may open are said', /Diese Kopien darf nur ihr Besitzer öffnen/.test(said) && text('bilder', 'notizen.txt') === 'n', said);

        // a long one: how far it is, and stopped
        fs.mkdirSync(at('viele'));
        for (let i = 0; i < 300; i++) fs.writeFileSync(at('viele', `f${i}`), 'x'.repeat(5000));
        await p.locator('.rf-head').getByRole('button', { name: 'Neu laden' }).click();
        await row(p, 'viele').waitFor();
        // the page stands still as soon as it was told of some bytes, however long the device takes to come to them
        let some = false;
        let go;
        const held = new Promise((r) => { go = r; });
        await p.route('**/do', async (r) => {
          if (r.request().postDataJSON().op !== 'paste_go') { await r.fallback(); return; }
          if (some) await held;
          const a = await r.fetch();
          some = (await a.json()).bytes > 1024;
          await r.fulfill({ response: a });
        });
        app.slow(150); // each new file takes a moment
        await menu(p, 'viele', 'Kopieren nach');
        await into(p, 'webseite');
        await dlg(p).locator('.rf-crumbs b', { hasText: 'webseite' }).waitFor();
        await dlg(p).getByRole('button', { name: 'Hierhin kopieren' }).click();
        await p.locator('.rf-up small', { hasText: 'KB' }).waitFor();
        await ctx.shot(p, '61-copy-progress', false);
        const bar = await p.locator('.rf-up.is-run .rf-bar i').evaluate((x) => parseFloat(x.style.width));
        await p.locator('.rf-up.is-run').getByRole('button', { name: 'abbrechen' }).click();
        go();
        await p.locator('.rf-up.is-run').waitFor({ state: 'detached' });
        app.slow(0);
        for (let i = 0; i < 300 && fs.readdirSync(at('webseite')).length; i++) await new Promise((r) => { setTimeout(r, 10); });
        await p.unroute('**/do');
        step('files copy: how far it is; stopped, nothing half is left', bar > 0 && bar < 100 && !fs.readdirSync(at('webseite')).length && !(await dlg(p).count()), JSON.stringify([bar, fs.readdirSync(at('webseite'))]));
        await p.context().close();

        for (const theme of ['light', 'dark']) {
          fill();
          const m = await open({ theme, size: { width: 390, height: 780 } });
          await menu(m, 'index.html', 'Verschieben nach');
          await dlg(m).locator('.rf-pick button').first().waitFor();
          await ctx.shot(m, '61-copy-where-phone-' + theme, false);
          const small = await dlg(m).locator('.rf-pick button').first().boundingBox();
          const w = await wide(m);
          await into(m, 'bilder');
          await dlg(m).locator('.rf-crumbs b', { hasText: 'bilder' }).waitFor();
          await dlg(m).getByRole('button', { name: 'Hierhin verschieben' }).click();
          await row(m, 'index.html').waitFor({ state: 'detached' });
          step(`files move on a phone (${theme}): lines large enough, nothing sideways`, small.height >= 44 && w <= 0 && text('bilder', 'index.html') === 'neu', JSON.stringify([small, w]));
          await m.context().close();
        }
        fill();
        app.renew({ write: false });
        const r = await open();
        await row(r, 'index.html').getByRole('button', { name: 'Mehr zu' }).click();
        const ro = await r.getByRole('menuitem').allTextContents();
        step('files copy: read only offers neither', ro.join('|') === 'Ansehen|Herunterladen|Rechte ansehen', ro.join('|'));
        step('files copy: no script or CSP error', errors.length === 0, errors.slice(0, 3).join(' | '));
      } finally {
        await browser.close();
        await app.close();
      }
    },
  };
};
