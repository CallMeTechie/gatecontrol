'use strict';

// services/mcp/shape.js: only named fields leave, and nothing that looks like key material, whatever its field is called.

require('./helpers/test-env');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { shape, text, url, log } = require('../src/services/mcp/shape');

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
    for (const s of ['drucker-werkstatt', 'vorschau.example.com', '10.8.0.40/32', '2026-12-30T10:00:00Z', 'Das Passwort wurde geändert', 'https://nas.example.com:5001/web', crypto.randomBytes(32).toString('hex')]) assert.equal(text(s), s);
  });
  it('addresses lose their query, paths of the access log also random parts', () => {
    assert.equal(url('https://a.example.com/x?token=1#y'), 'https://a.example.com/x');
    assert.equal(log('/reset/f3Kd92jfLsm20dkWqz81?x=1'), '/reset/f3Kd…');
    assert.equal(log('/assets/2026/index.html'), '/assets/2026/index.html');
    assert.equal(log('/meine-lange-seite-ohne-zahlen-darin/'), '/meine-lange-seite-ohne-zahlen-darin/');
  });
});
