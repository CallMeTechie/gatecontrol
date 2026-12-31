'use strict';

// Searching for names below a folder (docs/feature-ssh-files.md). No program runs on the device: folders are listed one
// after the other, the near ones first. Links are found but never followed, contents are not looked at.
//
// A Search works only while somebody asks (go): the page asks again and again and gets what was found since. Whatever was
// not looked at is said (`left`): nobody shall take „nothing found“ for „it does not exist“.

const crypto = require('node:crypto');
const paths = require('./paths');
const parts = require('./parts');
const folder = require('./folder');
const { SftpError } = require('./sftp');

const FOUND_MAX = 500;
const SEEN_MAX = 200000; // entries looked at
const DEPTH_MAX = 40;
const WORK_MS = 2 * 60 * 1000; // all go() together
const TURN_MS = 1200; // one go()
const LIST_MS = 10000; // one folder
const LEFT_MS = 2 * 60 * 1000; // nobody asks any more
const TOGETHER = 8; // folders at a time
const LINKS = 32; // links whose target is looked at, at a time
const TEXT_MAX = 100;

/** What the device makes up itself: without end, and no files of anybody. Left out unless the search begins in there. */
const MADE_UP = ['/proc', '/sys'].map((p) => Buffer.from(p));

const plain = (s) => s.normalize('NFC').toLowerCase();

class Search {
  /** from: the real folder; skip: folders that are not looked in (the bin); hidden: also names with a dot in front. */
  constructor({ from, text, hidden = false, skip = [], limits = {} }) {
    const t = typeof text === 'string' ? text.trim() : '';
    if (!t || t.length > TEXT_MAX) throw new SftpError('invalid');
    Object.assign(this, { id: crypto.randomBytes(12).toString('hex'), from, want: plain(t), hidden });
    this.limits = { found: FOUND_MAX, seen: SEEN_MAX, depth: DEPTH_MAX, work: WORK_MS, turn: TURN_MS, ...limits };
    this.skip = [...skip, ...MADE_UP.filter((p) => !paths.isInside(from, p))];
    this.queue = [{ path: from, below: null, depth: 0 }];
    this.seen = 0;
    this.found = 0;
    this.worked = 0;
    this.left = { denied: 0, depth: 0, long: 0, made_up: 0, hidden: 0 }; // folders not looked in, and why (hidden: entries)
    this.over = null; // 'end' | 'found' | 'seen' | 'time'
    this.busy = false;
    this.stay();
  }

  stay() { clearTimeout(this.timer); this.timer = setTimeout(() => this.stop(), LEFT_MS); this.timer.unref(); }
  stop() { clearTimeout(this.timer); this.stopped = true; this.queue = []; if (this.onStop) this.onStop(); }

  /** Search on for a moment → { found: [{ dir (raw), entry }], seen, done, over, left }. still(): throws when the access ended. */
  async go(s, still = () => {}) {
    if (this.busy) throw new SftpError('busy');
    this.busy = true;
    this.stay();
    const began = performance.now();
    const until = began + Math.min(this.limits.turn, Math.max(0, this.limits.work - this.worked));
    const out = [];
    let failed = null;
    const work = async () => {
      while (this.queue.length && !this.over && !failed && performance.now() < until) {
        const d = this.queue.shift();
        try { still(); await this._look(s, d, out); } catch (e) { failed = failed || e; }
      }
    };
    try {
      // a folder can bring new ones when the others have nothing left to do: once more then
      do await Promise.all(Array.from({ length: TOGETHER }, work)); while (this.queue.length && !this.over && !failed && performance.now() < until);
      if (failed) throw failed;
      // together: over a slow line hundreds of them one after the other take a minute
      const links = out.filter((x) => x.entry.type === 'link');
      for (let i = 0; i < links.length; i += LINKS) await Promise.all(links.slice(i, i + LINKS).map((x) => folder.seeLink(s, paths.join(x.dir, x.raw), x.entry)));
    } finally { this.busy = false; this.worked += performance.now() - began; }
    if (this.stopped) throw new SftpError('not_found');
    if (!this.over) this.over = !this.queue.length ? 'end' : this.worked >= this.limits.work ? 'time' : null;
    if (this.over) clearTimeout(this.timer);
    return { found: out, seen: this.seen, done: !!this.over, over: this.over, left: this.left };
  }

  async _look(s, d, out) {
    let r;
    let real;
    try {
      // the folder is the one that was found, not a link somebody put in its place
      [r, real] = await Promise.all([s.list(d.path, { totalMs: LIST_MS }), s.realpath(d.path)]);
    } catch (e) {
      if (s.closed) throw e;
      if (e.code === 'not_found') return; // gone meanwhile
      this.left[e.code === 'timeout' ? 'long' : 'denied']++;
      return;
    }
    if (!real.raw.equals(d.path)) { this.left.denied++; return; } // said, like every folder that was not looked in
    if (r.more) this.left.long++;
    // by name: a device lists in any order, and the same search shall look the same twice
    r.entries.sort((x, y) => Buffer.compare(x.raw, y.raw));
    for (const e of r.entries) {
      if (this.over) return;
      if (++this.seen > this.limits.seen) { this.over = 'seen'; return; }
      if (parts.isPart(e)) continue;
      if (!this.hidden && e.raw[0] === 0x2e) { this.left.hidden++; continue; }
      const p = paths.join(d.path, e.raw);
      const a = e.attrs.type ? e.attrs : await s.lstat(p).catch((x) => { if (s.closed) throw x; return e.attrs; });
      if (plain(e.name).includes(this.want)) {
        if (this.found >= this.limits.found) { this.over = 'found'; return; }
        this.found++;
        out.push({ dir: d.path, raw: e.raw, below: d.below, entry: folder.entryOf({ ...e, attrs: a }) });
      }
      if (a.type !== 'dir') continue;
      if (this.skip.some((x) => x.equals(p))) { if (MADE_UP.some((x) => x.equals(p))) this.left.made_up++; continue; }
      if (d.depth + 1 > this.limits.depth) { this.left.depth++; continue; }
      this.queue.push({ path: p, below: d.below ? Buffer.concat([d.below, Buffer.from('/'), e.raw]) : e.raw, depth: d.depth + 1 });
    }
  }
}

module.exports = { Search };
