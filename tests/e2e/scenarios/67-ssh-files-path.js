'use strict';

// „Pfad ins Terminal einfügen“ (docs/feature-ssh-files.md): the path arrives in the line that is being typed, quoted,
// and nothing sends the line off. The page with a real sftp-server like in 49-ssh-files.js; what the terminal would
// have sent to the shell is collected by files-app.js.

const fs = require('node:fs');
const path = require('node:path');
const files = require('../files-app');

const NAMES = ['notizen.txt', 'mein foto.png', "it's.txt", '$(echo x)', 'zwei\nzeilen'];
const ITEM = 'Pfad ins Terminal einfügen';

module.exports = (ctx) => {
  const { step } = ctx;
  return {
    async sshfilespath() {
      const { chromium } = require('playwright');
      const app = await files.start();
      const browser = await chromium.launch();
      const errors = [];
      for (const f of fs.readdirSync(app.home)) fs.rmSync(path.join(app.home, f), { recursive: true, force: true });
      for (const n of NAMES) fs.writeFileSync(path.join(app.home, n), 'x');
      const full = (n) => path.join(app.home, n);
      async function open({ size = { width: 1280, height: 760 }, theme = 'light', lang = 'de', page = 'term', mode = '' } = {}) {
        const c = await browser.newContext({ viewport: size, colorScheme: theme, hasTouch: size.width < 500 });
        const p = await c.newPage();
        p.setDefaultTimeout(8000);
        p.on('pageerror', (e) => errors.push(String(e)));
        p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
        await p.addInitScript((t) => { try { localStorage.setItem('gc-theme-mode', t); } catch (_) { /* ignore */ } }, theme);
        await p.goto(app.url(page, lang) + mode);
        if (page === 'term') { await p.getByText('demo@debian').first().waitFor(); await p.locator('#rterm-btn-files').click(); }
        await row(p, 'notizen.txt').waitFor();
        return p;
      }
      const row = (p, name) => p.locator('.rf-row', { has: p.locator('.rf-nm b').and(p.getByText(name, { exact: true })) });
      const menu = async (p, r) => { await r.getByRole('button', { name: /^(Mehr zu|More for)/ }).click(); await p.getByRole('menuitem').first().waitFor(); return p.getByRole('menuitem').allTextContents(); };
      const dlg = (p) => p.locator('dialog.rf-dlg[open]');
      /** What arrives at the shell from now on, once `end` is there. */
      const arrives = async (p, end, what) => {
        app.typed.length = 0;
        await what();
        for (let i = 0; i < 400 && !app.typed.join('').endsWith(end); i++) await p.waitForTimeout(20);
        return app.typed.join('');
      };
      const insert = (p, r, end = "' ") => arrives(p, end, async () => { await menu(p, r); await p.getByRole('menuitem', { name: ITEM }).click(); });
      try {
        const p = await open();
        const items = await menu(p, row(p, 'notizen.txt'));
        await ctx.shot(p, '67-path-menu', false);
        await p.keyboard.press('Escape');
        step('files path: in the menu, before „Löschen“', items.slice(-3).join('|') === `Rechte ändern|${ITEM}|Löschen`, items.join('|'));

        const got = {};
        for (const n of NAMES.slice(0, 4)) got[n] = await insert(p, row(p, n));
        step('files path: quoted, a space behind it', got['notizen.txt'] === `'${full('notizen.txt')}' ` && got['mein foto.png'] === `'${full('mein foto.png')}' `, JSON.stringify(got));
        step('files path: a name with quotes or a command stays a name', got["it's.txt"] === `'${full("it'\\''s.txt")}' ` && got['$(echo x)'] === `'${full('$(echo x)')}' `, JSON.stringify(got));
        const broken = await insert(p, p.locator('.rf-row', { hasText: 'zeilen' }));
        step('files path: a line break goes in as a number', broken === `$'${full('zwei\\012zeilen')}' `, JSON.stringify(broken));
        step('files path: the terminal has the focus, the list stays open', await p.evaluate(() => document.activeElement.classList.contains('xterm-helper-textarea')) && await p.locator('#rterm-files').isVisible());

        // nothing that could send the line off, whoever asks for it
        app.typed.length = 0;
        const refused = await p.evaluate(() => ['a\n', 'a\r', '\u0003', '\u001b[201~', 'a\u2028', '', null, 'x'.repeat(70000)].map((t) => window.GCTerm.insert(t)));
        const mark = await arrives(p, 'ende', () => p.evaluate(() => { window.GCTerm.insert('ende'); }));
        step('files path: the terminal refuses control characters', refused.every((x) => x === false) && mark === 'ende', JSON.stringify([refused, mark]));

        // a program that asks for it gets it marked as pasted
        app.shell('\x1b[?2004hbereit');
        await p.getByText('bereit').first().waitFor();
        const marked = await insert(p, row(p, 'notizen.txt'), '\x1b[201~');
        step('files path: as pasted, when the program asks for it', marked === `\x1b[200~'${full('notizen.txt')}' \x1b[201~`, JSON.stringify(marked));
        app.shell('\x1b[?2004l\r\nweiter');
        await p.getByText('weiter').first().waitFor();

        // several
        for (const n of ['notizen.txt', 'mein foto.png']) await row(p, n).locator('input').check();
        await ctx.shot(p, '67-path-many', false);
        await menu(p, row(p, 'notizen.txt'));
        const two = await arrives(p, "' ", () => p.getByRole('menuitem', { name: '2 Pfade ins Terminal einfügen' }).click());
        const sorted = two.trim().split("' '").map((x) => x.replace(/'/g, '')).sort();
        step('files path: several, one word each', sorted.join('|') === [full('mein foto.png'), full('notizen.txt')].sort().join('|'), JSON.stringify(two));

        // the shell has ended, its output and the files are still there
        app.hangUp();
        await p.locator('#rterm-ended').waitFor();
        for (const n of ['notizen.txt', 'mein foto.png']) await row(p, n).locator('input').uncheck();
        app.typed.length = 0;
        await menu(p, row(p, 'notizen.txt'));
        await p.getByRole('menuitem', { name: ITEM }).click();
        await dlg(p).getByText('Das Terminal ist gerade nicht verbunden.').waitFor();
        await ctx.shot(p, '67-path-offline', false);
        step('files path: not connected is said, nothing is sent', !app.typed.length);
        await p.context().close();

        // nowhere to type: the page of its own, a session to look at
        const own = await open({ page: 'files' });
        const alone = await menu(own, row(own, 'notizen.txt'));
        await own.context().close();
        const view = await open({ mode: '&mode=view' });
        const looking = await menu(view, row(view, 'notizen.txt'));
        await view.context().close();
        step('files path: not offered without a terminal to type in', !alone.concat(looking).some((x) => /Terminal/.test(x)) && alone.length > 3 && looking.length > 3, JSON.stringify([alone, looking]));

        for (const theme of ['light', 'dark']) {
          const m = await open({ size: { width: 390, height: 844 }, theme });
          await menu(m, row(m, 'mein foto.png'));
          await ctx.shot(m, `67-path-phone-${theme}`, false);
          const said = await arrives(m, "' ", () => m.getByRole('menuitem', { name: ITEM }).click());
          await m.locator('#rterm-files').waitFor({ state: 'hidden' });
          step(`files path: phone (${theme}) — the list makes room for the terminal`, said === `'${full('mein foto.png')}' ` && await m.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), JSON.stringify(said));
          await m.context().close();
        }

        app.renew({ write: false });
        const en = await open({ lang: 'en' });
        const ro = await menu(en, row(en, 'notizen.txt'));
        step('files path: also for who may only look at files, English', ro.join('|') === 'View|Download|View rights|Insert path into the terminal', ro.join('|'));
        step('files path: no errors in the console', !errors.length, errors.join(' | '));
      } finally {
        await browser.close();
        await app.close();
      }
    },
  };
};
