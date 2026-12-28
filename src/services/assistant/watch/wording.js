'use strict';

// One thing, several, or a range that is none: a text may have variants under
// its key, taken when the values ask for them („Je 5 Minuten“ instead of
// „Je 5 bis 5 Minuten“, „1 Tag“ instead of „1 Tage“).
//
//   …_same   from and to (min and max) are the same
//   …_one    the first of the counted values is 1     …_zero   it is 0

const i18n = require('../../notify/text');

const COUNTED = ['days', 'count', 'minutes', 'max'];

/** { k, p } → the same with the key of the fitting variant. */
module.exports = function wording(t) {
  if (!t || !t.k) return t;
  const p = t.p || {};
  let { k } = t;
  const has = (x) => i18n.has('de', x);
  if (((p.min != null && p.min === p.max) || (p.from != null && p.from === p.to)) && has(`${k}_same`)) k += '_same';
  const n = COUNTED.map((x) => p[x]).find((x) => typeof x === 'number');
  const end = n === 1 ? '_one' : (n === 0 ? '_zero' : null);
  return { k: end && has(k + end) ? k + end : k, p };
};
