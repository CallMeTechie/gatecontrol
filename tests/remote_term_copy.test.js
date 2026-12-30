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

  it('the end of a session: why, and whether connecting again makes sense', () => {
    const e = (m, tmux) => { const r = K.ending(m, tmux); return [r.why, r.again]; };
    assert.deepEqual(e({ reason: 'client', code: null }), [null, true], 'the person ended it');
    assert.deepEqual(e({ reason: 'closed', code: 0 }, true), ['ended_program', true]);
    assert.deepEqual(e({ reason: 'closed', code: 130 }), ['ended_program', true], 'a shell ends with the code of its last command');
    assert.deepEqual(e({ reason: 'closed', code: 1 }, true), ['ended_device', true], 'tmux lost its server');
    for (const m of [{ reason: 'closed', code: null }, { reason: 'connection_lost', code: null }]) assert.deepEqual(e(m), ['ended_device', true]);
    for (const reason of ['ended_by_plugin', 'ended_by_core', 'idle', undefined]) assert.deepEqual(e({ reason, code: null }), ['ended_core', false]);
    for (const lang of ['de', 'en']) for (const k of ['ended_program', 'ended_device', 'ended_core']) assert.ok(JSON.parse(read(`src/i18n/${lang}.json`))['remote.term.' + k], `${lang} ${k}`);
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
