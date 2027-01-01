'use strict';

// services/mcp/stage.js: the whole table effect × area × full access (docs/feature-mcp.md „Stufe einer Funktion“).

require('./helpers/test-env');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const s = require('../src/services/mcp/stage');

const all = (mode) => Object.fromEntries(Object.entries(s.AREAS).map(([a, [modes]]) => [a, modes.includes(mode) ? mode : 'ask']));
const RANK = { alone: 0, ask: 1, refuse: 2 };

describe('stage of a function', () => {
  it('starts as the draft says', () => {
    const d = s.defaults();
    assert.equal(s.stageOf({ effect: 'read' }, d), 'alone');
    assert.equal(s.stageOf({ effect: 'vpn_own', always: false }, d), 'alone');
    assert.equal(s.stageOf({ effect: 'outward' }, d), 'ask');
    assert.equal(s.stageOf({ effect: 'change', area: 'devices' }, d), 'ask');
    assert.equal(s.stageOf({ effect: 'identity' }, d), 'ask');
    assert.equal(s.stageOf({ effect: 'personal' }, d), 'refuse');
  });

  it('asks for what nobody has classified, whatever is set', () => {
    for (const fn of [null, undefined, {}, { effect: 'nonsense', area: 'devices' }, { effect: 'change' }, { effect: 'change', area: 'nonsense' }, { effect: 'hard', area: '__proto__' }]) {
      for (const full of [false, true]) assert.equal(s.stageOf(fn, all('alone'), full), 'ask', JSON.stringify(fn));
    }
  });

  it('„alone“ of an area is about its own effect only', () => {
    // a web address that leads somewhere else: the function is the same, the effect is not
    assert.equal(s.stageOf({ effect: 'change', area: 'vpn_own', always: false }, all('alone')), 'ask');
    assert.equal(s.stageOf({ effect: 'change', area: 'vpn_own', always: false }, all('alone'), true), 'alone');
    assert.equal(s.stageOf({ effect: 'change', area: 'vpn_own', always: false }, all('off')), 'refuse');
    for (const effect of ['change', 'hard']) assert.equal(s.stageOf({ effect, area: 'read', always: false }, all('alone'), true), 'ask', 'no change is filed under looking');
    assert.equal(s.stageOf({ effect: 'outward', area: 'read', always: false }, { ...all('alone'), outward: 'ask' }), 'ask');
    assert.equal(s.stageOf({ effect: 'personal', area: 'read' }, { ...all('alone'), personal: 'off' }), 'refuse');
    for (const effect of s.EFFECTS) for (const area of Object.keys(s.AREAS)) {
      if (s.stageOf({ effect, area, always: false }, all('alone')) === 'alone') assert.ok(effect === 'read' || effect === 'vpn_own' || (effect === 'change' && ['devices', 'home', 'plugins'].includes(area)), `${effect} ${area}`);
    }
  });

  it('off and locked beat everything, also full access', () => {
    for (const effect of s.EFFECTS.filter((e) => e !== 'unknown')) {
      for (const area of Object.keys(s.AREAS).filter((a) => !['read', 'vpn_own'].includes(a))) {
        for (const full of [false, true]) {
          assert.equal(s.stageOf({ effect, area }, all('off'), full), 'refuse', `${effect} ${area}`);
          assert.equal(s.stageOf({ effect, area, locked: true }, all('alone'), full), 'refuse');
        }
      }
    }
  });

  it('whatever changes something is asked, also in full access, until its entry says otherwise', () => {
    for (const effect of ['vpn_own', 'change', 'hard', 'outward']) {
      for (const always of [undefined, true, null, 0, '']) for (const full of [false, true]) assert.equal(s.stageOf({ effect, area: 'devices', always }, all('alone'), full), 'ask', `${effect} ${always}`);
    }
    assert.equal(s.stageOf({ effect: 'read' }, all('alone')), 'alone');
  });

  it('what everybody can reach always asks, also during access for a while', () => {
    assert.deepEqual(s.AREAS.outward[0], ['ask', 'off']);
    for (const full of [false, true]) for (const more of [{}, { timed: true }]) assert.equal(s.stageOf({ effect: 'outward', area: 'outward', always: false, ...more }, all('alone'), full), 'ask');
  });

  it('access for a while lifts the question for everyday changes, and nothing else', () => {
    const d = { ...s.defaults(), personal: 'ask', server: 'ask' };
    for (const area of ['devices', 'home', 'plugins', 'outward', 'vpn_own']) {
      assert.equal(s.stageOf({ effect: 'change', area, always: false }, d, true), 'alone', area);
      assert.equal(s.stageOf({ effect: 'change', area, timed: true }, d, true), 'alone', area);
      for (const more of [{ always: true }, { always: true, timed: true }, { always: undefined }, { timed: 'yes' }, { always: false, deletes: true }, { timed: true, deletes: true }]) assert.equal(s.stageOf({ effect: 'change', area, ...more }, d, true), 'ask', `${area} ${JSON.stringify(more)}`);
      assert.equal(s.stageOf({ effect: 'change', area, timed: true }, d), 'ask', 'nothing without it');
      assert.equal(s.stageOf({ effect: 'hard', area, always: false, timed: true }, d, true), 'ask');
      assert.equal(s.stageOf({ effect: 'change', area, always: false }, { ...d, [area]: 'off' }, true), 'refuse');
    }
    for (const effect of s.NEVER_ALONE) assert.equal(s.stageOf({ effect, area: 'devices', always: false, timed: true }, d, true), 'ask');
    for (const area of ['people', 'personal', 'server', 'maintenance']) assert.equal(s.stageOf({ effect: 'change', area, always: false, timed: true }, d, true), 'ask', area);
    // what runs alone by a setting does so as well, closing its own address for example
    assert.equal(s.stageOf({ effect: 'vpn_own', always: false, deletes: true }, d, true), 'alone');
    assert.equal(s.stageOf({ effect: 'vpn_own', always: false, deletes: true }, { ...d, vpn_own: 'ask' }, true), 'ask');
  });

  it('every mark on an entry and every stricter setting only makes it stricter', () => {
    for (const effect of s.EFFECTS) for (const area of Object.keys(s.AREAS)) for (const full of [false, true]) {
      const base = RANK[s.stageOf({ effect, area, always: false }, all('alone'), full)];
      for (const more of [{ always: true }, { locked: true }]) assert.ok(RANK[s.stageOf({ effect, area, always: false, ...more }, all('alone'), full)] >= base);
      for (const mode of ['ask', 'off']) assert.ok(RANK[s.stageOf({ effect, area, always: false }, all(mode), full)] >= base);
    }
  });

  it('of several steps the strictest counts', () => {
    const d = s.defaults();
    const read = { effect: 'read' };
    assert.equal(s.stageOfAll([read, read], d), 'alone');
    assert.equal(s.stageOfAll([read, { effect: 'outward' }], d), 'ask');
    assert.equal(s.stageOfAll([read, null], d, true), 'ask');
    assert.equal(s.stageOfAll([{ effect: 'outward' }, { effect: 'personal' }], d, true), 'refuse');
    assert.equal(s.stageOfAll([], d, true), 'refuse');
  });
});

describe('areas of an access', () => {
  it('takes only what can be chosen', () => {
    assert.equal(s.mergeAreas(s.defaults(), { home: 'alone' }).home, 'alone');
    for (const bad of [{ people: 'alone' }, { personal: 'alone' }, { outward: 'alone' }, { maintenance: 'alone' }, { nope: 'ask' }, { read: 'yes' }, [], null, 'x', JSON.parse('{"__proto__":"alone"}')]) {
      assert.throws(() => s.mergeAreas(s.defaults(), bad), { code: 'invalid' });
    }
  });
  it('reads a damaged row as off', () => {
    for (const bad of ['', 'null', '[]', '{', '{"read":"yes","people":"alone"}']) assert.deepEqual([...new Set(Object.values(s.readAreas(bad)))], ['off']);
    assert.deepEqual(s.readAreas(JSON.stringify(s.defaults())), s.defaults());
  });
  it('knows a loosening', () => {
    const d = s.defaults();
    assert.equal(s.looser(d, d), false);
    assert.equal(s.looser(d, { ...d, read: 'off' }), false);
    assert.equal(s.looser(d, { ...d, read: 'off', home: 'alone' }), true);
  });
});
