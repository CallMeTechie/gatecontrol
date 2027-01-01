'use strict';

// Text files in the file area (docs/feature-ssh-files.md, public/js/remote-files.js startEdit, services/remote/files/
// text.js): opened by a click, changed, saved, left, written by somebody else meanwhile, new ones; on PC and phone, light
// and dark. The page with a real sftp-server like in 49-ssh-files.js, in a folder of the test.

const fs = require('node:fs');
const path = require('node:path');
const files = require('../files-app');

const NOTES = 'Notizen zur Webseite\n\n- Logo austauschen\n- Öffnungszeiten prüfen\n\nSicherung: jeden Sonntag\nals ZIP-Datei\n';

module.exports = (ctx) => {
  const { step } = ctx;
  return {
    async sshfilestext() {
      const { chromium } = require('playwright');
      const app = await files.start();
      const browser = await chromium.launch();
      const errors = [];
      const at = (...f) => path.join(app.home, ...f);
      const text = (...f) => fs.readFileSync(at(...f), 'utf8');
      const bin = () => { try { return fs.readdirSync(at('.local/share/Trash/files')).map((f) => text('.local/share/Trash/files', f)); } catch { return []; } };
      const fill = () => {
        for (const f of fs.readdirSync(app.home)) fs.rmSync(at(f), { recursive: true, force: true });
        fs.mkdirSync(at('css'));
        for (const [f, t] of [['index.html', '<script>window.boese=1</script>\r\n<p>Hallo</p>\r\n'], ['notizen.txt', NOTES], ['start.sh', '#!/bin/sh\n'], ['daten.bin', Buffer.from([1, 0, 2])], ['alt.txt', Buffer.from([0x67, 0x72, 0xfc, 0x0a])]]) fs.writeFileSync(at(f), t);
        fs.chmodSync(at('start.sh'), 0o555);
      };
      async function open({ size = { width: 1100, height: 760 }, theme = 'light', lang = 'de', page = 'files', url = app.url(page, lang) } = {}) {
        const c = await browser.newContext({ viewport: size, colorScheme: theme, hasTouch: size.width < 500 });
        const p = await c.newPage();
        p.setDefaultTimeout(8000);
        p.on('pageerror', (e) => errors.push(String(e)));
        p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
        await p.addInitScript((t) => { try { localStorage.setItem('gc-theme-mode', t); } catch (_) { /* ignore */ } }, theme);
        await p.goto(url);
        if (page === 'term') { await p.getByText('demo@debian').first().waitFor(); await p.locator('#rterm-btn-files').click(); }
        await row(p, 'index.html').waitFor();
        return p;
      }
      const row = (p, name) => p.locator('.rf-row', { has: p.locator('.rf-nm b').and(p.getByText(name, { exact: true })) });
      const dlg = (p) => p.locator('dialog.rf-dlg');
      const area = (p) => p.locator('.rf-text');
      const show = async (p, name) => { await row(p, name).locator('.rf-open').click(); await area(p).waitFor(); };
      const state = (p) => p.locator('.rf-state');
      const type = async (p, t) => { await area(p).press('Control+End'); await area(p).pressSequentially(t); await state(p).getByText('geändert').waitFor(); };
      const save = async (p) => { await p.locator('.rf-edit').getByRole('button', { name: 'Speichern' }).click(); };
      const isSaved = async (p) => { await p.waitForFunction(() => { const s = document.querySelector('.rf-state'); return s && !s.textContent && document.querySelector('.rf-edit .is-pri').disabled; }); };
      const back = (p) => p.getByRole('button', { name: 'Zurück zur Liste' }).click();
      const wide = (p) => p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

      try {
        fill();
        const p = await open();

        // HTML is text here, never a page
        await show(p, 'index.html');
        step('files text: HTML is shown as text', (await area(p).inputValue()) === '<script>window.boese=1</script>\n<p>Hallo</p>\n' && !(await p.evaluate(() => window.boese)));
        await type(p, 'neu');
        await save(p); await isSaved(p);
        step('files text: saved, the lines end as before, the old one lies in the bin', text('index.html') === '<script>window.boese=1</script>\r\n<p>Hallo</p>\r\nneu' && bin().length === 1, JSON.stringify(text('index.html')));
        await back(p);
        await area(p).waitFor({ state: 'detached' });
        step('files text: back in the list, at the file', await p.evaluate(() => (document.activeElement.textContent || '').includes('index.html')) || (await row(p, 'index.html').isVisible()));

        // special rights are gone with a new text, and the page says so
        fs.chmodSync(at('index.html'), 0o4755);
        await show(p, 'index.html');
        await type(p, '!');
        await save(p);
        await dlg(p).getByText('setuid oder setgid').waitFor();
        await ctx.shot(p, '62-text-special', false);
        await dlg(p).getByRole('button', { name: 'Schließen' }).click();
        await isSaved(p);
        step('files text: setuid is not kept, that is said', (fs.statSync(at('index.html')).mode & 0o7777) === 0o755);
        await back(p);
        await area(p).waitFor({ state: 'detached' });
        fs.chmodSync(at('index.html'), 0o644);

        // the numbers and the mark of what changed
        await show(p, 'notizen.txt');
        await area(p).evaluate((x) => { const i = x.value.indexOf('\n\nSicherung'); x.setSelectionRange(i, i); });
        // the lines are drawn with the next picture after a key, once for all keys until then: what is asked for now comes behind it
        const drawn = () => p.evaluate(() => new Promise((r) => { requestAnimationFrame(r); }));
        const look = () => p.evaluate(() => { const m = document.querySelector('.rf-changed').getBoundingClientRect(); const a = document.querySelector('.rf-text').getBoundingClientRect(); return { n: document.querySelector('.rf-nums').textContent.split('\n').length, line: Math.round((m.top - a.top - 10) / 21) + 1, h: m.height }; });
        await area(p).press('Enter');
        await drawn();
        const e = await look();
        step('files text: Enter above an empty line marks the line the person writes in', e.n === 9 && e.line === 5 && e.h === 21, JSON.stringify(e));
        await area(p).pressSequentially('- Kontaktformular testen');
        await drawn();
        await state(p).getByText('geändert, noch nicht gespeichert').waitFor();
        const g = await look();
        step('files text: line numbers, the changed line is marked', g.n === 9 && g.line === 5 && g.h === 21, JSON.stringify(g));
        await ctx.shot(p, '62-text-editor', false);

        // leaving with something unsaved asks
        await back(p);
        await dlg(p).getByText('noch nicht gespeichert').waitFor();
        await ctx.shot(p, '62-text-leave', false);
        await dlg(p).getByRole('button', { name: 'Abbrechen' }).click();
        const kept = await area(p).inputValue();
        await p.locator('.rf-edit').getByRole('button', { name: 'Verwerfen' }).click();
        await dlg(p).getByRole('button', { name: 'Verwerfen' }).click();
        await isSaved(p);
        step('files text: cancelled it stays, discarded it is as it was', kept.includes('Kontaktformular') && (await area(p).inputValue()) === NOTES && text('notizen.txt') === NOTES);

        // Ctrl+S; somebody else writes meanwhile
        await type(p, 'A');
        await area(p).press('Control+s'); await isSaved(p);
        fs.writeFileSync(at('notizen.txt'), 'von Claude\n');
        await type(p, 'B');
        await save(p);
        await dlg(p).getByText('notizen.txt wurde inzwischen geändert').waitFor();
        await ctx.shot(p, '62-text-conflict', false);
        const asked = await dlg(p).getByRole('button').allTextContents();
        await dlg(p).getByRole('button', { name: 'Meine als Kopie speichern' }).click();
        await isSaved(p);
        step('files text: written meanwhile — asked; mine as a copy, both stay', asked.join('|') === 'Abbrechen|Meine als Kopie speichern|Neu laden|Trotzdem ersetzen' && text('notizen.txt') === 'von Claude\n' && text('notizen (2).txt') === NOTES + 'AB' && (await p.locator('.rf-edit .rf-title').textContent()) === 'notizen (2).txt', JSON.stringify([asked, fs.readdirSync(app.home)]));
        await type(p, 'C'); await save(p); await isSaved(p);
        step('files text: goes on in the copy', text('notizen (2).txt') === NOTES + 'ABC' && text('notizen.txt') === 'von Claude\n');
        await back(p);

        await show(p, 'notizen.txt');
        await type(p, 'mein');
        fs.writeFileSync(at('notizen.txt'), 'nochmal\n');
        await save(p);
        await dlg(p).getByRole('button', { name: 'Neu laden' }).click();
        await p.waitForFunction(() => document.querySelector('.rf-text').value === 'nochmal\n');
        await type(p, 'mein');
        fs.writeFileSync(at('notizen.txt'), 'drei\n');
        await save(p);
        await dlg(p).getByRole('button', { name: 'Trotzdem ersetzen' }).click();
        await isSaved(p);
        step('files text: reloaded, or replaced all the same: the other one lies in the bin', text('notizen.txt') === 'nochmal\nmein' && bin().includes('drei\n'), JSON.stringify([text('notizen.txt'), bin()]));

        // the answer to the last step is lost: it is saved all the same, and says so
        await type(p, '!');
        let lost = 0;
        await p.route('**/do', async (r) => { if (r.request().postDataJSON().op !== 'upload_finish' || lost++) { await r.continue(); return; } await r.fetch(); await r.abort(); });
        await save(p);
        await dlg(p).getByText('Deine Änderungen sind noch da').waitFor();
        await dlg(p).getByRole('button', { name: 'Schließen' }).click();
        await save(p); await isSaved(p);
        await p.unroute('**/do');
        step('files text: an answer that got lost asks nothing the second time', text('notizen.txt') === 'nochmal\nmein!');

        // gone meanwhile
        fs.rmSync(at('notizen.txt'));
        await type(p, '?'); await save(p);
        await dlg(p).getByText('gibt es nicht mehr').waitFor();
        await dlg(p).getByRole('button', { name: 'Speichern', exact: true }).click();
        // whose it was and who might read it is not on the device any more
        await dlg(p).getByText('darf deshalb nur ihr Besitzer lesen').waitFor();
        await ctx.shot(p, '62-text-tight', false);
        await dlg(p).getByRole('button', { name: 'Schließen' }).click();
        await isSaved(p);
        await type(p, '.'); await save(p); await isSaved(p);
        step('files text: deleted meanwhile, saved as a new one, for its owner only', text('notizen.txt') === 'nochmal\nmein!?.' && (fs.statSync(at('notizen.txt')).mode & 0o777) === 0o600);

        // the same text, but others may read it now
        await type(p, 'geheim');
        fs.chmodSync(at('notizen.txt'), 0o644);
        await save(p);
        await dlg(p).getByText('Besitzer oder Rechte der Datei sind jetzt andere').waitFor();
        const only = await dlg(p).textContent();
        await ctx.shot(p, '62-text-rights', false);
        await dlg(p).getByRole('button', { name: 'Meine als Kopie speichern' }).click();
        await isSaved(p);
        const copy = fs.readdirSync(app.home).find((f) => /^notizen \(\d\)\.txt$/.test(f) && text(f).endsWith('geheim'));
        step('files text: other rights meanwhile — asked, the copy is not open to more people than before', !/gespeichert \(/.test(only) && !!copy && (fs.statSync(at(copy)).mode & 0o777) === 0o600 && !text('notizen.txt').includes('geheim'), only);
        await back(p);

        // what protects itself, an old encoding, what is no text
        await show(p, 'start.sh');
        await type(p, 'x'); await save(p);
        await dlg(p).getByRole('button', { name: 'Trotzdem speichern' }).click();
        await isSaved(p);
        step('files text: a write-protected file asks once and stays one', text('start.sh') === '#!/bin/sh\nx' && (fs.statSync(at('start.sh')).mode & 0o777) === 0o555);
        await back(p);
        await show(p, 'alt.txt');
        const old = await area(p).inputValue();
        await type(p, 'ß'); await save(p); await isSaved(p);
        const bytes = fs.readFileSync(at('alt.txt')).toString('hex');
        await type(p, '€'); await save(p);
        await dlg(p).getByRole('button', { name: 'Als UTF-8 speichern' }).click();
        await isSaved(p);
        step('files text: an old encoding stays until a character does not fit', old === 'grü\n' && bytes === '6772fc0adf' && text('alt.txt') === 'grü\nß€', bytes);
        await back(p);
        await row(p, 'daten.bin').locator('.rf-open').click();
        await dlg(p).getByText('keine Textdatei').waitFor();
        const [d] = await Promise.all([p.waitForEvent('download'), dlg(p).getByRole('button', { name: 'Herunterladen' }).click()]);
        step('files text: what is no text can be downloaded', d.suggestedFilename() === 'daten.bin');

        // a second name of the same file; a file that would change hands
        fs.writeFileSync(at('eins.txt'), 'eins\n'); fs.linkSync(at('eins.txt'), at('zwei.txt'));
        await p.getByRole('button', { name: 'Neu laden' }).click();
        await show(p, 'eins.txt');
        await type(p, 'x'); await save(p);
        await dlg(p).getByText('unter einem anderen Namen').waitFor();
        await dlg(p).getByRole('button', { name: 'Trotzdem speichern' }).click();
        await isSaved(p);
        await type(p, 'y'); await save(p); await isSaved(p);
        step('files text: a second name keeps the old text, said once', text('eins.txt') === 'eins\nxy' && text('zwei.txt') === 'eins\n');
        let once = 0;
        await p.route('**/do', (r) => (r.request().postDataJSON().op === 'upload_finish' && !once++ ? r.fulfill({ status: 409, json: { ok: false, error: 'keeps_owner' } }) : r.continue()));
        await type(p, 'z'); await save(p);
        await dlg(p).getByText('gehört jemand anderem').waitFor();
        const hint = await dlg(p).textContent();
        await dlg(p).getByRole('button', { name: 'Meine als Kopie speichern' }).click();
        await isSaved(p);
        await p.unroute('**/do');
        step('files text: it would change hands — a copy is offered, the administrator only to who may', !/Administrator/.test(hint) && text('eins (2).txt') === 'eins\nxyz' && text('eins.txt') === 'eins\nxy', hint);
        await back(p);

        // what a mistake can do is said once for each opened file, and nothing has to be typed
        for (const [dir, name, says] of [['.ssh', 'authorized_keys', 'wer sich auf dem Gerät anmelden darf'], ['amt', 'dienst.conf', 'nicht mehr richtig startet']]) {
          fs.mkdirSync(at(dir)); fs.writeFileSync(at(dir, name), 'a\n');
          app.renew({ system: [at('amt')] });
          const s = await open({ theme: dir === 'amt' ? 'dark' : 'light' });
          if (dir === '.ssh') { await s.getByRole('button', { name: 'Mehr', exact: true }).first().click(); await s.getByRole('menuitem', { name: /ersteckte/ }).click(); }
          await row(s, dir).locator('.rf-open').click();
          await row(s, name).waitFor();
          await show(s, name);
          await type(s, 'b'); await save(s);
          await dlg(s).getByText(says).waitFor();
          await ctx.shot(s, `62-text-danger-${dir === 'amt' ? 'system' : 'login'}`, false);
          const inputs = await dlg(s).locator('input').count();
          await dlg(s).getByRole('button', { name: 'Abbrechen' }).click();
          const waits = fs.readFileSync(at(dir, name), 'utf8');
          await save(s);
          await dlg(s).getByRole('button', { name: 'Speichern', exact: true }).click();
          await isSaved(s);
          await type(s, 'c'); await save(s); await isSaved(s);
          step(`files text: ${name} — asked once, without typing the name`, !inputs && waits === 'a\n' && fs.readFileSync(at(dir, name), 'utf8') === 'a\nbc');
          await s.context().close();
        }
        app.renew();

        // what nobody sees is said, and stays as it is
        fs.writeFileSync(at('unsichtbar.txt'), 'eins\nzwei\u200b\ndrei \u202egnp.exe\n');
        await p.getByRole('button', { name: 'Neu laden' }).click();
        await show(p, 'unsichtbar.txt');
        const unseen = p.locator('.rf-unseen');
        const first = await unseen.textContent();
        await ctx.shot(p, '62-text-unseen', false);
        await type(p, 'x'); await save(p); await isSaved(p);
        const same = text('unsichtbar.txt') === 'eins\nzwei\u200b\ndrei \u202egnp.exe\nx';
        await area(p).fill('eins');
        await unseen.waitFor({ state: 'hidden' });
        step('files text: invisible characters are said with their line, the text stays as it is', /2 unsichtbare Zeichen\. In Zeile 3/.test(first) && same, first);
        await p.locator('.rf-edit').getByRole('button', { name: 'Verwerfen' }).click();
        await dlg(p).getByRole('button', { name: 'Verwerfen' }).click();
        await isSaved(p);
        await back(p);

        // a new one
        await p.getByRole('button', { name: 'Neue Datei' }).click();
        await dlg(p).locator('input').fill('index.html');
        await dlg(p).getByRole('button', { name: 'Anlegen' }).click();
        await dlg(p).getByText('gibt es').waitFor();
        await dlg(p).getByRole('button', { name: 'Schließen' }).click();
        await p.getByRole('button', { name: 'Neue Datei' }).click();
        await dlg(p).locator('input').fill('.env');
        await dlg(p).getByRole('button', { name: 'Anlegen' }).click();
        await area(p).waitFor();
        await type(p, 'A=1\n'); await save(p); await isSaved(p);
        step('files text: a new file, never over one that is there', text('.env') === 'A=1\n' && text('index.html').endsWith('neu!'));

        // the access ends: the text can still be copied
        await type(p, 'B=2');
        app.end('access_revoked');
        await save(p);
        await dlg(p).getByText('Deine Änderungen sind noch da').waitFor();
        await dlg(p).getByRole('button', { name: 'Schließen' }).click();
        step('files text: access withdrawn — said, and the text is still there', (await area(p).inputValue()) === 'A=1\nB=2' && text('.env') === 'A=1\n');
        await p.context().close();

        // only looking
        app.renew({ write: false });
        const r = await open();
        await show(r, 'index.html');
        step('files text: only looking', (await area(r).getAttribute('readonly')) !== null && !(await r.locator('.rf-edit').getByRole('button', { name: 'Speichern' }).count()));
        await r.context().close();
        app.renew();

        // beside the terminal, dark; long lines and many of them
        fs.writeFileSync(at('lang.log'), Array.from({ length: 3000 }, (_, i) => `Zeile ${i + 1} ${'x'.repeat(i % 7 ? 20 : 300)}`).join('\n'));
        fs.writeFileSync(at('notizen.txt'), NOTES);
        const t = await open({ page: 'term', theme: 'dark', size: { width: 1280, height: 760 } });
        await show(t, 'lang.log');
        await area(t).evaluate((x) => { x.scrollTop = 2000 * 21; });
        await t.waitForFunction(() => /-42000px/.test(document.querySelector('.rf-nums').style.transform));
        const line = await t.evaluate(() => { const a = document.querySelector('.rf-text'); const n = document.querySelector('.rf-nums'); return [n.getBoundingClientRect().height === a.value.split('\n').length * 21, document.documentElement.scrollWidth <= window.innerWidth]; });
        step('files text: the numbers go along, long lines scroll inside', line.every(Boolean), JSON.stringify(line));
        await back(t);
        await show(t, 'notizen.txt');
        await type(t, '- fertig');
        await ctx.shot(t, '62-text-term-dark', false);
        await t.context().close();

        // phone
        for (const theme of ['light', 'dark']) {
          const m = await open({ size: { width: 390, height: 844 }, theme });
          await show(m, 'notizen.txt');
          await type(m, '- fertig');
          await ctx.shot(m, `62-text-phone-${theme}`, false);
          const box = await m.locator('.rf-edit').getByRole('button', { name: 'Speichern' }).boundingBox();
          const px = await area(m).evaluate((x) => parseFloat(getComputedStyle(x).fontSize));
          step(`files text: phone (${theme})`, (await wide(m)) <= 0 && box.height >= 44 && box.x + box.width <= 390 && px >= 14, JSON.stringify([box, px]));
          await m.context().close();
        }
        const m = await open({ size: { width: 390, height: 844 } });
        await m.getByRole('button', { name: 'Mehr', exact: true }).first().click();
        step('files text: a new file on the phone from the menu', (await m.getByRole('menuitem').allTextContents()).includes('Neue Datei') && !(await m.locator('.rf-tools').getByRole('button', { name: 'Neue Datei' }).isVisible()));
        await m.context().close();

        // as administrator: the strip stays, ending it with something unsaved asks
        const root = await files.start({ admin: { password: 'pw' } });
        try {
          fs.writeFileSync(path.join(root.home, 'index.html'), 'alt\n');
          // who is root already is not offered it
          if (process.getuid() === 0) fs.chownSync(root.home, 1000, 1000);
          const a = await open({ url: root.url() });
          await a.getByRole('button', { name: 'Mehr', exact: true }).first().click();
          await a.getByRole('menuitem', { name: 'Als Administrator' }).click();
          await dlg(a).locator('input').fill('pw');
          await dlg(a).getByRole('button', { name: 'Weiter' }).click();
          await a.locator('.rf-root').waitFor();
          await row(a, 'index.html').waitFor();
          await show(a, 'index.html');
          await type(a, 'root'); await save(a); await isSaved(a);
          // the keys of somebody else: a break could leave the file in the bin, that is said as well
          await back(a);
          fs.mkdirSync(path.join(root.home, 'konto')); fs.chmodSync(path.join(root.home, 'konto'), 0o777);
          fs.writeFileSync(path.join(root.home, 'konto', 'authorized_keys'), 'a\n');
          await a.locator('.rf-head').getByRole('button', { name: 'Neu laden' }).click();
          await row(a, 'konto').locator('.rf-open').click();
          await show(a, 'authorized_keys');
          await type(a, 'b'); await save(a);
          await dlg(a).getByText('kann die Datei deshalb kurz fehlen').waitFor();
          await ctx.shot(a, '62-text-danger-gap', false);
          await dlg(a).getByRole('button', { name: 'Speichern', exact: true }).click();
          await isSaved(a);
          await back(a);
          await a.locator('.rf-crumbs').getByRole('button', { name: 'demo' }).click();
          await show(a, 'index.html');
          let once = 0;
          await a.route('**/do', (r) => (r.request().postDataJSON().op === 'upload_finish' && !once++ ? r.fulfill({ status: 409, json: { ok: false, error: 'keeps_owner' } }) : r.continue()));
          await type(a, 'mehr'); await save(a);
          await dlg(a).getByText('Beim Speichern ginge die Gruppe dieser Datei verloren.').waitFor(); // it is the administrator already: no advice to become it
          step('files text: as administrator a group that cannot stay is said, without the advice for an account', await dlg(a).getByText('bleibt der Besitzer').count() === 0);
          await dlg(a).getByRole('button', { name: 'Abbrechen' }).click();
          await a.unroute('**/do');
          await ctx.shot(a, '62-text-root', false);
          await a.locator('.rf-root button').click();
          await dlg(a).getByText('gehen verloren').waitFor();
          await dlg(a).getByRole('button', { name: 'Abbrechen' }).click();
          const still = await area(a).inputValue();
          await a.locator('.rf-root button').click();
          await dlg(a).getByRole('button', { name: 'Beenden' }).click();
          await area(a).waitFor({ state: 'detached' });
          await a.locator('.rf-root').waitFor({ state: 'hidden' });
          const by = root.log.filter(([x]) => x === 'open' || x === 'upload').map(([x, y]) => x + ' ' + y.as);
          step('files text: as administrator', still === 'alt\nrootmehr' && fs.readFileSync(path.join(root.home, 'index.html'), 'utf8') === 'alt\nroot' && by.join() === 'open root,upload root,open root,upload root,open root', JSON.stringify([still, by]));
          await a.context().close();
        } finally { await root.close(); }

        const en = await open({ lang: 'en' });
        await row(en, 'notizen.txt').locator('.rf-open').click();
        await area(en).waitFor();
        step('files text: English', await en.getByRole('button', { name: 'Discard' }).isVisible() && !/text_|remote\.files/.test(await en.locator('.rf').textContent()));
        step('files text: no errors in the console', !errors.length, errors.join(' | '));
      } finally {
        await browser.close();
        await app.close();
      }
    },
  };
};
