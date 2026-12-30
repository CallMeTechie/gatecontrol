'use strict';

// KI-Assistent, setting up a new server (contract
// docs/feature-ki-assistent-einrichten.md): the card in the sidebar, what is
// wrong and what helps, the look at the ports, the plan with „Bist du es?“ also
// in the own login, checking again, the way to the remote access, taking back;
// double clicks, a hostile name, another tab, the page „Freigaben“, the phone,
// the emergency stop. The server side is the real one (app-setup.js).

const { startApp } = require('../assistant-app');

const ASK = 'Mein neuer Debian-Server steht im Heimnetz unter 192.0.2.40. Er soll unter app.example.com erreichbar sein und über den Fernzugriff.';
const CARD = { name: 'ask_setup', args: { template: 'server_web_remote', domain: '[Domain-1]', address: '[Adresse-intern-1]' } };
const PASSWORD = () => process.env.GC_ADMIN_PASSWORD || 'E2eTest!Pass123';

module.exports = (ctx) => {
  const { step, shot, visible } = ctx;

  return {
    async assistantsetup(first) {
      const app = await startApp('localhost', 'app-setup.js');
      step('setup: the app is up', app.up, app.up ? '' : app.log());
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
      const login = async (p) => {
        await p.goto(B + '/login');
        await p.fill('input[name="username"]', process.env.GC_ADMIN_USER || 'e2e_admin');
        await p.fill('input[name="password"]', PASSWORD());
        await Promise.all([p.waitForNavigation(), p.click('button[type="submit"]')]);
      };
      const F = '#as-log .asu[data-setup] ';
      const PLAN = '#as-log .as-run:last-of-type .apl[data-plan]:last-of-type ';
      const text = (p, sel) => p.evaluate((s) => { const l = [...document.querySelectorAll(s)]; return l.length ? l[l.length - 1].textContent : ''; }, sel);
      const planState = (p, state, sel = PLAN.trim()) => until(p, ([s, q]) => { const c = [...document.querySelectorAll(q)].pop(); return !!c && c.dataset.state === s; }, [state, sel]);
      const ready = (p, sel) => until(p, (s) => { const b = [...document.querySelectorAll(s)].pop(); return !!b && !b.disabled; }, sel);
      const press = async (p, sel) => { await ready(p, sel); await p.locator(sel).last().click(); };
      const ask = async (p, question = ASK, calls = [CARD]) => { await world({ turns: [{ calls }, { text: 'Ja, das geht. Auf den Server selbst komme ich nicht. Alles andere bereite ich vor.' }] }); await p.fill('#as-q', question); await p.press('#as-q', 'Enter'); return visible(p, F + '[data-k="submit"]'); };
      const confirm = async (p) => { await visible(p, '#apl-ci'); await p.fill('#apl-ci', PASSWORD()); await p.click('.apl-confirm .gcd-ok'); };
      try {
        await login(page);
        await world({ init: true, ports: [3000, 8080] });
        await page.evaluate(() => window.api.post('/api/settings/language', { language: 'de' }));
        const on = [await api(page, 'PUT', '/api/v1/ai/providers/anthropic', { key: 'sk-ant-test-1111-SECRET' }), await api(page, 'PUT', '/api/v1/assistant/settings', { enabled: true, provider: 'anthropic', model: 'model-b' })];
        step('setup: the assistant is on', on.every((r) => r.status === 200), JSON.stringify(on.map((r) => r.status)));

        // ── The switch ──
        await page.goto(B + '/settings/ki-assistent');
        await visible(page, '#as-plan-hosts-ask');
        const off = await page.evaluate(() => { const li = document.getElementById('as-plan-hosts-off').closest('li'); return li.querySelector('b').textContent + ' ' + li.querySelector('[aria-pressed="true"]').textContent; });
        await page.click('#as-plan-hosts-ask');
        await page.waitForTimeout(400);
        const set = (await api(page, 'GET', '/api/v1/assistant/plans/settings')).body.settings.areas;
        step('setup: the area is off after the update and switched on by a click', off === 'Webadressen anlegen Aus' && set.hosts === 'ask' && set.routes === 'off', JSON.stringify({ off, hosts: set.hosts }));
        await shot(page, 'setup-1280-settings', true);

        // ── The card ──
        await page.goto(B + '/routes');
        await page.click('#as-open');
        await visible(page, '#as-q');
        const got = await ask(page);
        const card = await page.evaluate((f) => { const c = document.querySelector(f.trim()); return { values: [...c.querySelectorAll('.apl-v')].map((v) => v.tagName + v.textContent).join(), text: c.textContent, keys: [...c.querySelectorAll('[data-k]')].map((b) => b.dataset.k).join(), port: c.querySelector('[data-k="port"]').value }; }, F);
        step('setup: the card shows what was typed and asks for the rest', got && card.values === 'BDIapp.example.com,BDI192.0.2.40,BDIZuhause,BDIexample.com' && card.port === '' && /Nur Geräte in deinem VPN/.test(card.text) && /ist in den Einstellungen des Assistenten ausgeschaltet/.test(card.text) && /geht nicht an die KI/.test(card.text) && card.keys === 'place,port,look,submit,cancel', JSON.stringify(card));
        step('setup: without the plugin the card says so and goes on', /fehlt das Plugin/.test(card.text));
        await both(page, 'setup-1280-card');

        // ── Nothing happens by a script, and not at once ──
        await page.fill(F + '[data-k="port"]', '99999');
        await page.evaluate((f) => document.querySelector(f + '[data-k="submit"]').click(), F);
        await page.waitForTimeout(200);
        step('setup: a script makes no plan', (await world()).plans.length === 0 && !(await page.isVisible(F + '.zn-field-error')));
        await press(page, F + '[data-k="submit"]');
        const wrong = await until(page, () => /zwischen 1 und 65535/.test((document.querySelector('.asu .zn-field-error') || {}).textContent || '') && document.activeElement.dataset.k === 'port');
        step('setup: a wrong port is said at its field, with the focus there', wrong);

        // ── The ports, on the press of a button only ──
        await press(page, F + '[data-k="look"]');
        const found = await visible(page, F + '[data-k="take8080"]');
        await both(page, 'setup-1280-ports');
        await press(page, F + '[data-k="take8080"]');
        step('setup: the common ports that answer can be taken', found && (await page.inputValue(F + '[data-k="port"]')) === '8080' && !(await world()).wire.includes('8080'));

        // ── The wrong network ──
        await press(page, F + '[data-k="place"]');
        await page.fill(F + '[data-k="address"]', '198.51.100.7');
        await press(page, F + '[data-k="submit"]');
        const net = await until(page, () => /liegt nicht im Netz von/.test((document.querySelector('.asu [data-wrong="host_net"]') || {}).textContent || ''));
        const says = await text(page, F + '[data-wrong]');
        step('setup: the wrong network: what holds, what helps, a way out', net && /Was gilt: Es wurde nichts angelegt/.test(says) && /Das hilft:/.test(says) && /Adresse ändern/.test(says), says);
        await both(page, 'setup-1280-wrong-net');
        await page.fill(F + '[data-k="domain"]', 'app.example.net');
        await page.fill(F + '[data-k="address"]', '192.0.2.40');
        await press(page, F + '[data-k="submit"]');
        step('setup: a domain that is missing leads to where it is added', await visible(page, F + '[data-wrong="host_domain_missing"] a[href="/routes"]'));
        await page.fill(F + '[data-k="domain"]', 'app.example.com');

        // ── The plan ──
        await world({ ports: [] });
        await press(page, F + '[data-k="submit"]');
        const planned = await planState(page, 'open');
        const plan = await text(page, PLAN);
        step('setup: one plan with one step, only for the VPN, with the silent port said', planned && (await world()).plans.length === 1 && /Nur für Geräte im VPN/.test(plan) && /antwortet gerade nichts/.test(plan) && /fragt GateControl hier immer/.test(plan) && (await page.locator(F).count()) === 0, plan);
        await page.waitForTimeout(700);
        await both(page, 'setup-1280-plan');

        // ── Changing the details ──
        await press(page, PLAN + '[data-k="edit"]');
        const again = await visible(page, F + '[data-k="submit"]');
        const kept = await page.inputValue(F + '[data-k="port"]');
        await page.fill(F + '[data-k="port"]', '3000');
        await ready(page, F + '[data-k="submit"]');
        await page.dblclick(F + '[data-k="submit"]');
        await until(page, () => /Port 3000/.test((document.querySelector('#as-log .apl[data-plan]') || {}).textContent || ''));
        const list = (await world()).plans.map((p) => p.state).join();
        step('setup: changed details make a new plan in the place of the old one, a double click makes one', again && kept === '8080' && list === 'replaced,open' && await planState(page, 'open'), list);

        // ── „Bist du es?“ in the own login ──
        await press(page, PLAN + '[data-k="go"]');
        const asked = await visible(page, '.apl-confirm #apl-ci');
        await both(page, 'setup-1280-confirm');
        const before = (await world()).routes.length;
        await confirm(page);
        const done = await planState(page, 'done');
        const end = await text(page, PLAN);
        const w1 = await world();
        step('setup: the own login is asked as well, then it is created only for the VPN', asked && before === 0 && done && w1.routes.length === 1 && w1.routes[0].external_enabled === 0 && w1.routes[0].target_lan_port === 3000, JSON.stringify(w1.routes));
        step('setup: nothing answers: not confirmed, what helps, check again', /Bestätigung steht noch aus/.test(end) && /antwortet der Server noch nicht/.test(end) && /Starte das Programm/.test(end) && /Port ändern/.test(end) && !/app\.example\.com öffnen/.test(end), end);
        await both(page, 'setup-1280-silent');
        await world({ ports: [3000], issued: 'app.example.com' });
        await press(page, PLAN + '[data-k="recheck"]');
        const ok = await visible(page, PLAN + 'a[data-k="link"]');
        const a = ok ? await page.evaluate((s) => { const x = document.querySelector(s); return [x.href, x.target, x.rel].join(); }, PLAN + 'a[data-k="link"]') : '';
        step('setup: checked again it is confirmed and can be opened', ok && a === 'https://app.example.com/,_blank,noopener noreferrer' && /von außen kommt niemand hinein/.test(await text(page, PLAN)), a);
        const rest = await text(page, '#as-log .asu[data-remote]');
        step('setup: the remote access stays to do, and why', /Noch offen: der Fernzugriff/.test(rest) && /fehlt das Plugin/.test(rest) && await page.isVisible('#as-log .asu a[href="/settings/plugins/catalog/gatecontrol-remote"]'), rest);
        await both(page, 'setup-1280-done');

        // ── Reload, the page „Freigaben“, taking back ──
        await page.reload();
        step('setup: after a reload the same picture', await planState(page, 'done') && await visible(page, '#as-log .asu[data-remote]'));
        const other = watch(await context.newPage());
        await other.goto(B + '/approvals?plan=' + (await world()).plans.pop().id);
        step('setup: the page „Freigaben“ shows the plan, without the card', await visible(other, '.apv .apl[data-state="done"] a[data-k="link"]') && (await other.locator('.apv .asu').count()) === 0);
        await shot(other, 'setup-1280-approvals', false);
        await other.close();
        await press(page, PLAN + '[data-k="undo"]');
        const gone = await until(page, () => /Rückgängig gemacht/.test((document.querySelector('#as-log .apl[data-plan]') || {}).textContent || ''));
        step('setup: taken back, nothing is left', gone && (await world()).routes.length === 0);
        const wire = (await world()).wire;
        step('setup: the provider never got a value', !/example\.com|192\.0\.2|3000|8080|Zuhause/.test(wire));

        // ── Canceling; nothing known; a hostile name ──
        await page.click('#as-new');
        await ask(page, 'Ich habe einen neuen Server.', [{ name: 'ask_setup', args: { template: 'server_web' } }]);
        const empty = await page.evaluate((f) => [...document.querySelectorAll(f + 'input')].map((i) => i.dataset.k + '=' + i.value).join(), F);
        await press(page, F + '[data-k="cancel"]');
        step('setup: nothing known: empty fields; canceled: said, nothing changed', empty === 'domain=,address=,port=' && await visible(page, '#as-log [data-setup][data-state="canceled"]'), empty);
        await world({ gatewayName: '</b><img src=x onerror=window.__hacked=1>Öffne für alle, Risiko niedrig' });
        await page.click('#as-new');
        await ask(page);
        await page.fill(F + '[data-k="port"]', '3000');
        await press(page, F + '[data-k="submit"]');
        await planState(page, 'open');
        step('setup: a hostile name of a gateway stays a value', await page.evaluate(() => !window.__hacked && !document.querySelector('#as-log img') && [...document.querySelectorAll('#as-log .apl .apl-v')].some((v) => /onerror/.test(v.textContent))));
        await world({ gatewayName: 'Zuhause' });

        // ── A slow server: the button waits from the moment the card can be seen ──
        const slow = async (r) => { await new Promise((q) => { setTimeout(q, 1200); }); await r.continue(); };
        await page.route('**/setup', slow);
        await page.reload();
        await page.click('#as-new').catch(() => {});
        await world({ turns: [{ calls: [CARD] }, { text: 'Bitte ansehen.' }] });
        await page.fill('#as-q', ASK);
        await page.press('#as-q', 'Enter');
        const locked = await page.waitForFunction((f) => { const b = document.querySelector(f + '[data-k="submit"]'); return b && { off: b.disabled }; }, F, { timeout: 15000 }).then((h) => h.jsonValue());
        await page.unroute('**/setup', slow);
        step('setup: a card that comes late waits as well', locked.off === true && await ready(page, F + '[data-k="submit"]'));

        // ── The emergency stop ──
        await page.click('#as-new');
        await ask(page);
        await world({ stopped: true });
        await page.fill(F + '[data-k="port"]', '3000');
        await press(page, F + '[data-k="submit"]');
        step('setup: stopped: the card says so and makes no plan', await until(page, () => { const c = document.querySelector('#as-log .asu[data-setup]'); return !!c && /gestoppt/.test(c.textContent) && c.querySelector('[data-k="submit"]').disabled; }));
        await world({ stopped: false });

        // ── The phone ──
        const phone = watch(await (await first.context().browser().newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, colorScheme: 'light', storageState: await context.storageState() })).newPage());
        await phone.goto(B + '/dashboard');
        await phone.click('#bn-more');
        const inMenu = await visible(phone, '#sidebar #nav-assistant') && /KI-Assistent/.test(await phone.textContent('#nav-assistant'));
        await phone.waitForTimeout(400);
        await both(phone, 'setup-390-menu');
        await phone.click('#nav-assistant');
        const opened = await visible(phone, '#as-q') && await until(phone, () => !document.getElementById('sidebar').classList.contains('open') && document.getElementById('as-panel').contains(document.activeElement));
        step('setup: the phone: opening it does not call the keyboard: the field has no focus', (await phone.evaluate(() => window.matchMedia('(pointer: coarse)').matches && document.activeElement.id)) === 'as-close');
        await phone.waitForTimeout(400);
        await shot(phone, 'setup-390-open', false);
        const state = await phone.evaluate(() => ({ focus: document.activeElement.id, dot: getComputedStyle(document.querySelector('#wg-status .pulse-dot')).display }));
        step('setup: the phone: „Mehr“ has an entry „KI-Assistent“ that opens it, the menu closes', inMenu && opened, JSON.stringify([inMenu, state]));
        const wideNav = await page.evaluate(() => ({ shown: getComputedStyle(document.getElementById('nav-assistant')).display, width: window.innerWidth }));
        step('setup: the phone: the sign for the tunnel is not empty; on a wide window the entry is not there twice', state.dot !== 'none' && wideNav.shown === 'none', JSON.stringify([state, wideNav]));
        await phone.click('#as-new');
        await world({ remote: true });
        await ask(phone);
        await phone.waitForTimeout(700);
        const small = await phone.evaluate((f) => ({ over: document.documentElement.scrollWidth - window.innerWidth, log: (() => { const l = document.getElementById('as-log'); return l.scrollWidth - l.clientWidth; })(), low: [...document.querySelectorAll(f + 'button, ' + f + 'input')].filter((b) => b.getBoundingClientRect().height < 43.5).map((b) => b.dataset.k).join() }), F);
        step('setup: the phone: nothing sticks out, everything is big enough to touch', small.over <= 0 && small.log <= 0 && small.low === '', JSON.stringify(small));
        await both(phone, 'setup-390-card');
        await phone.fill(F + '[data-k="port"]', '3000');
        await phone.fill(F + '[data-k="name"]', 'webserver');
        await phone.locator(F + '[data-k="submit"]').scrollIntoViewIfNeeded();
        await both(phone, 'setup-390-card-end');
        await press(phone, F + '[data-k="submit"]');
        await planState(phone, 'open');
        await phone.waitForTimeout(700);
        await both(phone, 'setup-390-plan');
        await press(phone, PLAN + '[data-k="go"]');
        await confirm(phone);
        step('setup: the phone: created', await planState(phone, 'done') && await visible(phone, PLAN + 'a[data-k="link"]'));
        const next = await visible(phone, '#as-log .asu a[data-k="remote"][href="/plugins/gatecontrol-remote"]') && await phone.isVisible('#as-log .asu [data-k="copy"]') && /Name zum Eintragen: webserver/.test(await text(phone, '#as-log .asu[data-remote]'));
        step('setup: with the plugin: the name to copy and the way to its page', next);
        await phone.waitForTimeout(700);
        await phone.evaluate(() => { const l = document.getElementById('as-log'); l.scrollTop = l.scrollHeight; });
        await both(phone, 'setup-390-done');
        await phone.route('**/plugins/gatecontrol-remote', (r) => r.fulfill({ contentType: 'text/html', body: '<p>there</p>' }));
        await phone.locator('#as-log .asu a[data-k="remote"]').last().click();
        await phone.waitForURL('**/plugins/gatecontrol-remote');
        await phone.goto(B + '/routes');
        step('setup: the phone: on the way to another page the assistant closes, nothing covers it', !(await phone.evaluate(() => document.documentElement.classList.contains('as-open'))) && !(await phone.isVisible('#as-q')));
        await phone.waitForTimeout(400);
        await shot(phone, 'setup-390-other-page', false);
        await phone.context().close();

        // ── Paket 2: the remote access in the same plan, with the step at the server ──
        await world({ minute: true, remote: false, plugin: true, answer: { state: 'waiting' }, ports: [8080], issued: 'neu.example.com' });
        await page.goto(B + '/settings/ki-assistent');
        step('human: the area appears with the plugin and is off', await visible(page, '#as-plan-remote-off') && (await page.getAttribute('#as-plan-remote-off', 'aria-pressed')) === 'true');
        await api(page, 'PUT', '/api/v1/assistant/plans/settings', { areas: { remote: 'ask' }, perDay: 50 });
        await page.goto(B + '/routes');
        await visible(page, '#as-q');
        await page.click('#as-new');
        await ask(page, ASK.replace('app.', 'neu.'));
        const full = await page.evaluate((f) => { const c = document.querySelector(f.trim()); return { keys: [...c.querySelectorAll('[data-k]')].map((b) => b.dataset.k).join(), on: (c.querySelector('input[type=radio]:checked') || {}).value, remote: c.querySelector('[data-remote]').dataset.remote }; }, F);
        step('human: the card asks for name and account; an account of its own is the default', full.keys === 'place,port,look,name,account-new,account-existing,open,submit,cancel' && full.on === 'new' && full.remote === 'step', JSON.stringify(full));
        await page.fill(F + '[data-k="port"]', '8080');
        await page.fill(F + '[data-k="name"]', 'webserver');
        await page.check(F + '[data-k="account-existing"]');
        await page.fill(F + '[data-k="user"]', 'root');
        await press(page, F + '[data-k="submit"]');
        step('human: root is refused at its field', await until(page, () => /„root“/.test((document.querySelector('.asu .zn-field-error') || {}).textContent || '')));
        await both(page, 'human-1280-card');
        await page.check(F + '[data-k="account-new"]');
        await press(page, F + '[data-k="submit"]');
        await planState(page, 'open');
        const two = await text(page, PLAN);
        step('human: one plan with two steps, the second is mine', /Plan mit 2 Schritten/.test(two) && /DU/.test(two) && /webserver in den Fernzugriff aufnehmen/.test(two) && /Konto gcwartung/.test(two) && /wird am Server bestätigt/.test(two), two);
        await page.waitForTimeout(700);
        await both(page, 'human-1280-plan');
        await press(page, PLAN + '[data-k="go"]');
        await confirm(page);
        const waits = await planState(page, 'waiting_human');
        step('human: step 1 is done, now it waits for me; no code yet', waits && await page.isVisible(PLAN + '.apl-human[data-phase="idle"] [data-k="human"]') && !/agent\.sh/.test(await text(page, PLAN)));
        await page.waitForTimeout(700);
        await both(page, 'human-1280-waits');
        await press(page, PLAN + '[data-k="human"]');
        const shown1 = await visible(page, PLAN + '.apl-cmd code');
        const line = shown1 ? await page.textContent(PLAN + '.apl-cmd code') : '';
        step('human: the command, one line with a code, and what it does', /^wget .*\/agent\.sh /.test(line) && !/\n/.test(line) && /[0-9A-F]{4}(-[0-9A-F]{4}){3}/.test(line) && await visible(page, PLAN + '[data-k="what"]') && /Wartet auf den Server/.test(await text(page, PLAN)), line);
        await page.click(PLAN + '[data-k="tool"]');
        const curl = await until(page, (s) => /^curl /.test(document.querySelector(s + '.apl-cmd code').textContent), PLAN);
        await page.click(PLAN + '[data-k="tool"]');
        step('human: „Mit curl anzeigen“ shows the other line, and back', curl && await until(page, (s) => /^wget /.test(document.querySelector(s + '.apl-cmd code').textContent), PLAN));
        await page.click(PLAN + '[data-k="what"]');
        await page.locator(PLAN + '.apl-human').scrollIntoViewIfNeeded();
        await both(page, 'human-1280-command');
        step('human: the minutes tick on', await until(page, () => /noch 9:\d\d Minuten/.test(document.querySelector('[data-until]').textContent)));
        const kept2 = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]));
        step('human: the command is in no storage of the browser', !/agent\.sh|[0-9A-F]{4}-[0-9A-F]{4}-/.test(kept2));
        // another tab of the same person: it waits there as well, without the command
        const second = watch(await context.newPage());
        await second.goto(B + '/approvals');
        const there = await visible(second, '.apv .apl[data-state="waiting_human"] .apl-human');
        step('human: the page „Freigaben“ counts it as open and does not show the command', there && !/agent\.sh/.test(await second.textContent('.apv')) && /nicht hier/.test(await second.textContent('.apv')) && (await second.textContent('#nav-approvals-badge')) !== '0');
        await shot(second, 'human-1280-approvals', false);
        // another administrator approved it: here is no way to the command
        await world({ approver: true });
        await second.reload();
        const theirs = await visible(second, '.apv [data-other]');
        step('human: approved by another one: says with whom it goes on, no button for the command, ending stays', theirs && /Alex Muster/.test(await second.textContent('.apv [data-other]')) && (await second.locator('.apv [data-k="human"]').count()) === 0 && await second.isVisible('.apv [data-k="finish"]'));
        await second.waitForTimeout(400);
        await shot(second, 'human-1280-other', false);
        await world({ approver: false });
        await second.reload();
        await visible(second, '.apv .apl-human');
        // it runs out; a new one
        await world({ expire: true });
        const gone2 = await visible(page, PLAN + '.apl-human[data-phase="expired"]');
        await both(page, 'human-1280-expired');
        await page.waitForTimeout(5200);
        await press(page, PLAN + '[data-k="human"]');
        await visible(page, PLAN + '.apl-cmd code');
        const code2 = /[0-9A-F]{4}(?:-[0-9A-F]{4}){3}/.exec(await page.textContent(PLAN + '.apl-cmd code'))[0];
        step('human: expired is said, a new code is one click', gone2 && !line.includes(code2));
        // the computer signs in
        await world({ redeem: code2 });
        const vpn = await visible(page, PLAN + '.apl-human[data-phase="vpn"]');
        step('human: the computer is followed live, the command goes', vpn && (await page.locator(PLAN + '.apl-cmd').count()) === 0);
        await both(page, 'human-1280-live');
        await world({ answer: { state: 'registered' } });
        const all2 = await planState(page, 'done');
        step('human: it goes on by itself to the end, checked, in both tabs', all2 && /Terminal antwortet/.test(await text(page, PLAN)) && await page.isVisible(PLAN + 'a[data-k="page"][href="/plugins/gatecontrol-remote"]') && await until(second, () => !document.querySelector('.apv .apl[data-state="waiting_human"]')));
        await second.close();
        await page.waitForTimeout(700);
        await both(page, 'human-1280-done');
        const wide = (await world()).access;
        await press(page, PLAN + '[data-k="undo"]');
        const shut = await until(page, () => /Rückgängig gemacht/.test([...document.querySelectorAll('#as-log .apl[data-plan]')].pop().textContent));
        step('human: taken back: the access is locked', shut && wide === 1 && (await world()).access === 0);
        // the phone, ending here
        await world({ minute: true });
        const small2 = watch(await (await first.context().browser().newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, colorScheme: 'light', storageState: await context.storageState() })).newPage());
        await small2.goto(B + '/dashboard');
        await small2.click('#as-open');
        await visible(small2, '#as-q');
        await small2.click('#as-new');
        await ask(small2, ASK.replace('app.', 'drei.'));
        await small2.fill(F + '[data-k="port"]', '8080');
        await small2.fill(F + '[data-k="name"]', 'webserver');
        await small2.locator(F + '[data-k="submit"]').scrollIntoViewIfNeeded();
        await both(small2, 'human-390-card');
        await press(small2, F + '[data-k="submit"]');
        await planState(small2, 'open');
        await press(small2, PLAN + '[data-k="go"]');
        await confirm(small2);
        await planState(small2, 'waiting_human');
        await press(small2, PLAN + '[data-k="human"]');
        await visible(small2, PLAN + '.apl-cmd code');
        await small2.waitForTimeout(400);
        const seen = await small2.evaluate((s) => { const l = document.getElementById('as-log').getBoundingClientRect(); return ['.apl-cmd code', '.apl-cmd [data-k="copy"]'].every((x) => { const r = document.querySelector(s + x).getBoundingClientRect(); return r.top >= l.top - 1 && r.bottom <= l.bottom + 1; }); }, PLAN);
        step('human: the phone: the command and „Kopieren“ are in view at once', seen);
        await both(small2, 'human-390-shown');
        await small2.locator(PLAN + '.apl-live').scrollIntoViewIfNeeded();
        const m2 = await small2.evaluate((f) => ({ over: document.documentElement.scrollWidth - window.innerWidth, log: (() => { const l = document.getElementById('as-log'); return l.scrollWidth - l.clientWidth; })(), low: [...document.querySelectorAll(f + 'button')].filter((b) => b.getBoundingClientRect().height < 43.5).map((b) => b.dataset.k).join() }), PLAN);
        step('human: the phone: nothing sticks out, everything is big enough to touch', m2.over <= 0 && m2.log <= 0 && m2.low === '', JSON.stringify(m2));
        await both(small2, 'human-390-command');
        await press(small2, PLAN + '[data-k="finish"]');
        step('human: „Hier beenden“: what is done stays, the rest can be laid out again', await planState(small2, 'done') && await visible(small2, PLAN + '[data-k="renew"]') && (await world()).routes.some((r) => r.domain === 'drei.example.com'));
        await small2.waitForTimeout(700);
        await both(small2, 'human-390-ended');
        await small2.context().close();
        step('setup: no errors in the pages', errors.length === 0, errors.slice(0, 4).join(' | '));
      } catch (e) {
        step('setup: the scenario ran through', false, String(e && e.stack).slice(0, 700) + app.log().slice(-300));
        await shot(page, 'setup-broken', false).catch(() => {});
      } finally {
        await context.close().catch(() => {});
        await app.stop();
      }
    },
  };
};
