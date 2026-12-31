'use strict';

// Folders and several files as a ZIP (docs/feature-ssh-files.md, services/remote/files/zip.js): from the menu and from the
// selection, what is missing is said, on PC and phone. The page with a real sftp-server like in 49-ssh-files.js.

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const files = require('../files-app');

const NAMES = 'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print("|".join(sorted(z.namelist())))';

module.exports = (ctx) => {
  const { step } = ctx;
  return {
    async sshfileszip() {
      const { chromium } = require('playwright');
      const app = await files.start();
      const browser = await chromium.launch();
      const errors = [];
      const at = (...f) => path.join(app.home, ...f);
      const inside = async (d) => execFileSync('python3', ['-I', '-c', NAMES, await d.path()]).toString().trim();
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
      try {
        for (const d of ['bilder', 'bilder/alt']) fs.mkdirSync(at(d));
        for (const [f, t] of [['bilder/a.png', 'a'], ['bilder/alt/b.png', 'b'], ['index.html', 'x'], ['notizen.txt', 'n']]) fs.writeFileSync(at(f), t);

        const p = await open();
        await row(p, 'bilder').getByRole('button', { name: 'Mehr zu' }).click();
        const menu = await p.getByRole('menuitem').allTextContents();
        const [d] = await Promise.all([p.waitForEvent('download'), p.getByRole('menuitem', { name: 'Als ZIP herunterladen' }).click()]);
        const one = await inside(d);
        step('files zip: a folder from its menu', d.suggestedFilename() === 'bilder.zip' && one === 'bilder/|bilder/a.png|bilder/alt/|bilder/alt/b.png' && menu.join('|') === 'Öffnen|Als ZIP herunterladen|Kopieren nach …|Verschieben nach …|Umbenennen|Rechte ändern|Löschen', one + ' ' + menu.join('|'));

        fs.symlinkSync('/etc/passwd', at('bilder', 'link'));
        for (const n of ['bilder', 'index.html']) await row(p, n).locator('input').click();
        await ctx.shot(p, '64-zip-selected', false);
        const [m] = await Promise.all([p.waitForEvent('download'), p.locator('.rf-sel').getByRole('button', { name: 'Als ZIP herunterladen' }).click()]);
        await dlg(p).getByText('Ein Eintrag fehlt im ZIP').waitFor();
        await ctx.shot(p, '64-zip-left', false);
        const many = await inside(m);
        step('files zip: a selection; what is missing is said and listed', many === 'Nicht enthalten.txt|bilder/|bilder/a.png|bilder/alt/|bilder/alt/b.png|index.html', many);
        await dlg(p).getByRole('button', { name: 'Schließen' }).click();
        // a link among them leads elsewhere: that is said
        const own = process.getuid() === 0; // who is root already gets it left out
        fs.mkdirSync(at('geheim')); fs.writeFileSync(at('geheim', 's'), 's'); fs.symlinkSync('geheim', at('harmlos'));
        await p.getByRole('button', { name: 'Neu laden' }).click();
        await row(p, 'harmlos').locator('input').click();
        const [l] = await Promise.all([p.waitForEvent('download'), p.locator('.rf-sel').getByRole('button', { name: 'Als ZIP herunterladen' }).click()]);
        await dlg(p).getByRole('button', { name: 'Schließen' }).waitFor();
        const told = await dlg(p).textContent();
        await ctx.shot(p, '64-zip-links', false);
        await dlg(p).getByRole('button', { name: 'Schließen' }).click();
        const with3 = await inside(l);
        step('files zip: a chosen link that leads elsewhere is said, or left out as root', own ? !with3.includes('harmlos') && /2 Einträge fehlen/.test(told) : with3.includes('harmlos/s') && told.includes('harmlos → ' + at('geheim')), told + ' ' + with3);
        await row(p, 'harmlos').locator('input').click();
        // alone: as root the page says where it leads before anything is packed
        const alone = async () => { await row(p, 'harmlos').getByRole('button', { name: 'Mehr zu' }).click(); await p.getByRole('menuitem', { name: 'Als ZIP herunterladen' }).click(); };
        let asked = '';
        const [s] = await Promise.all([p.waitForEvent('download'), (async () => {
          await alone();
          if (!own) return;
          asked = await dlg(p).textContent();
          await ctx.shot(p, '64-zip-link', false);
          await dlg(p).getByRole('button', { name: 'Abbrechen' }).click();
          await alone();
          await dlg(p).getByRole('button', { name: 'Als ZIP herunterladen' }).click();
        })()]);
        const only = await inside(s);
        step('files zip: a single link; as root its target is agreed to first', only === 'harmlos/|harmlos/s' && (!own || asked.includes(at('geheim'))), asked + ' ' + only);
        for (const f of ['harmlos', 'geheim']) fs.rmSync(at(f), { recursive: true });

        step('files zip: the selection is still there', await p.locator('.rf-sel').isVisible());
        await p.context().close();

        const ph = await open({ size: { width: 390, height: 844 }, theme: 'dark' });
        await row(ph, 'bilder').locator('input').click();
        const b = await ph.locator('.rf-sel').getByRole('button', { name: 'Als ZIP herunterladen' }).boundingBox();
        await ctx.shot(ph, '64-zip-phone', false);
        step('files zip: phone', b.width >= 44 && b.height >= 44 && await ph.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), JSON.stringify(b));
        await ph.context().close();

        // looking only, and too much
        app.renew({ write: false });
        const r = await open({ lang: 'en' });
        await row(r, 'bilder').getByRole('button', { name: 'More for' }).click();
        const ro = await r.getByRole('menuitem').allTextContents();
        fs.writeFileSync(at('bilder', 'riesig'), '');
        fs.truncateSync(at('bilder', 'riesig'), 21 * 1024 ** 3);
        await r.getByRole('menuitem', { name: 'Download as ZIP' }).click();
        await dlg(r).waitFor();
        const says = await dlg(r).textContent();
        step('files zip: looking only offers it; too much is said before', ro.join('|') === 'Open|Download as ZIP|View rights' && /20 GB/.test(says), ro.join('|') + says);
        step('files zip: no errors in the console', !errors.length, errors.join(' | '));
      } finally {
        await browser.close();
        await app.close();
      }
    },
  };
};
