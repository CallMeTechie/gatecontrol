'use strict';

// services/mcp/shape.js: only named fields leave, and nothing that looks like key material, whatever its field is called.

require('./helpers/test-env');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { shape, text, trace, url, log } = require('../src/services/mcp/shape');

describe('what of an answer reaches the model', () => {
  it('only the named fields; of the others only the name', () => {
    const r = shape({ peers: [{ id: 1, name: 'a', private_key: 'x' }, { id: 2, token: { a: 1 } }], total: 2, extra: [1] }, { peers: [{ id: 1, name: 1 }], total: 1 });
    assert.deepEqual(r, { value: { peers: [{ id: 1, name: 'a' }, { id: 2 }], total: 2 }, hidden: ['extra', 'peers[].private_key', 'peers[].token'] });
  });
  it('a value of another kind is left out, also an object where a text was', () => {
    assert.deepEqual(shape({ a: { password: 'x' }, b: 'text', c: [1], d: null }, { a: 1, b: [1], c: { x: 1 }, d: 1 }), { value: { d: null }, hidden: ['a', 'b', 'c'] });
  });
  it('maps with data as keys, and nothing gets through as __proto__', () => {
    assert.deepEqual(shape({ 7: { up: true, key: 'x' } }, { '*': { up: 1 } }), { value: { 7: { up: true } }, hidden: ['.*.key'] });
    const r = shape(JSON.parse('{"__proto__":{"admin":true},"constructor":1,"geheimer name":2}'), { a: 1 });
    assert.deepEqual([r.value, ({}).admin], [{}, undefined]);
    assert.ok(!JSON.stringify(r.hidden).includes('geheimer'));
  });
  it('a wrong entry is an error', () => {
    for (const bad of [null, undefined, 2, 'all', [], [1, 1], { a: null }, { a: true }]) assert.throws(() => shape({ a: 1 }, bad), /unknown shape/);
  });
  it('long lists and texts are cut', () => {
    const r = shape({ l: Array.from({ length: 700 }, (_, i) => i), t: 'x '.repeat(5000) }, { l: [1], t: 1 });
    assert.equal(r.value.l.length, 500);
    assert.ok(r.value.t.length <= 2001 && r.hidden.length === 1);
  });
  it('takes out what looks like a key, wherever it stands', () => {
    const wg = crypto.randomBytes(32).toString('base64');
    for (const s of [wg, `PresharedKey = ${wg}`, `gc_${'a1'.repeat(48)}`, `gc_gw_${'b2'.repeat(30)}`, `gcm_${'c3'.repeat(20)}`, `Bearer eyJhbGciOi12.eyJzdWIiOi34.c2lnbmF0dXJl`, 'https://kim:Geheim4711@nas.example.com/x',
      'password=Geheim4711', '"api_key": "Geheim4711"', 'token: Geheim4711', '-----BEGIN PRIVATE KEY-----\nGeheim4711\n-----END PRIVATE KEY-----', `sk-proj-${'x'.repeat(30)}`]) {
      const out = text(s);
      assert.ok(!/Geheim4711|a1a1|b2b2|c3c3|eyJ|xxxx/.test(out) && !out.includes(wg), out);
    }
  });
  it('a net for the usual ways to write a secret', () => {
    const S = 'Ab3dEf6hIj9kLm2n';
    // the list of the review of #717, and what else came to mind
    const list = [`Authorization: Bearer ${S}`, 'authorization: Basic a2ltOmdlaGVpbQ==', `Proxy-Authorization=Digest ${S}`, `Bearer ${S}`, `smtp_password=${S}`, `db_password: ${S}`, `client_secret=${S}`, `access_token=${S}`, `refresh_token: ${S}`,
      `{"accessToken":"${S}"}`, `{"client_secret":"${S}"}`, `{"passwords":["${S}","x"]}`, `X-Api-Key: ${S}`, `psk=${S}`, `passphrase: ${S}`, `password "${S}"`, `password "drei gewöhnliche ${S} Wörter"`, `Passwort ${S}`, `pwd=${S}`, `Kennwort: ${S}`, `Schlüssel=${S}`,
      `https://a.example.com/reset/${S}Qq44`, `https://a.example.com?token=${S}`, `https://a.example.com/x?sig=${S}`, `https://a.example.com/#access_token=${S}`, `GET /x?code=${S} 200`, `mysql://u:p/w${S}@h/x`, `mysql://u:p?w${S}@h/x`, `--token ${S}`, `--db-password=${S}`, `-p${S}`, `mysql -p${S} -u x`,
      `Cookie: sid=${S}`, `Cookie: a=1; sid=${S}`, `set-cookie: gc.sid=s%3A${S}`, `token ${S}`, `accessToken ${S} · client_secret ${S} · user x`, `smtp_password ganz${S}`, `apiKey => ${S}`, `password=(${S})`, `x\u200b password\u200b=\u202e${S}`,
      `secret:\n${S}`, `config password = ${S}`, `PASSWORD=${S}`, `DB_PASS=${S}`, `userPin: ${S}`, `token client_secret ${S}`, `password_changed --token ${S}`];
    for (const s of list) assert.ok(!text(s).includes(S) && !text(s).includes('a2ltOmd'), `${s} → ${text(s)}`);
    const shapes = ['pin=4711', 'pin 4711', 'code 1A2B-3C4D-5E6F-7A8B', 'code=483920', 'XXXX7-9ABCD-12345-EFGHI', 'Code 7K2M-9QXB', '031-45-154', '3497-011-2332', 'github_pat_11ABCDEFG0123456789abcdef', `ghp_${'a1B2'.repeat(9)}`, 'AIzaSyA1234567890abcdefghijklmnopqrstuv',
      '123456789:AAF1234567890abcdefghijklmnopqrstuv', 'sk-ant-api03-abcdefghijklmnopqrst', 'AKIAIOSFODNN7EXAMPLE', 'xoxb-1234567890-abcdefghij', 'deadbeefdeadbeefdeadbeefdeadbeef', crypto.randomBytes(32).toString('hex'), crypto.randomBytes(20).toString('hex'),
      '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$abc', '$2b$10$abcdefghijklmnopqrstuv'];
    for (const s of shapes) assert.ok(text(s).includes('[hidden]') && !text(s).includes(s.split(/[ =]/).pop()), `${s} → ${text(s)}`);
    // thrown together in any alphabet: hardly one gets through
    let through = 0;
    for (let i = 0; i < 1000; i++) for (const e of ['hex', 'base64url', 'base64']) { const r = crypto.randomBytes(24).toString(e); if (text(`x ${r} y`).includes(r)) through += 1; }
    assert.ok(through <= 15, `${through} of 3000 random values`);
  });
  it('… also inside other ways to write things down', () => {
    const S = 'Sommerhaus';
    for (const s of [`body {\\"password\\":\\"${S}\\"}`, `{\\\\\\"token\\\\\\":\\\\\\"${S}\\\\\\"}`, `{"name":"password","value":"${S}"}`, `{"value":"${S}","name":"password"}`, `<password>${S}</password>`, `<ns:Password type="x">${S}</ns:Password>`, `name="password" value="${S}"`,
      `[password] => ${S}`, `['password'] = '${S}'`, `password%3D${S}`, `user%3Dkim%26password%3D${S}`, `password: Haus X ${S}`, `password = a ${S} b`, `secret="${S}`, `secret='a ${S}`, `curl -u kim:${S} https://a.example.com`, `curl --user kim:${S} x`, `sshpass -p ${S} ssh kim@x`, `mysql -u kim -p${S} db`,
      `ldapsearch -D cn=x -w ${S} -b y`, `docker login -u kim -p ${S} x`, `CREATE USER kim IDENTIFIED BY '${S}'`, `ALTER USER kim IDENTIFIED WITH x AS '${S}'`, `WIFI:S:Haus;T:WPA;P:${S};;`, `WIFI:T:WPA;P:a\\;${S};S:x;;`, `Kennwort: ${S}, danach`, `X-Auth-Token: a ${S}`,
      `machine a login kim password ${S}1`, `PASSWORD '${S}'`,
      `%22password%22%3A%22${S}%22`, `{&quot;password&quot;:&quot;${S}&quot;}`, `password=b'${S}'`, `password: |\n  ${S}\n  ${S}\nname: x`, `<password><![CDATA[${S}]]></password>`, `<key>password</key>\n<string>${S}</string>`,
      `{"name":"password","type":"text","value":"${S}"}`, `password | ${S}`, `password;${S}`, `Passwort → ${S}`]) assert.ok(!text(s).includes(S), `${s} → ${text(s)}`);
    // the codes a device is set up with, as people and GateControl write them
    for (const s of ['1a2b-3c4d-5e6f-7a8b', '1A2B3C4D5E6F7A8B', '1a2b3c4d5e6f7a8b', '1a2b 3c4d 5e6f 7a8b']) assert.ok(!text(`Code ${s} eingelöst`).includes(s), text(`Code ${s} eingelöst`));
  });
  it('… and leaves what is none', () => {
    for (const s of ['drucker-werkstatt', 'vorschau.example.com', '10.8.0.40/32', '2026-12-30T10:00:00Z', '2026-12-30T10:00:00.123Z', 'Das Passwort wurde geändert', 'Token abgelaufen', 'token expired after 5 minutes', 'https://nas.example.com:5001/web', 'gatecontrol-backup-2026-12-30-101500.json.gz',
      '3f2504e0-4f89-11d3-9a0c-0305e82c3301', 'aa:bb:cc:dd:ee:ff', 'fe80::1', 'token count 5', 'keys: 3', 'password_set: true', 'has_password=true', 'Zeit 10:15:30', 'DESKTOP-4F7K2J9', '0x00158d0001a2b3c4', 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0',
      'GateControl 1.372.8', 'Synology DS920+ (Intel(R) Celeron(R) J4125 CPU @ 2.00GHz)', 'code: ECONNREFUSED', 'error code ERR_STREAM_PREMATURE', 'code=http_502', 'session ended', 'shipping: morgen', 'mapping=eins', '/api/v1/users/3/tokens', 'ghcr.io/callmetechie/gatecontrol-gateway:1.20.0', 'statusCode: 502',
      'http 502 · 12 ms', 'Zertifikat für cloud.example.com abgelaufen', 'container exited with code 137', 'Büro 2. Stock, Raum 214', 'Host-Key geändert', 'SSH-Schlüssel erneuert', 'Name: Haus, Wert: 3', '<b>fett</b>', '[error] => timeout', 'a%3Db', 'ssh -p 22 host', 'mkdir -p /srv/x', '0x00158d0001a2b3c4 online', 'a\nb']) assert.equal(text(s), s);
  });
  it('takes out what nobody sees', () => {
    assert.equal(text('a\u202eb\u200bc\nd\u0007\u{E0041}\u{E0100}\u3164e\t\ud800f\u2028g'), 'abc\nde \ufffdf\ng');
    assert.deepEqual(Object.keys(shape({ 'na\u200bme': 1 }, { '*': 1 }).value), ['name']);
  });
  it('a secret cut in the middle does not become harmless', () => {
    const s = `${'wort '.repeat(1599)}xy password=${'g'.repeat(40)}`;
    assert.ok(!text(s).includes('ggg'));
    assert.ok(!text(`password=x ${'a '.repeat(3990)} ghp_${'a1B2'.repeat(9)}`).includes('a1B2'));
  });
  it('logs also lose the addresses of people and devices', () => {
    assert.equal(trace('login of kim@example.com from 203.0.113.7:51820, aa:bb:cc:dd:ee:ff, 2001:db8::7 at 10:15:30 with v1.2.3'), 'login of [address] from [address]:51820, [address], [address] at 10:15:30 with v1.2.3');
    assert.deepEqual(shape({ e: { err: { message: 'connect 10.8.0.3 password=x1y2', stack: 'S' } } }, { e: { err: 'error' } }).value, { e: { err: 'connect [address] password=[hidden]' } });
  });
  it('a public key or a fingerprint only in exactly that form', () => {
    const k = `SHA256:${crypto.randomBytes(32).toString('base64').slice(0, 43)}`;
    assert.deepEqual(shape({ a: k, b: 'password: x' }, { a: 'key', b: 'key' }).value, { a: k, b: '[hidden]' });
  });
  it('is quick, also for texts made to be slow', () => {
    const t0 = Date.now();
    for (const s of ['a_password ', '/a?', 'x:', 'a@', 'token "', '::', 'a.', '-', '1A2B-', 'key=[', '=', '\\"', 'http://a:', '.pass']) trace(s.repeat(20000));
    assert.ok(Date.now() - t0 < 2000, `${Date.now() - t0} ms`);
  });
  it('addresses lose their query, paths of the access log also random parts', () => {
    assert.equal(url('https://a.example.com/x?token=1#y'), 'https://a.example.com/x');
    assert.equal(url('https://kim:ge?heim@a.example.com/x'), 'https://a.example.com/x');
    assert.equal(log('/reset/f3Kd92jfLsm20dkWqz81?x=1'), '/reset/f3Kd…');
    assert.equal(log('/assets/2026/index.html'), '/assets/2026/index.html');
    assert.equal(log('/meine-lange-seite-ohne-zahlen-darin/'), '/meine-lange-seite-ohne-zahlen-darin/');
  });
});
