'use strict';

// The text of the SSH terminal for the clipboard and the page around it (public/js/remote-term-copy.js).
// What the mouse, the keys and the menu do is checked in the browser: tests/e2e/scenarios/48-terminal-copy.js.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const K = require('../public/js/remote-term-kit');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

describe('SSH terminal: copy', () => {
  it('cleanSelection: no spaces and no empty lines at the end, everything else as it is', () => {
    assert.equal(K.cleanSelection('ls -la   \n  zwei \t\n\nvier'), 'ls -la\n  zwei\n\nvier');
    assert.equal(K.cleanSelection('a  \r\nb  \r\n   \r\n'), 'a\r\nb');
    assert.equal(K.cleanSelection('   \n  '), '');
    assert.equal(K.cleanSelection(''), '');
    assert.equal(K.cleanSelection(undefined), '');
    const t0 = Date.now();
    K.cleanSelection((' '.repeat(5000) + 'x\n').repeat(200));
    assert.ok(Date.now() - t0 < 1000);
  });

  it('every text the script asks for is on the page and in both languages', () => {
    const js = read('public/js/remote-term-copy.js');
    const page = read('templates/aurora/pages/remote-term.njk');
    const used = new Set([...js.matchAll(/'((?:mark|paste|copy|key|mouse|nothing)_[a-z_]+|copied)'/g)].map((m) => m[1]));
    assert.ok(used.size >= 14, [...used].join(' '));
    for (const lang of ['de', 'en']) {
      const texts = JSON.parse(read(`src/i18n/${lang}.json`));
      for (const k of used) assert.ok(texts['remote.term.' + k], `${lang}: ${k}`);
      for (const m of page.matchAll(/t\('(remote\.term\.[a-z_]+)'\)/g)) assert.ok(texts[m[1]], `${lang}: ${m[1]}`);
    }
    for (const k of used) assert.ok(page.includes(`  ${k}: t('remote.term.${k}')`), 'page: ' + k);
  });

  it('no markup from the terminal; a program cannot reach the clipboard (no OSC 52)', () => {
    const js = read('public/js/remote-term-copy.js') + read('public/js/remote-term.js');
    assert.doesNotMatch(js, /innerHTML|insertAdjacentHTML|outerHTML/);
    assert.doesNotMatch(js, /registerOscHandler|ClipboardAddon/);
  });
});
