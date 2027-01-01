'use strict';

// What an upload and a copy have in common (docs/feature-ssh-files.md): everything is made whole under a name of its own
// (`part`) and gets the real one (`target`) in one step. What was there lies in the bin then. OpenSSH does it without a gap
// (_atOnce). Where that is not possible the old one goes into the bin first; is the step broken off, it comes back, or the
// log says where it lies (workspace.js _giveBack).
//
// Whoever extends it brings: _finish(still), which ends with _place(); cancel(sftp), which takes the part away.

const crypto = require('node:crypto');
const paths = require('./paths');
const parts = require('./parts');
const { move, here } = require('./move');
const { SftpError } = require('./sftp');

/** The same file under two names, as far as SFTP can tell. */
const alike = (a, b) => ['type', 'size', 'mtime', 'atime', 'uid', 'gid', 'mode'].every((k) => a[k] === b[k]);

/**
 * It has another group than the old one: both that group and everybody else may do only what both could before. Who was in the old
 * group is one of everybody now, and the group could be one of people who were not.
 */
const narrowed = (mode) => { const both = (mode >> 3) & mode & 0o7; return (mode & ~0o077) | (both << 3) | both; };

const canAtOnce = (s) => s.has('hardlink@openssh.com') && s.has('posix-rename@openssh.com');

class Staged {
  constructor(o) {
    Object.assign(this, { id: null, sftp: null, trash: null, target: null, part: null, busy: false, done: false, cancelled: false, stop: null, finishing: null, old: null, placed: false, used: Date.now(), ...o });
  }

  /**
   * It is whole: it gets its name → the path. The name was taken meanwhile: "exists".
   * still(): called before the old file goes into the bin; it throws when nothing may begin any more. From there to the
   * new name there is no file at all: whoever ends the connection waits for `finishing` first (Workspace.close).
   */
  finish(still = () => {}) {
    const p = Promise.resolve().then(() => this._finish(still)); // `finishing` is set before anything happens
    const over = p.then(() => {}, () => {}).then(() => { if (this.finishing === over) this.finishing = null; });
    this.finishing = over;
    return p;
  }

  /** It lies in the bin for sure. The end of root may have come with the answer and looks after it already (workspace.js _left). */
  _putAway() {
    if (!this.old) throw this.sftp.closed || new SftpError('closed');
    this.old = { ...this.old, sure: true };
  }

  /** Whoever extends it may look at the old one, once nobody finds it by its name any more. */
  async _checkOld() {}

  /**
   * The step in which it gets its name: what was there (`old`) into the bin first, `system`: also one of the system (the
   * person agreed to replace it).
   * → is it certain that it lies there (move())?
   */
  async _place(old, still, { system = false, give = null } = {}) {
    const s = this.sftp;
    // the folder is still the one it was: nobody put a link to somewhere else in its place
    const { dir } = paths.split(this.target);
    await here(s, [dir]);
    still();
    const atOnce = !!old && await this._atOnce(old, () => here(s, [dir]), system);
    if (old && !atOnce) {
      // where it will lie is known before it goes: a break can come at any moment
      try { await this.trash.put(this.target, { system, onPlace: (place) => { this.old = place; } }); this._putAway(); } catch (e) { if (!s.closed) this.old = null; throw e; }
      // what lies in the bin now is what was really replaced: is it not what it should be, back with it
      try { await this._checkOld(this.trash.fileOf(this.old.bin, this.old.id)); } catch (e) {
        if (!s.closed) await this.giveBack(s, this.trash).catch(() => {});
        throw e;
      }
    }
    let sure = true;
    if (!atOnce) try { sure = await move(s, this.part, this.target, this.trash ? { ...this.trash.guard(), give } : {}); } catch (e) {
      if (s.closed) throw e;
      if (e.stays) this.strayed = true; // its part is gone, but not to its place
      const r = await this.giveBack(s, this.trash).catch(() => null); // else when it is given up
      // what lies there now is only the old one again: the error is the one of the move
      if ((r && r.back) || e.stays || e.code === 'moved' || e.code === 'changed') throw e;
      throw new SftpError(await s.lstat(this.target).then(() => true, () => false) ? 'exists' : e.code);
    }
    this.done = true;
    this.old = null;
    parts.done(this);
    return sure;
  }

  /**
   * Replace a file without a moment in which there is none: the old one gets a second name in the bin, then the new one
   * takes its place in one step → true | false: not possible here, nothing has happened (no OpenSSH, FAT, a file of
   * somebody else, one that was just exchanged).
   *
   * Only in a private folder. A rename that replaces must never happen where somebody else could put a link in the place
   * of the folder: it would replace the file of that name at the other end. The way over the bin never replaces anything.
   */
  async _atOnce(old, here, system) {
    const s = this.sftp;
    if (old.type !== 'file' || !canAtOnce(s)) return false;
    const [part, closed] = await Promise.all([s.lstat(this.part), this.trash.isPrivate(paths.split(this.target).dir)]);
    if (!closed) return false;
    // something that is moved may be the same file under another name: renaming one to the other does nothing then
    if (part.type !== 'file' || (this.moves && alike(part, old))) return false;
    try { await this.trash.put(this.target, { system, link: true, onPlace: (place) => { this.old = { ...place, linked: true }; } }); } catch (e) {
      if (s.closed) throw e;
      this.old = null;
      return false;
    }
    this._putAway();
    const { bin, id } = this.old;
    const file = this.trash.fileOf(bin, id);
    const undo = async () => { if (!s.closed) await this.giveBack(s, this.trash).catch(() => {}); };
    try {
      await Promise.all([this._checkOld(file), this._checkOld(this.target)]);
      const [, a, b] = await Promise.all([here(), s.lstat(this.target).catch((e) => { if (e.code === 'not_found') return null; throw e; }), s.lstat(file)]);
      if (!a || !alike(a, b)) { await undo(); if (s.closed) throw s.closed; this.old = null; return false; }
    } catch (e) { await undo(); throw e; }
    // sent together: whatever takes the name in this very moment has a second one as well when it is replaced
    const last = paths.join(bin, `.gc-${crypto.randomBytes(12).toString('hex')}.part`);
    const [kept, placed] = await Promise.allSettled([s.hardlink(this.target, last), s.replace(this.part, this.target)]);
    if (placed.status === 'rejected') {
      if (!s.closed) await s.unlink(last).catch(() => {});
      await undo();
      throw placed.reason;
    }
    if (kept.status === 'fulfilled') {
      // it has its name, whatever goes wrong now. Was another one replaced than the one in the bin: that one goes there
      const [a, b] = await Promise.all([s.lstat(last), s.lstat(file)]).catch(() => []);
      if (a && !alike(a, b)) await s.replace(last, file).catch(() => {});
      await s.unlink(last).catch(() => {});
    }
    return true;
  }

  /**
   * The file that was to be replaced lies in the bin and nothing took its place: back with it → { back: its path }.
   * Something else has its name now: { kept: true }, it stays in the bin and `old` says where. Otherwise there is nothing
   * to do or to say: null (the new file did get its name, or the old one is not in the bin any more). It fails: the
   * error, `old` still says where it lies.
   */
  async giveBack(sftp, trash) {
    if (!this.old) return null;
    const { bin, id } = this.old;
    const is = (p) => sftp.lstat(p).then(() => true, (e) => { if (e.code === 'not_found') return false; throw e; });
    const there = await is(this.target);
    // its part is gone although nobody removed it: it has the name, only the answer was lost
    const mine = there && !this.strayed && (this.placed || (!this.done && !(await is(this.part))));
    if (mine) { this.old = null; return null; }
    if (!(await trash.has(bin, id))) {
      // it was on its way back when the connection broke, and got there
      const back = there && this.old.moving ? this.target : null;
      this.old = null;
      return back ? { back } : null;
    }
    if (this.old.linked) {
      // it was never away: only its second name goes. Somebody else moved it meanwhile: then that one is kept
      if (!there || !alike(...await Promise.all([sftp.lstat(this.target), sftp.lstat(trash.fileOf(bin, id))]))) return { kept: true };
      await trash.unlink(bin, id);
      this.old = null;
      return null;
    }
    if (there) return { kept: true };
    try {
      const back = await trash.restore(bin, id, { onMove: () => { this.old = { ...this.old, moving: true }; } });
      this.old = null;
      return { back };
    } catch (e) { if (!sftp.closed) this.old = { ...this.old, moving: false }; throw e; }
  }
}

module.exports = { Staged, canAtOnce, narrowed };
