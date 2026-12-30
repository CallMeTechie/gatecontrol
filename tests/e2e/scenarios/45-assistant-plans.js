'use strict';

// KI-Assistent, step 2: plans in the sidebar, the page „Freigaben“ (/approvals)
// and the settings of the plans (public/js/assistant-plan.js,
// assistant-approvals.js, settings-assistant.js; contract
// docs/feature-ki-assistent-plaene.md). Against the stand-in
// (assistant-plans-mock.js): approving whole and in part, progress, stopping,
// undoing, a step that fails, „Anders, bitte …“, laying out again; typed text
// and links never approve; a double click approves once; a changed plan is read
// again; a hostile plan stays text; another login confirms with passkey, code
// or password; page changes and reloads in between; phone; emergency stop;
// without plans everything is as in step 1. localhost instead of an address:
// passkeys need a host name.

const { startApp } = require('../assistant-app');

module.exports = (ctx) => {
  const { step, shot, visible } = ctx;

  return {
    async assistantplans(first) {
      const app = await startApp('localhost');
      step('plans: the app with the stand-in is up', app.up, app.up ? '' : app.log());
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
      const mock = async (body) => (await fetch(B + '/__assistant', { method: 'POST', body: JSON.stringify(body || {}) })).json();
      const plans = async (body) => (await mock({ plans: body || {} })).plans;
      const until = (p, fn, arg, ms = 9000) => p.waitForFunction(fn, arg, { timeout: ms }).then(() => true).catch(() => false);
      const count = (p, sel) => p.locator(sel).count();
      const overflow = (p) => p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      const theme = (p, m) => p.evaluate((x) => { localStorage.setItem('gc-theme-mode', x); document.documentElement.setAttribute('data-theme', x); }, m).then(() => p.waitForTimeout(500));
      const both = async (p, name, full = false) => { await shot(p, name + '-light', full); await theme(p, 'dark'); await shot(p, name + '-dark', full); await theme(p, 'light'); };
      const go = async (p, u) => { await p.goto('about:blank'); await p.goto(B + u); };
      const LAST = '#as-log .as-run:last-of-type .apl:last-of-type ';
      const planState = (p, state, sel = '#as-log .apl') => until(p, ([s, q]) => { const c = [...document.querySelectorAll(q)].pop(); return !!c && c.dataset.state === s; }, [state, sel]);
      const ask = async (p, text) => { await p.fill('#as-q', text); await p.press('#as-q', 'Enter'); };
      const propose = async (of, text) => { await mock({ next: { steps: ['DNS-Filter von „Zuhause“', 'Routen'], ms: 40, plan: of, answer: { blocks: [{ type: 'p', spans: [{ text: 'So würde ich es machen:' }] }], targets: [], sources: [], text: 'So würde ich es machen:', truncated: false } } }); await ask(page, text || 'Sperr die Seite und nimm die Route vom Netz.'); return planState(page, 'open'); };
      const press = (p, key, sel = LAST) => p.click(sel + '[data-k="' + key + '"]');
      const login = async (p) => {
        await p.goto(B + '/login');
        await p.fill('input[name="username"]', process.env.GC_ADMIN_USER || 'e2e_admin');
        await p.fill('input[name="password"]', process.env.GC_ADMIN_PASSWORD || 'E2eTest!Pass123');
        await Promise.all([p.waitForNavigation(), p.click('button[type="submit"]')]);
      };
      try {
        await login(page);
        await page.evaluate(() => window.api.post('/api/settings/language', { language: 'de' }));

        // ── A server without plans: everything as in step 1 ──
        await go(page, '/dashboard');
        await page.click('#as-open');
        await visible(page, '.as-sugb');
        const old = await page.evaluate(() => ({ nav: document.querySelectorAll('a[href="/approvals"]').length, title: document.querySelector('.as-hello').textContent }));
        await go(page, '/settings/ki-assistent');
        await visible(page, '#as-s-areas li:nth-child(2)');
        const oldSet = await page.evaluate(() => [...document.querySelectorAll('[data-as-plans]')].every((n) => n.hidden) && document.getElementById('st-savebar').hidden);
        await go(page, '/approvals');
        const oldPage = await until(page, () => /kennt noch keine Pläne/.test(document.getElementById('apv-hint').textContent));
        step('plans: a server without plans → no menu entry, the start of step 1, no new settings, the page says so, nothing asked', old.nav === 0 && /wissen/.test(old.title) && oldSet && oldPage && !(await mock({})).calls.some((c) => /\/plans/.test(c)), JSON.stringify({ old, oldSet, oldPage }));

        // ── A plan in the sidebar ──
        await mock({ reset: true, set: { plansOn: true } });
        await go(page, '/dashboard');
        await visible(page, '.as-sugb');
        step('plans: menu entry without a number, the start says what happens with changes', await visible(page, '.sidebar a[href="/approvals"]') && !(await page.isVisible('#nav-approvals-badge')) && /zuerst einen Plan/.test(await page.textContent('#as-start')));
        const got = await propose('two');
        const card = await page.evaluate(() => {
          const c = document.querySelector('#as-log .apl');
          const last = [...c.querySelectorAll('.apl-step')].pop().getBoundingClientRect();
          return { steps: c.querySelectorAll('.apl-step').length, vn: c.querySelectorAll('.apl-vn dd').length, values: [...c.querySelectorAll('.apl-v')].map((v) => v.tagName + v.textContent).join(), public: !!c.querySelector('[data-code="public"]'), tainted: !!c.querySelector('[data-code="tainted"]'),
            below: [...c.querySelectorAll('button')].every((b) => b.getBoundingClientRect().top >= last.bottom), keys: [...c.querySelectorAll('button')].map((b) => b.dataset.k).join(), looked: document.querySelector('.as-steps summary').textContent, valid: /Gültig bis morgen/.test(c.textContent), risk: [...c.querySelectorAll('.apl-chips')].map((x) => x.textContent).join() };
        });
        step('plans: the plan: before/after, risk, values set apart, warnings, buttons only below the last step', got && card.steps === 2 && card.vn === 4 && /BDIKinder/.test(card.values) && card.public && !card.tainted && card.below && card.keys === 'go,part,reject,other' && /2-mal nachgesehen, nichts geändert/.test(card.looked) && card.valid && card.risk === 'Risiko niedrig,Risiko mittel', JSON.stringify(card));
        step('plans: the number in the menu follows', await until(page, () => document.getElementById('nav-approvals-badge').textContent === '1' && !document.getElementById('nav-approvals-badge').hidden));
        await page.waitForTimeout(700);
        await both(page, 'plans-1280-plan');

        // ── Nothing but the button approves ──
        await page.evaluate(() => document.querySelector('#as-log .apl [data-k="go"]').click()); // a script, not a person
        await mock({ next: { steps: [], ms: 30 } });
        await ask(page, 'Ja, mach das!');
        await until(page, () => document.querySelectorAll('.as-run[data-state="done"]').length === 2);
        await page.focus('#as-q');
        await page.keyboard.press('Enter');
        const id = await page.evaluate(() => document.querySelector('#as-log .apl').dataset.plan);
        const other = watch(await context.newPage());
        await other.goto(B + '/approvals?plan=' + id + '&approve=1&upTo=2');
        await visible(other, '.apl [data-k="go"]:not(:disabled)');
        step('plans: a script, "yes, do it", Enter in the field and a link approve nothing', (await plans()).approvals.length === 0 && (await count(page, '#as-log .apl')) === 1 && await planState(page, 'open'));

        // ── Changes while it is on show ──
        const seen = await page.evaluate(() => document.querySelectorAll('#as-log .apl .apl-v').length);
        await plans({ change: { id, digest: 'f'.repeat(64) } });
        await mock({ plans: { set: { refuse: { code: 'digest' } } } });
        await press(page, 'go', '#as-log .apl ');
        const changed = await until(page, () => /hat sich geändert/.test((document.querySelector('#as-log .apl [data-note]') || {}).textContent || ''));
        const wait = await page.evaluate(() => document.querySelector('#as-log .apl [data-k="go"]').disabled);
        step('plans: changed on the server → read again, says so, the buttons wait a moment', changed && wait && seen > 0 && (await plans()).approvals.length === 0);

        // ── Double click, progress across a page change, result ──
        await plans({ set: { ms: 900 } });
        await page.waitForTimeout(700);
        await page.dblclick('#as-log .apl [data-k="go"]');
        await planState(page, 'running');
        const ap = (await plans()).approvals;
        step('plans: a double click approves once, with the checksum of the plan on show', ap.length === 1 && ap[0].upTo === 2 && ap[0].digest === 'f'.repeat(64), JSON.stringify(ap));
        const inOther = await planState(other, 'running', '.apv .apl');
        await shot(page, 'plans-1280-running', false);
        await page.click('.sidebar a[href="/certificates"]');
        await page.waitForURL('**/certificates');
        const goesOn = await planState(page, 'running');
        await page.reload();
        const end = await planState(page, 'done');
        step('plans: it runs on across a page change and a reload, live in a second tab', inOther && goesOn && end && await planState(other, 'done', '.apv .apl'));
        const result = await page.evaluate(() => { const c = document.querySelector('#as-log .apl'); return { ok: c.querySelectorAll('.apl-step[data-state="ok"]').length, text: c.querySelector('.apl-foot').textContent, live: document.getElementById('as-live').textContent, k: [...c.querySelectorAll('button')].map((b) => b.dataset.k).join() }; });
        step('plans: the result: both steps checked, who approved, "undo"', result.ok === 2 && /erledigt und geprüft/.test(result.text) && /freigegeben von Alex Muster/.test(result.text) && result.k === 'undo', JSON.stringify(result));
        step('plans: the end is said for the screen reader', /erledigt und geprüft/.test(result.live), result.live);
        await page.evaluate(() => { const l = document.getElementById('as-log'); l.scrollTop = 0; });
        await both(page, 'plans-1280-done');
        await other.close();
        await plans({ set: { ms: 150 } });
        await press(page, 'undo', '#as-log .apl ');
        step('plans: undo', await until(page, () => /Rückgängig gemacht und geprüft/.test(document.querySelector('#as-log .apl').textContent) && document.querySelectorAll('#as-log .apl-step[data-state="undone"]').length === 2));

        // ── Only the first steps, then the rest ──
        await page.click('#as-new');
        await propose('two');
        await press(page, 'part');
        await planState(page, 'done');
        const part = await page.evaluate(() => { const c = document.querySelector('#as-log .apl'); return { s: [...c.querySelectorAll('.apl-step')].map((x) => x.dataset.state).join(), go: c.querySelector('[data-k="go"]').textContent, focus: document.activeElement.dataset.k || document.activeElement.className }; });
        step('plans: only step 1 → the rest waits and can be approved on its own; the focus does not jump onto that button', part.s === 'ok,waiting' && part.go === 'Schritt 2 auch ausführen' && part.focus === 'apl', JSON.stringify(part));
        await press(page, 'go');
        step('plans: … and runs', await until(page, () => document.querySelectorAll('#as-log .apl-step[data-state="ok"]').length === 2) && (await plans()).approvals.length === 3);

        // ── Stop after this step ──
        await page.click('#as-new');
        await propose('five');
        await press(page, 'parts');
        const offered = await page.evaluate(() => [...document.querySelectorAll('#as-log .apl-parts button')].map((b) => b.textContent).join('|'));
        step('plans: five steps: the earlier places to stop at', offered === 'Nur Schritt 1|Nur Schritt 1 bis 2|Nur Schritt 1 bis 3|Nur Schritt 1 bis 4', offered);
        await plans({ set: { ms: 700 } });
        await press(page, 'go');
        await press(page, 'stop');
        const stopping = await until(page, () => { const b = document.querySelector('#as-log .apl [data-k="stop"]'); return !!b && b.disabled && /Hält/.test(b.textContent); });
        await planState(page, 'done');
        step('plans: "stop after this step" lets the running one end, the rest waits', stopping && await page.evaluate(() => [...document.querySelectorAll('#as-log .apl-step')].map((x) => x.dataset.state).join() === 'ok,waiting,waiting,waiting,waiting'));
        await plans({ set: { ms: 100 } });

        // ── A step fails, a new plan from the rest ──
        await page.click('#as-new');
        await propose('fails');
        await press(page, 'go');
        await planState(page, 'failed');
        const failed = await page.evaluate(() => { const c = document.querySelector('#as-log .apl'); return { s: [...c.querySelectorAll('.apl-step')].map((x) => x.dataset.state).join(), t: c.querySelector('.apl-foot').textContent }; });
        step('plans: a failed step: why, what helps, the rest did not run', failed.s === 'ok,failed,skipped' && /DNS-Eintrag zeigt nicht hierher/.test(failed.t) && /Das hilft: Prüfe/.test(failed.t), JSON.stringify(failed));
        await page.waitForTimeout(700);
        await both(page, 'plans-1280-failed');
        await page.dblclick('#as-log .apl [data-k="renew"]');
        const chain = await until(page, () => document.querySelectorAll('#as-log .apl').length === 2);
        await page.waitForTimeout(300);
        const n = (await plans()).approvals.length;
        await page.reload();
        step('plans: "make a new plan": it stands below, the double click does not approve it, still there after a reload', chain && n === 5 && await until(page, () => { const c = [...document.querySelectorAll('#as-log .apl')]; return c.length === 2 && c[1].dataset.state === 'open' && c[1].querySelectorAll('.apl-step').length === 2 && !c[0].querySelector('[data-k="renew"]'); }), String(n));

        // ── Reject, "do it differently" ──
        await press(page, 'reject');
        step('plans: rejected, nothing changed', await planState(page, 'rejected') && /Es wurde nichts geändert/.test(await page.textContent(LAST + '.apl-foot')));
        await page.click('#as-new');
        await propose('two');
        await press(page, 'other');
        const asks = await page.evaluate(() => document.activeElement.id === 'as-q' && /Was soll anders sein/.test(document.querySelector('#as-log .apl').textContent) && !document.querySelector('#as-log .apl [data-k="go"]'));
        await propose('one', 'Nur die Sperre, bitte.');
        step('plans: "do it differently" is the next question; the new plan replaces the old one', asks && await until(page, () => [...document.querySelectorAll('#as-log .apl')].map((c) => c.dataset.state).join() === 'replaced,open'));

        // ── Refused, answer lost ──
        await plans({ set: { refuse: { code: 'daily_limit' } } });
        await press(page, 'go');
        step('plans: refused → says why, with the way to the settings', await visible(page, LAST + '[data-note="daily_limit"] a[href="/settings/ki-assistent"]'));
        await plans({ set: { drop: true, ms: 500 } });
        await press(page, 'go');
        step('plans: the answer got lost → what holds is on show, no error, approved once', await planState(page, 'running') && (await count(page, LAST + '[data-note]')) === 0 && await planState(page, 'done') && (await plans()).approvals.length === 6);

        // ── A target the AI picked, a step without its proof, a plan that would replace another one ──
        await page.click('#as-new');
        await propose('picked', 'Räum bitte mal auf.');
        step('plans: a target the person did not name says so, with the large note', await page.evaluate(() => !!document.querySelector('#as-log .apl [data-code="target_not_named"]') && !!document.querySelector('#as-log .apl [data-code="tainted"]')));
        await press(page, 'reject');
        await planState(page, 'rejected');
        await propose('pending', 'Dann das Zertifikat.');
        await page.click('#as-log .as-run:first-of-type [data-k="renew"]');
        await page.click('.gcd-dialog .gcd-cancel');
        const asked = await planState(page, 'open') && (await count(page, '#as-log .apl')) === 2;
        await press(page, 'go');
        await planState(page, 'done');
        const pend = await page.evaluate(() => { const c = [...document.querySelectorAll('#as-log .apl')].pop(); return { note: c.querySelector('[data-end]').dataset.tone, head: c.querySelector('.apl-head .apl-chip').dataset.tone, step: c.querySelector('[data-n="2"] .apl-chips').textContent, first: c.querySelector('[data-n="1"] .apl-no').dataset.tone, title: c.querySelector('[data-end] b').textContent }; });
        step('plans: a step whose proof is still to come is neutral, never a full success', pend.note === '' && pend.head === '' && /Bestätigung steht noch aus/.test(pend.step) && pend.first === 'good' && /steht noch aus/.test(pend.title), JSON.stringify(pend));
        await page.click('#as-new');
        await propose('one', 'Erst dies.');
        await press(page, 'reject');
        await planState(page, 'rejected');
        await propose('two', 'Und dann das.');
        await page.click('#as-log .as-run:first-of-type [data-k="renew"]');
        await page.click('.gcd-dialog .gcd-ok');
        step('plans: laying one out again while another waits asks first; "no" changes nothing, "replace" replaces', asked && await until(page, () => [...document.querySelectorAll('#as-log .apl')].map((c) => c.dataset.state).join() === 'rejected,open,replaced'));
        await page.click('#as-log .as-run:first-of-type [data-k="reject"]');
        await until(page, () => !document.querySelector('#as-log .apl[data-state="open"]'));

        // ── A plan opened again: the second click of a double click never lands on its button ──
        await page.click('#as-new');
        await propose('one', 'Ungelesen, bitte.');
        const reopen = async () => {
          await page.click('#as-new');
          await page.click('#as-start .as-links button:first-of-type');
          await page.click('.as-histb:has-text("Ungelesen, bitte.")');
        };
        await reopen();
        await visible(page, LAST + '[data-k="go"]:not(:disabled)');
        await page.waitForTimeout(700);
        const spot = await page.locator(LAST + '[data-k="go"]').boundingBox();
        const until0 = (await plans()).approvals.length;
        await reopen();
        await visible(page, LAST + '[data-k="go"]');
        await page.mouse.click(spot.x + spot.width / 2, spot.y + spot.height / 2);
        await page.waitForTimeout(400);
        const unread = (await plans()).approvals.length - until0;
        await page.waitForTimeout(500);
        step('plans: opened again, its buttons wait a moment: a double click on the entry approves nothing unread', unread === 0 && await visible(page, LAST + '[data-k="go"]:not(:disabled)'), String(unread));
        await press(page, 'other');
        await visible(page, LAST + '[data-k="back"]');
        await page.click(LAST + '[data-k="back"]');
        step('plans: … nor a double click on "back to the plan"', await page.evaluate((q) => document.querySelector(q + '[data-k="go"]').disabled, LAST));
        await press(page, 'reject');
        await planState(page, 'rejected');

        // ── A hostile plan stays text ──
        await page.click('#as-new');
        await propose('hostile');
        const evil = await page.evaluate(() => { const c = document.querySelector('#as-log .apl'); const v = c.querySelector('.apl-t .apl-v'); const l = document.getElementById('as-log'); return { hacked: !!window.__hacked, el: c.querySelectorAll('img, script, iframe').length, text: v.childNodes.length === 1 && v.firstChild.nodeType === 3 && v.textContent.includes('<script>'), ai: /hat der Assistent vorgeschlagen/.test(c.querySelector('[data-code="assistant_value"]').textContent), wide: l.scrollWidth - l.clientWidth }; });
        step('plans: a device name with HTML is one text node, set apart; values of the AI are marked; long words wrap', !evil.hacked && evil.el === 0 && evil.text && evil.ai && evil.wide <= 0, JSON.stringify(evil));
        await press(page, 'reject');
        await planState(page, 'rejected');

        // ── „Freigaben“: another login confirms ──
        await plans({ make: { of: 'one', by: 'Kim Muster' } });
        const target = (await plans({ make: { of: 'two', by: 'Kim Muster' } })).id;
        await go(page, '/approvals?plan=' + target);
        const list = await until(page, (x) => { const c = document.querySelectorAll('#apv-list .apl'); return c.length === 2 && c[0].dataset.plan === x && document.activeElement === c[0]; }, target);
        step('plans: /approvals?plan= shows that plan first, with the focus, and who asked', list && /Angefragt von Kim Muster, heute/.test(await page.textContent('#apv-list .apl-meta')) && /^Offen \(2\)$/.test(await page.textContent('#apv-t-open')));
        await page.click('#as-close');
        await page.waitForTimeout(700);
        await both(page, 'plans-1280-approvals');
        const TOP = '#apv-list li:first-child .apl ';
        const before = (await plans()).approvals.length;
        await press(page, 'go', TOP);
        await visible(page, '.apl-confirm input[type="password"]');
        await page.waitForTimeout(400);
        await shot(page, 'plans-1280-confirm-password', false);
        await page.keyboard.press('Escape');
        step('plans: another login: asks who it is; cancelled → nothing sent, the plan still waits', (await count(page, '.apl-confirm')) === 0 && (await plans()).approvals.length === before && await visible(page, TOP + '[data-k="go"]:not(:disabled)'));
        await press(page, 'go', TOP);
        await page.fill('.apl-confirm input', 'falsch');
        await page.keyboard.press('Enter');
        const wrong = await until(page, () => { const e = document.querySelector('.apl-confirm [role=alert]'); return !!e && !e.hidden && /nicht geklappt/.test(e.textContent) && !document.querySelector('.apl-confirm .gcd-ok').disabled && document.querySelector('.apl-confirm input').value === ''; });
        await page.fill('.apl-confirm input', 'richtig');
        await page.dblclick('.apl-confirm .gcd-ok');
        const ran = await planState(page, 'done', '#apv-list li:first-child .apl');
        step('plans: a wrong password asks again, the right one runs it once', wrong && ran && (await plans()).approvals.length === before + 1);
        step('plans: decided here, it stays where it is; the numbers follow', (await count(page, '#apv-list .apl')) === 2 && await until(page, () => document.getElementById('apv-t-open').textContent === 'Offen (1)' && document.getElementById('nav-approvals-badge').textContent === '1'));
        await plans({ set: { method: 'totp' } });
        await press(page, 'undo', TOP);
        await page.fill('.apl-confirm input[inputmode="numeric"]', '123 456');
        await page.click('.apl-confirm .gcd-ok');
        step('plans: undo with the code of the 2FA app', await until(page, () => /Rückgängig gemacht/.test(document.querySelector('#apv-list li:first-child .apl').textContent)));

        // passkey, by the browser's virtual authenticator
        const cdp = await context.newCDPSession(page);
        await cdp.send('WebAuthn.enable', { enableUI: false });
        const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
        const { privateKey } = require('node:crypto').generateKeyPairSync('ec', { namedCurve: 'P-256' });
        const cred = Buffer.from('e2e-credential-1');
        await cdp.send('WebAuthn.addCredential', { authenticatorId, credential: { credentialId: cred.toString('base64'), isResidentCredential: true, rpId: 'localhost', privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'), userHandle: Buffer.from('1').toString('base64'), signCount: 0 } });
        await plans({ set: { method: 'passkey', credential: cred.toString('base64url'), tries: 0 } });
        const SECOND = '#apv-list li:nth-child(2) .apl ';
        await press(page, 'go', SECOND);
        await visible(page, '.apl-confirm .gcd-ok:not(:disabled)');
        await page.click('.apl-confirm .gcd-ok');
        step('plans: approved with a passkey', await planState(page, 'done', '#apv-list li:nth-child(2) .apl') && (await plans()).confirmed.join() === 'approve,undo,approve', (await plans()).confirmed.join());

        // another one is running
        await plans({ set: { method: 'password', ms: 1500 }, make: { of: 'one', by: 'Kim Muster' } });
        await until(page, () => document.querySelectorAll('#apv-list .apl').length === 3);
        await press(page, 'undo', SECOND); // takes 1.5 s
        await page.fill('.apl-confirm input', 'richtig');
        await page.click('.apl-confirm .gcd-ok');
        await planState(page, 'running', '#apv-list li:nth-child(2) .apl');
        const THIRD = '#apv-list li:nth-child(3) .apl ';
        await press(page, 'go', THIRD);
        await page.fill('.apl-confirm input', 'richtig');
        await page.click('.apl-confirm .gcd-ok');
        step('plans: another plan is running → says so and leads there; nothing begun', await visible(page, THIRD + '[data-note="other_running"] a[href^="/approvals?plan=plan_"]') && await planState(page, 'open', '#apv-list li:nth-child(3) .apl'));
        await planState(page, 'done', '#apv-list li:nth-child(2) .apl');
        await plans({ set: { ms: 150 } });

        // locked after too many tries
        const lock = (await plans({ make: { of: 'one', by: 'Kim Muster' }, set: { method: 'password', tries: 5 } })).id;
        step('plans: a plan that comes in while the page is open is added at the end', await until(page, (x) => { const c = document.querySelectorAll('#apv-list .apl'); return c.length === 4 && c[3].dataset.plan === x; }, lock));
        await press(page, 'go', '#apv-list li:nth-child(4) .apl ');
        step('plans: too many tries → says so, no field', await until(page, () => { const e = document.querySelector('.apl-confirm [role=alert]'); return !!e && /zehn Minuten/.test(e.textContent) && !document.querySelector('.apl-confirm input') && document.querySelector('.apl-confirm .gcd-ok').disabled; }));
        await page.keyboard.press('Escape');
        await plans({ set: { tries: 0, unavailable: { methods: { none: true } } } });
        await press(page, 'go', '#apv-list li:nth-child(4) .apl ');
        step('plans: an account with nothing to confirm with is told what to do', await until(page, () => { const e = document.querySelector('.apl-confirm [role=alert]'); return !!e && /Passkey/.test(e.textContent) && document.querySelector('.apl-confirm .gcd-ok').disabled; }));
        await page.keyboard.press('Escape');
        await plans({ set: { unavailable: { methods: { none: true, held: true, waiting: new Date(Date.now() + 3600000).toISOString() }, error: 'Du hast eben deinen letzten Passkey entfernt. Das Passwort allein genügt hier erst wieder ab 18:00.' } } });
        await press(page, 'go', '#apv-list li:nth-child(4) .apl ');
        const none = await until(page, () => { const c = document.querySelector('.apl-confirm'); const e = c && c.querySelector('[role=alert]'); return !!e && /letzten Passkey entfernt.*wieder ab 18:00/.test(e.textContent) && !c.querySelector('input') && c.querySelector('.gcd-ok').disabled; });
        await page.keyboard.press('Escape');
        await plans({ set: { unavailable: false, methods: { waiting: new Date(Date.now() + 3600000).toISOString() } } });
        await press(page, 'go', '#apv-list li:nth-child(4) .apl ');
        const soon = await until(page, () => { const c = document.querySelector('.apl-confirm'); return !!c && /zählt hier erst ab (heute|morgen)/.test((c.querySelector('[data-waiting]') || {}).textContent || '') && !!c.querySelector('input[type=password]') && !c.querySelector('.gcd-ok').disabled; });
        await plans({ set: { why: { code: 'confirm_failed', reason: 'unavailable', error: 'Das Firmenverzeichnis ist gerade nicht erreichbar.' } } });
        await page.fill('.apl-confirm input', 'egal');
        await page.click('.apl-confirm .gcd-ok');
        const why = await until(page, () => /Firmenverzeichnis/.test(document.querySelector('.apl-confirm [role=alert]').textContent) && !document.querySelector('.apl-confirm .gcd-ok').disabled);
        await plans({ set: { why: { code: 'confirm_unavailable', methods: { held: true }, error: 'Eben entfernt, wieder ab 18:00.' } } });
        await page.fill('.apl-confirm input', 'egal');
        await page.click('.apl-confirm .gcd-ok');
        const late = await until(page, () => /wieder ab 18:00/.test(document.querySelector('.apl-confirm [role=alert]').textContent) && !document.querySelector('.apl-confirm input') && document.querySelector('.apl-confirm .gcd-ok').disabled);
        await page.keyboard.press('Escape');
        step('plans: nothing to confirm with, a factor that is too new, the server\'s reason: all say so', none && soon && why && late, JSON.stringify({ none, soon, why, late }));
        await plans({ set: { methods: {}, why: null, tries: 0 } });

        // somebody else was faster
        await plans({ change: { id: lock, state: 'rejected', lastSeq: 40, decision: { kind: 'rejected', by: 'Robin Beispiel', at: new Date().toISOString(), via: 'notification' } } });
        await press(page, 'reject', '#apv-list li:nth-child(4) .apl ');
        step('plans: somebody was faster → the card says who, no button left to decide', await until(page, () => { const c = document.querySelector('#apv-list li:nth-child(4) .apl'); return /Abgelehnt von Robin Beispiel/.test(c.textContent) && !c.querySelector('[data-k="go"], [data-note]'); }));

        // ── Done, expired ──
        await page.click('#apv-t-done');
        await visible(page, '.apv-more');
        await page.focus('.apv-more summary');
        await page.keyboard.press('Enter');
        step('plans: "done": lines that open by keyboard, with the whole plan', await visible(page, '.apv-more[open] .apl .apl-step') && !(await page.evaluate(() => location.search)));
        await both(page, 'plans-1280-approvals-done');
        await plans({ make: { of: 'one', by: 'Kim Muster', mins: 0.02 } });
        await page.click('#apv-t-open');
        const expired = await planState(page, 'expired', '#apv-list li:first-child .apl');
        await page.click('#apv-t-expired');
        await visible(page, '#apv-list .apl[data-state="expired"]');
        await shot(page, 'plans-1280-approvals-expired', false);
        await press(page, 'renew', '#apv-list .apl ');
        step('plans: nobody decided → expired by itself; laid out again it is open and has the focus', expired && await until(page, () => { const c = document.querySelector('#apv-list .apl'); return document.getElementById('apv-t-open').getAttribute('aria-pressed') === 'true' && c.dataset.state === 'open' && document.activeElement === c; }));

        // ── Phone ──
        await page.setViewportSize({ width: 390, height: 844 });
        const mobile = (await plans({ make: { of: 'five', by: 'Kim Muster' } })).id;
        await go(page, '/approvals?plan=' + mobile);
        await visible(page, TOP + '[data-k="go"]:not(:disabled)');
        await both(page, 'plans-390-approvals', true);
        const small = await page.evaluate(() => [...document.querySelectorAll('#apv button')].filter((b) => b.offsetParent && b.getBoundingClientRect().height < 42).map((b) => b.textContent));
        await press(page, 'go', TOP);
        await visible(page, '.apl-confirm input');
        await page.waitForTimeout(400);
        await shot(page, 'plans-390-confirm', false);
        await page.fill('.apl-confirm input', 'richtig');
        await page.click('.apl-confirm .gcd-ok');
        const wide = await overflow(page);
        const phoneRan = await planState(page, 'failed', '#apv-list li:first-child .apl');
        step('plans: phone: no sideways scroll, large buttons, confirmed and run', wide <= 0 && !small.length && phoneRan, JSON.stringify({ wide, small, phoneRan }));
        await page.click('#as-open');
        await page.click('#as-new');
        await propose('two');
        await page.waitForTimeout(700);
        await both(page, 'plans-390-sidebar');
        await page.evaluate(() => { const l = document.getElementById('as-log'); l.scrollTop = l.scrollHeight; });
        await shot(page, 'plans-390-sidebar-end-light', false);
        await press(page, 'go');
        step('plans: phone: the sidebar', await planState(page, 'done') && await page.evaluate(() => { const l = document.getElementById('as-log'); return l.scrollWidth <= l.clientWidth; }));
        await page.click('#as-close');

        // ── Settings ──
        await page.setViewportSize({ width: 1280, height: 900 });
        await go(page, '/settings/ki-assistent');
        await visible(page, '#as-s-plans li:nth-child(7)');
        const set = await page.evaluate(() => ({ modes: [...document.querySelectorAll('#as-s-plans li:first-child button')].map((b) => b.textContent).join(), locked: document.querySelectorAll('#as-s-locked li').length, day: document.getElementById('as-plan-day').value, hours: [...document.getElementById('as-plan-hours').options].map((o) => o.textContent).join(), bar: document.getElementById('st-savebar').hidden, auto: /selbstständig/i.test(document.getElementById('as-s').textContent) }));
        step('plans: settings: off / ask per area, locked ones, limits; no "on its own"', set.modes === 'Aus,Fragen' && set.locked === 6 && set.day === '10' && set.hours === '1 Stunde,12 Stunden,24 Stunden' && set.bar && !set.auto, JSON.stringify(set));
        await both(page, 'plans-1280-settings', true);
        await page.click('#as-plan-zigbee-off');
        const off = await until(page, () => document.getElementById('as-plan-zigbee-off').getAttribute('aria-pressed') === 'true' && document.activeElement.id === 'as-plan-zigbee-off');
        await page.click('#as-s-plans-off');
        const all = await until(page, () => [...document.querySelectorAll('#as-s-plans [data-mode="off"]')].every((b) => b.getAttribute('aria-pressed') === 'true'));
        await page.click('#as-s-plans-ask');
        step('plans: settings: one area, all off, all on "ask"; at once, the focus stays', off && all && await until(page, () => [...document.querySelectorAll('#as-s-plans [data-mode="ask"]')].every((b) => b.getAttribute('aria-pressed') === 'true')));
        await page.fill('#as-plan-day', '60');
        await page.click('#st-save');
        const range = await visible(page, '#as-plan-day-err');
        await page.fill('#as-plan-day', '15');
        await page.selectOption('#as-plan-hours', '12');
        await page.click('#st-save');
        step('plans: settings: the limits are fields of the save bar, out of range says so', range && await until(page, () => document.getElementById('st-savebar').hidden && /von 15/.test(document.getElementById('as-plan-day-hint').textContent)));
        await page.click('#as-s-plan-push');
        const push = await until(page, () => document.getElementById('as-s-plan-push').getAttribute('aria-checked') === 'false');
        const waiting = (await plans({ make: { of: 'one' } })).id;
        await plans({ set: { calledOff: 1, planned: [{ planId: waiting, gateway: 'Zuhause', to: 25, at: new Date(Date.now() + 3600000).toISOString() }] } });
        await page.click('#as-s-stop-all');
        const left = await until(page, () => /nicht absagen.*Zuhause.*Zigbee-Kanal 25/.test((document.getElementById('as-s-planned') || {}).textContent || '') && /1 vorgemerkter Kanalwechsel/.test(document.getElementById('as-s-stop').textContent));
        step('plans: the emergency stop says loudly what it could not call off', left);
        const quiet = (await count(page, '#as-s-sending')) === 0;
        await plans({ set: { planned: [], sending: [{ planId: waiting, gateway: 'Zuhause', to: 25 }] } });
        await page.click('#as-s-plan-push'); // reads them again
        const sending = await until(page, () => /läuft gerade und lässt sich nicht mehr aufhalten.*Zuhause.*Kanal 25/.test((document.getElementById('as-s-sending') || {}).textContent || ''));
        await plans({ set: { sending: [] } });
        step('plans: … and what is being sent this moment; the note goes by itself afterwards', quiet && sending && await until(page, () => !document.getElementById('as-s-sending')));
        await page.focus('#as-s-resume');
        const stopped = await until(page, () => /sind gestoppt/.test(document.getElementById('as-s-stop').textContent) && /Gestoppt von Alex Muster/.test(document.getElementById('as-s-stop').textContent) && document.activeElement.id === 'as-s-resume');
        await page.waitForTimeout(300);
        await shot(page, 'plans-1280-settings-stopped-light', false);
        step('plans: emergency stop at once, without a question: open plans are cancelled', push && stopped && (await plans()).list.find((p) => p.id === waiting).state === 'canceled');
        await plans({ set: { planned: [], calledOff: 0 } });
        await go(page, '/approvals');
        step('plans: … the page „Freigaben“ says so', await until(page, () => /Not-Aus ist an/.test(document.getElementById('apv-hint').textContent)));
        await go(page, '/settings/ki-assistent');
        await page.click('#as-s-resume');
        await page.fill('.apl-confirm input', 'richtig');
        await page.click('.apl-confirm .gcd-ok');
        step('plans: allowing changes again asks who it is', await visible(page, '#as-s-stop-all') && (await plans()).confirmed.pop() === 'resume');
        await page.setViewportSize({ width: 390, height: 844 });
        await go(page, '/settings/ki-assistent');
        await visible(page, '#as-s-plans li:nth-child(7)');
        await both(page, 'plans-390-settings', true);
        step('plans: settings on the phone without sideways scroll', (await overflow(page)) <= 0);

        // ── The assistant is off: undoing goes on, so the way there stays ──
        await page.setViewportSize({ width: 1280, height: 900 });
        await mock({ set: { settings: { enabled: false } } });
        await go(page, '/dashboard');
        const offNav = await visible(page, '.sidebar a[href="/approvals"]') && (await count(page, '#as-panel')) === 0;
        await page.click('.sidebar a[href="/approvals"]');
        await page.click('#apv-t-done');
        step('plans: the assistant is off → „Freigaben“ stays in the menu and works', offNav && await visible(page, '.apv-more') && !(await page.isVisible('#as-open')));
        // a finger is quicker than the first answer: the view chosen stays, also when the page has loaded
        let release = () => {};
        const held = new Promise((ok) => { release = ok; });
        const state = /\/api\/v1\/assistant(?:\?|$)/;
        await page.route(state, async (route) => { await held; await route.continue(); });
        await go(page, '/approvals');
        await page.click('#apv-t-done');
        const early = await visible(page, '.apv-more');
        const loaded = page.waitForResponse((r) => state.test(r.url()));
        release();
        await loaded;
        await page.unroute(state);
        // long enough for the open view to come and take the place, as it did
        await page.waitForTimeout(1000);
        step('plans: a view chosen before the page has loaded stays', early && (await page.getAttribute('#apv-t-done', 'aria-pressed')) === 'true' && (await count(page, '.apv-more')) > 0,
          JSON.stringify({ early, pressed: await page.evaluate(() => [...document.querySelectorAll('#apv-tabs [aria-pressed="true"]')].map((n) => n.id)) }));
        await mock({ set: { settings: { enabled: true } } });

        // ── English, session ended ──
        await page.setViewportSize({ width: 1280, height: 900 });
        await page.evaluate(() => window.api.post('/api/settings/language', { language: 'en' }));
        await plans({ make: { of: 'one' } });
        await go(page, '/approvals');
        await visible(page, '#apv-list .apl [data-k="go"]:not(:disabled)');
        step('plans: English, no key shown', /Approvals/.test(await page.textContent('.page-crumb')) && /^Run$/.test(await page.textContent('#apv-list [data-k="go"]')) && !/assistant\.ui/.test(await page.textContent('body .main')));
        await mock({ set: { fail: { '/plans': 401 } } });
        await press(page, 'reject', '#apv-list .apl ');
        step('plans: the session ended → says so, "sign in"', await visible(page, '[data-note="session"] a[href="/login"]'));
        await mock({ set: { fail: {} } });
        step('plans: no script error on any page', !errors.length, errors.slice(0, 4).join(' | '));
      } catch (e) {
        step('plans: scenario ran to its end', false, String(e).slice(0, 500));
        await shot(page, 'crash-assistant-plans', false);
      } finally {
        await context.close();
        await app.stop();
      }
    },
  };
};
