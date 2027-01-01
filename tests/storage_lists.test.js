'use strict';

// Lists of the files on a storage target (drivers' list()): the whole list or an error, never a part of it — what a list does not name counts
// as not there (mediaAreas.js doScan). SMB with an smbclient shim, WebDAV with a small server, a folder here.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-lists-'));
const shim = path.join(root, 'smbclient');
const MANY = 60000;
fs.writeFileSync(shim, `#!/usr/bin/env node
const stdin = require('fs').readFileSync(0, 'utf8');
const say = (s) => new Promise((ok) => process.stdout.write(s, ok));
const line = (n) => '  ' + n.padEnd(40) + '      N    12345  Thu Nov 19 09:18:57 2026\\n';
(async () => {
  const cd = /cd "([^"]*)"/.exec(stdin);
  if (cd) { if (/weg|ohne/.test(cd[1])) await say('cd \\\\' + cd[1] + '\\\\: NT_STATUS_OBJECT_NAME_NOT_FOUND\\n'); return; }
  const ls = (/ls "([^"]*)"/.exec(stdin) || [])[1] || '';
  if (ls.includes('viele')) {
    for (let d = 0; d < ${MANY} / 50; d++) { let s = '\\n\\\\gc\\\\viele\\\\' + d + '\\n  .   D  0  Thu Nov 19 09:18:57 2026\\n'; for (let i = 0; i < 50; i++) s += line('Datei ' + i + '.txt'); await say(s); }
    await say('\\n\\t\\t61440 blocks of size 1024. 100 blocks available\\n');
  } else if (ls.includes('abbruch')) { await say('\\\\gc\\\\abbruch\\n' + line('a.txt')); process.kill(process.pid, 'SIGKILL'); }
  else if (ls.includes('zwischendurch')) await say('\\\\gc\\\\zwischendurch\\n' + line('a.txt') + 'NT_STATUS_OBJECT_NAME_NOT_FOUND listing \\\\gc\\\\zwischendurch\\\\b\\\\*\\n');
  else if (ls.includes('gesperrt')) await say('\\\\gc\\\\gesperrt\\n' + line('a.txt') + 'NT_STATUS_ACCESS_DENIED listing \\\\gc\\\\gesperrt\\\\b\\\\*\\n');
  else if (/weg|ohne/.test(ls)) await say('NT_STATUS_OBJECT_NAME_NOT_FOUND listing \\\\' + ls + '\\n');
})();
`, { mode: 0o755 });
process.env.GC_SMBCLIENT = shim;

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const smb = require('../src/services/storageTargets/drivers/smb');
const webdav = require('../src/services/storageTargets/drivers/webdav');
const local = require('../src/services/storageTargets/drivers/local');

after(() => fs.rmSync(root, { recursive: true, force: true }));

describe('SMB', () => {
  const share = (folder = 'gc') => smb.create({ host: '127.0.0.1', share: 'share', username: 'u', folder }, { password: 'p' });

  it('many files: every one of them', async () => {
    const list = await share().list('viele');
    assert.equal(list.length, MANY);
    assert.deepEqual([list[0].key, list.at(-1).key], ['viele/0/Datei 0.txt', `viele/${MANY / 50 - 1}/Datei 49.txt`]);
  });

  it('cut off, a folder that goes meanwhile, one that cannot be read: an error, no list', async () => {
    await assert.rejects(share().list('abbruch'), { code: 'failed' });
    await assert.rejects(share().list('zwischendurch'), { code: 'failed' });
    await assert.rejects(share().list('gesperrt'), { code: 'denied' });
  });

  it('the folder is not there: empty, and it says so; the target\'s own folder is not there: an error', async () => {
    const list = await share().list('weg');
    assert.deepEqual([list.length, list.none], [0, true]);
    await assert.rejects(share('ohne').list('x'), { code: 'not_found' });
  });
});

describe('WebDAV', () => {
  let server; let answers;
  const entry = (href, extra = '<d:getcontentlength>3</d:getcontentlength>') => `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${extra}</d:prop></d:propstat></d:response>`;
  const dir = (href) => entry(href, '<d:resourcetype><d:collection/></d:resourcetype>');
  const multi = (...x) => `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${x.join('')}</d:multistatus>\n`;
  const nas = () => webdav.create({ url: `http://127.0.0.1:${server.address().port}/dav/`, username: 'u', allowPrivate: true }, { password: 'p' });
  before(async () => {
    server = http.createServer((req, res) => { req.resume(); const x = answers[decodeURIComponent(req.url)]; res.writeHead(x ? 207 : 404, { 'content-type': 'application/xml' }); res.end(x || ''); });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  });
  after(() => server.close());

  it('the whole answer or an error', async () => {
    answers = { '/dav/': multi(dir('/dav/')), '/dav/a/': multi(dir('/dav/a/'), entry('/dav/a/1.txt'), dir('/dav/a/b/')), '/dav/a/b/': multi(dir('/dav/a/b/'), entry('/dav/a/b/2.txt')) };
    assert.deepEqual((await nas().list('a')).map((x) => x.key), ['a/1.txt', 'a/b/2.txt']);
    answers['/dav/a/b/'] = answers['/dav/a/b/'].slice(0, -20);
    await assert.rejects(nas().list('a'), { code: 'protocol' });
    for (const x of [multi(dir('/anders/a/b/'), entry('/anders/a/b/2.txt')), multi(), multi(dir('/dav/a/b/'), entry('/dav/a/b/%FF.txt')), multi(dir('/dav/a/b/'), entry('<![CDATA[/dav/a/b/2.txt]]>')), '<d:multistatus xmlns:d="DAV:"/>']) {
      answers['/dav/a/b/'] = x;
      await assert.rejects(nas().list('a'), { code: 'protocol' }, x);
    }
  });

  it('names as servers write them: every file under its own name', async () => {
    const names = { "Tom&apos;s.txt": "Tom's.txt", 'Kim&#39;s.txt': "Kim's.txt", 'A &amp; B &#x22;C&#x22;.txt': 'A & B "C".txt', 'Nr#1.txt': 'Nr#1.txt', 'Nr%232.txt': 'Nr#2.txt', '100%.pdf': '100%.pdf', '50%25.pdf': '50%.pdf', 'wer?.txt': 'wer?.txt', 'Gr%C3%BC%C3%9Fe.txt': 'Grüße.txt' };
    answers = { '/dav/': multi(dir('/dav/')), '/dav/a/': `${multi(dir('/dav/a/'), ...Object.keys(names).map((n) => entry(`/dav/a/${n}`)))}<!-- eins -->\n<!-- zwei -->\n` };
    assert.deepEqual((await nas().list('a')).map((x) => x.key), Object.values(names).map((n) => `a/${n}`));
    // whole addresses, the folder without its slash
    answers['/dav/a/'] = multi(dir('http://nas.lan:5006/dav/a'), entry('http://nas.lan:5006/dav/a/1.txt'));
    assert.deepEqual((await nas().list('a')).map((x) => x.key), ['a/1.txt']);
  });

  it('the folder is not there: empty, and it says so; the target itself is not there: an error', async () => {
    answers = { '/dav/': multi(dir('/dav/')) };
    const list = await nas().list('a');
    assert.deepEqual([list.length, list.none], [0, true]);
    answers = {};
    await assert.rejects(nas().list('a'), { code: 'not_found' });
  });
});

describe('a folder on this server', () => {
  it('what cannot be looked at is an error; not there: empty, and it says so', async (t) => {
    const base = path.join(root, 'platte');
    fs.mkdirSync(path.join(base, 'a', 'b'), { recursive: true });
    for (const f of ['a/1.txt', 'a/b/2.txt']) fs.writeFileSync(path.join(base, f), 'x');
    const disk = local.create({ path: base });
    assert.deepEqual((await disk.list('a')).map((x) => x.key).sort(), ['a/1.txt', 'a/b/2.txt']);
    const none = await disk.list('c');
    assert.deepEqual([none.length, none.none], [0, true]);
    await assert.rejects(local.create({ path: path.join(root, 'nicht-eingehängt') }).list('a'), { code: 'not_found' });
    const stat = fs.promises.stat;
    t.mock.method(fs.promises, 'stat', async (p, ...x) => { if (String(p).endsWith('2.txt')) throw Object.assign(new Error('EIO'), { code: 'EIO' }); return stat(p, ...x); });
    await assert.rejects(disk.list('a'));
  });
});
