'use strict';

// KI-Assistent, the phone of a person (contract docs/feature-ki-assistent-einrichten.md „Paket 6a“): the switch, the card with
// the people who are there, a child, the plan, the code to scan and the way without scanning on the very phone, the phone that
// comes in, taking back, and an iPhone. The server side is the real one.

const { startApp } = require('../assistant-app');

const ASK = 'Richte bitte das Handy von Mia Muster ein.';
const CARD = { name: 'ask_setup', args: { template: 'phone', person: '[Person-1]' } };
const PASSWORD = () => process.env.GC_ADMIN_PASSWORD || 'E2eTest!Pass123';

module.exports = (ctx) => {
  const { step, shot, visible } = ctx;

  return {
    async assistantphone(first) {
      const app = await startApp('localhost', 'app-setup.js');
      step('phone: the app is up', app.up, app.up ? '' : app.log());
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
      let streams = [];
      page.on('request', (r) => { if (/\/plans\/[^/]+\/events/.test(r.url())) streams.push(r.url()); });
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
      const ask = async (p) => { await world({ minute: true, turns: [{ calls: [CARD] }, { text: 'Ich habe eine Karte dafür geöffnet.' }] }); await p.fill('#as-q', ASK); await p.press('#as-q', 'Enter'); return visible(p, F + '[data-k="submit"]'); };
      const approve = async (p) => { await press(p, PLAN + '[data-k="go"]'); await visible(p, '#apl-ci'); const says = await text(p, '.apl-confirm'); await p.fill('#apl-ci', PASSWORD()); await p.click('.apl-confirm .gcd-ok'); await planState(p, 'waiting_human'); return says; };
      /** One below the other, in this order. */
      const inOrder = (p, list) => p.evaluate(([s, l]) => { const n = [...document.querySelectorAll(s + '.apl-cmd')].pop(); const y = l.map((x) => { const e = n.querySelector(x); return e ? e.getBoundingClientRect().top : NaN; }); return y.every((v, i) => !Number.isNaN(v) && (i === 0 || v > y[i - 1])); }, [PLAN, list]);
      /** Where the page wanted to go: the app itself is not there. */
      const opened = (p) => p.evaluate(() => window.__opened || []);
      const catchLinks = (p) => p.evaluate(() => { const known = !!window.__opened; window.__opened = []; if (known) return; document.addEventListener('click', (e) => { const a = e.target.closest && e.target.closest('a[href^="gatecontrol:"]'); if (a) { e.preventDefault(); window.__opened.push(a.getAttribute('href')); } }, true); });
      /** Right after „Code anzeigen“, nobody has scrolled: is all of it to be seen, down to the last pixel? */
      const seen = (p, list) => p.evaluate(([s, l]) => { const box = document.getElementById('as-log').getBoundingClientRect(); const n = [...document.querySelectorAll(s + '.apl-cmd')].pop(); return l.filter((x) => { const r = n.querySelector(x).getBoundingClientRect(); return r.top < box.top - 1 || r.bottom > box.bottom + 1; }); }, [PLAN, list]);
      const fits = (p) => p.evaluate((f) => { const l = document.getElementById('as-log'); return document.documentElement.scrollWidth <= window.innerWidth && l.scrollWidth <= l.clientWidth && [...document.querySelectorAll(f + 'button,' + f + 'a.as-btn')].every((b) => b.getBoundingClientRect().height >= 43.5); }, PLAN);
      try {
        await page.goto(B + '/login');
        await page.fill('input[name="username"]', process.env.GC_ADMIN_USER || 'e2e_admin');
        await page.fill('input[name="password"]', PASSWORD());
        await Promise.all([page.waitForNavigation(), page.click('button[type="submit"]')]);
        await world({ init: true, people: true });
        await page.evaluate(() => window.api.post('/api/settings/language', { language: 'de' }));
        await api(page, 'PUT', '/api/v1/ai/providers/anthropic', { key: 'sk-ant-test-1111-SECRET' });
        await api(page, 'PUT', '/api/v1/assistant/settings', { enabled: true, provider: 'anthropic', model: 'model-b' });

        // ── The switch ──
        await page.goto(B + '/settings/ki-assistent');
        const off = await visible(page, '#as-plan-phones-off') && (await page.getAttribute('#as-plan-phones-off', 'aria-pressed')) === 'true';
        await page.click('#as-plan-phones-ask');
        await page.waitForTimeout(400);
        await api(page, 'PUT', '/api/v1/assistant/plans/settings', { perDay: 50 });
        step('phone: an area of its own, off after the update', off && (await api(page, 'GET', '/api/v1/assistant/plans/settings')).body.settings.areas.phones === 'ask');
        await page.locator('#as-plan-phones-ask').scrollIntoViewIfNeeded();
        await shot(page, 'phone-1280-settings', false);

        // ── The card ──
        await page.goto(B + '/users');
        await page.click('#as-open');
        await visible(page, '#as-q');
        await ask(page);
        const c = await page.evaluate((f) => { const s = document.querySelector(f + '[data-k="person"]'); return { who: s.selectedOptions[0].textContent, all: [...s.options].map((o) => o.textContent), rights: document.querySelector(f + '[name^="asu-rights"]:checked').value, keys: [...document.querySelectorAll(f + '[data-k]')].map((b) => b.dataset.k).join() }; }, F);
        step('phone: the card knows the person from the question and offers only people who are there', c.who === 'Mia Muster' && c.all.includes('Ben Beispiel (Kind)') && c.rights === 'app' && !/port|place/.test(c.keys), JSON.stringify(c));
        await page.selectOption(F + '[data-k="person"]', { label: 'Ben Beispiel (Kind)' });
        // times at home that the VPN does not hold
        await world({ rules: true });
        await press(page, F + '[data-k="submit"]');
        const why = await until(page, () => /käme an ihnen vorbei/.test((document.querySelector('[data-wrong="phone_child_off"]') || {}).textContent || ''));
        step('phone: a child with times at home that do not hold in the VPN: no plan, and what helps', why && /Schalte den DNS-Schutz/.test(await text(page, '[data-wrong]')));
        await page.locator('[data-wrong]').scrollIntoViewIfNeeded();
        await both(page, 'phone-1280-child-refused');
        await world({ rules: false, minute: true });
        const kid = await page.locator(F + '[data-k="rights-vpn"]').isChecked();
        await both(page, 'phone-1280-card-child');
        await press(page, F + '[data-k="submit"]');
        await planState(page, 'open');
        const kidPlan = await text(page, PLAN);
        step('phone: a child: „Nur VPN“ is the choice before, and the plan says what holds', kid && /Ben Beispiel ist als Kind eingetragen/.test(kidPlan) && /keine eigenen Zeiten oder Sperren/.test(kidPlan), kidPlan);
        await page.waitForTimeout(700);
        await both(page, 'phone-1280-plan-child');

        await page.click('#as-new');
        await ask(page);
        await page.fill(F + '[data-k="name"]', 'Mias Handy');
        await both(page, 'phone-1280-card');
        await press(page, F + '[data-k="submit"]');
        await planState(page, 'open');
        const plan = await text(page, PLAN);
        step('phone: the plan says for whom, what it may, and that nothing else changes', /Mias Handy für Mia Muster einrichten/.test(plan) && /Es darf: VPN, freigegebene Dienste/.test(plan) && /ändert sich nichts/.test(plan) && /Wer ihn zuerst benutzt/.test(plan), plan);
        await page.waitForTimeout(700);
        await both(page, 'phone-1280-plan');

        // ── The code ──
        const says = await approve(page);
        step('phone: „Bist du es?“, then the plan waits, without a code yet', /Bist du es/.test(says) && /App GateControl muss darauf installiert sein/.test(await text(page, PLAN)) && !(await page.locator(PLAN + '.apl-cmd').count()));
        await page.waitForTimeout(700);
        await both(page, 'phone-1280-waits');
        await press(page, PLAN + '[data-k="human"]');
        await visible(page, PLAN + '.apl-qr');
        const goneWide = await seen(page, ['b', '.apl-qr', '[data-k="copylink"]']);
        step('phone: the code is in view at once, nobody has to look for it', goneWide.length === 0, goneWide.join(' | '));
        const code = (await text(page, PLAN + '[data-k="command"]')).trim();
        const order = await inOrder(page, ['.apl-qr', '[data-k="copylink"]', '[data-k="command"]', '[data-k="open"]']);
        step('phone: the phone of somebody else: the code to scan first, then the link to send, the code to type', /^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/.test(code) && order);
        await page.locator(PLAN + '.apl-cmd').scrollIntoViewIfNeeded();
        await both(page, 'phone-1280-code');
        streams = [];
        await page.reload();
        await planState(page, 'waiting_human');
        step('phone: after loading the page again the code is gone', !(await page.locator('.apl-qr').count()) && !(await page.content()).includes(code) && /schon angezeigt worden/.test(await text(page, PLAN)));
        // live: without it the page would only see the next state at its next question
        const live = streams.length > 0;
        step('phone: the page follows the plan live', live);
        await world({ phone: code });
        const used = await until(page, (q) => /Handy hat den Code benutzt/.test([...document.querySelectorAll(q)].pop().textContent), PLAN.trim());
        await both(page, 'phone-1280-redeemed');
        await world({ connected: true });
        const done = await planState(page, 'done');
        step('phone: the phone comes in: checked', used && done && /gehört Mia Muster und ist mit dem VPN verbunden/.test(await text(page, PLAN)), await text(page, PLAN));
        await page.waitForTimeout(700);
        await both(page, 'phone-1280-done');
        const wire = (await world()).wire;
        step('phone: neither a name nor the code went to the model', !/Mia|Muster|Ben Beispiel/.test(wire) && !wire.includes(code));
        await press(page, PLAN + '[data-k="undo"]');
        step('phone: taken back: this phone is locked', await until(page, (q) => /Dieses Handy ist gesperrt/.test([...document.querySelectorAll(q)].pop().textContent), PLAN.trim()));

        // ── On the very phone ──
        const small = watch(await (await first.context().browser().newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: 'light', acceptDownloads: true, storageState: await context.storageState() })).newPage());
        await small.goto(B + '/dashboard');
        await small.click('#as-open');
        await visible(small, '#as-q');
        await small.click('#as-new');
        await ask(small);
        await both(small, 'phone-390-card');
        await press(small, F + '[data-k="submit"]');
        await planState(small, 'open');
        await small.waitForTimeout(700);
        await both(small, 'phone-390-plan');
        await approve(small);
        await small.waitForTimeout(5100); // one code every five seconds
        await press(small, PLAN + '[data-k="human"]');
        await visible(small, PLAN + '.apl-qr');
        const goneother = await seen(small, ['b', '.apl-qr', '[data-k="copylink"]']);
        step('phone: somebody else’s: what is needed first is in view at once', goneother.length === 0, goneother.join(' | '));
        const other = await inOrder(small, ['.apl-qr', '[data-k="copylink"]', '[data-k="open"]']) && !(await small.locator(PLAN + '.apl-cmd a[href^="gatecontrol:"]').count()) && !/as-pri/.test(await small.getAttribute(PLAN + '[data-k="open"]', 'class'));
        step('phone: the phone of somebody else, read on the own one: nothing opens here by a mere tap', other && await fits(small));
        await small.locator(PLAN + '.apl-cmd').evaluate((n) => n.scrollIntoView({ block: 'start' }));
        await both(small, 'phone-390-other');
        await catchLinks(small);
        await small.locator(PLAN + '[data-k="open"]').scrollIntoViewIfNeeded();
        await press(small, PLAN + '[data-k="open"]');
        await visible(small, '.gcd-ok');
        const warned = await small.evaluate(() => document.querySelector('.gcd-ok').closest('[role="dialog"],[role="alertdialog"],dialog,.modal-overlay').textContent);
        await small.waitForTimeout(400);
        await both(small, 'phone-390-other-ask');
        await small.click('.gcd-cancel');
        const none = (await opened(small)).length === 0;
        await press(small, PLAN + '[data-k="open"]');
        await visible(small, '.gcd-ok');
        await small.click('.gcd-ok');
        const went = await until(small, () => window.__opened.length === 1);
        step('phone: it asks and names the person and what is replaced; only then the app is opened', /Dieses Handy gehört danach zu Mia Muster/.test(warned) && /schon mit GateControl eingerichtet, wird das ersetzt/.test(warned) && none && went && (await opened(small))[0].startsWith('gatecontrol://enroll?'), warned);
        await press(small, PLAN + '[data-k="finish"]');
        await until(small, (q) => [...document.querySelectorAll(q)].pop().dataset.state !== 'waiting_human', PLAN.trim());

        // ── The own phone ──
        await small.click('#as-new');
        await ask(small);
        await small.selectOption(F + '[data-k="person"]', { label: 'Administrator' });
        await press(small, F + '[data-k="submit"]');
        await planState(small, 'open');
        await approve(small);
        await small.waitForTimeout(700);
        await press(small, PLAN + '[data-k="human"]');
        await visible(small, PLAN + '.apl-qr');
        const gonemine = await seen(small, ['p', '[data-k="open"]', '[data-k="copylink"]']);
        step('phone: the own: what is needed first is in view at once', gonemine.length === 0, gonemine.join(' | '));
        const mine = await inOrder(small, ['[data-k="open"]', '[data-k="copylink"]', '.apl-qr']) && /ersetzt das die bisherige Einrichtung/.test(await text(small, PLAN + '.apl-cmd'));
        await catchLinks(small);
        await press(small, PLAN + '[data-k="open"]');
        step('phone: the own phone: opening it here comes first, and says what is replaced', mine && (await opened(small)).length === 1 && await fits(small));
        await small.locator(PLAN + '.apl-cmd').evaluate((n) => n.scrollIntoView({ block: 'start' }));
        await both(small, 'phone-390-own');
        await press(small, PLAN + '[data-k="finish"]');
        await until(small, (q) => [...document.querySelectorAll(q)].pop().dataset.state !== 'waiting_human', PLAN.trim());

        // ── An iPhone ──
        await small.click('#as-new');
        await ask(small);
        await small.check(F + '[data-k="kind-iphone"]');
        const noRights = !(await small.locator(F + '[data-k="rights-app"]').count());
        await press(small, F + '[data-k="submit"]');
        await planState(small, 'open');
        await approve(small);
        await small.waitForTimeout(700);
        await press(small, PLAN + '[data-k="human"]');
        await visible(small, PLAN + '.apl-qr');
        const goneIphone = await seen(small, ['b', '.apl-qr']);
        step('phone: an iPhone: the QR code is in view at once', goneIphone.length === 0, goneIphone.join(' | '));
        const [file] = await Promise.all([small.waitForEvent('download'), press(small, PLAN + '[data-k="file"]')]);
        const conf = require('node:fs').readFileSync(await file.path(), 'utf8');
        step('phone: an iPhone: the file for WireGuard, only the VPN', noRights && await inOrder(small, ['.apl-qr', '[data-k="file"]']) && /nur einen weiteren Tunnel.*Lösche die Datei danach/.test(await text(small, PLAN + '.apl-cmd')) && /\.conf$/.test(file.suggestedFilename()) && /^\[Interface\]\nPrivateKey = /.test(conf) && await fits(small));
        await small.locator(PLAN + '.apl-cmd').evaluate((n) => n.scrollIntoView({ block: 'start' }));
        await both(small, 'phone-390-iphone');
        await small.context().close();
        step('phone: no errors in the pages', errors.length === 0, errors.join(' | '));
      } catch (e) {
        step('phone: the scenario ran through', false, String(e && e.stack).slice(0, 600));
        await shot(page, 'phone-broken', false).catch(() => {});
      } finally {
        await context.close();
        await app.stop();
      }
    },
  };
};
