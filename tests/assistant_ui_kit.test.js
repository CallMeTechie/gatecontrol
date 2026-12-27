'use strict';

// KI-Assistent, interface (docs/feature-ki-assistent.md): the pure rules of the
// sidebar (public/js/assistant-kit.js) and of its place beside the page
// (public/js/assistant-boot.js), what a page carries while the assistant is off
// or on, and that no script builds HTML from an answer.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const sanitizeHtml = require('sanitize-html');
const { setup, teardown, getAgent } = require('./helpers/setup');
const K = require('../public/js/assistant-kit');
const B = require('../public/js/assistant-boot');

// The page without its scripts, read by an HTML parser (any spelling of the tags), attributes kept.
const withoutScripts = (html) => sanitizeHtml(html, { allowedTags: false, allowedAttributes: false, allowVulnerableTags: true, exclusiveFilter: (f) => f.tag === 'script' });
const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');

describe('the open page as the contract names it', () => {
  it('pages, gateway tabs, everything else "other"', () => {
    assert.deepEqual(K.contextOf('/dashboard', ''), { page: 'dashboard' });
    assert.deepEqual(K.contextOf('/settings/ki/', ''), { page: 'settings_ai' });
    assert.deepEqual(K.contextOf('/settings/email', ''), { page: 'settings' });
    assert.deepEqual(K.contextOf('/settings/plugins/manage/x', ''), { page: 'plugins' });
    assert.deepEqual(K.contextOf('/users/12', ''), { page: 'users' });
    assert.deepEqual(K.contextOf('/gateways', ''), { page: 'gateways' });
    assert.deepEqual(K.contextOf('/gateways', '#gw/3'), { page: 'gateway', id: 3 });
    assert.deepEqual(K.contextOf('/gateways', '#gw/3/radio'), { page: 'gateway_radio', id: 3 });
    assert.deepEqual(K.contextOf('/gateways', '#gw/3/handbook/some-anchor'), { page: 'gateway_handbook', id: 3 });
    assert.deepEqual(K.contextOf('/gateways', '#gw/3/constructor'), { page: 'gateway', id: 3 });
    assert.deepEqual(K.contextOf('/gateways', '#gw/0/radio'), { page: 'gateways' });
    assert.deepEqual(K.contextOf('/plugins/some-plugin', ''), { page: 'other' });
    assert.deepEqual(K.contextOf('/constructor', ''), { page: 'other' });
  });
  it('sameContext compares page and object', () => {
    assert.equal(K.sameContext({ page: 'gateway', id: 1 }, { page: 'gateway', id: 2 }), false);
    assert.equal(K.sameContext({ page: 'users' }, { page: 'users', id: null }), true);
  });
});

describe('„Du siehst: …“ names every page', () => {
  const pages = [...new Set([...Object.values(K.PAGES), ...Object.values(K.GATEWAY_TABS), 'gateway', 'other'])].sort();
  it('the stand-in of the browser test has a label for every page, never the bare id', () => {
    const { PLACES } = require('./e2e/assistant-mock');
    assert.deepEqual(Object.keys(PLACES).sort(), pages);
    for (const id of pages) assert.notEqual(PLACES[id], id, id);
  });
  // The labels (assistant.page.*) and the contract belong to the server side: with it in the tree, every
  // page of the contract is one the interface knows and has a text in both languages, and every target too.
  const contract = path.join(__dirname, '..', 'docs', 'feature-ki-assistent.md');
  if (fs.existsSync(contract)) {
    it('every page id of the contract has a text in German and English', () => {
      const rows = fs.readFileSync(contract, 'utf8').split('\n').filter((l) => /^\| `(?:dashboard|gateway)`/.test(l));
      const ids = rows.flatMap((l) => [...l.split('|')[1].matchAll(/`([a-z_]+)`/g)].map((m) => m[1]));
      assert.deepEqual([...ids].sort(), pages);
      for (const lang of ['de', 'en']) {
        const texts = JSON.parse(read('src', 'i18n', `${lang}.json`));
        for (const key of [...ids.map((i) => `assistant.page.${i}`), ...K.TARGETS.map((i) => `assistant.target.${i}`)]) {
          assert.ok(typeof texts[key] === 'string' && texts[key].trim() && texts[key] !== key.split('.').pop(), `${lang}: ${key}`);
        }
      }
    });
  }
});

describe('buttons of an answer', () => {
  it('only the fixed list and only addresses of this portal', () => {
    assert.equal(K.targetHref({ id: 'gateway_radio', href: '/gateways#gw/3/radio' }), '/gateways#gw/3/radio');
    assert.equal(K.targetHref({ id: 'settings_assistant', href: '/settings/ki-assistent' }), '/settings/ki-assistent');
    for (const href of ['https://evil.example/', '//evil.example', '/\\evil.example', 'javascript:alert(1)', '/a//b', '/dashboard?next=x', '/dashboard#x', ' /dashboard', '/dashboard\n', '', null, undefined, 3]) {
      assert.equal(K.targetHref({ id: 'dashboard', href }), null, String(href));
    }
    assert.equal(K.targetHref({ id: 'evil', href: '/dashboard' }), null);
    assert.equal(K.targetHref(null), null);
  });
});

describe('a run and its live events', () => {
  const run = { id: 'run_1', state: 'running', steps: [], lastSeq: 2 };
  it('a step begins and ends in its place; an old event changes nothing; the end replaces the run', () => {
    const a = K.applyEvent(run, 'step', { seq: 3, step: { n: 1, state: 'running', label: 'x' } });
    const b = K.applyEvent(a, 'step', { seq: 4, step: { n: 1, state: 'ok', label: 'x' } });
    assert.deepEqual([b.steps.length, b.steps[0].state, b.lastSeq, run.steps.length], [1, 'ok', 4, 0]);
    assert.equal(K.applyEvent(b, 'step', { seq: 4, step: { n: 2 } }), b);
    const c = K.applyEvent(b, 'end', { seq: 5, run: { id: 'run_1', state: 'done', steps: b.steps, lookups: 1, lastSeq: 5 } });
    assert.equal(K.isRunning(c), false);
    assert.equal(K.lookupsOf(c), 1);
  });
  it('events after a gap still land in order', () => {
    const a = K.applyEvent(run, 'step', { seq: 5, step: { n: 2, state: 'ok' } });
    assert.deepEqual(K.mergeStep(a.steps, { n: 1, state: 'ok' }).map((s) => s.n), [1, 2]);
  });
  it('an ended run is never brought back to life by an older answer', () => {
    const ended = { id: 'run_1', state: 'done', lastSeq: 5 };
    assert.equal(K.newerRun(ended, { ...run, lastSeq: 9 }), ended);
    assert.equal(K.newerRun(run, ended), ended);
    assert.equal(K.newerRun({ ...run, lastSeq: 4 }, run).lastSeq, 4);
  });
  it('the question comes back in the plain form of the server and is still recognised', () => {
    assert.equal(K.sameQuestion('Warum ist [Person-1] weg?', 'Warum ist (Person 1) weg?'), true);
    assert.equal(K.sameQuestion('Ruf example[.]org auf', 'Ruf example.org auf'), true);
    assert.equal(K.sameQuestion('Passwort: geheim123', 'Passwort: [entfernt]'), true);
    assert.equal(K.sameQuestion('Mein Schlüssel abc stimmt nicht', 'Mein Schlüssel [entfernt] stimmt nicht'), true);
    for (const [a, b] of [['Eins', 'Zwei'], ['', ''], ['Eins', '[entfernt]'], ['Eins und zwei', 'Zwei [entfernt] eins'], ['Eins', undefined]]) assert.equal(K.sameQuestion(a, b), false, `${a} | ${b}`);
  });
  it('a state of a later version counts as running until it has ended', () => {
    assert.equal(K.isRunning({ state: 'waiting' }), true);
    for (const s of ['done', 'failed', 'canceled']) assert.equal(K.isRunning({ state: s }), false);
  });
});

describe('models, effort, money', () => {
  const m = (id, name, maker) => ({ id, name, maker });
  const list = [m('b/2', 'Modell 10', 'Bär'), m('a/1', 'Eins', 'Alpha'), m('b/1', 'Modell 2', 'Bär'), m('x', 'Ohne', null)];
  it('OpenRouter: by maker, models in natural order, those without a maker last', () => {
    assert.deepEqual(K.groupModels(list, { byMaker: true }).map((g) => [g.maker, g.models.map((x) => x.id).join()]), [['Alpha', 'a/1'], ['Bär', 'b/1,b/2'], [null, 'x']]);
  });
  it('search: every word, without accents; the chosen model stays in the list', () => {
    assert.deepEqual(K.groupModels(list, { byMaker: true, query: 'bar 10', selected: 'a/1' }).map((g) => g.models.map((x) => x.id).join()), ['a/1', 'b/2']);
    assert.equal(K.countMatches(list, 'bar 10'), 1);
  });
  it('other providers keep the order of the server', () => {
    assert.deepEqual(K.groupModels(list, {})[0].models.map((x) => x.id), ['b/2', 'a/1', 'b/1', 'x']);
    assert.deepEqual(K.groupModels([], {}), []);
  });
  it('the slider: chosen, default, middle, none', () => {
    const x = { efforts: ['low', 'medium', 'high', 'max'], effortDefault: 'medium' };
    assert.equal(K.effortIndex(x, 'max'), 3);
    assert.equal(K.effortIndex(x, 'gone'), 1);
    assert.equal(K.effortIndex({ efforts: ['low', 'high', 'max'], effortDefault: null }, null), 1);
    assert.equal(K.effortIndex({ efforts: [] }, 'low'), -1);
    assert.equal(K.effortIndex(null, 'low'), -1);
  });
  it('amounts', () => {
    assert.equal(K.centsOf('12,50'), 1250);
    assert.equal(K.centsOf(' 20 '), 2000);
    assert.equal(K.centsOf('0'), 0);
    for (const bad of ['', '-1', '1.234', '1e3', 'abc', null]) assert.equal(K.centsOf(bad), null, String(bad));
    assert.match(K.euro(340, 'de'), /^3,40\s€$/);
    assert.equal(K.percent(5, 0), 100);
    assert.equal(K.percent(0, 0), 0);
    assert.equal(K.percent(50, 200), 25);
  });
});

describe('beside the page', () => {
  it('width, folded navigation and the moved layout rules by the width of the window', () => {
    assert.deepEqual(B.layout(1440, null), { width: 400, dock: true, rail: false, shift: 400 });
    assert.deepEqual(B.layout(1280, null), { width: 400, dock: true, rail: true, shift: 218 });
    assert.deepEqual(B.layout(1024, 400), { width: 400, dock: false, rail: false, shift: 0 });
    assert.equal(B.layout(1280, 640).width, 480, 'the page keeps 800 px');
    assert.equal(B.layout(1920, 9999).width, 640);
    assert.equal(B.layout(1440, 10).width, 320);
    for (const v of ['', 'x', NaN, -5, null]) assert.equal(B.layout(1440, v).width, 400, String(v));
  });
  it('every page gets at least the content width of the narrowest window with a navigation', () => {
    for (let v = B.DOCK; v <= 2000; v += 1) {
      const l = B.layout(v, 640);
      assert.ok(v - l.width - (l.rail ? 68 : 250) >= 731, `${v}`);
    }
  });
  it('only rules between the phone layout and wide windows move', () => {
    assert.equal(B.movable('(max-width: 1100px)'), 1100);
    assert.equal(B.movable('(max-width:1280px)'), 1280);
    for (const c of ['(max-width: 980px)', '(max-width: 640px)', '(min-width: 1200px)', '(max-width: 1100px) and (pointer: fine)', 'print', '']) assert.equal(B.movable(c), null, c);
  });
  it('the stylesheet uses the same numbers', () => {
    const css = read('public', 'css', 'app.css');
    assert.ok(css.includes(`calc(100vw - ${B.PAGE_MIN}px)`));
    assert.ok(css.includes(`@media (min-width:${B.DOCK}px){\n  html.as-open .main{margin-right:var(--as-cw)}`));
    assert.match(css, /html\.as-rail\{--sidebar-w:68px\}/);
  });
});

describe('the scripts', () => {
  const files = ['assistant.js', 'assistant-pick.js', 'assistant-kit.js', 'assistant-boot.js', 'settings-assistant.js'];
  it('build no HTML: text nodes and fixed elements only', () => {
    for (const f of files) assert.doesNotMatch(read('public', 'js', f).replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, ''), /innerHTML|outerHTML|insertAdjacentHTML|document\.write|createContextualFragment/, f);
  });
  it('keep no text of a conversation in the browser: only state, ids, the own draft', () => {
    const src = read('public', 'js', 'assistant.js');
    const keys = [...src.matchAll(/tab\.set\((?:mine\()?'([a-z]+)'/g)].map((x) => x[1]);
    assert.deepEqual([...new Set(keys)].sort(), ['asking', 'conv', 'draft', 'open', 'pill', 'scroll', 'waiting']);
  });
  it('every assistant.ui text exists in both languages and every key in use is there', () => {
    const de = JSON.parse(read('src', 'i18n', 'de.json'));
    const en = JSON.parse(read('src', 'i18n', 'en.json'));
    const mine = (l) => Object.keys(l).filter((k) => k.startsWith('assistant.ui.')).sort();
    assert.deepEqual(mine(de), mine(en));
    const src = files.map((f) => read('public', 'js', f)).join('\n') + read('templates', 'aurora', 'partials', 'assistant.njk') + read('templates', 'aurora', 'partials', 'settings-assistant.njk');
    const used = new Set([...src.matchAll(/'(assistant\.ui\.[a-z0-9_.]+)'/g)].map((x) => x[1]).filter((k) => !/[._]$/.test(k)));
    for (const k of used) assert.ok(de[k] || (de[k + '_one'] && de[k + '_other']), k);
    // and no text that nothing asks for
    const dynamic = /^assistant\.ui\.(effort|role)\.|^assistant\.ui\.pick\.state_/;
    for (const k of mine(de)) assert.ok(used.has(k) || used.has(k.replace(/_(one|other)$/, '')) || dynamic.test(k), `unused: ${k}`);
  });
});

describe('what a page carries', () => {
  let agent;
  let state;
  const load = Module._load;
  before(async () => {
    await setup();
    agent = getAgent();
    Module._load = function (request, ...rest) {
      if (request === '../services/assistant') return { pageState: () => { if (state === 'broken') throw new Error('x'); return state; } };
      return load.call(this, request, ...rest);
    };
  });
  after(() => { Module._load = load; teardown(); });

  it('off (or broken): nothing of it on a page', async () => {
    for (const s of [{ enabled: false, activeRunId: null }, null, 'broken']) {
      state = s;
      const html = (await agent.get('/dashboard').expect(200)).text;
      assert.doesNotMatch(html, /as-panel|as-open|as-grip|assistant-boot|as-i18n/, JSON.stringify(s));
    }
  });
  it('off: the settings page has it hidden, so that switching on shows it at once', async () => {
    state = { enabled: false, activeRunId: null };
    const html = (await agent.get('/settings/ki-assistent').expect(200)).text;
    assert.match(html, /id="as-open"[^>]* hidden>/);
    assert.match(html, /id="as-panel"[^>]* hidden>/);
    assert.match(html, /assistant-boot\.js[^>]*data-on="0"/);
  });
  it('on: button, panel, the running run, the boot script before the body; strings as an island', async () => {
    state = { enabled: true, activeRunId: 'run_abc' };
    const html = (await agent.get('/dashboard').expect(200)).text;
    assert.match(html, /id="as-panel"[^>]*data-run="run_abc">/);
    assert.ok(html.indexOf('/js/assistant-boot.js') > html.indexOf('/css/app.css') && html.indexOf('/js/assistant-boot.js') < html.indexOf('<body>'));
    const strings = JSON.parse(/id="as-i18n"[^>]*>([^<]*)</.exec(html)[1]);
    assert.ok(strings['assistant.ui.title']);
    assert.ok(Object.keys(strings).every((k) => k.startsWith('assistant.')));
    const probe = withoutScripts('<p title="x">a</p><SCRIPT>b</SCRIPT >');
    assert.ok(probe.includes('title="x"') && probe.includes('a') && !probe.includes('b'), probe);
    assert.equal(withoutScripts(html).includes('assistant.ui.'), false, 'no raw key shown');
  });
});
