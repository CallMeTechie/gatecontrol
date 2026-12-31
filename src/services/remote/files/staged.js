'use strict';

// What an upload and a copy have in common (docs/feature-ssh-files.md): everything is made whole under a name of its own
// (`part`) and gets the real one (`target`) in one step. What was there goes into the bin first; is the step broken off,
// it comes back, or the log says where it lies (workspace.js _giveBack).
//
// Whoever extends it brings: _finish(still), which ends with _place(); cancel(sftp), which takes the part away.

const paths = require('./paths');
const parts = require('./parts');
const { move } = require('./move');
const { SftpError } = require('./sftp');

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
    const p = this._finish(still);
    const over = p.then(() => {}, () => {}).then(() => { if (this.finishing === over) this.finishing = null; });
    this.finishing = over;
    return p;
  }

  /** Whoever extends it may look at the old one, once nobody finds it by its name any more. */
  async _checkOld() {}

  /**
   * The step in which it gets its name: what was there (`old`) into the bin first, `system`: also one of the system (the
   * person agreed to replace it).
   */
  async _place(old, still, { system = false } = {}) {
    const s = this.sftp;
    // the folder is still the one it was: nobody put a link to somewhere else in its place
    const { dir } = paths.split(this.target);
    const here = async () => { if (!(await s.realpath(dir)).raw.equals(dir)) throw new SftpError('moved'); };
    await here();
    still();
    if (old) {
      // where it will lie is known before it goes: a break can come at any moment
      try { await this.trash.put(this.target, { system, onPlace: (place) => { this.old = place; } }); this.old = { ...this.old, sure: true }; } catch (e) { if (!s.closed) this.old = null; throw e; }
      // what lies in the bin now is what was really replaced: is it not what it should be, back with it
      try { await this._checkOld(this.trash.fileOf(this.old.bin, this.old.id)); } catch (e) {
        if (!s.closed) await this.giveBack(s, this.trash).catch(() => {});
        throw e;
      }
    }
    try { if (old) await here(); await move(s, this.part, this.target); } catch (e) {
      if (s.closed) throw e;
      const r = await this.giveBack(s, this.trash).catch(() => null); // else when it is given up
      // what lies there now is only the old one again: the error is the one of the move
      if (r && r.back) throw e;
      throw new SftpError(await s.lstat(this.target).then(() => true, () => false) ? 'exists' : e.code);
    }
    this.done = true;
    this.old = null;
    parts.done(this);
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
    const mine = there && (this.placed || (!this.done && !(await is(this.part))));
    if (mine) { this.old = null; return null; }
    if (!(await trash.has(bin, id))) {
      // it was on its way back when the connection broke, and got there
      const back = there && this.old.moving ? this.target : null;
      this.old = null;
      return back ? { back } : null;
    }
    if (there) return { kept: true };
    try {
      const back = await trash.restore(bin, id, { onMove: () => { this.old = { ...this.old, moving: true }; } });
      this.old = null;
      return { back };
    } catch (e) { if (!sftp.closed) this.old = { ...this.old, moving: false }; throw e; }
  }
}

module.exports = { Staged };
