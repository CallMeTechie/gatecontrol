'use strict';

// Access for Claude Code on one computer (docs/feature-mcp.md „Oberfläche“): the way there, without a factor straight to
// setting one up, connecting with a passkey, the first call of Claude Code (this test, through the real /mcp), what it may
// do, the log, stopping and allowing again. localhost: passkeys need a host name.

const { startApp } = require('../assistant-app');

const ADMIN = { username: process.env.GC_ADMIN_USER || 'e2e_admin', password: process.env.GC_ADMIN_PASSWORD || 'E2eTest!Pass123' };
const META = 'io.modelcontextprotocol/';

module.exports = (ctx) => {
  const { step, visible, shot } = ctx;
  return {
    async claudecode(first) {
      const app = await startApp('localhost', 'app-setup.js');
      step('claude: the app is up', app.up, app.up ? '' : app.log());
      if (!app.up) { await app.stop(); return; }
      const B = app.base;
      const world = async (b) => { const r = await (await fetch(`${B}/__setup`, { method: 'POST', body: JSON.stringify(b) })).json(); if (r.error) throw new Error(r.error); return r; };
      const context = await first.context().browser().newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, colorScheme: 'dark', locale: 'de-DE' });
      const errors = [];
      const page = await context.newPage();
      page.on('pageerror', (e) => errors.push(String(e).slice(0, 200)));
      page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|ERR_/.test(m.text())) errors.push(m.text().slice(0, 200)); });
      const until = (fn, arg, ms = 12000) => page.waitForFunction(fn, arg, { timeout: ms }).then(() => true, () => false);
      const has = (text, sel = '#clc-body') => until(([t, s]) => [...document.querySelectorAll(s)].some((n) => n.textContent.includes(t)), [text, sel]);
      const pics = async (name) => {
        for (const [w, h, mode] of [[1280, 900, 'dark'], [390, 844, 'light'], [1280, 900, 'light'], [390, 844, 'dark']]) {
          await page.setViewportSize({ width: w, height: h });
          await page.evaluate((m) => document.documentElement.setAttribute('data-theme', m), mode);
          await page.waitForTimeout(350);
          step(`claude: ${name}: nothing is wider than the window (${w} ${mode})`, await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
          // as high as the page is: the bar at the bottom of the phone stays at the bottom
          if (!(await page.$('.gcd-dialog'))) await page.setViewportSize({ width: w, height: Math.max(h, await page.evaluate(() => document.documentElement.scrollHeight)) });
          await page.waitForTimeout(100);
          await shot(page, `claude-${name}-${w === 390 ? 'handy' : 'pc'}-${mode}`, false);
        }
        await page.setViewportSize({ width: 1280, height: 900 });
      };
      const answer = async () => { await page.waitForSelector('#gcc-ok:not(:disabled)', { timeout: 9000 }); await page.click('#gcc-ok'); };
      try {
        const { claude } = await world({ claude: { init: true } });
        await page.goto(`${B}/login`);
        await page.fill('input[name="username"]', ADMIN.username);
        await page.fill('input[name="password"]', ADMIN.password);
        await Promise.all([page.waitForNavigation(), page.click('button[type="submit"]')]);

        // ── The way there ──
        step('claude: it is not in the menu', !(await page.$('#nav-claude')) && !(await page.textContent('#sidebar')).includes('Claude Code'));
        await page.goto(`${B}/settings`);
        await page.click('#st-nav a[data-section="mcp"]');
        step('claude: a section of the settings: what MCP is, the computer and its state', await has('MCP ist eine Schnittstelle', '#st-status-mcp') && await has('debian-werkstatt', '#st-mcp-list') && await has('Nicht eingerichtet', '#st-mcp-list'));
        await pics('0-einstellungen');
        await page.click('#st-mcp-list a');
        await page.waitForURL(`**/settings/mcp/computers/${claude.id}`);
        step('claude: and back', await visible(page, 'a.clc-back[href="/settings/mcp"]'));
        const head = (await page.goto(`${B}/settings/mcp/computers/${claude.id}`)).headers();
        step('claude: no page may show it inside itself', /frame-ancestors 'none'/.test(head['content-security-policy']) && head['x-frame-options'] === 'DENY');
        step('claude: name and state of the computer', await has('Online · Agent 1.3.0', '#clc-state') && await has('debian-werkstatt', '.clc-name'));

        step('claude: an agent that is too old: says so, offers nothing that would wait for ever', await has('Version 1.3.0 kann Claude Code noch nicht verbinden') && !(await page.$('#clc-body .btn-primary')));
        step('claude: the one line that updates it, to copy', (await page.textContent('#clc-body .clc-code code')) === 'wget -qO- https://gate.example.com/agent.sh | sh' && await visible(page, '#clc-body .clc-code button'));
        await pics('0-agent-zu-alt');
        await world({ claude: { version: '1.5.0' } });
        await page.locator('#clc-body button', { hasText: 'Noch einmal prüfen' }).click();
        step('claude: a new agent that has not said yet what it can do is not too old', await has('Der Agent meldet sich gerade neu') && await has('Version 1.5.0') && !(await page.$('#clc-body .btn')));
        await pics('0-agent-meldet-sich');
        await world({ claude: { agent: true } });
        step('claude: the page looks again by itself', await page.waitForSelector('#clc-body a[href="/profile#passkeys"]', { timeout: 20000 }).then(() => true, () => false));

        // ── Without a factor ──
        step('claude: without a factor straight to setting one up', await visible(page, '#clc-body a[href="/profile#passkeys"]') && await visible(page, '#clc-body a[href="/profile#two-factor"]') && !(await page.$('#clc-body button')));
        await pics('1-ohne-faktor');

        // a passkey, by the browser's virtual authenticator
        const cdp = await context.newCDPSession(page);
        await cdp.send('WebAuthn.enable', { enableUI: false });
        await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
        const made = await page.evaluate(async (password) => {
          const o = await window.api.post('/api/v1/profile/passkeys/register/options', { confirm: { password } });
          const response = await window.GCWebAuthn.register(o.data);
          return window.api.post('/api/v1/profile/passkeys/register', { name: 'Handy', response, confirm: { password } });
        }, ADMIN.password);
        step('claude: a passkey is set up', made.ok === true, JSON.stringify(made).slice(0, 200));
        await page.reload();
        step('claude: a new one: says from when on it counts, no way around it', await has('zählt hier ab') && !(await page.$('#clc-body .btn-primary')));
        await world({ claude: { age: 9 } });

        // ── Connecting ──
        await page.reload();
        await visible(page, '#clc-body .btn-primary');
        await pics('2-verbinden');
        await page.click('#clc-body .btn-primary');
        for (const [name, text] of [['root', 'root'], ['Kim Beispiel', 'Konto']]) {
          await page.fill('#clc-account', name);
          await page.press('#clc-account', 'Enter');
          step(`claude: not as „${name}“`, await has(text, '#clc-err'));
        }
        await page.fill('#clc-account', 'demo');
        await pics('3-konto');
        await page.press('#clc-account', 'Enter');
        step('claude: it says what is allowed and asks who you are', await has('demo auf debian-werkstatt', '.gcd-msg'));
        await answer();
        step('claude: the command, without a key', await has('claude mcp add --scope user gatecontrol -- gatecontrol-agent mcp', '.clc-code code') && await has('Wartet', '.clc-dialog [role=status]'));
        await pics('4-befehl');

        // ── Claude Code calls ──
        const from = { 'Content-Type': 'application/json', 'X-Forwarded-For': claude.ip };
        // holds 15 minutes (mcp/keys.js), this scenario may take longer: fetched again in time, as the agent does
        let held = null;
        const key = async () => {
          if (!held || Date.now() - held.at > 8 * 60000) held = { at: Date.now(), key: (await (await fetch(`${B}/api/v1/client/mcp/token`, { method: 'POST', headers: { ...from, Authorization: `Bearer ${claude.token}` }, body: JSON.stringify({ account: 'demo' }) })).json()).token };
          return held.key;
        };
        const read = async (fn) => {
          const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'gc_read', arguments: { function: fn }, _meta: { [`${META}protocolVersion`]: '2026-07-28', [`${META}clientCapabilities`]: {} } } };
          const r = await (await fetch(`${B}/mcp`, { method: 'POST', headers: { ...from, Authorization: `Bearer ${await key()}`, 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/call', 'Mcp-Name': 'gc_read' }, body: JSON.stringify(body) })).json();
          return !!r.result && !r.result.isError;
        };
        step('claude: Claude Code looks something up', await read('peers.list') && await read('routes.list') && await read('peers.list'));
        step('claude: the dialog notices it', await has('Claude ist verbunden', '.clc-dialog [role=status]'));
        await page.click('.clc-dialog .gcd-foot .btn');
        step('claude: connected', await has('Claude ist verbunden') && await has('Konto demo auf debian-werkstatt'));
        const shown = await page.$$eval('.clc-seg button', (l) => l.map((n) => n.textContent + n.getAttribute('aria-pressed')).join());
        step('claude: only what can be used is there, the internet never alone', shown === 'Alleintrue,Ausfalse,Alleintrue,Fragenfalse,Ausfalse,Fragentrue,Ausfalse,Alleinfalse,Fragentrue,Ausfalse,Alleinfalse,Fragentrue,Ausfalse,Fragentrue,Ausfalse,Fragenfalse,Austrue,Fragenfalse,Austrue' && !(await page.$('#clc-body :disabled')) && await has('Zugriff auf Zeit'), shown);
        await pics('5-verbunden');

        // ── What it may do ──
        await page.click('.clc-seg >> nth=0 >> button >> nth=1');
        step('claude: stricter needs no confirmation and counts at once', await until(() => document.querySelector('.clc-seg button:last-child').getAttribute('aria-pressed') === 'true') && !(await page.$('#gcc-ok')) && !(await read('peers.list')));
        await page.click('.clc-seg >> nth=0 >> button >> nth=0');
        await answer();
        step('claude: looser asks who you are', await until(() => document.querySelector('.clc-seg button').getAttribute('aria-pressed') === 'true') && await read('peers.list'));

        // ── It asks ──
        const use = async (name, args) => {
          const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: { [`${META}protocolVersion`]: '2026-07-28', [`${META}clientCapabilities`]: {} } } };
          const r = await (await fetch(`${B}/mcp`, { method: 'POST', headers: { ...from, Authorization: `Bearer ${await key()}`, 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/call', 'Mcp-Name': name }, body: JSON.stringify(body) })).json();
          if (!r.result) throw new Error(`${name}: ${JSON.stringify(r).slice(0, 300)}`);
          return JSON.parse(r.result.content[0].text);
        };
        let made2 = 0;
        const change = (fn, params, reason) => use('gc_change', { steps: [{ function: fn, params }], reason, request_key: `e2e-${String(made2 += 1).padStart(8, '0')}` });
        const { ids } = await world({ claude: { ids: true } });
        const first1 = await change('routes.switch', { id: ids.open, on: true }, 'Der Kunde soll sich den Entwurf der Seite ansehen.');
        await page.reload();
        step('claude: the page of the computer says that it asks', await has('Claude bittet um Erlaubnis') && await visible(page, `#clc-body a[href="/settings/mcp/requests/${first1.request}"]`));
        await page.goto(`${B}/settings/mcp`);
        step('claude: the settings and the menu say that it asks, one click from there', await visible(page, `#st-mcp-requests a[href="/settings/mcp/requests/${first1.request}"]`) && await has('1', '#mcp-nav-badge') && await has('Verbunden', '#st-mcp-list'));
        await pics('7-einstellungen-wartet');
        await page.goto(`${B}/claude-code/${first1.request}`);
        step('claude: a link from before leads to it', page.url().endsWith(`/settings/mcp/requests/${first1.request}`));
        await visible(page, '.clc-askbuttons .btn-primary');
        const words = await page.textContent('#clc-body');
        step('claude: what is going to happen, in the words of GateControl', ['vorschau.example.com', 'debian-werkstatt, 10.8.0.41:3000', 'Alle im Internet', 'Keine', 'Jeder kann diese Seite öffnen', '„Der Kunde soll'].every((x) => words.includes(x)), words);
        await pics('8-anfrage');
        await page.click('.clc-askbuttons .btn-primary');
        step('claude: one press and the passkey: done', await has('Erledigt') && await has('Bestätigt von Kim Beispiel') && !(await page.$('.gcd-dialog')) && (await use('gc_wait', { request: first1.request })).state === 'done');
        await pics('9-erledigt');

        const second = await change('peers.rename', { id: ids.printer, name: 'drucker-werkstatt' }, 'Er steht jetzt in der Werkstatt.');
        await page.goto(`${B}/settings/mcp/requests/${second.request}`);
        await page.click('.clc-askbuttons .btn-primary');
        await has('Erledigt');
        const named = await change('routes.switch', { id: ids.print, on: true }, 'Damit alle „drucken“ können.');
        await page.goto(`${B}/settings/mcp/requests/${named.request}`);
        await visible(page, '.clc-askbuttons .btn-primary');
        const both = await page.textContent('#clc-body');
        step('claude: a device it renamed stands there with its old name, and who gets a copy', both.includes('drucker-werkstatt, 10.8.0.43:631') && /Hieß bis .* „drucker-alt“\. Claude hat es umbenannt/.test(both) && both.includes('Kopie geht an') && both.includes("„Damit alle 'drucken' können.“"), both);
        await pics('11-umbenannt');
        await page.click('.clc-askbuttons .clc-red');
        await has('Abgelehnt');
        // two steps; somebody changes the second place in between
        const half = await use('gc_change', { steps: [{ function: 'routes.switch', params: { id: ids.inner, on: false } }, { function: 'peers.rename', params: { id: ids.phone, name: 'telefon-kim' } }], request_key: 'e2e-halb-0001' });
        await world({ claude: { moved: true } });
        await page.goto(`${B}/settings/mcp/requests/${half.request}`);
        await page.click('.clc-askbuttons .btn-primary');
        step('claude: half carried out: says so and offers the way back', await has('1 von 2 ausgeführt') && await has('Nur zum Teil ausgeführt') && await visible(page, '.clc-askbuttons button:has-text("Rückgängig")'));
        await pics('12-halb');
        const third = await change('routes.switch', { id: ids.inner, on: true });
        await page.goto(`${B}/settings/mcp/requests/${third.request}`);
        await page.click('.clc-askbuttons .clc-red');
        step('claude: rejected, nothing changed', await has('Abgelehnt. Es wurde nichts geändert.') && (await use('gc_wait', { request: third.request })).state === 'rejected');
        await page.goto(`${B}/settings/mcp/requests/req_${'0'.repeat(24)}`);
        step('claude: a request that is not there', await has('Das gibt es nicht mehr'));
        await page.goto(`${B}/settings/mcp/computers/${claude.id}`);
        await has('Claude ist verbunden');

        // ── Web addresses of its own ──
        const address = (name, visible, extra = {}) => use('gc_web_address', { address: name, port: 3000, visible, request_key: `e2e-${String(made2 += 1).padStart(8, '0')}`, ...extra });
        step('claude: without a domain every address asks', (await address('ohne.example.com', 'vpn')).state === 'waiting' && await has('Keine. Claude fragt bei jeder Webadresse.'));
        await page.click('#clc-body button:has-text("Festlegen")');
        await visible(page, '#clc-domain');
        await page.fill('#clc-domain', 'nicht-geprueft.org');
        await page.press('#clc-domain', 'Enter');
        step('claude: a domain GateControl has not verified', await has('nicht geprüft', '#clc-derr'));
        await page.fill('#clc-domain', 'werkstatt.example.com');
        step('claude: the error goes when one types on', (await page.textContent('#clc-derr')) === '');
        await pics('13-domain');
        await page.press('#clc-domain', 'Enter');
        step('claude: what it means, and who you are', await has('unter *.werkstatt.example.com anlegen, nur im VPN und nur für debian-werkstatt', '.gcd-msg'));
        await answer();
        step('claude: the domain is there', await has('*.werkstatt.example.com: Darunter legt Claude Adressen ohne Rückfrage an.'));
        const alone = await address('vorschau.werkstatt.example.com', 'vpn', { hours: 2 });
        step('claude: below it alone', alone.state === 'done' && alone.steps[0].result.url === 'https://vorschau.werkstatt.example.com', JSON.stringify(alone).slice(0, 300));
        await pics('14-bereiche');
        // ── The page of the route says until when it is there ──
        await page.goto(`${B}/routes`);
        await page.waitForFunction(() => !!window.GCEntryEditor);
        await page.evaluate((id) => window.GCEntryEditor.open(id), alone.steps[0].result.id);
        await visible(page, '#ee-claude');
        step('claude: the page of the address says until when it is there', await has('Sie schließt sich von selbst:', '#ee-claude'));
        await pics('18-ende');
        await page.click('#ee-claude-keep');
        step('claude: „Behalten“: no longer Claude’s', await until(() => document.getElementById('ee-claude').hidden) && (await use('gc_change', { steps: [{ function: 'routes.close', params: { address: 'vorschau.werkstatt.example.com' } }], request_key: 'e2e-behalten' })).error === 'not_own');
        await address('entwurf.werkstatt.example.com', 'vpn', { hours: 2 });
        await address('bleibt.werkstatt.example.com', 'vpn');
        await world({ claude: { mail: true } });
        const open1 = await address('kunde.werkstatt.example.com', 'internet', { reason: 'Der Kunde soll sich den Entwurf der Seite ansehen.' });
        await page.goto(`${B}/settings/mcp/requests/${open1.request}`);
        step('claude: the internet always asks, with its end', await has('Neue Webadresse ins Internet stellen') && await has('Von selbst nach 24 Stunden') && await has('dauerhaft in öffentlichen Listen') && await visible(page, 'button:has-text("Lieber mit Anmeldung davor")'));
        await pics('15-neue-adresse');
        await page.click('button:has-text("Lieber mit Anmeldung davor")');
        step('claude: with a sign-in in front: a request of its own', await has('Code per E-Mail an kim@example.com') && !page.url().includes(open1.request) && !(await page.$('button:has-text("Lieber mit")')));
        await pics('16-mit-anmeldung');
        await page.click('.clc-askbuttons .btn-primary');
        step('claude: open, and Claude hears of it by the old number', await has('Erledigt') && (await use('gc_wait', { request: open1.request })).steps[0].result.login === true);
        await world({ claude: { ended: true } });
        step('claude: both ended by themselves', ['kunde', 'vorschau'].every((x) => x) && (await address('kunde.werkstatt.example.com', 'internet')).state === 'waiting');
        // ── On trial: the network of the VPN ──
        await world({ claude: { trial: 'allowed' } });
        const dns = await change('network.dns', { servers: '10.8.0.53' }, 'Der neue Filter läuft auf 10.8.0.53.');
        await page.goto(`${B}/settings/mcp/requests/${dns.request}`);
        step('claude: trial: says before that it counts for three minutes, and from where it can be kept', await has('Gilt zuerst 3 Minuten auf Probe.', '.clc-note b') && await has('mit dem VPN verbunden', '.clc-note b') && await has('10.8.0.1 (GateControl)') && await has('Alle anderen Geräte und solche mit eigenen DNS-Servern behalten ihre') && await has('VPN dort einmal aus- und wieder einzuschalten'), dns.error || '');
        await pics('30-probe-vorher');
        await page.click('.clc-askbuttons .btn-primary');
        step('claude: trial: not from outside the VPN', await has('Netzänderung auf Probe', '#clc-asktitle') && await has('Verbinde dich mit dem VPN', '.clc-clock h3') && await until(() => document.querySelector('.clc-askbuttons .btn-primary').disabled));
        const clock = () => page.evaluate(() => document.querySelector('.clc-clock > b').textContent);
        const t1 = await clock();
        await page.waitForTimeout(2200);
        step('claude: trial: the time runs', /^[23]:\d\d$/.test(t1) && (await clock()) < t1, t1);
        await pics('32-probe-ohne-vpn');
        await page.setExtraHTTPHeaders({ 'X-Forwarded-For': '10.8.0.42' });
        step('claude: trial: the phone still works with the old settings', await has('Verbinde das VPN einmal neu', '.clc-clock h3'));
        await pics('33-probe-neu-verbinden');
        // a file or QR code of now would keep the new servers
        await page.goto(`${B}/peers`);
        await page.waitForSelector(`[data-action="menu"][data-id="${ids.printer}"]:visible`);
        await page.click(`[data-action="menu"][data-id="${ids.printer}"]:visible`);
        step('claude: trial: a file downloaded now keeps the DNS servers: the menu says so', await has('sind neue DNS-Server auf Probe', '#pl-menu'));
        await pics('38-probe-datei');
        await page.goto(`${B}/settings/mcp/requests/${dns.request}`);
        await has('Verbinde das VPN einmal neu', '.clc-clock h3');
        await context.setOffline(true);
        step('claude: trial: no connection: says that nothing has to be done, and the time goes on', await has('Keine Verbindung zu GateControl', '.clc-clock h3') && await has('Diese Seite versucht es weiter') && !(await page.$('.clc-askbuttons')));
        const t2 = await clock();
        await page.waitForTimeout(1500);
        step('claude: trial: also without the server', (await clock()) < t2);
        await pics('34-probe-keine-verbindung');
        await context.setOffline(false);
        await world({ claude: { trial: 'fetched' } });
        step('claude: trial: back again, and the phone has the new settings: „Passt so“', await has('Funktioniert alles?', '.clc-clock h3') && await until(() => !document.querySelector('.clc-askbuttons .btn-primary').disabled));
        await page.waitForTimeout(4500);
        step('claude: trial: the title stays while it looks again', await has('Netzänderung auf Probe', '#clc-asktitle'));
        await pics('31-probe-laeuft');
        await page.click('.clc-askbuttons .btn-primary');
        step('claude: trial: kept', await has('Erledigt') && await visible(page, '.clc-askbuttons button:has-text("Rückgängig")') && (await use('gc_wait', { request: dns.request })).state === 'done');
        const dns2 = await change('network.dns', { servers: '10.8.0.54' });
        await page.setExtraHTTPHeaders({});
        await page.goto(`${B}/settings/mcp/requests/${dns2.request}`);
        await page.click('.clc-askbuttons .btn-primary');
        await has('Verbinde dich mit dem VPN', '.clc-clock h3');
        await world({ claude: { trial: 'over' } });
        step('claude: trial: over, the old state holds', await has('Der alte Stand gilt wieder') && await has('Niemand hat „Passt so“ gedrückt') && await visible(page, 'a:has-text("Zum Protokoll")'));
        await pics('35-probe-zurueck');
        // what a trial does not show stands there before
        const dns3 = await change('network.dns', { servers: '10.8.0.1, 9.9.9.9' });
        await page.goto(`${B}/settings/mcp/requests/${dns3.request}`);
        step('claude: trial: says who sees what the devices look up', await has('Der Server 9.9.9.9 sieht, welche Seiten alle deine Geräte aufrufen, und kann falsche Antworten geben.'), dns3.error || '');
        await pics('36-warnung-dns');
        // ── A device off: whose it is, what lies behind it ──
        const off = await use('gc_change', { steps: [{ function: 'peers.switch', params: { id: ids.printer, on: false } }], reason: 'Er antwortet seit Tagen nicht mehr.', request_key: 'e2e-drucker-aus' });
        await page.goto(`${B}/settings/mcp/requests/${off.request}`);
        step('claude: switching a device off says what happens', await has('Gerät ausschalten') && await has('kommt danach weder in die App noch ins VPN'));
        await pics('20-geraet-aus');
        step('claude: … and that it belongs to nobody', await has('Keiner Person zugeordnet') && await has('Prüfe, ob es dein eigenes ist'));
        await page.click('.clc-askbuttons button:has-text("Ablehnen")');
        await has('Abgelehnt');
        const gone = await use('gc_change', { steps: [{ function: 'peers.switch', params: { id: ids.lost, on: true } }], request_key: 'e2e-verloren-an' });
        await page.goto(`${B}/settings/mcp/requests/${gone.request}`);
        step('claude: switching one on says since when, why and by whom it was off', await has('Von Kim Beispiel ausgeschaltet') && await has('Aus seit') && await has('Jemand hat es ausgeschaltet') && await has('seine App funktioniert wieder, ohne neue Einrichtung'));
        await pics('21-geraet-ein');
        await page.click('.clc-askbuttons button:has-text("Ablehnen")');
        await has('Abgelehnt');
        const house = await use('gc_change', { steps: [{ function: 'peers.switch', params: { id: ids.gateway, on: false } }], request_key: 'e2e-gateway-aus' });
        await page.goto(`${B}/settings/mcp/requests/${house.request}`);
        step('claude: a gateway: says that nobody can tell who needs it', await has('GateControl kann nicht feststellen'));
        await pics('22-gateway-aus');
        await page.click('.clc-askbuttons button:has-text("Ablehnen")');
        await has('Abgelehnt');
        // ── Addresses and hosts of the person ──
        const look = async (fn, params, reason, texts, name) => {
          await world({ claude: { calm: true } });
          const r = await change(fn, params, reason);
          await page.goto(`${B}/settings/mcp/requests/${r.request}`);
          await visible(page, '.clc-askbuttons .btn-primary');
          const all = await page.textContent('#clc-body');
          step(`claude: ${fn}: says what the person has to know`, texts.every((x) => all.includes(x)), all);
          await pics(name);
          await page.click('.clc-askbuttons button:has-text("Ablehnen")');
          await has('Abgelehnt');
        };
        await look('routes.point', { id: ids.open, device: ids.phone, port: 8080 }, 'Die Seite läuft jetzt auf dem anderen Gerät.', ['Führt bisher zu', 'Alle im Internet', 'landet danach bei diesem Ziel'], '23-ziel');
        await look('routes.add_port', { protocol: 'tcp', listen: 2222, device: ids.printer, port: 22, visible: 'internet' }, 'Für die Fernwartung.', ['Port ins Internet öffnen', 'Port 2222', 'fernsteuern'], '24-port');
        await look('routes.delete', { id: ids.inner }, 'Wird nicht mehr gebraucht.', ['Webadresse löschen', 'Alle Einstellungen gehen verloren', 'lässt sich nicht zurücknehmen'], '25-loeschen');
        // ── Who gets in ──
        await world({ claude: { entrance: true } });
        await look('routes.set_sign_in', { id: ids.inner, minutes: 720 }, 'Damit nur du die Seite siehst.', ['Anmeldung vor eine Webadresse stellen', 'Code per E-Mail an kim@example.com', '12 Stunden'], '40-anmeldung');
        await look('routes.set_sign_in', { id: ids.open, email: 'gast@example.com' }, 'Der Kunde soll sich anmelden können.', ['Anmeldung vor einer Webadresse ändern', 'gast@example.com', 'eine andere Adresse als deine'], '41-anmeldung-aendern');
        await look('routes.remove_sign_in', { id: ids.open }, 'Die Seite soll für alle offen sein.', ['Anmeldung vor einer Webadresse entfernen', 'Alle im Internet', 'ohne sich anzumelden'], '42-anmeldung-weg');
        await look('routes.allow_devices', { id: ids.inner, devices: `${ids.phone},${ids.printer}` }, 'Nur diese beiden brauchen sie.', ['welche Geräte eine Webadresse erreichen', 'Darf hinein', 'Alle anderen Geräte'], '43-geraete');
        await look('routes.add_times', { id: ids.open, mode: 'allow', times: 'Mo-Fr 08:00-18:00', label: 'Arbeitszeit' }, 'Abends braucht sie niemand.', ['Zugriffszeit für eine Webadresse anlegen', 'Nur Mo-Fr 08:00-18:00', 'Uhr des Servers'], '44-zeiten');
        const { claude: { link } } = await world({ claude: { entrance: 'link' } });
        await look('routes.end_guest_link', { id: ids.open, link }, 'Der Kunde hat alles gesehen.', ['Freigabe-Link beenden', 'Vorschau für den Kunden', 'sofort abgemeldet'], '45-gastlink');
        await world({ claude: { entrance: 'link' } });
        await look('routes.end_guest_links', { id: ids.open }, 'Das Projekt ist fertig.', ['Alle Freigabe-Links einer Webadresse beenden', '2 Freigabe-Links', 'sofort abgemeldet', 'lässt sich nicht zurücknehmen'], '48-alle-gastlinks');
        const { claude: { rule } } = await world({ claude: { entrance: 'times' } });
        await look('routes.change_times', { id: ids.open, rule, mode: 'allow', times: 'Mo-Sa 08:00-20:00', label: 'Arbeitszeit' }, 'Der Kunde arbeitet auch samstags.', ['Zugriffszeit einer Webadresse ändern', 'Bisherige Zeit', 'Nur Mo-Sa 08:00-20:00'], '50-zeiten-aendern');
        await look('routes.remove_times', { id: ids.open, rule }, 'Die Zeiten braucht niemand mehr.', ['Zugriffszeit einer Webadresse entfernen', 'immer erreichbar'], '51-zeiten-weg');
        await world({ claude: { entrance: 'no_times' } });
        await world({ claude: { entrance: 'list' } });
        await look('routes.allow_devices', { id: ids.open, devices: '' }, 'Der Kunde soll von überall hinein.', ['Zugriffsliste einer Webadresse aufheben', 'Alle im Internet', 'Diese Grenze fällt weg'], '52-liste-weg');
        await world({ claude: { entrance: 'no_list' } });
        await look('routes.refusal', { show: 'elsewhere', url: 'https://www.example.org/hinweis' }, 'Besucher sollen eine Erklärung sehen.', ['Fehlerseite „Nicht gefunden“', 'Weiter zu https://www.example.org/hinweis', 'Prüfe, ob du sie kennst'], '46-sperrseite');
        await look('routes.new_defaults', { access: 'vpn', firewall: false, same_key: 'block' }, 'So passt es besser zu deinem Alltag.', ['Vorgaben des Routenschutzes ändern', 'Gerät ausschalten', 'Das kann auch deins sein'], '49-vorgaben');
        await world({ claude: { entrance: 'off' } });
        await look('routes.accept_risk', { id: ids.open }, 'Die Seite ist absichtlich öffentlich.', ['Warnung des Routenschutzes bestätigen', 'Keine Anmeldung davor', 'warnt dich vor dieser Adresse nicht mehr'], '47-ist-absicht');
        await world({ claude: { entrance: 'wanted' } });
        await look('routes.warn_again', { id: ids.open }, 'Die Seite ist nicht mehr für alle gedacht.', ['Wieder vor einer Webadresse warnen', 'Keine Anmeldung davor'], '53-wieder-warnen');
        // ── The home network ──
        await look('home.open_for_alexa', { gateway: ids.gateway }, 'Alexa soll die Lampen schalten.', ['Alexa koppeln', '60 Sekunden lang jede neue App im Heimnetz und im VPN', 'lässt sich nicht zurücknehmen'], '39-alexa');
        await look('home.switch', { gateway: ids.gateway, feature: 'internet_quality', on: false }, 'Die Messung stört gerade.', ['Internetqualität ausschalten', 'pi-keller', 'nicht mehr aufgezeichnet'], '41-heimnetz-schalter');
        const { ids: more } = await world({ claude: { home: true } });
        await look('home.rename_device', { gateway: ids.gateway, device: ids.inhouse, name: 'Tablet Küche' }, 'So findest du es leichter.', ['Gerät im Heimnetz umbenennen', 'android-7f3a', '02:00:00:00:00:41', 'noch nicht bestätigt'], '40-heimnetz-name');
        await look('home.rename_device', { gateway: ids.gateway, device: more.console, name: 'laptop-alt' }, 'So steht es auf dem Aufkleber.', ['Spielkonsole', 'So heißt auch ein Gerät im VPN'], '42-heimnetz-gleicher-name');
        await look('home.forget_device', { gateway: ids.gateway, device: more.console }, 'Die Konsole ist verkauft.', ['Gerät im Heimnetz vergessen', 'das Profil „Kinder“ nicht mehr', 'gerade pausiert'], '43-heimnetz-vergessen');
        await look('home.switch', { gateway: ids.gateway, feature: 'internet_quality', on: true }, 'Wieder messen.', ['Internetqualität einschalten', 'viermal täglich', 'höchstens 12 GB am Tag', 'gerade offline'], '44-heimnetz-einschalten');
        await look('home.dns_switch', { gateway: ids.gateway, on: false }, 'Eine Seite geht nicht auf.', ['Werbefilter ausschalten', 'Steht das Gateway noch als DNS-Server im Router', 'Kinder', 'Mia Beispiel'], '45-filter-aus');
        await look('home.backup_line', { gateway: ids.gateway, on: true, router: '192.168.9.1' }, 'Damit die Alarme auch ohne Anschluss ankommen.', ['Notleitung einschalten', '3 Minuten auf Probe', '192.168.9.1/24', 'Die Probe beginnt dort erst'], '49-notleitung');
        await look('home.profile_change', { gateway: ids.gateway, profile: 'Kinder', times: 'mon-fri 21:00-07:00 all; sat,sun 22:00-08:00 games', allow_add: 'lernen.example.com' }, 'In den Ferien darf es später werden.', ['Mo–Fr 20:00–21:00: nicht mehr alles gesperrt', 'Sa, So 22:00–08:00: soziale Netzwerke', 'weniger gesperrt als bisher'], '46-filterprofil');
        await look('home.profile_delete', { gateway: ids.gateway, profile: 'Kinder' }, 'Wird nicht mehr gebraucht.', ['Mia Beispiel', 'Regeln des Standardprofils', 'Seiten für Erwachsene'], '47-filterprofil-weg');
        await look('home.dhcp_settings', { gateway: ids.gateway, range_start: '192.168.1.60', range_end: '192.168.1.99', new_hours: 6, dns: 'router' }, 'So bleiben oben Adressen frei.', ['Adressvergabe einstellen', '192.168.1.60 – 192.168.1.99', '6 Stunden', 'Der Werbefilter wirkt für sie nicht mehr'], '52-adressbereich');
        await look('home.dhcp_stop', { gateway: ids.gateway }, 'Der Router soll es wieder machen.', ['Adressvergabe ausschalten', 'Danach vergibt niemand mehr Adressen', 'lässt sich nicht zurücknehmen'], '53-adressvergabe-aus');
        await look('home.house_settings', { gateway: ids.gateway, month_mb: 5000, guests: true }, 'Der Tarif hat jetzt mehr Volumen.', ['Haus-Failover einstellen', '5000 MB', 'für das ganze Heimnetz'], '54-haus');
        await look('home.wlan_guard_switch', { gateway: ids.gateway, on: false }, 'Es kommen zu viele Meldungen.', ['WLAN-Wächter ausschalten', 'meldet das danach niemand mehr'], '55-wlan-waechter');
        await look('home.tv_to_household', { tv: more.tv }, 'Der Fernseher steht im Wohnzimmer.', ['tv-wohnzimmer', 'nicht mehr zu sehen', 'filme.example.com', 'fotos.example.com', 'Wer vor dem Fernseher sitzt', 'nur von Hand'], '48-fernseher');
        // ── Gateways that take over for each other ──
        const { ids: group } = await world({ claude: { pool: true } });
        await look('gateways.update', { id: ids.gateway }, 'Es gibt eine neue Version.', ['Gateway aktualisieren', '1.30.0', '1.31.0', 'pi-garten', 'einige Minuten weg', 'vergibt zu Hause die Adressen', 'das Internet fehlen'], '60-gateway-update');
        await look('pools.gateways', { pool: group.pool, gateways: `${group.second},${ids.gateway}` }, 'Das neue Gateway ist schneller.', ['Gateways eines Verbunds ändern', 'Arbeitet normalerweise', 'Springt ein', 'Das gilt sofort'], '61-verbund-reihenfolge');
        await look('pools.dissolve', { name: 'Zuhause', to: group.second }, 'Das alte Gateway kommt weg.', ['Gateway-Verbund auflösen', 'Führt danach über', 'hängt danach an diesem einen Gateway', 'lässt sich nicht zurücknehmen'], '62-verbund-weg');
        await world({ claude: { pool: false } });
        // ── Zigbee ──
        await world({ claude: { zigbee: 'deconz' } });
        await look('home.pair_zigbee', { gateway: ids.gateway }, 'Du willst den neuen Bewegungsmelder für den Keller einbinden.', ['Neues Zigbee-Gerät anlernen', '3 Minuten', 'auch ein fremdes'], '80-zigbee-anlernen');
        await world({ claude: { calm: true } });
        const night = await change('home.plan_channel', { gateway: ids.gateway, channel: 25 }, 'Kanal 11 wird vom WLAN gestört, im Schlafzimmer reagieren die Lampen spät.');
        step('claude: the channel is asked for', !!night.request, JSON.stringify(night));
        await page.goto(`${B}/claude-code/${night.request}`);
        await visible(page, '.clc-askbuttons .btn-primary');
        step('claude: the channel changes at night, and whom it hits', await has('11, gestört durch WLAN') && await has('25, von GateControl empfohlen') && await has('03:00 Uhr, Zeit in') && await has('Am Strom: 6, mit Batterie: 14') && await has('Rauchmelder Flur, Rauchmelder Schlafzimmer, Wassermelder Bad') && await has('Der Hausalarm dann scharf ist') && await has('nimm das Gateway kurz vom Strom'), await page.textContent('#clc-body'));
        await pics('81-zigbee-kanal');
        await page.click('.clc-askbuttons .btn-primary');
        step('claude: the change is planned', await has('Erledigt'), await page.textContent('#clc-body'));
        await look('home.cancel_channel', { gateway: ids.gateway }, 'Ihr habt heute Nacht Besuch, der Wechsel soll warten.', ['Geplanten Kanalwechsel abbrechen', '03:00 Uhr, Zeit in', 'Kanal 11'], '82-zigbee-abbrechen');
        const { ids: zigbee } = await world({ claude: { zigbee: 'zigbee2mqtt' } });
        await look('home.remove_zigbee', { gateway: ids.gateway, device: zigbee.plug }, 'Die Steckdose ist kaputt und steht nur noch als Fehler in der Liste.', ['Zigbee-Gerät entfernen', 'Steckdose Keller', 'IKEA E1603', 'Andere Geräte funken vielleicht über dieses'], '83-zigbee-entfernen');
        await world({ claude: { zigbee: false } });
        // ── Backup and updates ──
        await world({ claude: { backup: 'fresh' } });
        await look('backups.run', {}, 'Ich will vor der Änderung an den Webadressen einen Stand zum Zurückgehen.', ['Sicherung starten', 'NAS im Keller', 'Nur die neueste', 'Ältere Sicherungen werden danach gelöscht'], '70-sicherung');
        await look('server.update', {}, 'Die neue Version behebt den Fehler mit der Pinnwand.', ['GateControl aktualisieren', '1.406.0', '1.407.0', 'Geprüft, lesbar und vollständig', 'Das VPN wird getrennt', 'auch außerhalb des Wartungsfensters'], '71-update');
        await world({ claude: { calm: true } });
        const verify = await change('backups.verify', { target: 1 }, 'Die Sicherung wurde seit dem Umzug des NAS nicht geprüft.');
        await page.goto(`${B}/settings/mcp/requests/${verify.request}`);
        await visible(page, '.clc-askbuttons .btn-primary');
        await pics('72-sicherung-pruefen');
        await page.click('.clc-askbuttons .btn-primary');
        step('claude: what the check found out', await has('Erledigt') && await has('Ergebnis') && await has('Lesbar und vollständig') && await has('Geräte: 14, Webadressen: 23, Personen: 4') && await has('48 MB'), await page.textContent('#clc-body'));
        await pics('73-ergebnis');
        await world({ claude: { backup: 'old' } });
        await look('server.update', {}, 'Die neue Version behebt den Fehler mit der Pinnwand.', ['23 Tage alt', 'Starte vor dem Update zuerst eine neue', 'Liegt nur auf diesem Server'], '74-update-alte-sicherung');
        await world({ claude: { more: true } });
        await page.goto(`${B}/settings/mcp/computers/${claude.id}`);
        step('claude: something was added, or it was too much: says why it asks again', await has('kann Claude jetzt mehr als vorher') && await has('in kurzer Zeit sehr viel geändert'));
        await pics('17-fragt-wieder');
        await page.click('.clc-seg >> nth=1 >> button >> nth=0');
        await answer();
        step('claude: „Allein“ chosen again', await until(() => ![...document.querySelectorAll('.clc-note')].some((x) => x.textContent.includes('jetzt mehr als vorher'))));

        // ── The log ──
        await world({ claude: { reads: true } });
        await page.click('#clc-body .btn:has-text("Protokoll")');
        step('claude: the log says how much, in which areas, and what was changed by whom', await has('Nachgesehen') && await has('Bereiche: 2') && await has('drucker-alt heißt jetzt drucker-werkstatt') && await has('Von dir bestätigt') && await has('Webadresse von selbst geschlossen') && await has('1 von 2 ausgeführt') && await has('Abgelehnt') && await has('Zugang angelegt') && await has('von Kim Beispiel'));
        await page.click('.clc-log summary');
        step('claude: … and what exactly', await has('(3)', '.clc-log details'));
        await pics('6-protokoll');
        await page.click('.clc-kinds button >> nth=1');
        step('claude: only the changes', !(await page.textContent('.clc-log')).includes('Nachgesehen') && await has('Webadresse geöffnet', '.clc-log'));
        await page.click('.clc-asked:has-text("drucker-alt") .btn');
        step('claude: taking back shows what it does and asks', await has('Rückgängig machen?', '#clc-asktitle') && await has('drucker-alt') && await visible(page, '.clc-askbuttons .btn-primary'));
        await pics('10-rueckgaengig');
        await page.click('.clc-askbuttons .btn-primary');
        step('claude: taken back', await has('Erledigt'));
        await page.click('.clc-askbuttons a');
        step('claude: the log knows', await has('Zurückgenommen', '.clc-log') && await has('Rückgängig: Name eines Geräts geändert', '.clc-log'));
        await page.click('.clc-logtop .btn');

        // a gateway on trial: it is away, comes back and has the change, and goes back
        await world({ claude: { calm: true } });
        const filter = await change('home.dns_switch', { gateway: ids.gateway, on: false }, 'Eine Seite geht nicht auf.');
        await page.goto(`${B}/settings/mcp/requests/${filter.request}`);
        await page.click('.clc-askbuttons .btn-primary');
        step('claude: gateway on trial: away, so it has not begun', await has('Die Probe hat noch nicht begonnen', '.clc-clock h3') && await has('pi-keller ist offline') && await until(() => document.querySelector('.clc-askbuttons .btn-primary').disabled));
        await pics('50-gateway-offline');
        await world({ claude: { trial: 'gateway' } });
        step('claude: gateway on trial: it has the change: „Passt so“', await has('Funktioniert alles?', '.clc-clock h3') && await has('im WLAN eine Seite') && await until(() => !document.querySelector('.clc-askbuttons .btn-primary').disabled));
        await page.click('.clc-askbuttons button:has-text("Jetzt zurückstellen")');
        step('claude: gateway on trial: put back, and says that the gateway has not confirmed it yet', await has('Der alte Stand gilt wieder') && await has('pi-keller hat den alten Stand noch nicht bestätigt'));
        await pics('51-gateway-zurueck');
        // the backup line jumps in while it is on trial: nothing goes back by itself
        const emergency = await change('home.backup_line', { gateway: ids.gateway, on: true, router: '192.168.9.1' }, 'Damit die Alarme auch ohne Anschluss ankommen.');
        await page.goto(`${B}/settings/mcp/requests/${emergency.request}`);
        await page.click('.clc-askbuttons .btn-primary');
        await has('Funktioniert alles?', '.clc-clock h3') || await has('Das Gateway übernimmt die Änderung', '.clc-clock h3');
        await world({ claude: { trial: 'line' } });
        step('claude: gateway on trial: on the backup line it waits for the main line, and putting back by hand warns', await has('Zurückgestellt wird, sobald der Hauptanschluss wieder läuft', 'h3') && await has('ist es weg, bis der Hauptanschluss wieder läuft') && await visible(page, '.clc-askbuttons button:has-text("Trotzdem jetzt zurückstellen")'));
        await pics('57-wartet-auf-hauptanschluss');
        await world({ claude: { trial: 'line_over' } });
        await world({ claude: { trial: 'over' } });
        step('claude: gateway on trial: the main line is back, so is the old state', await has('Der alte Stand gilt wieder'));
        await page.goto(`${B}/settings/mcp/computers/${claude.id}`);

        // ── Stopping ──
        await page.click('#clc-body .clc-red:has-text("Stoppen")');
        step('claude: stopped at once', await has('überall gestoppt') && !(await read('peers.list')) && !(await page.$('.clc-switch')));
        await pics('7-gestoppt');
        await page.click('.clc-tolog');
        await page.click('.clc-asked:has-text("vorschau.example.com") button');
        step('claude: stopped, and the person takes back all the same', await has('Rückgängig machen?', '#clc-asktitle') && await visible(page, '.clc-askbuttons .btn-primary'));
        await page.click('.clc-askbuttons .btn-primary');
        step('claude: … the web address is off again', await has('Erledigt') && (await world({ claude: { ids: true } })).ids.on === 0);
        await page.goto(`${B}/settings/mcp/computers/${claude.id}`);
        await page.click('#clc-body .btn-primary');
        await answer();
        step('claude: allowed again only with the passkey', await has('Claude ist verbunden') && await read('peers.list'));

        // ── Something personal: one kind, for a while ──
        const see = (fn, params, reason) => use('gc_read', { function: fn, ...(params ? { params } : {}), ...(reason ? { reason } : {}) });
        await world({ claude: { clear: true, calls: true } });
        const wants = await see('logs.activity', null, 'Ich suche, wann das Gateway gestern ausgefallen ist.');
        await page.goto(`${B}/settings/mcp/requests/${wants.request}`);
        await visible(page, '.clc-askbuttons .btn-primary');
        const said = await page.textContent('#clc');
        step('claude: personal: what Claude would see, what not, and for how long', ['Claude möchte Persönliches sehen', 'Aktivitätsprotokoll', 'Claude sieht', 'Dazu', 'Nicht dabei', 'Einträge anderer Personen', 'auch deine nicht', 'zur Verarbeitung an Anthropic', 'weitergeben', 'Ich suche, wann', 'Wie lange?', 'Endet von selbst um', 'Gilt nur für diese Art'].every((x) => said.includes(x)) && (await page.$$eval('.clc-seg.wide button', (l) => l.map((n) => n.textContent + n.getAttribute('aria-pressed')).join())) === '15 Minfalse,1 Stdtrue,8 Stdfalse,24 Stdfalse', said);
        await pics('60-persoenlich-aktivitaeten');
        const ends = () => page.textContent('.clc-seg.wide + p');
        const one = await ends();
        await page.click('.clc-seg.wide button >> nth=0');
        step('claude: personal: another time, another end', (await ends()) !== one);
        await page.click('.clc-askbuttons .btn-primary');
        step('claude: personal: allowed, says until when, and Claude can read', await has('Erledigt') && await has('Claude sieht das bis') && Array.isArray(((await see('logs.activity')).result || {}).entries));
        const wants2 = await see('home.devices', { id: ids.gateway }, 'Ich möchte den Geräten verständliche Namen geben.');
        await page.goto(`${B}/settings/mcp/requests/${wants2.request}`);
        step('claude: personal: the home network, whose devices tell what', await has('Geräte im Heimnetz') && await has('Bei deinen Geräten') && await has('Wann Geräte anderer Personen da sind'));
        await pics('61-persoenlich-heimnetz');
        await page.click('.clc-seg.wide button >> nth=2');
        await page.click('.clc-askbuttons .btn-primary');
        await has('Erledigt');
        await page.goto(`${B}/settings/mcp/computers/${claude.id}`);
        step('claude: personal: the page says what runs and until when', await has('Claude sieht gerade Persönliches') && await has('Noch 15 Minuten, bis') && await has('Noch 8 Stunden, bis'));
        await pics('62-persoenlich-laeuft');
        await page.click('.clc-row:has-text("Aktivitätsprotokoll") button');
        step('claude: personal: ended at once, the other kind goes on', await until(() => !document.getElementById('clc-body').textContent.includes('Aktivitätsprotokoll')) && await has('Noch 8 Stunden') && (await see('logs.activity')).state === 'waiting' && !!(await see('home.devices', { id: ids.gateway })).result);

        // ── Access for a while ──
        await world({ claude: { clear: true, calls: true } });
        step('claude: for a while: no band before', await page.$eval('#claude-band', (n) => n.hidden));
        await page.click('#clc-body a:has-text("Einschalten")');
        await visible(page, '.clc-askbuttons .btn-primary');
        step('claude: for a while: without a device that is told only the short ones', (await page.$$eval('.clc-seg.wide button', (l) => l.map((n) => n.disabled).join())) === 'false,false,true,true' && await has('wenn eines deiner Geräte Mitteilungen bekommt'));
        await world({ claude: { hears: true } });
        await page.reload();
        await visible(page, '.clc-askbuttons .btn-primary');
        const all5 = await page.textContent('#clc-body');
        step('claude: for a while: what runs, what still asks, an hour, and a backup first', ['Ohne Rückfrage', 'Eigene Webadressen', 'unter deiner Domain für Claude', 'Fragt weiter', 'Alle anderen Webadressen, alles, was ins Internet öffnet, Löschen', 'Bleiben aus', 'endet der Zugriff von selbst und du bekommst eine Mitteilung', 'Vorher legt GateControl eine Sicherung an'].every((x) => all5.includes(x)) && (await page.$$eval('.clc-seg.wide button', (l) => l.map((n) => `${n.disabled}${n.getAttribute('aria-pressed')}`).join())) === 'falsefalse,falsetrue,falsefalse,falsefalse', all5);
        await pics('63-zeit-einschalten');
        await world({ claude: { lacks: true } });
        await page.click('.clc-askbuttons .btn-primary');
        step('claude: for a while: the backup lacks something: says what, and is not on', await has('Die Sicherung ist nicht vollständig') && await has('Fotos') && await has('Trotzdem einschalten') && await page.$eval('#claude-band', (n) => n.hidden));
        await pics('68-zeit-sicherung-fehlt');
        await world({ claude: { lacks: false } });
        await page.click('.clc-askbuttons .btn-primary');
        await page.waitForURL(`**/settings/mcp/computers/${claude.id}`, { timeout: 30000 });
        step('claude: for a while: on, with the band and the time', await has('Claude arbeitet ohne Rückfrage', '.clc-clock') && await has('auf debian-werkstatt, noch 60 Minuten', '#claude-band'));
        const tries = [await change('peers.rename', { id: ids.printer, name: 'drucker-eg' }), await change('peers.rename', { id: ids.phone, name: 'telefon-kim' }), await address('probe.werkstatt.example.com', 'vpn')];
        step('claude: for a while: everyday changes run at once', tries.every((x) => x.state === 'done'), JSON.stringify(tries).slice(0, 400));
        step('claude: for a while: an address of the person asks', (await change('routes.add', { address: 'entwurf.example.com', device: ids.phone, port: 8080, visible: 'vpn' })).state === 'waiting' && (await change('routes.point', { id: ids.open, device: claude.id, port: 8080 })).state === 'waiting');
        await world({ claude: { clear: true } });
        step('claude: for a while: the internet still asks', (await change('routes.add', { address: 'offen.example.com', device: ids.phone, port: 8080, visible: 'internet' })).state === 'waiting');
        await world({ claude: { clear: true } });
        await page.reload();
        step('claude: for a while: counts them', await has('Bisher 3 Änderungen'));
        await pics('64-zeit-laeuft');
        await page.goto(`${B}/dashboard`);
        step('claude: for a while: the band is on every page', await visible(page, '#claude-band button'));
        await pics('65-zeit-band');
        await page.goto(`${B}/settings/mcp/computers/${claude.id}`);
        await has('Bisher 3 Änderungen');
        await world({ claude: { timeUp: true } });
        await page.waitForURL(`**/settings/mcp/access/*/changes`, { timeout: 20000 });
        step('claude: for a while: over: says so by itself, and what stays', await has('Claude fragt jetzt wieder') && await has('Zeit abgelaufen um') && await has('Das bleibt') && await has('2 × Name eines Geräts geändert') && await has('probe.werkstatt.example.com') && await until(() => document.getElementById('claude-band').hidden) && (await change('peers.rename', { id: ids.printer, name: 'drucker-og' })).state === 'waiting');
        await pics('66-zeit-beendet');
        await page.click('button:has-text("Alles zurücknehmen")');
        step('claude: for a while: everything taken back with one passkey', await has('nichts geändert, was noch gilt') && !(await page.$('button:has-text("zurücknehmen")')));
        await pics('67-zeit-zurueckgenommen');
        // ended from any page, without a question
        await page.goto(`${B}/settings/mcp/computers/${claude.id}`);
        await page.click('#clc-body a:has-text("Einschalten")');
        await visible(page, '.clc-askbuttons .btn-primary');
        await page.click('.clc-seg.wide button >> nth=0');
        await page.click('.clc-askbuttons .btn-primary');
        await page.waitForURL(`**/settings/mcp/computers/${claude.id}`, { timeout: 30000 });
        await page.goto(`${B}/dashboard`);
        await page.click('#claude-band button');
        step('claude: for a while: ended at once from another page', await until(() => document.getElementById('claude-band').hidden) && !(await page.$('.gcd-dialog')) && (await change('peers.rename', { id: ids.phone, name: 'telefon-x' })).state === 'waiting');
        await world({ claude: { clear: true } });
        await page.goto(`${B}/settings/mcp/computers/${claude.id}`);
        await has('Claude ist verbunden');
        await page.click('.clc-switch');
        step('claude: switched off', await has('ausgeschaltet') && !(await read('peers.list')));

        // ── From the list of devices ──
        await page.goto(`${B}/peers`);
        const menu = async (id) => { await page.click(`#pl-results [data-action="menu"][data-id="${id}"]`); await visible(page, '#pl-menu'); return !!(await page.$('#pl-menu-claude')); };
        const phone = await menu(claude.id + 1);
        await page.reload();
        step('claude: in the menu of the Linux computer, not of a phone', !phone && await menu(claude.id));

        // ── Claude in the cloud: off, switched on with the passkey, the address ──
        await page.goto(`${B}/settings/mcp`);
        await page.waitForSelector('#st-mcp-cloud a');
        step('claude: cloud: off at first, and the way to it from the settings', await has('Aus', '#st-mcp-cloud') && await has('Einrichten', '#st-mcp-cloud'));
        await pics('91-cloud-einstellungen');
        await page.click('#st-mcp-cloud a');
        await page.waitForSelector('#clc-body .btn-primary');
        step('claude: cloud: what it is, before it is on', await has('Ausgeschaltet') && await has('Anthropic: alles, was Claude hier nachsieht'));
        await pics('92-cloud-aus');
        await page.click('#clc-body .btn-primary');
        await page.waitForSelector('.gcd-dialog .clc-good');
        step('claude: cloud: a name is suggested and checked', /^claude\./.test(await page.inputValue('#clc-cloudname')) && await has('Der Name zeigt auf GateControl', '.gcd-dialog'));
        await page.fill('#clc-cloudname', 'kein name');
        await page.waitForSelector('.gcd-dialog .clc-err:not(:empty)');
        step('claude: cloud: not with a name that does not work', await page.isDisabled('.gcd-dialog .btn-primary'));
        await page.fill('#clc-cloudname', 'claude.example.com');
        await page.waitForSelector('.gcd-dialog .clc-good:not(:empty)');
        await pics('93-cloud-einschalten');
        await page.click('.gcd-dialog .btn-primary');
        await page.waitForSelector('#clc-body .clc-code');
        step('claude: cloud: on, her address, and what to do with it', /^https:\/\/claude\.example\.com\/mcp\/[a-z2-7]{26}$/.test(await page.textContent('#clc-body .clc-code code')) && await has('Noch 30 Minuten'));
        await pics('94-cloud-adresse');

        // ── Claude in the cloud wants to be let in ──
        const cloud = (await world({ claude: { cloud: true } })).ids;
        await page.goto(`${B}/settings/mcp/connect/${cloud.ticket}`);
        step('claude: cloud: who asks, where it goes back to, as whom', await has('claude.ai') && await has('Kim Beispiel') && await has('30 Tage') && await has('geht an Anthropic'));
        step('claude: cloud: only the state is allowed to begin with', (await page.$$eval('.clc-switch', (l) => l.map((x) => x.checked).join())) === 'true,false,false,false,false,false');
        await pics('90-cloud-zustimmung');
        await page.route('https://claude.ai/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<p>Claude</p>' }));
        for (const x of ['see-home', 'see-addresses', 'changes']) await page.click(`label[for="clc-${x}"]`);
        await page.click('.clc-askbuttons .btn-primary');
        await page.waitForURL('https://claude.ai/api/mcp/auth_callback?**', { timeout: 20000 });
        const code = new URL(page.url()).searchParams.get('code');
        step('claude: cloud: agreed with the passkey, back to Claude with a code and what it gave along', /^gco_/.test(new URL(page.url()).searchParams.get('code')) && new URL(page.url()).searchParams.get('state') === 'e2e');
        await page.goto(`${B}/settings/mcp/connect/${cloud.ticket}`);
        step('claude: cloud: once only', await has('Diese Anfrage gibt es nicht mehr'));
        step('claude: cloud: the code gives keys that work', (await world({ claude: { cloudCode: code } })).ids.works);
        await page.goto(`${B}/settings/mcp/cloud`);
        await page.waitForSelector('#clc-body .clc-seg');
        step('claude: cloud: who is connected, until when, and with which passkey', await has('Kim Beispiel (du)') && await has('gilt bis') && await has('bestätigt mit'));
        const sees = () => page.$$eval('#clc-body .clc-seg button:first-child', (l) => l.map((x) => x.getAttribute('aria-pressed')).join());
        step('claude: cloud: what she chose', (await sees()) === 'true,true,false,true,false,true,false,false,true', await sees());
        await pics('95-cloud-verbunden');
        await page.click('#clc-body .clc-seg[aria-label="Ins Internet öffnen"] button:first-child');
        await page.click('#gcc-ok');
        await page.waitForSelector('#clc-body .clc-seg[aria-label="Ins Internet öffnen"] button:first-child[aria-pressed="true"]');
        step('claude: cloud: opening to the internet only after her passkey, and not without what it may see', await page.isDisabled('#clc-body .clc-seg[aria-label="Geräte und Gateways"] >> nth=1 >> button:first-child'));

        // ── a request from there ──
        const wish = (await world({ claude: { cloudAsk: true } })).ids.request;
        await page.goto(`${B}/settings/mcp/requests/${wish}`);
        await page.waitForSelector('.clc-askbuttons .btn-primary');
        step('claude: cloud: the request says where it came from and which passkey counts', await has('Aus einer Cloud-Sitzung oder der Claude-App') && await has('Dafür gilt nur der Passkey') && await has('Angefragt über den Zugang von Kim Beispiel'));
        await pics('97-cloud-anfrage');
        await page.click('.clc-askbuttons .btn-primary');
        await page.waitForSelector('#clc-body .clc-dot.green');
        step('claude: cloud: confirmed and done', await has('Zum Protokoll') || await has('Protokoll'));
        await page.goto(`${B}/settings/mcp/cloud`);
        await page.waitForSelector('#clc-body .clc-seg');
        await page.click('#clc-body .clc-seg[aria-label="Zustand und Störungen"] button:last-child');
        await page.waitForFunction(() => document.querySelector('#clc-body .clc-seg button:first-child').getAttribute('aria-pressed') === 'false');
        step('claude: cloud: less goes at once', (await sees()).startsWith('false,true,false,true,false,'), await sees());
        await page.click('#clc-body .clc-tolog');
        step('claude: cloud: its log', await has('Nachgesehen') && await has('Zugang angelegt'));
        await pics('96-cloud-protokoll');
        await page.goBack();
        await page.waitForSelector('#clc-body .clc-seg');
        await page.click('#clc-body .clc-card:first-child .clc-red');
        step('claude: cloud: off asks first', await has('Danach müssen sich alle neu verbinden', '.gcd-dialog'));
        await page.click('.gcd-dialog .btn-danger');
        await page.waitForSelector('#clc-body :text("Ausgeschaltet. Zum Weitermachen")');
        step('claude: cloud: off for everybody', await has('Neu verbinden'));

        // ── Removing the access ──
        await page.goto(`${B}/settings/mcp/computers/${claude.id}`);
        await page.click('#clc-body .clc-red:has-text("Zugang entfernen")');
        step('claude: removing says which addresses stay', await has('bleibt.werkstatt.example.com', '.clc-stay') && await visible(page, '#clc-closeall'));
        await pics('19-entfernen');
        await page.check('#clc-closeall');
        await page.click('.gcd-dialog .btn-danger');
        step('claude: removed, and the addresses with it', await visible(page, '#clc-body .btn-primary') && (await world({ claude: { ids: true } })).ids.web === 0);
        step('claude: no errors in the page', errors.length === 0, errors.join(' | '));
      } catch (e) {
        await shot(page, 'claude-crash');
        step('claude: the scenario ran through', false, String(e && e.stack).slice(0, 700));
      } finally {
        await context.close();
        await app.stop();
      }
    },
  };
};
