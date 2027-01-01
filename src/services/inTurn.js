'use strict';

// Changes of the same web address run one after the other, each from reading it to the answer of the web server: what one of
// them takes back is then nothing another one has built on. Different addresses do not wait for each other.

const { AsyncLocalStorage } = require('node:async_hooks');

const inside = new AsyncLocalStorage();
const atWork = new Set(); // { keys, ended }

/** fn, alone for the addresses keysOf(...args) names. What it calls itself does not wait for it. */
function inTurn(keysOf, fn) {
  return async function turn(...args) {
    const box = inside.getStore();
    if (box && box.on) return fn.apply(this, args);
    // numbers are web addresses, a word is something else
    const keys = new Set(keysOf(...args).map((k) => (Number.isNaN(Number(k)) ? k : Number(k))));
    // held by a step of the assistant: said at once, not after waiting for it
    require('./routeHold').assertFree([...keys]);
    // only for those that came before: nobody can wait in a circle
    const first = [...atWork].filter((x) => [...x.keys].some((k) => keys.has(k))).map((x) => x.ended);
    let end;
    const me = { keys, ended: new Promise((r) => { end = r; }) };
    atWork.add(me);
    const mine = { on: true };
    try {
      if (first.length) await Promise.all(first);
      return await inside.run(mine, () => fn.apply(this, args));
    } finally { mine.on = false; atWork.delete(me); end(); }
  };
}

module.exports = { inTurn };
