'use strict';

// GC.unsaved (docs/plugins.md „User interface“): a plugin says that something is not saved, and the page around its frame lets the
// browser ask before it is left. Only a frame this page attached and still has counts, each for itself, and only a yes or no.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const frame = require('../src/services/plugins/frame');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', 'js', f), 'utf8');
const plain = (v) => JSON.parse(JSON.stringify(v));

it('in the frame: a yes or no, only when it changes, and not before the page listens', () => {
  const doc = frame.document({ html: '', lang: 'de' });
  const start = doc.indexOf('<script>') + '<script>'.length;
  const posted = [];
  let onMessage = null;
  const parent = { postMessage: (m) => posted.push(m) };
  const win = { parent, addEventListener: (t, fn) => { if (t === 'message') onMessage = fn; }, getComputedStyle: () => ({}), innerWidth: 1, innerHeight: 1 };
  vm.runInNewContext(doc.slice(start, doc.indexOf('</script>', start)), { window: win, document: { documentElement: { lang: 'de', offsetHeight: 1, setAttribute() {} }, body: null }, setTimeout: () => 1, clearTimeout() {}, Object, Error, Promise, Math, Number, String, Blob });
  const said = () => posted.filter((m) => m.type === 'gc-unsaved').map(plain);
  for (const v of [false, true, true]) win.GC.unsaved(v);
  assert.deepEqual(said(), []);
  onMessage({ source: parent, data: { type: 'gc-theme', theme: 'dark' } });
  assert.deepEqual(said(), [{ type: 'gc-unsaved', is: true }]);
  for (const v of ['Bitte bleib', 1, {}, undefined, null]) win.GC.unsaved(v);
  assert.deepEqual(said().slice(1), [{ type: 'gc-unsaved', is: false }], 'only true is a yes, and no word goes along');
  const ask = () => onMessage({ source: parent, data: { type: 'gc-unsaved-ask' } });
  ask();
  assert.equal(said().length, 2, 'asked with nothing open: no answer');
  win.GC.unsaved(true);
  ask();
  assert.deepEqual(said().slice(2), [{ type: 'gc-unsaved', is: true }, { type: 'gc-unsaved', is: true }], 'the page has forgotten it: said again');
});

describe('in the page', () => {
  function page(n = 2, admin = false) {
    const handlers = {};
    const on = (type, fn) => { (handlers[type] ||= new Set()).add(fn); };
    let now = 1700000000000;
    const navigator = { userActivation: { isActive: false } };
    const went = [];
    const open = []; // what the document in each frame would answer, null without the client of the bridge
    const frames = Array.from({ length: n }, (_, i) => ({
      contentWindow: { postMessage(m) { if (m.type === 'gc-unsaved-ask' && open[i]) say(i, true); } }, isConnected: true, style: {}, on: {},
      getAttribute: (k) => ({ 'data-plugin-api': `/api/v1/${admin ? '' : 'portal/'}plugins/p${i}/api/`, 'data-plugin-id': `p${i}`, 'data-plugin-pages': '["seite"]' }[k] ?? null), addEventListener(type, fn) { this.on[type] = fn; },
    }));
    const document = { readyState: 'complete', documentElement: { getAttribute: () => 'dark' }, querySelectorAll: () => frames, getElementById: () => null, addEventListener() {}, dispatchEvent: () => true, createElement: () => ({ style: {} }), body: { appendChild() {} } };
    class FakeDate extends Date { static now() { return now; } }
    const window = { GC: {}, addEventListener: on, removeEventListener: (type, fn) => { if (handlers[type]) handlers[type].delete(fn); }, location: { href: 'https://gc.example.com/portal', origin: 'https://gc.example.com', assign: (to) => went.push(to) } };
    vm.runInNewContext(read('plugin-bridge.js'), { window, navigator, document, CustomEvent: class {}, MutationObserver: class { observe() {} }, JSON, Blob, URL, indexedDB: null, fetch: async () => { throw new Error('no fetch'); }, Date: FakeDate, setTimeout, Number, Promise, Object, Set });
    const fire = (type, e) => (handlers[type] || new Set()).forEach((fn) => fn(e));
    function say(i, is, more = {}) { fire('message', { source: frames[i].contentWindow, origin: 'null', data: { type: 'gc-unsaved', is }, ...more }); }
    return {
      frames, fire, say, went, click: (i) => { navigator.userActivation.isActive = i !== null; if (i !== null) document.activeElement = frames[i]; },
      /** The frame has loaded; `is`: something is open in the document there now. */
      loaded(i, is = false) { open[i] = is; frames[i].on.load(); },
      nav: (i, page = 'seite') => fire('message', { source: frames[i].contentWindow, origin: 'null', data: { type: 'gc-nav', page } }), later: (ms) => { now += ms; }, listens: () => (handlers.beforeunload || new Set()).size,
      hello: (i) => fire('message', { source: frames[i].contentWindow, origin: 'null', data: { type: 'gc-hello' } }),
      /** Does it ask? And what stands in the question. */
      leave() { let asked = 0; const e = { preventDefault() { asked += 1; }, returnValue: undefined }; fire('beforeunload', e); return { asked, words: e.returnValue }; },
    };
  }

  it('asks while something is open, once, without a word of the plugin, and listens only then', () => {
    const p = page();
    assert.deepEqual([p.listens(), p.leave().asked], [0, 0], 'a plugin that never says anything: as before');
    p.say(0, true); p.say(0, true);
    assert.equal(p.listens(), 1);
    assert.deepEqual(p.leave(), { asked: 1, words: '' });
    assert.equal(p.leave().asked, 1, 'somebody stayed: the next attempt asks again');
    p.say(0, false);
    assert.deepEqual([p.listens(), p.leave().asked], [0, 0]);
  });
  it('each frame for itself', () => {
    const p = page();
    p.say(0, true); p.say(1, true); p.say(1, false);
    assert.equal(p.leave().asked, 1);
    p.say(0, false);
    assert.equal(p.leave().asked, 0);
  });
  it('only from a frame of this page, and only a yes', () => {
    const p = page();
    p.say(0, true, { source: {} });
    p.say(0, true, { origin: 'https://gc.example.com' });
    for (const is of ['ja', 1, {}, null, undefined]) p.say(0, is);
    assert.equal(p.listens(), 0);
    p.frames[0].isConnected = false;
    p.say(0, true);
    assert.equal(p.leave().asked, 0, 'taken out of the page');
  });
  it('gone with its frame, or with a new document in it', () => {
    const p = page();
    p.say(0, true);
    p.frames[0].isConnected = false;
    assert.equal(p.leave().asked, 0);
    p.say(1, true);
    p.hello(1);
    assert.equal(p.leave().asked, 0);
  });
  it('gone when the frame shows a document that says nothing, whenever gc-hello came and whichever load this script saw', () => {
    const before = {
      'hello, then load': (p) => { p.hello(0); p.loaded(0); },
      'load, then hello': (p) => { p.loaded(0); p.hello(0); },
      'load, and hello much later': (p) => { p.loaded(0); p.later(5000); p.hello(0); },
      'loaded before this script ran': () => {},
    };
    for (const [name, start] of Object.entries(before)) {
      const p = page();
      start(p);
      p.say(0, true);
      assert.equal(p.leave().asked, 1, name);
      p.loaded(0);
      assert.deepEqual([p.leave().asked, p.listens()], [0, 0], name);
    }
  });
  it('a document that said it before it had loaded keeps its mark', () => {
    const p = page();
    p.hello(0); p.say(0, true);
    p.loaded(0, true);
    assert.equal(p.leave().asked, 1);
  });
  it('a plugin that changes the page itself: its own mark does not count, somebody else who leaves is asked', () => {
    const p = page(2, true);
    p.say(0, true);
    p.nav(0);
    assert.deepEqual([p.went.length, p.leave().asked], [1, 0]);
    p.later(1000);
    assert.equal(p.leave().asked, 1);
  });
  it('a plugin cannot make the browser ask about another one again and again', () => {
    const p = page(2, true);
    p.say(0, true); p.say(1, true);
    for (let i = 0; i < 50; i += 1) { p.nav(0); p.later(2000); }
    assert.equal(p.went.length, 0, 'nobody clicked');
    p.click(1); p.nav(0);
    assert.equal(p.went.length, 0, 'the click was in the other frame');
    p.click(0);
    p.nav(0, 'gibt-es-nicht');
    p.nav(0); p.nav(0);
    assert.deepEqual([p.went.length, p.leave().asked], [1, 1], 'once after the click, and the other one counts');
    p.later(1500);
    p.nav(0);
    assert.equal(p.went.length, 2);
    p.click(null); p.later(1500); p.say(1, false);
    p.nav(0);
    assert.equal(p.went.length, 3, 'nothing of another one open: as before, without a click');
  });
  it('never holds up who signs out or is signed out; a question somebody said no to is another matter', () => {
    const p = page();
    p.say(0, true);
    const form = (action) => ({ target: { getAttribute: () => action }, defaultPrevented: false });
    for (const action of ['/logout', '/portal/switch', '/portal/identify', '/portal/kiosk/logout']) { p.later(60000); assert.equal(p.leave().asked, 1); p.fire('submit', form(action)); assert.equal(p.leave().asked, 0, action); }
    p.later(60000);
    p.fire('gc:signing-out', {});
    assert.equal(p.leave().asked, 0);
    p.later(60000);
    p.fire('submit', { ...form('/portal/kiosk/logout'), defaultPrevented: true });
    p.fire('submit', form('/search'));
    assert.equal(p.leave().asked, 1);
  });
  it('the page says so when the session is over, and before a kiosk signs out', () => {
    assert.match(read('session-guard.js'), /gc:signing-out[\s\S]{0,160}location\.href = '\/login'/);
    assert.match(read('portal.js'), /gc:signing-out'\)\); form\.submit\(\)/);
  });
});

it('the frame gets no further rights', () => {
  assert.equal(frame.sandboxAttr(false), 'allow-scripts allow-forms');
  for (const f of ['templates/portal/portal.njk', 'templates/aurora/pages/plugin.njk']) assert.ok(!fs.readFileSync(path.join(__dirname, '..', f), 'utf8').includes('allow-modals'), f);
});
