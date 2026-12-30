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
//   audit(action, details)   every action with path and size, never contents
// and calls close(reason) when the access ends: every transfer ends at once (`signal`), nothing connects again.

const crypto = require('node:crypto');
const paths = require('./paths');
const folder = require('./folder');
const { openPlain, openRoot } = require('./open');
const tries = require('./tries');
const owners = require('./owners');
const { Trash } = require('./trash');
const { Upload, download } = require('./transfer');
const { SftpError } = require('./sftp');

const PART_BYTES = 8 * 1024 * 1024;
const TRANSFERS_MAX = 2; // per person, over all their open file areas
const UPLOADS_MAX = 50; // begun and not finished
const ITEMS_MAX = 1000; // in one request
const DOWNLOAD_MS = 60000;
const running = new Map(); // person → transfers under way

/**
 * A name of the device to show: control characters and those that turn the writing direction become „�“ — a name must
 * not look like another one (photo<turn>gpj.exe) nor break a line of the log.
 */
function show(raw) {
  // eslint-disable-next-line no-control-regex
  return raw.toString('utf8').replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, '\ufffd');
}
function pathOfId(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{2,5500}$/.test(id)) throw new SftpError('invalid');
  return paths.absolute(Buffer.from(id, 'base64url'));
}

class Workspace {
  constructor({ person, connect, target = '', login = null, account = null, startIn = null, write = false, sudo = false, rootHome = '/root', system = [], audit = () => {} }) {
    Object.assign(this, { person, connect, target, login, account, startIn, write, sudo, rootHome, system, audit }); // system: paths.danger
    this.root = null; // the RootArea, while the person works as administrator
    this.rising = false;
    this.transfers = 0; // under way, those of root included
    this.aborter = new AbortController();
    this.asksSudo = false; // sudo said it wants a password: not tried without one again (some count that as a wrong login)
    this.client = null;
    this.sftp = null;
    this.trash = null;
    this.home = null;
    this.opening = null;
    this.uploads = new Map(); // id → Upload
    this.tickets = new Map(); // key of a download → { dir, id, until }
    this.ended = null; // the reason, once the access is over
    this.lastActive = Date.now();
  }

  get signal() { return this.aborter.signal; }

  /** The access is over: transfers break off now. */
  close(reason = 'closed') {
    if (this.ended) return;
    this.ended = reason;
    if (this.root) this.root.close('ended');
    if (this.sftp) this.sftp.close('ended');
    this.aborter.abort(new SftpError('ended'));
    if (this.client) { try { this.client.end(); } catch { /* closed */ } }
    this.uploads.clear();
  }

  /** The SFTP connection, opened when needed — again after it was lost. */
  async _sftp() {
    if (this.ended) throw new SftpError('ended');
    this.lastActive = Date.now();
    if (this.sftp && !this.sftp.closed) return this.sftp;
    if (!this.opening) this.opening = this._open().finally(() => { this.opening = null; });
    return this.opening;
  }

  async _open() {
    if (this.client) { try { this.client.end(); } catch { /* closed */ } }
    const client = await this.connect();
    client.on('error', () => {}); // its end shows in the SFTP client
    this.client = client;
    if (this.ended) { client.end(); throw new SftpError('ended'); }
    // small packets at once: without it an upload waits 40 ms per block
    if (typeof client.setNoDelay === 'function') client.setNoDelay(true);
    const sftp = await openPlain(client);
    const home = (await sftp.realpath('.')).raw;
    if (this.ended) { sftp.close('ended'); throw new SftpError('ended'); }
    this.home = home;
    this.trash = new Trash(sftp, { home, system: this.system });
    this.sftp = sftp;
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
    await this.rootOff();
    const s = await this._sftp();
    let dir = this.home;
    if (this.startIn) {
      try {
        const p = await this.startIn(this.client);
        if (p && (await s.stat(paths.absolute(p))).type === 'dir') dir = paths.absolute(p);
      } catch { if (s.closed) throw s.closed; /* the home then */ }
    }
    return { dir: paths.idOf(dir), home: paths.idOf(this.home), write: this.write, account: this.account,
      sudo: this.sudo && (await s.stat(this.home)).uid !== 0 }; // who is root already needs no sudo
  }

  // ─── „Als Administrator“ ───

  /**
   * A second channel through sudo on the same connection; without a password only when sudo wants none. Errors: those
   * of openRoot, "password_wrong" with err.left (tries that remain), "sudo_wait" with err.wait (minutes).
   */
  async rootOn(password = null) {
    if (!this.sudo) throw new SftpError('sudo_off');
    if (this.rising) throw new SftpError('busy');
    this.rising = true;
    try {
      await this._sftp();
      await this._rootOff();
      if (password != null) {
        const t = tries.take(this.person, this.target, this.login);
        if (!t.ok) throw Object.assign(new SftpError('sudo_wait'), { wait: Math.ceil(t.waitMs / 60000) });
        try { this.root = await this._rise(password); } catch (e) {
          // once it was sent, the device may have counted it, whatever came after
          if (!e.sent) tries.giveBack(this.person, this.target, this.login);
          if (e.code === 'password_wrong') { this.audit('sudo_refused', { account: this.account }); e.left = t.left; }
          throw e;
        }
        tries.right(this.person, this.target, this.login);
      } else {
        if (this.asksSudo) throw new SftpError('password_needed');
        try { this.root = await this._rise(null); } catch (e) { if (e.code === 'password_needed') this.asksSudo = true; throw e; }
      }
      if (this.ended) { this.root.close('ended'); throw new SftpError('ended'); }
      this.audit('sudo_on', { account: this.account });
      return {};
    } finally { this.rising = false; }
  }

  async _rise(password) {
    const { sftp } = await openRoot(this.client, { password });
    try {
      const own = await this.sftp.stat(this.home);
      return new RootArea(this, sftp, { uid: own.uid, gid: own.gid }, await owners.names(sftp));
    } catch (e) { sftp.close(); throw e; }
  }

  async _rootOff() {
    const r = this.root;
    this.root = null;
    if (!r) return;
    if (!r.sftp.closed) await Promise.all([...r.uploads.values()].map((u) => u.cancel().catch(() => {})));
    r.close('root_over');
    this.audit('sudo_off', { account: this.account });
  }

  /** Back to the account: uploads that are not finished go. */
  async rootOff() { await this._rootOff(); return {}; }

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
    const r = await folder.read(s, pathOfId(dir));
    const crumbs = [];
    for (let at = r.path; at;) {
      const up = paths.split(at);
      crumbs.unshift({ dir: paths.idOf(at), name: up ? show(up.name) : '/' });
      at = up && up.dir;
    }
    return {
      dir: paths.idOf(r.path), crumbs, more: r.more, ...await this._owners(s, r.path),
      free: r.space ? r.space.free : null, total: r.space ? r.space.total : null, readOnly: !!(r.space && r.space.readOnly),
      entries: r.entries.map((e) => ({
        id: e.id, name: show(Buffer.from(e.id, 'base64url')), type: e.type, size: e.size == null ? null : e.size, mtime: e.mtime == null ? null : e.mtime, hidden: e.name.startsWith('.'), ...this._ownerOf(e),
        ...(e.link ? { link: { target: e.link.target == null ? null : show(Buffer.from(e.link.target)), type: e.link.type } } : {}),
      })),
    };
  }

  // only the RootArea has something to say here
  async _owners() { return {}; }
  _ownerOf() { return {}; }
  /** The owner of something new → { uid, gid } | null (whoever makes it) */
  async _newOwner() { return null; }

  async mkdir(dir, name) {
    this._writing();
    const s = await this._sftp();
    const at = (await s.realpath(pathOfId(dir))).raw;
    const p = await folder.create(s, at, name, { owner: await this._newOwner(s, at, 'folder'), trash: this.trash });
    this.audit('mkdir', { path: show(p) });
    return { id: paths.idOf(paths.split(p).name) };
  }

  /** The folders of an uploaded folder, one inside the other; the ones that are there are used → { dir } */
  async folders(dir, names, owner) {
    this._writing();
    if (!Array.isArray(names) || !names.length || names.length > 64) throw new SftpError('invalid');
    names.forEach((n) => paths.name(n)); // all of them before the first is made
    const s = await this._sftp();
    let at = (await s.realpath(pathOfId(dir))).raw;
    const own = await this._newOwner(s, at, owner);
    for (const n of names) {
      const p = paths.join(at, n);
      const a = await s.lstat(p).catch((e) => { if (e.code === 'not_found') return null; throw e; });
      // a link to a folder is not followed: the files would land somewhere else than shown
      if (a && a.type !== 'dir') throw new SftpError('exists');
      if (!a) { await folder.create(s, at, n, { owner: own, trash: this.trash }); this.audit('mkdir', { path: show(p) }); }
      at = p;
    }
    return { dir: paths.idOf(at) };
  }

  /** "system": only with its name of now in `confirm` */
  async rename(dir, id, name, confirm = null) {
    this._writing();
    const s = await this._sftp();
    const from = paths.join(pathOfId(dir), paths.nameOfId(id));
    const to = await folder.rename(s, from, name, { system: confirm === paths.nameOfId(id).toString('utf8'), also: this.system });
    this.audit('rename', { path: show(from), to: show(to) });
    return { id: paths.idOf(paths.split(to).name) };
  }

  /** One request over several entries: what goes wrong with one does not stop the others. */
  async _each(s, ids, fn, read = paths.nameOfId) {
    if (!Array.isArray(ids) || !ids.length || ids.length > ITEMS_MAX) throw new SftpError('invalid');
    const out = { done: [], failed: [] };
    for (const id of ids) {
      try { await fn(read(id)); out.done.push(id); } catch (e) {
        if (s.closed || this.ended || !(e instanceof SftpError)) throw e;
        out.failed.push({ id, code: e.code });
      }
    }
    return out;
  }

  /**
   * Into the bin, or for good (`forever`) → { done: [id], failed: [{ id, code }] }. "no_trash": this one has no bin,
   * the page asks whether to delete it for good. A system folder goes only alone and with its name in `confirm`.
   */
  async remove(dir, ids, { forever = false, confirm = null } = {}) {
    this._writing();
    const s = await this._sftp();
    const at = pathOfId(dir);
    return this._each(s, ids, async (name) => {
      const p = await paths.real(s, paths.join(at, name));
      const system = ids.length === 1 && confirm === name.toString('utf8');
      const a = await s.lstat(p);
      if (forever) await this.trash.deleteForever(p, { system }); else await this.trash.put(p, { system });
      this.audit(forever ? 'delete' : 'trash', { path: show(p), ...(a.type === 'file' ? { size: a.size } : { type: a.type }) });
    });
  }

  // ─── the bin of the file system a folder is on ───

  async _bin(s, dir) { return this.trash.binOf((await s.realpath(pathOfId(dir))).raw); }

  /** Does what is deleted here go into a bin? The page says it before. */
  async hasBin(dir) {
    this._writing();
    const s = await this._sftp();
    return { bin: !!(await this.trash.workplace((await s.realpath(pathOfId(dir))).raw)) };
  }

  async bin(dir) {
    const s = await this._sftp();
    const { items, more } = await this.trash.list(await this._bin(s, dir));
    return { more, items: items.map((i) => ({ id: i.id, name: show(i.name), from: i.path ? show(paths.split(i.path).dir) : null, at: i.at, own: i.own, type: i.type, size: i.type === 'file' ? i.size : null })) };
  }

  /** what: 'restore' | 'remove' (ids) | 'empty' */
  async binDo(dir, what, ids) {
    this._writing();
    const s = await this._sftp();
    const bin = await this._bin(s, dir);
    if (what === 'empty') {
      const { removed: count, failed } = await this.trash.empty(bin);
      this.audit('trash_empty', { path: show(bin), count });
      return { count, failed };
    }
    if (what === 'restore') return this._each(s, ids, async (i) => { this.audit('restore', { path: show(await this.trash.restore(bin, i)) }); }, String);
    if (what === 'remove') return this._each(s, ids, async (i) => { await this.trash.remove(bin, i); this.audit('trash_remove', { path: show(paths.join(paths.join(bin, 'files'), paths.nameOfId(i.split('.')[0]))) }); }, String);
    throw new SftpError('invalid');
  }

  /** Entries older than 30 days go, once per opened area; what goes wrong here disturbs nobody. */
  async sweep(dir) {
    if (!this.write || this.swept) return;
    this.swept = true;
    try {
      const bin = await this._bin(await this._sftp(), dir);
      const count = await this.trash.sweep(bin);
      if (count) this.audit('trash_sweep', { path: show(bin), count });
    } catch { /* next time */ }
  }

  // ─── transfers ───

  /**
   * taken: 'ask' ("exists") | 'both' („name (2)“) | 'replace' (the old one into the bin) → { upload, part, name }.
   * owner, as administrator: 'folder' (whose the folder is) | 'root' | 'account'; one that is replaced keeps its own.
   */
  async uploadStart(dir, name, size, taken = 'ask', owner = 'folder') {
    this._writing();
    if (this.uploads.size >= UPLOADS_MAX) throw new SftpError('busy');
    const s = await this._sftp();
    const d = (await s.realpath(pathOfId(dir))).raw;
    const own = await this._newOwner(s, d, owner);
    let u = null;
    for (let n = 1; !u; n++) {
      try { u = await Upload.start(s, { dir: d, name: n === 1 ? name : numbered(name, n), size, replace: taken === 'replace', owner: own, trash: this.trash }); } catch (e) {
        if (taken !== 'both' || (e.code !== 'exists' && e.code !== 'is_folder') || n >= 99) throw e;
      }
    }
    if (this.ended) throw new SftpError('ended');
    this.uploads.set(u.id, u);
    return { upload: u.id, part: PART_BYTES, name: show(paths.split(u.target).name) };
  }

  /** The upload on the connection of now. */
  async _upload(id) {
    const s = await this._sftp();
    const u = typeof id === 'string' ? this.uploads.get(id) : null;
    if (!u) throw new SftpError('not_found');
    if (u.sftp !== s) await u.attach(s, this.trash);
    return u;
  }

  async uploadPart(id, at, source) {
    this._writing();
    const free = this._transfer();
    try {
      const u = await this._upload(id);
      let left = PART_BYTES;
      const limited = (async function* () { for await (const d of source) { left -= d.length; if (left < 0) throw new SftpError('too_large'); yield d; } })();
      return { at: await u.append(at, limited) };
    } finally { free(); }
  }

  async uploadFinish(id) {
    this._writing();
    const u = await this._upload(id);
    const p = await u.finish();
    this.uploads.delete(id);
    this.audit('upload', { path: show(p), size: u.size, ...(u.replace ? { replaced: true } : {}) });
    return { id: paths.idOf(paths.split(p).name) };
  }

  async uploadCancel(id) {
    const u = await this._upload(id);
    this.uploads.delete(id);
    await u.cancel();
    return {};
  }

  /**
   * A download is asked for first → { download: key }, good once and for a minute: the address the browser fetches then
   * holds no path (addresses end up in logs).
   */
  async downloadAsk(dir, id) {
    pathOfId(dir);
    paths.nameOfId(id);
    await this._sftp();
    const now = Date.now();
    for (const [k, t] of this.tickets) if (now >= t.until) this.tickets.delete(k);
    if (this.tickets.size >= 100) throw new SftpError('busy');
    const key = crypto.randomBytes(12).toString('hex');
    this.tickets.set(key, { dir, id, until: now + DOWNLOAD_MS });
    return { download: key };
  }

  async downloadTake(key) {
    const t = this.tickets.get(key);
    this.tickets.delete(key);
    if (!t || Date.now() >= t.until) throw new SftpError('not_found');
    return this.download(t.dir, t.id);
  }

  /** → { name, size, body, close } — the end of body (or close) writes the log: whole or broken. */
  async download(dir, id) {
    const name = paths.nameOfId(id);
    const free = this._transfer();
    let d;
    try { d = await download(await this._sftp(), paths.join(pathOfId(dir), name)); } catch (e) { free(); throw e; }
    let size = 0;
    let whole = false;
    let over = false;
    const done = async () => {
      if (over) return;
      over = true;
      free();
      this.audit('download', { path: show(d.path), size, ...(whole || (d.size && size >= d.size) ? {} : { broken: true }) });
      await d.close();
    };
    const body = (async function* () {
      try { for await (const x of d.body) { size += x.length; yield x; } whole = true; } finally { await done(); }
    })();
    return { name, size: d.size, body, close: async () => { await body.return(); await done(); } };
  }
}

/**
 * The same area as root, through sudo: its own channel, bin and uploads. It ends with „Beenden“, with the connection
 * and with the area; then every request for it is "root_over" and the password is asked again.
 */
class RootArea extends Workspace {
  constructor(area, sftp, own, names) {
    super({ person: area.person, connect: null, account: area.account, write: area.write, system: area.system, audit: (a, d) => area.audit(a, { ...d, as: 'root' }) });
    Object.assign(this, { area, sftp, own, names, home: paths.absolute(area.rootHome) });
    this.trash = new Trash(sftp, { home: this.home, root: true, system: this.system });
  }

  close(reason) {
    if (this.ended) return;
    this.ended = reason;
    this.sftp.close(reason);
    this.aborter.abort(new SftpError(reason));
    this.uploads.clear();
  }

  async _sftp() {
    if (this.area.ended) throw new SftpError('ended');
    if (this.ended || this.sftp.closed) throw new SftpError('root_over');
    this.area.lastActive = Date.now();
    return this.sftp;
  }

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

module.exports = { Workspace, show, numbered, PART_BYTES, _running: running, _RootArea: RootArea };
