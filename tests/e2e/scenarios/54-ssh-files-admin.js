'use strict';

// „Als Administrator“ in the file area (public/js/remote-files.js) on tests/e2e/files-app.js: no rights → password →
// red strip, owners, whose an upload shall be, a lost connection, „Beenden“, not allowed; light and dark, 390 px. A
// script plays sudo, so nothing gets other rights; that a folder is closed to the account is answered by the scenario.

const fs = require('node:fs');
const path = require('node:path');
const tries = require('../../../src/services/remote/files/tries');

const PW = 'Beispiel 7';

module.exports = (ctx) => {
  const { step } = ctx;
  return {
    async sshfilesadmin() {
      const { chromium } = require('playwright');
      const app = await require('../files-app').start({ admin: { password: PW } });
      const browser = await chromium.launch();
      const errors = [];
      const at = (...a) => path.join(app.home, ...a);
      const fill = () => {
        for (const f of fs.readdirSync(app.home)) fs.rmSync(at(f), { recursive: true, force: true });
        for (const d of ['html', 'html/bilder', 'html/css']) fs.mkdirSync(at(d));
        for (const f of ['index.html', 'kontakt.html', 'robots.txt']) fs.writeFileSync(at('html', f), 'x');
        // as root the folder is given to somebody else; otherwise it belongs to whoever runs this, not root either
        if (process.getuid() === 0) for (const f of ['.', 'html', 'html/bilder', 'html/css', 'html/index.html', 'html/kontakt.html', 'html/robots.txt']) fs.chownSync(at(f), 33, 33);
      };
      const closed = Buffer.from(at('html')).toString('base64url');
      async function open({ page = 'files', size = { width: 1100, height: 760 }, theme = 'light' } = {}) {
        const c = await browser.newContext({ viewport: size, colorScheme: theme, hasTouch: size.width < 500 });
        const p = await c.newPage();
        p.setDefaultTimeout(8000);
        p.on('pageerror', (e) => errors.push(String(e)));
        p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
        await p.route('**/do', (r) => {
          const b = r.request().postDataJSON();
          return b.op === 'list' && b.dir === closed && b.as !== 'root' ? r.fulfill({ status: 403, json: { ok: false, error: 'denied' } }) : r.continue();
        });
        await p.goto(app.url(page));
        return p;
      }
      const row = (p, name) => p.locator('.rf-row', { has: p.locator('.rf-nm b', { hasText: name }) });
      const dlg = (p) => p.locator('dialog.rf-dlg');
      const strip = (p) => p.locator('.rf-root');
      const wide = (p) => p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      const toDenied = async (p) => { await row(p, 'html').locator('.rf-open').click(); await p.getByText('Keine Rechte für diesen Ordner').waitFor(); };
      const type = async (p, v) => { await dlg(p).getByLabel('sudo-Passwort').fill(v); await dlg(p).getByRole('button', { name: 'Weiter' }).click(); };
      try {
        for (const theme of ['light', 'dark']) {
          fill();
          tries._reset();
          app.renew();
          app.log.length = 0;
          const p = await open({ page: 'term', theme, size: { width: 1280, height: 760 } });
          await p.waitForSelector('#rterm-pill.rdp-pill--connected');
          await p.click('#rterm-btn-files');
          await toDenied(p);
          await ctx.shot(p, '54-admin-denied-' + theme, false);
          await p.getByRole('button', { name: 'Als Administrator öffnen' }).click();
          await dlg(p).waitFor();
          const field = await dlg(p).getByLabel('sudo-Passwort').getAttribute('type');
          await ctx.shot(p, '54-admin-password-' + theme, false);
          await type(p, 'falsch');
          await p.getByText('Noch 1 Versuch. Ist es wieder falsch, kann der Server dein Konto').waitFor();
          const empty = await dlg(p).getByLabel('sudo-Passwort').inputValue();
          await type(p, PW);
          await strip(p).waitFor();
          await row(p, 'kontakt.html').waitFor();
          await ctx.shot(p, '54-admin-' + theme, false);
          const foot = await p.textContent('.rf-foot');
          const head = await p.textContent('.rf-row.is-head');
          step(`files as administrator (${theme}): password hidden, one wrong try said, then the strip, the owners and the account`,
            field === 'password' && empty === '' && /Konto demo, gerade als root/.test(foot) && /Besitzer/.test(head) && !/Größe/.test(head) && (await row(p, 'kontakt.html').locator('.rf-c3').textContent()).length > 0, foot + ' | ' + head);
          const owner = await row(p, 'kontakt.html').locator('.rf-c3').textContent();

          await p.locator('input[type=file]').first().setInputFiles({ name: 'neu.txt', mimeType: 'text/plain', buffer: Buffer.from('neu') });
          await dlg(p).getByText('Wem soll die Datei gehören?').waitFor();
          const picked = await dlg(p).locator('label', { has: p.locator('input:checked') }).textContent();
          await ctx.shot(p, '54-admin-owner-' + theme, false);
          await dlg(p).getByRole('button', { name: 'Hochladen' }).click();
          await row(p, 'neu.txt').waitFor();
          step(`files as administrator (${theme}): an upload asks whose it is, the folder's owner first`,
            picked === owner + ', wie der Ordner' && fs.statSync(at('html', 'neu.txt')).uid === fs.statSync(at('html')).uid && app.log.some(([a, d]) => a === 'upload' && d.as === 'root'), picked);

          await p.locator('.rf-main').evaluate((n) => { n.scrollTop = n.scrollHeight; });
          app.drop();
          await p.waitForTimeout(200);
          await p.locator('.rf-head').getByRole('button', { name: 'Neu laden' }).click();
          await p.getByText('Nicht mehr Administrator').waitFor();
          const off = !(await strip(p).isVisible());
          await p.getByRole('button', { name: 'Als Administrator öffnen' }).click();
          await type(p, PW);
          await row(p, 'neu.txt').waitFor();
          step(`files as administrator (${theme}): after a lost connection the password again`, off && await strip(p).isVisible());

          await strip(p).getByRole('button', { name: 'Administrator beenden' }).click();
          await p.getByText('Keine Rechte für diesen Ordner').waitFor();
          await p.getByRole('button', { name: 'Zurück zu demo' }).click();
          await row(p, 'html').waitFor();
          const names = app.log.map((x) => x[0]).join(' ');
          step(`files as administrator (${theme}): „Beenden“ goes back to the account; the log says when, never the password`,
            !(await strip(p).isVisible()) && /Angemeldet als demo/.test(await p.textContent('.rf-foot')) && /sudo_refused sudo_on .*sudo_on sudo_off$/.test(names) && !/falsch|Beispiel/.test(JSON.stringify(app.log)), names);
          await p.getByRole('button', { name: 'Mehr', exact: true }).click();
          await p.getByRole('menuitem', { name: 'Als Administrator öffnen' }).click();
          await type(p, PW);
          await strip(p).waitFor();
          await p.locator('.rterm-files .rf-x').click();
          await p.locator('#rterm-files').waitFor({ state: 'hidden' });
          await p.click('#rterm-btn-files');
          await row(p, 'html').waitFor();
          step(`files as administrator (${theme}): closing „Dateien“ ends it`, !(await strip(p).isVisible()) && app.log.at(-1)[0] === 'sudo_off', JSON.stringify(app.log.at(-1)));
          await p.context().close();

          tries._reset();
          app.renew();
          const m = await open({ theme, size: { width: 390, height: 780 } });
          await toDenied(m);
          await m.getByRole('button', { name: 'Als Administrator öffnen' }).click();
          await type(m, 'falsch');
          await m.getByText('Noch 1 Versuch').waitFor();
          await ctx.shot(m, '54-admin-phone-password-' + theme, false);
          await type(m, PW);
          await row(m, 'kontakt.html').waitFor();
          await ctx.shot(m, '54-admin-phone-' + theme, false);
          const y = await strip(m).boundingBox();
          const b = await strip(m).getByRole('button').boundingBox();
          step(`files as administrator on a phone (${theme}): strip in one line, button large enough, nothing sideways`, y.height < 64 && b.height >= 44 && await wide(m) <= 0 && /^Als Administrator \(root\)$/.test(await strip(m).locator('.rf-slim').innerText()), JSON.stringify([y, b]));
          // what the device would say to a system folder and without a bin: answered here
          const asked = [];
          let say = (b) => (b.confirm ? null : 'system');
          await m.route('**/do', async (r) => {
            const b = r.request().postDataJSON();
            if (b.op === 'has_bin' && say.none) { await r.fulfill({ json: { ok: true, bin: false } }); return; }
            if (b.op !== 'remove') { await r.continue(); return; }
            asked.push(b);
            const code = say(b);
            await r.fulfill({ json: { ok: true, done: code ? [] : b.ids, failed: code ? b.ids.map((id) => ({ id, code })) : [] } });
          });
          const del = async () => {
            await row(m, 'kontakt.html').getByRole('button', { name: /Mehr/ }).click();
            await m.getByRole('menuitem', { name: 'Löschen' }).click();
            await dlg(m).getByRole('button', { name: 'Löschen' }).click();
          };
          await del();
          await dlg(m).getByText('wirklich löschen?').waitFor();
          await dlg(m).locator('input').fill('kontakt.html');
          await dlg(m).getByRole('button', { name: 'Löschen' }).click();
          await dlg(m).waitFor({ state: 'detached' });
          step(`files as administrator (${theme}): something of the system goes into the bin, not for good`, asked.length === 2 && asked.every((b) => b.forever === false) && asked[1].confirm === 'kontakt.html', JSON.stringify(asked));
          asked.length = 0;
          say = () => 'no_trash';
          await del();
          await dlg(m).getByText('gehört einem normalen Konto').waitFor();
          await ctx.shot(m, '54-admin-phone-no-bin-' + theme, false);
          await dlg(m).getByRole('button', { name: 'Schließen' }).click();
          step(`files as administrator (${theme}): without a bin it says why and does not offer to delete for good`, asked.length === 1);
          asked.length = 0;
          say = Object.assign(() => 'no_trash', { none: true });
          await row(m, 'kontakt.html').getByRole('button', { name: /Mehr/ }).click();
          await m.getByRole('menuitem', { name: 'Löschen' }).click();
          await dlg(m).getByText('Löschen geht hier nicht').waitFor();
          await dlg(m).getByText('gehört einem normalen Konto').waitFor();
          await dlg(m).getByRole('button', { name: 'Schließen' }).click();
          step(`files as administrator (${theme}): known before: it says so instead of asking`, asked.length === 0);
          await m.context().close();
        }

        tries._reset();
        app.renew();
        const l = await open();
        await toDenied(l);
        for (const [n, text] of [[1, 'Noch 1 Versuch'], [2, 'in 15 Minuten']]) {
          if (n === 1) await l.getByRole('button', { name: 'Als Administrator öffnen' }).click();
          await type(l, 'falsch');
          await dlg(l).getByText(text).waitFor();
        }
        await dlg(l).getByRole('button', { name: 'Schließen' }).click();
        step('files as administrator: two wrong passwords, then a pause', true);

        app.renew({ sudo: false });
        await l.reload();
        await toDenied(l);
        await ctx.shot(l, '54-admin-not-allowed', false);
        const none = !(await l.getByRole('button', { name: 'Als Administrator öffnen' }).count());
        await l.getByRole('button', { name: 'Zurück zu demo' }).click();
        await row(l, 'html').waitFor();
        await l.locator('.rf-head').getByRole('button', { name: 'Mehr' }).click();
        step('files as administrator: who may not sees nothing of it', none && !(await l.getByRole('menuitem', { name: 'Als Administrator' }).count()));
        step('files as administrator: no script or CSP error', errors.length === 0, errors.slice(0, 3).join(' | '));
      } finally {
        await browser.close();
        await app.close();
      }
    },
  };
};
