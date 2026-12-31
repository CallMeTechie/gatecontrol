'use strict';

// Rights in the file area (docs/feature-ssh-files.md, services/remote/files/rights.js): the dialog, what is changed, the
// warnings, what belongs to somebody else, on PC and phone, light and dark. The page with a real sftp-server like in
// 49-ssh-files.js; refusals that need another account are answered by the scenario.

const fs = require('node:fs');
const path = require('node:path');
const files = require('../files-app');

module.exports = (ctx) => {
  const { step } = ctx;
  return {
    async sshfilesrights() {
      const { chromium } = require('playwright');
      const app = await files.start();
      const browser = await chromium.launch();
      const errors = [];
      const at = (...f) => path.join(app.home, ...f);
      const mode = (...f) => (fs.statSync(at(...f)).mode & 0o7777).toString(8);
      const fill = () => {
        for (const f of fs.readdirSync(app.home)) fs.rmSync(at(f), { recursive: true, force: true });
        fs.mkdirSync(at('webseite'), { mode: 0o755 });
        for (const f of ['index.html', 'start.sh', 'notizen.txt']) { fs.writeFileSync(at(f), 'x'); fs.chmodSync(at(f), 0o644); }
        fs.symlinkSync('start.sh', at('kurz'));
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
      const row = (p, name) => p.locator('.rf-row', { has: p.locator('.rf-nm b').and(p.getByText(name, { exact: true })) });
      const dlg = (p) => p.locator('dialog.rf-dlg[open]');
      const show = async (p, name, item = 'Rechte ändern') => { await row(p, name).getByRole('button', { name: /^(Mehr zu|More for)/ }).click(); await p.getByRole('menuitem', { name: item }).click(); await p.locator('.rf-rights').waitFor(); };
      const box = (p, name) => dlg(p).getByRole('checkbox', { name });
      /** Click, and wait for the answer of the server. */
      const go = async (p, button = 'Übernehmen') => { const r = p.waitForResponse((x) => x.url().endsWith('/do') && x.request().postDataJSON().op === 'chmod'); await dlg(p).getByRole('button', { name: button }).click(); return (await r).json(); };
      const gone = (p) => dlg(p).waitFor({ state: 'detached' });
      try {
        fill();
        const p = await open();
        await show(p, 'start.sh');
        const before = await dlg(p).locator('code').textContent();
        const idle = await dlg(p).getByRole('button', { name: 'Übernehmen' }).isDisabled();
        for (const n of [/^Besitzer.*Ausführen/, /^Gruppe.*Ausführen/]) await box(p, n).check();
        const code = await dlg(p).locator('code').textContent();
        await ctx.shot(p, '66-rights', false);
        await go(p); await gone(p);
        step('files rights: three lines to tick, the number below, changed', before === 'entspricht chmod 644' && idle && code === 'entspricht chmod 754' && mode('start.sh') === '754', [before, idle, code, mode('start.sh')].join());
        step('files rights: nothing special is shown', !(await dlg(p).count()));

        // a folder: itself only
        await show(p, 'webseite');
        const cols = await p.locator('.rf-rights [role="columnheader"]').allTextContents();
        await dlg(p).getByText('nur für den Ordner selbst').waitFor();
        await box(p, /^Alle anderen: Öffnen/).uncheck();
        await box(p, /^Alle anderen: Lesen/).uncheck();
        await go(p); await gone(p);
        step('files rights: a folder, itself only', cols.join('|') === '|Lesen|Ändern|Öffnen' && mode('webseite') === '750', cols.join('|') + mode('webseite'));

        // setuid: tucked away, and a clear warning
        await show(p, 'start.sh');
        const hidden = !(await box(p, /setuid/).isVisible());
        await dlg(p).getByText('Besondere Rechte').click();
        await box(p, /setuid/).check();
        const warn = await dlg(p).getByRole('alert').textContent();
        const red = await dlg(p).getByRole('button', { name: 'Übernehmen' }).evaluate((x) => x.classList.contains('is-danger'));
        await ctx.shot(p, '66-rights-special', false);
        await dlg(p).getByRole('button', { name: 'Abbrechen' }).click();
        await gone(p);
        const kept = mode('start.sh');
        await show(p, 'start.sh');
        await dlg(p).getByText('Besondere Rechte').click();
        await box(p, /setuid/).check();
        await go(p); await gone(p);
        step('files rights: setuid only with a clear warning', hidden && /^Achtung: .*Rechte von/.test(warn) && red && kept === '754' && mode('start.sh') === '4754', [hidden, red, kept, mode('start.sh')].join());
        await show(p, 'start.sh');
        const seen = await box(p, /setuid/).isChecked();
        await box(p, /setuid/).uncheck();
        await go(p); await gone(p);
        step('files rights: what is special is seen, and taken away without a question', seen && mode('start.sh') === '754');

        // meanwhile somebody changed them
        await show(p, 'notizen.txt');
        await box(p, /^Alle anderen: Lesen/).uncheck();
        fs.chmodSync(at('notizen.txt'), 0o600);
        await go(p);
        await dlg(p).getByRole('button', { name: 'Schließen' }).click();
        await p.locator('dialog[open] code').getByText('chmod 600').waitFor();
        step('files rights: changed meanwhile — not over it, shown anew', mode('notizen.txt') === '600');
        await dlg(p).getByRole('button', { name: 'Abbrechen' }).click();
        await gone(p);

        // a folder of the system, and one without which nobody gets in: asked one after the other
        const sent = [];
        await p.route('**/do', async (r) => {
          const b = r.request().postDataJSON();
          if (b.op !== 'chmod') { await r.fallback(); return; }
          sent.push(b);
          const error = !b.confirm ? 'system' : !b.login ? 'login' : null;
          await r.fulfill(error ? { status: 409, json: { ok: false, error } } : { json: { ok: true, mode: b.mode } });
        });
        await show(p, 'webseite');
        await box(p, /^Alle anderen: Ändern/).check();
        await dlg(p).getByRole('button', { name: 'Übernehmen' }).click();
        await dlg(p).getByText('Rechte von „webseite“ ändern?').waitFor();
        await dlg(p).locator('input').fill('webseite');
        await dlg(p).getByRole('button', { name: 'Übernehmen' }).click();
        await dlg(p).getByText('Danach kommt niemand mehr auf das Gerät').waitFor();
        await ctx.shot(p, '66-rights-login', false);
        const end = p.waitForResponse((x) => x.url().endsWith('/do') && !!x.request().postDataJSON().login);
        await dlg(p).getByRole('button', { name: 'Trotzdem ändern' }).click();
        await end; await gone(p);
        step('files rights: a folder of the system by its name, being locked out is asked', sent.map((b) => [b.confirm, b.login].join()).join('|') === ',|webseite,|webseite,true', JSON.stringify(sent));
        await p.unroute('**/do');
        await row(p, 'kurz').getByRole('button', { name: 'Mehr zu' }).click();
        step('files rights: a link offers none', !(await p.getByRole('menuitem').allTextContents()).some((x) => /Rechte/.test(x)));
        await p.context().close();

        // of somebody else, beside the terminal, dark
        const t = await open({ page: 'term', theme: 'dark', size: { width: 1280, height: 760 } });
        await t.route('**/do', async (r) => { if (r.request().postDataJSON().op !== 'rights') { await r.fallback(); return; } await r.fulfill({ json: { ok: true, type: 'file', mode: 0o644, owner: 'root', group: 'root', mine: false } }); });
        await show(t, 'index.html');
        await dlg(t).getByText('Das gehört „root“').waitFor();
        await ctx.shot(t, '66-rights-root-dark', false);
        step('files rights: of somebody else — only to look at', await dlg(t).locator('input:not([disabled])').count() === 0 && !(await dlg(t).getByRole('button', { name: 'Übernehmen' }).count()));
        await t.context().close();

        for (const theme of ['light', 'dark']) {
          const m = await open({ size: { width: 390, height: 844 }, theme });
          await show(m, 'start.sh');
          await ctx.shot(m, `66-rights-phone-${theme}`, false);
          const b = await dlg(m).locator('.rf-rights label').first().boundingBox();
          step(`files rights: phone (${theme})`, b.height >= 42 && b.width >= 44 && await m.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), JSON.stringify(b));
          await m.context().close();
        }

        app.renew({ write: false });
        const en = await open({ lang: 'en' });
        await show(en, 'start.sh', 'View rights');
        step('files rights: looking only, English', await dlg(en).locator('input:not([disabled])').count() === 0 && !/rights_|remote\.files/.test(await en.locator('.rf').textContent()));
        step('files rights: no errors in the console', !errors.length, errors.join(' | '));
      } finally {
        await browser.close();
        await app.close();
      }
    },
  };
};
