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
      const dlg = (p) => p.locator('dialog.rf-dlg[open]'); // a closed one is taken away a moment later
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
          // who changes something in the folder: said below the list, in one line or two, never sideways
          const ways = {};
          for (const [k, way] of Object.entries({ none: { way: 'root' }, move: { way: 'move' }, account: { way: 'account', as: 'kim' }, lost: { way: 'lost', as: 'kim' } })) {
            const h = async (r) => { if (r.request().postDataJSON().op !== 'list') { await r.fallback(); return; } const q = await r.fetch(); await r.fulfill({ response: q, json: { ...await q.json(), way: undefined, as: undefined, ...way } }); };
            await m.route('**/do', h);
            const again = m.waitForResponse((x) => x.url().endsWith('/do') && x.request().postDataJSON().op === 'list');
            await m.getByRole('button', { name: 'Neu laden' }).click();
            await again;
            await m.locator('.rf:not([aria-busy])').waitFor();
            ways[k] = [await m.locator('.rf-way').allTextContents(), await wide(m)];
            if (k !== 'none') await ctx.shot(m, `54-admin-phone-way-${k}-${theme}`, false);
            await m.unroute('**/do', h);
          }
          step(`files as administrator on a phone (${theme}): it says who changes something here`, JSON.stringify(ways) === JSON.stringify({ none: [[], 0], move: [['Hier dürfen auch andere etwas ändern.'], 0], account: [['Änderungen hier geschehen mit den Rechten von „kim“.'], 0], lost: [['Die Verbindung mit den Rechten von „kim“ ist abgebrochen. Beende „Als Administrator“ und starte es neu.'], 0] }), JSON.stringify(ways));
          // in the folder of an account it does the deleting: into its own bin, and that is said; no bin there: the page may ask
          {
            const sent = [];
            let has = { bin: true, forever: true, whose: 'kim' };
            const h = async (r) => {
              const b = r.request().postDataJSON();
              const day = Date.now() - 3600e3;
              if (b.op === 'has_bin') await r.fulfill({ json: { ok: true, ...has } });
              else if (b.op === 'remove') { sent.push(b.forever); await r.fulfill({ json: { ok: true, done: [], failed: b.ids.map((id) => ({ id, code: 'account_lost' })) } }); } else if (b.op === 'bin') await r.fulfill({ json: { ok: true, more: false, items: [{ id: '1000_YQ.0', name: 'alt.html', from: '/home/kim/web', at: day, own: true, type: 'file', size: 3, whose: 'kim' }, { id: 'Yg.0', name: 'von-root', from: '/home/kim/web', at: day, own: true, type: 'dir', size: null, whose: 'root' }] } });
              else await r.fallback();
            };
            await m.route('**/do', h);
            const click = async () => { await row(m, 'kontakt.html').getByRole('button', { name: /Mehr/ }).click(); await m.getByRole('menuitem', { name: 'Löschen' }).click(); };
            await click();
            await dlg(m).getByText('Das kommt in den Papierkorb von „kim“').waitFor();
            await ctx.shot(m, '54-admin-phone-delete-of-' + theme, false);
            await dlg(m).getByRole('button', { name: 'Löschen' }).click();
            await dlg(m).getByText('Zur Sicherheit wird in seinen Ordnern nichts mehr geändert').waitFor();
            await dlg(m).getByRole('button', { name: 'Schließen' }).click();
            has = { bin: false, forever: true, whose: 'kim' };
            await click();
            await dlg(m).getByText('endgültig weg').waitFor();
            await dlg(m).getByRole('button', { name: 'Abbrechen' }).click();
            await m.getByRole('button', { name: 'Mehr', exact: true }).first().click();
            await m.getByRole('menuitem', { name: 'Papierkorb' }).click();
            await m.locator('.rf-row.is-bin').first().waitFor();
            const says = await m.locator('.rf-row.is-bin small').allTextContents();
            await ctx.shot(m, '54-admin-phone-bin-of-' + theme, false);
            step(`files as administrator on a phone (${theme}): whose bin it is, before and after; a lost channel is said`, JSON.stringify(sent) === '[false]' && says.length === 2 && /^Papierkorb von kim · /.test(says[0]) && /^Papierkorb von root · /.test(says[1]) && await wide(m) <= 0, JSON.stringify([sent, says]));
            const gone = async (r) => { if (r.request().postDataJSON().op === 'bin') await r.fulfill({ json: { ok: true, more: false, items: [], unread: 'account_lost' } }); else await r.fallback(); };
            await m.route('**/do', gone);
            await m.getByRole('button', { name: 'Neu laden' }).click();
            await m.getByText('Der Papierkorb des Kontos lässt sich gerade nicht lesen. Die Verbindung mit den Rechten dieses Kontos ist abgebrochen.').waitFor();
            await ctx.shot(m, '54-admin-phone-bin-unread-' + theme, false);
            step(`files as administrator on a phone (${theme}): the bin of an account that cannot be read says so`, await wide(m) <= 0 && await m.getByText('Beende „Als Administrator“ und starte es neu.').isVisible());
            await m.unroute('**/do', gone);
            // not in order: what root has there is still listed, with the reason above it
            const spoilt = async (r) => { if (r.request().postDataJSON().op === 'bin') await r.fulfill({ json: { ok: true, more: false, items: [{ id: 'Yg.1', name: 'bild.png', from: '/home/kim/web', at: Date.now() - 3600e3, own: true, type: 'file', size: 5, whose: 'root' }], unread: 'account_trash' } }); else await r.fallback(); };
            await m.route('**/do', spoilt);
            await m.getByRole('button', { name: 'Neu laden' }).click();
            await m.getByText('Der Papierkorb dieses Kontos hat unsichere Rechte, oder etwas anderes liegt an seiner Stelle.').waitFor();
            await ctx.shot(m, '54-admin-phone-bin-spoilt-' + theme, false);
            step(`files as administrator on a phone (${theme}): the bin of an account that is not in order, and the one of root below it`, await wide(m) <= 0 && await m.locator('.rf-row.is-bin').count() === 1 && await m.getByRole('button', { name: 'Papierkorb leeren' }).count() === 0 && await m.getByRole('button', { name: /bild\.png.*endgültig|endgültig.*bild\.png/ }).count() === 1);
            await m.unroute('**/do', spoilt);
            await m.unroute('**/do', h);
            await m.getByRole('button', { name: 'Zu den Dateien' }).click();
            await row(m, 'kontakt.html').waitFor();
            // uploaded with the rights of the account: what it could not do is said
            let bin = true;
            const up = async (r) => {
              const { op, name } = r.request().postDataJSON();
              if (op === 'upload') await r.fulfill(bin ? { json: { ok: true, upload: 'a1', part: 1e6, name } } : { status: 409, json: { ok: false, error: 'no_own_trash' } });
              else if (op === 'upload_finish') await r.fulfill({ json: { ok: true, id: 'YQ', group: 1 } });
              else if (op === 'upload_cancel') await r.fulfill({ json: { ok: true } });
              else await r.fallback();
            };
            await m.route('**/do', up);
            const send = async () => {
              await m.locator('input[type=file]').first().setInputFiles({ name: 'leer.txt', mimeType: 'text/plain', buffer: Buffer.alloc(0) });
              await dlg(m).getByRole('button', { name: 'Hochladen' }).click(); // whose it shall be
            };
            await send();
            await dlg(m).getByText('Eine Datei gehört jetzt zu einer anderen Gruppe als vorher.').waitFor();
            await ctx.shot(m, '54-admin-phone-upload-group-' + theme, false);
            await dlg(m).getByRole('button', { name: 'Schließen' }).click();
            bin = false;
            await send();
            await m.getByText('Hier gibt es keinen Papierkorb, deshalb lässt sich die alte Datei nicht ersetzen.').waitFor();
            step(`files as administrator on a phone (${theme}): a group that could not stay, and an account without a bin, are said after an upload`, await wide(m) <= 0);
            await m.unroute('**/do', up);
            // copied into the folder of an account: said before, and after
            await m.getByRole('button', { name: 'Neu laden' }).click();
            const copy = async (r) => {
              const b = r.request().postDataJSON();
              if (b.op === 'list') { const x = await r.fetch(); await r.fulfill({ json: { ...await x.json(), way: 'account', as: 'kim' } }); } else if (b.op === 'paste') await r.fulfill({ json: { ok: true, job: 'j1' } });
              else if (b.op === 'paste_go') await r.fulfill({ json: { ok: true, state: 'done', now: null, at: 1, of: 1, files: 1, bytes: 1, all: 1, done: [Buffer.from('kontakt.html').toString('base64url')], failed: [], skipped: [], kept: [], given: 1 } });
              else await r.fallback();
            };
            await m.route('**/do', copy);
            await m.getByRole('button', { name: 'Neu laden' }).click();
            await m.locator('.rf-foot').getByText('kim').waitFor();
            await ctx.shot(m, '54-admin-phone-by-account-' + theme, false);
            await row(m, 'kontakt.html').getByRole('button', { name: /Mehr/ }).click();
            await m.getByRole('menuitem', { name: /Kopieren/ }).click();
            await dlg(m).getByText('Was du hier einfügst, gehört danach in der Regel „kim“.').waitFor();
            await ctx.shot(m, '54-admin-phone-copy-whose-' + theme, false);
            await dlg(m).getByRole('button', { name: /kopieren/ }).last().click();
            await dlg(m).getByText('Eine Kopie gehört jetzt dem Konto, dem auch der Ordner gehört.').waitFor();
            await dlg(m).getByRole('button', { name: 'Schließen' }).click();
            step(`files as administrator on a phone (${theme}): with whose rights, and whose a copy will be`, await wide(m) <= 0);
            await m.unroute('**/do', copy);
            await m.getByRole('button', { name: 'Neu laden' }).click();
          }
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
          // the question is closed before it is asked again with the name: what counts is that
          const again = m.waitForResponse((x) => x.url().endsWith('/do') && x.request().postDataJSON().op === 'remove' && !!x.request().postDataJSON().confirm);
          await dlg(m).getByRole('button', { name: 'Löschen' }).click();
          await again;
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

        // what was begun stays with its role and its folder, whatever the page shows by then
        {
          fill();
          tries._reset();
          app.renew({ sudo: true });
          for (let i = 0; i < 700; i++) fs.writeFileSync(at('html', `z${i}`), 'x');
          const r = await open();
          const sent = []; // every changing request: [op, as, folder]
          const hold = {}; // op → { reached, go }: its answer waits
          const wait = (op) => { let go; let reached; hold[op] = { held: new Promise((x) => { go = x; }), at: new Promise((x) => { reached = x; }) }; Object.assign(hold[op], { go, reached }); return hold[op]; };
          await r.route('**/do', async (q) => {
            const b = q.request().postDataJSON();
            if (['remove', 'rename', 'mkdir', 'bin_do'].includes(b.op)) sent.push([b.op, b.as || 'konto', Buffer.from(b.dir, 'base64url').toString().split('/').pop()]);
            const h = hold[b.op];
            if (!h) { await q.fallback(); return; }
            delete hold[b.op];
            const answer = await q.fetch();
            h.reached();
            await h.held;
            await q.fulfill(h.json ? { response: answer, json: h.json } : { response: answer });
          });
          const elsewhere = () => r.evaluate(async (base) => { const { csrf } = JSON.parse(document.getElementById('rf-cfg').textContent); await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify({ op: 'root_off' }) }); }, new URL('/x/files/do', app.url()).href);
          // no list is on its way any more: its answer after the end of root would close a question under the click
          const quiet = () => r.locator('.rf:not([aria-busy])').waitFor();
          const rise = async () => { await r.getByRole('button', { name: 'Als Administrator öffnen' }).click(); await type(r, PW); await strip(r).waitFor(); await r.locator('.rf-row:not(.is-head)').first().waitFor(); await quiet(); };
          const alike = (want) => sent.length > 0 && sent.every((x) => x.join() === want);
          await toDenied(r);
          await r.getByRole('button', { name: 'Als Administrator öffnen' }).click();
          const fill2 = await dlg(r).getByLabel('sudo-Passwort').getAttribute('autocomplete');
          await type(r, PW);
          await row(r, 'index.html').waitFor();
          step('files as administrator: the browser is not asked to fill in a stored password', fill2 === 'new-password', fill2);

          // a long deletion as root: „Beenden“ waits, and what is left goes on as root or not at all
          let h = wait('remove');
          await r.locator('.is-head input').click();
          await r.locator('.rf-sel').getByRole('button', { name: 'Löschen' }).click();
          await dlg(r).getByRole('button', { name: 'Löschen' }).click();
          await h.at;
          await strip(r).getByRole('button', { name: 'Administrator beenden' }).click();
          const told = await dlg(r).locator('p').innerText();
          await dlg(r).getByRole('button', { name: 'Abbrechen' }).click();
          await elsewhere(); // another window ends it all the same
          const before = fs.readdirSync(at('html')).length;
          await r.locator('.rf-head').getByRole('button', { name: 'Neu laden' }).click(); // the page hears of it: it shows the account now
          await r.getByText('Nicht mehr Administrator').waitFor();
          h.go();
          await dlg(r).getByText('dann ging es nicht weiter').waitFor();
          await dlg(r).getByRole('button', { name: 'Schließen' }).click();
          step('files as administrator: a deletion under way never changes sides', /Es läuft noch ein Vorgang/.test(told) && sent.length > 1 && alike('remove,root,html') && fs.readdirSync(at('html')).length === before, JSON.stringify([told, sent, before]));

          // a question that is open while root ends is answered as root — and refused — or closed
          await rise();
          sent.length = 0;
          fs.writeFileSync(at('html', 'robots.txt'), 'x');
          await r.locator('.rf-head').getByRole('button', { name: 'Neu laden' }).click();
          await quiet();
          await row(r, 'robots.txt').getByRole('button', { name: /Mehr/ }).click();
          await r.getByRole('menuitem', { name: 'Löschen' }).click();
          await dlg(r).getByRole('button', { name: 'Löschen' }).waitFor();
          await elsewhere();
          await dlg(r).getByRole('button', { name: 'Löschen' }).click();
          await r.getByText('Nicht mehr Administrator').waitFor();
          await dlg(r).getByRole('button', { name: 'Schließen' }).click();
          step('files as administrator: a question asked as root is never answered as the account', alike('remove,root,html') && fs.existsSync(at('html', 'robots.txt')), JSON.stringify(sent));
          await rise();
          sent.length = 0;
          h = wait('list');
          await r.locator('.rf-head').getByRole('button', { name: 'Neu laden' }).click();
          await h.at;
          await elsewhere();
          h.go();
          h = wait('has_bin'); // the page hears of the end while the next question is on its way
          await row(r, 'robots.txt').getByRole('button', { name: /Mehr/ }).click();
          await r.getByRole('menuitem', { name: 'Umbenennen' }).click();
          await dlg(r).locator('input').waitFor();
          await r.evaluate(() => { document.querySelector('.rf-head [aria-label="Neu laden"]').click(); });
          await r.getByText('Nicht mehr Administrator').waitFor();
          step('files as administrator: the end closes the questions that are open', await dlg(r).count() === 0 && sent.length === 0, JSON.stringify(sent));
          delete hold.has_bin;

          // a request that hangs keeps nobody administrator; what is left of it does not go on under the next root
          for (let i = 0; i < 700; i++) fs.writeFileSync(at('html', `y${i}`), 'x');
          await rise();
          sent.length = 0;
          h = wait('remove');
          await r.locator('.is-head input').click();
          await r.locator('.rf-sel').getByRole('button', { name: 'Löschen' }).click();
          await dlg(r).getByRole('button', { name: 'Löschen' }).click();
          await h.at;
          const pieces = sent.length;
          await strip(r).getByRole('button', { name: 'Administrator beenden' }).click();
          await dlg(r).getByRole('button', { name: 'Trotzdem beenden' }).click();
          await strip(r).waitFor({ state: 'hidden' });
          await rise();
          h.go();
          await dlg(r).getByText('dann ging es nicht weiter').waitFor();
          await dlg(r).getByRole('button', { name: 'Schließen' }).click();
          step('files as administrator: „Trotzdem beenden“ while something hangs, nothing of it goes on under the next root', pieces === 1 && sent.length === 1 && await strip(r).isVisible(), JSON.stringify(sent));
          await strip(r).getByRole('button', { name: 'Administrator beenden' }).click();
          await strip(r).waitFor({ state: 'hidden' });

          // something begun while the password was asked for: not administrator before it is through
          await r.getByRole('button', { name: 'Zurück zu demo' }).click();
          await row(r, 'html').waitFor();
          h = wait('root_on');
          await r.locator('.rf-head').getByRole('button', { name: 'Mehr' }).click();
          await r.getByRole('menuitem', { name: 'Als Administrator öffnen' }).click();
          await h.at;
          const made = wait('mkdir');
          await r.getByRole('button', { name: 'Neuer Ordner' }).click();
          await dlg(r).locator('input').fill('inzwischen');
          await r.keyboard.press('Enter');
          await made.at;
          h.go();
          await type(r, PW);
          const no = await dlg(r).getByText('Es läuft noch ein Vorgang').waitFor().then(() => true, () => false);
          await dlg(r).getByRole('button', { name: 'Schließen' }).click();
          made.go();
          await row(r, 'inzwischen').waitFor();
          step('files as administrator: what was begun while the password was typed is waited for', no && !(await strip(r).isVisible()));
          await toDenied(r);

          // the folder: the question comes late, the person is somewhere else by then
          await r.getByRole('button', { name: 'Zurück zu demo' }).click();
          await row(r, 'html').waitFor();
          // the home belongs to the account that really writes here: only then its bin is its own
          fs.chownSync(app.home, process.getuid(), process.getgid());
          app.renew();
          await r.reload();
          await row(r, 'html').waitFor();
          fs.mkdirSync(at('oben'));
          // once with a bin; once without one, where the page asks the other question, for good
          for (const bin of [true, false]) {
            for (const d of ['.', 'oben']) fs.writeFileSync(at(d, 'gleich.txt'), 'x');
            await r.locator('.rf-head').getByRole('button', { name: 'Neu laden' }).click();
            await row(r, 'gleich.txt').waitFor();
            sent.length = 0;
            h = wait('has_bin');
            if (!bin) h.json = { ok: true, bin: false }; // else the server says
            await row(r, 'gleich.txt').getByRole('button', { name: /Mehr/ }).click();
            await r.getByRole('menuitem', { name: 'Löschen' }).click();
            await h.at;
            await row(r, 'oben').locator('.rf-open').click();
            await r.locator('.rf-crumbs b', { hasText: 'oben' }).waitFor();
            h.go();
            // the server's answer says when it is done, not a time
            const deleted = r.waitForResponse((x) => x.url().endsWith('/do') && x.request().postDataJSON().op === 'remove');
            await dlg(r).getByRole('button', { name: bin ? 'Löschen' : 'Endgültig löschen', exact: true }).click();
            const said = await (await deleted).json();
            const now = { sent, forever: (await deleted).request().postDataJSON().forever, done: (said.done || []).length, asked: fs.existsSync(at('gleich.txt')), other: fs.existsSync(at('oben', 'gleich.txt')) };
            step(`files as administrator: a deletion belongs to the folder it was asked in (${bin ? 'bin' : 'for good'})`,
              alike('remove,konto,' + path.basename(app.home)) && now.forever === !bin && now.done === 1 && !now.asked && now.other, JSON.stringify({ expected: path.basename(app.home), ...now }));
            await dlg(r).waitFor({ state: 'detached' });
            await r.locator('.rf-crumbs button', { hasText: path.basename(app.home) }).click();
            await row(r, 'oben').waitFor();
          }
          if (process.getuid() === 0) fs.chownSync(app.home, 33, 33); // somebody who needs sudo again
          await r.context().close();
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
