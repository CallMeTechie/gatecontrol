'use strict';

// Copying and moving on the device (docs/feature-ssh-files.md). No command is run there: names are never read as one.
//
// Everything is made whole under a name of its own and gets the real one in one step (staged.js): nobody sees half a
// folder, and what was there goes into the bin, never away. A link is copied as a link, never followed. Mode stays; as
// root the owner stays as well, so that a copy is readable for nobody who could not read the original.
//
// Moving is a rename within a file system. To another one it is a copy, and the original goes into the bin when all of
// it has arrived; without a bin there it stays.
//
// As root a folder may belong to an account (way.js). Then what is read there and what is made there goes over the channel with the
// rights of that account (area._doer), and between two channels the contents pass through here. What is made over the channel
// of an account belongs to it. That may only happen to what nobody could have slipped in: see _mayOwn. Else root makes it and
// every owner stays.
//
// A Job works only while somebody asks for it (go): the page asks again and again and hears how far it is. Nobody asks
// any more, or the access ends: it stands still, and what is not finished goes.

const crypto = require('node:crypto');
const paths = require('./paths');
const parts = require('./parts');
const mounts = require('./mounts');
const { Staged, narrowed } = require('./staged');
const { openSame } = require('./same');
const { here } = require('./move');
const owners = require('./owners');
const { SftpError } = require('./sftp');

const RESERVE = 16 * 1024 * 1024; // stays free on the device
const ENTRIES_MAX = 50000; // in one copied entry, all below it counted
const PIECE = 16 * 1024 * 1024; // at a time: how far it is, and the end of the access, are seen in between
const LITTLE = 16 * 1024 * 1024; // of a file that names no size (/proc)
const TOGETHER = 8; // files at a time: over a slow line each needs many answers
const TURN_MS = 1500; // how long one go() works
const LEFT_MS = 2 * 60 * 1000; // nobody asks any more: it ends

const orNull = (e) => { if (e.code === 'not_found') return null; throw e; };
const plain = (mode, or) => (mode == null ? or : mode & 0o777); // setuid and setgid are not for a copy

/** „bild.jpg“ → „bild (2).jpg“, „.profile“ → „.profile (2)“, within the 255 bytes of a name */
function numbered(name, n) {
  const s = String(name);
  const dot = s.lastIndexOf('.');
  const ext = dot > 0 && s.length - dot <= 12 ? s.slice(dot) : '';
  const tail = ` (${n})${ext}`;
  const stem = Array.from(ext ? s.slice(0, dot) : s);
  while (Buffer.byteLength(stem.join('') + tail) > 255) stem.pop();
  return stem.join('') + tail;
}

/** Lets work through while it is open: for one go() at a time. */
class Gate {
  constructor() { this.shut(); }
  shut() { if (!this.wait && !this.over) { this.wait = new Promise((go, no) => { this.go = go; this.no = no; }); this.wait.catch(() => {}); } }
  open() { if (this.wait) { this.go(); this.wait = null; } }
  /** Nothing more goes through. */
  end(e) { this.over = e; if (this.wait) { this.no(e); this.wait = null; } }
  async pass() { while (this.wait) await this.wait; if (this.over) throw this.over; }
}

/** One entry on its way to its new place. moves: it is only renamed, there is no part to take away. */
class Item extends Staged {
  async _finish(still) {
    if (this.cancelled) throw new SftpError('not_found');
    if (this.busy || this.done) throw new SftpError('busy');
    this.busy = true;
    try {
      const old = await this.sftp.lstat(this.target).catch(orNull);
      if (old && !this.replace) throw new SftpError('exists');
      // a copy; what is only moved keeps its owner all the way
      const give = this.moves ? null : await this.trash.keep(this.part, this.target, { full: true });
      const sure = await this._place(old, still, { system: !!old && old.type !== 'dir', give });
      this.keptRoot = !!give && !sure;
      return this.target;
    } finally { this.busy = false; }
  }

  /** sftp, trash: of the connection of now, which may be another one than it was made with */
  async cancel(sftp = this.sftp, trash = this.trash) {
    if (this.done) return;
    this.cancelled = true;
    if (this.stop) this.stop();
    await this.working;
    if (this.old) this.placed = !(await sftp.lstat(this.part).catch(orNull));
    // it lies in a closed folder; is the access over, it goes all the same
    if (!this.moves && await sftp.lstat(this.part).catch(orNull)) await trash.clear(this.part, { still: () => {} });
    this.done = true;
    parts.done(this);
  }
}

class Job {
  /**
   * area: the Workspace (or RootArea) it belongs to; from: the folder, names: [Buffer] in it, to: the folder they go to.
   * move; taken: 'ask' | 'both' | 'replace' | 'skip'; confirm: the name typed for something of the system.
   */
  constructor(area, { from, names, to, move = false, taken = 'ask', confirm = null, place = { take() {}, leave() {} } }) {
    Object.assign(this, { area, from, names, to, move, taken, confirm, place });
    this.id = crypto.randomBytes(12).toString('hex');
    this.gate = new Gate();
    this.state = 'run'; // run | ask | done
    this.now = null; // the name it is at
    this.asks = null; // what is there already
    this.at = 0; // entries of `names` behind it
    this.files = 0;
    this.bytes = 0;
    this.all = 0; // bytes, as far as known
    this.done = [];
    this.failed = [];
    this.skipped = [];
    this.tight = 0; // copies only their owner may open (_look)
    this.root = 0; // still belong to root: the device let nobody prove where they lie (trash.js keep)
    this.special = 0; // had setuid or setgid, which a copy does not get
    this.group = 0; // got another group, the account may not set the old one
    this.given = 0; // belong to the account of the folder now, and did not before
    this.kept = []; // moved to another file system, the original could not go into a bin
    this.error = null;
    this.item = null;
    this.over = this._run().catch((e) => { this.error = (e && e.code) || 'failure'; }).then(() => { this.state = 'done'; this.asks = null; this._tell(); if (this.onOver) this.onOver(); });
    this._left();
  }

  _left() { clearTimeout(this.timer); this.timer = setTimeout(() => this.stop(), LEFT_MS); this.timer.unref(); }
  _tell() { if (this.told) this.told(); }

  /** What the page hears. */
  report() {
    return { state: this.state, now: this.now, at: this.at, of: this.names.length, files: this.files, bytes: this.bytes, all: this.all, ...(this.asks ? { asks: this.asks } : {}), done: this.done, failed: this.failed, skipped: this.skipped, kept: this.kept, ...Object.fromEntries(['tight', 'root', 'special', 'group', 'given'].filter((k) => this[k]).map((k) => [k, this[k]])), ...(this.error ? { error: this.error } : {}) };
  }

  /** Work on for a moment → report(). answer: { taken, all } to what it asked. */
  async go(answer = null, ms = TURN_MS) {
    if (this.state === 'done') return this.report();
    this._left();
    if (this.state === 'ask' && answer && ['both', 'replace', 'skip'].includes(answer.taken)) {
      this.place.take(); // "busy": the question stays
      if (answer.all === true) this.taken = answer.taken;
      this.state = 'run';
      this.asks = null;
      this.answered(answer.taken);
    }
    if (this.state === 'ask') return this.report();
    let timer;
    const till = new Promise((r) => { this.told = r; timer = setTimeout(r, ms); });
    this.gate.open();
    await till;
    clearTimeout(timer);
    this.gate.shut();
    return this.report();
  }

  /** It ends here: what is finished stays, the entry it is at goes. */
  stop(code = 'stopped') {
    clearTimeout(this.timer);
    this.gate.end(new SftpError(code));
    if (this.answered) this.answered(null);
  }

  async _run() {
    try {
      for (const name of this.names) {
        await this.gate.pass();
        const id = paths.idOf(name);
        this.now = id;
        this.line = { s: null, via: [] };
        try {
          const r = await this._one(name);
          (r === 'skip' ? this.skipped : this.done).push(id);
          if (r === 'kept') this.kept.push(id);
        } catch (err) {
          // the channel of an account ended, that of root is there: only this one failed
          const { s, via } = this.line;
          const e = s && !s.closed && via.some((d) => d.who && d.s.closed) ? new SftpError('account_lost') : err;
          if (this.gate.over || this.area.ended || this.area.closing || !(e instanceof SftpError) || e.code === 'closed' || e.code === 'timeout') throw this.gate.over || e;
          this.failed.push({ id, code: e.code });
        }
        this.at++;
      }
    } finally { this.now = null; clearTimeout(this.timer); }
  }

  /** The name is taken: what now? → 'both' | 'replace' | 'skip' */
  async _ask(name, there) {
    if (this.taken !== 'ask') return this.taken;
    this.asks = { id: paths.idOf(name), type: there.type, size: there.size, mtime: there.mtime };
    this.state = 'ask';
    this.place.leave();
    const answer = new Promise((r) => { this.answered = r; });
    this._tell();
    const v = await answer;
    this.answered = null;
    await this.gate.pass();
    return v;
  }

  async _one(name) {
    const { area } = this;
    const s = await area._sftp();
    await here(s, [this.from, this.to]); // the folders the person saw
    const from = paths.join(this.from, name);
    const a = await s.lstat(from);
    if (a.type !== 'dir' && a.type !== 'file' && a.type !== 'link') throw new SftpError('not_file');
    const { to } = this;
    const list = await mounts.read(s);
    // the same folder can have several paths (bind mounts): what it is counts, not how it is called
    const every = list ? mounts.names(list, to) : [to];
    const inside = (p, f) => (list ? mounts.names(list, p) : [p]).some((x) => paths.isInside(x, f));
    if (a.type === 'dir' && inside(to, from)) throw new SftpError('into_itself');
    const beside = every.some((x) => x.equals(paths.split(from).dir));
    if (this.move) {
      const danger = mounts.danger(list, from, area.system);
      if (danger === 'root' || (danger && !(this.names.length === 1 && this.confirm === name.toString('utf8')))) throw new SftpError('system');
      if (list && mounts.below(list, from)) throw new SftpError('mounted');
      if (beside) throw new SftpError('same_place');
    }
    // where to: beside itself a copy always gets another name
    let target = paths.join(to, name);
    let replace = false;
    const old = await s.lstat(target).catch(orNull);
    if (old) {
      const v = beside ? 'both' : await this._ask(name, old);
      if (v === 'skip') return 'skip';
      if (v === 'both') target = await this._free(s, to, name); else if (v === 'replace') replace = true; else throw new SftpError('stopped');
      // the one that is replaced must not hold what comes
      if (replace && inside(from, target)) throw new SftpError('into_itself');
    }
    // who takes it away there, and who puts it here. What only root may take is brought by root as well
    const src = await area._taker(s, this.from, a, this.move);
    let dst = src.foreign ? { s, trash: area.trash } : await area._doer(s, to);
    if (dst.who && replace && (await s.lstat(target).catch(orNull) || {}).uid !== dst.who.uid) dst = { s, trash: area.trash };
    this.line = { s, via: [src, dst] };
    const party = (d) => (d.who ? d.who.uid : null);
    const [ours, theirs] = await Promise.all([s.space(paths.split(from).dir), s.space(to)]);
    const near = this.move && party(src) === party(dst) && !(ours && theirs && ours.id !== theirs.id) && mounts.same(list, from, to) !== false;
    const what = { path: area._show(from), to: area._show(target), ...(replace ? { replaced: true } : {}), ...(src.by && party(src) !== party(dst) ? { from_by: src.by } : {}) };
    let all = null;
    if (!near && dst.who) {
      all = await this._look(s, from, a);
      if (!(await this._mayOwn(s, all, src, dst))) dst = { s, trash: area.trash };
    }
    const how = await area._by(dst, this.move ? 'move' : 'copy', what, async (d) => {
      if (near) {
        try { await this._item(dst, { target, replace, moves: true, part: from }, async () => {}); return 'moved'; } catch (e) {
          // it looks like one file system and is none (parts of a btrfs): a copy then
          if (e.code !== 'failure' || dst.s.closed) throw e;
        }
      }
      let made;
      await this._item(dst, { target, replace, moves: false }, async (item) => { made = await this._make(s, item, { from, a, to, all, src, dst }); });
      Object.assign(d, made);
      if (!this.move) return 'copied';
      // all of it is there: the original goes where it can be brought back from
      try { await src.trash.put(from, { system: this.confirm != null }); return 'moved'; } catch (e) {
        if (s.closed || e.place) throw e;
        // its channel ended on the way: root looks whether the original is still there
        if (src.who && src.s.closed && !(await s.lstat(from).catch(orNull))) { d.unclear = true; return 'moved'; }
        d.kept = true;
        return 'kept';
      }
    });
    // only now: does it fail, the old one still has to come back
    area._forget(target);
    if (this.move) area._forget(from, true);
    return how;
  }

  /** make(item) builds it, then it gets its name; what goes wrong on the way leaves nothing behind. */
  async _item({ s, trash, who = null }, o, make) {
    const { area } = this;
    const item = new Item({ id: crypto.randomBytes(12).toString('hex'), sftp: s, area, trash, who, ...o });
    this.item = item;
    try {
      if (item.moves) area.uploads.set(item.id, item);
      await make(item);
      await item.finish(() => { if (this.gate.over) throw this.gate.over; area._still(); });
      if (item.keptRoot) this.root++;
    } catch (e) {
      // can it not go now (the connection is gone), the next connection or the end of the area does it (workspace.js)
      item.orphan = true;
      // the channel of the account ended, that of root is there: nobody goes on for it. What lies in its bin is said, and comes back
      // with the next „Als Administrator“, over a new channel of it
      if (who && s.closed && !this.line.s.closed && !area.ended && !area.closing) { area._left(item); area.uploads.delete(item.id); throw e; }
      if (!item.done && !area.ended && !area.closing && item.part) { await item.cancel().catch(() => {}); await area._giveBack(item, this.line.s).catch(() => {}); }
      throw e;
    } finally {
      if (item.done) area.uploads.delete(item.id);
      this.item = null;
    }
  }

  async _free(s, dir, name) {
    const text = name.toString('utf8');
    if (!Buffer.from(text).equals(name)) throw new SftpError('exists'); // a name that is no text gets no number
    for (let n = 2; n < 100; n++) {
      const p = paths.join(dir, numbered(text, n));
      if (!(await s.lstat(p).catch(orNull))) return p;
    }
    throw new SftpError('exists');
  }

  /** The copy under its own name, in a closed folder: nobody can put something else in its way (trash.js place). */
  async _make(s, item, { from, a, to, all: seen, src, dst }) {
    const { area } = this;
    const { s: t, trash } = dst; // where it is made; `s` only looks
    const place = await trash.place(to);
    if (!place.closed) throw new SftpError('no_place');
    const space = await t.space(place.at);
    item.part = paths.join(place.at, `.gc-${item.id}.part`);
    let over;
    item.working = new Promise((r) => { over = r; });
    item.stop = () => { this.gate.end(new SftpError(area.ended ? 'ended' : 'stopped')); };
    try {
      const all = seen || await this._look(s, from, a);
      const tight = all.filter((e) => e.tight).length;
      const size = all.reduce((n, e) => n + (e.size || 0), 0);
      if (space && space.free - RESERVE < size) throw new SftpError('no_space');
      this.all += size;
      parts.add(item);
      area.uploads.set(item.id, item);
      const at = (e) => (e.below ? Buffer.concat([item.part, Buffer.from('/'), e.below]) : item.part);
      const old = (e) => (e.below ? Buffer.concat([from, from.length === 1 ? Buffer.alloc(0) : Buffer.from('/'), e.below]) : from);
      // folders first, closed to everybody else until all is in them
      for (const e of all) if (e.type === 'dir') { await this.gate.pass(); await t.mkdir(at(e), 0o700); }
      const rest = all.filter((e) => e.type !== 'dir');
      await each(rest, TOGETHER, async (e) => {
        await this.gate.pass();
        if (e.type === 'link') await t.symlink((await s.readlink(old(e))).raw, at(e)); else await this._file(area._readerOf(src, e, s), t, old(e), at(e), e, dst);
        this.files++;
        item.used = Date.now();
      });
      // from the inside out: a folder nobody may write in takes nothing more
      for (const e of all.slice().reverse()) {
        if (e.type !== 'dir') continue;
        await this.gate.pass();
        const mode = await this._owner(t, trash, dst, e, (x) => t.setstat(at(e), x), () => t.lstat(at(e)), 0o755);
        // the copy itself stays changeable for its owner: else it could not be moved to its place
        await t.setstat(at(e), { mode: mode | (e.below ? 0 : 0o200) });
      }
      this.tight += tight;
      this.special += all.filter((e) => e.type !== 'link' && e.mode & 0o6000).length;
      return { size, ...(tight ? { tight } : {}), ...(all.length > 1 ? { count: all.length } : {}) };
    } catch (e) {
      // OpenSSH has no word for a full disk
      if (e.code === 'failure' && !t.closed) { const v = await t.space(place.at).catch(() => null); if (v && v.free < 1024 * 1024) throw new SftpError('no_space'); }
      throw e;
    } finally { item.stop = null; over(); }
  }

  /**
   * Everything that belongs to the entry → [{ below (null: itself), type, size, mode, uid, gid, tight }], folders before
   * what is in them. tight: it belongs to somebody else than the folder it lies in. That is usual (then the page says it),
   * and it is also what it looks like when somebody has put a link to a closed folder in the way: the copy of such an
   * entry is for its owner only, else what was closed could be read in the copy.
   */
  async _look(s, from, a) {
    const of = (below, x, up) => ({ below, type: x.type, size: x.type === 'file' ? x.size : 0, mode: x.mode, uid: x.uid, gid: x.gid,
      tight: x.type !== 'link' && x.uid !== up.uid && !(up.uid === 0 && !(up.mode & 0o022)) });
    const out = [of(null, a, await s.lstat(paths.split(from).dir))];
    if (a.type !== 'dir') return out;
    for (let i = 0; i < out.length; i++) {
      const e = out[i];
      if (e.type !== 'dir') continue;
      await this.gate.pass();
      const p = e.below ? Buffer.concat([from, Buffer.from('/'), e.below]) : from;
      const { entries, more } = await this._same(s, p, () => s.list(p));
      if (more || out.length + entries.length > ENTRIES_MAX) throw new SftpError('too_many');
      for (const x of entries) {
        let at = x.attrs;
        const below = e.below ? Buffer.concat([e.below, Buffer.from('/'), x.raw]) : x.raw;
        if (!at.type) at = await s.lstat(Buffer.concat([from, Buffer.from('/'), below]));
        // a pipe or a device is no content
        if (!['dir', 'file', 'link'].includes(at.type)) throw new SftpError('not_file');
        out.push(of(below, at, e));
      }
    }
    return out;
  }

  /** fn() on the folder `p`, which is the real one before and after: not a link somebody put in its place ("changed"). */
  async _same(s, p, fn) {
    const is = async () => { if (!(await s.realpath(p)).raw.equals(p)) throw new SftpError('changed'); };
    await is();
    const r = await fn();
    await is();
    return r;
  }

  /**
   * May the account of the folder own a copy of all that, and read it then? Yes when all of it is its own already. Otherwise only when
   * nobody can have put anything there but the account of the folder it comes from (src.who, or root): in every folder that is copied,
   * and up to the top. In a folder others may write in, one of them could have moved in a file it may not read, or put a link there.
   */
  async _mayOwn(s, all, src, dst) {
    if (all.every((e) => e.uid === dst.who.uid)) return true;
    const from = src.who ? src.who.uid : 0;
    // of others, or only looking as if: that is no doubt about what lies in folders of root, and always one about those of an account
    if (src.who ? !all.every((e) => e.uid === from || e.uid === dst.who.uid) : all.some((e) => e.tight)) return false;
    const groups = new Map();
    const alone = (gid) => { if (!groups.has(gid)) groups.set(gid, owners.alone(s, gid, from)); return groups.get(gid); };
    const closed = async (x, sticky = false) => x.type === 'dir' && (x.uid === 0 || x.uid === from)
      && (!(x.mode & 0o022) || (sticky && !!(x.mode & 0o1000)) || (!!from && !(x.mode & 0o002) && await alone(x.gid)));
    if (!(await closed(await s.lstat(this.from)))) return false;
    for (let at = paths.split(this.from); at; at = paths.split(at.dir)) if (!(await closed(await s.lstat(at.dir), true))) return false;
    for (const e of all) if (e.type === 'dir' && !(await closed(e))) return false;
    return true;
  }

  /**
   * Whose the copy is, set over `set` → the mode it gets. x: what the original says; now(): what the copy says. As root every owner
   * stays. An account makes its own files: of its own the group stays when it may set it, and whenever the group is another one
   * afterwards, nobody gets more than before (narrowed).
   */
  async _owner(t, trash, { who }, x, set, now, or) {
    const mode = plain(x.mode, or) & (x.tight ? 0o700 : 0o777);
    if (trash.root) { await set({ uid: x.uid, gid: x.gid }); return mode; }
    const { uid, gid: first } = await now();
    let gid = first;
    // a new folder may have taken the group of the folder above
    if (x.uid === uid && x.gid !== gid) { await set({ uid, gid: x.gid }).catch((e) => { if (t.closed) throw e; }); ({ gid } = await now()); }
    if (who && x.uid !== uid) this.given++;
    if (x.gid === gid) return mode;
    if (x.uid === uid) this.group++;
    return narrowed(mode);
  }

  /** One file, through open handles only: what is swapped behind them does not matter. s reads, t writes. */
  async _file(s, t, from, to, e, dst) {
    const { h, attrs: a } = await openSame(s, from, e);
    let w = null;
    try {
      w = await t.openFile(to, 'create', 0o600);
      let at = 0;
      let direct = s === t && s.has('copy-data');
      while (at < a.size) {
        await this.gate.pass();
        const n = Math.min(PIECE, a.size - at);
        if (direct) {
          try { await s.copyData(h, at, n, w, at); } catch (e) { if (s.closed || e.code !== 'unsupported') throw e; direct = false; continue; }
        } else await t.writeAll(w, upTo(s.contents(h, { offset: at }), n), { offset: at });
        at += n;
        this.bytes += n;
        if (this.item) this.item.used = Date.now();
      }
      // names no size: what there is, when it is little. Cut off it would look complete
      if (!a.size) at = await t.writeAll(w, upTo(s.contents(h), LITTLE + 1), { offset: 0 });
      if (!a.size && at > LITTLE) throw new SftpError('not_file');
      // cut while it was read: not a copy of anything
      const made = await t.fstat(w);
      if (made.size !== at || (a.size && (await s.fstat(h)).size < a.size)) throw new SftpError('changed');
      let known = made;
      const mode = await this._owner(t, dst.trash, dst, { ...a, tight: e.tight }, (x) => { known = null; return t.fsetstat(w, x); }, async () => known || t.fstat(w), 0o644);
      await t.fsetstat(w, { mode });
    } finally {
      await s.closeHandle(h).catch(() => {});
      if (w != null) await t.closeHandle(w).catch(() => {});
    }
  }
}

/** At most `n` bytes of `source` */
async function* upTo(source, n) {
  for await (const d of source) {
    if (d.length >= n) { yield d.subarray(0, n); return; }
    n -= d.length;
    yield d;
  }
}

/** fn over the items, `n` at a time; after the first error nothing new begins, what runs is waited for. */
async function each(items, n, fn) {
  let i = 0;
  let failed = null;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (!failed && i < items.length) { const x = items[i++]; try { await fn(x); } catch (e) { failed = failed || e; } }
  }));
  if (failed) throw failed;
}

module.exports = { Job, numbered, ENTRIES_MAX };
