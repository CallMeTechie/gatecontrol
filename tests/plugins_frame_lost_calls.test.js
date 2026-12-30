'use strict';

// The frame's script (src/services/plugins/frame.js) is sometimes faster than the page around it: what it asked before
// public/js/plugin-bridge.js listened was lost, and the plugin's page stayed empty. It now keeps its questions until
// the page has said something (the bridge always answers gc-hello, and greets a frame that was there first).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
require('./helpers/test-env');
const frame = require('../src/services/plugins/frame');

const plain = (v) => JSON.parse(JSON.stringify(v));

/** The script of a frame; `sent` is what reached the page */
function client() {
  const doc = frame.document({ html: '', lang: 'de' });
  const start = doc.indexOf('>', doc.indexOf('<script')) + 1;
  const sent = [];
  let onMessage;
  const parent = { postMessage: (m) => sent.push(plain(m)) };
  const win = { parent, addEventListener: (t, fn) => { if (t === 'message') onMessage = fn; }, getComputedStyle: () => ({}), innerWidth: 1, innerHeight: 1 };
  const document = { documentElement: { lang: 'de', offsetHeight: 1, setAttribute() {}, style: { setProperty() {} } }, body: null };
  vm.runInNewContext(doc.slice(start, doc.indexOf('</script>', start)), { window: win, document, setTimeout: () => 0, clearTimeout() {}, Object, Error, Promise, String, Number, JSON, Math, Array });
  return { GC: win.GC, sent, say: (data, source = parent) => onMessage({ source, data }) };
}

describe('questions of a plugin frame before the page listens', () => {
  it('are kept, and sent once and in order as soon as the page says something', async () => {
    const c = client();
    assert.deepEqual(c.sent, [{ type: 'gc-hello' }], 'only the greeting goes out at once');
    const got = c.GC.get('rights');
    c.GC.post('save', { a: 1 }).catch(() => {});
    c.GC.on('event', () => {});
    assert.equal(c.sent.length, 1);
    c.say({ type: 'gc-theme', theme: 'dark' });
    assert.deepEqual(c.sent.slice(1).map((m) => [m.type, m.method, m.path]), [['gc-call', 'GET', 'rights'], ['gc-call', 'POST', 'save'], ['gc-subscribe', undefined, undefined]]);
    c.say({ type: 'gc-theme', theme: 'light' });
    assert.equal(c.sent.length, 4, 'nothing a second time');
    c.say({ type: 'gc-result', id: c.sent[1].id, ok: true, data: { x: 1 } });
    assert.deepEqual(plain(await got), { x: 1 });
    c.GC.get('later').catch(() => {});
    assert.equal(c.sent.length, 5, 'from now on at once');
  });

  it('only the page around the frame counts, and only a message of the bridge', () => {
    const c = client();
    c.GC.get('rights').catch(() => {});
    c.say({ type: 'gc-theme', theme: 'dark' }, { not: 'the parent' });
    c.say('gc-theme');
    c.say({ type: 'other' });
    c.say({ type: 5 });
    assert.equal(c.sent.length, 1);
  });

  it('the bridge greets every frame: when it starts and when a frame has loaded or says hello', () => {
    const listeners = {};
    const got = [];
    const contentWindow = { postMessage: (m) => got.push(m.type) };
    const attrs = { 'data-plugin-api': '/api/v1/plugins/x/api/', 'data-plugin-id': 'x' };
    const f = { contentWindow, style: {}, getAttribute: (n) => (n in attrs ? attrs[n] : null), hasAttribute: (n) => n in attrs, addEventListener: (t, fn) => { listeners['frame:' + t] = fn; }, getBoundingClientRect: () => ({ top: 0, bottom: 0, width: 0, height: 0 }), getClientRects: () => [] };
    const document = { readyState: 'complete', documentElement: { getAttribute: () => 'dark' }, body: null, querySelector: () => null, querySelectorAll: () => [f], addEventListener() {} };
    const win = { addEventListener: (t, fn) => { (listeners[t] = listeners[t] || []).push(fn); }, innerHeight: 1, location: {}, getComputedStyle: () => ({}) };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'plugin-bridge.js'), 'utf8'), { window: win, document, MutationObserver: class { observe() {} disconnect() {} }, setTimeout, clearTimeout, navigator: {}, URL, console });
    assert.ok(got.includes('gc-theme'), 'at the start');
    got.length = 0;
    listeners.message.forEach((fn) => fn({ source: contentWindow, origin: 'null', data: { type: 'gc-hello' } }));
    assert.ok(got.includes('gc-theme'), 'hello');
    got.length = 0;
    listeners['frame:load']();
    assert.ok(got.includes('gc-theme'), 'load');
  });
});
