'use strict';

// KI-Assistent: the sidebar on every admin page and Einstellungen › KI-Assistent
// (public/js/assistant*.js, settings-assistant.js; contract docs/feature-ki-assistent.md).
// An app of its own (app-assistant.js) with a stand-in for the server side
// (assistant-mock.js), so that no provider is needed and every failure can be
// played: changing the page during a run, a second tab, cancelling, a lost
// answer, every error code, limit, no key, expired session, a hostile answer,
// members, switching off; provider / model / effort in the sidebar and in the
// settings; the page beside the sidebar at 1440, 1280, 1024 and 390 px.
// Light/dark, keyboard, no sideways scroll.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..', '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

async function startApp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-e2e-assistant-'));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const at = (...p) => path.join(dir, ...p);
  const env = { ...process.env, GC_PORT: String(port), GC_BASE_URL: base, GC_DATA_DIR: dir, GC_DB_PATH: at('gatecontrol.db'), GC_CADDY_DATA_DIR: at('caddy'), GC_BACKUP_DIR: at('backups'), GC_DNS_HOSTS_FILE: at('dns', 'peers.hosts'),
    GC_WG_CONFIG_PATH: at('wireguard', 'wg0.conf'), GC_SUPPORT_BUNDLE_DIR: at('support'), GC_SERVER_LOG: 'off' };
  fs.mkdirSync(at('dns'), { recursive: true });
  const logFile = at('app.log');
  const out = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, [path.join(ROOT, 'tests', 'e2e', 'app-assistant.js')], { cwd: ROOT, env, stdio: ['ignore', out, out] });
  let up = false;
  for (let i = 0; i < 160 && !up && child.exitCode === null; i += 1) {
    up = await fetch(base + '/login').then((r) => r.status === 200, () => false);
    if (!up) await new Promise((r) => { setTimeout(r, 250); });
  }
  return {
    up, base, dbFile: env.GC_DB_PATH, log: () => { try { return fs.readFileSync(logFile, 'utf8').slice(-1200); } catch (_) { return ''; } },
    async stop() {
      if (child.exitCode === null) { await new Promise((r) => { child.once('exit', r); child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 4000).unref(); }); }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    },
  };
}

module.exports = (ctx) => {
  const { step, shot, visible } = ctx;

  return {
    async assistant(first) {
      const app = await startApp();
      step('assistant: the app with the stand-in is up', app.up, app.up ? '' : app.log());
      if (!app.up) { await app.stop(); return; }
      const B = app.base;
      const context = await first.context().browser().newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
      const errors = [];
      const watch = (p) => {
        p.on('pageerror', (e) => errors.push('pageerror ' + String(e).slice(0, 200)));
        p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|ERR_/.test(m.text())) errors.push('console ' + m.text().slice(0, 200)); });
        return p;
      };
      const page = watch(await context.newPage());
      const mock = async (body) => (await fetch(B + '/__assistant', { method: 'POST', body: JSON.stringify(body || {}) })).json();
      const until = (p, fn, arg, ms = 9000) => p.waitForFunction(fn, arg, { timeout: ms }).then(() => true).catch(() => false);
      const isOpen = (p) => p.evaluate(() => document.documentElement.classList.contains('as-open') && getComputedStyle(document.getElementById('as-panel')).visibility === 'visible');
      const lastState = (p, state, ms) => until(p, (s) => { const r = [...document.querySelectorAll('.as-run')].pop(); return !!r && r.dataset.state === s; }, state, ms);
      const count = (p, sel) => p.locator(sel).count();
      const overflow = (p) => p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      const ask = async (p, text) => { await p.fill('#as-q', text); await p.press('#as-q', 'Enter'); };
      const fresh = async (p) => { await p.click('#as-new'); };
      const theme = (p, m) => p.evaluate((x) => { localStorage.setItem('gc-theme-mode', x); document.documentElement.setAttribute('data-theme', x); }, m).then(() => p.waitForTimeout(500)); // the colours fade
      const go = async (p, u) => { await p.goto('about:blank'); await p.goto(B + u); };
      try {
        await page.goto(B + '/login');
        await page.fill('input[name="username"]', process.env.GC_ADMIN_USER || 'e2e_admin');
        await page.fill('input[name="password"]', process.env.GC_ADMIN_PASSWORD || 'E2eTest!Pass123');
        await Promise.all([page.waitForNavigation(), page.click('button[type="submit"]')]);
        await page.evaluate(() => window.api.post('/api/settings/language', { language: 'de' }));

        // ── Off: nothing on the page, nothing asked ──
        await mock({ set: { settings: { enabled: false } } });
        await mock({});
        const before = (await mock({})).calls.length;
        await go(page, '/dashboard');
        await page.waitForTimeout(500);
        step('assistant: switched off → no button, no grip, no panel, no request', (await count(page, '#as-open, #as-grip, #as-panel')) === 0 && (await mock({})).calls.length === before);
        await mock({ reset: true });

        // ── Closed: button and grip, no request; opening, the page moves aside ──
        await go(page, '/dashboard');
        await page.waitForTimeout(500);
        step('assistant: closed → button and grip, still no request', await visible(page, '#as-open') && await visible(page, '#as-grip') && (await mock({})).calls.length === 0);
        const wide = await page.evaluate(() => document.querySelector('.main').getBoundingClientRect().width);
        await page.click('#as-grip');
        await until(page, () => document.activeElement && document.activeElement.id === 'as-q');
        await page.waitForTimeout(400);
        const beside = await page.evaluate(() => { const m = document.querySelector('.main').getBoundingClientRect(); const a = document.getElementById('as-panel').getBoundingClientRect(); return { w: m.width, gap: Math.round(a.left - m.right), rail: document.documentElement.classList.contains('as-rail') }; });
        step('assistant: the grip opens it, focus in the question field, the content moves aside', await isOpen(page) && Math.round(wide - beside.w) === 400 && beside.gap === 0 && !beside.rail, JSON.stringify(beside));
        step('assistant: example questions, state and cost are there', await until(page, () => document.querySelectorAll('.as-sugb').length === 3 && /^\s*Claude · Beispiel Mittel · Effort mittel\s*$/.test(document.getElementById('as-pill').textContent) && /3,40/.test(document.getElementById('as-cost').textContent)));

        // ── A run goes on across pages, live, without a gap ──
        await mock({ next: { ms: 700 } });
        await page.click('.as-sugb >> nth=0');
        await until(page, () => document.querySelectorAll('.as-steps li').length >= 1);
        const jumps = [];
        await page.evaluate(() => {});
        await page.addInitScript(() => {
          // every width the content had from its first paint on: a jump would show here
          window.__w = [];
          const look = () => { const m = document.querySelector('.main'); if (m) { const w = Math.round(m.getBoundingClientRect().width); if (window.__w[window.__w.length - 1] !== w) window.__w.push(w); } requestAnimationFrame(look); };
          requestAnimationFrame(look);
        });
        await page.click('.sidebar a[href="/certificates"]');
        await page.waitForURL('**/certificates');
        const running = await lastState(page, 'running', 3000);
        jumps.push(...await page.evaluate(() => window.__w));
        step('assistant: after changing the page it is open at once (no jump) and the run is still running', await isOpen(page) && running && jumps.length === 1, jumps.join(','));
        await page.click('.sidebar a[href="/users"]');
        await page.waitForURL('**/users');
        const done = await lastState(page, 'done', 12000);
        const steps = await page.evaluate(() => [...document.querySelectorAll('.as-run:last-of-type .as-steps li')].map((l) => l.dataset.state));
        step('assistant: … and ends two pages later with every step once', done && steps.join() === 'ok,ok,ok' && (await count(page, '.as-run')) === 1, steps.join());
        step('assistant: answer as blocks, target button, sources, who answered', await page.evaluate(() => {
          const a = document.querySelector('.as-a');
          return !!a.querySelector('p b') && a.querySelectorAll('ul li').length >= 4 && a.querySelector('a.as-pri').getAttribute('href') === '/gateways#gw/1/radio' && a.querySelectorAll('.as-ref').length === 2 && /Claude/.test(document.querySelector('.as-rfoot').textContent);
        }));
        step('assistant: said for the screen reader, once and in a line of its own', await page.evaluate(() => /Sehr wahrscheinlich/.test(document.getElementById('as-live').textContent) && !document.getElementById('as-log').hasAttribute('aria-live')));
        await shot(page, 'assistant-answer-light', false);
        await theme(page, 'dark');
        await shot(page, 'assistant-answer-dark', false);
        await theme(page, 'light');

        // ── Two tabs ──
        const two = watch(await context.newPage());
        await two.goto(B + '/logs');
        step('assistant: a second tab shows the same conversation', await until(two, () => document.querySelectorAll('.as-run').length === 1));
        await mock({ next: { ms: 350 } });
        await ask(page, 'Und was ist mit dem anderen Router?');
        step('assistant: a question of the first tab appears and ends in the second', await until(two, () => document.querySelectorAll('.as-run').length === 2) && await lastState(two, 'done', 9000) && await lastState(page, 'done', 9000));
        await two.click('#as-close');
        await two.waitForTimeout(400);
        await two.reload();
        await page.reload();
        step('assistant: each tab keeps its own open / closed', !(await isOpen(two)) && await isOpen(page));
        await mock({ next: { ms: 300 } });
        await ask(page, 'Dritte Frage');
        await two.reload();
        step('assistant: closed while a question runs → mark at the button, then "answer is there"', await until(two, () => document.getElementById('as-open').dataset.mark === 'run', null, 2000) && await until(two, () => document.getElementById('as-open').dataset.mark === 'done'));
        await two.click('#as-open');
        step('assistant: … opening shows the answer and clears the mark', await until(two, () => document.querySelectorAll('.as-run').length === 3 && !document.getElementById('as-open').dataset.mark) && await lastState(two, 'done'));

        // busy: another conversation of the same person is running
        await fresh(two);
        await mock({ next: { ms: 1500 } });
        await ask(page, 'Lange Frage');
        await until(page, () => document.querySelectorAll('.as-run').length === 4);
        await ask(two, 'Noch eine');
        step('assistant: a second question at the same time → says so, the text stays, shows the running one', await visible(two, '[data-notice="busy"] button') && (await two.inputValue('#as-q')) === 'Noch eine');
        await two.click('[data-notice="busy"] button');
        step('assistant: … "show"', await until(two, () => document.querySelectorAll('.as-run').length === 4));

        // ── Cancel ──
        await page.click('#as-stop');
        step('assistant: cancel ends it in both tabs, with "try again"', await lastState(page, 'canceled') && await lastState(two, 'canceled') && (await count(page, '.as-run:last-of-type .as-card button')) === 1);
        await two.close();

        // ── New conversation survives a change of the page ──
        await fresh(page);
        await page.fill('#as-q', 'Halb getippt');
        await go(page, '/peers');
        step('assistant: "new conversation" and a half-typed question survive the next page', await visible(page, '#as-start') && (await page.inputValue('#as-q')) === 'Halb getippt');
        await page.fill('#as-q', '');

        // ── A hostile answer stays text: what stands in the DOM counts, in any spelling ──
        const HOSTILE = '<img src=x onerror="window.__hacked=1"><a href="https://evil.example">klick</a> ![x](https://evil.example/p.png)<SCRIPT>window.__hacked=1</SCRIPT ><IMG SRC=x OnError=window.__hacked=1><A HREF="javascript:window.__hacked=1">x</A><scr<script>ipt>window.__hacked=1</scr</script>ipt><IFRAME srcdoc="<script>parent.__hacked=1</script>">';
        await mock({ next: { steps: ['Routen <img src=x onerror=window.__hacked=1>'], answer: {
          blocks: [{ type: 'p', spans: [{ text: HOSTILE }] },
            { type: 'html', html: '<b>nope</b>' }, { type: 'p', spans: [{ text: 'x'.repeat(400) }, { source: 9 }] }],
          targets: [{ id: 'dashboard', label: 'Böse', href: 'https://evil.example/' }, { id: 'evil', label: 'Böse', href: '/dashboard' }, { id: 'dashboard', label: 'Böse', href: '//evil.example' }, { id: 'dashboard', label: 'Zum Dashboard', href: '/dashboard' }],
          sources: [{ n: 1, kind: 'tool', title: '<b>Quelle</b>', at: '@now', target: { id: 'logs', label: 'x', href: 'javascript:alert(1)' } }], text: 'x', truncated: false } } });
        await ask(page, '<script>window.__hacked=1</script>');
        await lastState(page, 'done');
        const evil = await page.evaluate((text) => {
          const r = document.querySelector('.as-run:last-of-type');
          const p = r.querySelector('.as-a p');
          const log = document.getElementById('as-log');
          return { hacked: !!window.__hacked, elements: r.querySelectorAll('script, img, a, iframe, [href], [src], [onerror]').length, node: p.childNodes.length === 1 && p.firstChild.nodeType === Node.TEXT_NODE && p.firstChild.nodeValue === text,
            question: r.querySelector('.as-q').firstChild.nodeValue, step: r.querySelector('.as-steps li').textContent, wide: log.scrollWidth - log.clientWidth };
        }, HOSTILE);
        step('assistant: HTML, links and foreign targets of an answer are one unchanged text node, no element; endless words wrap', !evil.hacked && evil.elements === 0 && evil.node && evil.question === '<script>window.__hacked=1</script>' && evil.step.includes('<img src=x') && evil.wide <= 0, JSON.stringify(evil));

        // ── What was sent ──
        await page.click('.as-run:last-of-type .as-rfoot .asp-link >> nth=0');
        await visible(page, '.as-dlg .as-map');
        const sent = await page.evaluate(() => ({ rows: document.querySelectorAll('.as-map tbody tr').length, parts: document.querySelectorAll('.as-part').length, img: document.querySelectorAll('.as-dlg img').length, who: document.querySelector('.as-reqs').textContent, fwd: !!document.querySelector('[data-forwarding]'), not: /ohne GateControl-Konto.*Auch Gerätenamen ersetzen/.test((document.querySelector('.as-dlg [data-not-replaced]') || {}).textContent || '') }));
        step('assistant: "what was sent": table, wording, provider, model, effort', sent.rows === 5 && sent.parts === 5 && !sent.img && /Claude.*beispiel-mittel.*Effort mittel/.test(sent.who) && !sent.fwd && sent.not, JSON.stringify(sent));
        await shot(page, 'assistant-sent', false);
        await page.keyboard.press('Escape');
        step('assistant: Escape closes the dialog, the sidebar stays', (await count(page, '.as-dlg')) === 0 && await isOpen(page));

        // ── Every way a run can fail ──
        await fresh(page);
        const actions = { timeout: 'button', provider_auth: 'a[href="/settings/ki"]', provider_unavailable: 'button', refused: 'button', budget: 'a[href="/settings/ki-assistent"]', model_gone: 'button', no_private_route: 'button', server_restarted: 'button', answer_cut: 'button' };
        const failed = [];
        for (const [code, sel] of Object.entries(actions)) {
          await mock({ next: { steps: ['Nachsehen'], ms: 40, error: code } });
          await ask(page, 'Fehler ' + code);
          const ok = await until(page, ([c, s]) => { const n = document.querySelector('.as-run:last-of-type [data-error="' + c + '"]'); return !!n && !!n.querySelector('.as-acts ' + s) && n.querySelector('p').textContent.length > 10; }, [code, sel]);
          if (!ok) failed.push(code);
        }
        step('assistant: every failed run says why and offers the button that helps', !failed.length, failed.join());
        await shot(page, 'assistant-errors', false);
        const n0 = await count(page, '.as-run');
        await page.click('.as-run:last-of-type .as-card button:has-text("Noch einmal")');
        step('assistant: "try again" asks again', await until(page, (n) => document.querySelectorAll('.as-run').length === n, n0 + 1) && await lastState(page, 'done'));
        await mock({ unreadable: true });
        await page.reload();
        step('assistant: an old entry that cannot be read any more says so', await until(page, (n) => { const r = document.querySelectorAll('.as-run'); return r.length === n && /nicht mehr lesen/.test(r[n - 1].textContent) && !r[n - 1].querySelector('button'); }, n0 + 1));
        // refused before a run begins
        await mock({ next: { refuse: { status: 429, code: 'rate_limit' } } });
        await ask(page, 'Zu oft gefragt');
        step('assistant: too many questions → says so, the question stays in the field', await visible(page, '[data-notice="rate_limit"]') && (await page.inputValue('#as-q')) === 'Zu oft gefragt' && (await count(page, '.as-run')) === n0 + 1);
        await mock({ next: { refuse: { status: 402, code: 'budget' } } });
        await page.press('#as-q', 'Enter');
        step('assistant: refused by the limit although it can answer in general (limit 0, paid model) → says so with "change the limit"', await visible(page, '[data-notice="budget"] a[href="/settings/ki-assistent"]') && (await page.inputValue('#as-q')) === 'Zu oft gefragt');
        await page.fill('#as-q', '');
        // the answer to the question gets lost, the run exists
        await mock({ next: { drop: true, ms: 100 } });
        await ask(page, 'Antwort verloren');
        step('assistant: lost answer → the running run is taken up, nothing asked twice', await until(page, (n) => document.querySelectorAll('.as-run').length === n, n0 + 2) && await lastState(page, 'done') && (await page.inputValue('#as-q')) === '');

        // ── Not able to answer: limit, no key, no model, model gone, AI off ──
        await fresh(page);
        const cards = [];
        for (const [reason, sel] of [['budget', 'a[href="/settings/ki-assistent"]'], ['no_provider', 'a[href="/settings/ki"]'], ['no_model', 'button'], ['model_gone', 'button'], ['ai_off', 'button']]) {
          await mock({ set: { reason } });
          await go(page, '/dashboard');
          const ok = await until(page, ([r, s]) => { const c = document.querySelector('[data-reason="' + r + '"]'); return !!c && !!c.querySelector(s) && document.getElementById('as-q').disabled && !document.querySelector('.as-sugb'); }, [reason, sel]);
          if (!ok) cards.push(reason);
          if (reason === 'budget') await shot(page, 'assistant-budget', false);
        }
        step('assistant: limit, no provider, no model, model gone, AI off: card with the way out, no question possible', !cards.length, cards.join());
        await page.click('[data-reason="ai_off"] button');
        await page.fill('.as-hbq', 'zigbee');
        await page.click('.as-hb .as-histb >> nth=0');
        step('assistant: the handbook works without a provider, as clean text', await until(page, () => { const a = document.querySelector('.as-hbdoc'); return !!a && !!a.querySelector('h2') && !a.querySelector('a, img, [onclick], [id]') && /Befunde/.test(a.textContent); }));
        await page.keyboard.press('Escape');
        await mock({ set: { reason: null } });
        await page.evaluate(() => new BroadcastChannel('gc-assistant').postMessage({ k: 'cfg' })); // as another tab says it
        step('assistant: able to answer again → card gone, example questions back, without a reload', await until(page, () => !document.querySelector('#as-log [data-reason]') && !!document.querySelector('.as-sugb') && !document.getElementById('as-q').disabled));

        // ── The session ended, the server is away ──
        await mock({ set: { fail: { '/': 401 } } });
        await go(page, '/dashboard');
        step('assistant: expired session → says so, "sign in"', await visible(page, '[data-notice="session"] a[href="/login"]'));
        await mock({ set: { fail: { '/': 0, '/current': 0 } } });
        await go(page, '/dashboard');
        const away = await visible(page, '[data-notice="network"] button');
        await mock({ set: { fail: {} } });
        await page.click('[data-notice="network"] button');
        step('assistant: no answer of the server → "load again" brings it back', away && await visible(page, '.as-sugb'));
        await mock({ set: { fail: { '/': 404 } } });
        await go(page, '/dashboard');
        step('assistant: a server without the assistant (404) → everything gone, no message, the page is wide again', await until(page, () => document.getElementById('as-panel').hidden && document.getElementById('as-open').hidden && document.getElementById('as-grip').hidden && !document.documentElement.classList.contains('as-open')));
        await mock({ set: { fail: {} } });

        // ── Provider, model, effort in the sidebar ──
        await page.evaluate(() => sessionStorage.setItem('gc-as-open', '1'));
        await go(page, '/dashboard');
        await visible(page, '.as-sugb');
        await page.click('#as-pill');
        await visible(page, '#as-pick select');
        await page.press('#as-pick input[type=range]', 'ArrowRight');
        const eff = await until(page, () => /Effort hoch/.test(document.getElementById('as-pill').textContent));
        await page.click('#as-pick [data-provider="gemini"]');
        const key = await visible(page, '#as-pick .asp-note a[href="/settings/ki"]');
        await page.click('#as-pick [data-provider="openrouter"]');
        await visible(page, '#as-pick input[type=search]');
        const groups = await page.evaluate(() => [...document.querySelectorAll('#as-pick optgroup')].map((g) => g.label).join());
        await page.fill('#as-pick input[type=search]', 'c1');
        const found = await page.evaluate(() => [...document.querySelectorAll('#as-pick optgroup option')].map((o) => o.value).join());
        await page.fill('#as-pick input[type=search]', '');
        await page.focus('#as-pick select');
        await page.selectOption('#as-pick select', 'a/a2');
        const noEffort = await until(page, () => !!document.querySelector('#as-pick [data-no-effort]') && !document.querySelector('#as-pick input[type=range]') && document.activeElement.tagName === 'SELECT');
        step('assistant: effort by keyboard, a provider without a key leads to the keys', eff && key);
        step('assistant: OpenRouter: grouped by maker, search, a model without levels has no slider, the note', groups === 'Hersteller A,Hersteller B,Hersteller C' && found === 'c/c1' && noEffort && await visible(page, '#as-pick .asp-note'), groups + ' | ' + found);
        await shot(page, 'assistant-pick', false);
        await page.keyboard.press('Escape');
        step('assistant: Escape closes the choice, focus back at its button', await page.evaluate(() => document.getElementById('as-pop').hidden && document.activeElement.id === 'as-pill') && await isOpen(page));

        // ── Width: keyboard, kept ──
        await page.focus('#as-size');
        await page.keyboard.press('ArrowLeft');
        await page.keyboard.press('ArrowLeft');
        await go(page, '/routes');
        step('assistant: the width can be changed by keyboard and is kept', await page.evaluate(() => document.getElementById('as-panel').offsetWidth === 440));
        await page.dblclick('#as-size');

        // ── The pages beside it, dialogs above it, the shortcuts ──
        const pages = ['/dashboard', '/peers', '/gateways', '/routes', '/certificates', '/users', '/logs', '/notifications', '/settings', '/settings/ki-assistent', '/settings/plugins', '/profile'];
        const bad = [];
        for (const w of [1440, 1280, 1024]) {
          await page.setViewportSize({ width: w, height: 900 });
          for (const u of pages) {
            await go(page, u);
            await page.waitForTimeout(250);
            const r = await page.evaluate(() => { const m = document.querySelector('.main').getBoundingClientRect(); return { label: document.getElementById('as-ctx-l').textContent, over: document.documentElement.scrollWidth - window.innerWidth, main: Math.round(m.width), open: document.documentElement.classList.contains('as-open') }; });
            if (r.over > 0 || !r.open || r.main < 730 || /^[a-z_]+$/.test(r.label)) bad.push(`${w} ${u} ${JSON.stringify(r)}`);
          }
        }
        step('assistant: every page keeps its room beside the sidebar (1440, 1280) and under it (1024)', !bad.length, bad.join(' | '));
        await page.setViewportSize({ width: 1280, height: 900 });
        await go(page, '/peers');
        const nav = await page.evaluate(() => { const a = document.querySelector('.sidebar a[href="/logs"]'); return { rail: document.documentElement.classList.contains('as-rail'), w: document.querySelector('.sidebar').offsetWidth, title: a.title }; });
        step('assistant: at 1280 px the navigation folds to its icons, with names', nav.rail && nav.w <= 68 && nav.title.length > 3, JSON.stringify(nav));
        await page.keyboard.press('Control+k');
        const above = await page.evaluate(() => { const d = document.querySelector('.cp-dialog'); if (!d || !d.offsetParent) return false; const r = d.getBoundingClientRect(); return !!document.elementFromPoint(r.right - 8, r.top + 20).closest('.cp-overlay'); });
        await page.keyboard.press('Escape');
        await page.fill('#as-q', '');
        await page.type('#as-q', 'a/b');
        const slash = (await page.inputValue('#as-q')) === 'a/b' && await page.evaluate(() => { const o = document.querySelector('.cp-overlay'); return !o || o.hidden; });
        await page.fill('#as-q', '');
        await page.click('#profile-btn');
        const menu = await page.evaluate(() => { const r = document.getElementById('topbar-dropdown').getBoundingClientRect(); return !!document.elementFromPoint(r.left + 20, r.bottom - 12).closest('#topbar-dropdown'); });
        await page.keyboard.press('Escape');
        await page.click('#btn-add-peer');
        const modal = await until(page, () => { const m = [...document.querySelectorAll('.modal-overlay')].find((x) => x.offsetParent !== null || getComputedStyle(x).display === 'flex'); if (!m) return false; const p = document.getElementById('as-panel').getBoundingClientRect(); return !!document.elementFromPoint(p.left + 100, 400).closest('.modal-overlay'); });
        step('assistant: search, "/" in the field, profile menu and dialogs of the pages lie above it and work', above && slash && menu && modal, JSON.stringify({ above, slash, menu, modal }));
        await page.keyboard.press('Escape');

        // ── 1024: over the page; Escape closes ──
        await page.setViewportSize({ width: 1024, height: 768 });
        await go(page, '/dashboard');
        await visible(page, '.as-sugb');
        await shot(page, 'assistant-1024', false);
        await page.focus('#as-q');
        await page.keyboard.press('Escape');
        step('assistant: at 1024 px it lies over the page, Escape closes it, focus at the button', !(await isOpen(page)) && await until(page, () => ['as-open', 'as-grip'].includes(document.activeElement.id)));

        // ── Phone ──
        await page.setViewportSize({ width: 390, height: 844 });
        await go(page, '/dashboard');
        step('assistant: phone: symbol in the topbar, no grip, no sideways scroll', await visible(page, '#as-open') && !(await page.isVisible('#as-grip')) && (await overflow(page)) <= 0);
        await page.click('#as-open');
        await visible(page, '.as-sugb');
        await page.waitForTimeout(400);
        const full = await page.evaluate(() => { const r = document.getElementById('as-panel').getBoundingClientRect(); return { r: [r.left, r.top, r.width, r.height].map(Math.round).join(), role: document.getElementById('as-panel').getAttribute('role'), inert: document.querySelector('.main').inert, nav: !!document.elementFromPoint(195, 830).closest('#as-panel') }; });
        step('assistant: phone: fills the screen, the page behind is out of reach', full.r === '0,0,390,844' && full.role === 'dialog' && full.inert && full.nav, JSON.stringify(full));
        await page.click('#as-pill');
        await visible(page, '#as-pick select');
        await page.waitForTimeout(300);
        const sheet = await page.evaluate(() => { const r = document.getElementById('as-pop').getBoundingClientRect(); return Math.round(r.bottom) === window.innerHeight && Math.round(r.width) === window.innerWidth && r.top > 60; });
        step('assistant: phone: the choice is a sheet from below', sheet && (await overflow(page)) <= 0);
        await shot(page, 'assistant-phone-pick', false);
        await page.click('#as-scrim', { position: { x: 50, y: 40 } });
        await mock({ next: { ms: 60, answer: { blocks: [{ type: 'p', spans: [{ text: 'Ja, eins:', bold: true }, { text: ' cloud.example.com läuft in 9 Tagen ab.' }] }], targets: [{ id: 'certificates', label: 'Zu den Zertifikaten', href: '/certificates' }], sources: [], text: 'Ja', truncated: false } } });
        await ask(page, 'Laufen Zertifikate bald ab?');
        await lastState(page, 'done');
        await shot(page, 'assistant-phone-answer', false);
        await Promise.all([page.waitForURL('**/certificates'), page.click('.as-run:last-of-type a.as-pri')]);
        const closed = !(await isOpen(page));
        await page.click('#as-open');
        step('assistant: phone: a target button opens the page, the conversation is kept', closed && await until(page, () => /Ja, eins/.test(document.getElementById('as-log').textContent)));
        await page.click('#as-close');

        // ── Settings ──
        await page.setViewportSize({ width: 1440, height: 1000 });
        await go(page, '/settings/ki-assistent');
        await visible(page, '#as-s-pick select');
        const st = await page.evaluate(() => ({ areas: document.querySelectorAll('#as-s-areas li').length, sw: document.querySelectorAll('#as-s-areas [role=switch]').length, never: document.querySelectorAll('#as-s-never li').length, strict: !!document.getElementById('as-s-strict-on'), limit: document.getElementById('as-limit').value, sum: document.querySelector('#as-s-pots b').textContent }));
        step('assistant: settings: areas (handbook locked on), always locked, limit and both pots', /ohne GateControl-Konto.*Auch Gerätenamen ersetzen/.test(await page.textContent('#as-s-not')) && st.areas === 6 && st.sw === 5 && st.never === 6 && st.strict && st.limit === '20' && /30,00/.test(st.sum), JSON.stringify(st));
        await page.fill('#as-limit', '35,5');
        const sum = await until(page, () => /45,50/.test(document.querySelector('#as-s-pots b').textContent));
        await page.click('#st-save');
        step('assistant: settings: the sum follows the typing, the save bar saves', sum && await until(page, () => document.getElementById('st-savebar').hidden) && /35,50/.test(await page.textContent('#as-s-of')));
        await page.click('#as-area-people');
        await until(page, () => document.getElementById('as-area-people').getAttribute('aria-checked') === 'true');
        await page.click('#as-open');
        await page.click('#as-s-pick [data-provider="anthropic"]');
        step('assistant: settings: the same choice as in the sidebar, at once', await until(page, () => /Claude · Beispiel Mittel/.test(document.getElementById('as-pill').textContent) && !document.getElementById('as-s-strict-on')));
        await shot(page, 'assistant-settings-light');
        await theme(page, 'dark');
        await shot(page, 'assistant-settings-dark');
        await theme(page, 'light');
        await page.click('#as-s-list');
        await visible(page, '.as-hist li');
        const convs = await count(page, '.as-hist li');
        await page.click('.as-hist li:first-child .icon-btn');
        await page.click('.gcd-dialog:last-of-type .btn-danger');
        const less = await until(page, (n) => document.querySelectorAll('.as-hist li').length === n, convs - 1);
        await page.keyboard.press('Escape');
        await page.click('#as-s-clear');
        await page.click('.gcd-dialog .btn-danger');
        step('assistant: settings: one conversation deleted, then the whole history', less && await until(page, () => !document.querySelector('.as-run') && !!document.getElementById('as-start')));
        await page.click('#as-s-on');
        step('assistant: settings: switching off removes button and sidebar at once', await until(page, () => document.getElementById('as-open').hidden && document.getElementById('as-panel').hidden));
        await page.click('#as-s-on');
        step('assistant: settings: switching on brings the button back at once', await visible(page, '#as-open'));
        await page.evaluate(() => sessionStorage.setItem('gc-as-open', '0'));
        await page.setViewportSize({ width: 390, height: 844 });
        await go(page, '/settings/ki-assistent');
        await visible(page, '#as-s-pick select');
        step('assistant: settings on the phone without sideways scroll', (await overflow(page)) <= 0);
        await shot(page, 'assistant-settings-phone');

        // ── Members never see it ──
        await page.setViewportSize({ width: 1440, height: 900 });
        const made = await page.evaluate(async () => (await window.api.post('/api/users', { username: 'e2e_mitglied', role: 'user' })).ok);
        const db = new (require('better-sqlite3'))(app.dbFile);
        db.pragma('busy_timeout = 5000');
        db.prepare("UPDATE users SET password_hash = (SELECT password_hash FROM users WHERE role = 'admin'), self_service_enabled = 1 WHERE username = 'e2e_mitglied'").run(); // a member signs in with a password, too
        db.close();
        const other = await first.context().browser().newContext();
        const m = watch(await other.newPage());
        await m.goto(B + '/login');
        await m.fill('input[name="username"]', 'e2e_mitglied');
        await m.fill('input[name="password"]', process.env.GC_ADMIN_PASSWORD || 'E2eTest!Pass123');
        await Promise.all([m.waitForNavigation(), m.click('button[type="submit"]')]);
        await m.goto(B + '/profile');
        step('assistant: members: no button, no panel, no script', made && (await count(m, '.topbar')) === 1 && (await count(m, '#as-open, #as-grip, #as-panel, script[src*="assistant"]')) === 0);
        await other.close();
        step('assistant: no script error on any page', !errors.length, errors.slice(0, 4).join(' | '));
      } catch (e) {
        step('assistant: scenario ran to its end', false, String(e).slice(0, 500));
        await shot(page, 'crash-assistant', false);
      } finally {
        await context.close();
        await app.stop();
      }
    },
  };
};
