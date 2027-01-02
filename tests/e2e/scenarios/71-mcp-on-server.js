'use strict';

// Claude Code on the computer GateControl itself runs on (docs/feature-mcp.md „Auf dem Server-Rechner“): the page says what that means, asks when
// GateControl cannot see it, and only another device in the VPN confirms. The way there in general: 56-claude-code.js.

const { startApp } = require('../assistant-app');

const ADMIN = { username: process.env.GC_ADMIN_USER || 'e2e_admin', password: process.env.GC_ADMIN_PASSWORD || 'E2eTest!Pass123' };
const META = 'io.modelcontextprotocol/';
const WARNS = '.clc-note[data-on-server]';

module.exports = (ctx) => {
  const { step, visible, shot } = ctx;
  return {
    async claudeserver(first) {
      const app = await startApp('localhost', 'app-setup.js');
      step('claudeserver: the app is up', app.up, app.up ? '' : app.log());
      if (!app.up) { await app.stop(); return; }
      const B = app.base;
      const world = async (b) => { const r = await (await fetch(`${B}/__setup`, { method: 'POST', body: JSON.stringify(b) })).json(); if (r.error) throw new Error(r.error); return r; };
      const context = await first.context().browser().newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, locale: 'de-DE' });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e).slice(0, 200)));
      const until = (fn, arg, ms = 12000) => page.waitForFunction(fn, arg, { timeout: ms }).then(() => true, () => false);
      const has = (text, sel = '#clc-body') => until(([t, s]) => [...document.querySelectorAll(s)].some((n) => n.textContent.includes(t)), [text, sel]);
      const from = (ip) => context.setExtraHTTPHeaders(ip ? { 'X-Forwarded-For': ip } : {});
      const pics = async (name) => {
        for (const [w, h, size] of [[1280, 900, 'pc'], [390, 844, 'handy']]) {
          await page.setViewportSize({ width: w, height: h });
          await page.waitForTimeout(350);
          step(`claudeserver: ${name}: nothing is wider than the window (${w})`, await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
          await shot(page, `claudeserver-${name}-${size}`, false);
        }
        await page.setViewportSize({ width: 1280, height: 900 });
      };
      const answer = async () => { await page.waitForSelector('#gcc-ok:not(:disabled)', { timeout: 9000 }); await page.click('#gcc-ok'); };
      try {
        const { claude } = await world({ claude: { init: true } });
        await world({ claude: { agent: true, server: 'no' } });
        await page.goto(`${B}/login`);
        await page.fill('input[name="username"]', ADMIN.username);
        await page.fill('input[name="password"]', ADMIN.password);
        await Promise.all([page.waitForNavigation(), page.click('button[type="submit"]')]);
        const at = `${B}/settings/mcp/computers/${claude.id}`;
        await page.goto(at);
        const cdp = await context.newCDPSession(page);
        await cdp.send('WebAuthn.enable', { enableUI: false });
        await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
        const made = await page.evaluate(async (password) => {
          const o = await window.api.post('/api/v1/profile/passkeys/register/options', { confirm: { password } });
          const response = await window.GCWebAuthn.register(o.data);
          return window.api.post('/api/v1/profile/passkeys/register', { name: 'Handy', response, confirm: { password } });
        }, ADMIN.password);
        step('claudeserver: a passkey is set up', made.ok === true, JSON.stringify(made).slice(0, 200));
        await world({ claude: { age: 9 } });

        await page.goto(at);
        step('claudeserver: another computer: no word of it', await visible(page, '#clc-body .btn-primary') && !(await page.$(WARNS)));

        // GateControl cannot see it: the person says so
        await world({ claude: { server: 'ask' } });
        await page.goto(at);
        await page.click('#clc-body .btn-primary');
        await visible(page, '#clc-on-server');
        step('claudeserver: cannot be seen: asks, and warns only then', await page.$eval(`.clc-dialog ${WARNS}`, (n) => n.hidden));
        await page.fill('#clc-account', 'demo');
        await page.press('#clc-account', 'Enter');
        step('claudeserver: not without an answer', await has('Wähle oben Ja oder Nein', '#clc-err') && !(await page.$('#gcc-ok')));
        await pics('0-ohne-antwort');
        await page.click('#clc-on-server button >> nth=0');
        step('claudeserver: yes: what it means', await has('root werden oder Docker benutzen', `.clc-dialog ${WARNS}:not([hidden])`));
        await pics('1-gefragt');

        // it can: said before anybody connects it
        await world({ claude: { server: 'yes' } });
        await page.goto(at);
        step('claudeserver: seen: what it means, before connecting', await has('root werden oder Docker benutzen', WARNS));
        await pics('2-vorher');
        await page.click('#clc-body .btn-primary');
        await page.fill('#clc-account', 'demo');
        step('claudeserver: seen: no question about it', !(await page.$('#clc-on-server')) && await has('root werden oder Docker benutzen', `.clc-dialog ${WARNS}`));
        await page.press('#clc-account', 'Enter');
        step('claudeserver: not from outside of the VPN', await has('mit einem anderen Gerät über das VPN', '#clc-err'));
        await from('10.8.0.42');
        await page.press('#clc-account', 'Enter');
        await answer();
        step('claudeserver: from a phone in the VPN it is connected', await has('claude mcp add', '.clc-code code'));
        await page.click('.clc-dialog .gcd-foot .btn');
        step('claudeserver: the page goes on saying it', await has('root werden oder Docker benutzen', `#clc-body ${WARNS}`));
        await pics('3-zugang');

        // a request
        const headers = { 'Content-Type': 'application/json', 'X-Forwarded-For': claude.ip };
        const { token } = await (await fetch(`${B}/api/v1/client/mcp/token`, { method: 'POST', headers: { ...headers, Authorization: `Bearer ${claude.token}` }, body: JSON.stringify({ account: 'demo' }) })).json();
        const printer = await page.evaluate(async () => (await window.api.get('/api/v1/peers')).peers.find((p) => p.name === 'drucker-alt').id);
        const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'gc_change', arguments: { steps: [{ function: 'peers.rename', params: { id: printer, name: 'drucker-werkstatt' } }], reason: 'Der Name passt nicht mehr.', request_key: 'e2e-server-0001' }, _meta: { [`${META}protocolVersion`]: '2026-07-28', [`${META}clientCapabilities`]: {} } } };
        const r = await (await fetch(`${B}/mcp`, { method: 'POST', headers: { ...headers, Authorization: `Bearer ${token}`, 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/call', 'Mcp-Name': 'gc_change' }, body: JSON.stringify(body) })).json();
        const asked = r.result ? JSON.parse(r.result.content[0].text) : {};
        step('claudeserver: Claude asks', asked.state === 'waiting', JSON.stringify(r).slice(0, 300));
        const open = await page.evaluate(async () => (await window.api.get('/api/v1/mcp/requests?state=open')).requests[0].id);
        await from(null);
        await page.goto(`${B}/claude-code/${open}`);
        step('claudeserver: without the VPN: how to get there, and only „Ablehnen“', await has('Öffne die Mitteilung, während das VPN an ist', '.clc-note') && (await page.$$('.clc-askbuttons .btn')).length === 1);
        await pics('4-anfrage');
        await from('10.8.0.42');
        await page.reload();
        await page.click('.clc-askbuttons .btn-primary');
        step('claudeserver: from the phone in the VPN it is confirmed', await until(() => !document.querySelector('.clc-askbuttons .btn-primary')) && await has('drucker-werkstatt', 'body'));
        // Claude in the cloud wants to be let in as well
        const way = (await world({ claude: { cloud: true } })).ids;
        await from(null);
        await page.goto(`${B}/settings/mcp/connect/${way.ticket}`);
        step('claudeserver: the cloud: without the VPN what to do, and only „Ablehnen“', await has('richte unter „Geräte“ eins ein', '.clc-note') && (await page.$$('.clc-askbuttons .btn')).length === 1);
        await pics('5-cloud');
        await page.evaluate(() => window.api.del('/api/v1/mcp/cloud/open'));
        await page.goto(`${B}/settings/mcp/cloud`);
        step('claudeserver: the page of the cloud says it, and offers only to switch off', await has('richte unter „Geräte“ eins ein') && await has('Ausschalten') && !(await page.$('#clc-body .btn-primary')));
        await pics('6-cloud-seite');
        const next = (await world({ claude: { cloud: true } })).ids;
        await from('10.8.0.42');
        await page.goto(`${B}/settings/mcp/connect/${next.ticket}`);
        step('claudeserver: the cloud: from the phone in the VPN it can be allowed', await until(() => document.querySelectorAll('.clc-askbuttons .btn').length === 2) && !(await page.textContent('#clc-body')).includes('richte unter „Geräte“ eins ein'));
        // the access on the server is taken away: for a day it goes on, and the page says until when
        await from(null);
        await page.evaluate(async () => { const a = (await window.api.get('/api/v1/mcp')).accesses.find((x) => x.onServer); await window.api.del(`/api/v1/mcp/accesses/${a.id}`); await window.api.del('/api/v1/mcp/cloud/open'); });
        await page.goto(`${B}/settings/mcp/cloud`);
        step('claudeserver: taken away: from when on it works from anywhere again', await until(() => /Ab morgen, \d\d:\d\d Uhr geht es wieder überall/.test(document.querySelector('#clc-body').textContent)));
        await pics('7-danach');
        step('claudeserver: no error on the page', errors.length === 0, errors.join(' | '));
      } catch (e) { step('claudeserver: the scenario ran through', false, `${String(e.stack).slice(0, 900)} ${app.log().slice(-600)}`); } finally { await context.close(); await app.stop(); }
    },
  };
};
