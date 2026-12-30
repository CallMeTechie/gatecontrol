'use strict';

// What pages put into <script> blocks (src/utils/scriptJson.js): a name somebody gave a device must arrive as text and
// never end the block.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const nunjucks = require('nunjucks');
const { scriptJson, addTo } = require('../src/utils/scriptJson');

const DIR = path.join(__dirname, '..', 'templates');
const NAME = 'PC </script><form action="/x">&amp;<!-- \u2028 "ä" \' {{ 1 }}';
const files = fs.readdirSync(DIR, { recursive: true }).map(String).filter((f) => f.endsWith('.njk'));

const env = new nunjucks.Environment(new nunjucks.FileSystemLoader(DIR), { autoescape: true });
addTo(env);
/** The value of the block `id`, read like the browser does: up to the first "</script". */
function block(html, id) { return JSON.parse(new RegExp(`<script[^>]*id="${id}"[^>]*>([\\s\\S]*?)</script`, 'i').exec(html)[1]); }
const locals = { t: (k) => k, language: 'de', cspNonce: 'n', csrfToken: 'c', appName: 'GateControl', appVersion: '1' };

describe('values in <script> blocks', () => {
  it('arrive unchanged and never end the block', () => {
    assert.equal(JSON.parse(scriptJson({ n: NAME })).n, NAME);
    assert.doesNotMatch(scriptJson({ [NAME]: [NAME] }), /[<>&\u2028\u2029]/);
    assert.equal(scriptJson(undefined), 'null');
  });
  it('the name of a device on the page of its files, and beside its terminal', () => {
    const alone = env.render('aurora/pages/remote-files.njk', { ...locals, files: { base: '/remote/session/x/files', target: NAME } });
    const beside = env.render('aurora/pages/remote-term.njk', { ...locals, remoteRef: 'r', term: { mode: 'control', record: false, tmux: null, target: NAME, files: { base: '/remote/session/x/files' }, gateway: null } });
    for (const html of [alone, beside]) {
      assert.equal(block(html, 'rf-cfg').title, NAME);
      assert.doesNotMatch(html, /<form action="\/x">/);
      assert.equal(block(html, 'rf-i18n').title, 'remote.files.title');
    }
  });
  it('no template dumps past the filter, and none builds markup in an expression', () => {
    const bad = [];
    for (const f of files) {
      const s = fs.readFileSync(path.join(DIR, f), 'utf8');
      for (const m of s.matchAll(/\|\s*dump\b[^}]*|\{\{[^}]*'[^'}]*<[^'}]*'[^}]*\|\s*safe[^}]*\}\}/g)) bad.push(`${f}: ${m[0].slice(0, 80)}`);
    }
    assert.deepEqual(bad, []);
  });
});
