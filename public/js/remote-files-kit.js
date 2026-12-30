/* The file area of an SSH session without the page: sizes, order, errors, what a drop contains (docs/feature-ssh-files.md).
   Used by remote-files.js and by tests/remote_files_kit.test.js. */
(function (root, make) {
  if (typeof module === 'object' && module.exports) module.exports = make(); else root.GCFilesKit = make();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /** 1536 → „1,5 KB“ (in steps of 1024, as the terminal counts) */
  function size(n, lang) {
    if (typeof n !== 'number' || !(n >= 0)) return '';
    var u = ['B', 'KB', 'MB', 'GB', 'TB'];
    var i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return n.toLocaleString(lang, { maximumFractionDigits: i && n < 100 ? 1 : 0 }) + ' ' + u[i];
  }

  /** Seconds since 1970 → today the time, this year day and month, else with the year. */
  function when(sec, lang, now) {
    if (typeof sec !== 'number' || !sec) return '';
    var d = new Date(sec * 1000);
    var n = new Date(now == null ? Date.now() : now);
    if (d.toDateString() === n.toDateString()) return d.toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' });
    return d.toLocaleDateString(lang, d.getFullYear() === n.getFullYear() ? { day: '2-digit', month: '2-digit' } : { day: '2-digit', month: '2-digit', year: 'numeric' });
  }

  /** A folder, or a link to one. */
  function isFolder(e) { return e.type === 'dir' || (e.type === 'link' && !!e.link && e.link.type === 'dir'); }
  function isFile(e) { return e.type === 'file' || (e.type === 'link' && !!e.link && e.link.type === 'file'); }

  /** Folders first; by: name | mtime | size | owner, desc: turned round. Always a new list. */
  function sort(list, by, desc, lang) {
    var c = new Intl.Collator(lang, { numeric: true, sensitivity: 'base' });
    return list.slice().sort(function (a, b) {
      var f = (isFolder(b) ? 1 : 0) - (isFolder(a) ? 1 : 0);
      if (f) return f;
      var d = 0;
      if (by === 'size') d = (a.size || 0) - (b.size || 0);
      if (by === 'owner') d = c.compare(a.owner || '', b.owner || '');
      if (by === 'mtime') d = (a.mtime || 0) - (b.mtime || 0);
      if (!d) d = c.compare(a.name, b.name);
      return desc ? -d : d;
    });
  }

  /** folder | link | image | archive | text | file | other */
  function kind(e) {
    if (isFolder(e)) return 'folder';
    if (e.type === 'link' && !isFile(e)) return 'link';
    if (!isFile(e)) return 'other';
    var x = /\.([A-Za-z0-9]{1,8})$/.exec(e.name);
    x = x ? x[1].toLowerCase() : '';
    if (/^(png|jpe?g|gif|webp|avif|svg|heic|bmp|ico)$/.test(x)) return 'image';
    if (/^(zip|tar|gz|tgz|bz2|xz|zst|7z|rar|deb|rpm)$/.test(x)) return 'archive';
    if (/^(txt|md|log|conf|cfg|ini|ya?ml|json|csv|sh|env)$/.test(x)) return 'text';
    return 'file';
  }

  /** Can this be a name on the device? → null | 'empty' | 'slash' | 'dots' | 'long' */
  function nameFault(v) {
    if (!v || !v.trim()) return 'empty';
    if (v.indexOf('/') >= 0 || v.indexOf('\0') >= 0) return 'slash';
    if (v === '.' || v === '..') return 'dots';
    return new TextEncoder().encode(v).length > 255 ? 'long' : null;
  }

  // the codes the page has a sentence for (texts err_<code>)
  var KNOWN = ['exists', 'too_large', 'not_found', 'not_file', 'denied', 'read_only', 'system', 'in_trash', 'mounted', 'moved', 'no_trash', 'no_space', 'busy', 'no_sftp', 'ended', 'timeout', 'closed', 'auth_failed', 'unreachable',
    'host_key_mismatch', 'host_key_unpinned', 'invalid', 'offline', 'areas', 'sudo_off', 'sudo_wait', 'second_factor', 'account_locked', 'no_sudo', 'sudo_limited', 'sudo_tty', 'sudo_missing', 'root_over'];
  var SAME = { protocol: 'closed', short: 'closed', key_unreadable: 'auth_failed', credential_unreadable: 'auth_failed', credential_not_found: 'auth_failed', credential_required: 'auth_failed', is_folder: 'exists' };
  function errorKey(code) {
    var c = Object.prototype.hasOwnProperty.call(SAME, code) ? SAME[code] : code;
    return KNOWN.indexOf(c) >= 0 ? 'err_' + c : 'err_other';
  }
  /** Is it worth sending the same part of an upload again? */
  function again(code) { return ['offline', 'timeout', 'closed', 'protocol', 'unreachable', 'source', 'busy'].indexOf(code) >= 0; }
  /** Milliseconds before try `n` (0, 1, …); null: give up (after about 5 minutes). */
  function backoff(n) { return n < 14 ? Math.min(30000, 1000 * Math.pow(2, n)) : null; }

  /** Files of an <input> → [{ file, folders: ['a', 'b'] }] — folders from webkitRelativePath. */
  function fromInput(files) {
    return Array.prototype.map.call(files, function (f) {
      var p = String(f.webkitRelativePath || '').split('/').filter(Boolean);
      return { file: f, folders: p.slice(0, -1) };
    });
  }

  /** What was dropped → Promise of [{ file, folders }], an empty folder as { file: null, folders }. */
  function fromDrop(dt) {
    var out = [];
    var items = Array.prototype.slice.call(dt.items || []);
    // the entries at once: after the first pause the browser empties the list
    var entries = items.map(function (i) { return i.kind === 'file' && i.webkitGetAsEntry ? i.webkitGetAsEntry() : null; }).filter(Boolean);
    if (!entries.length) return Promise.resolve(fromInput(dt.files || []));
    function inTurn(list, fn) { return list.reduce(function (p, x) { return p.then(function () { return fn(x); }); }, Promise.resolve()); }
    function walk(e, folders) {
      if (e.isFile) return new Promise(function (ok, no) { e.file(ok, no); }).then(function (f) { out.push({ file: f, folders: folders }); });
      var here = folders.concat(e.name);
      var reader = e.createReader();
      var n = 0;
      // a reader gives at most 100 at a time, an empty answer is the end
      function more() {
        return new Promise(function (ok, no) { reader.readEntries(ok, no); }).then(function (list) {
          if (!list.length) { if (!n) out.push({ file: null, folders: here }); return undefined; }
          n += list.length;
          return inTurn(list, function (x) { return walk(x, here); }).then(more);
        });
      }
      return more();
    }
    return inTurn(entries, function (e) { return walk(e, []); }).then(function () { return out; });
  }

  return { size: size, when: when, sort: sort, kind: kind, isFolder: isFolder, isFile: isFile, nameFault: nameFault, errorKey: errorKey, again: again, backoff: backoff, fromInput: fromInput, fromDrop: fromDrop, KNOWN: KNOWN };
}));
