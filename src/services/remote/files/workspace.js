'use strict';

// One open file area (docs/feature-ssh-files.md): the connection to the device and what a person can do in it, in the
// words of the page (routes/remoteFiles.js) — paths and names as base64url, results as plain JSON.
//
// It knows nothing of tickets and rights. Whoever makes it (areas.js) decides
//   connect()        → a connected ssh2 client, host key checked (areas.js)
//   startIn(client)  → where to begin (cwd.js) or null
//   account          the name of the account on the device, to show
//   write            false: „Nur lesen“
//   sudo             true: the person may work „Als Administrator“ here; for counting the tries: target, the device, and
//   login            the account on it, whoever comes by whatever entry (host key and user name)
//   person           the id of the person it belongs to (routes/remoteFiles.js lets nobody else in)
//   audit(action, details)   every action with path and size, never contents; one that failed on the way as well
//                    (`code`, `count`: how many went), `unclear` when nobody knows how it ended
// and calls close(reason) when the access ends: every transfer ends at once (`signal`), nothing connects again. Only a
// file that is just being replaced gets its new name first (at most limits.grace).
// What such a caller has to do is listed in the contract („Pflichten“).

const crypto = require('node:crypto');
const paths = require('./paths');
const folder = require('./folder');
const { openPlain, openRoot } = require('./open');
const tries = require('./tries');
const owners = require('./owners');
const { wayFor } = require('./way');
const { Accounts } = require('./account');
const { Trash } = require('./trash');
const { Upload, download } = require('./transfer');
const { Job, numbered } = require('./copy');
const text = require('./text');
const zip = require('./zip');
const { Search } = require('./find');
const rights = require('./rights');
const { canAtOnce } = require('./staged');
const mounts = require('./mounts');
const { here } = require('./move');
const { SftpError } = require('./sftp');

const PART_BYTES = 8 * 1024 * 1024;
const TRANSFERS_MAX = 2; // per person, over all their open file areas
const JOBS_MAX = 4; // copying or moving, at a time in one area
const UPLOADS_MAX = 50; // begun and not finished
const UPLOAD_IDLE_MS = 30 * 60 * 1000; // begun and left: makes room for others
const ITEMS_MAX = 1000; // in one request
const DOWNLOAD_MS = 60000;
const VIEW_MAX = 30 * 1024 * 1024; // PICTURE_MAX of the page
const REQUEST_MS = 10000; // then a request over many entries takes no new one
const TOGETHER = 16; // entries of such a request at a time: over a slow line each needs many answers
const AT_ONCE = 4; // requests of one area that run at a time; more wait
const WAITING_MAX = 20;
const running = new Map(); // person → transfers under way
// ms: a file that is just being replaced is brought to its end before the connection goes, but not for ever
// stall, stallDown: an upload or a download that does not move for this long ends by itself. A download has longer: the
// way to the browser takes megabytes at once, and a slow line says nothing until they are through
// mend: the waits before a new connection is tried while a file that was being replaced still has to come back
const limits = { mend: [300, 1000, 3000, 10000, 30000, 60000, 60000, 60000], grace: 3000, stall: 5 * 60 * 1000, stallDown: 30 * 60 * 1000 };

// ends that take nothing away: the page is closed, nobody used it, its time is over. Nobody goes on with what was begun, so
// its parts go as well
const LEFT = new Set(['normal', 'idle', 'time_limit']);
// refused before anything was changed: no line in the log
const OPENED_MAX = 1000; // texts opened as root (_wasOpened)
const KNOWN_MS = 30 * 1000; // /etc/passwd and the like, read as root (_wayFor)
const NOTHING_DONE = new Set(['invalid', 'system', 'exists', 'is_folder', 'no_trash', 'mounted', 'moved', 'in_trash', 'not_found', 'busy', 'offset', 'size', 'no_space', 'unsupported', 'stopped', 'stale', 'keeps_owner', 'special', 'login', 'is_link', 'no_rights', 'into_itself', 'same_place', 'too_many', 'changed', 'no_place', 'not_file']);

// what nobody sees: control characters, breaks, marks of the writing direction, joiners, fillers, tags …
const UNSEEN = /[\p{Cc}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\ufff9-\ufffb]/gu;
const IN_EMOJI = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\u20e3\ufe0f]$/u;

/**
 * A name of the device to show: what is invisible or turns the writing direction becomes „�“ — a name must not look
 * like another one (photo<turn>gpj.exe) nor break a line of the log. Only what holds an emoji together stays.
 */
function show(raw) {
  return raw.toString('utf8').replace(UNSEEN, (c, at, s) => {
    const before = s.slice(Math.max(0, at - 2), at);
    if (c === '\u200d' && IN_EMOJI.test(before) && /^\p{Extended_Pictographic}/u.test(s.slice(at + 1, at + 3))) return c;
    // a digit only as a key: 1️⃣
    if (c === '\ufe0f' && (/\p{Extended_Pictographic}$/u.test(before) || (/[0-9#*]$/.test(before) && s[at + 1] === '\u20e3'))) return c;
    return '\ufffd';
  });
}
function pathOfId(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{2,5500}$/.test(id)) throw new SftpError('invalid');
  return paths.absolute(Buffer.from(id, 'base64url'));
}

/** `p`, but at most `ms`; what goes wrong in it does not matter here. */
function atMost(ms, p) {
  let timer;
  const over = new Promise((r) => { timer = setTimeout(r, ms); });
  return Promise.race([p.catch(() => {}), over]).finally(() => clearTimeout(timer));
}

/** What comes from `source`, as long as something comes: nothing for `ms` is "timeout" (the page sends the part again). */
async function* steady(source, ms) {
  const it = (source[Symbol.asyncIterator] || source[Symbol.iterator]).call(source);
  for (;;) {
    let timer;
    const late = new Promise((_, no) => { timer = setTimeout(() => no(new SftpError('timeout')), ms); });
    const r = await Promise.race([it.next(), late]).finally(() => clearTimeout(timer));
    if (r.done) return;
    yield r.value;
  }
}

class Workspace {
  constructor({ person, connect, target = '', login = null, account = null, startIn = null, write = false, sudo = false, rootHome = '/root', system = [], gateway = false, replaced = null, audit }) {
    // forgotten, nobody would notice: whose it is, and that what happens is written down
    if (person == null || typeof audit !== 'function' || typeof connect !== 'function') throw new TypeError('Workspace: person, connect and audit are needed');
    // without them the tries with a sudo password would be counted for nobody
    if (sudo && (!target || (typeof login !== 'string' && typeof login !== 'function') || !login)) throw new TypeError('Workspace: sudo needs target and login');
    Object.assign(this, { person, connect, target, login, account, startIn, write, sudo, rootHome, system, gateway, replaced, audit });
    // system: paths.danger; gateway: the page says so; replaced(path): the next update writes this file anew
    this.given = system;
    this.aborter = new AbortController();
    this.atOnce = 0;
    this.waiting = [];
    this.starting = 0; // uploads that are just being begun
    this.begins = new Set(); // … and their promises
    this.root = null; // the RootArea, while the person works as administrator
    this.rising = false;
    this.transfers = 0; // under way, those of root included
    this.rise = 0; // counts up when what is becoming root is not wanted any more
    this.asksSudo = false; // sudo said it wants a password: not tried without one again (some count that as a wrong login)
    this.client = null;
    this.sftp = null;
    this.trash = null;
    this.home = null;
    this.opening = null;
    this.uploads = new Map(); // id → Upload, or what is being copied (copy.js)
    this.jobs = new Map(); // id → Job
    this.tickets = new Map(); // key of a download → { dir, id, until } or a ZIP: { zip, name, path, … }
    this.search = null; // the one that is going on
    this.zips = 0; // of these ZIPs, and those still looked at
    this.ended = null; // the reason, once the access is over
    this.mending = null; // the timer of _mend()
    this.leaving = null; // the end of a root that is still being waited for
    this.owed = []; // uploads of a root that broke off, whose old file still lies in the bin
    this.opened = new Map(); // as root: path of a text (latin1) → whose it was and its rights, each time it was opened (_wasOpened)
    this.lastActive = Date.now();
  }

  get signal() { return this.aborter.signal; }

  /** The access is over: transfers break off now. */
  close(reason = 'closed') {
    if (this.ended) return;
    this.ended = reason;
    this.why = reason;
    clearTimeout(this.mending);
    if (this.root) this.root.close('ended', reason);
    this.aborter.abort(new SftpError('ended'));
    for (const go of this.waiting.splice(0)) go();
    this._end([this.leaving, this.root && this.root.ending], () => {
      if (this.accounts) this.accounts.end('ended');
      if (this.sftp) this.sftp.close('ended');
      if (this.client) { try { this.client.end(); } catch { /* closed */ } }
    });
  }

  /** What may still begin: nothing once the area ends. */
  _still() { if (this.ended) throw new SftpError('ended'); }

  /**
   * shut() closes the connection: at once, or, while a file is being replaced (here or in what `also` waits for) or one
   * has to come back from the bin, when that is through — at most after limits.grace.
   */
  _end(also, shut) {
    for (const j of this.jobs.values()) j.stop('ended');
    if (this.search) this.search.stop();
    const all = [...this.uploads.values()];
    this.uploads.clear();
    const live = this.sftp && !this.sftp.closed;
    const wait = also.filter(Boolean);
    // one that is just being begun takes its part away itself (_uploadStart)
    if (live && LEFT.has(this.why)) wait.push(...[...this.begins].map((p) => p.catch(() => {})));
    const left = (u) => u.finishing || u.old || (!u.done && (u.cancelled || LEFT.has(this.why)));
    if (live) wait.push(...all.filter(left).map((u) => this._through(u)));
    const last = () => { shut(); for (const u of all) this._left(u); };
    if (!wait.length) { last(); return; }
    for (const u of all) if (u.stop) u.stop(); // what is only being sent ends now
    this.ending = atMost(limits.grace, Promise.all(wait)).then(last);
  }

  async _through(u) {
    await u.finishing;
    if (!u.done && (u.cancelled || LEFT.has(this.why))) await this._cancel(u, this.sftp).catch(() => {}); // its part still lies there
    await this._giveBack(u, this.sftp);
  }

  /** The upload will not be finished: the old file back from the bin when nothing took its place. */
  async _giveBack(u, s) {
    // several ask at once (given up twice, the end): once back, once said
    if (u.returning) { await u.returning; return; }
    if (!u.old) return;
    u.returning = (async () => {
      const by = await this._channelOf(u, s);
      const r = await u.giveBack(by.s, by.trash);
      if (r && r.back) this.audit('restore', { path: show(r.back), ...(by.by ? { by: by.by } : {}) });
      if (r && r.kept) this._stillInBin(u);
    })();
    try { await u.returning; } catch (e) { if (s.closed) throw e; this._stillInBin(u, { code: e.code }); } finally { u.returning = null; }
  }

  /** The line that says where the old file lies: once, then nobody looks after it any more. */
  _stillInBin(u, more = {}) {
    if (!u.old) return;
    this.audit('replace_broken', { path: show(u.target), in_bin: this._inBin(u.old.bin, u.old.id), ...(u.who ? { by: show(Buffer.from(u.who.name)) } : {}), ...more });
    u.old = null;
  }

  /** The connection is gone and the old file was not brought back. */
  _left(u) {
    if (!u.old) return;
    this._owes(u);
    if (u.old.linked) { u.old = null; return; } // it is still where it was, or its successor is
    // broken off just when it was moved, there or back: nobody knows where it lies
    this._stillInBin(u, u.old.sure && !u.old.moving ? {} : { code: 'closed', unclear: true });
  }

  _owes() {}

  /**
   * Somebody put something new at `path`, or took away what was there (`inside`: and all below): what an upload that
   * broke off left in the bin is not brought back there any more.
   */
  _forget(path, inside = false) {
    const top = this.area || this;
    const at = Buffer.concat([path, Buffer.from('/')]);
    const same = (t) => t.equals(path) || (inside && t.subarray(0, at.length).equals(at));
    for (const u of [...top.uploads.values(), ...(top.root ? top.root.uploads.values() : [])]) if (u.old && !u.finishing && same(u.target)) u.old = null;
    top.owed = top.owed.filter((o) => !same(o.target));
  }

  /** Run a request; only so many of an area at a time, a few more wait ("busy" when even those are too many). */
  async turn(fn) {
    if (this.atOnce >= AT_ONCE) {
      if (this.waiting.length >= WAITING_MAX) throw new SftpError('busy');
      await new Promise((go) => { this.waiting.push(go); }); // the place of the one before is ours then
    } else this.atOnce++;
    try {
      if (this.ended) throw new SftpError('ended');
      return await fn();
    } finally { const next = this.waiting.shift(); if (next) next(); else this.atOnce--; }
  }

  /**
   * A change and its line in the log. `fn(d)` may add to the details while it goes on (count; moved: it lies in the bin). It fails: the line says
   * so with `code` — unless nothing was changed yet —, and `unclear` when the connection or the access ended meanwhile.
   */
  async _change(s, action, details, fn) {
    const d = { ...details };
    try {
      const r = await fn(d);
      delete d.moved;
      this.audit(action, d);
      return r;
    } catch (e) {
      const code = (e && e.code) || 'failed';
      // what was taken instead could not go back: the log says where it lies
      if (e && e.place) d.in_bin = this._inBin(e.place.bin, e.place.id);
      else if (e && e.stays) d.astray = true; // it may have happened in another folder
      if (e && e.back) d.put_back = true; // something else was taken for a moment, or it went somewhere else: undone
      const unclear = !!(s.closed || this.ended || code === 'closed' || code === 'ended' || code === 'timeout');
      if (unclear || d.count || d.moved || d.in_bin || d.astray || d.put_back || !NOTHING_DONE.has(code)) this.audit(action, { ...d, code, ...(unclear ? { unclear: true } : {}) });
      throw e;
    }
  }

  /** The SFTP connection, opened when needed — again after it was lost. */
  async _sftp() {
    if (this.ended) throw new SftpError('ended');
    this.lastActive = Date.now();
    if (this.sftp && !this.sftp.closed) return this.sftp;
    return this._connected();
  }

  _connected() {
    if (!this.opening) this.opening = this._open().finally(() => { this.opening = null; });
    return this.opening;
  }

  /**
   * The connection broke while a file was being replaced: a new one at once, not only when the person does something, and
   * _open brings the old file back. connect() asks again whether the person still may.
   */
  _mend() {
    const due = () => !this.ended && [...this.uploads.values()].some((u) => u.old);
    if (this.mending || !due()) return;
    const go = (n) => {
      this.mending = n < limits.mend.length ? setTimeout(async () => {
        let no = null;
        if (due() && (!this.sftp || this.sftp.closed)) await this._connected().catch((e) => { no = e; });
        // „ended“: the person may not any more
        if (due() && this.sftp.closed && !(no && no.code === 'ended')) go(n + 1); else this.mending = null;
      }, limits.mend[n]) : null;
      if (this.mending) this.mending.unref();
    };
    go(0);
  }

  async _open() {
    if (this.client) { try { this.client.end(); } catch { /* closed */ } }
    const client = await this.connect();
    client.on('error', () => {}); // its end shows in the SFTP client
    this.client = client;
    if (this.ended) { client.end(); throw new SftpError('ended'); }
    // small packets at once: without it an upload waits 40 ms per block
    if (typeof client.setNoDelay === 'function') client.setNoDelay(true);
    let sftp;
    let home;
    let uid;
    try {
      sftp = await openPlain(client);
      home = (await sftp.realpath('.')).raw;
      uid = await owners.whoami(sftp);
      if (uid == null) uid = (await sftp.stat(home)).uid;
    } catch (e) { client.end(); throw this.ended ? new SftpError('ended') : e; }
    if (this.ended) { sftp.close('ended'); throw new SftpError('ended'); }
    this.home = home;
    // without the line in it GateControl does not get in any more: what lies in it asks for its name as well
    if (this.gateway) this.system = [...this.given, paths.join(home, '.ssh')];
    // signed in as root: the same care as „Als Administrator“
    this.trash = new Trash(sftp, { home, uid, root: uid === 0, system: this.system, still: () => this._still() });
    this.sftp = sftp;
    if (uid === 0) await this._withAccounts(client, sftp, { direct: true });
    // what a copy that broke off left: the old one back before anybody looks. Then its part goes, which can take long
    sftp.onClosed(() => this._mend());
    await atMost(limits.grace, Promise.all([...this.uploads.values()].filter((u) => (u.orphan || u.old) && !u.leaving).map(async (u) => {
      await u.finishing;
      // an upload can go on: only the old file comes back
      if (!u.orphan) { await this._giveBack(u, sftp).catch(() => {}); return; }
      u.leaving = true;
      try { await this._giveBack(u, sftp); } catch { u.leaving = false; return; }
      this._cancel(u, sftp).then(() => { this.uploads.delete(u.id); }, () => { u.leaving = false; });
    })));
    if (this.ended) throw new SftpError('ended');
    return sftp;
  }

  _writing() { if (!this.write) throw new SftpError('read_only'); }

  /** Count a transfer of the person → the function that ends it. */
  _transfer() {
    const n = running.get(this.person) || 0;
    if (n >= TRANSFERS_MAX) throw new SftpError('busy');
    running.set(this.person, n + 1);
    const top = this.area || this;
    top.transfers++;
    let on = true;
    return () => {
      if (!on) return;
      on = false;
      top.transfers--;
      top.lastActive = Date.now();
      const m = running.get(this.person) - 1;
      if (m > 0) running.set(this.person, m); else running.delete(this.person);
    };
  }

  /** Where to begin → { dir, home, write, account, sudo }. A page that begins is never administrator already. */
  async start() {
    await this.rootOff('page');
    const s = await this._sftp();
    let dir = this.home;
    if (this.startIn) {
      try {
        const p = await this.startIn(this.client);
        if (p && (await s.stat(paths.absolute(p))).type === 'dir') dir = paths.absolute(p);
      } catch { if (s.closed) throw s.closed; /* the home then */ }
    }
    return { dir: paths.idOf(dir), home: paths.idOf(this.home), write: this.write, account: this.account, ...(this.gateway ? { gateway: true, updates: !!this.replaced } : {}),
      sudo: this.sudo && (await s.stat(this.home)).uid !== 0 }; // who is root already needs no sudo
  }

  // ─── „Als Administrator“ ───

  /**
   * A second channel through sudo on the same connection; without a password only when sudo wants none. Errors: those
   * of openRoot, "password_wrong" with err.left (tries that remain), "sudo_wait" with err.wait (minutes).
   */
  async rootOn(given = null) {
    // as bytes, so that it can be overwritten once the last channel has started
    const password = typeof given === 'string' ? Buffer.from(given) : given;
    try { return await this._rootOn(password); } finally { if (Buffer.isBuffer(password)) password.fill(0); }
  }

  async _rootOn(password) {
    if (!this.sudo) throw new SftpError('sudo_off');
    if (this.rising) throw new SftpError('busy');
    let root = null;
    this.rising = true;
    try {
      await this._sftp();
      await this._rootOff();
      const mine = ++this.rise;
      if (password != null) {
        const login = typeof this.login === 'function' ? this.login() : this.login;
        if (!login) throw new SftpError('failure'); // the connection says which account it is
        const t = tries.take(this.person, this.target, login);
        if (!t.ok) throw Object.assign(new SftpError('sudo_wait'), { wait: Math.ceil(t.waitMs / 60000) });
        try { root = await this._rise(password); } catch (e) {
          // once it was sent, the device may have counted it, whatever came after
          if (!e.sent) tries.giveBack(this.person, this.target, login);
          if (e.code === 'password_wrong') { this.audit('sudo_refused', { account: this.account }); e.left = t.left; }
          throw e;
        }
        tries.right(this.person, this.target, login);
      } else {
        if (this.asksSudo) throw new SftpError('password_needed');
        try { root = await this._rise(null); } catch (e) { if (e.code === 'password_needed') this.asksSudo = true; throw e; }
      }
      // the page began anew or went back to the account meanwhile: nobody would know of this root
      if (this.ended || mine !== this.rise) { root.close('root_over'); throw new SftpError(this.ended ? 'ended' : 'root_over'); }
      this.root = root;
      root.announce();
      await atMost(limits.grace, Promise.all(this.owed.splice(0).map((o) => root.bringBack(o))));
      return {};
    } catch (e) {
      // what sudo says while the access ends is only its end
      if (this.ended) throw new SftpError('ended');
      throw e;
    } finally { this.rising = false; }
  }

  async _rise(password) {
    const { sftp } = await openRoot(this.client, { password });
    try {
      const own = await this.sftp.stat(this.home);
      const root = new RootArea(this, sftp, { uid: own.uid, gid: own.gid }, await owners.names(sftp));
      await root._withAccounts(this.client, sftp);
      if (!root.accounts.usable || !password) await root.accounts.spare(null); else await root.accounts.spare(password);
      return root;
    } catch (e) { sftp.close(); throw e; }
  }

  async _rootOff(why = 'finished') {
    const r = this.root;
    this.root = null;
    if (!r) { await this.leaving; return; }
    r.closing = true;
    for (const j of r.jobs.values()) j.stop('root_over');
    // one that is being finished comes to its end, the others go; a device that does not answer holds nobody up
    const leaving = atMost(limits.grace, Promise.all([...r.uploads.values()].map(async (u) => {
      await u.finishing;
      await r._cancel(u, r.sftp);
      await r._giveBack(u, r.sftp);
    }).map((p) => p.catch(() => {})))).then(() => { r.close('root_over', why, true); });
    this.leaving = leaving;
    try { await leaving; } finally { if (this.leaving === leaving) this.leaving = null; }
  }

  /** Back to the account: uploads that are not finished go. */
  async rootOff(why) { this.rise++; await this._rootOff(why); return {}; }

  /** The area a request means. It says so itself: what was meant for root never happens as the account, nor the other way. */
  as(who) {
    if (who == null) return this;
    if (who !== 'root') throw new SftpError('invalid');
    if (this.ended) throw new SftpError('ended');
    if (!this.root || this.root.ended || this.root.sftp.closed) throw new SftpError('root_over');
    return this.root;
  }

  /** A folder → { dir, crumbs, entries, more, free, total, readOnly } */
  async list(dir) {
    const s = await this._sftp();
    this._leftUploads();
    const r = await folder.read(s, pathOfId(dir), { write: this.write });
    const crumbs = [];
    for (let at = r.path; at;) {
      const up = paths.split(at);
      crumbs.unshift({ dir: paths.idOf(at), name: up ? show(up.name) : '/' });
      at = up && up.dir;
    }
    return {
      dir: paths.idOf(r.path), crumbs, more: r.more, ...await this._owners(s, r.path), ...await this._wayIn(s, r.path),
      free: r.space ? r.space.free : null, total: r.space ? r.space.total : null, readOnly: !!(r.space && r.space.readOnly),
      entries: r.entries.map((e) => this._entry(r.path, e)),
    };
  }

  /** An entry of the folder `at` as the page gets it. */
  _entry(at, e) {
    return {
      id: e.id, name: show(Buffer.from(e.id, 'base64url')), type: e.type, size: e.size == null ? null : e.size, mtime: e.mtime == null ? null : e.mtime, hidden: e.name.startsWith('.'), ...this._ownerOf(e),
      ...(e.links ? { links: e.links } : {}),
      ...(this.replaced && this.replaced(paths.join(at, Buffer.from(e.id, 'base64url')).toString('utf8')) ? { replaced: true } : {}),
      ...(e.link ? { link: { target: e.link.target == null ? null : show(Buffer.from(e.link.target)), type: e.link.type } } : {}),
    };
  }

  // ─── rights (rights.js) ───

  async _me(s) { return { uid: await this.trash._uid(), root: this.trash.root }; }

  /** → { type, mode, owner, group, mine } */
  async rights(dir, id) {
    const s = await this._sftp();
    const r = await rights.read(s, paths.join(pathOfId(dir), paths.nameOfId(id)), await this._me(s));
    return { type: r.type, mode: r.mode, owner: show(Buffer.from(r.owner || '')), group: show(Buffer.from(r.group || '')), mine: this.write && r.mine };
  }

  /** confirm: the name of a folder of the system; agreed: { special, login } (rights.js change) → { mode } */
  async chmod(dir, id, mode, seen, { confirm = null, special = false, login = false } = {}) {
    this._writing();
    const s = await this._sftp();
    const name = paths.nameOfId(id);
    const p = paths.join(pathOfId(dir), name);
    const text = (m) => (Number.isInteger(m) && m >= 0 && m <= 0o7777 ? m.toString(8).padStart(3, '0') : null);
    await here(s, [pathOfId(dir)]);
    const a = await s.lstat(p);
    let d = await this._doer(s, pathOfId(dir), a);
    if (d.by && a.uid !== d.who.uid) d = { s, trash: this.trash }; // only who owns it may
    const r = await this._by(d, 'chmod', { path: show(p), mode: text(mode), was: text(seen) }, async () => rights.change(d.s, p, {
      mode, seen, ...(d.by ? { uid: d.who.uid, root: false } : await this._me(s)), homes: [this.home, ...(this.area ? [this.area.home] : []), ...(d.by ? [d.who.home] : [])], also: this.system, closed: (q) => d.trash.isPrivate(q), agreed: { system: confirm === name.toString('utf8'), special, login },
    }));
    return { mode: r.mode };
  }

  // ─── searching (find.js) ───

  /** → { search }; the page asks with findGo what was found, and it goes on only while somebody asks. One at a time. */
  async find(dir, text, hidden = false) {
    const s = await this._sftp();
    const from = (await s.realpath(pathOfId(dir))).raw;
    const f = new Search({ from, text, hidden, skip: [this.trash.homeBin] });
    if (this.search) this.search.stop();
    this.search = f;
    f.onStop = () => { if (this.search === f) this.search = null; };
    this.audit('find', { path: show(from) });
    return { search: f.id };
  }

  /**
   * → { found: [{ …entry, dir, where }], seen, done, over, left }: found since the last time; dir: the folder it lies in,
   * where: its path below the one the search began in, to show. over: 'end' | 'found' | 'seen' | 'time'; left: folders
   * nobody looked in, by reason.
   */
  async findGo(id) {
    this._still();
    const f = this.search;
    if (!f || typeof id !== 'string' || f.id !== id) throw new SftpError('not_found');
    const s = await this._sftp();
    const r = await f.go(s, () => this._still());
    this._still();
    return { ...r, found: r.found.map((x) => ({ ...this._entry(x.dir, x.entry), dir: paths.idOf(x.dir), where: x.below ? show(x.below) : '' })) };
  }

  async findStop(id) { if (this.search && this.search.id === id) this.search.stop(); return {}; }

  // only the RootArea has something to say here
  async _owners() { return {}; }
  /** As root: who changes something in the folder, for the page to say → { way, as? } (way.js); an account always does it itself. */
  async _wayIn(s, path) {
    if (!this.trash.root) return {};
    // it cannot be told: looking goes on, only changing something will be refused
    const { way, who } = await this._wayFor(s, path).catch((e) => { if (e.code !== 'account_unclear') throw e; return { way: 'move' }; });
    return { way, ...(way === 'account' || way === 'lost' ? { as: show(Buffer.from(who.name)) } : {}) };
  }
  /** As root: channels with the rights of the accounts whose folders are changed (account.js). Who is lost stays it. */
  _withAccounts(client, sftp, { direct = false } = {}) {
    const { gone } = this.accounts || {};
    if (this.accounts) this.accounts.end();
    this.accounts = new Accounts(client, sftp, { direct, gone, onLost: (who) => { if (!this.ended && !this.closing) this.audit('account_lost', { by: show(Buffer.from(who.name)) }); } });
    this.trashes = new Map();
    // without /proc nobody could prove who a channel is: then there is none
    return owners.whoami(sftp).then((me) => this.accounts.able(me === 0), () => {});
  }

  /**
   * Who does it in the real folder `dir` → { s, trash, by? }. As root in the folder of an account: that account, over its own
   * channel. entry: what lies there under the name, as root sees it: a folder that is not the account's it cannot move.
   */
  async _doer(s, dir, entry = null, decided = null) {
    const root = { s, trash: this.trash };
    if (!this.trash.root) return root;
    const { way, who } = await (decided || this._wayFor(s, dir));
    if (way === 'lost') throw new SftpError('account_lost');
    if (way !== 'account' || (entry && entry.type === 'dir' && entry.uid !== who.uid)) return root;
    // none to be had, before any account was named: the device cannot, and nothing has begun
    return this._as(who).catch((e) => { if (e.code === 'account_none') return root; throw e; });
  }

  async _as(who) {
    const s = await this.accounts.get(who);
    const by = show(Buffer.from(who.name));
    if (!this.trashes.has(who.uid)) {
      const trash = new Trash(s, { home: who.home, uid: who.uid, system: this.system, still: () => this._still() });
      this.trashes.set(who.uid, trash);
      if (this.write) this._sweepBin(trash, trash.homeBin, { by }); // what lies in its bin longer than 30 days goes as well
    }
    return { s, trash: this.trashes.get(who.uid), by, who };
  }
  /** Something the account of `d` did: it is said whose word that is, and when its channel is gone, that nobody goes on for it. */
  async _by(d, action, details, fn) {
    if (!d.by) return this._change(d.s, action, details, fn);
    try { return await this._change(d.s, action, { ...details, by: d.by }, fn); } catch (e) {
      if (this._lostIn(d)) throw new SftpError('account_lost');
      throw e;
    }
  }
  /** The channel of an account is gone, and not because all of it ends */
  _lostIn({ s, by }) { return !!by && !!s.closed && !this.ended && !this.closing; }

  _wayFor(s, path) {
    const a = this.accounts;
    return wayFor(path, {
      root: s, isPrivate: (d) => this.trash.isPrivate(d), can: (uid) => !!a && a.can(uid), lost: (uid) => !!a && a.lost(uid),
      known: () => {
        // for a moment: every folder asks, and they hardly ever change
        if (!this.known || this.known.of !== s || performance.now() - this.known.at > KNOWN_MS) this.known = { of: s, at: performance.now(), list: owners.known(s) };
        this.known.list.catch(() => { this.known = null; });
        return this.known.list;
      },
    });
  }
  _ownerOf() { return {}; }
  /** The owner of something new → { uid, gid } | null (whoever makes it) */
  async _newOwner() { return null; }

  async mkdir(dir, name) {
    this._writing();
    const s = await this._sftp();
    const at = pathOfId(dir);
    let root = 0;
    await here(s, [at]);
    const d = await this._doer(s, at);
    const p = await this._by(d, 'mkdir', { path: show(paths.join(at, name)) }, async () => folder.create(d.s, at, name, { owner: d.by ? null : await this._newOwner(s, at, 'folder'), trash: d.trash, onRoot: () => { root++; } }));
    return { id: paths.idOf(paths.split(p).name), ...(root ? { root } : {}) };
  }

  /** The folders of an uploaded folder, one inside the other; the ones that are there are used → { dir } */
  async folders(dir, names, owner) {
    this._writing();
    if (!Array.isArray(names) || !names.length || names.length > 64) throw new SftpError('invalid');
    names.forEach((n) => paths.name(n)); // all of them before the first is made
    const s = await this._sftp();
    let at = pathOfId(dir);
    let root = 0;
    await here(s, [at]);
    for (const n of names) {
      this._still();
      const p = paths.join(at, n);
      const a = await s.lstat(p).catch((e) => { if (e.code === 'not_found') return null; throw e; });
      // a link to a folder is not followed: the files would land somewhere else than shown
      if (a && a.type !== 'dir') throw new SftpError('exists');
      // „whose the folder is“: of the one it is made in, which may be somebody else's than the one above
      if (!a) {
        const into = at;
        // what is to belong to root or to the person's own account is not for the account of the folder to make
        const d = owner === undefined || owner === 'folder' ? await this._doer(s, into) : { s, trash: this.trash };
        await this._by(d, 'mkdir', { path: show(p) }, async () => folder.create(d.s, into, n, { owner: d.by ? null : await this._newOwner(s, into, owner), trash: d.trash, onRoot: () => { root++; } }));
      }
      at = p;
    }
    return { dir: paths.idOf(at), ...(root ? { root } : {}) };
  }

  /** "system": only with its name of now in `confirm` */
  async rename(dir, id, name, confirm = null) {
    this._writing();
    const s = await this._sftp();
    const from = paths.join(pathOfId(dir), paths.nameOfId(id));
    await here(s, [paths.split(from).dir]);
    const d = await this._doer(s, paths.split(from).dir, await s.lstat(from));
    const to = await this._by(d, 'rename', { path: show(from), to: show(paths.join(paths.split(from).dir, name)) },
      () => folder.rename(d.s, from, name, { system: confirm === paths.nameOfId(id).toString('utf8'), also: this.system, trash: d.trash }));
    this._forget(paths.join(paths.split(to).dir, paths.nameOfId(id)));
    return { id: paths.idOf(paths.split(to).name) };
  }

  /**
   * One request over several entries: what goes wrong with one does not stop the others → { done, failed, rest?, error? }
   * rest: not begun, the request has run long enough (a proxy does not wait for ever) — the page sends them again.
   * error: the connection or the access ended on the way; what was done until then is in the answer.
   */
  async _each(s, ids, fn, { read = paths.nameOfId, together = 1 } = {}) {
    if (!Array.isArray(ids) || !ids.length || ids.length > ITEMS_MAX) throw new SftpError('invalid');
    const until = performance.now() + REQUEST_MS;
    const state = new Map(); // id → null (done) | code
    let i = 0;
    let over = null;
    const work = async () => {
      while (i < ids.length && !over && (i < together || performance.now() < until)) {
        const id = ids[i++];
        try { this._still(); await fn(read(id)); state.set(id, null); } catch (e) {
          if (s.closed || this.ended || this.closing || !(e instanceof SftpError)) { over = over || e; return; }
          state.set(id, e.code);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(together, ids.length) }, work));
    const known = ids.filter((id) => state.has(id));
    if (over && !known.length) throw over;
    const out = { done: known.filter((id) => state.get(id) === null), failed: known.filter((id) => state.get(id) !== null).map((id) => ({ id, code: state.get(id) })) };
    if (over) return { ...out, error: over instanceof SftpError ? over.code : 'failure' };
    return i < ids.length ? { ...out, rest: ids.slice(i) } : out;
  }

  /**
   * Into the bin, or for good (`forever`) → { done: [id], failed: [{ id, code }] }. "no_trash": this one has no bin,
   * the page asks whether to delete it for good. A system folder goes only alone and with its name in `confirm`.
   * kept: [id] of `done` — they were to go for good and lie in the bin: others may write in that folder (trash.js shared).
   */
  async remove(dir, ids, { forever = false, confirm = null } = {}) {
    this._writing();
    const s = await this._sftp();
    const at = pathOfId(dir);
    const way = this.trash.root ? this._wayFor(s, at) : null; // once for all of them
    if (way) way.catch(() => {});
    const shared = new Map(); // by whom → may somebody else exchange something there
    const isShared = (d) => { const k = d.by || ''; if (!shared.has(k)) shared.set(k, d.trash.shared(at)); return shared.get(k); };
    const kept = [];
    const r = await this._each(s, ids, async (name) => {
      const p = paths.join(at, name);
      await here(s, [at]);
      const system = ids.length === 1 && confirm === name.toString('utf8');
      const a = await s.lstat(p);
      const d = await this._doer(s, at, a, way);
      const what = { path: show(p), ...(a.type === 'file' ? { size: a.size } : { type: a.type }) };
      if (!forever || await isShared(d)) {
        try {
          await this._by(d, 'trash', what, () => d.trash.put(p, { system }));
          this._forget(p, true);
          if (forever) kept.push(paths.idOf(name));
          return;
        } catch (e) { if (!forever || e.code !== 'no_trash' || d.trash.root) throw e; } // no bin: for good, as it was asked
      }
      await this._by(d, 'delete', what, (x) => d.trash.deleteForever(p, { system, onMoved: () => { x.moved = true; }, onGone: () => { x.count = (x.count || 0) + 1; } }));
      this._forget(p, true);
    }, { together: TOGETHER });
    return kept.length ? { ...r, kept } : r;
  }

  // ─── copying and moving (copy.js) ───

  /** → { job }; the page asks with pasteGo how far it is, and it goes on only while somebody asks. */
  async paste(dir, ids, to, { move = false, taken = 'ask', confirm = null } = {}) {
    this._writing();
    if (!Array.isArray(ids) || !ids.length || ids.length > ITEMS_MAX || new Set(ids).size !== ids.length) throw new SftpError('invalid');
    const what = { from: pathOfId(dir), names: ids.map((i) => paths.nameOfId(i)), to: pathOfId(to), move, taken, confirm };
    if ([...this.jobs.values()].filter((j) => j.state !== 'done').length >= JOBS_MAX) throw new SftpError('busy');
    // it takes one of the places for transfers while it works; while it waits for an answer it takes none
    const place = { free: this._transfer(), take: () => { if (!place.free) place.free = this._transfer(); }, leave: () => { if (place.free) place.free(); place.free = null; } };
    try { await this._sftp(); this._still(); } catch (e) { place.leave(); throw e; }
    const job = new Job(this, { ...what, place });
    job.onOver = () => { place.leave(); setTimeout(() => this.jobs.delete(job.id), 60000).unref(); }; // its last word can be asked for again
    this.jobs.set(job.id, job);
    return { job: job.id };
  }

  async pasteGo(id, answer) {
    this._still();
    const job = typeof id === 'string' ? this.jobs.get(id) : null;
    if (!job) throw new SftpError('not_found');
    this.lastActive = Date.now();
    return job.go(answer);
  }

  /** What is finished stays; the entry it is at goes. */
  async pasteStop(id) {
    const job = typeof id === 'string' ? this.jobs.get(id) : null;
    if (!job) throw new SftpError('not_found');
    job.stop();
    await atMost(limits.grace, job.over);
    return job.report();
  }

  _show(path) { return show(path); }

  // ─── the bin of the file system a folder is on ───

  async _bin(s, dir) { return this.trash.binOf((await s.realpath(pathOfId(dir))).raw); }

  /** Does what is deleted here go into a bin? The page says it before. */
  /** forever: where there is no bin the page may ask whether to delete for good; root never does (trash.js deleteForever). */
  async hasBin(dir) {
    this._writing();
    const s = await this._sftp();
    const at = (await s.realpath(pathOfId(dir))).raw;
    const d = await this._doer(s, at);
    return { bin: !!(await d.trash.workplace(at)), forever: !d.trash.root, ...(d.by ? { whose: d.by } : {}) };
  }
  /**
   * The bins for a folder → [{ s, trash, bin, mark, by? }]: the own one; as root in the folder of an account that of the account as well, with
   * `mark` before the ids of what lies in it (no sign of an id is in it). no: that one cannot be had now, its error.
   */
  async _bins(s, dir) {
    const at = (await s.realpath(pathOfId(dir))).raw;
    const own = { s, trash: this.trash, bin: await this.trash.binOf(at), mark: '' };
    let no = null; // why the bin of the account cannot be looked at: looking at the rest goes on
    const d = await this._doer(s, at).catch((e) => { if (!['account_lost', 'account_unclear'].includes(e.code)) throw e; no = e.code; return own; });
    return d.by ? [{ ...d, bin: await d.trash.binOf(at), mark: `${d.who.uid}~` }, own] : [Object.assign(own, { no })];
  }
  async bin(dir) {
    const s = await this._sftp();
    const bins = await this._bins(s, dir);
    let { no = null } = bins[0];
    const all = (await Promise.all(bins.map(async (b) => {
      try { return { b, ...await this._inBinOf(b, b.trash.list(b.bin), true) }; } catch (e) { if (!b.by || s.closed || this.ended || (!b.s.closed && e.code !== 'account_trash')) throw e; no = b.s.closed ? 'account_lost' : e.code; return null; }
    }))).filter(Boolean);
    const items = all.flatMap(({ b, items: l }) => l.map((i) => ({ id: b.mark + i.id, name: show(i.name), from: i.path ? show(paths.split(i.path).dir) : null, at: i.at, own: i.own, type: i.type, size: i.type === 'file' ? i.size : null, ...(bins.length > 1 || no ? { whose: b.by || 'root' } : {}) })));
    if (all.length > 1) items.sort((a, b) => (b.at || 0) - (a.at || 0));
    return { more: all.some((x) => x.more), items, ...(no ? { unread: no } : {}) };
  }

  /**
   * The bin of an account that others may look into, or where something else lies in its place, is not used. That is not the missing
   * bin of root, and is said as what it is. `whole`: looking at all of it also fails when the account took the rights from itself.
   */
  async _inBinOf(b, p, whole = false) {
    try { return await p; } catch (e) {
      if (b.by && !b.s.closed && (e.code === 'no_trash' || (whole && e.code === 'denied'))) throw new SftpError('account_trash');
      throw e;
    }
  }

  async binDo(dir, what, ids) {
    this._writing();
    const s = await this._sftp();
    const bins = await this._bins(s, dir);
    const [{ no }] = bins;
    if (what === 'empty') {
      if (no) throw new SftpError(no); // one of the two would be left, and „empty“ would not be true
      let count = 0;
      const failed = [];
      for (const b of bins) {
        // that of the account comes first: is it not in order, nothing at all was emptied
        const r = await this._inBinOf(b, this._by(b, 'trash_empty', { path: show(b.bin), count: 0 }, async (d) => {
          const x = await b.trash.empty(b.bin, { onEntry: () => { d.count++; } });
          if (x.failed.length) d.left = x.failed.length;
          return x;
        }), true);
        count += r.removed;
        failed.push(...r.failed.map((f) => ({ ...f, id: b.mark + f.id })));
      }
      return { count, failed };
    }
    const of = (id) => { const b = bins.find((x) => (x.mark ? id.startsWith(x.mark) : !/^\d+~/.test(id))); if (!b) throw new SftpError(no || 'not_found'); return [b, id.slice(b.mark.length)]; };
    if (what === 'restore') return this._each(s, ids, (id) => { const [b, i] = of(id); return this._inBinOf(b, this._by(b, 'restore', { path: this._inBin(b.bin, i) }, async (d) => { d.path = show(await b.trash.restore(b.bin, i)); })); }, { read: String });
    if (what === 'remove') return this._each(s, ids, (id) => { const [b, i] = of(id); return this._inBinOf(b, this._by(b, 'trash_remove', { path: this._inBin(b.bin, i) }, (d) => b.trash.remove(b.bin, i, () => { d.count = (d.count || 0) + 1; }))); }, { read: String, together: TOGETHER });
    throw new SftpError('invalid');
  }
  _inBin(bin, i) { return show(paths.join(paths.join(bin, 'files'), paths.nameOfId(i.split('.')[0]))); }

  async _sweepBin(trash, bin, more = {}) {
    let count = 0;
    try { await trash.sweep(bin, { onEntry: () => { count++; } }); } catch { /* next time */ } finally { if (count) this.audit('trash_sweep', { path: show(bin), count, ...more }); }
  }

  /** Entries older than 30 days go, once per opened area; what goes wrong here disturbs nobody. */
  async sweep(dir) {
    if (!this.write || this.swept) return;
    this.swept = true;
    try {
      const bin = await this._bin(await this._sftp(), dir);
      await this._sweepBin(this.trash, bin);
    } catch { /* next time */ }
  }

  // ─── transfers ───

  /**
   * taken: 'ask' ("exists") | 'both' („name (2)“) | 'replace' (the old one into the bin) → { upload, part, name }.
   * owner, as administrator: 'folder' (whose the folder is) | 'root' | 'account'; one that is replaced keeps its own.
   */
  /**
   * A text file, whole → { text, latin1, stamp, mtime, locked, dir, id, path }: dir and id are what saving names (of a link: where the
   * file really is, then with its path to show).
   */
  async text(dir, id) {
    const s = await this._sftp();
    const asked = paths.join(pathOfId(dir), paths.nameOfId(id));
    // the folder the person saw: what is opened can be saved. A link in it is followed, and its target named
    await here(s, [paths.split(asked).dir]);
    const real = (await s.realpath(asked)).raw;
    const by = await this._reader(s, real);
    const [r, list] = await Promise.all([text.read(by.s, real), this.write ? mounts.read(s) : null]);
    if (!r.path.equals(real)) throw new SftpError('moved');
    // another file and no link that leads there: the folder was exchanged
    if (!r.path.equals(asked) && (await s.lstat(asked)).type !== 'link') throw new SftpError('moved');
    this._still();
    this.audit('open', { path: show(r.path), size: r.size, ...(by.by ? { by: by.by } : {}) });
    const at = paths.split(r.path);
    if (this.trash.root) this._wasOpened(r.path, r.rights);
    const danger = this.write ? this._dangerOf(list, r.path) : null;
    const gap = !!danger && await this._gapIn(by.s, at.dir, by.trash);
    return { text: r.text, latin1: r.latin1, stamp: r.stamp, mtime: r.mtime, locked: r.locked, rights: r.rights, danger, ...(gap ? { gap } : {}), dir: paths.idOf(at.dir), id: paths.idOf(at.name), ...(r.path.equals(asked) ? {} : { path: show(r.path) }) };
  }

  // the account connects again by itself (_mend)
  async _gapIn() { return false; }
  /**
   * Who takes the entry `a` out of the folder `dir`, and reads it → like _doer; foreign: it is in the folder of an account and not
   * the account's to take. Only read (`takes` is false), a lost channel is no hindrance: looking goes on.
   */
  async _taker(s, dir, a, takes) {
    const root = { s, trash: this.trash };
    if (!this.trash.root) return root;
    const d = await this._doer(s, dir).catch((e) => { if (takes || !['account_lost', 'account_unclear'].includes(e.code)) throw e; return root; });
    return d.who && a.type === 'dir' && a.uid !== d.who.uid ? { ...root, foreign: true } : d;
  }
  /** What belongs to the account of the folder is read by it: a file that hangs holds up its channel and not that of root. */
  _readerOf(d, e, s) { return d.who && e.uid === d.who.uid ? d.s : s; }

  /**
   * As root a text comes back from the editor, and what lies at its path may be another file by then, put there to get at the text.
   * So it is remembered here whose it was; the page is not asked. rights given: another opening. → the Set of all of them | undefined
   */
  _wasOpened(path, rights = null) {
    const { opened } = this.area || this;
    const k = path.toString('latin1');
    const was = opened.get(k);
    if (rights === null) return was;
    opened.delete(k); // the last one opened is the last one forgotten
    // once something was forgotten it may have been this one: then nobody knows any more whose it was before
    opened.set(k, (was || new Set(opened.forgot ? ['?'] : [])).add(rights));
    if (opened.size > OPENED_MAX) { opened.delete(opened.keys().next().value); opened.forgot = true; }
    return opened.get(k);
  }
  /**
   * Who reads the file `p` (a real path): as root one that belongs to the account of its folder is read by that account, so that
   * nothing is opened it may not see itself. Its channel cannot be had: looking goes on as root, with the care of openSame.
   */
  async _reader(s, p) {
    const root = { s, trash: this.trash };
    if (!this.trash.root) return root;
    const a = await s.lstat(p);
    if (a.type !== 'file') return root;
    const d = await this._doer(s, paths.split(p).dir).catch((e) => { if (!['account_lost', 'account_unclear'].includes(e.code)) throw e; return root; });
    return d.who && d.who.uid === a.uid ? d : root;
  }
  /** What the page asks about before the first saving: 'login' (who may sign in) | 'system' | null */
  _dangerOf(list, path) {
    if (/\/authorized_keys2?$/.test(path.toString('latin1'))) return 'login';
    return mounts.danger(list, path, this.system) ? 'system' : null;
  }

  /**
   * id, stamp: a text that is saved — the file by its id (its name may be no text) and what it held (text() above). Without
   * a stamp it is a new file beside the one it was opened from, or in its place when that is gone; rights: how that one was
   * when it was opened.
   */
  async uploadStart(dir, name, size, taken = 'ask', owner = 'folder', { id = null, stamp = null, rights = null } = {}) {
    this._writing();
    if (stamp !== null && (!text.isStamp(stamp) || taken !== 'replace')) throw new SftpError('invalid');
    if (id !== null) name = paths.nameOfId(id);
    const like = id !== null && stamp === null ? { name, rights: rights === null ? null : text.rightsIn(rights) } : null;
    if (rights !== null && !(like && like.rights)) throw new SftpError('invalid');
    this._leftUploads();
    // counted before the first wait: a hundred at once do not all see room
    if ([...this.uploads.values()].filter((u) => !u.leaving).length + this.starting >= UPLOADS_MAX) throw new SftpError('busy');
    this.starting++;
    const begun = this._uploadStart(dir, name, size, taken, owner, stamp, like);
    this.begins.add(begun);
    try { return await begun; } finally { this.starting--; this.begins.delete(begun); }
  }

  /** Uploads nobody went on with for half an hour go, with their part; a file they were to replace comes back. */
  _leftUploads(now = Date.now()) {
    for (const [id, u] of this.uploads) {
      if (u.busy || u.leaving || now - u.used <= UPLOAD_IDLE_MS) continue;
      u.leaving = true; // it takes nobody's place any more, but the end of the area waits for it
      this._giveUp(u).then(() => { this.uploads.delete(id); }, () => { u.leaving = false; if (this.ended) this._left(u); }); // broken off: again with the next connection
    }
  }

  async _giveUp(u) {
    const s = await this._sftp(); // the connection may be another one than it was begun with
    await this._cancel(u, s).catch(() => {}); // its part goes after a day
    await this._giveBack(u, s);
  }

  async _uploadStart(dir, name, size, taken, owner, stamp, like) {
    const s = await this._sftp();
    const d = pathOfId(dir);
    await here(s, [d]);
    if (like && this.trash.root) {
      // whose the text was is what was seen here, not what the page says. Not known any more, or texts of several were opened at this
      // path: then only root may read the copy
      const was = [...this._wasOpened(paths.join(d, like.name)) || []];
      const { rights } = like;
      if (!rights || !was.includes(text.rightsOf(rights)) || was.some((r) => (text.rightsIn(r) || {}).uid !== rights.uid)) Object.assign(like, { rights: null, unknown: true });
    }
    const by = await this._uploader(s, d, name, { taken, owner, like, stamp });
    const own = by.who ? null : await this._newOwner(s, d, owner);
    let u = null;
    for (let n = 1; !u; n++) {
      try { u = await Upload.start(by.s, { dir: d, name: n === 1 ? name : numbered(name, n), size, replace: taken === 'replace', owner: own, trash: by.trash, stamp, like }); } catch (e) {
        if (this._lostIn(by)) throw new SftpError('account_lost');
        // the bin that is missing is not that of root: another name helps (page)
        if (by.who && e.code === 'no_trash') throw new SftpError('no_own_trash');
        if (taken !== 'both' || (e.code !== 'exists' && e.code !== 'is_folder') || n >= 99) throw e;
      }
    }
    u.who = by.who || null;
    // ended meanwhile: its part does not stay
    try { this._still(); } catch (e) { await atMost(limits.grace, u.cancel()); throw e; }
    this.uploads.set(u.id, u);
    return { upload: u.id, part: PART_BYTES, name: show(paths.split(u.target).name) };
  }

  /**
   * Who brings a file into the folder `d`: as root in the folder of an account that account, unless the file is to belong to somebody
   * else, or what it replaces or takes its rights from is not the account's (_doer).
   */
  async _uploader(s, d, name, { taken, owner, like, stamp = null }) {
    const root = { s, trash: this.trash };
    if (!this.trash.root) return root;
    const at = (n) => s.lstat(paths.join(d, n)).catch((e) => { if (e.code !== 'not_found') throw e; return null; });
    const [old, model] = await Promise.all([taken === 'replace' ? at(name) : null, like ? at(like.name) : null]);
    // a text: everything that was opened at its path was the account's. Its contents go out before the stamp is compared
    const was = like || stamp !== null ? [...this._wasOpened(paths.join(d, like ? like.name : name)) || ['']].map((r) => (text.rightsIn(r) || { uid: 0 }).uid) : [];
    if (!old && !like && owner !== 'folder') return root;
    const by = await this._doer(s, d);
    return by.who && [old && old.uid, model && model.uid, ...was].every((x) => x == null || x === by.who.uid) ? by : root;
  }
  /** Its part goes, over the channel it was made with: root does not touch it by its path in the folder of an account. */
  async _cancel(u, s) { const by = await this._channelOf(u, s); return u.cancel(by.s, by.trash); }
  /** The channel an upload was begun over, or the one of now that has its place; "account_lost": nobody goes on for an account. */
  async _channelOf(u, s) { return u.who ? this._as(u.who) : { s, trash: this.trash }; }

  /** The upload on the connection of now. */
  async _upload(id) {
    const s = await this._sftp();
    const u = typeof id === 'string' ? this.uploads.get(id) : null;
    if (!u) throw new SftpError('not_found');
    await u.returning; // its old file is just coming back
    const by = await this._channelOf(u, s);
    try { if (u.sftp !== by.s) await u.attach(by.s, by.trash); } catch (e) { if (this._lostIn(by)) throw new SftpError('account_lost'); throw e; }
    return u;
  }

  async uploadPart(id, at, source) {
    this._writing();
    const free = this._transfer();
    try {
      const u = await this._upload(id);
      let left = PART_BYTES;
      const limited = (async function* () { for await (const d of steady(source, limits.stall)) { left -= d.length; if (left < 0) throw new SftpError('too_large'); yield d; } })();
      try { return { at: await u.append(at, limited) }; } catch (e) { if (this._lostIn({ s: u.sftp, by: u.who })) throw new SftpError('account_lost'); throw e; }
    } finally { free(); }
  }

  /** stamp: „Trotzdem speichern“ — the contents of now, which the person saw after "stale". */
  async uploadFinish(id, stamp = null) {
    this._writing();
    const u = await this._upload(id);
    if (stamp !== null) { if (u.stamp === null || !text.isStamp(stamp)) throw new SftpError('invalid'); u.stamp = stamp; }
    const p = await this._by({ s: u.sftp, by: u.who ? show(Buffer.from(u.who.name)) : undefined }, 'upload', { path: show(u.target), size: u.size, ...(u.replace ? { replaced: true } : {}) }, () => u.finish(() => this._still())).catch((e) => {
      // nobody goes on for the account: what lies in its bin is said, and comes back with the next „Als Administrator“
      if (e.code === 'account_lost') { this._left(u); this.uploads.delete(id); }
      throw e;
    });
    this.uploads.delete(id);
    this._forget(p);
    return { id: paths.idOf(paths.split(p).name), ...(u.saved ? { stamp: u.saved } : {}), ...(u.tight ? { tight: true } : {}), ...(u.keptRoot ? { root: 1 } : {}), ...(u.special ? { special: 1 } : {}), ...(u.otherGroup ? { group: 1 } : {}) };
  }

  async uploadCancel(id) {
    const s = await this._sftp();
    const u = typeof id === 'string' ? this.uploads.get(id) : null;
    if (!u) throw new SftpError('not_found');
    let by;
    try { by = await this._channelOf(u, s); } catch (e) { if (!['account_lost', 'account_none'].includes(e.code)) throw e; this._left(u); this.uploads.delete(id); return {}; }
    await u.cancel(by.s); // the connection may be another one than it was begun with
    await this._giveBack(u, s);
    this.uploads.delete(id);
    return {};
  }

  /**
   * A download is asked for first → { download: key }, good once and for a minute: the address the browser fetches then
   * holds no path (addresses end up in logs). view: a picture that is shown in the page and not kept: the log says
   * „opened“, and it is VIEW_MAX at most ("too_large").
   */
  async downloadAsk(dir, id, view = false) {
    pathOfId(dir);
    paths.nameOfId(id);
    await this._sftp();
    const now = Date.now();
    for (const [k, t] of this.tickets) if (now >= t.until) this.tickets.delete(k);
    if (this.tickets.size >= 100) throw new SftpError('busy');
    const key = crypto.randomBytes(12).toString('hex');
    this.tickets.set(key, { dir, id, view: view === true, until: now + DOWNLOAD_MS });
    return { download: key };
  }

  /**
   * Folders and several files as one ZIP, made while it is downloaded → { download, name, files, size, left }. Everything
   * is looked at before; left: so many entries can not go in (they are listed in the ZIP). What the person chose may be
   * a link, as with a download; links below it are not followed.
   */
  async zipAsk(dir, ids, { seen, to = null, lang = 'de' } = {}) {
    if (!Array.isArray(ids) || !ids.length || ids.length > ITEMS_MAX || new Set(ids).size !== ids.length) throw new SftpError('invalid');
    if (!Array.isArray(seen) || seen.length !== ids.length || !seen.every((x) => typeof x === 'string')) throw new SftpError('invalid');
    const at = pathOfId(dir);
    const names = ids.map((x) => paths.nameOfId(x));
    if (this.zips >= 2) throw new SftpError('busy'); // looked at and not fetched: each can hold many names
    this.zips++;
    const drop = () => { if (t.on) { t.on = false; clearTimeout(t.timer); this.zips--; } };
    const t = { on: true, drop };
    try {
      const s = await this._sftp();
      await here(s, [at]); // the folder the person saw
      const from = at;
      const entries = [];
      const links = [];
      for (let i = 0; i < names.length; i += TOGETHER) {
        entries.push(...await Promise.all(names.slice(i, i + TOGETHER).map(async (n, j) => {
          const p = paths.join(from, n);
          const gone = (e) => { if (s.closed || e.code !== 'not_found') throw e; return null; };
          const now = await s.lstat(p).catch(gone);
          const real = await s.realpath(p).then((r) => r.raw, gone) || p;
          // a link nobody was shown as one is not what was chosen
          if (now && now.type !== seen[i + j] || seen[i + j] !== 'link' && !real.equals(p)) throw new SftpError('changed');
          return { name: n, path: real };
        })));
      }
      // chosen itself, a link means what it leads to. Among several nobody notices it: as root it is left out and listed, else
      // the log and the answer say where it leads
      for (const e of entries) {
        if (e.path.equals(paths.join(from, e.name))) continue;
        if (this.trash.root && names.length > 1) e.skip = 'link'; else links.push({ name: show(e.name), to: show(e.path) });
      }
      if (this.trash.root && names.length === 1 && links.length) {
        // said before anything is read; what was agreed to is this very place
        const target = Buffer.from(entries[0].path).toString('base64url');
        if (to === null) { drop(); return { ask: { ...links[0], id: target } }; }
        if (to !== target) throw new SftpError('changed');
      }
      const plan = await zip.plan(s, entries, { still: () => this._still() });
      this._still();
      const up = paths.split(from);
      const name = Buffer.concat([names.length === 1 ? names[0] : up ? up.name : Buffer.from('Dateien'), Buffer.from('.zip')]);
      const key = crypto.randomBytes(12).toString('hex');
      Object.assign(t, { zip: plan, lang: lang === 'en' ? 'en' : 'de', name, path: names.length === 1 ? entries[0].path : from, links, count: names.length, until: Date.now() + DOWNLOAD_MS });
      t.timer = setTimeout(() => { this.tickets.delete(key); drop(); }, DOWNLOAD_MS);
      t.timer.unref();
      this.tickets.set(key, t);
      return { download: key, name: show(name), files: plan.files, size: plan.size, left: plan.left.length, ...(links.length ? { links } : {}) };
    } catch (e) { drop(); throw e; }
  }

  async downloadTake(key) {
    const t = this.tickets.get(key);
    this.tickets.delete(key);
    if (!t || Date.now() >= t.until) throw new SftpError('not_found');
    if (!t.zip) return this.download(t.dir, t.id, t.view ? 'open' : 'download');
    try {
      const s = await this._sftp();
      return await this._outgoing('download', t.name, { zip: true, count: t.zip.files, ...(t.count > 1 ? { chosen: t.count } : {}), ...(t.count > 1 && t.links.length ? { links: t.links.slice(0, 20).map((x) => x.to), ...(t.links.length > 20 ? { more_links: t.links.length - 20 } : {}) } : {}) }, async () => {
        const body = zip.pack(s, t.zip, { lang: t.lang, still: () => this._still(), reader: this._readers(s) });
        return { size: 0, path: t.path, body, close: async () => { await body.return(); } };
      });
    } finally { t.drop(); }
  }

  /** For a ZIP: who reads the file `e` of it → Sftp. Asked once for each folder. */
  _readers(s) {
    if (!this.trash.root) return null;
    const of = new Map();
    return async (e) => {
      const { dir } = paths.split(e.src);
      const k = dir.toString('latin1');
      if (!of.has(k)) of.set(k, this._taker(s, dir, { type: 'file' }, false));
      return this._readerOf(await of.get(k), e, s);
    };
  }

  /** → { name, size, body, close } — the end of body (or close) writes the log: whole or broken. */
  async download(dir, id, action = 'download') {
    const name = paths.nameOfId(id);
    const more = {};
    return this._outgoing(action, name, more, async () => {
      const s = await this._sftp();
      const real = (await s.realpath(paths.join(pathOfId(dir), name))).raw; // a link: what it leads to
      const d = await this._reader(s, real);
      if (d.by) more.by = d.by;
      try { return await download(d.s, real); } catch (e) { if (this._lostIn(d)) throw new SftpError('account_lost'); throw e; }
    });
  }

  /** make() → { size (0: not known), path, body, close }; more: goes into the log as well. */
  async _outgoing(action, name, more, make) {
    const free = this._transfer();
    let d;
    try { d = await make(); } catch (e) { free(); throw e; }
    const max = action === 'open' ? VIEW_MAX : Infinity;
    if (d.size > max) { free(); await d.close(); throw new SftpError('too_large'); }
    let size = 0;
    let whole = false;
    let over = false;
    const cut = () => { done().catch(() => {}); };
    // the browser takes nothing more: over, or it would keep the area open as long as its ticket lives
    const stalled = new AbortController();
    const timer = setTimeout(() => { stalled.abort(new SftpError('timeout')); cut(); }, limits.stallDown);
    const done = async () => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      this.signal.removeEventListener('abort', cut);
      free();
      this.audit(action, { path: show(d.path), size, ...more, ...(whole || (d.size && size >= d.size) ? {} : { broken: true }) });
      await d.close();
    };
    // the access ends: the place is free at once, whether the browser reads on or not
    this.signal.addEventListener('abort', cut);
    if (this.ended) { await done(); throw new SftpError('ended'); }
    const signal = AbortSignal.any([this.signal, stalled.signal]);
    const body = (async function* () {
      try { for await (const x of d.body) { if (signal.aborted) throw signal.reason; size += x.length; if (size > max) throw new SftpError('too_large'); timer.refresh(); yield x; } if (signal.aborted) throw signal.reason; whole = true; } finally { await done(); }
    })();
    return { name, size: d.size, body, signal, close: async () => { await body.return(); await done(); } };
  }
}

/**
 * The same area as root, through sudo: its own channel, bin and uploads. It ends with „Beenden“, with the connection
 * and with the area; then every request for it is "root_over" and the password is asked again.
 */
class RootArea extends Workspace {
  constructor(area, sftp, own, names) {
    super({ person: area.person, connect: async () => { throw new SftpError('root_over'); }, account: area.account, write: area.write, system: area.system, replaced: area.replaced, audit: (a, d) => area.audit(a, d.by ? d : { ...d, as: 'root' }) });
    Object.assign(this, { area, sftp, own, names, home: paths.absolute(area.rootHome) });
    this.trash = new Trash(sftp, { home: this.home, root: true, uid: 0, system: this.system, still: () => this._still() });
  }

  /** Said in the log that it began: then its end is said as well, once and with the reason, however it comes. */
  announce() {
    this.told = true;
    this.area.audit('sudo_on', { account: this.account });
    this.sftp.onClosed(() => this.close('root_over', 'closed'));
  }

  /**
   * why: 'finished' („Beenden“) | 'page' (it began anew) | 'closed' (the connection) | why the access ended.
   * waited: a file that was being replaced had its time already (_rootOff).
   */
  close(reason, why = reason, waited = false) {
    if (this.ended) return;
    this.ended = reason;
    this.why = why;
    this.aborter.abort(new SftpError(reason));
    if (this.accounts && waited) this.accounts.end(reason);
    if (waited) this.sftp.close(reason);
    this._end([], () => {
      if (this.accounts) this.accounts.end(reason);
      this.sftp.close(reason);
      if (this.told) this.area.audit('sudo_off', { account: this.account, reason: why });
    });
  }

  _still() {
    if (this.area.ended) throw new SftpError('ended');
    if (this.ended || this.closing || this.sftp.closed) throw new SftpError('root_over');
  }

  /** What root left in the bin when it broke off: the next root of the same area brings it back. */
  _owes(u) { if (!this.area.ended) this.area.owed.push({ target: u.target, old: u.old, part: u.done ? null : u.part, who: u.who || null }); }
  bringBack({ target, old, part, who = null }) {
    const u = Object.assign(new Upload(), { target, old, who, cancelled: true, done: true, leaving: true });
    this.uploads.set(u, u); // the end of root waits for it
    // its part is gone though nobody took it away: it did get the name
    const placed = part ? this._channelOf(u, this.sftp).then((by) => by.s.lstat(part)).then(() => false, (e) => { if (e.code === 'not_found') return true; throw e; }) : Promise.resolve(false);
    return placed.then((is) => { u.placed = is; return this._giveBack(u, this.sftp); }).then(() => { this.uploads.delete(u); }, () => { this._left(u); });
  }

  async _sftp() {
    this._still();
    this.area.lastActive = Date.now();
    return this.sftp;
  }

  /** Would a break while something is replaced here leave it in the bin until somebody becomes root again? */
  async _gapIn(s, dir, trash) { return !canAtOnce(s) || !(await trash.isPrivate(dir)); }

  _name(uid) { return uid == null ? null : show(Buffer.from(this.names.get(uid) || String(uid))); }
  _ownerOf(e) { return { owner: this._name(e.uid) }; }
  /** Whose the folder is; `ask`: somebody else's than root's — then the page asks whose an upload shall be */
  async _owners(s, path) { const a = await s.stat(path); return { owner: this._name(a.uid), ask: a.uid !== 0 }; }

  async _newOwner(s, path, who = 'folder') {
    if (who === 'root') return null;
    if (who === 'account') return this.own;
    if (who !== 'folder') throw new SftpError('invalid');
    const a = await s.stat(path);
    if (a.uid == null || a.gid == null) throw new SftpError('unsupported');
    return a.uid === 0 ? null : { uid: a.uid, gid: a.gid };
  }
}

module.exports = { Workspace, show, numbered, limits, PART_BYTES, _running: running, _RootArea: RootArea };
