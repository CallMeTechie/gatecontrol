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
  it('every page id of the contract has a text in German and English', () => {
    const rows = read('docs', 'feature-ki-assistent.md').split('\n').filter((l) => /^\| `(?:dashboard|gateway)`/.test(l));
    const ids = rows.flatMap((l) => [...l.split('|')[1].matchAll(/`([a-z_]+)`/g)].map((m) => m[1]));
    assert.deepEqual([...ids].sort(), pages);
    for (const lang of ['de', 'en']) {
      const texts = JSON.parse(read('src', 'i18n', `${lang}.json`));
      for (const key of [...ids.map((i) => `assistant.page.${i}`), ...K.TARGETS.map((i) => `assistant.target.${i}`)]) {
        assert.ok(typeof texts[key] === 'string' && texts[key].trim() && texts[key] !== key.split('.').pop(), `${lang}: ${key}`);
      }
    }
  });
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

describe('plans', () => {
  const step = (n, state) => ({ n, state });
  it('what can be approved: everything, the first steps, the rest', () => {
    const p = { state: 'open', can: { approve: [2, 1, 3] }, steps: [step(1, 'waiting'), step(2, 'waiting'), step(3, 'waiting')] };
    assert.deepEqual(K.approvals(p), { from: 1, all: 3, parts: [1, 2] });
    assert.deepEqual(K.approvals({ state: 'done', can: { approve: [2] }, steps: [step(1, 'ok'), step(2, 'waiting')] }), { from: 2, all: 2, parts: [] });
    for (const x of [null, {}, { can: {} }, { can: { approve: [] } }, { can: { approve: ['1', 0, null] } }]) assert.equal(K.approvals(x), null);
  });
  it('the state that knows more counts, as much → the one read later', () => {
    const a = { id: 'x', lastSeq: 4 };
    const b = { id: 'x', lastSeq: 3 };
    assert.equal(K.newerPlan(a, b), a);
    assert.equal(K.newerPlan(b, a), a);
    const c = { id: 'x', lastSeq: 4 };
    assert.equal(K.newerPlan(a, c), c);
    assert.equal(K.newerPlan(null, a), a);
  });
  it('every state of the contract has a word in both languages, an unknown one keeps its own', () => {
    const doc = ['open', 'running', 'waiting_human', 'done', 'failed', 'needs_attention', 'interrupted', 'canceled', 'rejected', 'replaced', 'expired'];
    const steps = ['waiting', 'running', 'human', 'ok', 'failed', 'rolled_back', 'attention', 'skipped', 'undone'];
    for (const lang of ['de', 'en']) {
      const texts = JSON.parse(read('src', 'i18n', `${lang}.json`));
      for (const s of doc) assert.ok(texts[`assistant.ui.plan.state.${K.planMark({ state: s }).key}`], `${lang} ${s}`);
      for (const s of steps) assert.ok(texts[`assistant.ui.plan.step.${K.stepMark({ state: s }).key}`], `${lang} ${s}`);
      for (const r of ['low', 'medium', 'high']) assert.ok(texts[`assistant.ui.plan.risk.${K.riskMark(r).key}`]);
      for (const k of ['undoing', 'undone', 'partly']) assert.ok(texts[`assistant.ui.plan.state.${k}`]);
    }
    assert.equal(K.planMark({ state: 'running', phase: 'undo' }).key, 'undoing');
    assert.equal(K.planMark({ state: 'done', result: { code: 'undone' } }).key, 'undone');
    assert.equal(K.planMark({ state: 'something_new' }).key, null);
    assert.ok(K.isPlanLive({ state: 'waiting_human' }));
    const at = Date.parse('2026-01-01T00:10:00Z');
    assert.deepEqual([K.countdown('2026-01-01T00:10:00Z', at - 581000), K.countdown('2026-01-01T00:10:00Z', at - 400), K.countdown('2026-01-01T00:10:00Z', at)], ['9:41', '0:01', null]);
    assert.equal(K.planMark({ state: 'constructor' }).key, null);
    assert.equal(K.riskMark('constructor'), null);
  });
  it('a step that waited in a plan that is over was not carried out', () => {
    const mark = (plan, can) => K.stepMark({ n: 2, state: 'waiting' }, { ...plan, can: { approve: can || [] }, steps: [step(1, 'ok'), step(2, 'waiting')] }).key;
    for (const state of ['rejected', 'expired', 'canceled', 'replaced', 'done']) assert.equal(mark({ state }), 'skipped', state);
    for (const state of ['open', 'running']) assert.equal(mark({ state }), 'waiting', state);
    assert.equal(mark({ state: 'done' }, [2]), 'waiting');
  });
  it('a step without its proof is neutral, the plan too', () => {
    assert.deepEqual(K.stepMark({ state: 'ok', confirmed: false }), { key: 'unconfirmed', tone: '' });
    for (const confirmed of [true, null, undefined]) assert.equal(K.stepMark({ state: 'ok', confirmed }).tone, 'good');
    assert.equal(K.planMark({ state: 'done', result: { code: 'done', unconfirmed: [2] } }).tone, '');
    assert.equal(K.planMark({ state: 'done', result: { code: 'done', unconfirmed: [] } }).tone, 'good');
    assert.equal(K.planMark({ state: 'failed', result: { code: 'failed', unconfirmed: [1] } }).tone, 'crit');
  });
  it('texts: pieces with the real values marked, never a bare string', () => {
    assert.deepEqual(K.pieces({ text: 'Route x aus', spans: [{ text: 'Route ' }, { text: 'x', value: true }, { text: '' }, null, { text: 3 }] }), [{ text: 'Route ', value: false }, { text: 'x', value: true }]);
    assert.deepEqual(K.pieces({ text: 'nur Text', spans: [] }), [{ text: 'nur Text', value: false }]);
    for (const x of [null, undefined, '', 'lose Zeichenkette', {}, { spans: 'x' }]) assert.deepEqual(K.pieces(x), []);
  });
  it('plans laid out again follow each other, a circle ends', () => {
    const plans = { a: { renewedAs: 'b' }, b: { renewedAs: 'c' }, c: { renewedAs: null }, x: { renewedAs: 'y' }, y: { renewedAs: 'x' } };
    const get = (id) => plans[id] || null;
    assert.deepEqual(K.chainOf('a', get), ['a', 'b', 'c']);
    assert.deepEqual(K.chainOf('x', get), ['x', 'y']);
    assert.deepEqual(K.chainOf('gone', get), ['gone']);
  });
  it('what a person confirms with', () => {
    assert.deepEqual([{ passkey: true }, { totp: true }, { password: true }, undefined].map(K.confirmMethod), ['passkey', 'totp', 'password', 'password']);
  });
  it('?plan= is an id or nothing', () => {
    assert.equal(K.planParam('?plan=plan_0a1b'), 'plan_0a1b');
    for (const s of ['', '?plan=', '?plan=../x', '?plan=%3Cimg%3E', '?x=1', `?plan=${'a'.repeat(99)}`]) assert.equal(K.planParam(s), null, s);
  });
  it('laying out a plan is no looking', () => {
    assert.equal(K.lookupsOf({ state: 'running', steps: [{ tool: 'route_list', state: 'ok' }, { tool: 'propose_plan', state: 'ok' }] }), 1);
  });
  it('a decision is a real click and sends the checksum of the plan on show', () => {
    const src = read('public', 'js', 'assistant-plan.js');
    assert.match(src, /if \(e\.isTrusted && !u\.busy && !b\.disabled\) onClick\(e\)/);
    assert.match(src, /const digest = p\.digest;/);
    // nothing but the buttons of the card approves
    assert.equal((src.match(/'approve', \{/g) || []).length, 1);
    for (const f of ['assistant.js', 'assistant-approvals.js']) assert.doesNotMatch(read('public', 'js', f), /'approve'|\/approve/, f);
  });
});

describe('observations and orders', () => {
  const X = (text) => ({ text, spans: [] });
  it('a server of step 2, or one with everything off, watches nothing', () => {
    for (const st of [null, {}, { watch: null }, { watch: { enabled: false, hasData: true } }]) assert.equal(K.watching(st), false);
    assert.equal(K.watching({ watch: { enabled: true } }), true);
  });
  it('the explanation of the AI takes the place of the rule\'s text only when there is one', () => {
    const o = { say: X('Regel'), by: 'ai', explanation: { state: 'done', text: X('KI') } };
    assert.deepEqual(K.obsSay(o), { ai: true, text: X('KI') });
    for (const y of [{ by: 'rule' }, { explanation: null }, { explanation: { state: 'waiting', text: null } }, { explanation: { state: 'done', text: null } }]) assert.deepEqual(K.obsSay({ ...o, ...y }), { ai: false, text: X('Regel') });
  });
  it('every state, view and refusal has a word in both languages, an unknown state keeps its own', () => {
    for (const lang of ['de', 'en']) {
      const texts = JSON.parse(read('src', 'i18n', `${lang}.json`));
      for (const s of ['open', 'done', 'self', 'mute']) for (const g of ['tab', 'empty', 'state']) assert.ok(texts[`assistant.ui.watch.${g}.${K.obsMark({ state: s }).key}`], `${lang} ${g} ${s}`);
      for (const a of ['plans', 'observations', 'orders']) assert.ok(texts[`assistant.ui.watch.area.${a}`]);
      for (const b of ['read_area_off', 'day_limit', 'not_ready', 'flood']) assert.ok(texts[`assistant.ui.watch.blocked.${b}`]);
      for (const m of K.WATCH_MODES) assert.ok(texts[`assistant.ui.set.mode_${m}`]);
    }
    assert.equal(K.obsMark({ state: 'constructor' }).key, null);
    assert.deepEqual(K.WATCH_MODES, ['off', 'watch', 'suggest'], 'nothing that acts on its own');
  });
  it('„auch vorschlagen“ names the areas of the plans that are still off', () => {
    const act = (area, mode) => ({ id: 'x', area, areaLabel: area.toUpperCase(), mode });
    assert.deepEqual(K.missingAsk({ mode: 'suggest', actions: [act('checks', 'off'), act('checks', 'off'), act('zigbee', 'ask')] }), { areas: [{ id: 'checks', label: 'CHECKS' }], all: false });
    assert.equal(K.missingAsk({ mode: 'suggest', actions: [act('routes', 'off')] }).all, true);
    for (const a of [{ mode: 'watch', actions: [act('routes', 'off')] }, { mode: 'suggest' }, { mode: 'suggest', actions: [act('routes', 'ask')] }]) assert.deepEqual(K.missingAsk(a), { areas: [], all: false });
  });
  it('the addresses of the notifications; whatever is no id leads nowhere', () => {
    assert.deepEqual(K.watchParams('?observation=obs_1a'), { tab: 'observations', observation: 'obs_1a', report: null });
    assert.deepEqual(K.watchParams('?report=2026-W52'), { tab: 'observations', observation: null, report: '2026-W52' });
    assert.equal(K.watchParams('?tab=orders').tab, 'orders');
    for (const s of ['', '?tab=x', '?tab=constructor', '?observation=../x', '?observation=%3Cimg%3E', '?report=2026-52', '?report=2026-W52/../x']) assert.deepEqual(K.watchParams(s), { tab: null, observation: null, report: null }, s);
  });
  it('a button of an observation stays in this portal', () => {
    assert.equal(K.portalHref('/gateways#gw/3'), '/gateways#gw/3');
    for (const h of ['https://example.com/', '//example.com', 'javascript:alert(1)', '/a?x=1', null, 3]) assert.equal(K.portalHref(h), null, String(h));
  });
  it('preparing an order is no looking', () => {
    assert.equal(K.lookupsOf({ state: 'running', steps: [{ tool: 'propose_order', state: 'ok' }, { tool: 'route_list', state: 'ok' }] }), 1);
  });
  it('a decision is a real click and sends the state on show', () => {
    const src = read('public', 'js', 'assistant-watch.js');
    assert.match(src, /if \(e\.isTrusted && !u\.busy && !b\.disabled\) onClick\(e\)/);
    assert.match(src, /const rev = o\.rev;/);
    assert.match(src, /const digest = o\.digest;/);
    for (const x of ["'/plan', { rev }", "'/done', { rev }", "'/mute', { rev, scope }", "'/confirm', { digest }"]) assert.equal(src.split(x).length, 2, x);
    // an order is only made here, by the button of its card
    for (const f of ['assistant.js', 'assistant-watch-page.js', 'assistant-approvals.js']) assert.doesNotMatch(read('public', 'js', f), /\/confirm/, f);
  });
  it('the waiting time of a button belongs to the card on show, not to the thing it shows', () => {
    assert.match(read('public', 'js', 'assistant-watch.js'), /JSON\.stringify\(\[x\.state, x\.rev, x\.digest, x\.can, u\.ui, m\.full\]\);\n\s+if \(!m\.armed/);
    assert.match(read('public', 'js', 'assistant-plan.js'), /const was = m\.armed\.get\(id\);/);
  });
  it('the sidebar only counts what comes in, it never opens for it', () => {
    const src = read('public', 'js', 'assistant.js');
    const body = /addEventListener\('gc:assistant_observation', \(\) => \{([\s\S]*?)\n  \}\);/.exec(src)[1];
    assert.doesNotMatch(body, /setOpen|showObs/);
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
  const files = ['assistant.js', 'assistant-pick.js', 'assistant-kit.js', 'assistant-boot.js', 'assistant-plan.js', 'assistant-approvals.js', 'settings-assistant.js', 'assistant-watch.js', 'assistant-watch-page.js', 'settings-assistant-watch.js', 'assistant-setup.js'];
  it('build no HTML: text nodes and fixed elements only', () => {
    for (const f of files) assert.doesNotMatch(read('public', 'js', f).replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, ''), /innerHTML|outerHTML|insertAdjacentHTML|document\.write|createContextualFragment/, f);
  });
  it('keep no text of a conversation in the browser: only state, ids, the own draft', () => {
    const src = read('public', 'js', 'assistant.js');
    const keys = [...src.matchAll(/tab\.set\((?:mine\()?'([a-z]+)'/g)].map((x) => x[1]);
    assert.deepEqual([...new Set(keys)].sort(), ['about', 'asking', 'conv', 'draft', 'open', 'pill', 'scroll', 'waiting']);
  });
  it('every assistant.ui text exists in both languages and every key in use is there', () => {
    const de = JSON.parse(read('src', 'i18n', 'de.json'));
    const en = JSON.parse(read('src', 'i18n', 'en.json'));
    const mine = (l) => Object.keys(l).filter((k) => k.startsWith('assistant.ui.')).sort();
    assert.deepEqual(mine(de), mine(en));
    const src = files.map((f) => read('public', 'js', f)).join('\n') + read('templates', 'aurora', 'partials', 'assistant.njk') + read('templates', 'aurora', 'partials', 'settings-assistant.njk')
      + read('templates', 'aurora', 'partials', 'sidebar.njk') + read('templates', 'aurora', 'pages', 'approvals.njk');
    const used = new Set([...src.matchAll(/'(assistant\.ui\.[a-z0-9_.]+)'/g)].map((x) => x[1]).filter((k) => !/[._]$/.test(k)));
    for (const k of used) assert.ok(de[k] || (de[k + '_one'] && de[k + '_other']), k);
    // and no text that nothing asks for
    const dynamic = /^assistant\.ui\.role\.|^assistant\.ui\.pick\.state_|^assistant\.ui\.plan\.(?:state|step|risk)\.|^assistant\.ui\.approvals_(?:tab|empty)\.|^assistant\.ui\.set\.mode_|^assistant\.ui\.human\.what_|^assistant\.ui\.watch\.(?:state|tab|area|empty|blocked)\./;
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
  it('„Freigaben“: in the menu only while the server knows plans, the number hidden at 0; the page also while the assistant is off', async () => {
    state = { enabled: true, activeRunId: null };
    assert.doesNotMatch((await agent.get('/dashboard').expect(200)).text, /href="\/approvals"/);
    state = { enabled: true, activeRunId: null, openPlans: 0 };
    assert.match((await agent.get('/dashboard').expect(200)).text, /id="nav-approvals-badge"[^>]* hidden>0</);
    state = { enabled: true, activeRunId: null, openPlans: 2 };
    assert.match((await agent.get('/dashboard').expect(200)).text, /id="nav-approvals-badge" title="[^"]+">2</);
    state = { enabled: false, activeRunId: null, hasPlans: true };
    assert.match((await agent.get('/dashboard').expect(200)).text, /href="\/approvals"/, 'undoing goes on');
    state = { enabled: false, activeRunId: null, hasPlans: false };
    assert.doesNotMatch((await agent.get('/dashboard').expect(200)).text, /href="\/approvals"/);
    state = { enabled: false, activeRunId: null, hasPlans: false, hasWatchData: true };
    assert.match((await agent.get('/dashboard').expect(200)).text, /href="\/approvals"/, 'observations and orders can still be read and deleted');
    state = { enabled: true, activeRunId: null, openObservations: 0, hasWatchData: false };
    assert.match((await agent.get('/dashboard').expect(200)).text, /id="nav-approvals-badge"[^>]* hidden>0</, 'the number counts plans only');
    state = { enabled: false, activeRunId: null };
    const html = (await agent.get('/approvals?plan=plan_%22%3E%3Cimg%20src%3Dx%3E').expect(200)).text;
    assert.match(html, /id="apv-list"/);
    assert.match(html, /assistant-approvals\.js/);
    assert.match(html, /id="as-panel"[^>]* hidden>/);
    assert.ok(JSON.parse(/id="as-i18n"[^>]*>([^<]*)</.exec(html)[1])['assistant.ui.plan.go']);
    assert.doesNotMatch(html, /<img src=x/, 'nothing of the address stands in the page');
  });
  it('the number at the button: open observations; nothing of it on a server that does not know them', async () => {
    state = { enabled: true, activeRunId: null, openObservations: 3 };
    const html = (await agent.get('/dashboard').expect(200)).text;
    assert.match(html, /id="as-open-n">3</);
    assert.match(html, /id="as-panel"[^>]*data-obs="3"/);
    state = { enabled: true, activeRunId: null, openObservations: 0 };
    assert.match((await agent.get('/dashboard').expect(200)).text, /id="as-open-n" hidden></);
    state = { enabled: true, activeRunId: null };
    const old = (await agent.get('/dashboard').expect(200)).text;
    assert.match(old, /id="as-open-n" hidden></);
    assert.doesNotMatch(old, /data-obs=/);
    assert.match((await agent.get('/approvals').expect(200)).text, /id="apv-areas"[^>]* hidden>/);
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
