'use strict';

// Einstellungen › Plugins › <plugin>: the place of an area is changed to a storage target that has files in the area's folder already
// (docs/storage-targets.md "Files that are there already"). No mocks: the fixture plugin with media areas, a folder of this computer as
// storage target. Desktop and 390 px.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

module.exports = (ctx) => {
  const { BASE, step, shot, api } = ctx;
  const HELLO = path.join(__dirname, '..', '..', 'fixtures', 'plugins', 'hello');
  const base = JSON.parse(fs.readFileSync(path.join(HELLO, 'plugin.json'), 'utf8'));
  const ID = 'found-files';
  const until = (page, fn, arg, ms = 10000) => page.waitForFunction(fn, arg, { timeout: ms }).then(() => true).catch(() => false);
  const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

  return {
    async storagefound(page) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-e2e-found-'));
      const disk = path.join(tmp, 'nas');
      const at = (...p) => path.join(disk, ID, ...p);
      const write = (rel, text) => { const f = at(...rel.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); const t = new Date('2026-11-12T10:20:00Z'); fs.utimesSync(f, t, t); };
      fs.mkdirSync(disk);
      await page.goto(BASE + '/dashboard');
      const pol = await api(page, 'PUT', '/api/v1/plugins/policy', { allowUnsigned: true, confirm: 'ALLOW' });
      let target = null;
      const area = async (name) => (await api(page, 'GET', `/api/v1/plugins/${ID}/media/areas`)).body.areas.find((a) => a.area === name);
      const open = async () => { await page.goto(`${BASE}/settings/plugins/manage/${ID}`); return until(page, () => !!document.querySelector('#pg-areas select[data-area]')); };
      const choose = async (name) => { await page.selectOption(`#pg-areas select[data-area="${name}"]`, String(target)); return until(page, () => !!document.querySelector('.pgx-found-opts')); };
      const pics = async (name, sel) => {
        for (const [w, h, size] of [[1280, 900, 'pc'], [390, 844, 'handy']]) {
          await page.setViewportSize({ width: w, height: h });
          if (sel) await page.evaluate((s) => { const y = document.querySelector(s).getBoundingClientRect().top + window.scrollY - 90; window.scrollTo(0, y); }, sel);
          await page.waitForTimeout(400);
          await shot(page, `storagefound-${name}-${size}`, false);
          step(`storagefound: ${name}: nothing is wider than the window (${w})`, (await overflow(page)) <= 1);
        }
        await page.setViewportSize({ width: 1280, height: 900 });
      };
      try {
        const { packDir } = require(path.join(__dirname, '..', '..', '..', 'scripts', 'plugin-pack'));
        const buf = packDir(HELLO, { signingKey: '', overrides: { id: ID, name: { de: 'Drive', en: 'Drive' }, permissions: { ...base.permissions, app: true }, media: { maxBytes: 1e8, types: ['*/*'], quotaDefault: '100GB', areas: true } } }).buffer;
        const csrf = await page.evaluate(() => window.GC && window.GC.csrfToken);
        const ins = await (await page.request.fetch(BASE + '/api/v1/plugins/inspect', { method: 'POST', data: buf, headers: { 'Content-Type': 'application/octet-stream', 'X-CSRF-Token': csrf } })).json();
        const done = await api(page, 'POST', '/api/v1/plugins/install', { token: ins.token, accept: true });
        step('storagefound: the fixture plugin installs', pol.status === 200 && done.status === 200, JSON.stringify(ins.checks || ins).slice(0, 200));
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
        step('storagefound: areas and a storage target', made && !!target, JSON.stringify(t.body).slice(0, 200));

        // asked before anything changes
        for (let i = 0; i < 1248; i++) write(`werkstatt/${i % 12}/Geheimes ${i}.txt`, 'x'.repeat(40));
        write('familie/Foto.txt', 'x'.repeat(5000));
        await open();
        step('storagefound: files there: asked', await choose('werkstatt'));
        const seen = await page.evaluate(() => { const d = document.querySelector('.pgx-found').closest('[role="dialog"]') || document.querySelector('.pgx-found').parentElement; return { text: d.textContent, checked: d.querySelectorAll('input:checked').length, go: d.querySelector('[data-action="found-go"]').disabled }; });
        step('storagefound: how many and how large, no name; nothing chosen, no way on without a choice', /1[.,]248/.test(seen.text) && !/Geheimes/.test(seen.text) && seen.checked === 0 && seen.go === true, JSON.stringify(seen).slice(0, 400));
        await pics('1-frage');
        await page.click('.pgx-found-opts label:nth-child(2)');
        await pics('2-gewaehlt');
        await page.keyboard.press('Escape');
        await page.waitForTimeout(600);
        step('storagefound: cancelled: nothing has changed', (await area('werkstatt')).target.id === null && fs.existsSync(at('werkstatt', '0')) && await page.evaluate(() => document.querySelector('#pg-areas select[data-area="werkstatt"]').value === ''));

        // put aside
        await choose('werkstatt');
        await page.click('.pgx-found-opts input[value="aside"]');
        await page.click('[data-action="found-go"]');
        step('storagefound: put aside: the new name stays on the page', await until(page, () => !!document.querySelector('[data-aside="werkstatt"]')));
        const aside = (await area('werkstatt')).aside[0].name;
        step('storagefound: … and nothing is gone', fs.readdirSync(path.join(disk, aside)).length === 12 && !fs.existsSync(at('werkstatt', '0')), aside);
        await page.waitForTimeout(3500);
        await pics('3-beiseite', '#pg-areas');

        // taken in
        await choose('familie');
        await page.click('.pgx-found-opts input[value="take"]');
        await page.click('[data-action="found-go"]');
        let n = 0;
        for (let i = 0; i < 40 && !n; i++) { await page.waitForTimeout(1000); n = (await area('familie')).count; }
        step('storagefound: taken in: it appears in the area', n === 1, String(n));

        // found only later: the area waits
        fs.renameSync(disk, disk + '.off');
        const put = await api(page, 'PUT', `/api/v1/plugins/${ID}/media/areas/archiv`, { targetId: target });
        fs.rmSync(disk, { recursive: true, force: true });
        fs.mkdirSync(path.join(disk + '.off', ID, 'archiv'), { recursive: true });
        fs.writeFileSync(path.join(disk + '.off', ID, 'archiv', 'Alt.txt'), 'x'.repeat(2500000));
        fs.utimesSync(path.join(disk + '.off', ID, 'archiv', 'Alt.txt'), new Date('2026-11-12T10:20:00Z'), new Date('2026-11-12T10:20:00Z'));
        fs.renameSync(disk + '.off', disk);
        let waits = null;
        for (let i = 0; i < 30 && !waits; i++) { await page.waitForTimeout(2000); waits = (await area('archiv')).found; } // a target that just failed is left alone for a while
        step('storagefound: a disk that was not there: the area waits', put.status === 200 && !!waits && waits.count === 1, JSON.stringify([put.status, waits || await area('archiv')]));
        await open();
        step('storagefound: … and says so', await until(page, () => !!document.querySelector('[data-found="archiv"] [data-action="found-take"]')));
        await pics('4-wartet', '[data-found="archiv"]');
        await page.click('[data-found="archiv"] [data-action="found-take"]');
        await page.waitForSelector('.zn-dialog-msg');
        await page.waitForTimeout(300);
        await shot(page, 'storagefound-5-bestaetigen-pc', false);
        await page.keyboard.press('Escape');
        step('storagefound: decided only with a yes', !!(await area('archiv')).found);
        ctx.allow((p) => p.status === 409 && /media\/areas/.test(p.url), (p) => p.kind === 'console' && /status of 409/.test(p.text)); // the questions
      } finally {
        await page.setViewportSize({ width: 1440, height: 900 });
        await api(page, 'POST', `/api/v1/plugins/${ID}/uninstall`, { mode: 'wipe', confirm: 'Drive' });
        if (target) await api(page, 'DELETE', `/api/v1/storage-targets/${target}`);
        const off = await api(page, 'PUT', '/api/v1/plugins/policy', { allowUnsigned: false });
        step('storagefound: plugin removed, unsigned off again', off.status === 200, String(off.status));
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  };
};
