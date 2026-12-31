'use strict';

// The file area of an SSH session in the browser (public/js/remote-files.js) on tests/e2e/files-app.js: look, upload,
// download, new folder, rename, bin, conflicts, a broken connection, read only, beside the terminal, light and dark,
// 390 px, keyboard. Everything happens in a temporary folder; the answers for a system folder, a missing bin and a
// refused folder are given by the scenario itself (page.route) — no request to delete /etc leaves the browser.

const fs = require('node:fs');
const path = require('node:path');

module.exports = (ctx) => {
  const { step } = ctx;
  return {
    async sshfiles() {
      const { chromium } = require('playwright');
      const app = await require('../files-app').start();
      const browser = await chromium.launch();
      const errors = [];
      const at = (...a) => path.join(app.home, ...a);
      const names = () => fs.readdirSync(app.home).filter((f) => !f.startsWith('.')).sort().join(' ');
      const fill = () => {
        for (const f of fs.readdirSync(app.home)) fs.rmSync(at(f), { recursive: true, force: true });
        for (const d of ['bilder', 'css']) fs.mkdirSync(at(d));
        fs.writeFileSync(at('index.html'), '<script>window.top.boese = 1</script>');
        fs.writeFileSync(at('notizen.txt'), 'n'.repeat(1300));
        fs.writeFileSync(at('logo.png'), 'x'.repeat(88000));
        fs.writeFileSync(at('<img src=x onerror=window.boese=1>.txt'), '');
        fs.writeFileSync(at('.profile'), '');
      };
      async function open({ page = 'files', size = { width: 1100, height: 760 }, theme = 'light', lang = 'de' } = {}) {
        const c = await browser.newContext({ viewport: size, colorScheme: theme, acceptDownloads: true, hasTouch: size.width < 500 });
        const p = await c.newPage();
        p.setDefaultTimeout(8000);
        p.on('pageerror', (e) => errors.push(String(e)));
        p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
        await p.goto(app.url(page, lang));
        return p;
      }
      const row = (p, name) => p.locator('.rf-row', { has: p.locator('.rf-nm b', { hasText: name }) });
      const menu = async (p, name, item) => { await row(p, name).getByRole('button', { name: 'Mehr zu' }).click(); await p.getByRole('menuitem', { name: item }).click(); };
      const dlg = (p) => p.locator('dialog.rf-dlg');
      const gone = (p, name) => row(p, name).waitFor({ state: 'detached' });
      const list = (p) => p.locator('.rf-row:not(.is-head) .rf-nm b').allTextContents();
      const wide = (p) => p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

      try {
        fill();
        const p = await open();
        await row(p, 'index.html').waitFor();
        step('files: folders first, hidden ones not shown, names are text', (await list(p)).join('|') === 'bilder|css|<img src=x onerror=window.boese=1>.txt|index.html|logo.png|notizen.txt' && !(await p.evaluate(() => window.boese)), JSON.stringify(await list(p)));
        await ctx.shot(p, '49-files-list', false);
        step('files: says which account is signed in', /^Angemeldet als demo/.test(await p.textContent('.rf-foot')), await p.textContent('.rf-foot'));

        // download
        const [d] = await Promise.all([p.waitForEvent('download'), menu(p, 'index.html', 'Herunterladen')]);
        step('files: a file is downloaded, HTML does not run', d.suggestedFilename() === 'index.html' && fs.readFileSync(await d.path(), 'utf8').includes('boese') && !(await p.evaluate(() => window.boese)));

        // new folder, rename, into it and back
        await p.getByRole('button', { name: 'Neuer Ordner' }).click();
        await dlg(p).locator('input').fill('a/b');
        await dlg(p).getByRole('button', { name: 'Anlegen' }).click();
        const slash = await dlg(p).locator('.rf-err').textContent();
        await dlg(p).locator('input').fill('Ä & "neu"');
        await p.keyboard.press('Enter');
        await row(p, 'Ä & "neu"').waitFor();
        await menu(p, 'Ä & "neu"', 'Umbenennen');
        await dlg(p).locator('input').fill('texte');
        await p.keyboard.press('Enter');
        await row(p, 'texte').waitFor();
        await row(p, 'texte').locator('.rf-open').click();
        await p.getByText('Dieser Ordner ist leer.').waitFor();
        await p.locator('.rf-crumbs button').last().click();
        await row(p, 'texte').waitFor();
        step('files: new folder (a name with a slash is refused), rename, into it and back by the path', /Schrägstrich/.test(slash) && names().includes('texte'), names());

        // upload: files, a name that is taken, a folder
        const input = p.locator('input[type=file]').first();
        await input.setInputFiles([{ name: 'notizen.txt', mimeType: 'text/plain', buffer: Buffer.from('neu') }, { name: 'team.jpg', mimeType: 'image/jpeg', buffer: Buffer.alloc(9e6, 7) }]);
        await dlg(p).getByText('gibt es schon').waitFor();
        await ctx.shot(p, '49-files-taken', false);
        await dlg(p).getByRole('button', { name: 'Beide behalten' }).click();
        await row(p, 'team.jpg').waitFor();
        await p.locator('.rf-up.is-done').nth(1).waitFor();
        await ctx.shot(p, '49-files-uploaded', false);
        step('files: upload beside a file of the same name, a large one in parts', fs.readFileSync(at('notizen (2).txt'), 'utf8') === 'neu' && fs.statSync(at('team.jpg')).size === 9e6 && fs.readFileSync(at('notizen.txt'), 'utf8').length === 1300, names());
        const up = path.join(path.dirname(await d.path()), 'gc-up');
        fs.mkdirSync(path.join(up, 'fotos', 'tief'), { recursive: true });
        fs.writeFileSync(path.join(up, 'fotos', 'tief', 'x'), 'x');
        await p.locator('input[type=file]').nth(1).setInputFiles(path.join(up, 'fotos'));
        await row(p, 'fotos').waitFor();
        fs.rmSync(up, { recursive: true, force: true });
        step('files: a folder keeps its folders', fs.readFileSync(at('fotos', 'tief', 'x'), 'utf8') === 'x');

        // dragged from the desktop: a real drag of the browser (CDP), with a file, a folder and an empty folder in it
        const src = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'gc-e2e-drag-'));
        fs.writeFileSync(path.join(src, 'gezogen.txt'), 'gezogen');
        fs.mkdirSync(path.join(src, 'album', 'leer'), { recursive: true });
        fs.writeFileSync(path.join(src, 'album', 'bild 1.jpg'), 'b');
        const cdp = await p.context().newCDPSession(p);
        const drag = (type) => cdp.send('Input.dispatchDragEvent', { type, x: 500, y: 400, data: { items: [], files: [path.join(src, 'gezogen.txt'), path.join(src, 'album')], dragOperationsMask: 1 } });
        await drag('dragEnter');
        await drag('dragOver');
        await p.waitForSelector('.rf-drop:not([hidden])');
        const zone = await p.textContent('.rf-drop');
        await ctx.shot(p, '49-files-drag', false);
        // CDP's dragCancel sends the page no dragleave, so this one event is made by hand
        await p.evaluate(() => document.querySelector('.rf-drop').parentNode.dispatchEvent(new DragEvent('dragleave', { bubbles: true })));
        await p.waitForSelector('.rf-drop', { state: 'hidden' });
        const none = !names().includes('gezogen');
        await drag('dragEnter');
        await drag('dragOver');
        await drag('drop');
        await row(p, 'gezogen.txt').waitFor();
        await row(p, 'album').waitFor();
        fs.rmSync(src, { recursive: true, force: true });
        step('files: dragged in: the zone names the folder, leaving does nothing, a folder comes whole, an empty one too',
          zone.includes(path.basename(app.home)) && none && fs.readFileSync(at('gezogen.txt'), 'utf8') === 'gezogen' && fs.readFileSync(at('album', 'bild 1.jpg'), 'utf8') === 'b' && fs.statSync(at('album', 'leer')).isDirectory() && !(await p.isVisible('.rf-drop')), names());

        // the connection to GateControl goes for one part: it is sent again
        let cut = 0;
        await p.route('**/upload/*', (r) => (cut++ ? r.continue() : r.abort('connectionreset')));
        await input.setInputFiles([{ name: 'zweimal', mimeType: 'text/plain', buffer: Buffer.from('ganz') }]);
        await p.getByText('neuer Versuch').waitFor();
        await row(p, 'zweimal').waitFor();
        await p.unroute('**/upload/*');
        step('files: a part that was lost is sent again', cut === 2 && fs.readFileSync(at('zweimal'), 'utf8') === 'ganz');
        app.drop();
        await p.getByRole('button', { name: 'Neu laden' }).click();
        await p.waitForTimeout(100);
        await row(p, 'zweimal').waitFor();
        step('files: a lost connection to the device comes back by itself', !(await p.isVisible('.rf-empty')));

        // cancel, once before the server has said that the upload began, once while its first part is on its way: the
        // page tidies up when it knows of the part, so the test waits for that answer and not for a time
        const partsLeft = () => fs.readdirSync(app.home, { recursive: true }).map(String).filter((f) => f.endsWith('.part'));
        const cancelled = () => p.waitForResponse((r) => r.url().endsWith('/do') && r.request().postDataJSON().op === 'upload_cancel');
        for (const when of ['begin', 'part']) {
          let on;
          let release;
          const there = new Promise((r) => { on = r; });
          const held = new Promise((r) => { release = r; });
          await p.route('**/do', async (r) => {
            if (when !== 'begin' || r.request().postDataJSON().op !== 'upload') { await r.fallback(); return; }
            const x = await r.fetch();
            on();
            await held;
            await r.fulfill({ response: x });
          });
          await p.route('**/upload/*', async (r) => { on(); await held; await r.continue().catch(() => {}); });
          await input.setInputFiles([{ name: 'abbruch', mimeType: 'text/plain', buffer: Buffer.from('x') }]);
          await there;
          const began = partsLeft().length;
          const said = cancelled();
          await p.getByRole('button', { name: 'abbruch abbrechen' }).click();
          await p.getByText('abgebrochen').first().waitFor();
          release();
          const r = await said;
          step(`files: cancelled (${when}): the part is gone when the server says so`, began === 1 && r.status() === 200 && !partsLeft().length && !fs.existsSync(at('abbruch')), JSON.stringify([began, r.status(), partsLeft()]));
          await p.unroute('**/upload/*');
          await p.unroute('**/do');
        }
        {
          // the request to cancel is lost twice (a phone without reception): it is sent again
          let lost = 0;
          let release;
          const held = new Promise((r) => { release = r; });
          let on;
          const there = new Promise((r) => { on = r; });
          await p.route('**/do', async (r) => { if (r.request().postDataJSON().op === 'upload_cancel' && lost < 2) { lost++; await r.abort('connectionreset'); } else await r.fallback(); });
          await p.route('**/upload/*', async (r) => { on(); await held; await r.continue().catch(() => {}); });
          await input.setInputFiles([{ name: 'abbruch', mimeType: 'text/plain', buffer: Buffer.from('x') }]);
          await there;
          const said = p.waitForResponse((r) => r.url().endsWith('/do') && r.request().postDataJSON().op === 'upload_cancel', { timeout: 15000 }).then(() => true, () => false);
          await p.getByRole('button', { name: 'abbruch abbrechen' }).click();
          release();
          step('files: cancelled without reception: the part goes as soon as it is back', await said && lost === 2 && !partsLeft().length, JSON.stringify([lost, partsLeft()]));
          await p.unroute('**/upload/*');
          await p.unroute('**/do');
        }

        // the bin
        await row(p, 'logo.png').locator('input').check();
        await row(p, 'zweimal').locator('input').check();
        await ctx.shot(p, '49-files-selected', false);
        await p.locator('.rf-sel').getByRole('button', { name: 'Löschen' }).click();
        await ctx.shot(p, '49-files-delete', false);
        await dlg(p).getByRole('button', { name: 'Löschen' }).click();
        await gone(p, 'zweimal');
        await p.getByRole('button', { name: 'Mehr', exact: true }).click();
        await p.getByRole('menuitem', { name: 'Papierkorb' }).click();
        await p.getByRole('button', { name: 'logo.png zurückholen' }).waitFor();
        await ctx.shot(p, '49-files-bin', false);
        await p.getByRole('button', { name: 'logo.png zurückholen' }).click();
        await p.getByRole('button', { name: 'logo.png zurückholen' }).waitFor({ state: 'detached' });
        await p.getByRole('button', { name: 'Papierkorb leeren' }).click();
        await dlg(p).getByRole('button', { name: 'Papierkorb leeren' }).click();
        await p.getByText('Der Papierkorb ist leer.').waitFor();
        await p.getByRole('button', { name: 'Zu den Dateien' }).click();
        await row(p, 'logo.png').waitFor();
        step('files: delete puts into the bin, back from it, empty it', fs.statSync(at('logo.png')).size === 88000 && !fs.existsSync(at('zweimal')), names());
        await menu(p, 'team.jpg', 'Löschen');
        await dlg(p).getByText('Sofort endgültig löschen').click();
        await dlg(p).getByRole('button', { name: 'Löschen' }).click();
        await gone(p, 'team.jpg');
        step('files: with the tick it is gone for good', fs.readdirSync(at('.local/share/Trash/files')).length === 0);

        // where others may write it only goes into the bin, and that is said
        fs.mkdirSync(at('gemeinsam')); fs.chmodSync(at('gemeinsam'), 0o777); fs.writeFileSync(at('gemeinsam', 'liste.txt'), 'x');
        await p.getByRole('button', { name: 'Neu laden' }).click();
        await row(p, 'gemeinsam').locator('.rf-open').click();
        await menu(p, 'liste.txt', 'Löschen');
        await dlg(p).getByText('Sofort endgültig löschen').click();
        await dlg(p).getByRole('button', { name: 'Löschen' }).click();
        await dlg(p).getByText('In diesem Ordner dürfen auch andere schreiben. Der Eintrag liegt jetzt im Papierkorb').waitFor();
        await ctx.shot(p, '49-files-kept', false);
        await dlg(p).getByRole('button', { name: 'Schließen' }).click();
        await gone(p, 'liste.txt');
        step('files: where others may write nothing is gone for good at once', fs.readdirSync(at('.local/share/Trash/files')).length === 1);
        fs.rmdirSync(at('gemeinsam'));
        for (const d of ['files', 'info']) for (const f of fs.readdirSync(at('.local/share/Trash', d))) fs.rmSync(at('.local/share/Trash', d, f));
        await p.locator('.rf-crumbs button').last().click();
        await row(p, 'logo.png').waitFor();

        // hidden files, sorting, menu by right click and keyboard
        await p.getByRole('button', { name: 'Mehr', exact: true }).click();
        await p.getByRole('menuitem', { name: 'Versteckte Dateien zeigen' }).click();
        const hid = await list(p);
        await p.getByRole('button', { name: /^Nach Größe sortieren/ }).click();
        await p.getByRole('button', { name: /^Nach Größe sortieren/ }).click();
        const big = (await list(p)).find((n) => /\./.test(n) && n !== '.local');
        await row(p, 'notizen.txt').click({ button: 'right' });
        await p.keyboard.press('ArrowDown');
        const second = await p.evaluate(() => document.activeElement.textContent);
        await p.keyboard.press('Escape');
        step('files: hidden files, sort by size, menu by right click with arrows and Escape', hid.includes('.profile') && big === 'logo.png' && second === 'Herunterladen' && !(await p.isVisible('.rf-menu')), JSON.stringify([hid, big, second]));

        // a large folder: drawn in parts, a tick touches its row only
        fs.mkdirSync(at('riesig'));
        for (let i = 0; i < 5000; i++) fs.writeFileSync(at('riesig', `datei-${i}.txt`), '');
        await p.getByRole('button', { name: 'Neu laden' }).click();
        await row(p, 'riesig').locator('.rf-open').click();
        await p.getByText('datei-4999.txt', { exact: true }).waitFor();
        const rowsNow = () => p.locator('.rf-row:not(.is-head)').count();
        const first = await rowsNow();
        await p.evaluate(() => { document.querySelectorAll('.rf-row').forEach((r) => { r.old = true; }); });
        await p.locator('.rf-row:not(.is-head) input').nth(3).click();
        const same = await p.evaluate(() => [...document.querySelectorAll('.rf-row')].every((r) => r.old));
        const [on, head] = await p.evaluate(() => [document.querySelectorAll('.rf-row.is-on').length, document.querySelector('.is-head input').indeterminate]);
        await p.locator('.rf-main').evaluate((m) => { m.scrollTop = m.scrollHeight; });
        await p.waitForFunction((n) => document.querySelectorAll('.rf-row:not(.is-head)').length > n, first);
        const later = await rowsNow();
        await p.locator('.is-head input').click();
        // 5000 at once go in pieces; the second one does not get through: what the first did is said and shown
        await p.route('**/do', async (r) => {
          const b = r.request().postDataJSON();
          if (b.op !== 'remove') { await r.continue(); return; }
          p.pieces = (p.pieces || 0) + 1;
          if (p.pieces === 1) { const a = await r.fetch(); p.first = (await a.json()).done.length; await r.fulfill({ response: a }); return; }
          await r.fulfill({ status: 502, json: { ok: false, error: 'closed' } });
        });
        await p.locator('.rf-sel').getByRole('button', { name: 'Löschen' }).click();
        await dlg(p).getByRole('button', { name: 'Löschen' }).click();
        await dlg(p).getByText(/^\d+ von 5\.000 erledigt, dann ging/).waitFor({ timeout: 30000 });
        const reason = await dlg(p).locator('p').innerText();
        const wentAway = 5000 - fs.readdirSync(at('riesig')).length;
        const shows = await p.locator('.rf-foot').innerText();
        await ctx.shot(p, '49-files-partly', false);
        await dlg(p).getByRole('button', { name: 'Schließen' }).click();
        await p.unroute('**/do');
        step('files: a piece that does not get through: how many went, why, and the list as it is', p.pieces === 2 && wentAway === p.first && p.first > 0 && new RegExp(`^${p.first} von 5`).test(reason) && /abgerissen/.test(reason), JSON.stringify([p.pieces, p.first, wentAway, reason, shows]));
        for (let i = 0; i < 5000; i++) fs.writeFileSync(at('riesig', `datei-${i}.txt`), '');
        const named = p.waitForResponse((r) => r.url().endsWith('/do') && r.request().postDataJSON().op === 'list');
        await p.getByRole('button', { name: 'Neu laden' }).click();
        await again;
        await p.waitForTimeout(500);
        await p.locator('.is-head input').click();
        const allPicked = await p.locator('.rf-sel b').textContent();
        await p.getByRole('button', { name: 'Auswahl aufheben' }).click();
        const left = await p.locator('.rf-row.is-on').count();
        step('files: 5000 entries: in parts, a tick redraws nothing else, „alle“ means all', first === 300 && later > first && later < 2000 && same && on === 1 && head && /5\.000/.test(allPicked) && left === 0, JSON.stringify([first, later, same, on, head, allPicked, left]));
        // the long list is gone when the bin is shown: scrolling there builds none of its rows (they would not be seen,
        // but take seconds), so nothing may be made at all
        await p.locator('.rf-head').getByRole('button', { name: 'Mehr' }).click();
        await p.getByRole('menuitem', { name: 'Papierkorb' }).click();
        await p.getByText('30 Tage').waitFor({ timeout: 30000 });
        const made = await p.evaluate(() => {
          const make = document.createElement;
          let n = 0;
          document.createElement = function (...a) { n++; return make.apply(document, a); };
          const m = document.querySelector('.rf-main');
          m.scrollTop = m.scrollHeight;
          m.dispatchEvent(new Event('scroll'));
          document.createElement = make;
          return n;
        });
        step('files: the bin after a long list: scrolling builds nothing of that list', made === 0, String(made));
        await p.locator('.rf-crumbs button').first().click();
        await p.locator('.rf-row:not(.is-bin)').first().waitFor();
        await p.locator('.rf-crumbs button').last().click();
        await row(p, 'css').waitFor();
        fs.rmSync(at('riesig'), { recursive: true });
        await p.getByRole('button', { name: 'Neu laden' }).click();
        await row(p, 'riesig').waitFor({ state: 'detached' });

        // what the device would say to a system folder, without a bin, without rights: answered here
        const asked = [];
        let reply = {};
        await p.route('**/do', async (r) => {
          const b = r.request().postDataJSON();
          if (b.op === 'has_bin') { await r.fulfill({ json: { ok: true, bin: reply.bin !== false } }); return; }
          if (b.op !== 'remove' && !(b.op === 'list' && reply.list)) { await r.continue(); return; }
          asked.push(b);
          const code = b.op === 'list' ? null : reply.code(b);
          await r.fulfill(b.op === 'list' ? { status: 403, json: { ok: false, error: reply.list } } : { json: { ok: true, done: code ? [] : b.ids, failed: code ? b.ids.map((id) => ({ id, code })) : [] } });
        });
        reply = { code: (b) => (b.confirm === 'css' ? null : 'system') };
        await menu(p, 'css', 'Löschen');
        await dlg(p).getByRole('button', { name: 'Löschen' }).click();
        await dlg(p).getByText('„css“ wirklich löschen?').waitFor();
        const locked = await dlg(p).getByRole('button', { name: 'Löschen' }).isDisabled();
        await ctx.shot(p, '49-files-system', false);
        await dlg(p).locator('input').fill('css');
        // the question is closed before it is asked again with the name: what counts is that
        const named = p.waitForResponse((x) => x.url().endsWith('/do') && x.request().postDataJSON().op === 'remove' && !!x.request().postDataJSON().confirm);
        await dlg(p).getByRole('button', { name: 'Löschen' }).click();
        await named;
        await dlg(p).waitFor({ state: 'detached' });
        step('files: a system folder needs its name typed', locked && asked.length === 2 && asked[0].confirm === null && asked[1].confirm === 'css' && fs.existsSync(at('css')), JSON.stringify(asked));
        asked.length = 0;
        reply = { code: () => 'mounted' };
        await menu(p, 'css', 'Löschen');
        await dlg(p).getByRole('button', { name: 'Löschen' }).click();
        await dlg(p).getByText('Laufwerk').waitFor();
        await ctx.shot(p, '49-files-mounted', false);
        await dlg(p).getByRole('button').last().click();
        await dlg(p).waitFor({ state: 'detached' });
        step('files: a drive in the folder: it says so and deletes nothing', asked.length === 1);
        asked.length = 0;
        // known before (has_bin) or only from the answer: it says that it is for good
        for (const known of [true, false]) {
          asked.length = 0;
          reply = { bin: !known, code: (b) => (b.forever ? null : 'no_trash') };
          await menu(p, 'css', 'Löschen');
          if (!known) await dlg(p).getByRole('button', { name: 'Löschen' }).click();
          await dlg(p).getByText('ist endgültig weg').waitFor();
          const boxes = await dlg(p).locator('input').count();
          if (known) await ctx.shot(p, '49-files-no-bin', false);
          await dlg(p).getByRole('button', { name: 'Abbrechen' }).click();
          await dlg(p).waitFor({ state: 'detached' });
          step(`files: no bin (${known ? 'known before' : 'from the answer'}): it says for good, „Abbrechen“ deletes nothing`, boxes === 0 && asked.length === (known ? 0 : 1) && asked.every((b) => b.forever === false), JSON.stringify(asked));
        }
        reply = { list: 'denied' };
        await row(p, 'bilder').locator('.rf-open').click();
        await p.getByText('Keine Rechte für diesen Ordner').waitFor();
        await ctx.shot(p, '49-files-denied', false);
        await p.unroute('**/do');
        await p.getByRole('button', { name: 'Zurück zu demo' }).click();
        await row(p, 'bilder').waitFor();
        step('files: no rights: a sentence and the way back', true);

        app.end('access_revoked');
        await p.getByRole('button', { name: 'Neu laden' }).click();
        await p.getByText('Der Zugang wurde beendet').waitFor();
        step('files: access withdrawn: it says so and offers no retry', !(await p.getByRole('button', { name: 'Noch einmal' }).count()));
        await p.context().close();

        // read only
        app.renew({ write: false });
        const r = await open({ lang: 'en' });
        await row(r, 'logo.png').waitFor();
        await row(r, 'logo.png').getByRole('button', { name: 'More for' }).click();
        const items = await r.getByRole('menuitem').allTextContents();
        step('files: read only offers downloading and nothing that changes', items.join() === 'View,Download,View rights' && !(await r.getByRole('button', { name: 'Upload' }).count()), items.join());
        await r.context().close();

        // a gateway: the hint, and what the next update replaces
        for (const n of ['docker-compose.yml', 'update.sh', 'settings.txt']) fs.writeFileSync(at(n), 'x');
        app.renew({ gateway: true, replaced: (f) => /(docker-compose\.yml|update\.sh)$/.test(f) });
        for (const [theme, size] of [['light', undefined], ['dark', { width: 390, height: 780 }]]) {
          const g = await open({ theme, ...(size ? { size } : {}) });
          await row(g, 'update.sh').waitFor();
          const marked = await g.locator('.rf-row', { has: g.locator('.rf-mark') }).locator('.rf-nm b').allTextContents();
          await ctx.shot(g, '49-files-gateway-' + (size ? 'phone-' : '') + theme, false);
          step(`files of a gateway (${theme}): the hint, the marks, nothing sideways`, /Das ist dein Gateway\..*Markierte Dateien/.test(await g.locator('.rf-gate').innerText()) && marked.sort().join() === 'docker-compose.yml,update.sh' && await g.evaluate(() => document.documentElement.scrollWidth <= innerWidth), JSON.stringify(marked));
          await g.context().close();
        }
        app.renew({ gateway: true });
        const g2 = await open();
        await row(g2, 'update.sh').waitFor();
        step('files of a gateway without a host updater: no word about marks', !/Markierte/.test(await g2.locator('.rf-gate').innerText()) && !(await g2.locator('.rf-mark').count()));
        await g2.context().close();
        app.renew();
        const g3 = await open();
        await row(g3, 'update.sh').waitFor();
        step('files of a device: no hint', !(await g3.locator('.rf-gate').isVisible()));
        await g3.context().close();
        for (const n of ['docker-compose.yml', 'update.sh', 'settings.txt']) fs.unlinkSync(at(n));

        // beside the terminal, light and dark, and on a phone
        fill();
        app.renew();
        {
          // the font arrives after the terminal was measured with another one: it measures again by itself
          let let_go;
          const held = new Promise((r) => { let_go = r; });
          const c = await browser.newContext({ viewport: { width: 1280, height: 760 } });
          await c.route('**/jetbrains-mono*', async (r) => { await held; await r.continue(); });
          // wider than whatever this computer has instead of it
          await c.route('**/css/app.css*', async (r) => { const a = await r.fetch(); await r.fulfill({ response: a, body: (await a.text()).replaceAll("font-family: 'JetBrains Mono';", "font-family: 'JetBrains Mono'; size-adjust: 130%;") }); });
          const t = await c.newPage();
          await t.goto(app.url('term'), { waitUntil: 'commit' }); // the font belongs to "load"
          await t.waitForSelector('#rterm-pill.rdp-pill--connected');
          const other = app.sizes.at(-1);
          let_go();
          await t.waitForFunction(() => document.fonts.check('14px "JetBrains Mono"'));
          await t.waitForTimeout(400);
          const [own, cell] = [app.sizes.at(-1), await t.evaluate(() => { const r = document.querySelector('.xterm-screen'); return r.getBoundingClientRect().width; })];
          // what a terminal measures that has the font from the beginning
          await t.evaluate(() => window.dispatchEvent(new Event('resize')));
          await t.waitForTimeout(200);
          await t.setViewportSize({ width: 1279, height: 760 });
          await t.waitForTimeout(200);
          await t.setViewportSize({ width: 1280, height: 760 });
          await t.waitForTimeout(200);
          step('terminal: a font that arrives late does not leave it with the wrong number of columns', other !== own && app.sizes.at(-1) === own, JSON.stringify([other, own, app.sizes.at(-1), cell]));
          await c.close();
        }
        for (const theme of ['light', 'dark']) {
          const t = await open({ page: 'term', theme, size: { width: 1280, height: 760 } });
          await t.waitForSelector('#rterm-pill.rdp-pill--connected');
          const before = app.sizes.at(-1);
          await t.click('#rterm-btn-files');
          await row(t, 'logo.png').waitFor();
          await t.waitForTimeout(300);
          const less = app.sizes.at(-1);
          const ways = [await t.locator('.rterm-files .rf-back').isVisible(), await t.locator('.rterm-files .rf-x').isVisible()].join();
          await ctx.shot(t, '49-files-terminal-' + theme, false);
          await t.locator('.rterm-files').getByRole('button', { name: 'Schließen' }).click();
          await t.waitForTimeout(300);
          step(`files beside the terminal (${theme}): it takes half, the terminal follows and gets its width back`, less < before && ways === 'false,true' && app.sizes.at(-1) === before && !(await t.isVisible('#rterm-files')), JSON.stringify([before, less, app.sizes.at(-1), ways]));
          await t.context().close();
          const m = await open({ page: 'term', theme, size: { width: 390, height: 780 } });
          await m.waitForSelector('#rterm-pill.rdp-pill--connected');
          await m.click('#rterm-btn-files');
          await row(m, 'logo.png').waitFor();
          await ctx.shot(m, '49-files-phone-' + theme, false);
          const small = await m.evaluate(() => [...document.querySelectorAll('.rf button, .rf .rf-tick')].filter((b) => { const q = b.getBoundingClientRect(); return q.width && !b.closest('.is-head') && (q.height < 40 || q.width < 24); }).map((b) => b.className + b.textContent));
          await row(m, 'logo.png').locator('input').check();
          await m.locator('.rf-sel').getByRole('button', { name: 'Löschen' }).click();
          await ctx.shot(m, '49-files-phone-delete-' + theme, false);
          const over = await wide(m);
          const box = await dlg(m).boundingBox();
          const mid = Math.abs(box.x + box.width / 2 - 195) < 2 && box.y > 60;
          await dlg(m).getByRole('button', { name: 'Abbrechen' }).click();
          await m.getByRole('button', { name: 'Zurück' }).click();
          step(`files on a phone (${theme}): the whole screen, targets large enough, nothing sideways, back to the terminal`, !small.length && over <= 0 && mid && !(await m.locator('.rterm-files .rf-x').isVisible()) && !(await m.isVisible('#rterm-files')), JSON.stringify([small, over, box]));
          await m.context().close();
        }
        step('files: every change is in the log, none with contents', app.log.length > 10 && app.log.every(([a, x]) => /^[a-z_]+$/.test(a) && typeof x.path === 'string'), app.log.map((x) => x[0]).join(' '));
        step('files: no script or CSP error', errors.length === 0, errors.slice(0, 3).join(' | '));
      } finally {
        await browser.close();
        await app.close();
      }
    },
  };
};
