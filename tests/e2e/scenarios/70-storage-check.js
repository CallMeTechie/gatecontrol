'use strict';

// Einstellungen › Plugins › <plugin>: is every file of an area at its storage target (docs/storage-targets.md "Is everything there?")?
// No mocks: the fixture plugin with media areas and a folder of this computer as storage target. Desktop and 390 px.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

module.exports = (ctx) => {
  const { BASE, step, shot, api } = ctx;
  const HELLO = path.join(__dirname, '..', '..', 'fixtures', 'plugins', 'hello');
  const base = JSON.parse(fs.readFileSync(path.join(HELLO, 'plugin.json'), 'utf8'));
  const ID = 'check-files';
  const until = (page, fn, arg, ms = 10000) => page.waitForFunction(fn, arg, { timeout: ms }).then(() => true).catch(() => false);
  const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

  return {
    async storagecheck(page) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-e2e-check-'));
      const disk = path.join(tmp, 'nas');
      const at = (...p) => path.join(disk, ID, ...p);
      const write = (rel, text) => { const f = at(...rel.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); const t = new Date('2026-11-12T10:20:00Z'); fs.utimesSync(f, t, t); };
      fs.mkdirSync(disk);
      await page.goto(BASE + '/dashboard');
      const pol = await api(page, 'PUT', '/api/v1/plugins/policy', { allowUnsigned: true, confirm: 'ALLOW' });
      let target = null;
      const area = async (name) => (await api(page, 'GET', `/api/v1/plugins/${ID}/media/areas`)).body.areas.find((a) => a.area === name);
      const open = async () => { await page.goto(`${BASE}/settings/plugins/manage/${ID}`); return until(page, () => !!document.querySelector('#pg-areas select[data-area]')); };
      const pics = async (name, sel) => {
        for (const [w, h, size] of [[1280, 900, 'pc'], [390, 844, 'handy']]) {
          await page.setViewportSize({ width: w, height: h });
          if (sel) await page.evaluate((s) => { const y = document.querySelector(s).getBoundingClientRect().top + window.scrollY - 90; window.scrollTo(0, y); }, sel);
          await page.waitForTimeout(400);
          await shot(page, `storagecheck-${name}-${size}`, false);
          step(`storagecheck: ${name}: nothing is wider than the window (${w})`, (await overflow(page)) <= 1);
        }
        await page.setViewportSize({ width: 1280, height: 900 });
      };
      try {
        const { packDir } = require(path.join(__dirname, '..', '..', '..', 'scripts', 'plugin-pack'));
        const buf = packDir(HELLO, { signingKey: '', overrides: { id: ID, name: { de: 'Drive', en: 'Drive' }, permissions: { ...base.permissions, app: true }, media: { maxBytes: 1e8, types: ['*/*'], quotaDefault: '100GB', areas: true } } }).buffer;
        const csrf = await page.evaluate(() => window.GC && window.GC.csrfToken);
        const ins = await (await page.request.fetch(BASE + '/api/v1/plugins/inspect', { method: 'POST', data: buf, headers: { 'Content-Type': 'application/octet-stream', 'X-CSRF-Token': csrf } })).json();
        const done = await api(page, 'POST', '/api/v1/plugins/install', { token: ins.token, accept: true });
        step('storagecheck: the fixture plugin installs', pol.status === 200 && done.status === 200, JSON.stringify(ins.checks || ins).slice(0, 200));
        let made = false;
        for (let i = 0; i < 30 && !made; i++) {
          made = true;
          for (const [a, label] of [['werkstatt', 'Werkstatt'], ['familie', 'Familie'], ['archiv', 'Archiv']]) {
            const r = await api(page, 'POST', `/api/v1/plugins/${ID}/api/gc`, { fn: 'media.areas.ensure', args: [a, { label }] });
            made = made && r.status === 200 && r.body.ok === true;
          }
          if (!made) await page.waitForTimeout(500);
        }
        const t = await api(page, 'POST', '/api/v1/storage-targets', { kind: 'local', label: 'NAS im Keller', path: disk });
        target = t.body && t.body.target && t.body.target.id;
        step('storagecheck: areas and a storage target', made && !!target, JSON.stringify(t.body).slice(0, 200));

        // files of both areas go to the target readable first, then sealed: the blocks there are the area's
        for (let i = 1; i <= 6; i++) write(`werkstatt/Bauplan ${i}.pdf`, `plan ${i} `.repeat(900));
        for (let i = 1; i <= 4; i++) write(`archiv/Rechnung ${i}.pdf`, `rechnung ${i} `.repeat(700));
        const put = (name, b) => api(page, 'PUT', `/api/v1/plugins/${ID}/media/areas/${name}`, b);
        for (const [name, n] of [['werkstatt', 6], ['archiv', 4]]) {
          // asks about the files that are there already (69-storage-found.js): they are taken over
          const asked = await put(name, { targetId: target });
          await put(name, { targetId: target, found: { what: 'take', token: asked.body.found.token } });
          let x = null;
          for (let i = 0; i < 40 && !(x && x.count === n); i++) { await page.waitForTimeout(1000); x = await area(name); }
          await put(name, { form: 'blocks' });
          for (let i = 0; i < 60 && !(x.form === 'blocks' && !x.moving); i++) { await page.waitForTimeout(1000); x = await area(name); }
          step(`storagecheck: ${name} is sealed at the target`, x.count === n && x.form === 'blocks' && !x.moving, JSON.stringify(x).slice(0, 300));
        }
        await open();
        const row = (name) => `#pg-areas .pgx-area[data-area="${name}"]`;
        await page.click(`${row('werkstatt')} [data-action="check"]`);
        step('storagecheck: everything is there', await until(page, () => /Zuletzt geprüft|Last checked/.test(document.querySelector('.pgx-area[data-area="werkstatt"]').textContent)) && !(await page.$(`${row('werkstatt')} .pgx-area-warn`)));

        // three are missing there, two of them here as well
        const blocks = (name) => fs.readdirSync(at(name), { recursive: true }).map(String).filter((f) => /[0-9a-f]{32}$/.test(f) && !f.startsWith('.')).map((f) => at(name, f));
        const local = (f) => path.join(process.env.GC_DATA_DIR || '/data', 'plugin-media', ID, path.basename(f).slice(0, 2), path.basename(f));
        const lost = blocks('werkstatt').slice(0, 3);
        for (const [i, f] of lost.entries()) { fs.rmSync(f); if (i) fs.rmSync(local(f), { force: true }); }
        await open();
        await page.click(`${row('werkstatt')} [data-action="check"]`);
        step('storagecheck: what is nowhere: said, the entries stay', await until(page, () => !!document.querySelector('.pgx-area[data-area="werkstatt"] [data-action="check-names"]')) && (await area('werkstatt')).count === 6, JSON.stringify((await area('werkstatt')).check));
        let back = false;
        for (let i = 0; i < 20 && !back; i++) { await page.waitForTimeout(500); back = fs.existsSync(lost[0]); }
        step('storagecheck: what was still here is there again', back);
        await page.waitForTimeout(3500);
        await pics('1-fehlen', row('werkstatt'));
        await page.click(`${row('werkstatt')} [data-action="check-names"]`);
        step('storagecheck: they belong to no account: how many, no name', await until(page, () => /2 Dateien gehören zu keinem|2 files belong to no/.test(document.querySelector('.pgx-area[data-area="werkstatt"]').textContent)) && !/Bauplan/.test(await page.textContent(row('werkstatt'))));
        await pics('2-namen', row('werkstatt'));

        await page.click(`${row('werkstatt')} [data-action="check-known"]`);
        step('storagecheck: known: the button goes, the area still says what is missing', await until(page, () => { const r = document.querySelector('.pgx-area[data-area="werkstatt"]'); return r && !r.querySelector('[data-action="check-known"]') && !!r.querySelector('[data-action="check-names"]'); }));

        // whose they are sees them in the portal
        const { chromium } = require('playwright');
        const host = `home.${process.env.GC_DNS_DOMAIN || 'gc.internal'}`;
        const portal = `http://${host}:${new URL(BASE).port || '80'}`;
        const browser = await chromium.launch({ args: [`--host-resolver-rules=MAP ${host} 127.0.0.1`] });
        try {
          const context = await browser.newContext({ viewport: { width: 390, height: 844 }, bypassCSP: true, locale: 'de-DE' });
          await context.route((u) => u.hostname === host, (route) => route.continue({ headers: { ...route.request().headers(), 'x-gc-portal-peer-ip': ctx.FIXTURES.portal.ip } }));
          await context.route((u) => u.pathname === '/api/v1/portal/me/profile/missing-files', (route) => route.fulfill({ json: route.request().method() === 'DELETE' ? { ok: true, cleared: 1 } : { ok: true, count: 2, gone: 1, files: [{ plugin: 'Drive', path: 'Urlaub/Strand.jpg', bytes: 2400000 }, { plugin: 'Drive', path: 'Verträge/Mietvertrag.pdf', bytes: 180000, goneAt: '2026-12-30T10:00:00.000Z' }] } }));
          const p = await context.newPage();
          const link = await (await fetch(BASE + '/api/v1/client/portal-link', { method: 'POST', headers: { Authorization: `Bearer ${ctx.FIXTURES.portal.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ next: '/portal#profil' }) })).json();
          const u = new URL(link.url);
          await p.goto(portal + u.pathname + u.search);
          step('storagecheck: the portal names them under the profile', await until(p, () => document.querySelectorAll('#pt-pf-missing .pt-missing li').length === 2));
          await p.evaluate(() => window.scrollTo(0, document.getElementById('pt-pf-missing').getBoundingClientRect().top + window.scrollY - 90));
          await p.waitForTimeout(600);
          await shot(p, 'storagecheck-4-person-handy', false);
          const sent = p.waitForRequest((r) => r.method() === 'DELETE' && r.url().endsWith('/missing-files'), { timeout: 8000 }).catch(() => null);
          step('storagecheck: the one that went with its storage target says so', await p.evaluate(() => [...document.querySelectorAll('#pt-pf-missing li')].map((x) => x.querySelectorAll('.pt-gone').length).join() === '0,1'));
          await p.click('#pt-pf-missing-clear');
          await p.waitForSelector('.pt-dialog', { timeout: 4000 });
          await p.waitForTimeout(400);
          await shot(p, 'storagecheck-5-leeren-handy', false);
          await p.click('.pt-dialog .pt-btn-danger-solid');
          step('storagecheck: „Liste leeren“ asks the server to forget the names', !!(await sent));
        } finally { await browser.close(); }

        // not one of an area, and nothing else there: the wrong disk?
        fs.renameSync(disk, disk + '.off');
        fs.mkdirSync(disk);
        await open();
        await page.click(`${row('archiv')} [data-action="check"]`);
        step('storagecheck: nothing at all: asked first', await until(page, () => !!document.querySelector('.pgx-area[data-area="archiv"] [data-action="check-send"]')) && fs.readdirSync(disk).length === 0);
        await page.waitForTimeout(3500);
        await pics('3-falsches-laufwerk', row('archiv'));
        await page.click(`${row('archiv')} [data-action="check-send"]`);
        for (let i = 0; i < 20 && !fs.existsSync(at('archiv')); i++) await page.waitForTimeout(500);
        step('storagecheck: … then they go there again', fs.existsSync(at('archiv')));
      } finally {
        await page.setViewportSize({ width: 1440, height: 900 });
        await api(page, 'POST', `/api/v1/plugins/${ID}/uninstall`, { mode: 'wipe', confirm: 'Drive' });
        if (target) await api(page, 'DELETE', `/api/v1/storage-targets/${target}`);
        const off = await api(page, 'PUT', '/api/v1/plugins/policy', { allowUnsigned: false });
        step('storagecheck: plugin removed, unsigned off again', off.status === 200, String(off.status));
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  };
};
