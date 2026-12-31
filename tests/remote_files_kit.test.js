'use strict';

// The file area without a browser (public/js/remote-files-kit.js) and what its page needs (texts, templates).
// Clicking through it: tests/e2e/scenarios/49-ssh-files.js.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const K = require('../public/js/remote-files-kit');
const { OPS, STATUS } = require('../src/routes/remoteFiles');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

describe('file area: kit', () => {
  it('sizes and dates', () => {
    assert.deepEqual([0, 512, 1536, 88064, 10 * 1024 ** 3].map((n) => K.size(n, 'de')), ['0 B', '512 B', '1,5 KB', '86 KB', '10 GB']);
    assert.equal(K.size(null, 'de'), '');
    const now = new Date(2026, 11, 30, 15).getTime();
    assert.equal(K.when(new Date(2026, 11, 30, 14, 2).getTime() / 1000, 'de', now), '14:02');
    assert.equal(K.when(new Date(2026, 11, 2).getTime() / 1000, 'de', now), '02.12.');
    assert.equal(K.when(new Date(2025, 11, 2).getTime() / 1000, 'de', now), '02.12.2025');
  });
  it('folders first, numbers as numbers', () => {
    const e = (name, type, size, link) => ({ name, type, size, link });
    const l = [e('b10', 'file', 1), e('b9', 'file', 3), e('z', 'dir'), e('l', 'link', 0, { type: 'dir' }), e('A', 'file', 2)];
    const n = (x) => x.map((y) => y.name).join(' ');
    assert.equal(n(K.sort(l, 'name', false, 'de')), 'l z A b9 b10');
    assert.equal(n(K.sort(l, 'size', true, 'de')), 'z l b9 A b10');
  });
  it('names', () => {
    assert.deepEqual(['a', '', ' ', 'a/b', '..', 'ü'.repeat(128)].map(K.nameFault), [null, 'empty', 'empty', 'slash', 'dots', 'long']);
    assert.equal(K.kind({ type: 'file', name: 'x.PNG' }), 'image');
    assert.equal(K.kind({ type: 'link', name: 'x', link: { type: null } }), 'link');
  });
  it('the address of a download is a path of this site, whatever the values are', () => {
    assert.equal(K.downloadUrl('/remote/session/Ab_-1/files', 'c0ffee'), '/remote/session/Ab_-1/files/download/c0ffee');
    assert.equal(K.downloadUrl('/x', 'c0ffee', true), '/x/download/c0ffee?as=root');
    for (const base of ['javascript:alert(1)//', '//evil.example/x', '/a//b', '/a/../b', 'https://evil.example/', '/a?b', '/', '', null]) assert.equal(K.downloadUrl(base, 'k'), null, String(base));
    for (const key of ['', 'a&b=c', '"><b>', '../x', 'a b', null, 5, 'a'.repeat(65)]) assert.equal(K.downloadUrl('/x', key), null, String(key));
  });
  it('many ids in pieces a request can carry', () => {
    assert.deepEqual(K.pieces(['a', 'b']), [['a', 'b']]);
    const ids = Array.from({ length: 1700 }, (_, i) => 'x'.repeat(300) + i);
    const all = K.pieces(ids);
    assert.deepEqual(all.flat(), ids);
    assert.ok(all.every((x) => x.length <= 500 && JSON.stringify(x).length < 70000));
    assert.equal(K.pieces(['y'.repeat(100000), 'z']).length, 2);
  });
  it('the parts of an upload: small first, larger on a quick line, halved on a slow one', () => {
    const max = 8 << 20;
    let n = K.nextPart(null, 0, max);
    assert.equal(n, 1 << 20);
    for (let i = 0; i < 5; i++) n = K.nextPart(n, 1000, max);
    assert.equal(n, max);
    assert.equal(K.nextPart(n, 10000, max), max);
    for (let i = 0; i < 9; i++) n = K.nextPart(n, i % 2 ? Infinity : 30000, max);
    assert.equal(n, 128 * 1024);
    assert.equal(K.nextPart(null, 0, 1000), 1000);
  });
  it('gives up after about five minutes', () => {
    let sum = 0;
    let n = 0;
    for (let ms; (ms = K.backoff(n)) != null; n++) sum += ms;
    assert.ok(sum > 4 * 60000 && sum < 7 * 60000, String(sum));
  });
  it('a dropped folder: every file with its folders, empty ones too, more than one page of a reader', async () => {
    const file = (name) => ({ isFile: true, name, file: (ok) => ok({ name }) });
    const dir = (name, list) => ({ isFile: false, name, createReader() { let i = 0; return { readEntries: (ok) => { const p = list.slice(i, i + 100); i += 100; ok(p); } }; } });
    const item = (e) => ({ kind: 'file', webkitGetAsEntry: () => e });
    const out = await K.fromDrop({ items: [item(dir('a', [dir('leer', []), dir('b', Array.from({ length: 150 }, (_, i) => file('f' + i)))])), item(file('x'))] });
    assert.equal(out.length, 152);
    assert.deepEqual(out[0], { file: null, folders: ['a', 'leer'] });
    assert.deepEqual(out[1].folders, ['a', 'b']);
    assert.deepEqual(out.at(-1), { file: { name: 'x' }, folders: [] });
  });
});

describe('file area: page', () => {
  const js = read('public/js/remote-files.js');
  it('every text is there in both languages, none is left over', () => {
    const partial = [...read('templates/aurora/partials/remote-files-texts.njk').matchAll(/^ {2}(\w+): t\('remote\.files\.(\w+)'\)/gm)].map((m) => { assert.equal(m[1], m[2]); return m[1]; });
    const used = new Set([...js.matchAll(/\bT\('(\w+)'/g), ...js.matchAll(/, '([a-z_]+)', '', function|, '([a-z_]+)', ' is-red'/g)].flatMap((m) => m.slice(1).filter(Boolean)));
    for (const m of js.matchAll(/\bN\('(\w+)'/g)) { used.add(m[1] + '_one'); used.add(m[1] + '_other'); }
    for (const m of js.matchAll(/\b([TN])\([\w.]+ \? '(\w+)' : '(\w+)'/g)) for (const k of m.slice(2)) for (const end of m[1] === 'N' ? ['_one', '_other'] : ['']) used.add(k + end);
    for (const k of ['found', 'seen', 'time']) used.add('find_over_' + k);
    for (const k of ['deleted', 'put_away']) { used.add(k + '_one'); used.add(k + '_other'); }
    for (const k of K.KNOWN) used.add('err_' + k);
    for (const k of ['err_other', 'name_slash', 'name_dots', 'name_long', 'name_empty', 'up_wait', 'up_done', 'up_stopped', 'hidden_show', 'hidden_hide', 'only_hidden', 'empty', 'sort_up', 'sort_down', 'denied_title', 'fault_title', 'root_over_title', 'signed_in', 'signed_root', 'err_denied_root', 'err_no_trash_root', 'link_gone', 'cancel', 'close',
      ...['name', 'mtime', 'size', 'owner'].flatMap((c) => ['col_' + c, 'sort_' + c])]) used.add(k);
    used.delete('name_'); used.delete('sort_'); used.delete('col_'); used.delete('up_'); used.delete('find_over_');
    assert.deepEqual([...used].filter((k) => !partial.includes(k)), [], 'missing in the partial');
    assert.deepEqual(partial.filter((k) => !used.has(k)), [], 'left over');
    for (const lang of ['de', 'en']) { const t = JSON.parse(read(`src/i18n/${lang}.json`)); for (const k of partial) assert.ok(t['remote.files.' + k], `${lang}: ${k}`); }
  });
  it('a refusal of the server has a sentence or the general one', () => {
    for (const c of STATUS.keys()) assert.match(K.errorKey(c), /^err_/);
    assert.equal(K.errorKey('constructor'), 'err_other');
  });
  it('asks only for what the server knows; names are never markup', () => {
    for (const m of js.matchAll(/\bact(?:Of)?\([^,()]+(?:\(\))?, '(\w+)'/g)) assert.ok(OPS.has(m[1]), m[1]);
    assert.doesNotMatch(js, /innerHTML|insertAdjacentHTML|outerHTML|document\.write/);
  });
  it('the terminal page shows nothing of it as long as nobody hands it an area', () => {
    const page = read('templates/aurora/pages/remote-term.njk');
    for (const line of page.split('\n').filter((l) => /rterm-btn-files|rterm-files|remote-files|rf-cfg/.test(l))) assert.ok(/\{% if term\.files %\}|\{% endif %\}|include|rf-cfg|script src/.test(line), line);
    // and it hands one over only for a ticket that has files
    assert.match(read('src/routes/remoteSession.js'), /filesOf = \(t\) => \(t\.files \?/);
  });

  it('a text for the editor and back: endings, the mark at the start and the encoding stay', () => {
    const b = (v) => Buffer.from(v);
    const back = (raw, edit, latin1 = false) => { const t = K.textIn(raw, latin1); const r = K.textBack(t, edit(t.text)); return r && Buffer.from(r); };
    const same = (t) => t;
    for (const raw of ['', 'a', 'a\n', 'a\r\nb\r\n', '\ufeffa\r\nb', 'a\rb\r', 'a\r\nb\nc\r\n\n', '\n\n', '\u2028x\u00a0']) assert.ok(back(raw, same).equals(b(raw)), JSON.stringify(raw));
    assert.equal(K.textIn('\ufeffa\r\nb', false).text, 'a\nb');
    // untouched lines keep their own ending, new ones get the most common
    assert.equal(String(back('a\r\nb\nc\r\nd', (t) => t.replace('b\n', 'b\nneu\n'))), 'a\r\nb\nneu\r\nc\r\nd');
    assert.equal(String(back('a\r\nb\nc\r\nd', (t) => t.replace('a\n', ''))), 'b\nc\r\nd');
    assert.equal(String(back('a\nb\r\nc', (t) => t + '\n')), 'a\nb\r\nc\n');
    assert.equal(String(back('x', () => '')), '');
    assert.ok(back('gr\u00fc\u0080\r\n', (t) => t + '\u00df', true).equals(Buffer.from([0x67, 0x72, 0xfc, 0x80, 0x0d, 0x0a, 0xdf])));
    const t = K.textIn('\u00fc\r\n', true);
    assert.equal(K.textBack(t, '\u00fc\n\u20ac'), null, 'one byte does not hold it');
    assert.equal(Buffer.from(K.textBack(t, '\u00fc\n\u20ac', true)).toString(), '\u00fc\r\n\u20ac');
    for (const [raw, l] of [['\ufeffa\r\n', false], ['\u00fc\n', true]]) assert.deepEqual(K.textOf(K.textBack(K.textIn(raw, l), K.textIn(raw, l).text), l), K.textIn(raw, l));
  });

  it('changed: the lines between what stayed at the start and at the end', () => {
    for (const [a, c, want] of [['a\nb\nc', 'a\nx\nc', [1, 1, 1]], ['a', 'a', [1, 0, 0]], ['a\nb', 'a\nx\ny\nb', [1, 0, 2]], ['a\na\na', 'a\na', [2, 1, 0]], ['', 'a\nb', [0, 1, 2]]]) assert.deepEqual(Object.values(K.changed(a, c)), want, JSON.stringify([a, c]));
  });

  it('a path for the shell: one word, the very bytes, and nothing that ends the line', () => {
    const id = (b) => Buffer.from(b).toString('base64url');
    const names = ['a.txt', 'mit leer', "it's", "'; echo x; '", '$(echo x)', '`echo x`', '$HOME', '"', '\\', 'a\\', '!!', '~', '*', '-n', '#x', 'ä ö', '😀', 'a\nb', 'a\recho x', '\x1b[200~x\x1b[201~', '\x03', '\x7f', 'x\u0085y', 'foto\u202egpj.png', 'a\u2028b', '%s%n', "$'x'", Buffer.from([0x66, 0xff, 0x27, 0x0a])];
    const { execFileSync } = require('node:child_process');
    for (const n of names) {
      const want = Buffer.concat([Buffer.from('/tmp/o r/'), Buffer.from(n)]);
      const word = K.shellPath(id('/tmp/o r'), id(n));
      assert.ok(!/[\p{Cc}\u2028\u2029\u202e]/u.test(word), JSON.stringify(word));
      assert.ok(/^\$?'\/tmp/.test(word) && word.endsWith("'"), word);
      // two of them, and something after: no word swallows the next
      const got = execFileSync('bash', ['--norc', '-c', `printf '%s\\0' ${word} ${word} ende`]);
      assert.ok(got.equals(Buffer.concat([want, Buffer.from([0]), want, Buffer.from([0]), Buffer.from('ende\0')])), JSON.stringify(word));
      if (word[0] !== '$') assert.ok(execFileSync('sh', ['-c', `printf %s ${word}`]).equals(want), word);
    }
    assert.equal(K.shellPath(id('/'), id('etc')), "'/etc'");
    assert.equal(K.shellPath(id('/a'), id("it's")), "'/a/it'\\''s'");
  });

  it('a picture is what its bytes say; an SVG is text', () => {
    const f = (name) => K.maybePicture({ name, type: 'file' });
    assert.deepEqual([f('a.png'), f('a.JPG'), f('a.svg'), f('a.html'), K.maybeText({ name: 'a.svg', type: 'file' })], [true, true, false, false, true]);
    const t = (s) => K.pictureType(Buffer.from(s, 'latin1'));
    assert.deepEqual([t('\x89PNG\r\n\x1a\nxx'), t('\xff\xd8\xff\xe0'), t('GIF89a'), t('RIFF1234WEBP'), t('\0\0\0\x1cftypavif'), t('BM12'), t('\0\0\x01\0')], ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp', 'image/x-icon']);
    for (const bad of ['', '<svg xmlns="x">', '<html>', '\x89PN', 'RIFF1234WAVE', '\0\0\0\x1cftypheic', ' GIF89a']) assert.equal(t(bad), null, bad);
  });

  it('maybeText: not a picture, an archive or a folder; the size may be unknown', () => {
    const f = (name, x) => K.maybeText({ name, type: 'file', ...x });
    assert.deepEqual([f('a.html'), f('a.txt'), f('Makefile'), f('a.png'), f('a.zip'), f('x', { type: 'dir' }), f('l', { type: 'link', link: { type: 'file' } })], [true, true, true, false, false, false, true]);
  });
});
