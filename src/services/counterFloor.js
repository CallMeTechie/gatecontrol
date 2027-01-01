'use strict';

// Where counters go on after a backup was put in: at the seconds since 2020, above everything given out before. Nine digits at most, some
// plugins and apps take no more.

const START = Date.UTC(2020, 0, 1);
const MAX = 900000000;
const floor = (now = Date.now()) => Math.min(MAX, Math.max(0, Math.floor((now - START) / 1000) || 0));

module.exports = { floor, MAX, START };
