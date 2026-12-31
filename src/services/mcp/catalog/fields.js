'use strict';

/** What a program or a service of others said went wrong: useful, but it may name an address or a person. */
const SAID = /(?:^|_)error$|Error$|^(?:detail|guardReason|problem)$/;
/** 'id name' + { more } → { id: 1, name: 1, ...more } (../shape.js) */
const f = (names, more = {}) => ({ ...Object.fromEntries(names.split(/\s+/).filter(Boolean).map((n) => [n, SAID.test(n) ? 'trace' : 1])), ...more });
/** The same, all of one kind. */
const all = (kind, names) => Object.fromEntries(names.split(/\s+/).filter(Boolean).map((n) => [n, kind]));
/** A map whose keys are data, of plain values or of `spec`. */
const map = (spec = 1) => ({ '*': spec });
const PERIOD = Object.freeze(['24h', '7d', '30d']);

module.exports = { f, all, map, PERIOD };
