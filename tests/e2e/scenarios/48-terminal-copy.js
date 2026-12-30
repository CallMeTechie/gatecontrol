'use strict';

// Marking, copying and pasting in the SSH terminal (public/js/remote-term-copy.js) with the real page
// (tests/e2e/term-app.js), its CSP and xterm.js of the repository, without GateControl behind it.
// The program is term-fullscreen.js: it takes the mouse as Claude Code does (modes 1000, 1002, 1003, 1006,
// focus events 1004) and redraws all the time — in a pty, and inside tmux where tmux is installed.
// The reported fault: xterm.js forgets the marked text with the next mouse report, i.e. as soon as the
// mouse moves — neither Shift + right click nor Ctrl+Insert copied anything.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');

module.exports = (ctx) => {
  const { step } = ctx;

  return {
    async terminalcopy() {
      const { chromium } = require('playwright');
      const app = await require('../term-app').start();
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-term-'));
      const sock = 'gce2e' + process.pid;
      const browser = await chromium.launch({ args: ['--host-resolver-rules=MAP term.test 127.0.0.1'] });
      const errors = [];
      const CLIP = ['clipboard-read', 'clipboard-write'];
      const LINE = 'const antwort = 42;';

      async function open({ mode, lang, host, permissions = CLIP, size = { width: 1100, height: 700 }, touch = false, platform } = {}) {
        const c = await browser.newContext({ viewport: size, permissions, hasTouch: touch, isMobile: touch });
        const p = await c.newPage();
        p.on('pageerror', (e) => errors.push(String(e)));
        p.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
        // the scenario reads the terminal (selection, modes) from outside
        await p.addInitScript((plat) => {
          let T;
          Object.defineProperty(window, 'Terminal', { configurable: true, get: () => T, set: (V) => { T = function (o) { const t = new V(o); window.__t = t; return t; }; } });
          if (plat) Object.defineProperty(navigator, 'platform', { get: () => plat });
        }, platform);
        await p.goto(app.url(mode, lang, host));
        await p.waitForSelector('#rterm-pill.rdp-pill--connected');
        app.clear();
        const box = () => p.evaluate(() => { const r = document.querySelector('.xterm-screen').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width / window.__t.cols, h: r.height / window.__t.rows }; });
        const at = async (col, row) => { const b = await box(); return [b.x + col * b.w, b.y + (row + 0.5) * b.h]; };
        const o = {
          c, p, box, at,
          menu: () => p.isVisible('#rterm-menu'),
          hint: async () => ((await p.isVisible('#rterm-hint')) ? p.textContent('#rterm-hint') : ''),
          clip: () => p.evaluate(() => navigator.clipboard.readText()),
          setClip: (t) => p.evaluate((x) => navigator.clipboard.writeText(x), t),
          sel: () => p.evaluate(() => window.__t.getSelection()),
          tracking: (m) => p.waitForFunction((x) => window.__t.modes.mouseTrackingMode === x, m),
          async write(text) { app.send(text); await p.waitForTimeout(80); },
          async drag(from, to, key) {
            if (key) await p.keyboard.down(key);
            await p.mouse.move(...await at(...from));
            await p.mouse.down();
            await p.mouse.move(...await at((from[0] + to[0]) / 2, to[1]), { steps: 4 });
            await p.mouse.move(...await at(...to), { steps: 4 });
            await p.mouse.up();
            if (key) await p.keyboard.up(key);
          },
          async move() { await p.mouse.move(...await at(40, 14), { steps: 5 }); await p.waitForTimeout(250); },
        };
        return o;
      }
      const reports = () => app.input().match(/\x1b\[<\d+;\d+;\d+[Mm]/g) || [];
      const presses = (b) => reports().filter((r) => r.startsWith(`\x1b[<${b};`));
      const settle = (p) => p.waitForTimeout(120);

      try {
        // ─── A full screen program that takes the mouse, alone and in tmux ───
        const kinds = ['pty'];
        if (spawnSync('tmux', ['-V']).status === 0) kinds.push('tmux', 'tmux mouse on'); else console.log('note: tmux is not installed here, only the bare program is tested');
        for (const kind of kinds) {
          const t = await open();
          const log = path.join(dir, kind.replace(/ /g, '-') + '.log');
          const prog = `${process.execPath} ${path.join(__dirname, '..', 'term-fullscreen.js')} ${log}`;
          app.spawnPty(kind === 'pty' ? prog : `tmux -L ${sock} -f /dev/null new -A -s work '${prog}'${kind === 'tmux' ? '' : ' \\; set -g mouse on'}`);
          await t.tracking('any');
          await t.p.waitForFunction((l) => window.__t.buffer.active.getLine(4).translateToString(true).startsWith(l), LINE);
          const n = (s) => `terminal copy (${kind}): ${s}`;

          await t.setClip('ALT');
          app.clear();
          await t.drag([0, 4], [22, 4]);
          step(n('a drag without Shift marks and opens the menu; the program gets no press'), await t.menu() && presses(0).length === 0, JSON.stringify(reports()));
          const [mb, sb] = [await t.p.locator('#rterm-menu').boundingBox(), await t.box()];
          step(n('the menu is right below the marked line'), mb.y >= sb.y + 5 * sb.h && mb.y < sb.y + 6.5 * sb.h, JSON.stringify([mb, sb]));
          if (kind === kinds[kinds.length - 1]) await ctx.shot(t.p, '48-terminal-menu', false);
          await t.move();
          step(n('moving the mouse while the program redraws: still marked, menu still there'), await t.menu() && (await t.sel()).startsWith(LINE));
          await t.p.click('#rterm-menu-copy');
          await settle(t.p);
          step(n('„Kopieren“: the text without the spaces at the end, „Kopiert“, the menu is gone'), (await t.clip()) === LINE && !(await t.menu()) && (await t.hint()) === 'Kopiert', JSON.stringify(await t.clip()));

          await t.setClip('ALT');
          await t.drag([0, 4], [19, 4], 'Shift');
          await t.move();
          await t.p.keyboard.press('Control+Insert');
          await settle(t.p);
          step(n('Shift + drag, mouse moved, Ctrl+Insert copies'), (await t.clip()) === LINE, JSON.stringify(await t.clip()));

          await t.setClip('ALT');
          await t.drag([0, 4], [24, 5]);
          await t.p.mouse.click(...await t.at(30, 10), { button: 'right' });
          step(n('right click keeps the marked text and opens our menu; the program gets no right click'), await t.menu() && (await t.p.getAttribute('#rterm-menu-copy', 'aria-disabled')) === 'false' && presses(2).length === 0);
          await t.p.click('#rterm-btn-copy');
          await settle(t.p);
          step(n('two lines, copied with the button of the toolbar'), (await t.clip()) === LINE + '\nzweite Zeile der Antwort', JSON.stringify(await t.clip()));

          app.clear();
          await t.p.mouse.click(...await t.at(8.5, 9));
          await t.p.mouse.wheel(0, 120);
          await settle(t.p);
          const r = reports();
          step(n('a click (press and release) and the wheel still reach the program'), r.some((x) => /^\x1b\[<0;9;10M$/.test(x)) && r.some((x) => /^\x1b\[<0;9;10m$/.test(x)) && presses(65).length > 0, JSON.stringify(r));
          app.stopPty();
          await t.c.close();
        }

        // ─── Keys, with the bare modes ───
        const MOUSE = '\x1b[2J\x1b[H\x1b[?1000h\x1b[?1003h\x1b[?1006h';
        let t = await open();
        await t.write(MOUSE + 'eins zwei drei   \r\nvier');
        await t.tracking('any');
        await t.drag([0, 0], [4, 0]);
        app.clear();
        await t.p.keyboard.press('Control+C');
        await settle(t.p);
        step('terminal copy: Ctrl+C with a marked text copies, no ^C', (await t.clip()) === 'eins' && !app.input().includes('\x03'), JSON.stringify([await t.clip(), app.input()]));
        await t.p.keyboard.press('Control+C');
        await settle(t.p);
        step('terminal copy: the next Ctrl+C is ^C', app.input().includes('\x03'));
        await t.drag([5, 0], [9, 0]);
        await t.p.keyboard.press('Control+Shift+C');
        await settle(t.p);
        step('terminal copy: Ctrl+Shift+C copies', (await t.clip()) === 'zwei');
        app.clear();
        await t.p.keyboard.press('Control+Shift+C');
        await settle(t.p);
        step('terminal copy: Ctrl+Shift+C without a marked text says how to mark, sends nothing', /Nichts markiert/.test(await t.hint()) && app.input() === '');

        await t.drag([0, 0], [4, 0]);
        app.clear();
        await t.p.keyboard.press('Escape');
        step('terminal copy: Esc closes the menu and is not sent', !(await t.menu()) && !app.input().includes('\x1b\x1b') && !/\x1b(?!\[)/.test(app.input()) && (await t.sel()) === '');
        await t.p.keyboard.press('Escape');
        await settle(t.p);
        step('terminal copy: without the menu Esc is sent', /\x1b(?!\[)/.test(app.input()));
        await t.drag([0, 0], [4, 0]);
        app.clear();
        await t.p.keyboard.type('ls');
        await settle(t.p);
        step('terminal copy: typing goes on and closes the menu', app.input().replace(/\x1b\[<[\d;]+[Mm]/g, '') === 'ls' && !(await t.menu()));
        await t.drag([0, 0], [4, 0]);
        app.clear();
        await t.p.mouse.click(...await t.at(20, 12));
        await settle(t.p);
        step('terminal copy: a click beside the menu closes it, the program does not get it', !(await t.menu()) && presses(0).length === 0 && (await t.sel()) === '');

        // ─── The menu ───
        await t.p.mouse.click(...await t.at(20, 5), { button: 'right' });
        step('terminal copy: right click without a marked text: „Kopieren“ off with the reason, „Alles markieren“', (await t.p.getAttribute('#rterm-menu-copy', 'aria-disabled')) === 'true' && (await t.p.textContent('#rterm-menu-copy-key')) === 'nichts markiert' && await t.p.isVisible('#rterm-menu-all'));
        await ctx.shot(t.p, '48-terminal-rightclick', false);
        await t.p.click('#rterm-menu-all');
        await t.p.click('#rterm-menu-copy');
        await settle(t.p);
        step('terminal copy: „Alles markieren“, „Kopieren“', (await t.clip()) === 'eins zwei drei\nvier', JSON.stringify((await t.clip()).slice(0, 40)));
        const vp = t.p.viewportSize();
        await t.p.mouse.click(vp.width - 14, vp.height - 60, { button: 'right' });
        const corner = await t.p.locator('#rterm-menu').boundingBox();
        const area = await t.p.locator('#rterm-display').boundingBox();
        step('terminal copy: at the corner the menu stays inside', corner.x + corner.width <= area.x + area.width && corner.y + corner.height <= area.y + area.height, JSON.stringify([corner, area]));
        await t.p.keyboard.press('Escape');
        await t.p.evaluate(() => document.querySelector('.xterm-helper-textarea').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 0 })));
        const focused = () => t.p.evaluate(() => document.activeElement && document.activeElement.id);
        const f1 = await focused();
        await t.p.keyboard.press('ArrowDown');
        const f2 = await focused();
        await t.p.keyboard.press('Escape');
        step('terminal copy: opened by key: focus in the menu, arrows, Esc back to the terminal', f1 === 'rterm-menu-copy' && f2 === 'rterm-menu-paste' && !(await t.menu()) && await t.p.evaluate(() => document.activeElement === window.__t.textarea), JSON.stringify([f1, f2]));

        // ─── Paste ───
        await t.write('\x1b[?2004h');
        await t.setClip('a\nb');
        app.clear();
        await t.p.mouse.click(...await t.at(20, 5), { button: 'right' });
        await t.p.click('#rterm-menu-paste');
        await settle(t.p);
        step('terminal copy: „Einfügen“ with several lines is bracketed', app.input().includes('\x1b[200~a\rb\x1b[201~'), JSON.stringify(app.input()));

        // ─── The switch „Markieren“ ───
        await t.p.click('#rterm-btn-mark');
        app.clear();
        await t.drag([0, 0], [6, 0]);
        await settle(t.p);
        step('terminal copy: „Markieren“ off: the drag belongs to the program, no menu', presses(0).length > 0 && !(await t.menu()) && (await t.p.getAttribute('#rterm-btn-mark', 'aria-pressed')) === 'false');
        step('terminal copy: … and the hint names Shift', /Umschalttaste/.test(await t.hint()));
        await t.p.evaluate(() => { document.getElementById('rterm-hint').hidden = true; });
        await t.drag([0, 0], [6, 0]);
        step('terminal copy: … only once', (await t.hint()) === '');
        await t.drag([0, 0], [4, 0], 'Shift');
        step('terminal copy: … Shift + drag still marks', await t.menu() && (await t.sel()) === 'eins');
        await t.p.reload();
        await t.p.waitForSelector('#rterm-pill.rdp-pill--connected');
        step('terminal copy: „Markieren“ shows only while a program takes the mouse', !(await t.p.isVisible('#rterm-btn-mark')));
        await t.write(MOUSE);
        step('terminal copy: … and the browser remembers it', (await t.p.getAttribute('#rterm-btn-mark', 'aria-pressed')) === 'false' && await t.p.isVisible('#rterm-btn-mark'));
        await t.c.close();

        // ─── The shell, no mouse mode: a line the terminal wrapped is one line ───
        t = await open();
        const long = ('wort '.repeat(60)).trim();
        await t.write('\x1b[2J\x1b[H' + long + '\r\nende');
        await t.drag([0, 0], [4, await t.p.evaluate((l) => Math.ceil(l / window.__t.cols), long.length)]);
        step('terminal copy (shell): the menu after marking', await t.menu());
        await t.p.keyboard.press('Control+C');
        await settle(t.p);
        step('terminal copy (shell): a wrapped line has no break of its own', (await t.clip()) === long + '\nende', JSON.stringify(await t.clip()));
        await t.p.mouse.dblclick(...await t.at(6, 0));
        await t.p.click('#rterm-menu-copy');
        await settle(t.p);
        step('terminal copy (shell): double click marks a word', (await t.clip()) === 'wort');
        await t.c.close();

        // ─── „Nur ansehen“, English ───
        t = await open({ mode: 'view', lang: 'en' });
        await t.write(MOUSE + 'eins zwei');
        await t.drag([0, 0], [4, 0]);
        const noPaste = !(await t.p.$('#rterm-menu-paste')) && !(await t.p.$('#rterm-btn-paste')) && !(await t.p.$('#rterm-btn-mark'));
        await t.p.click('#rterm-menu-copy');
        await settle(t.p);
        step('terminal copy: view only: copies, no paste, sends nothing', noPaste && (await t.clip()) === 'eins' && app.input() === '' && (await t.hint()) === 'Copied');
        await t.c.close();

        // ─── No clipboard API (http) and a refused one ───
        t = await open({ host: 'term.test', permissions: [] });
        await t.write(MOUSE + 'eins zwei');
        await t.drag([0, 0], [4, 0]);
        await t.p.click('#rterm-menu-copy');
        await settle(t.p);
        const noApi = await t.p.evaluate(() => !navigator.clipboard);
        step('terminal copy: without the clipboard API the copy command copies', noApi && (await t.hint()) === 'Kopiert', await t.hint());
        app.clear();
        await t.p.click('#rterm-btn-paste');
        step('terminal copy: „Einfügen“ without the clipboard API names the keys', /Strg\+Umschalt\+V/.test(await t.hint()));
        await t.p.keyboard.press('Control+Shift+V');
        await settle(t.p);
        step('terminal copy: … and they paste what was copied', app.input().includes('eins'), JSON.stringify(app.input()));
        await t.p.evaluate(() => { document.execCommand = () => false; });
        await t.drag([0, 0], [4, 0]);
        app.clear();
        await t.p.keyboard.press('Control+C');
        await settle(t.p);
        const failed = await t.hint();
        await t.p.keyboard.press('Control+C');
        await settle(t.p);
        step('terminal copy: nothing works: it says so, and the next Ctrl+C is ^C all the same', /nicht geklappt/.test(failed) && app.input().includes('\x03'), failed);
        await t.c.close();

        t = await open({ permissions: [] });
        await t.p.evaluate(() => {
          navigator.clipboard.writeText = () => Promise.reject(new DOMException('no', 'NotAllowedError'));
          navigator.clipboard.readText = () => Promise.reject(new DOMException('no', 'NotAllowedError'));
        });
        await t.write('\x1b[2J\x1b[Heins zwei');
        await t.drag([0, 0], [4, 0]);
        await t.p.click('#rterm-menu-copy');
        await settle(t.p);
        step('terminal copy: refused by the browser: the copy command copies', (await t.hint()) === 'Kopiert', await t.hint());
        await t.p.click('#rterm-btn-paste');
        await settle(t.p);
        step('terminal copy: reading refused: the hint names the keys', /Strg\+Umschalt\+V/.test(await t.hint()));
        await t.c.close();

        // ─── Mac ───
        t = await open({ platform: 'MacIntel' });
        await t.write(MOUSE + 'eins zwei');
        await t.drag([0, 0], [4, 0], 'Alt');
        await t.p.keyboard.press('Meta+C');
        await settle(t.p);
        step('terminal copy: Mac: Option + drag, Cmd+C', (await t.clip()) === 'eins', JSON.stringify(await t.clip()));
        await t.c.close();

        // ─── A phone: long press ───
        for (const [name, start] of [['shell', '\x1b[2J\x1b[H'], ['mouse mode', MOUSE]]) {
          t = await open({ touch: true, size: { width: 390, height: 780 } });
          await t.write(start + 'eins zwei drei');
          const cdp = await t.c.newCDPSession(t.p);
          const finger = async (type, col, row) => { const [x, y] = col == null ? [] : await t.at(col, row); await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: col == null ? [] : [{ x, y }] }); };
          await finger('touchStart', 6.5, 0);
          await t.p.waitForTimeout(600);
          const w = await t.sel();
          await finger('touchMove', 12.5, 0);
          await finger('touchEnd');
          await settle(t.p);
          step(`terminal copy: phone (${name}): a long press marks the word, moving on more, then the menu`, w === 'zwei' && (await t.sel()) === 'zwei dre' && await t.menu(), JSON.stringify([w, await t.sel()]));
          await ctx.shot(t.p, '48-terminal-phone', false);
          await t.p.tap('#rterm-menu-copy');
          await settle(t.p);
          step(`terminal copy: phone (${name}): „Kopieren“`, (await t.clip()) === 'zwei dre' && !(await t.menu()));
          await t.p.tap('#rterm-btn-copy');
          step(`terminal copy: phone (${name}): without a marked text the button explains the long press`, /Finger lange/.test(await t.hint()));
          const wide = await t.p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
          step(`terminal copy: phone (${name}): nothing runs over`, !wide);
          await t.c.close();
        }
        // ─── The end of a session: why, and in again ───
        for (const [name, size, touch] of [['PC', { width: 1100, height: 700 }, false], ['phone', { width: 390, height: 780 }, true]]) {
          t = await open({ touch, size });
          await t.write('\x1b[2J\x1b[Hletzte Ausgabe');
          const ended = async (o) => { app.frame({ t: 'exit', ...o }); await t.p.waitForSelector('#rterm-pill.rdp-pill--disconnect'); return { text: (await t.p.isVisible('#rterm-ended')) ? (await t.p.textContent('#rterm-ended-text')).trim() : null, again: await t.p.isVisible('#rterm-again') }; };
          const down = await ended({ code: 1, reason: 'closed' });
          await ctx.shot(t.p, '48-terminal-ended-' + name, false);
          const over = await t.p.evaluate(() => { const r = document.getElementById('rterm-ended').getBoundingClientRect(); return r.left < 0 || r.right > window.innerWidth || r.bottom > document.getElementById('rterm-toolbar').getBoundingClientRect().top; });
          step(`terminal end (${name}): the device went away: it says so and offers to connect again, the output stays`, /abgerissen/.test(down.text) && down.again && !over && /letzte Ausgabe/.test(await t.p.textContent('.xterm-rows')), JSON.stringify([down, over]));
          await t.p.click('#rterm-again');
          await t.p.waitForSelector('#rterm-pill.rdp-pill--connected');
          step(`terminal end (${name}): „Neu verbinden“ connects, the note goes`, !(await t.p.isVisible('#rterm-ended')));
          const out = await ended({ code: 0, reason: 'closed' });
          await t.p.click('#rterm-again');
          await t.p.waitForSelector('#rterm-pill.rdp-pill--connected');
          const core = await ended({ code: null, reason: 'ended_by_plugin' });
          step(`terminal end (${name}): signed out is told apart from ended by GateControl, which offers no way back`, /abgemeldet/.test(out.text) && out.again && /GateControl hat die Sitzung beendet/.test(core.text) && !core.again, JSON.stringify([out, core]));
          await t.c.close();
          t = await open({ touch, size });
          const gone = await ended({ code: null, reason: 'access_revoked' });
          await ctx.shot(t.p, '48-terminal-access-' + name, false);
          step(`terminal end (${name}): a withdrawn access is named, no way back`, /Dein Zugang wurde geändert/.test(gone.text) && !gone.again, JSON.stringify(gone));
          await t.c.close();
        }
        step('terminal copy: no script or CSP error', errors.length === 0, errors.slice(0, 3).join(' | '));
      } finally {
        await browser.close();
        await app.close();
        try { execFileSync('tmux', ['-L', sock, 'kill-server'], { stdio: 'ignore' }); } catch { /* not running */ }
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  };
};
