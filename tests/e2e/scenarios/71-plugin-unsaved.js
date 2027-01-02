'use strict';

// A plugin says that something is not saved (GC.unsaved, docs/plugins.md „User interface“), and the browser asks before the page is
// left. In a real browser and without a server, as 12-plugin-viewport.js: two tabs with a real plugin frame each, a sign-out form,
// session-guard.js. What matters can only be seen there: the sandboxed frame itself never gets to ask.

const fs = require('fs');
const path = require('path');

module.exports = (ctx) => {
  const { step } = ctx;
  return {
    async pluginunsaved() {
      const { chromium } = require('playwright');
      const root = path.join(__dirname, '..', '..', '..');
      const js = (f) => fs.readFileSync(path.join(root, 'public', 'js', f), 'utf8');
      const doc = require(path.join(root, 'src', 'services', 'plugins', 'frame.js')).document({
        html: '<textarea id="t"></textarea><script>window.addEventListener("beforeunload",function(e){e.preventDefault();e.returnValue="Bitte bleib";});</script>', lang: 'de',
      });
      const esc = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
      const frame = (id) => `<iframe id="${id}" data-plugin-frame data-plugin-id="${id}" data-plugin-pages="[&quot;seite&quot;]" data-plugin-api="/api/v1/${admin ? '' : 'portal/'}plugins/${id}/api/" sandbox="allow-scripts allow-forms" srcdoc="${esc(doc)}"></iframe>`;
      let admin = false;
      const html = () => `<!doctype html><html><head><meta charset="utf-8"><script src="/js/session-guard.js"></script></head><body><section id="a">${frame('fa')}</section><section id="b">${frame('fb')}</section>
        <form action="/logout" method="POST"><button id="out">Abmelden</button></form><script src="/js/plugin-bridge.js"></script></body></html>`;
      const browser = await chromium.launch();
      try {
        const context = await browser.newContext();
        const p = await context.newPage();
        const asked = [];
        let stay = true;
        p.on('dialog', async (d) => { asked.push([d.type(), d.message()]); if (stay) await d.dismiss(); else await d.accept(); });
        let slow = 0; // ms until plugin-bridge.js is there
        await p.route('http://unsaved.test/**', async (route) => {
          const { pathname } = new URL(route.request().url());
          if (slow && pathname === '/js/plugin-bridge.js') await new Promise((r) => { setTimeout(r, slow); });
          if (pathname.startsWith('/js/')) return route.fulfill({ contentType: 'application/javascript', body: js(path.basename(pathname)) });
          if (pathname.startsWith('/api/')) return route.fulfill({ status: 401, contentType: 'application/json', body: '{}' });
          return route.fulfill({ contentType: 'text/html', body: pathname === '/' ? html() : `<h1>${pathname}</h1>` });
        });
        const where = () => new URL(p.url()).pathname;
        const inside = async (id) => (await p.$(`#${id}`)).contentFrame();
        const open = async () => {
          stay = false;
          await p.goto('http://unsaved.test/');
          for (const id of ['fa', 'fb']) { const f = await inside(id); await f.waitForFunction(() => window.GC && window.GC.viewport !== null); await f.click('#t'); }
          asked.length = 0;
          stay = true;
        };
        const say = async (id, is) => { await (await inside(id)).evaluate((v) => window.GC.unsaved(v), is); await p.waitForTimeout(150); };
        const go = async () => { await p.evaluate(() => { window.location.href = '/weg'; }); await p.waitForTimeout(500); };

        await open();
        await go();
        step('plugin unsaved: nothing said: nobody is asked, and the frame itself cannot', asked.length === 0 && where() === '/weg', JSON.stringify(asked));

        await open();
        await say('fa', true);
        await p.evaluate(() => { document.getElementById('a').hidden = true; });
        await p.waitForTimeout(150);
        step('plugin unsaved: another tab of the portal: no question', asked.length === 0);
        await go();
        step('plugin unsaved: leaving the page asks once, also for the hidden tab, without a word of the plugin', asked.length === 1 && asked[0][0] === 'beforeunload' && asked[0][1] === '' && where() === '/', JSON.stringify(asked));
        await p.evaluate(() => { document.getElementById('a').hidden = false; });
        await go();
        step('plugin unsaved: stayed: everything is still there, and the next attempt asks again', asked.length === 2 && where() === '/');
        stay = false;
        await go();
        step('plugin unsaved: „leave“ leaves', asked.length === 3 && where() === '/weg');

        await open();
        await say('fa', true); await say('fb', true); await say('fa', false);
        await go();
        step('plugin unsaved: one frame does not clear what the other said', asked.length === 1 && where() === '/');
        await p.evaluate(() => document.getElementById('fb').remove());
        await go();
        step('plugin unsaved: gone with its frame', asked.length === 1 && where() === '/weg', JSON.stringify(asked));

        await open();
        await say('fa', true);
        await p.evaluate(() => { const f = document.getElementById('fa'); f.srcdoc = f.srcdoc + ' '; });
        await p.waitForTimeout(600);
        await go();
        step('plugin unsaved: a new document in the frame starts with nothing', asked.length === 0 && where() === '/weg', JSON.stringify(asked));

        // the frames are done before plugin-bridge.js runs (it never sees their first load), or after it
        for (const [ms, name] of [[0, ''], [800, ', the script of the page being late']]) {
          slow = ms;
          await open();
          await say('fa', true);
          await p.evaluate(() => { document.getElementById('fa').dispatchEvent(new Event('load')); });
          await p.waitForTimeout(150);
          await go();
          step(`plugin unsaved: a document that has loaded later than it said so keeps its question${name}`, asked.length === 1 && where() === '/', JSON.stringify(asked));
          await p.evaluate(() => { document.getElementById('fa').removeAttribute('srcdoc'); document.getElementById('fa').src = 'about:blank'; });
          await p.waitForTimeout(600);
          await go();
          step(`plugin unsaved: an empty document starts with nothing${name}`, asked.length === 1 && where() === '/weg', JSON.stringify(asked));
        }
        slow = 0;

        // a plugin page of the administration: a frame that wants to change the page all the time
        admin = true;
        const loop = async (wait) => (await inside('fa')).evaluate((ms) => { setTimeout(() => setInterval(() => window.GC.navigate('seite'), 20), ms); }, wait);
        await open();
        await say('fa', true);
        await loop(0);
        await p.waitForTimeout(600);
        step('plugin unsaved: a plugin that opens its own page is not asked about itself', asked.length === 0 && where() === '/plugins/fa/seite', JSON.stringify(asked));
        await open();
        await say('fb', true);
        await loop(6000); // later than what counts as a click: this call from outside is one for the browser
        await p.waitForTimeout(9000);
        step('plugin unsaved: without a click it cannot make the browser ask about another one', asked.length === 0 && where() === '/', JSON.stringify(asked));
        await (await inside('fb')).click('#t');
        for (let i = 0; i < 5; i += 1) { await p.keyboard.type('abc'); await p.waitForTimeout(800); }
        step('plugin unsaved: nor while somebody types in the other one', asked.length === 0 && where() === '/', String(asked.length));
        await (await inside('fa')).click('#t');
        await p.waitForTimeout(6000);
        step('plugin unsaved: after a click a few times at most', asked.length >= 1 && asked.length <= 4 && where() === '/', String(asked.length));
        admin = false;

        await open();
        await say('fa', true);
        await p.click('#out');
        await p.waitForTimeout(500);
        step('plugin unsaved: signing out never asks', asked.length === 0 && where() === '/logout', JSON.stringify(asked));

        await open();
        await say('fa', true);
        await p.evaluate(() => { fetch('/api/v1/ping').catch(() => {}); });
        await p.waitForTimeout(700);
        step('plugin unsaved: the end of the session does not wait for an answer', asked.length === 0 && where() === '/login', JSON.stringify(asked));

        await open();
        await say('fa', true);
        const closed = new Promise((r) => { p.once('close', () => r(true)); setTimeout(() => r(false), 1500); });
        await p.close({ runBeforeUnload: true });
        step('plugin unsaved: closing the page asks as well', !(await closed) && asked.length === 1, JSON.stringify(asked));
      } finally {
        await browser.close();
      }
    },
  };
};
