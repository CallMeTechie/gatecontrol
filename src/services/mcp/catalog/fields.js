'use strict';

/** 'id name' + { more } → { id: 1, name: 1, ...more } (../shape.js) */
const f = (names, more = {}) => ({ ...Object.fromEntries(names.split(/\s+/).filter(Boolean).map((n) => [n, 1])), ...more });
/** A map whose keys are data, of plain values or of `spec`. */
const map = (spec = 1) => ({ '*': spec });
const PERIOD = Object.freeze(['24h', '7d', '30d']);

module.exports = { f, map, PERIOD };
