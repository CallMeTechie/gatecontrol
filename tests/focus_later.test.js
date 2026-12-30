'use strict';

// public/js/focus-later.js: the late cursor of a dialog never takes the field away from somebody who is typing (in the browser:
// tests/e2e/scenarios/53-cursor.js) — and no page puts it there on its own timer again.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { later } = require('../public/js/focus-later.js');

function dialog() {
  const doc = { activeElement: null };
  const listeners = new Map();
  const node = (field = true) => ({ matches: () => field, focus() { doc.activeElement = this; } });
  const inside = [];
  const box = {
    ownerDocument: doc,
    contains: (n) => inside.includes(n),
    addEventListener: (e, fn) => listeners.set(e, fn),
    removeEventListener: (e, fn) => { assert.equal(listeners.get(e), fn); listeners.delete(e); },
  };
  const add = (n) => { inside.push(n); return n; };
  const opener = node(false);
  opener.focus();
  return { doc, box, opener, listeners, name: add(node()), other: add(node()), close: add(node(false)), outside: node() };
}
const after = () => new Promise((r) => setTimeout(r, 15));

describe('focus-later', () => {
  it('nobody was there: the first field gets the cursor, also from the close button or a field openModal chose', async () => {
    for (const start of ['opener', 'close', 'other', 'outside']) {
      const d = dialog();
      d[start].focus();
      later(d.name, { within: d.box });
      await after();
      assert.equal(d.doc.activeElement, d.name, start);
      assert.equal(d.listeners.size, 0, 'nothing keeps listening');
    }
  });

  it('somebody went to another field, or typed in the one they were in: they stay', async () => {
    const d = dialog();
    later(d.name, { within: d.box, ms: 5 });
    d.other.focus();
    await after();
    assert.equal(d.doc.activeElement, d.other);
    for (const sign of ['keydown', 'input', 'pointerdown']) {
      const e = dialog();
      e.other.focus(); // openModal put it there
      later(e.name, { within: e.box });
      e.listeners.get(sign)();
      await after();
      assert.equal(e.doc.activeElement, e.other, sign);
    }
  });

  it('a target looked up late, gone, or one that cannot be focused', async () => {
    const d = dialog();
    later(() => d.name, { within: d.box });
    await after();
    assert.equal(d.doc.activeElement, d.name);
    for (const target of [() => null, { focus() { throw new Error('gone'); } }]) {
      const e = dialog();
      later(target, { within: e.box });
      await after();
      assert.equal(e.doc.activeElement, e.opener);
    }
  });

  it('no script focuses a field from a timer of its own', () => {
    const dir = path.join(__dirname, '..', 'public', 'js');
    const own = fs.readdirSync(dir).filter((f) => f.endsWith('.js') && f !== 'focus-later.js')
      .filter((f) => /setTimeout\((?:function \(\)|\(\)) ?(?:=> ?)?[^\n]*\.focus\(/.test(fs.readFileSync(path.join(dir, f), 'utf8')));
    assert.deepEqual(own, [], 'use GCFocus.later');
    assert.match(fs.readFileSync(path.join(__dirname, '..', 'templates', 'aurora', 'layout.njk'), 'utf8'), /\/js\/focus-later\.js/);
  });
});
