'use strict';

// KI-Assistent, step 3: observations, orders and the weekly report in the
// sidebar, on the page „Freigaben“ (/approvals) and in the settings
// (public/js/assistant-watch.js, assistant-watch-page.js,
// settings-assistant-watch.js; contract docs/feature-ki-assistent-beobachten.md).
// Against the stand-in (assistant-watch-mock.js): without it, or while
// everything is off, all is as in step 2; the sidebar never opens by itself;
// an observation with evidence, its plan and „Bist du es?“; muting; scripts and
// double clicks decide nothing; what is shown goes along (`rev`, `digest`);
// hostile names stay text; an order is only made by its button; the addresses
// of the notifications; the disturbances; settings; phone, dark, English.

const { startApp } = require('../assistant-app');

module.exports = (ctx) => {
  const { step, shot, visible } = ctx;

  return {
    async assistantwatch(first) {
      const app = await startApp();
      step('watch: the app with the stand-in is up', app.up, app.up ? '' : app.log());
      if (!app.up) { await app.stop(); return; }
      const B = app.base;
      const context = await first.context().browser().newContext({ viewport: { width: 1280, height: 900 }, colorScheme: 'light' });
      const errors = [];
      const page = await context.newPage();
      page.on('pageerror', (e) => errors.push('pageerror ' + String(e).slice(0, 200)));
      page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|ERR_/.test(m.text())) errors.push('console ' + m.text().slice(0, 200)); });
      const mock = async (body) => (await fetch(B + '/__assistant', { method: 'POST', body: JSON.stringify(body || {}) })).json();
      const watch = async (body) => (await mock({ watch: body || {} })).watch;
      const until = (fn, arg, ms = 9000) => page.waitForFunction(fn, arg, { timeout: ms }).then(() => true).catch(() => false);
      const count = (sel) => page.locator(sel).count();
      const text = (sel) => page.locator(sel).first().textContent({ timeout: 4000 }).catch(() => '');
      const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      const theme = (m) => page.evaluate((x) => { localStorage.setItem('gc-theme-mode', x); document.documentElement.setAttribute('data-theme', x); }, m).then(() => page.waitForTimeout(400));
      const both = async (name, full = false) => { await shot(page, name + '-light', full); await theme('dark'); await shot(page, name + '-dark', full); await theme('light'); };
      const go = async (u) => { await page.goto('about:blank'); await page.goto(B + u); };
      const phone = () => page.setViewportSize({ width: 390, height: 844 });
      const desk = () => page.setViewportSize({ width: 1280, height: 900 });
      const posts = async (re) => (await watch()).posts.filter((p) => re.test(p.path) && p.m !== 'GET');
      const press = (sel, key) => page.click(sel + ' [data-k="' + key + '"]:not(:disabled)');
      const SIDE = '#as-about';
      const answer = (s) => ({ blocks: [{ type: 'p', spans: [{ text: s }] }], targets: [], sources: [], text: s, truncated: false });
      const ON = { certs: 'suggest', backups: 'suggest', gateways: 'suggest', zigbee: 'watch', internet: 'watch', devices: 'watch' };
      const fresh = async (body) => mock({ reset: true, set: { plansOn: true, watchOn: true }, watch: { areas: ON, settings: { orders: true, report: true }, ...body } });
      try {
        await page.goto(B + '/login');
        await page.fill('input[name="username"]', process.env.GC_ADMIN_USER || 'e2e_admin');
        await page.fill('input[name="password"]', process.env.GC_ADMIN_PASSWORD || 'E2eTest!Pass123');
        await Promise.all([page.waitForNavigation(), page.click('button[type="submit"]')]);
        await page.evaluate(() => window.api.post('/api/settings/language', { language: 'de' }));

        // ── A server of step 2, and one that knows it with everything off: nothing of it ──
        const same = async () => {
          await go('/dashboard');
          if (!(await page.evaluate(() => document.documentElement.classList.contains('as-open')))) await page.click('#as-open');
          await visible(page, '.as-sugb');
          const a = await page.evaluate(() => ({ n: document.getElementById('as-open-n').hidden, start: document.getElementById('as-start').textContent.includes('aufgefallen') || document.getElementById('as-start').textContent.includes('Bescheid'), nav: document.querySelectorAll('.sidebar a[href="/approvals"]').length }));
          await go('/approvals');
          await visible(page, '#apv-list .apv-empty');
          await page.waitForTimeout(300);
          const b = await page.evaluate(() => ({ tabs: document.getElementById('apv-areas').hidden, filter: document.getElementById('apv-tabs').offsetParent !== null }));
          return a.n && !a.start && a.nav === 1 && b.tabs && b.filter;
        };
        await mock({ reset: true, set: { plansOn: true } });
        const stage2 = await same();
        await go('/settings/ki-assistent');
        await visible(page, '#as-s-plans li:nth-child(7)');
        const oldSet = await page.evaluate(() => [...document.querySelectorAll('[data-as-watch]')].every((n) => n.offsetParent === null) && document.getElementById('as-s-stop-all').textContent === 'Alle Änderungen stoppen' && document.getElementById('st-savebar').hidden);
        const asked = (await mock({})).calls.some((c) => /\/watch/.test(c));
        step('watch: a server of step 2 → everything as before, nothing asked', stage2 && oldSet && !asked, JSON.stringify({ stage2, oldSet, asked }));
        await mock({ reset: true, set: { plansOn: true, watchOn: true } });
        step('watch: known but all off → everything as before', await same());

        // an observation left open is not fetched any more once everything is off
        await fresh();
        const [left] = (await watch({ add: ['update'] })).ids;
        await go('/dashboard');
        await page.click('[data-go-obs="' + left + '"]');
        await visible(page, SIDE + ' [data-obs="' + left + '"]');
        await mock({ watch: { areas: Object.fromEntries(Object.keys(ON).map((k) => [k, 'off'])), settings: { orders: false, report: false } } });
        // only what the new page asks: the old one, still open, may read its observation once more just now (its connection for events came up)
        await page.goto('about:blank');
        const after = [];
        const note = (r) => { if (/\/assistant\/watch/.test(r.url())) after.push(r.method() + ' ' + new URL(r.url()).pathname); };
        page.on('request', note);
        await page.goto(B + '/dashboard');
        await visible(page, '#as-start .as-sugb');
        await page.waitForTimeout(500);
        page.off('request', note);
        step('watch: switched off → an observation left open is neither fetched nor shown', !after.length && !(await count(SIDE)), after.join());

        // ── The number at the button; the sidebar never opens by itself ──
        await page.click('#as-close');
        await fresh();
        await go('/dashboard');
        const none = await page.evaluate(() => document.getElementById('as-open-n').hidden);
        const [cert] = (await watch({ add: ['cert'] })).ids;
        const one = await until(() => document.getElementById('as-open-n').textContent === '1' && !document.getElementById('as-open-n').hidden);
        await watch({ add: ['gateway', 'update'] });
        const three = await until(() => document.getElementById('as-open-n').textContent === '3');
        const calm = await page.evaluate(() => ({ closed: !document.documentElement.classList.contains('as-open'), label: document.getElementById('as-open').getAttribute('aria-label') }));
        step('watch: only the number at the button changes, live; the sidebar stays closed; the button says it', none && one && three && calm.closed && calm.label === 'KI-Assistent, 3 offene Beobachtungen', JSON.stringify({ none, one, three, calm }));
        await page.waitForTimeout(400);
        await both('watch-1280-closed');
        await page.reload();
        step('watch: … and after a reload', (await text('#as-open-n')) === '3' && !(await page.evaluate(() => document.documentElement.classList.contains('as-open'))));

        // ── Start view, one observation ──
        await page.click('#as-open');
        await until(() => document.querySelectorAll('#as-noticed .awo-go').length === 3);
        const start = await page.evaluate(() => ({ head: document.querySelector('#as-start .as-hello').textContent, chips: [...document.querySelectorAll('#as-noticed .apl-chip')].map((n) => n.textContent).join(), val: !!document.querySelector('#as-noticed bdi.apl-v'), order: [...document.querySelectorAll('.as-sugb')].pop().textContent }));
        step('watch: start: „Mir ist etwas aufgefallen“, with or without a plan, values set apart, the beginning of an order', start.head === 'Mir ist etwas aufgefallen' && start.chips === 'nur Hinweis,mit Plan,mit Plan' && start.val && start.order === 'Sag mir Bescheid, wenn …', JSON.stringify(start));
        await both('watch-1280-start');
        await page.click('#as-noticed [data-go-obs="' + cert + '"]');
        await visible(page, SIDE + ' .apl [data-k="go"]:not(:disabled)');
        const seen = await page.evaluate((s) => { const c = document.querySelector(s); return { by: c.querySelector('.apl-chips').textContent, ev: c.querySelectorAll('.awo-ev li').length, open: c.querySelector('.awo-ev').open, sent: !!c.querySelector('[data-k="sent"]'), meta: c.querySelector('.apl-meta').textContent, origin: c.querySelectorAll('.apl-origin').length, hint: c.querySelector('.apl-foot').textContent, ask: document.getElementById('as-q').placeholder, focus: document.activeElement.dataset.obs }; }, SIDE);
        step('watch: an observation: fixed rule, evidence, plan of the assistant, the focus on it', seen.by === 'Feste Regel, ohne KI' && seen.ev === 3 && seen.open && !seen.sent && /Vorgeschlagen vom KI-Assistenten, heute/.test(seen.meta) && seen.origin === 0 && /nicht aus deinem eigenen Gespräch/.test(seen.hint) && seen.ask === 'Dazu nachfragen …' && seen.focus === cert, JSON.stringify(seen));
        await both('watch-1280-observation');
        await page.reload();
        step('watch: it is still on show after a reload', await visible(page, SIDE + ' [data-obs="' + cert + '"]'));

        // ── Deciding: real clicks only, once, with what is shown ──
        await visible(page, SIDE + ' [data-k="done"]:not(:disabled)');
        await page.evaluate((s) => document.querySelectorAll(s + ' button').forEach((b) => { if (['done', 'mute', 'go'].includes(b.dataset.k)) b.click(); }), SIDE);
        await page.waitForTimeout(300);
        step('watch: a script decides nothing', (await posts(/obs/)).length === 0 && !(await count(SIDE + ' .awo-menu')));
        await visible(page, SIDE + ' .apl [data-k="go"]:not(:disabled)');
        await page.click(SIDE + ' .apl [data-k="go"]');
        await page.fill('.apl-confirm input', 'richtig');
        await page.click('.apl-confirm .gcd-ok');
        const ran = await until((s) => { const c = document.querySelector(s); return c && c.querySelector('.awo').dataset.state === 'done' && c.querySelector('.apl').dataset.state === 'done'; }, SIDE);
        step('watch: its plan asks who it is, runs, the observation is done', ran && /Alex Muster/.test(await text(SIDE + ' [data-end]')) && await until(() => document.getElementById('as-open-n').textContent === '2'));
        await both('watch-1280-observation-done');

        // the AI's explanation, what was sent
        await page.click(SIDE + ' > .asp-link');
        await until(() => document.querySelectorAll('#as-noticed .awo-go').length === 2);
        await page.click('#as-noticed .awo-go:nth-child(2)');
        await visible(page, SIDE + ' [data-k="sent"]');
        const ai = await page.evaluate((s) => ({ by: document.querySelector(s + ' .apl-chips').textContent, say: document.querySelector(s + ' .awo-say').textContent }), SIDE);
        await press(SIDE, 'sent');
        await visible(page, '.as-dlg .as-map');
        const sent = await text('.as-dlg');
        await page.waitForTimeout(300);
        await both('watch-1280-sent');
        await page.keyboard.press('Escape');
        step('watch: explained with AI says so, replaces the rule\'s text; „Was wurde gesendet?“ shows the wording', /Mit KI erklärt/.test(ai.by) && /immer wieder/.test(ai.by) && /am Internet/.test(ai.say) && /Gateway-1: 4-mal offline/.test(sent) && /Werkstatt/.test(sent) && /Namen gehen/.test(sent), JSON.stringify(ai));

        // muting: a double click opens the menu and does not choose in it
        await page.dblclick(SIDE + ' [data-k="mute"]');
        await visible(page, SIDE + ' [data-k="mute-this"]:not(:disabled)');
        const menu = (await posts(/mute/)).length === 0;
        await both('watch-1280-mute');
        const gw = await page.evaluate((s) => document.querySelector(s + ' .awo').dataset.obs, SIDE);
        await watch({ change: { id: gw, count: 5 }, set: { lag: 0 } });
        await until((s) => /5 Meldungen/.test(document.querySelector(s).textContent), SIDE);
        await page.route('**/watch/observations/' + gw, (r) => r.abort()); // the page does not hear of the next change
        await watch({ change: { id: gw, level: 2 } });
        await page.waitForTimeout(500);
        await page.unroute('**/watch/observations/' + gw);
        await visible(page, SIDE + ' [data-k="mute-this"]:not(:disabled)');
        await press(SIDE, 'mute-this');
        const stale = await visible(page, SIDE + ' [data-note="changed"]') && /inzwischen geändert/.test(await text(SIDE + ' [data-note]')) && (await watch()).obs.find((o) => o.id === gw).state === 'open';
        step('watch: changed meanwhile → nothing is muted, it says so', menu && stale);
        await watch({ set: { lag: 300 } });
        await visible(page, SIDE + ' [data-k="mute-this"]:not(:disabled)');
        await page.dblclick(SIDE + ' [data-k="mute-this"]');
        const muted = await until((s) => document.querySelector(s + ' .awo').dataset.state === 'mute', SIDE);
        const mutes = await posts(/mute/);
        await watch({ set: { lag: 0 } });
        step('watch: muted once, with the state on show; its plan is withdrawn', muted && mutes.length === 2 && mutes.every((p) => p.body.scope === 'this' && typeof p.body.rev === 'string') && /stumm bis/.test(await text(SIDE)) && /Reiter „Beobachtungen“/.test(await text(SIDE)) && await until((s) => document.querySelector(s + ' .apl').dataset.state === 'canceled', SIDE), JSON.stringify(mutes.map((p) => p.body)));

        // asking about it: a new conversation, the observation only with the first question
        await page.click(SIDE + ' > .asp-link');
        await until(() => document.querySelectorAll('#as-noticed .awo-go').length === 1);
        await page.click('#as-noticed .awo-go');
        await visible(page, SIDE + ' .as-pri[href="/gateways#gw/1"]');
        const upd = await page.evaluate((s) => document.querySelector(s + ' .awo').dataset.obs, SIDE);
        await mock({ next: { steps: [], ms: 30, answer: answer('Leere den Zwischenspeicher.') } });
        await page.fill('#as-q', 'Wie schaffe ich Platz?');
        await page.press('#as-q', 'Enter');
        await until(() => !!document.querySelector('.as-run[data-state="done"]'));
        const a1 = (await mock({})).asked;
        await mock({ next: { steps: [], ms: 30, answer: answer('Gern.') } });
        await page.fill('#as-q', 'Und dann?');
        await page.press('#as-q', 'Enter');
        await until(() => document.querySelectorAll('.as-run[data-state="done"]').length === 2);
        const a2 = (await mock({})).asked;
        step('watch: asking about it: a new conversation with the observation, the next question without', a1.observationId === upd && !a1.conversationId && !a2.observationId && !!a2.conversationId && !(await count(SIDE)), JSON.stringify({ a1, a2 }));

        // ── A hostile name ──
        const [evil] = (await watch({ add: ['hostile'] })).ids;
        await page.click('#as-new');
        await visible(page, '[data-go-obs="' + evil + '"]');
        await page.click('[data-go-obs="' + evil + '"]');
        await visible(page, SIDE + ' [data-k="done"]:not(:disabled)');
        const bad = await page.evaluate((s) => { const c = document.querySelector(s); const l = document.getElementById('as-log'); return { hacked: !!window.__hacked, el: c.querySelectorAll('img, script, iframe').length, link: c.querySelectorAll('a').length, val: [...c.querySelectorAll('.apl-v')].some((v) => v.textContent.includes('<script>') && v.childNodes.length === 1), wide: l.scrollWidth - l.clientWidth }; }, SIDE);
        step('watch: a device name with HTML and an instruction stays one text node, set apart; a foreign address is no button', !bad.hacked && !bad.el && !bad.link && bad.val && bad.wide <= 0, JSON.stringify(bad));
        await press(SIDE, 'done');
        await until((s) => document.querySelector(s + ' .awo').dataset.state === 'done', SIDE);

        // ── An order: only its button makes it ──
        await page.click(SIDE + ' > .asp-link');
        await until(() => [...document.querySelectorAll('.as-sugb')].some((b) => /Bescheid/.test(b.textContent)));
        await page.click('.as-sugb:last-child');
        const began = await page.evaluate(() => document.getElementById('as-q').value === 'Sag mir Bescheid, wenn ' && document.activeElement.id === 'as-q');
        await mock({ next: { steps: [], ms: 30, order: 'away', answer: answer('So habe ich es verstanden:') } });
        await page.keyboard.type('die Werkstatt länger als eine Stunde weg ist.');
        await page.keyboard.press('Enter');
        const card = '#as-log .awd';
        await visible(page, card + ' [data-k="confirm"]:not(:disabled)');
        const kv = await page.evaluate((s) => ({ n: document.querySelectorAll(s + ' dt').length, looked: document.querySelector('.as-steps') ? document.querySelector('.as-steps').textContent : '', text: document.querySelector(s).textContent }), card);
        await page.evaluate((s) => document.querySelector(s + ' [data-k="confirm"]').click(), card);
        await mock({ next: { steps: [], ms: 30, answer: answer('Bitte nimm den Knopf.') } });
        await page.fill('#as-q', 'Ja, leg an!');
        await page.press('#as-q', 'Enter');
        await until(() => document.querySelectorAll('.as-run[data-state="done"]').length === 2);
        step('watch: an order: the sentence begun, the card „so verstanden“; „ja“ and a script make nothing', began && kv.n === 7 && /Bisher ist nichts angelegt/.test(kv.text) && /Nichts nachgesehen|^$/.test(kv.looked.replace(/Auftrag.*/, '')) && (await watch()).orders.every((o) => o.state === 'draft'), JSON.stringify({ began, kv }));
        await page.evaluate((s) => document.querySelector(s).scrollIntoView(), card);
        await both('watch-1280-order');
        await page.dblclick(card + ' [data-k="confirm"]');
        await until((s) => document.querySelector(s).dataset.state === 'active', card);
        const made = await posts(/confirm/);
        step('watch: created once by its button, with the checksum of the card', made.length === 1 && /^[0-9a-f]{64}$/.test(made[0].body.digest) && /Auftrag angelegt/.test(await text(card)));
        // opened again: the second click of a double click never lands on its button
        await page.click('#as-new');
        await mock({ next: { steps: [], ms: 30, order: 'away', answer: answer('So habe ich es verstanden:') } });
        await page.fill('#as-q', 'Ungelesen, bitte.');
        await page.press('#as-q', 'Enter');
        await visible(page, card + ' [data-k="confirm"]');
        const reopen = async () => { await page.click('#as-new'); await page.click('#as-start .as-links button:first-of-type'); await page.click('.as-histb:has-text("Ungelesen, bitte.")'); await visible(page, card + ' [data-k="confirm"]'); };
        await reopen();
        await page.waitForTimeout(700);
        const spot = await page.locator(card + ' [data-k="confirm"]').boundingBox();
        await reopen();
        await page.mouse.click(spot.x + spot.width / 2, spot.y + spot.height / 2);
        await page.waitForTimeout(400);
        step('watch: an order opened again: its button waits a moment, a double click on the entry creates nothing unread', (await posts(/confirm/)).length === made.length, String((await posts(/confirm/)).length - made.length));
        await visible(page, card + ' [data-k="confirm"]:not(:disabled)');
        // the emergency stop elsewhere: the draft says so and offers no button that would be refused
        await mock({ plans: { set: { stopped: { by: 'Kim Muster', at: new Date().toISOString() } } } });
        await page.evaluate(() => new BroadcastChannel('gc-assistant').postMessage({ k: 'cfg' }));
        const held = await until((s) => !document.querySelector(s + ' [data-k="confirm"]') && !!document.querySelector(s + ' [data-not-now] a[href="/settings/ki-assistent"]'), card);
        await mock({ plans: { set: { stopped: null } } });
        await page.evaluate(() => new BroadcastChannel('gc-assistant').postMessage({ k: 'cfg' }));
        step('watch: emergency stop → a draft says that nothing can be created now, and goes on afterwards', held && await visible(page, card + ' [data-k="confirm"]:not(:disabled)'));
        await press(card, 'drop');
        await until((s) => /Verworfen/.test(document.querySelector(s).textContent), card);
        await page.click('#as-start .as-links button:first-of-type').catch(() => {});
        await page.click('#as-new');
        await mock({ next: { steps: [], ms: 30, order: 'away', answer: answer('So:') } });
        await page.fill('#as-q', 'Noch einmal die Werkstatt.');
        await page.press('#as-q', 'Enter');
        await until(() => document.querySelectorAll('#as-log .awd').length === 1);
        await mock({ next: { steps: [], ms: 30, order: 'inet', answer: answer('So:') } });
        await page.fill('#as-q', 'Und beim Internet auch.');
        await page.press('#as-q', 'Enter');
        await until(() => document.querySelectorAll('#as-log .awd').length === 2);
        const picked = await page.evaluate(() => { const c = [...document.querySelectorAll('#as-log .awd')]; const go = c[1].querySelector('[data-k="confirm"]').getBoundingClientRect().top; const marks = [...c[1].querySelectorAll('.apl-warn, .awd-vals')];
          return { first: c[0].querySelectorAll('.apl-warn, [data-by="assistant"]').length, codes: [...c[1].querySelectorAll('.apl-warn')].map((x) => x.dataset.code).join(), by: [...c[1].querySelectorAll('.awd-vals [data-by]')].map((x) => x.dataset.by).join(), above: marks.every((x) => x.getBoundingClientRect().bottom <= go), loud: ['fontWeight', 'boxShadow'].every((k) => { const [a, b] = ['tainted', 'target_not_named'].map((x) => getComputedStyle(c[1].querySelector('[data-code="' + x + '"]'))[k]); return a === b && a !== 'none'; }), html: c[1].querySelectorAll('img, script').length, hacked: !!window.__hacked }; });
        step('watch: target and values with who picked them, the warnings, all above the button and all text', picked.first === 0 && picked.codes === 'target_not_named,assistant_value,tainted' && picked.by === 'assistant,assistant,person' && picked.above && picked.loud && !picked.html && !picked.hacked, JSON.stringify(picked));
        await page.evaluate(() => [...document.querySelectorAll('#as-log .awd')].pop().scrollIntoView());
        await both('watch-1280-order-warnings');
        await page.click('#as-log .as-run:last-of-type [data-k="drop"]:not(:disabled)');
        step('watch: discarded: nothing is made', await until(() => /Verworfen/.test([...document.querySelectorAll('#as-log .awd')].pop().textContent)) && (await watch()).orders.length === 1);
        await page.click('#as-close');

        // ── „Freigaben“ ──
        await fresh({ add: ['lamp', 'storage', 'backup', 'update', 'gateway', 'cert'], order: { of: 'inet', createdBy: { name: 'Kim Muster', self: false } }, report: {} });
        await watch({ order: { of: 'away', state: 'paused', pause: 'creator', createdBy: { name: 'Robin Beispiel', self: false } } });
        await go('/approvals');
        await visible(page, '#apv-list .apl');
        await until(() => /\(2\)/.test(document.getElementById('apv-a-orders').textContent));
        const top = await page.evaluate(() => ({ t: [...document.querySelectorAll('#apv-areas button')].map((b) => b.textContent).join(), badge: document.getElementById('nav-approvals-badge').textContent, origin: document.querySelectorAll('#apv-list .apl-origin a').length }));
        step('watch: „Freigaben“: three parts with numbers; the menu still counts only plans; a plan names its observation', top.t === 'Pläne (2),Beobachtungen (3),Aufträge (2)' && top.badge === '2' && top.origin === 2, JSON.stringify(top));
        await page.waitForTimeout(500);
        await both('watch-1280-approvals-plans');
        await page.click('#apv-a-observations');
        await until(() => document.querySelectorAll('#apv-olist .awo').length === 3);
        const filt = await page.evaluate(() => [...document.querySelectorAll('#apv-otabs button')].map((b) => b.textContent).join());
        step('watch: observations: open, done, solved by themselves, muted; the reports below; the address', filt === 'Offen (3),Erledigt (1),Von selbst gelöst (1),Stumm (1)' && await visible(page, '#apv-reports [data-report="2026-W52"]') && /tab=observations$/.test(page.url()), filt);
        await page.waitForTimeout(600);
        await both('watch-1280-approvals-observations', true);
        const short = await page.evaluate(() => [...document.querySelectorAll('#apv-olist .awo')].map((n) => /Mit KI erklärt/.test(n.querySelector('.apl-chips').textContent)).join());
        step('watch: the short form says as well who explained it', short === 'false,true,false', short);
        await press('#apv-olist li:nth-child(3)', 'look');
        const full = await until(() => { const c = document.querySelector('#apv-olist li:nth-child(3)'); return c.querySelectorAll('.awo-ev li').length === 2 && !c.querySelector('[data-k="look"]') && document.activeElement === c.querySelector('.awo'); });
        await press('#apv-olist li:nth-child(3)', 'done');
        step('watch: „Ansehen“ unfolds it in place; done stays where it is, the numbers follow', full && await until(() => document.querySelector('#apv-olist li:nth-child(3) .awo').dataset.state === 'done' && document.getElementById('apv-a-observations').textContent === 'Beobachtungen (2)'));
        await page.click('#apv-o-mute');
        await visible(page, '#apv-olist [data-k="unmute"]:not(:disabled)');
        await shot(page, 'watch-1280-approvals-muted', false);
        await press('#apv-olist', 'unmute');
        step('watch: „Wieder melden“', await until(() => document.querySelector('#apv-olist .awo').dataset.state === 'open'));
        await press('#apv-olist', 'mute');
        step('watch: muting Zigbee says that it holds for the whole gateway', /alle Zigbee-Geräte dieses Gateways/.test(await text('#apv-olist .awo-menu')));

        // „Ansehen“ unfolds it: the second click of a double click never lands on „Plan anfordern“
        const [fl2] = (await watch({ add: ['flaky'] })).ids;
        await watch({ change: { id: fl2, of: 'selftest', evidence: [], explanation: { state: 'none', text: null, at: null, nextAt: null, reason: null }, planNote: null } });
        const ROW = '#apv-olist [data-obs="' + fl2 + '"]';
        await go('/approvals?tab=observations');
        await press(ROW, 'look');
        await visible(page, ROW + ' [data-k="plan"]:not(:disabled)');
        const at = await page.locator(ROW + ' [data-k="plan"]').boundingBox();
        await go('/approvals?tab=observations');
        await visible(page, ROW + ' [data-k="done"]:not(:disabled)');
        const plans0 = (await posts(/\/plan$/)).length;
        await press(ROW, 'look');
        await visible(page, ROW + ' [data-k="plan"]');
        await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2);
        await page.waitForTimeout(400);
        const asked2 = (await posts(/\/plan$/)).length - plans0;
        step('watch: … and the second click of a double click on it asks for no plan', asked2 === 0 && await visible(page, ROW + ' [data-k="plan"]:not(:disabled)'), String(asked2));
        await press(ROW, 'done');
        await until((s) => document.querySelector(s).dataset.state === 'done', ROW);

        // the addresses of the notifications
        await go('/approvals?observation=' + (await watch()).obs.slice(-1)[0].id);
        const direct = await until(() => { const c = document.querySelector('#apv-olist li:first-child .awo'); return !!c && c === document.activeElement && !!c.querySelector('.awo-ev') && document.getElementById('apv-plans').hidden; });
        await go('/approvals?observation=obs_gone');
        const goneObs = await until(() => /gibt es nicht mehr/.test(document.querySelector('#apv-olist li:first-child').textContent));
        await go('/approvals?tab=observations');
        const tabObs = await until(() => document.querySelectorAll('#apv-olist .awo').length === 3);
        await go('/approvals?report=2020-W01');
        const goneRep = await until(() => /gibt es nicht mehr/.test(document.querySelector('#apv-olist li:first-child').textContent));
        await go('/approvals?tab=orders');
        const tabOrd = await until(() => document.querySelectorAll('#apv-dlist .awo').length === 2);
        step('watch: every address of a notification leads to its place, a gone one says so', direct && goneObs && tabObs && goneRep && tabOrd, JSON.stringify({ direct, goneObs, tabObs, goneRep, tabOrd }));

        // orders; the emergency stop pressed elsewhere is seen on the open page
        const stopNow = (v) => mock({ plans: { set: { stopped: v } }, say: { eventType: v ? 'assistant_plans_stopped' : 'assistant_plans_resumed' } });
        await visible(page, '#apv-dnew');
        await stopNow({ by: 'Kim Muster', at: new Date().toISOString() });
        const seenStop = await until(() => /Not-Aus ist an/.test(document.getElementById('apv-whint').textContent) && document.getElementById('apv-dnew').hidden);
        await stopNow(null);
        step('watch: the emergency stop pressed elsewhere reaches the open page, and its end too', seenStop && await until(() => document.getElementById('apv-whint').hidden && !document.getElementById('apv-dnew').hidden));
        await page.waitForTimeout(700);
        await both('watch-1280-approvals-orders');
        const ORDER = '#apv-dlist li:nth-child(1)';
        await press(ORDER, 'pause');
        const paused = await until((s) => document.querySelector(s + ' .awo').dataset.state === 'paused' && document.activeElement.dataset.k !== 'resume', ORDER);
        await press(ORDER, 'resume');
        const resumed = await until((s) => document.querySelector(s + ' .awo').dataset.state === 'active', ORDER);
        await press('#apv-dlist li:nth-child(2)', 'take');
        const taken = await until(() => /von Alex Muster/.test(document.querySelector('#apv-dlist li:nth-child(2)').textContent));
        await page.dblclick(ORDER + ' [data-k="ask"]');
        await page.waitForTimeout(200);
        const kept = (await watch()).orders.length === 2;
        await press(ORDER, 'delete');
        const deleted = await until((s) => /ist gelöscht/.test(document.querySelector(s).textContent), ORDER);
        step('watch: orders: pause, resume, take over, delete only after a second, separate click', paused && resumed && taken && kept && deleted && (await watch()).orders.length === 1, JSON.stringify({ paused, resumed, taken, kept, deleted }));
        await page.click('#apv-dnew');
        step('watch: „Auftrag erteilen“ begins the sentence in the sidebar', await until(() => document.documentElement.classList.contains('as-open') && document.getElementById('as-q').value === 'Sag mir Bescheid, wenn ' && document.activeElement.id === 'as-q'));
        await page.fill('#as-q', '');
        await page.click('#as-close');

        // weekly report
        await go('/approvals?report=2026-W52');
        await visible(page, '#awr-sub');
        const rep = await page.evaluate(() => { const n = document.getElementById('apv-report'); return { t: n.textContent, tiles: n.querySelectorAll('.awr-tile').length, bars: [...n.querySelectorAll('.awr-bar i')].map((b) => b.style.width).join(), focus: document.activeElement.id }; });
        step('watch: the weekly report: numbers, comparison, what needs doing, who wrote it', rep.tiles === 4 && rep.bars === '99.9%,99.7%' && /29 Minuten weg · Vorwoche 6/.test(rep.t) && /7 von 8 Zertifikaten/.test(rep.t) && /Mit KI erklärt/.test(rep.t) && /0,14/.test(rep.t) && rep.focus === 'awr-top', JSON.stringify(rep));
        await page.waitForTimeout(400);
        await both('watch-1280-report', true);
        await page.click('#awr-sub');
        const off = await until(() => /ist abbestellt/.test(document.getElementById('awr-acts').textContent)) && (await watch()).settings.report === false;
        await page.click('#awr-sub');
        const onAgain = await until(() => /^Wochenbericht abbestellen/.test(document.getElementById('awr-sub').textContent));
        await page.click('#awr-del');
        await page.click('.gcd-dialog .gcd-ok');
        step('watch: … cancelled, switched on again, deleted', off && onAgain && await until(() => document.getElementById('apv-report').hidden && document.getElementById('apv-reports').hidden && !document.getElementById('apv-obs').hidden));

        // ── Disturbances ──
        await fresh({ add: ['flaky'], set: { flood: { since: new Date().toISOString(), count: 38 }, used: 500, level: 'full' } });
        await go('/approvals?tab=observations');
        await visible(page, '#apv-flood [data-flood]');
        const flood = /38 verschiedene Meldungen/.test(await text('#apv-flood')) && await visible(page, '#apv-flood a[href="/logs"]');
        await press('#apv-olist li:first-child', 'look');
        await visible(page, '#apv-olist [data-k="explain"]:not(:disabled)');
        const noAnswer = await text('#apv-olist [data-explain="retry"]');
        const noPlan = await visible(page, '#apv-olist [data-plan-note="area_off"] a[href="/settings/ki-assistent#as-c-plans"]');
        await page.waitForTimeout(300);
        await both('watch-1280-disturbed');
        await press('#apv-olist', 'explain');
        const waiting = await until(() => /kommt gleich/.test(document.querySelector('#apv-olist [data-explain]').textContent));
        const fl = (await watch()).obs[0].id;
        await watch({ change: { id: fl, explanation: { state: 'blocked', reason: 'budget', text: null, at: null, nextAt: null } } });
        const budget = await until(() => /5,00.€ von 5,00.€ sind verbraucht.*16,60.€ übrig/.test((document.querySelector('#apv-olist [data-explain="budget"]') || {}).textContent || ''));
        await shot(page, 'watch-1280-budget-light', false);
        step('watch: flood, provider silent, budget used up, no plan: each says what goes on and what helps', flood && /antwortet nicht/.test(noAnswer) && noPlan && waiting && budget, JSON.stringify({ flood, noAnswer, noPlan, waiting, budget }));
        await watch({ set: { refuse: 'stopped' } });
        await visible(page, '#apv-olist [data-k="done"]:not(:disabled)');
        await press('#apv-olist', 'done');
        step('watch: refused → the reason and the way to the settings', await visible(page, '#apv-olist [data-note="stopped"] a[href="/settings/ki-assistent"]'));
        await mock({ set: { fail: { '/watch': 401 } } });
        await visible(page, '#apv-olist [data-k="done"]:not(:disabled)');
        await press('#apv-olist', 'done');
        step('watch: the session ended → „anmelden“', await visible(page, '#apv-olist [data-note="session"] a[href="/login"]'));
        await mock({ set: { fail: {} } });

        // ── Settings ──
        await mock({ reset: true, set: { plansOn: true, watchOn: true }, watch: { set: { muted: [{ rule: 'device', label: 'Neues Gerät im Netz' }] } } });
        await go('/settings/ki-assistent');
        await visible(page, '#as-w-areas li:nth-child(6)');
        const s1 = await page.evaluate(() => ({ off: [...document.querySelectorAll('#as-w-areas [data-mode="off"]')].every((b) => b.getAttribute('aria-pressed') === 'true'), sw: [...document.querySelectorAll('#as-w-ai [role=switch], #as-w-extra [role=switch]')].every((b) => b.getAttribute('aria-checked') === 'false'), modes: [...document.querySelectorAll('#as-w-areas li:first-child button')].map((b) => b.textContent).join(), inet: document.querySelectorAll('#as-w-areas li:nth-child(5) button').length, auto: /selbstständig/i.test(document.getElementById('as-s').textContent), stop: document.getElementById('as-s-stop-all').textContent, names: /Namen gehen hier nie hinaus/.test(document.getElementById('as-s').textContent), bar: document.getElementById('st-savebar').hidden, hints: document.querySelectorAll('.as-w-hint').length }));
        step('watch: settings: all off at first, three modes, internet without proposing, no „selbstständig“, „Alles stoppen“', s1.off && s1.sw && s1.modes === 'Aus,Beobachten,Auch vorschlagen' && s1.inet === 2 && !s1.auto && s1.stop === 'Alles stoppen' && s1.names && s1.bar && !s1.hints, JSON.stringify(s1));
        await both('watch-1280-settings-new', true);
        const lay = [];
        for (const w of [390, 1000, 1280, 1600]) {
          await page.setViewportSize({ width: w, height: 900 }); // eslint-disable-line no-await-in-loop
          await page.waitForTimeout(150); // eslint-disable-line no-await-in-loop
          lay.push(await page.evaluate(() => { const box = (n) => n.getBoundingClientRect(); const c = (id) => box(document.getElementById(id).closest('section')); const s = box(document.getElementById('as-s')); const m = box(document.querySelector('#as-s > .pgx-colm')); const a = c('as-c-stop'); const b = c('as-c-plim'); // eslint-disable-line no-await-in-loop
            if (a.left >= m.right) return b.left === a.left && b.top > a.bottom ? 'beside' : 'beside?';
            if (b.top === a.top && b.left > a.right && Math.abs(b.right - s.right) < 2) return 'two';
            return Math.abs(a.right - s.right) < 2 && b.top > a.bottom ? 'one' : 'half'; }));
        }
        await desk();
        step('watch: settings: the side cards: phone one below the other, below the main column two side by side, wide beside it', lay[0] === 'one' && lay[2] === 'two' && lay[3] === 'beside' && !/half|\?/.test(lay.join()), lay.join());
        await page.click('#as-s-plans-off');
        await page.click('#as-w-certs-suggest');
        const miss = await visible(page, '#as-w-ask-certs-routes');
        await page.click('#as-w-ask-certs-routes');
        const fixed = await until(() => !document.getElementById('as-w-ask-certs-routes') && document.getElementById('as-plan-routes-ask').getAttribute('aria-pressed') === 'true');
        step('watch: settings: „auch vorschlagen“ without the permission says so and sets it to „fragen“', miss && fixed);
        await page.click('#as-w-backups-watch');
        await visible(page, '#as-w-offer-resource_disk_threshold');
        await page.click('#as-w-ai-gateways');
        await page.click('#as-w-orders');
        await until(() => document.getElementById('as-w-orders').getAttribute('aria-checked') === 'true' && document.getElementById('as-w-ai-gateways').getAttribute('aria-checked') === 'true');
        const saved = (await watch()).settings;
        step('watch: settings: areas and switches act at once, the focus stays', saved.areas.backups === 'watch' && saved.ai.gateways && saved.orders && await page.evaluate(() => document.activeElement.id) === 'as-w-orders', JSON.stringify(saved));
        await page.fill('#as-w-budget', '25');
        await page.click('#st-save');
        const range = await visible(page, '#as-w-budget-err');
        await page.fill('#as-w-budget', '7,50');
        await page.fill('#as-w-from', '23:15');
        await page.fill('#as-w-open', '2');
        await page.click('#st-save');
        const s2 = await until(() => document.getElementById('st-savebar').hidden && /7,50/.test(document.getElementById('as-w-of').textContent));
        const kept2 = (await watch()).settings;
        step('watch: settings: quiet hours, budget and limits are fields of the save bar', range && s2 && kept2.budgetCents === 750 && kept2.quiet.from === '23:15' && kept2.quiet.to === '07:00' && kept2.maxOpen === 2 && kept2.maxNotices === 3, JSON.stringify(kept2));
        await page.click('#as-w-unmute-device');
        const unmuted = await until(() => document.getElementById('as-w-mutedbox').hidden);
        const alerts = page.waitForRequest((r) => r.method() === 'PUT' && /\/api\/v1\/settings\/alerts$/.test(r.url())).then((r) => r.postData());
        await page.click('#as-w-offer-resource_disk_threshold');
        step('watch: settings: „nie melden“ taken back; GateControl\'s own check switched on where it is kept', unmuted && await alerts === '{"resource_disk_threshold":85}');
        await page.waitForTimeout(500);
        await both('watch-1280-settings', true);
        await page.click('#as-s-stop-all');
        const stopped = await until(() => /Alles ist gestoppt/.test(document.getElementById('as-s-stop').textContent) && !document.getElementById('as-w-stopped').hidden && document.getElementById('as-s-resume').textContent === 'Wieder erlauben');
        await shot(page, 'watch-1280-settings-stopped-light', false);
        await go('/approvals?tab=observations');
        const says = await until(() => /Not-Aus ist an/.test(document.getElementById('apv-whint').textContent));
        await go('/settings/ki-assistent');
        await page.click('#as-s-resume');
        await page.fill('.apl-confirm input', 'richtig');
        await page.click('.apl-confirm .gcd-ok');
        step('watch: „Alles stoppen“ at once, everywhere to be seen; allowing again asks who it is', stopped && says && await visible(page, '#as-s-stop-all') && await until(() => document.getElementById('as-w-stopped').hidden));

        // ── Off with something left: reading and deleting go on ──
        await fresh({ add: ['backup'], order: { of: 'inet' } });
        await mock({ set: { settings: { enabled: false } } });
        await go('/dashboard');
        const nav = await visible(page, '.sidebar a[href="/approvals"]') && !(await count('#as-panel'));
        await go('/approvals?tab=orders');
        await press('#apv-dlist', 'ask');
        await press('#apv-dlist', 'delete');
        step('watch: the assistant off: the way there stays, orders can be deleted', nav && await until(() => /ist gelöscht/.test(document.getElementById('apv-dlist').textContent)) && /ausgeschaltet/.test(await text('#apv-whint')) && !(await page.isVisible('#apv-dnew')));

        // ── Phone ──
        await fresh({ add: ['lamp', 'storage', 'backup', 'update', 'gateway', 'cert'], order: { of: 'inet' }, report: {} });
        await phone();
        const small = () => page.evaluate(() => [...document.querySelectorAll('.apv .as-btn, .apv .st-seg-btn')].filter((b) => b.offsetParent && b.getBoundingClientRect().height < 40).map((b) => b.textContent));
        const bad390 = [];
        for (const [u, sel, name] of [['/approvals?tab=observations', '#apv-olist .awo', 'observations'], ['/approvals?tab=orders', '#apv-dlist .awo', 'orders'], ['/approvals?report=2026-W52', '#awr-sub', 'report'], ['/settings/ki-assistent', '#as-w-areas li:nth-child(6)', 'settings']]) {
          await go(u); // eslint-disable-line no-await-in-loop
          await visible(page, sel); // eslint-disable-line no-await-in-loop
          await page.waitForTimeout(700); // eslint-disable-line no-await-in-loop
          await both('watch-390-' + name, true); // eslint-disable-line no-await-in-loop
          const w = await overflow(); // eslint-disable-line no-await-in-loop
          const s = await small(); // eslint-disable-line no-await-in-loop
          if (w > 0 || s.length) bad390.push([name, w, s]);
        }
        await go('/dashboard');
        await both('watch-390-closed');
        await page.click('#as-open');
        await until(() => document.querySelectorAll('#as-noticed .awo-go').length === 3);
        await page.waitForTimeout(400);
        await both('watch-390-start');
        await page.click('#as-noticed .awo-go:first-child');
        await visible(page, SIDE + ' .apl [data-k="go"]:not(:disabled)');
        await both('watch-390-observation');
        const inner = await page.evaluate(() => { const l = document.getElementById('as-log'); return l.scrollWidth - l.clientWidth; });
        step('watch: phone: no sideways scroll, large buttons, on every view', !bad390.length && inner <= 0, JSON.stringify({ bad390, inner }));
        await page.click('#as-close');

        // ── English ──
        await desk();
        await page.evaluate(() => window.api.post('/api/settings/language', { language: 'en' }));
        await go('/approvals?tab=observations');
        await visible(page, '#apv-olist .awo');
        const enPage = await text('.main');
        await go('/settings/ki-assistent');
        await visible(page, '#as-w-areas li:nth-child(6)');
        const setPage = await page.evaluate(() => document.querySelector('.main').innerText);
        step('watch: English, no key shown', /Observations \(3\)/.test(enPage) && /Stop telling me/.test(enPage) && !/assistant\.ui/.test(enPage + setPage), (enPage + setPage).replace(/\s+/g, ' ').slice(0, 700));
        step('watch: no script error on any page', !errors.length, errors.slice(0, 4).join(' | '));
      } catch (e) {
        step('watch: scenario ran to its end', false, String(e).slice(0, 500));
        await shot(page, 'crash-assistant-watch', false);
      } finally {
        await context.close();
        await app.stop();
      }
    },
  };
};
