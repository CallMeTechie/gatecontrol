'use strict';

// The watching works beside a server that has to answer: nothing here may hold
// the thread for long, however much there is to do. Work is cut by the time it
// took, not by a number of entries — a small host is several times slower than
// the one it was written on.
//
//   const pace = new Pace();  for (…) { await pace.breathe(); … }

const { performance } = require('node:perf_hooks');

const SLICE_MS = 5;
const turn = () => new Promise((resolve) => { setImmediate(resolve); });

class Pace {
  constructor(ms = SLICE_MS) { this.ms = ms; this.begin(); }

  begin() { this.until = performance.now() + this.ms; }

  /** Is the time of this slice used up? */
  get over() { return performance.now() >= this.until; }

  /** Let the others run when it is; → did it wait? */
  async breathe() {
    if (!this.over) return false;
    await turn();
    this.begin();
    return true;
  }
}

module.exports = { Pace, SLICE_MS, turn };
