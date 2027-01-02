'use strict';

// Storage target "NAS über WebDAV" (kind 'webdav'): Nextcloud, QNAP,
// Synology WebDAV Server, any RFC 4918 server. Basic authentication (use
// https — over http the password travels readable, the UI says so), the
// folders of a key are created with MKCOL on the way, Range for reads,
// MOVE for renames, COPY for copies on the server (since 1.215.0), the free
// space from RFC 4331 quota properties.
//
// Since 1.218.0: through a GateControl route or a VPN peer (`via`, index.js
// webdavDial): `cfg.dial()` names where each connection goes (asked again
// for every request — a gateway failover moves a route); the URL still gives
// the scheme, the path, the Host header and the name the certificate is
// checked against.
//
// config: { url: 'https://nas:5006/drive', username, tlsCa } + dial (index.js, optional)
// secret: { password }

const net = require('../net');
const { StorageError } = require('../errors');
const { slice } = require('../streams');

function create(cfg, secret) {
  const base = new URL(cfg.url.endsWith('/') ? cfg.url : cfg.url + '/');
  const tlsCa = cfg.tlsCa || null;
  const dialOf = typeof cfg.dial === 'function' ? cfg.dial : null;
  const auth = cfg.username ? 'Basic ' + Buffer.from(`${cfg.username}:${secret.password || ''}`, 'utf8').toString('base64') : null;
  const known = new Set(); // collections created / seen in this process

  function urlOf(key, dir) {
    const p = key.split('/').map(encodeURIComponent).join('/');
    return new URL(p + (dir ? '/' : ''), base);
  }

  async function call(method, url, { headers = {}, body = null, idleMs } = {}) {
    const h = Object.assign({}, headers);
    if (auth) h.authorization = auth;
    try {
      const dial = dialOf ? await dialOf() : null;
      return await net.request({ method, url, headers: h, body, tlsCa, idleMs, dial });
    } catch (e) { throw StorageError.from(e); }
  }

  function failure(status, what) {
    const msg = `${what}: HTTP ${status}`;
    if (status === 401) return new StorageError('auth', msg);
    if (status === 403) return new StorageError('denied', msg);
    if (status === 404 || status === 409) return new StorageError('not_found', msg);
    if (status === 412) return new StorageError('exists', msg);
    if (status === 507) return new StorageError('full', msg);
    return new StorageError('failed', msg);
  }

  /** MKCOL every folder of `key` that is not known yet. */
  async function ensureDirs(key) {
    const segs = key.split('/').slice(0, -1);
    for (let i = 1; i <= segs.length; i++) {
      const dir = segs.slice(0, i).join('/');
      if (known.has(dir)) continue;
      const res = await call('MKCOL', urlOf(dir, true));
      await net.drain(res.stream);
      // 201 created; 405 exists already; some servers answer 301 for an existing collection
      if (res.status !== 201 && res.status !== 405 && res.status !== 301) throw failure(res.status, 'create folder');
      known.add(dir);
    }
  }

  async function put(key, source) {
    await ensureDirs(key);
    const res = await call('PUT', urlOf(key), { headers: { 'content-length': String(source.length), 'content-type': 'application/octet-stream' }, body: source.open(0, source.length - 1) });
    await net.drain(res.stream);
    if (res.status !== 201 && res.status !== 204 && res.status !== 200) throw failure(res.status, 'upload');
  }

  async function get(key, range) {
    const res = await call('GET', urlOf(key), { headers: range ? { range: `bytes=${range.start}-${range.end}` } : {} });
    if (res.status !== 200 && res.status !== 206) { await net.drain(res.stream); throw failure(res.status, 'download'); }
    return range && res.status === 200 ? slice(res.stream, range.start, range.end) : res.stream;
  }

  async function head(key) {
    const res = await call('HEAD', urlOf(key), { headers: { 'cache-control': 'no-cache' } });
    await net.drain(res.stream);
    if (res.status === 404) return null;
    if (res.status !== 200) throw failure(res.status, 'head');
    return { size: Number(res.headers['content-length']), mtime: Date.parse(res.headers['last-modified']) || null };
  }

  async function remove(key) {
    const res = await call('DELETE', urlOf(key));
    await net.drain(res.stream);
    if (res.status === 404) return false;
    if (res.status !== 204 && res.status !== 200) throw failure(res.status, 'delete');
    return true;
  }

  async function move(from, to) {
    await ensureDirs(to);
    const res = await call('MOVE', urlOf(from), { headers: { destination: urlOf(to).href, overwrite: 'F' } });
    await net.drain(res.stream);
    if (res.status !== 201 && res.status !== 204) throw failure(res.status, 'move');
  }

  /** The folder `from` under another name; never over something that is there (`exists`). */
  async function moveFolder(from, to) {
    await ensureDirs(to);
    const res = await call('MOVE', urlOf(from, true), { headers: { destination: urlOf(to, true).href, overwrite: 'F', depth: 'infinity' }, idleMs: 10 * 60 * 1000 });
    await net.drain(res.stream);
    known.clear(); // its folders are not there any more
    if (res.status !== 201 && res.status !== 204) throw failure(res.status, 'move');
  }

  /** Copy on the server (COPY, Depth 0); never over an existing object (Overwrite: F → `exists`). */
  async function copy(from, to) {
    await ensureDirs(to);
    const res = await call('COPY', urlOf(from), { headers: { destination: urlOf(to).href, overwrite: 'F', depth: '0' }, idleMs: 10 * 60 * 1000 });
    await net.drain(res.stream);
    if (res.status !== 201 && res.status !== 204) throw failure(res.status, 'copy');
  }

  const PROPS = Buffer.from('<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>');
  const tag = (name) => new RegExp(`<(?:[A-Za-z0-9]+:)?${name}\\b[^>]*>([\\s\\S]*?)</(?:[A-Za-z0-9]+:)?${name}>`);
  const RESPONSE_RE = /<(?:[A-Za-z0-9]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9]+:)?response>/g;
  const COLLECTION_RE = /<(?:[A-Za-z0-9]+:)?collection\b/;
  const HREF_RE = tag('href');
  const LEN_RE = tag('getcontentlength');
  const MOD_RE = tag('getlastmodified');
  const MAX_LIST = 1000000;

  /**
   * Every file below `prefix` → [{ key, size, mtime }] (PROPFIND Depth 1 per
   * folder — many servers refuse Depth infinity). [] with `none` when the folder is missing. An answer that is not whole is an error, never
   * a list: what a list does not name counts as not there.
   * max, within (ms): then it stops and `more` of the list says so — only to show how many there are (plugins/mediaFound.js), never to compare.
   */
  function whole(xml) {
    let end = xml.slice(-4000).trimEnd();
    while (end.endsWith('-->') && end.includes('<!--')) end = end.slice(0, end.lastIndexOf('<!--')).trimEnd();
    return /<\/(?:[\w.-]+:)?multistatus>$/i.test(end);
  }
  const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  const unescapeXml = (t) => t.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|lt|gt|quot|apos));/gi, (m, d, h, n) => (n ? NAMED[n.toLowerCase()] : String.fromCodePoint(d ? Number(d) : parseInt(h, 16))));
  /** The path an href names. Some servers leave %, # and ? in a name as they are. */
  function pathOf(href) {
    const t = href.trim();
    if (t.includes('<')) throw new StorageError('protocol', 'the list has a name that cannot be read');
    try {
      return decodeURIComponent(new URL(unescapeXml(t).replace(/%(?![0-9a-f]{2})/gi, '%25').replace(/#/g, '%23').replace(/\?/g, '%3F'), base).pathname).replace(/\/{2,}/g, '/');
    } catch { throw new StorageError('protocol', 'the list has a name that cannot be read'); } // no reason to leave the file out
  }

  async function list(prefix, { max = Infinity, within = Infinity } = {}) {
    const out = [];
    const end = Date.now() + within;
    const basePath = decodeURIComponent(base.pathname);
    const start = String(prefix || '').replace(/^\/+|\/+$/g, '');
    const queue = [start];
    const rootThere = async () => {
      const res = await call('PROPFIND', base, { headers: { depth: '0', 'content-type': 'application/xml' }, body: PROPS });
      await net.drain(res.stream);
      if (res.status !== 207) throw failure(res.status, 'list');
    };
    while (queue.length) {
      if (out.length >= max || Date.now() > end) { out.more = true; break; }
      const dir = queue.shift();
      const res = await call('PROPFIND', dir ? urlOf(dir, true) : base, { headers: { depth: '1', 'content-type': 'application/xml' }, body: PROPS });
      const xml = (await net.readBody(res.stream, 64 * 1024 * 1024)).toString('utf8');
      if (res.status === 404) { if (dir === start) { await rootThere(); out.none = true; } continue; }
      if (res.status !== 207) throw failure(res.status, 'list');
      if (!whole(xml)) throw new StorageError('protocol', 'the list ends early');
      let below = 0;
      for (const m of xml.matchAll(RESPONSE_RE)) {
        const block = m[1];
        const href = HREF_RE.exec(block);
        if (!href) throw new StorageError('protocol', 'the list has an entry without a name');
        const p = pathOf(href[1]);
        if (!`${p}/`.startsWith(basePath)) continue;
        below++;
        const rel = p.slice(basePath.length).replace(/\/+$/, '');
        if (!rel || rel === dir) continue;
        if (COLLECTION_RE.test(block)) { queue.push(rel); continue; }
        const len = LEN_RE.exec(block);
        const mod = MOD_RE.exec(block);
        out.push({ key: rel, size: len ? Number(len[1].trim()) : 0, mtime: mod ? Date.parse(mod[1].trim()) || null : null });
        if (out.length > MAX_LIST) throw new StorageError('protocol', 'too many files');
      }
      // (the folder itself is always one of them)
      if (!below) throw new StorageError('protocol', 'the list names another place');
    }
    return out;
  }

  async function space() {
    const body = Buffer.from('<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:quota-available-bytes/><d:quota-used-bytes/></d:prop></d:propfind>');
    try {
      const res = await call('PROPFIND', base, { headers: { depth: '0', 'content-type': 'application/xml' }, body });
      const xml = (await net.readBody(res.stream, 256 * 1024)).toString('utf8');
      if (res.status !== 207) return { free: null, total: null };
      const num = (tag) => { const m = new RegExp(`<(?:[A-Za-z0-9]+:)?${tag}[^>]*>\\s*(-?\\d+)\\s*<`).exec(xml); return m ? Number(m[1]) : null; };
      const free = num('quota-available-bytes');
      const used = num('quota-used-bytes');
      return { free: free != null && free >= 0 ? free : null, total: free != null && free >= 0 && used != null ? free + used : null };
    } catch { return { free: null, total: null }; }
  }

  /** The base folder exists (else created level by level — levels above it the server may refuse, that is fine). */
  async function prepare() {
    const probe = async (u) => { const r = await call('PROPFIND', u, { headers: { depth: '0' } }); await net.drain(r.stream); return r.status; };
    let st = await probe(base);
    if (st === 404) {
      const segs = base.pathname.split('/').filter(Boolean);
      for (let i = 1; i <= segs.length; i++) {
        const u = new URL('/' + segs.slice(0, i).join('/') + '/', base);
        const r = await call('MKCOL', u);
        await net.drain(r.stream);
      }
      st = await probe(base);
    }
    if (st !== 207) throw failure(st, 'folder');
  }

  /** After a `tls` failure: the certificate the server presents, the same way (net.inspectTls). */
  async function inspectTls() {
    if (base.protocol !== 'https:') return null;
    return net.inspectTls({ url: base, tlsCa, dial: dialOf ? await dialOf() : null });
  }

  return { kind: 'webdav', ranges: true, files: true, put, get, head, remove, move, moveFolder, copy, list, space, prepare, inspectTls };
}

module.exports = { create };
