'use strict';

// One open file area (docs/feature-ssh-files.md): the connection to the device and what a person can do in it, in the
// words of the page (routes/remoteFiles.js) — paths and names as base64url, results as plain JSON.
//
// It knows nothing of tickets and rights. Whoever makes it (the ticket kind „files“) decides
//   connect()        → a connected ssh2 client, host key checked (term.js connectSsh)
//   startIn(client)  → where to begin (cwd.js) or null
//   account          the name of the account on the device, to show
//   write            false: „Nur lesen“
//   audit(action, details)   every action with path and size, never contents
// and calls close(reason) when the access ends: every transfer ends at once, nothing connects again.

const paths = require('./paths');
const folder = require('./folder');
const { openPlain } = require('./open');
const { Trash } = require('./trash');
const { Upload, download } = require('./transfer');
const { SftpError } = require('./sftp');

const PART_BYTES = 8 * 1024 * 1024;
const TRANSFERS_MAX = 2; // per person, over all their open file areas
const UPLOADS_MAX = 50; // begun and not finished
const ITEMS_MAX = 1000; // in one request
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
  constructor({ person, connect, account = null, startIn = null, write = false, system = [], audit = () => {} }) {
    Object.assign(this, { person, connect, account, startIn, write, system, audit }); // system: paths.danger
    this.client = null;
    this.sftp = null;
    this.trash = null;
    this.home = null;
    this.opening = null;
    this.uploads = new Map(); // id → Upload
    this.ended = null; // the reason, once the access is over
    this.lastActive = Date.now();
  }

  /** The access is over: transfers break off now. */
  close(reason = 'closed') {
    if (this.ended) return;
    this.ended = reason;
    if (this.sftp) this.sftp.close('ended');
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
    let on = true;
    return () => {
      if (!on) return;
      on = false;
      const m = running.get(this.person) - 1;
      if (m > 0) running.set(this.person, m); else running.delete(this.person);
    };
  }

  /** Where to begin → { dir, home, write, account } */
  async start() {
    const s = await this._sftp();
    let dir = this.home;
    if (this.startIn) {
      try {
        const p = await this.startIn(this.client);
        if (p && (await s.stat(paths.absolute(p))).type === 'dir') dir = paths.absolute(p);
      } catch { if (s.closed) throw s.closed; /* the home then */ }
    }
    return { dir: paths.idOf(dir), home: paths.idOf(this.home), write: this.write, account: this.account };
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
      dir: paths.idOf(r.path), crumbs, more: r.more,
      free: r.space ? r.space.free : null, total: r.space ? r.space.total : null, readOnly: !!(r.space && r.space.readOnly),
      entries: r.entries.map((e) => ({
        id: e.id, name: show(Buffer.from(e.id, 'base64url')), type: e.type, size: e.size == null ? null : e.size, mtime: e.mtime == null ? null : e.mtime, hidden: e.name.startsWith('.'),
        ...(e.link ? { link: { target: e.link.target == null ? null : show(Buffer.from(e.link.target)), type: e.link.type } } : {}),
      })),
    };
  }

  async mkdir(dir, name) {
    this._writing();
    const p = await folder.create(await this._sftp(), pathOfId(dir), name);
    this.audit('mkdir', { path: show(p) });
    return { id: paths.idOf(paths.split(p).name) };
  }

  /** The folders of an uploaded folder, one inside the other; the ones that are there are used → { dir } */
  async folders(dir, names) {
    this._writing();
    if (!Array.isArray(names) || !names.length || names.length > 64) throw new SftpError('invalid');
    names.forEach((n) => paths.name(n)); // all of them before the first is made
    const s = await this._sftp();
    let at = (await s.realpath(pathOfId(dir))).raw;
    for (const n of names) {
      const p = paths.join(at, n);
      const a = await s.lstat(p).catch((e) => { if (e.code === 'not_found') return null; throw e; });
      // a link to a folder is not followed: the files would land somewhere else than shown
      if (a && a.type !== 'dir') throw new SftpError('exists');
      if (!a) { await folder.create(s, at, n); this.audit('mkdir', { path: show(p) }); }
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

  /** taken: 'ask' ("exists") | 'both' („name (2)“) | 'replace' (the old one into the bin) → { upload, part, name } */
  async uploadStart(dir, name, size, taken = 'ask') {
    this._writing();
    if (this.uploads.size >= UPLOADS_MAX) throw new SftpError('busy');
    const s = await this._sftp();
    const d = pathOfId(dir);
    let u = null;
    for (let n = 1; !u; n++) {
      try { u = await Upload.start(s, { dir: d, name: n === 1 ? name : numbered(name, n), size, replace: taken === 'replace', trash: this.trash }); } catch (e) {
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
    } finally { free(); this.lastActive = Date.now(); }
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
      this.lastActive = Date.now();
      this.audit('download', { path: show(d.path), size, ...(whole || (d.size && size >= d.size) ? {} : { broken: true }) });
      await d.close();
    };
    const body = (async function* () {
      try { for await (const x of d.body) { size += x.length; yield x; } whole = true; } finally { await done(); }
    })();
    return { name, size: d.size, body, close: async () => { await body.return(); await done(); } };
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

module.exports = { Workspace, show, numbered, PART_BYTES, _running: running };
