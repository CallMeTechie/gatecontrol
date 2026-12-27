'use strict';

// KI-Assistent: the replacing before the provider (services/assistant/redact.js),
// the check of the answer (answer.js) and what the model lists say (providers/efforts.js).

require('./helpers/test-env');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { Redactor, cut, REMOVED } = require('../src/services/assistant/redact');
const answer = require('../src/services/assistant/answer');
const efforts = require('../src/services/ai/providers/efforts');

const known = {
  users: [{ id: 1, username: 'admin', display_name: 'Kim Muster', email: 'kim@example.com' }, { id: 2, username: 'joerg.b', display_name: 'Jörg Beispiel' }, { id: 3, username: 'jo', display_name: 'Jo' }],
  domains: ['example.com', 'müller.example'], devices: ['laptopkim', 'Deckenlampe Flur'],
};
const make = (stored, o = {}) => new Redactor(stored, { known, ...o });

describe('replacing', () => {
  it('people: also inside device names, whatever the case, the umlaut and the genitive', () => {
    const r = make();
    for (const s of ['Kim', 'KIM', 'kim', 'Kims Laptop', 'KimsLaptop', 'kims-iphone', 'laptopKim', 'laptopkim', 'kim2', 'Kim Muster', 'kim.muster', 'kimmuster', 'Kim_Muster', 'Muster', 'Kim\u00a0Muster']) {
      const out = r.text(s);
      assert.ok(out.includes('[Person-1]') && !/kim|muster/i.test(out), `${s} → ${out}`);
    }
    for (const s of ['Jörg', 'JÖRG', 'Joerg', 'Jorg', 'Jo\u0308rg', 'joerg.b', 'JOERGs Handy', 'HandyJörg', 'beispiel']) {
      const out = r.text(s);
      assert.ok(out.includes('[Person-2]') && !/j(ö|oe|o)rg|beispiel/i.test(out), `${s} → ${out}`);
    }
    assert.equal(r.text('Jo ist da, jo, Johann, major'), '[Person-3] ist da, [Person-3], Johann, major');
  });

  it('the words of GateControl itself stay whole, a role is no person; an unknown word with a name in it does not', () => {
    const r = new Redactor(null, { known: { ...known, users: [...known.users, { id: 9, username: 'ben', display_name: 'Ben' }, { id: 10, username: 'max', display_name: 'Max' }] } });
    assert.equal(r.text('skim'), 's[Person-1]', 'rather too much');
    for (const s of ['Welche Benutzer sind maximal erlaubt?', 'Der Administrator hat admin-Rechte', 'Alles klar']) assert.equal(r.text(s), s);
  });

  it('a name of a device from a tool is searched at any place', () => {
    const r = make();
    assert.equal(r.text(r.name('tabletkimalt')), 'tablet[Person-1]alt');
    assert.deepEqual(make().toJSON().entries, [], 'only who comes up gets a number');
  });

  it('addresses: IPv4, IPv6 in every spelling, networks, MAC, mail, domains', () => {
    const r = make();
    assert.equal(r.text('198.51.100.24 und 192.168.1.5/24 und 192.0.2.57'), '[Adresse-extern-1] und [Adresse-intern-1] und [Adresse-intern-2]');
    assert.equal(r.text('2001:db8::1 = 2001:0DB8:0:0:0:0:0:0001, [2001:db8::1]:443'), '[Adresse-extern-2] = [Adresse-extern-2], [[Adresse-extern-2]]:443');
    assert.equal(r.text('fe80::1%eth0 fd00::20 ::1 ::ffff:192.168.0.9'), '[Adresse-intern-3] [Adresse-intern-4] [Adresse-intern-5] [Adresse-intern-6]');
    assert.equal(r.text('AA:BB:CC:DD:EE:FF aa-bb-cc-dd-ee-ff aabb.ccdd.eeff 00:15:8d:00:01:02:03:04 0x00158d0001020304'), '[MAC-1] [MAC-1] [MAC-1] [MAC-2] [MAC-2]');
    assert.equal(r.text('Kim@Example.com, info@müller.example'), '[E-Mail-1], [E-Mail-2]');
    assert.equal(r.text('cloud.example.com, *.EXAMPLE.com, MÜLLER.example, xn--mller-kva.example, unbekannt.test'), '[Domain-1], [Domain-2], [Domain-3], [Domain-3], [Domain-4]', 'xn--… is the same domain');
    assert.equal(r.text('https://cloud.example.com/login'), 'https://[Domain-1]/login');
  });

  it('leaves times, versions, masks and file names', () => {
    const s = 'Seit 23:00:15 bis 06:00, Version 1.67.0, 255.255.255.0, docker-compose.yml, update.sh, z.B. d.h. Kanal 15, 2026-12-27 14:15';
    assert.equal(make().text(s), s);
  });

  it('keys, tokens and passwords go without a trace', () => {
    const r = make();
    const secrets = ['gc_abcdef0123456789', 'sk-ant-abc123def456', 'AIzaSyA1234567890abcdef', 'ghp_abcdefghijklmnop1234', 'eyJhbGciOi.eyJzdWIiOiIx.c2ln', 'aGVsbG9oZWxsb2hlbGxvaGVsbG9oZWxsb2hlbGxvMDE=', 'a3f5'.repeat(8), 'Zx9Kq2Lm8Vb4Nc7Rt5Yh1Wd3Gf6J'];
    for (const s of secrets) { const out = r.text(`Schlüssel ${s} hier`); assert.ok(!out.includes(s) && out.includes(REMOVED), `${s} → ${out}`); }
    for (const [s, bad] of [['password=geheim123', 'geheim123'], ['Kennwort: "sehr geheim"', 'sehr geheim'], ['api_key = abc123', 'abc123'], ['Authorization: Bearer abcdefgh12', 'abcdefgh12'], ['PSK:hunter2', 'hunter2'], ['ftp://user:pw@nas.example.com', 'user:pw'],
      ['-----BEGIN PRIVATE KEY-----\nMIIB\nabc\n-----END PRIVATE KEY-----', 'MIIB']]) { const out = r.text(s); assert.ok(!out.includes(bad), `${s} → ${out}`); }
    assert.ok(!JSON.stringify(r.toJSON()).includes('geheim'), 'not even in the mapping');
  });

  it('spellings of passwords; a whole question after the word stays readable', () => {
    const r = make();
    for (const s of ['pass=hunter2', 'Pass: hunter2', 'Passwort hunter2', 'Passwort (neu): hunter2', 'Passwort:\nhunter2', 'Passwort:\n\n  hunter2', 'Passwort für das WLAN: hunter2', 'PIN 4711hunter2', 'Token hunter2x', 'key: hunter2 wie geht das?', 'Passwort: Wie hunter2?']) {
      const out = r.text(s);
      assert.ok(!out.includes('hunter2') && out.includes(REMOVED), `${s} → ${out}`);
    }
    for (const s of ['Schlüssel: Wie erneuere ich den?', 'Wie ändere ich mein Passwort?', 'Mein Passwort ist abgelaufen', 'Passwort zurücksetzen', 'Bypass: aus', 'Der Pass ist weg', 'Der Pass 2026 ist da', 'Pass für Lena: gültig']) assert.equal(r.text(s), s);
  });

  it('one MAC, one placeholder, with a label or without', () => {
    const r = make();
    assert.equal(r.text('MAC:aa:bb:cc:dd:ee:ff aa:bb:cc:dd:ee:ff mac-aa-bb-cc-dd-ee-ff MAC_AA_BB_CC_DD_EE_FF'), 'MAC:[MAC-1] [MAC-1] mac-[MAC-1] MAC_[MAC-1]');
    assert.equal(r.text('MAC:00:15:8d:00:01:02:03:04 00:15:8d:00:01:02:03:04'), 'MAC:[MAC-2] [MAC-2]');
    assert.ok(!/bb.cc/i.test(r.text('ramAC:bb:cc:dd:ee:ff, xAC:15:8d:00:01:02:03:04')));
  });

  it('fixed text goes out as it is, whatever the accounts are called', () => {
    const r = new Redactor(null, { known: { users: [{ id: 1, username: 'kurz', display_name: 'An Kurz' }], domains: ['gc.internal'], devices: ['Router'] }, replaceDeviceNames: true });
    const s = 'Erwähne sie kurz, setze ans Ende den Router von gc.internal.';
    assert.equal(r.system(s).text, s);
    assert.equal(r.fixed(s), s);
    assert.equal(r.message({ role: 'user', text: `Seite: kurz an\nFrage: ${r.part('An Kurz am Router')}` }).text, 'Seite: kurz an\nFrage: [Person-1] am [Gerät-1]');
  });

  it('an answer in the history: the words of the model stay, an account made later goes', () => {
    const r = new Redactor(null, { known: { users: [{ id: 1, username: 'x1', display_name: 'Kurz' }], domains: [], devices: [] } });
    const then = r.knownNames();
    r.refresh({ users: [{ id: 1, username: 'x1', display_name: 'Kurz' }, { id: 2, username: 'x2', display_name: 'Lena' }], domains: [], devices: [] });
    assert.equal(r.show(r.answerAgain('Das ist kurz weg, Lena fragt.', then)), 'Das ist kurz weg, [Person-1] fragt.');
  });

  it('stays the same over messages, after storing, and when done twice', () => {
    const r = make();
    const a = r.text('Kim an 198.51.100.24 bei cloud.example.com');
    assert.equal(r.again(a), a);
    const again = make(JSON.parse(JSON.stringify(r.toJSON())));
    assert.equal(again.text('JÖRG und kim an 198.51.100.24'), '[Person-2] und [Person-1] an [Adresse-extern-1]');
    // the account is gone: the name of the earlier question is still replaced
    const later = new Redactor(r.toJSON(), { known: { users: [], domains: [], devices: [] } });
    assert.equal(later.text('Kims Laptop'), '[Person-1]s Laptop');
    assert.equal(later.restore('[Person-1], [person-1], Person-1, [Person 1], [Person-77]'), 'Kim Muster, [person-1], Kim Muster, Kim Muster, [Person-77]');
  });

  it('device names only with the switch, then also in the words of the person', () => {
    assert.equal(make().text('Deckenlampe Flur'), 'Deckenlampe Flur');
    const r = make(null, { replaceDeviceNames: true });
    assert.equal(r.text('Die deckenlampe flur ist weg'), 'Die [Gerät-1] ist weg');
    assert.equal(r.text(r.name('Sensor Bad')), '[Gerät-2]');
    assert.equal(r.text('Sensor Bad'), '[Gerät-2]');
  });

  it('the mapping lists what occurs; a typed placeholder is made harmless', () => {
    const r = make();
    const t = r.text('Mein Platzhalter [Person-1], [person_1], Person-1 und [Person-9] und Kim');
    assert.equal(t, 'Mein Platzhalter (Person 1), (person 1), Person 1 und (Person 9) und [Person-1]');
    assert.equal(r.restore(t), 'Mein Platzhalter (Person 1), (person 1), Person 1 und (Person 9) und Kim Muster');
    assert.deepEqual(r.mapping([t]), [{ kind: 'person', original: 'Kim Muster', placeholder: '[Person-1]' }]);
    // the inner marks cannot be forged either
    assert.ok(!/\[Person-1\]/.test(make(r.toJSON()).text('\uE000abc|Person-1\uE001')));
  });

  it('long and hostile text is quick', () => {
    const r = make();
    const started = Date.now();
    for (const s of ['a.', 'a-', '1:', 'a', 'password ', '-----BEGIN A', 'a@', 'kim muster ', ':', '1.', 'ab:', '[Person-', '::1 ', 'a:', '1-', 'aa.', 'ab '.repeat(3), 'key', 'key: ']) r.text(s.repeat(Math.ceil(60000 / s.length)));
    for (const s of ['[a](', '![', 'http://', 'a.b/', '**', '//', '> ', '[Q1']) answer.parse(s.repeat(Math.ceil(24000 / s.length)), { refs: new Map(), restore: (x) => x, lang: 'de', linkRemoved: '' });
    assert.ok(Date.now() - started < 5000, `${Date.now() - started} ms`);
  });

  it('cutting never leaves half a placeholder or half a word', () => {
    const t = make().text(`${'x '.repeat(20)}Kim und cloud.example.com und noch mehr`);
    for (let n = 1; n < t.length; n++) assert.ok(!/\[[^\]]*$/.test(cut(t, n).replace(' …', '')), cut(t, n));
  });
});

describe('the answer', () => {
  const refs = new Map([[1, { q: 1, key: 'a', kind: 'tool' }], [2, { q: 2, key: 'b', kind: 'handbook' }], [3, { q: 3, key: 'a', kind: 'tool' }]]);
  const parse = (s, o = {}) => answer.parse(s, { refs, restore: (x) => x.replace('[Domain-1]', 'vpn.example.com'), lang: 'de', linkRemoved: '(weg)', ...o });

  it('blocks: text, heading, lists, note, bold, sources in the order they are used', () => {
    const a = parse('**Wichtig.** Erst das [Q2].\nZweite Zeile\n\n## Das hilft\n- eins [Q1]\n- zwei [Q3]\n1. drei\n2) vier\n\n> **Vorher wissen** Achtung\n> weiter');
    assert.deepEqual(a.blocks.map((b) => b.type), ['p', 'h', 'ul', 'ol', 'note']);
    assert.deepEqual(a.blocks[0].spans, [{ text: 'Wichtig.', bold: true }, { text: ' Erst das' }, { source: 1 }, { text: '. Zweite Zeile' }]);
    assert.deepEqual(a.blocks[2].items, [[{ text: 'eins' }, { source: 2 }], [{ text: 'zwei' }, { source: 2 }]], 'the same result has one number');
    assert.deepEqual([a.blocks[4].title, a.blocks[4].spans], ['Vorher wissen', [{ text: 'Achtung weiter' }]]);
    assert.deepEqual(a.sources.map((s) => [s.n, s.key]), [[1, 'b'], [2, 'a']]);
    assert.equal(a.text, 'Wichtig. Erst das. Zweite Zeile\n\nDas hilft\n\n- eins\n- zwei\n\n1. drei\n2. vier\n\nVorher wissen: Achtung weiter');
  });

  it('no link and no picture survives, the own domain stays readable', () => {
    for (const s of ['![x](https://boese.test/?d=1)', '[klick](http://boese.test/a)', 'https://boese.test/a?b', 'HTTPS://BOESE.TEST', '//boese.test/x', 'www.boese.test', 'boese.test/pfad', 'boese.test?d=geheim', 'boese.test:8080/x', '<https://boese.test>',
      '<img src=https://boese.test/x>', '[a]: https://boese.test/x', 'javascript:alert(1)', 'data:text/html;base64,AAAA', 'ftp://boese.test/x', '[a][b]\n\n[b]: //boese.test']) {
      const shown = JSON.stringify(parse(`Text ${s} Ende\n${s}`));
      assert.ok(!/boese|alert\(1\)|AAAA/i.test(shown), `${s} → ${shown}`);
    }
    assert.equal(parse('Rufe [Domain-1] auf.').text, 'Rufe vpn.example.com auf.');
  });

  it('targets only from the list', () => {
    const { runMigrations } = require('../src/db/migrations');
    runMigrations();
    const a = parse('Ja.\nZIEL: certificates\nZIEL: certificates\nZIEL: /logout\nZIEL: gateway_radio\nZIEL: gateway 12345\nZIEL: logs\nZIEL: peers\nZIEL: users');
    assert.deepEqual(a.targets.map((t) => t.href), ['/certificates', '/logs', '/peers']);
    assert.equal(a.text, 'Ja.');
  });

  it('for the next question: no marks, no targets', () => {
    assert.equal(answer.forHistory('Gut [Q1]. Ja [Q2, Q3]\nZIEL: logs'), 'Gut. Ja');
  });
});

describe('handbook text', () => {
  const { _plain: plain } = require('../src/services/assistant/handbook');
  it('comments leave nothing behind, however they are nested', () => {
    for (const s of ['a <!-- weg --> b', 'a <!<!-- weg -->-- weg --> b', 'a <!--<!-- weg --> b', 'a <!<!-- x -->-- b', 'a <!-- ohne Ende b', '<!-'.repeat(50) + '-', '<!-- a > b\nzweite Zeile weg --> b']) {
      const out = plain(s);
      assert.ok(!out.includes('<!--'), `${s} → ${out}`);
    }
    assert.equal(plain('a <!-- weg > weg --> b').replace(/ +/g, ' '), 'a b');
    assert.equal(plain('Siehe [Kapitel 9](09-x.md) und ![Bild](x.png) **fett** `code`'), 'Siehe Kapitel 9 und Bild fett code');
  });
});

describe('what a model can', () => {
  it('Anthropic and OpenRouter: from the list', () => {
    const yes = { supported: true };
    const a = efforts.anthropic({ id: 'x', capabilities: { effort: { supported: true, low: yes, medium: yes, high: yes, max: { supported: false }, xhigh: null }, thinking: { types: { adaptive: yes } } } });
    assert.deepEqual([a.tools, a.efforts, a.effortDefault, a.adaptive], [true, ['low', 'medium', 'high'], 'medium', true]);
    assert.deepEqual(efforts.anthropic({ id: 'x' }).efforts, []);
    const o = (m) => efforts.openrouter({ id: 'v/x', name: 'V: X', supported_parameters: ['tools'], pricing: { prompt: '1', completion: '1' }, ...m });
    assert.deepEqual(o({ reasoning: { supported_efforts: ['high', 'low'] } }).efforts, ['low', 'high']);
    assert.equal(o({ reasoning: { supported_efforts: ['high', 'low'] } }).effortDefault, 'low');
    assert.deepEqual(o({ reasoning: { supported_efforts: null } }).efforts, ['low', 'medium', 'high']);
    assert.deepEqual(o({ reasoning: { mandatory: true, supported_efforts: ['high', 'low', 'none'] } }).efforts, ['low', 'high']);
    assert.deepEqual(o({ reasoning: { mandatory: false } }).efforts, []);
    assert.deepEqual(o({}).efforts, []);
    assert.equal(o({ supported_parameters: [] }).tools, false);
    assert.equal(o({ pricing: { prompt: '-1', completion: '-1' } }).tools, false, 'a router without a price');
  });

  it('OpenAI and Gemini: rules by series, a series nobody knows gets the safe steps', () => {
    const e = (id) => efforts.openai(id).efforts.join();
    assert.equal(e('gpt-5-test'), 'minimal,low,medium,high');
    assert.equal(e('gpt-5.1-test'), 'none,low,medium,high');
    assert.equal(e('gpt-5.4-mini-test'), 'none,low,medium,high,xhigh');
    assert.equal(e('gpt-5.5-pro-test'), 'medium,high,xhigh');
    assert.equal(e('gpt-5-pro-test'), '', 'one single step is no choice');
    assert.equal(e('gpt-6.4-astra'), 'low,medium,high,xhigh,max');
    assert.equal(e('gpt-6.4-luna'), 'none,low,medium,high,xhigh,max');
    assert.equal(e('gpt-9'), 'low,medium,high');
    assert.equal(e('gpt-4.9'), '');
    assert.equal(e('o9-mini'), 'low,medium,high');
    assert.equal(efforts.openai('gpt-3.5-turbo-test').tools, false);
    const g = (id, m) => efforts.gemini(id, m);
    assert.equal(g('gemini-4-neon-test').efforts.join(), 'low,medium,high,xhigh');
    assert.equal(g('gemini-3-pro-x').efforts.join(), 'low,high');
    assert.equal(g('gemini-9-new').efforts.join(), '');
    assert.equal(g('gemini-9-new').tools, true);
    assert.deepEqual(g('gemini-2.5-flash-lite-test').budgets.medium, 8192);
    assert.equal(g('gemini-3.8-flash-tts-test').tools, false);
    assert.deepEqual(g('gemini-4-neon-test', { thinking: false }).efforts, []);
  });
});
