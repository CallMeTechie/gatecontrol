'use strict';

// KI-Assistent, out to the internet with a login in front (contract
// docs/feature-ki-assistent-einrichten.md „Paket 4“): the switch, the second
// choice of the card and why it is missing, the address for the code, „Bist du
// es?“ with the name, the plan, taking back, a web address that is there, and a
// web server that lets somebody through. The server side is the real one.

const { startApp } = require('../assistant-app');

const ASK = 'Mein neuer Server steht im Heimnetz unter 192.0.2.40. Er soll unter app.example.com aus dem Internet erreichbar sein.';
const CARD = { name: 'ask_setup', args: { template: 'server_web', domain: '[Domain-1]', address: '[Adresse-intern-1]' } };
const OPEN = 'Mach haus.example.com aus dem Internet erreichbar.';
const OPEN_CARD = { name: 'ask_setup', args: { template: 'web_publish', domain: '[Domain-1]' } };
const PASSWORD = () => process.env.GC_ADMIN_PASSWORD || 'E2eTest!Pass123';

module.exports = (ctx) => {
  const { step, shot, visible } = ctx;

  return {
    async assistantpublish(first) {
      const app = await startApp('localhost', 'app-setup.js');
      step('publish: the app is up', app.up, app.up ? '' : app.log());
      if (!app.up) { await app.stop(); return; }
      const B = app.base;
      const context = await first.context().browser().newContext({ viewport: { width: 1280, height: 900 }, colorScheme: 'light' });
      const errors = [];
      const watch = (p) => {
        p.on('pageerror', (e) => errors.push('pageerror ' + String(e).slice(0, 200)));
        p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|ERR_/.test(m.text())) errors.push('console ' + m.text().slice(0, 200)); });
        return p;
      };
      const page = watch(await context.newPage());
      const world = async (b) => { const r = await (await fetch(B + '/__setup', { method: 'POST', body: JSON.stringify(b || {}) })).json(); if (r.error) throw new Error(r.error); return r; };
      const until = (p, fn, arg, ms = 9000) => p.waitForFunction(fn, arg, { timeout: ms }).then(() => true).catch(() => false);
      const theme = (p, m) => p.evaluate((x) => { localStorage.setItem('gc-theme-mode', x); document.documentElement.setAttribute('data-theme', x); }, m).then(() => p.waitForTimeout(400));
      const both = async (p, name) => { await shot(p, name + '-light', false); await theme(p, 'dark'); await shot(p, name + '-dark', false); await theme(p, 'light'); };
      const api = (p, method, url, data) => p.evaluate(async ([m, u, d]) => { const r = await fetch(u, { method: m, headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': window.GC.csrfToken }, body: d ? JSON.stringify(d) : undefined }); return { status: r.status, body: await r.json().catch(() => null) }; }, [method, url, data]);
      const F = '#as-log .asu[data-setup] ';
      const PLAN = '#as-log .as-run:last-of-type .apl[data-plan]:last-of-type ';
      const text = (p, sel) => p.evaluate((s) => { const l = [...document.querySelectorAll(s)]; return l.length ? l[l.length - 1].textContent : ''; }, sel);
      const planState = (p, state) => until(p, ([s, q]) => { const c = [...document.querySelectorAll(q)].pop(); return !!c && c.dataset.state === s; }, [state, PLAN.trim()]);
      const press = async (p, sel) => { await until(p, (s) => { const b = [...document.querySelectorAll(s)].pop(); return !!b && !b.disabled; }, sel); await p.locator(sel).last().click(); };
      const ask = async (p, question, call) => { await world({ minute: true, turns: [{ calls: [call] }, { text: 'Ich habe eine Karte dafür geöffnet.' }] }); await p.fill('#as-q', question); await p.press('#as-q', 'Enter'); return visible(p, F + '[data-k="submit"]'); };
      const route = async (d) => (await world()).routes.find((r) => r.domain === d);
      try {
        await page.goto(B + '/login');
        await page.fill('input[name="username"]', process.env.GC_ADMIN_USER || 'e2e_admin');
        await page.fill('input[name="password"]', PASSWORD());
        await Promise.all([page.waitForNavigation(), page.click('button[type="submit"]')]);
        await world({ init: true, ports: [8080], mail: false, issued: 'app.example.com' });
        await page.evaluate(() => window.api.post('/api/settings/language', { language: 'de' }));
        await api(page, 'PUT', '/api/v1/ai/providers/anthropic', { key: 'sk-ant-test-1111-SECRET' });
        await api(page, 'PUT', '/api/v1/assistant/settings', { enabled: true, provider: 'anthropic', model: 'model-b' });
        await api(page, 'PUT', '/api/v1/assistant/plans/settings', { areas: { hosts: 'ask' }, perDay: 50 });

        // ── The switch ──
        await page.goto(B + '/settings/ki-assistent');
        const off = await visible(page, '#as-plan-publish-off') && (await page.getAttribute('#as-plan-publish-off', 'aria-pressed')) === 'true';
        await page.click('#as-plan-publish-ask');
        await page.waitForTimeout(400);
        step('publish: an area of its own, off after the update', off && (await api(page, 'GET', '/api/v1/assistant/plans/settings')).body.settings.areas.publish === 'ask');
        await shot(page, 'publish-1280-settings', true);

        // ── The card ──
        await page.goto(B + '/routes');
        await page.click('#as-open');
        await visible(page, '#as-q');
        await ask(page, ASK, CARD);
        step('publish: without a way to send e-mails there is no second choice, and it says why', await visible(page, F + '[data-login-off="mail"]') && (await page.locator(F + '[data-k="access-login"]').count()) === 0);
        await world({ mail: true });
        await page.click('#as-new');
        await ask(page, ASK, CARD);
        const first1 = await page.evaluate((f) => ({ on: document.querySelector(f + 'input[type=radio]:checked').value, mail: !!document.querySelector(f + '[data-k="email"]') }), F);
        await page.fill(F + '[data-k="port"]', '8080');
        await page.check(F + '[data-k="access-login"]');
        const asks = await visible(page, F + '[data-k="email"]') && await until(page, () => document.activeElement.dataset.k === 'email');
        step('publish: „nur im VPN“ is the default; the other choice asks for the address of the code', first1.on === 'vpn' && !first1.mail && asks, JSON.stringify(first1));
        await page.fill(F + '[data-k="email"]', 'kim');
        await press(page, F + '[data-k="submit"]');
        step('publish: a wrong address is said at its field', await until(page, () => /gültige E-Mail-Adresse/.test((document.querySelector('.asu .zn-field-error') || {}).textContent || '')));
        await page.fill(F + '[data-k="email"]', 'kim@example.com');
        await both(page, 'publish-1280-card');
        await press(page, F + '[data-k="submit"]');
        await planState(page, 'open');
        const plan = await text(page, PLAN);
        step('publish: the plan says so plainly', /Risiko mittel/.test(plan) && /Anmeldung mit Code an kim@example\.com/.test(plan) && /ist danach aus dem Internet erreichbar\. GateControl schaltet zuerst die Anmeldung ein/.test(plan), plan);
        await page.waitForTimeout(700);
        await both(page, 'publish-1280-plan');
        await press(page, PLAN + '[data-k="go"]');
        await visible(page, '#apl-ci');
        const says = await text(page, '.apl-confirm');
        step('publish: „Bist du es?“ names the address', /app\.example\.com ist danach aus dem Internet erreichbar, mit Anmeldung davor/.test(says), says);
        await page.waitForTimeout(400);
        await both(page, 'publish-1280-confirm');
        await page.fill('#apl-ci', PASSWORD());
        await page.click('.apl-confirm .gcd-ok');
        const done = await planState(page, 'done');
        step('publish: open, and checked', done && (await route('app.example.com')).external_enabled === 1 && /ohne Anmeldung kommt niemand hinein/.test(await text(page, PLAN)), await text(page, PLAN));
        await page.waitForTimeout(700);
        await both(page, 'publish-1280-done');
        step('publish: neither the address of the code nor the name went to the model', !/kim@|app\.example/.test((await world()).wire));
        await press(page, PLAN + '[data-k="undo"]');
        step('publish: taken back: gone', await until(page, () => /Rückgängig gemacht/.test([...document.querySelectorAll('#as-log .apl[data-plan]')].pop().textContent)) && !(await route('app.example.com')));

        // ── The web server lets somebody through ──
        await world({ bent: true });
        await page.click('#as-new');
        await ask(page, ASK, CARD);
        await page.fill(F + '[data-k="port"]', '8080');
        await page.check(F + '[data-k="access-login"]');
        await page.fill(F + '[data-k="email"]', 'kim@example.com');
        await press(page, F + '[data-k="submit"]');
        await planState(page, 'open');
        await press(page, PLAN + '[data-k="go"]');
        await visible(page, '#apl-ci');
        await page.fill('#apl-ci', PASSWORD());
        await page.click('.apl-confirm .gcd-ok');
        step('publish: the login does not hold: not opened, nothing left', await planState(page, 'failed') && /Darum wurde nicht geöffnet/.test(await text(page, PLAN)) && !(await route('app.example.com')), await text(page, PLAN));
        await page.waitForTimeout(700);
        await both(page, 'publish-1280-refused');
        await world({ bent: false });

        // ── One that is there, on the phone ──
        await page.click('#as-new');
        await ask(page, ASK.replace('app.', 'haus.'), CARD);
        await page.fill(F + '[data-k="port"]', '8080');
        await press(page, F + '[data-k="submit"]');
        await planState(page, 'open');
        await press(page, PLAN + '[data-k="go"]');
        await visible(page, '#apl-ci');
        await page.fill('#apl-ci', PASSWORD());
        await page.click('.apl-confirm .gcd-ok');
        await planState(page, 'done');
        await world({ issued: 'haus.example.com' });
        const small = watch(await (await first.context().browser().newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, colorScheme: 'light', storageState: await context.storageState() })).newPage());
        await small.goto(B + '/dashboard');
        await small.click('#as-open');
        await visible(small, '#as-q');
        await small.click('#as-new');
        await ask(small, OPEN, OPEN_CARD);
        const keys = await small.evaluate((f) => [...document.querySelectorAll(f + '[data-k]')].map((b) => b.dataset.k).join(), F);
        step('publish: one that is there: two fields', keys === 'place,email,submit,cancel' && /Webadresse öffnen/.test(await text(small, F.trim())), keys);
        await small.fill(F + '[data-k="email"]', 'kim@example.com');
        await both(small, 'publish-390-card');
        await press(small, F + '[data-k="submit"]');
        await planState(small, 'open');
        const m = await small.evaluate((f) => ({ over: document.documentElement.scrollWidth - window.innerWidth, log: (() => { const l = document.getElementById('as-log'); return l.scrollWidth - l.clientWidth; })(), low: [...document.querySelectorAll(f + 'button')].filter((b) => b.getBoundingClientRect().height < 43.5).map((b) => b.dataset.k).join() }), PLAN);
        step('publish: the phone: nothing sticks out, everything is big enough to touch', m.over <= 0 && m.log <= 0 && m.low === '', JSON.stringify(m));
        await small.waitForTimeout(700);
        await both(small, 'publish-390-plan');
        await press(small, PLAN + '[data-k="go"]');
        await visible(small, '#apl-ci');
        await small.fill('#apl-ci', PASSWORD());
        await small.click('.apl-confirm .gcd-ok');
        const open2 = await planState(small, 'done') && (await route('haus.example.com')).external_enabled === 1;
        await press(small, PLAN + '[data-k="undo"]');
        const back = await until(small, () => /Rückgängig gemacht/.test([...document.querySelectorAll('#as-log .apl[data-plan]')].pop().textContent));
        step('publish: opened, and back to „nur im VPN“, still there', open2 && back && (await route('haus.example.com')).external_enabled === 0);

        // ── Taken back while the web server is silent ──
        const NOTE = '.rt-note-amber';
        const noted = (p) => until(p, (s) => [...document.querySelectorAll(s)].some((n) => n.textContent === 'Noch nicht sicher geschlossen'), NOTE);
        const fits = (p) => p.evaluate((s) => { const n = [...document.querySelectorAll(s)].find((x) => /Noch nicht/.test(x.textContent)); const r = n.getBoundingClientRect(); return r.left >= 0 && r.right <= window.innerWidth && document.documentElement.scrollWidth <= window.innerWidth && !!n.title; }, NOTE);
        await small.click('#as-new');
        await ask(small, OPEN, OPEN_CARD);
        await small.fill(F + '[data-k="email"]', 'kim@example.com');
        await press(small, F + '[data-k="submit"]');
        await planState(small, 'open');
        await press(small, PLAN + '[data-k="go"]');
        await visible(small, '#apl-ci');
        await small.fill('#apl-ci', PASSWORD());
        await small.click('.apl-confirm .gcd-ok');
        await planState(small, 'done');
        await world({ silent: true });
        await press(small, PLAN + '[data-k="undo"]');
        const unsure = await planState(small, 'needs_attention') && /Noch nicht sicher geschlossen/.test(await text(small, PLAN));
        await small.waitForTimeout(700);
        await both(small, 'publish-390-closing-plan');
        await page.goto(B + '/routes');
        const onList = await noted(page) && await fits(page);
        await page.locator(NOTE).first().scrollIntoViewIfNeeded();
        await both(page, 'publish-1280-closing');
        await small.goto(B + '/routes');
        await small.click('#as-close');
        await until(small, () => !document.querySelector('#as-close') || document.querySelector('#as-close').getClientRects().length === 0);
        const onPhone = await noted(small) && await fits(small);
        await small.locator(NOTE).first().scrollIntoViewIfNeeded();
        await both(small, 'publish-390-closing');
        step('publish: the web server is silent: the plan and the list say „noch nicht sicher geschlossen“', unsure && onList && onPhone, JSON.stringify([unsure, onList, onPhone]));
        await world({ silent: false });
        const later = async () => { for (let i = 0; i < 80; i++) { if ((await world()).plans.pop().state === 'done') return true; await page.waitForTimeout(500); } return false; };
        const closed = await later();
        await page.reload();
        await visible(page, '.rt-host');
        step('publish: it answers again: closed by itself, and the note is gone', closed && !(await page.locator(NOTE, { hasText: 'Noch nicht' }).count()) && (await route('haus.example.com')).external_enabled === 0);
        await small.context().close();
        step('publish: no errors in the pages', errors.length === 0, errors.join(' | '));
      } catch (e) {
        step('publish: the scenario ran through', false, String(e && e.stack).slice(0, 600));
        await shot(page, 'publish-broken', false).catch(() => {});
      } finally {
        await context.close();
        await app.stop();
      }
    },
  };
};
