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

  /**
   * The address of a file to download → a path of this site, or null. base: that of the area ("/remote/session/…/files"),
   * key: from the server, good once; root: as administrator. Nothing else gets into it.
   */
  function downloadUrl(base, key, root) {
    if (typeof base !== 'string' || !/^\/[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/.test(base)) return null;
    if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(key)) return null;
    return '/' + base.slice(1).split('/').map(encodeURIComponent).join('/') + '/download/' + encodeURIComponent(key) + (root ? '?as=root' : '');
  }

  /** The id of the entry `id` in the folder `dir`: both as bytes, whatever their encoding is. */
  function within(dir, id) {
    var dec = function (s) { return atob(s.replace(/-/g, '+').replace(/_/g, '/')); };
    var d = dec(dir);
    return btoa((d === '/' ? d : d + '/') + dec(id)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  /**
   * A text for the editor, which knows only \n → { text, … }: endings and the mark at the start are kept for textBack().
   * latin1: no UTF-8, each character is one byte.
   */
  function textIn(raw, latin1) {
    var bom = !latin1 && raw.charAt(0) === '\ufeff';
    if (bom) raw = raw.slice(1);
    var ends = raw.match(/\r\n|\r|\n/g) || [];
    var n = {};
    ends.forEach(function (e) { n[e] = (n[e] || 0) + 1; });
    var most = Object.keys(n).sort(function (a, b) { return n[b] - n[a]; })[0] || '\n';
    return { text: raw.replace(/\r\n?/g, '\n'), ends: ends, most: most, bom: bom, latin1: !!latin1 };
  }

  /** Bytes that were saved, as textIn() takes them. */
  function textOf(bytes, latin1) {
    if (!latin1) return textIn(new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes), false);
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return textIn(s, true);
  }

  /** Which lines differ → { from, before, now }: as many lines from line `from` on in the old text and in the new one. */
  function changed(old, text) {
    var a = old.split('\n');
    var b = text.split('\n');
    var i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    var j = 0;
    while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
    return { from: i, before: a.length - i - j, now: b.length - i - j };
  }

  /**
   * What the editor holds as the bytes to save. A line that was not touched keeps its ending, a new one gets the most
   * common. null: a character that one byte cannot hold (only latin1; utf8 true: as UTF-8 then).
   */
  function textBack(t, text, utf8) {
    var c = changed(t.text, text);
    var lines = text.split('\n');
    var shift = c.now - c.before;
    var out = t.bom ? ['\ufeff'] : [];
    lines.forEach(function (l, i) {
      out.push(l);
      if (i < lines.length - 1) out.push((i < c.from ? t.ends[i] : i >= c.from + c.now ? t.ends[i - shift] : null) || t.most);
    });
    var s = out.join('');
    if (!t.latin1 || utf8) return new TextEncoder().encode(s);
    var b = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) { if (s.charCodeAt(i) > 255) return null; b[i] = s.charCodeAt(i); }
    return b;
  }

  /** Is it worth trying to show this as text? (Its size may be unknown: a link.) An SVG is one: it can hold scripts. */
  function maybeText(e) { return isFile(e) && (/\.svg$/i.test(e.name) || ['image', 'archive'].indexOf(kind(e)) < 0); }
  function maybePicture(e) { return isFile(e) && kind(e) === 'image' && !maybeText(e); }

  /** What kind of picture these bytes are, by their beginning, never by the name → a type every browser can show | null */
  function pictureType(b) {
    var is = function (at, s) { for (var i = 0; i < s.length; i++) if (b[at + i] !== s.charCodeAt(i)) return false; return true; };
    if (is(0, '\x89PNG\r\n\x1a\n')) return 'image/png';
    if (is(0, '\xff\xd8\xff')) return 'image/jpeg';
    if (is(0, 'GIF87a') || is(0, 'GIF89a')) return 'image/gif';
    if (is(0, 'RIFF') && is(8, 'WEBP')) return 'image/webp';
    if (is(4, 'ftypavif') || is(4, 'ftypavis')) return 'image/avif';
    if (is(0, 'BM')) return 'image/bmp';
    return is(0, '\x00\x00\x01\x00') ? 'image/x-icon' : null;
  }

  /** Ids in pieces one request can carry: the server takes 1000 entries, a proxy maybe no more than 100 KB. */
  function pieces(ids) {
    var out = [[]];
    var long = 0;
    ids.forEach(function (id) {
      if (out[out.length - 1].length && (out[out.length - 1].length >= 500 || long + id.length > 60000)) { out.push([]); long = 0; }
      out[out.length - 1].push(id);
      long += id.length + 3;
    });
    return out;
  }

  /**
   * How much the next part of an upload holds (bytes). It begins small and grows while a part takes less than 5 s; one
   * that took more than 20 s or broke off (ms: Infinity) halves it: on a slow line no proxy gives up in the middle.
   */
  function nextPart(last, ms, max) {
    if (last == null) return Math.min(max, 1024 * 1024);
    if (ms < 5000) return Math.min(max, last * 2);
    return ms > 20000 ? Math.max(Math.min(max, 128 * 1024), Math.floor(last / 2)) : last;
  }

  /**
   * What a text holds that nobody sees → { count, line (of the first), turns (it changes the writing direction) } | null.
   * Not meant: line ends, tabs and what holds an emoji together. bytes: each character is one byte of an unknown encoding.
   */
  function unseen(text, bytes) {
    var re = /[\p{Cc}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\ufff9-\ufffb]/gu;
    var out = { count: 0, line: 0, turns: false };
    var first = -1;
    for (var m = re.exec(text); m; m = re.exec(text)) {
      var c = m[0];
      if (c === '\n' || c === '\r' || c === '\t' || (bytes && c >= '\x80')) continue;
      var before = text.slice(Math.max(0, m.index - 2), m.index);
      if (c === '\u200d' && /[\p{Extended_Pictographic}\p{Emoji_Modifier}\u20e3\ufe0f]$/u.test(before) && /^\p{Extended_Pictographic}/u.test(text.slice(m.index + 1, m.index + 3))) continue;
      if (c === '\ufe0f' && (/\p{Extended_Pictographic}$/u.test(before) || (/[0-9#*]$/.test(before) && text[m.index + 1] === '\u20e3'))) continue;
      out.count++;
      var turns = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(c);
      // the line of the first one that turns the direction says more than any other
      if (first < 0 || (turns && !out.turns)) first = m.index;
      out.turns = out.turns || turns;
    }
    if (!out.count) return null;
    out.line = text.slice(0, first).split('\n').length;
    return out;
  }

  // the codes the page has a sentence for (texts err_<code>)
  var KNOWN = ['exists', 'too_large', 'payload_too_large', 'not_found', 'not_file', 'no_place', 'no_text', 'keeps_owner', 'stale', 'into_itself', 'same_place', 'too_many', 'changed', 'denied', 'read_only', 'system', 'in_trash', 'mounted', 'moved', 'idle', 'no_trash', 'no_space', 'busy', 'no_sftp', 'ended', 'timeout', 'closed', 'auth_failed', 'unreachable',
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

  return { size: size, when: when, sort: sort, kind: kind, isFolder: isFolder, isFile: isFile, nameFault: nameFault, errorKey: errorKey, again: again, backoff: backoff, fromInput: fromInput, fromDrop: fromDrop, downloadUrl: downloadUrl, within: within, unseen: unseen, textIn: textIn, textBack: textBack, textOf: textOf, changed: changed, maybeText: maybeText, maybePicture: maybePicture, pictureType: pictureType, pieces: pieces, nextPart: nextPart, KNOWN: KNOWN };
}));
