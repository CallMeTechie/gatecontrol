/* The file area of an SSH session: beside the terminal (remote-term.njk) and as a page of its own (remote-files.njk).
   GCFiles.mount(element, { base, csrf, lang, texts, title, page, onClose, insert(text) → taken?, covers() }) — requests: routes/remoteFiles.js.
   Names come from the device: they are only ever set as text, never as markup. */
(function () {
  'use strict';
  var K = window.GCFilesKit;
  var FOLDER = 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z';
  var ICONS = {
    folder: FOLDER, plus: FOLDER + 'M12 10v6M9 13h6', file: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6', text: 'M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9zM14 3v6h6M8 13h8M8 17h5',
    image: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM10 8.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0zM21 15l-5-5L5 21', archive: 'M3 3h18v5H3zM5 8v11a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8M10 12h4',
    link: 'M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1', other: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM8 12h8', up: 'M12 15V3M7 8l5-5 5 5M5 21h14', down: 'M12 3v12M7 10l5 5 5-5M5 21h14',
    trash: 'M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14', edit: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z', more: 'M12 5h.01M12 12h.01M12 19h.01', close: 'M18 6 6 18M6 6l12 12', back: 'M19 12H5M12 19l-7-7 7-7',
    find: 'M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0zM21 21l-5-5', home: 'M3 11l9-8 9 8M5 10v10h14V10', refresh: 'M21 12a9 9 0 1 1-3-6.7L21 8M21 3v5h-5', check: 'M20 6 9 17l-5-5', eye: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12zM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
    copy: 'M10 8h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2zM4 16a2 2 0 0 1-1-2V5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 1', move: FOLDER + 'M9 13h6M12.5 10.5 15 13l-2.5 2.5',
    term: 'M4 17l6-5-6-5M12 19h8', shield: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6zM9 12l2 2 4-4',
    lock: 'M6 11h12a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2zM8 11V7a4 4 0 0 1 8 0v4',
  };
  var NS = 'http://www.w3.org/2000/svg';
  function icon(name, px) {
    var s = document.createElementNS(NS, 'svg');
    var a = { viewBox: '0 0 24 24', width: px || 16, height: px || 16, fill: 'none', stroke: 'currentColor', 'stroke-width': name === 'more' ? 2.8 : 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' };
    Object.keys(a).forEach(function (k) { s.setAttribute(k, a[k]); });
    var p = document.createElementNS(NS, 'path');
    p.setAttribute('d', ICONS[name] || ICONS.file);
    s.appendChild(p);
    return s;
  }
  /** el('button', { class, text, on: { click }, … }, [children]) */
  function el(tag, a, kids) {
    var n = document.createElement(tag);
    Object.keys(a || {}).forEach(function (k) {
      var v = a[k];
      if (v == null || v === false) return;
      if (k === 'text') n.textContent = v;
      else if (k === 'on') Object.keys(v).forEach(function (e) { n.addEventListener(e, v[e]); });
      else if (['checked', 'disabled', 'hidden', 'indeterminate', 'value'].indexOf(k) >= 0) n[k] = v;
      else n.setAttribute(k, v === true ? '' : v);
    });
    (kids || []).forEach(function (c) { if (c) n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    if (tag === 'button') n.type = 'button';
    return n;
  }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); return n; }
  function fault(code, more) { return Object.assign(new Error(code), { at: null }, more, { code: code }); }
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function mount(host, o) {
    var T = function (k, v) {
      var s = o.texts[k] != null ? String(o.texts[k]) : k;
      Object.keys(v || {}).forEach(function (x) { s = s.split('{{' + x + '}}').join(v[x]); });
      return s;
    };
    var N = function (k, n) { return T(k + (n === 1 ? '_one' : '_other'), { n: n.toLocaleString(o.lang) }); };
    var S = { dir: null, home: null, write: false, sudo: false, root: false, turn: 0, running: 0, era: 0, asked: [], crumbs: [], entries: [], picked: {}, by: 'name', desc: false, hidden: false, bin: false, items: [], load: 0, over: false, last: null };
    var STEP = 300; // rows drawn at a time: the next ones when the end comes near
    var rows = {}; // id → { li, tick } of the rows that are drawn
    var bar = null; // the tick of the head line
    var pastes = []; // copying and moving: { w, ids, to, move, job, r, row }
    var jobs = []; // uploads: { name, size, sent, state: wait | run | done | failed | stopped, … }
    var working = false;
    var tidy = null;
    var edit = null; // the text that is open: startEdit()
    var always = null; // „für alle“ of the conflict dialog, for the uploads that are waiting now

    // ─── requests ───
    function answer(r) {
      return r.json().catch(function () { return {}; }).then(function (b) {
        if (r.ok && b.ok) return b;
        throw fault(b.error || (r.status === 429 ? 'busy' : 'other'), b);
      });
    }
    /**
     * Where and as whom something is done: taken when it begins — a click, a question, a file chosen — and kept to its
     * end. What the page shows by then may be another folder or another role.
     */
    function here(dir) { return Object.freeze({ dir: dir === undefined ? S.dir : dir, root: S.root, turn: S.turn }); }
    /** The same for something about an entry: found by a search it lies in another folder than the one that is shown. */
    function hereOf(e) { return here(e && e.dir ? e.dir : undefined); }
    var AREA = Object.freeze({ root: false }); // the area itself: start, root_on, root_off
    /** What a refusal says about the area itself. */
    function lost(code, w) {
      if (code === 'ended') S.over = true;
      if (code === 'root_over' && w.root && S.root && w.turn === S.turn) { setRoot(false); S.bin = false; S.fault = { code: code, dir: S.dir }; draw(); }
    }
    /** The only way to ask for something. Without `w` there is no request: nothing is done as whoever is shown just now. */
    function act(w, op, a) {
      if (!w || typeof w.root !== 'boolean') throw new TypeError('act: where and as whom?');
      // of a root that ended: what is left of it does not go on under the next one
      if (w.root && S.root && w.turn !== S.turn) return Promise.reject(fault('root_over'));
      return fetch(o.base + '/do', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF-Token': o.csrf }, body: JSON.stringify(Object.assign({ op: op, dir: w.dir }, a, { as: w.root ? 'root' : undefined })) })
        .then(answer, function () { throw fault('offline'); }).catch(function (e) { lost(e.code, w); throw e; });
    }
    function why(code, root) { return T(root && code === 'denied' ? 'err_denied_root' : root && code === 'no_trash' ? 'err_no_trash_root' : root && code === 'account_lost' ? 'err_account_lost_root' : K.errorKey(code)); }
    function say(code, name, w) { return (name ? '„' + name + '“: ' : '') + why(code, w.root); }
    /** Something that changes and takes a while: until it is through, nobody becomes administrator or stops being it. */
    function during(p) {
      S.running++;
      var era = S.era;
      var end = function () { if (era === S.era) S.running--; };
      p.then(end, end);
      return p;
    }
    /** What became of rights and owner, when it is not what was meant → [text] */
    function notes(r) { return [r.root ? N('stays_root', r.root) : '', r.special ? N('special_gone', r.special) : '', r.group ? N('group_gone', r.group) : '', r.given ? N('paste_given', r.given) : ''].filter(Boolean); }
    /** Show what is there now, when the page still shows where it was done. */
    function after(w) { if (S.find && w.root === S.root) { seek(S.find.text); return Promise.resolve(); } return S.fault || w.root !== S.root || w.dir !== S.dir ? Promise.resolve() : reload(); }

    // ─── frame ───
    var live = el('div', { class: 'rf-sr', role: 'status', 'aria-live': 'polite' });
    var gateMore = el('span', { text: ' ' + T('gateway_updates') });
    var gate = el('p', { class: 'rf-gate', hidden: true }, [el('b', { text: T('gateway_title') }), el('span', { text: ' ' + T('gateway_text') }), gateMore]);
    var strip = el('div', { class: 'rf-root', hidden: true }, [icon('shield', 18), el('b', null, [el('span', { class: 'rf-wide', text: T('root_strip') }), el('span', { class: 'rf-slim', text: T('root_strip_short') })]),
      el('button', { class: 'rf-btn', 'aria-label': T('root_end_label'), text: T('root_end'), on: { click: leaveRoot } })]);
    var crumbs = el('nav', { class: 'rf-crumbs', 'aria-label': T('path') });
    var tools = el('div', { class: 'rf-tools' });
    var main = el('div', { class: 'rf-main' });
    var page = el('section', { class: 'rf-edit', hidden: true, 'aria-label': T('text_edit') });
    var ups = el('section', { class: 'rf-ups', hidden: true, 'aria-label': T('uploads') });
    var foot = el('div', { class: 'rf-foot' });
    var drop = el('div', { class: 'rf-drop', hidden: true }, [icon('up', 26), el('b')]);
    var frame = el('iframe', { class: 'rf-sr', title: T('download'), tabindex: '-1', 'aria-hidden': 'true' });
    var pickFor = null; // where and as whom, from the click to the files
    var pickFiles = el('input', { type: 'file', multiple: true, hidden: true, on: { change: function () { add(K.fromInput(pickFiles.files), pickFor || here()); pickFor = null; pickFiles.value = ''; } } });
    var pickFolder = el('input', { type: 'file', webkitdirectory: true, multiple: true, hidden: true, on: { change: function () { add(K.fromInput(pickFolder.files), pickFor || here()); pickFor = null; pickFolder.value = ''; } } });
    function round(name, label, fn, cls) { return el('button', { class: 'rf-ib' + (cls ? ' ' + cls : ''), 'aria-label': label, title: label, on: { click: fn } }, [icon(name, 17)]); }
    var findBtn = round('find', T('find'), function () { if (S.find) { S.find.input.focus(); return; } if (S.dir && !S.fault) startFind(); });
    var moreBtn = round('more', T('more'), function () { openMenu(moreBtn, menuOfPage()); });
    moreBtn.setAttribute('aria-haspopup', 'menu');
    clear(host).classList.add('rf');
    [el('header', { class: 'rf-head' }, [
      o.onClose ? round('back', T('back'), close, 'rf-back') : null,
      el('h2', { class: 'rf-title' }, [T('title'), el('span', { text: o.title ? ' · ' + o.title : '' })]),
      findBtn, round('refresh', T('refresh'), function () { reload(); }), moreBtn,
      o.onClose && !o.page ? round('close', T('close'), close, 'rf-x') : null,
    ]), strip, crumbs, gate, tools, main, page, ups, foot, drop, live, frame, pickFiles, pickFolder].forEach(function (n) { host.appendChild(n); });

    function menuOfPage() {
      return [
        S.write && !S.bin && S.dir ? { icon: 'file', text: T('new_file'), run: newFile } : null,
        S.write && !S.bin && S.dir ? { icon: 'up', text: T('upload_folder'), run: function () { pickFor = here(); pickFolder.click(); } } : null,
        S.bin || S.find ? null : { icon: 'eye', text: T(S.hidden ? 'hidden_hide' : 'hidden_show'), run: function () { S.hidden = !S.hidden; S.picked = {}; draw(); } },
        S.sudo && !S.root && S.dir ? { icon: 'shield', text: T('root_open'), run: becomeRoot } : null,
        S.bin || !S.dir ? null : { icon: 'trash', text: T('bin'), run: function () { S.bin = true; reload(); } },
      ].filter(Boolean);
    }

    /** A menu below `at` (an element or { x, y }); arrows, Escape, focus back. */
    function openMenu(at, items) {
      if (!items.length) return;
      var before = document.activeElement;
      var box = el('div', { class: 'rf-menu', role: 'menu' });
      function gone() { shut(false); }
      S.asked.push(gone);
      function shut(back) {
        S.asked = S.asked.filter(function (x) { return x !== gone; });
        box.remove();
        document.removeEventListener('pointerdown', out, true);
        window.removeEventListener('resize', away);
        if (back && before && before.focus) before.focus();
      }
      function out(e) { if (!box.contains(e.target)) shut(false); }
      function away() { shut(false); }
      items.forEach(function (i) {
        box.appendChild(el('button', { role: 'menuitem', class: i.danger ? 'is-danger' : null, on: { click: function () { shut(true); i.run(); } } }, [icon(i.icon, 16), el('span', { text: i.text })]));
      });
      box.addEventListener('keydown', function (e) {
        var b = Array.prototype.slice.call(box.querySelectorAll('button'));
        var n = b.indexOf(document.activeElement);
        if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); e.stopPropagation(); shut(true); }
        if (e.key === 'ArrowDown') { e.preventDefault(); b[(n + 1) % b.length].focus(); }
        if (e.key === 'ArrowUp') { e.preventDefault(); b[(n + b.length - 1) % b.length].focus(); }
      });
      host.appendChild(box);
      var h = host.getBoundingClientRect();
      var r = at.getBoundingClientRect ? at.getBoundingClientRect() : { left: at.x + box.offsetWidth, right: at.x + box.offsetWidth, top: at.y, bottom: at.y };
      var y = r.bottom + 4 + box.offsetHeight > window.innerHeight ? Math.max(8, r.top - 4 - box.offsetHeight) : r.bottom + 4;
      box.style.left = Math.max(8, Math.min(r.right - box.offsetWidth - h.left, h.width - box.offsetWidth - 8)) + 'px';
      box.style.top = y - h.top + 'px';
      box.querySelector('button').focus();
      setTimeout(function () { document.addEventListener('pointerdown', out, true); window.addEventListener('resize', away); }, 0);
    }

    /** A dialog → Promise of the value of the action (null: cancelled). actions: [{ text, cls, value | get(), ok(), bind(button), enter }] */
    function ask(title, body, actions, first, noCancel) {
      return new Promise(function (done) {
        // a question belongs to the role it was asked for (setRoot); that of an upload to the upload
        function shut() { out = null; d.close(); }
        var d = el('dialog', { class: 'rf-dlg', 'aria-label': title });
        var out = null;
        var go = null;
        var bar = el('div', { class: 'rf-acts' }, (noCancel ? [] : [{ text: T(actions.length ? 'cancel' : 'close'), value: null }]).concat(actions).map(function (a) {
          var b = el('button', { class: 'rf-btn' + (a.cls ? ' ' + a.cls : ''), text: a.text, on: { click: function () { if (a.ok && !a.ok()) return; out = a.get ? a.get() : a.value; d.close(); } } });
          if (a.bind) a.bind(b);
          if (a.enter) go = b;
          return b;
        }));
        d.appendChild(el('h3', { text: title }));
        body.forEach(function (n) { if (n) d.appendChild(n); });
        d.appendChild(bar);
        d.addEventListener('keydown', function (e) { e.stopPropagation(); if (e.key === 'Enter' && e.target.tagName === 'INPUT' && go && !go.disabled) { e.preventDefault(); go.click(); } });
        if (!noCancel) S.asked.push(shut);
        d.addEventListener('close', function () { d.remove(); S.asked = S.asked.filter(function (x) { return x !== shut; }); done(out); });
        host.appendChild(d);
        d.showModal();
        (first || bar.firstChild).focus();
        if (first && first.select) first.select();
      });
    }
    function tell(title, text) { return ask(title, [el('p', { text: text })], []); }
    function sure(title, body, label) { return ask(title, body, [{ text: label, cls: 'is-danger', value: true }]); }

    function askName(title, value, label) {
      var input = el('input', { class: 'rf-in', value: value || '', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', 'aria-label': T('name') });
      var err = el('p', { class: 'rf-err', role: 'alert' });
      input.addEventListener('input', function () { var f = K.nameFault(input.value); err.textContent = f && f !== 'empty' ? T('name_' + f) : ''; });
      return ask(title, [input, err], [{ text: label, cls: 'is-pri', enter: true, get: function () { return input.value; }, ok: function () { var f = K.nameFault(input.value); err.textContent = f ? T('name_' + f) : ''; return !f; } }], input);
    }

    // ─── folder ───
    function open(dir) {
      var n = ++S.load;
      var w = here(dir);
      S.bin = false;
      noFind();
      host.setAttribute('aria-busy', 'true');
      return act(w, 'list').then(function (r) {
        if (n !== S.load) return;
        var same = S.dir === r.dir;
        S.dir = r.dir; S.crumbs = r.crumbs; S.entries = r.entries; S.free = r.free; S.more = r.more; S.owner = r.owner; S.ask = r.ask; S.way = r.way ? { way: r.way, as: r.as } : null; S.fault = null;
        if (!same) { S.picked = {}; S.last = null; }
        draw();
        if (!same) { live.textContent = T('opened', { name: r.crumbs[r.crumbs.length - 1].name }); main.scrollTop = 0; }
      }).catch(function (e) {
        if (n !== S.load) return;
        S.fault = { code: e.code || 'other', dir: dir };
        S.picked = {};
        draw();
      }).then(function () { if (n === S.load) host.removeAttribute('aria-busy'); });
    }
    function reload() {
      if (!S.dir) return begin();
      if (S.find) { seek(S.find.text); return Promise.resolve(); }
      if (!S.bin) return open(S.dir);
      return act(here(), 'bin').then(function (r) { S.items = r.items; S.unread = r.unread || null; S.fault = null; draw(); }, function (e) { S.fault = { code: e.code, dir: S.dir }; draw(); });
    }
    function begin() {
      S.fault = null;
      [tools, main, foot, crumbs].forEach(clear);
      main.appendChild(el('p', { class: 'rf-empty', text: T('connecting') }));
      return act(AREA, 'start').then(function (r) { S.home = r.home; S.write = r.write; S.account = r.account; S.sudo = r.sudo; gate.hidden = !r.gateway; gateMore.hidden = !r.updates; setRoot(false); return open(r.dir); }, function (e) { S.fault = { code: e.code, dir: null }; draw(); });
    }

    // ─── „Als Administrator“ ───
    function setRoot(on) {
      if (on !== S.root) {
        S.turn++;
        // a question was asked for the role before; answered now it would mean something else
        S.asked.slice().forEach(function (shut) { shut(); });
      }
      S.root = on;
      strip.hidden = !on;
      host.classList.toggle('is-root', on);
      S.picked = {};
      noFind();
      if (S.by === (on ? 'size' : 'owner')) S.by = 'name';
    }
    function becomeRoot() {
      if (S.running) return tell(T('root_open'), T('root_running'));
      var dir = S.fault && S.fault.dir ? S.fault.dir : S.dir;
      function rise(password) {
        // the password took a while: something may have begun meanwhile
        if (S.running) return tell(T('root_open'), T('root_running'));
        host.setAttribute('aria-busy', 'true');
        return act(AREA, 'root_on', { password: password }).then(function () {
          setRoot(true);
          live.textContent = T('root_strip');
          return open(dir);
        }, function (e) {
          host.removeAttribute('aria-busy');
          if (e.code === 'password_needed') return askPassword('');
          if (e.code === 'password_wrong' && e.left > 0) return askPassword(N('root_wrong', e.left));
          if (e.code === 'password_wrong') return tell(T('root_open'), T('root_wrong_last'));
          return tell(T('root_open'), e.code === 'sudo_wait' ? N('root_wait', e.wait || 1) : say(e.code, null, AREA));
        });
      }
      function askPassword(wrong) {
        var input = el('input', { class: 'rf-in', type: 'password', autocomplete: 'new-password', 'aria-label': T('root_password') });
        var t = T('root_ask').split('{{account}}');
        return ask(T('root_open'), [el('p', null, [t[0], el('b', { text: S.account || '' }), t[1]]), input, el('p', { class: 'rf-err', role: 'alert', text: wrong }), el('p', { text: T('root_kept') })], [{
          text: T('next'), cls: 'is-pri', enter: true, get: function () { return input.value; },
          bind: function (b) { b.disabled = true; input.addEventListener('input', function () { b.disabled = !input.value; }); },
        }], input).then(function (v) { input.value = ''; return v ? rise(v) : null; });
      }
      return rise(undefined);
    }
    /** Closing „Dateien“ ends the administrator, as the password window says. */
    function close() {
      if (!S.root) { o.onClose(); return; }
      leaveRoot().then(function () { if (!S.root) o.onClose(); });
    }
    function leaveRoot() {
      var mine = jobs.filter(function (j) { return j.root && active(j); });
      // one that hangs must not keep anybody administrator: it can be ended all the same
      return (S.running ? sure(T('root_end_label'), [el('p', { text: T('root_running_end') })], T('root_end_anyway'))
        : edit && edit.w.root && edit.dirty() ? sure(T('root_end_label'), [el('p', { text: T('text_lost', { name: edit.name }) })], T('root_end'))
        : mine.length ? sure(T('root_end_label'), [el('p', { text: T('root_busy') })], T('root_end')) : Promise.resolve(true)).then(function (y) {
        if (!y) return null;
        if (edit && edit.w.root) endEdit();
        mine = jobs.filter(function (j) { return j.root && active(j); });
        mine.forEach(stop);
        S.running = 0;
        S.era++;
        return act(AREA, 'root_off').then(function () { setRoot(false); return open(S.fault && S.fault.dir ? S.fault.dir : S.dir); }, function (e) { return tell(T('root_end_label'), say(e.code, null, AREA)); });
      });
    }

    function shown() { return K.sort(S.entries.filter(function (e) { return S.hidden || !e.hidden; }), S.by, S.desc, o.lang); }
    function chosen() { return S.entries.filter(function (e) { return S.picked[e.id]; }); }

    function download(e) {
      var w = hereOf(e);
      act(w, 'download', { id: e.id }).then(function (r) { fetchAway(w, r.download, e.name); }).catch(function (x) { tell(T('download_failed'), say(x.code, e.name, w)); });
    }
    /** Folders or several files as one ZIP. Looking at everything comes first and may take a while. */
    function zip(list, to) {
      var w = hereOf(list[0]);
      var name = list.length === 1 ? list[0].name : null;
      var hint = el('span', { class: 'rf-note', role: 'status', text: T('zip_looks') });
      clear(tools).appendChild(hint);
      act(w, 'zip', { ids: list.map(function (e) { return e.id; }), seen: list.map(function (e) { return e.type; }), to: to, lang: o.lang }).then(function (r) {
        if (r.ask) {
          ask(T('zip_link_title'), [el('p', { text: T('zip_link_to', { name: r.ask.name }) }), el('ul', { class: 'rf-names' }, [el('li', null, [el('span', { text: r.ask.to })])])], [{ text: T('download_zip'), value: true, cls: 'is-pri' }])
            .then(function (yes) { if (yes) zip(list, r.ask.id); });
          return;
        }
        fetchAway(w, r.download, r.name);
        var says = r.left ? [el('p', { text: N('zip_left', r.left) })] : [];
        // among several nobody would notice that one of them leads elsewhere
        if (r.links && list.length > 1) says.push(el('p', { text: N('zip_links', r.links.length) }), el('ul', { class: 'rf-names' }, r.links.slice(0, 5).map(function (x) { return el('li', null, [el('span', { text: x.name + ' → ' + x.to })]); }).concat(r.links.length > 5 ? [el('li', { text: N('and_more', r.links.length - 5) })] : [])));
        if (says.length) ask(r.name, says, []);
      }).catch(function (x) { tell(T('download_failed'), say(x.code, name, w)); }).then(function () { if (hint.isConnected) drawTools(); });
    }
    /** What the server has ready under `key`. */
    function fetchAway(w, key, name) {
      frame.onload = function () {
        // only a refusal is a page in the frame, a file is not
        var t = '';
        try { t = frame.contentDocument.body.textContent; } catch (x) { return; }
        if (!t) return;
        var code = 'other';
        try { code = JSON.parse(t).error; } catch (x) { /* not ours */ }
        lost(code, w);
        tell(T('download_failed'), say(code, name, w));
      };
      var url = K.downloadUrl(o.base, key, w.root);
      if (!url) throw fault('invalid');
      frame.src = url;
      live.textContent = T('download_started', { name: name });
    }
    function newFolder() {
      var w = here();
      askName(T('new_folder'), '', T('create')).then(function (name) {
        if (name) during(act(w, 'mkdir', { name: name })).then(function (r) { var n = notes(r); if (n.length) tell(name, n.join('\n')); return after(w); }, function (e) { tell(T('new_folder'), say(e.code, name, w)); });
      });
    }
    function rename(e) {
      var w = hereOf(e);
      askName(T('rename'), e.name, T('rename')).then(function (name) {
        if (name && name !== e.name) renameNow(w, e, name, null);
      });
    }
    function renameNow(w, e, name, confirm) {
      return during(act(w, 'rename', { id: e.id, name: name, confirm: confirm })).then(function () { unpick(w); return after(w); }, function (x) {
        if (x.code !== 'system' || confirm) return tell(T('rename'), say(x.code, e.name, w));
        return typeName(e, T('system_rename_title', { name: e.name }), T('rename')).then(function (v) { return v ? renameNow(w, e, name, v) : null; });
      });
    }

    function unpick(w) { if (w.dir === S.dir && w.root === S.root) S.picked = {}; }
    function names(list) {
      var box = el('ul', { class: 'rf-names' });
      list.slice(0, 5).forEach(function (e) { box.appendChild(el('li', null, [icon(K.kind(e)), el('span', { text: e.name }), el('small', { text: e.type === 'file' ? K.size(e.size, o.lang) : '' })])); });
      if (list.length > 5) box.appendChild(el('li', { text: N('and_more', list.length - 5) }));
      return box;
    }
    function remove(list) {
      var w = hereOf(list[0]);
      // when it cannot say: the answer to the deletion does
      act(w, 'has_bin').catch(function () { return { bin: true }; }).then(function (r) {
        if (w.turn !== S.turn) return; // the role changed while it was asked
        if (r.bin) removeAsk(w, list, r.whose, r.forever);
        else if (w.root && !r.forever) tell(T('no_bin_root'), say('no_trash', null, w));
        else noBinAsk(w, list, null);
      });
    }
    function noBinAsk(w, list, confirm) {
      return sure(list.length === 1 ? T('del_forever_one', { name: list[0].name }) : N('del_title', list.length), [names(list), el('p', { class: 'rf-err', text: T('no_bin_text') })], T('delete_forever')).then(function (y) { return y ? removeNow(w, list, true, confirm) : null; });
    }
    /** may: as root it may be deleted for good without a bin, over the channel of the account */
    function removeAsk(w, list, whose, may) {
      // a folder of somebody else in there goes into the bin of root
      var his = whose && !list.some(function (e) { return e.type === 'dir' && e.owner !== whose; });
      var box = el('input', { type: 'checkbox' });
      ask(list.length === 1 ? T('del_title_one', { name: list[0].name }) : N('del_title', list.length),
        [names(list), el('p', { text: his ? T('del_text_of', { name: whose }) : T('del_text') }), el('label', { class: 'rf-check' }, [box, T('del_forever')])],
        [{ text: T('delete'), cls: 'is-danger', get: function () { return box.checked ? 'forever' : 'bin'; } }]).then(function (how) { if (how) removeNow(w, list, how === 'forever', null, may); });
    }
    /**
     * A request over many entries, in pieces the server takes → the answers put together. A piece that does not go
     * through ends it: `error` its code, and what the ones before did is not lost.
     */
    function inPieces(w, op, a, ids) {
      var out = { done: [], failed: [], kept: [], all: ids.length, error: null };
      function next(left) {
        if (!left.length) return out;
        if (left.length < out.all && w.turn === S.turn && w.dir === S.dir) { clear(tools); tools.appendChild(el('span', { class: 'rf-note', role: 'status', text: T('working', { n: (out.all - left.length).toLocaleString(o.lang), all: out.all.toLocaleString(o.lang) }) })); }
        var some = K.pieces(left)[0];
        return act(w, op, Object.assign({}, a, { ids: some })).then(function (r) {
          out.done = out.done.concat(r.done);
          out.failed = out.failed.concat(r.failed);
          out.kept = out.kept.concat(r.kept || []);
          if (r.error) { lost(r.error, w); throw fault(r.error); }
          // rest: the server did not begin with these any more
          return next((r.rest || []).concat(left.slice(some.length)));
        });
      }
      return during(Promise.resolve(ids).then(next)).then(function () { return out; }, function (e) { out.error = e.code || 'other'; return out; });
    }
    function partly(r, w) { return (r.all > 1 ? T('partly', { n: r.done.length.toLocaleString(o.lang), all: r.all.toLocaleString(o.lang) }) + ' ' : '') + say(r.error, null, w); }
    function removeNow(w, list, forever, confirm, may) {
      host.setAttribute('aria-busy', 'true');
      var byId = {};
      list.forEach(function (e) { byId[e.id] = e; });
      var of = function (f) { return byId[f.id]; };
      return inPieces(w, 'remove', { forever: forever, confirm: confirm }, list.map(function (e) { return e.id; })).then(function (r) {
        unpick(w);
        var system = r.failed.filter(function (f) { return f.code === 'system'; }).map(of);
        // as administrator nothing is deleted without the bin: there is nothing to ask
        var asks = !forever && (!w.root || may);
        var noBin = !asks ? [] : r.failed.filter(function (f) { return f.code === 'no_trash'; }).map(of);
        var rest = r.failed.filter(function (f) { return f.code !== 'system' && (!asks || f.code !== 'no_trash'); });
        return after(w).then(function () {
          if (r.done.length) live.textContent = N(forever && !r.kept.length ? 'deleted' : 'put_away', r.done.length);
          if (r.error) return tell(T('del_failed'), partly(r, w));
          return rest.length ? tell(T('del_failed'), rest.slice(0, 5).map(function (f) { return say(f.code, of(f).name, w); }).join('\n')) : null;
        }).then(function () {
          // others may write there: it is only in the bin, to be looked at first
          return r.kept.length ? tell(N('put_away', r.kept.length), N('del_kept', r.kept.length)) : null;
        }).then(function () {
          if (r.error || w.turn !== S.turn) noBin = system = [];
          return noBin.length ? noBinAsk(w, noBin, confirm) : null;
        }).then(function () { return system.length ? typeName(system[0], T('system_title', { name: system[0].name }), T('delete')).then(function (v) { return v ? removeNow(w, [system[0]], forever, v, may) : null; }) : null; });
      }).catch(function (e) { return tell(T('del_failed'), say(e.code, null, w)); }).then(function () { host.removeAttribute('aria-busy'); });
    }
    /** Something of the system: its name has to be typed → the name | null */
    function typeName(e, title, button) {
      var input = el('input', { class: 'rf-in', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', 'aria-label': T('system_type') });
      return ask(title, [el('p', { class: 'rf-err', text: T('system_text', { name: e.name }) }), el('p', { text: T('system_type') }), input], [{
        text: button, cls: 'is-danger', get: function () { return input.value; },
        bind: function (b) { b.disabled = true; input.addEventListener('input', function () { b.disabled = input.value !== e.name; }); },
      }], input).then(function (v) { return v === e.name ? v : null; });
    }

    // ─── copying and moving ───
    /** The same person and role in another folder. */
    function inside(w, dir) { return Object.freeze({ dir: dir, root: w.root, turn: w.turn }); }
    /** Which folder? → its id | null. It begins in the one that is shown. */
    function chooseFolder(w, title, label) {
      var at = null;
      var path = el('nav', { class: 'rf-crumbs', 'aria-label': T('path') });
      var list = el('div', { class: 'rf-pick', role: 'group', 'aria-label': T('folders') });
      var whose = el('p', { class: 'rf-hint' });
      var go = null;
      var n = 0;
      function show(dir) {
        var mine = ++n;
        list.setAttribute('aria-busy', 'true');
        return act(inside(w, dir), 'list').then(function (r) {
          if (mine !== n) return;
          at = r.dir;
          go.disabled = false;
          whose.textContent = r.way === 'account' ? T('paste_whose', { name: r.as }) : '';
          whose.hidden = !whose.textContent;
          clear(path);
          crumbsOf(path, r.crumbs, show);
          clear(list);
          var all = K.sort(r.entries.filter(function (e) { return K.isFolder(e) && (S.hidden || !e.hidden); }), 'name', false, o.lang);
          all.slice(0, 1000).forEach(function (e) { list.appendChild(el('button', { on: { click: function () { show(K.within(at, e.id)); } } }, [el('span', { class: 'rf-ic is-folder' }, [icon('folder', 16)]), el('span', { text: e.name })])); });
          if (!all.length) list.appendChild(el('p', { text: T('no_folders') }));
          list.scrollTop = 0;
        }, function (e) {
          if (mine !== n) return;
          clear(list).appendChild(el('p', { class: 'rf-err', role: 'alert', text: say(e.code, null, w) }));
          // where it stood still counts, there is a way back
          if (at) list.appendChild(el('button', { class: 'rf-btn', text: T('back'), on: { click: function () { show(at); } } })); else go.disabled = true;
        }).then(function () { if (mine === n) list.removeAttribute('aria-busy'); });
      }
      var p = ask(title, [path, list, whose], [{ text: label, cls: 'is-pri', get: function () { return at; }, bind: function (b) { go = b; b.disabled = true; } }]);
      show(w.dir);
      return p;
    }
    function paste(list, move) {
      var w = hereOf(list[0]);
      chooseFolder(w, list.length === 1 ? T(move ? 'paste_name_move' : 'paste_name_copy', { name: list[0].name }) : N(move ? 'paste_many_move' : 'paste_many_copy', list.length), T(move ? 'paste_here_move' : 'paste_here_copy')).then(function (to) { if (to) pasteNow(w, list, to, move, null); });
    }
    /** It goes on only while the page asks: closed, it stands still and what is not finished goes. */
    function pasteNow(w, list, to, move, confirm) {
      var of = {};
      list.forEach(function (e) { of[e.id] = e; });
      var x = { w: w, move: move, n: list.length, state: 'run', r: null, row: null };
      var sum = { done: [], failed: [], skipped: [], kept: [], error: null, at: 0, tight: 0, root: 0, special: 0, group: 0, given: 0 };
      var always = null;
      pastes.push(x);
      drawUps();
      x.stop = function () { x.state = 'stopped'; if (x.job) act(w, 'paste_stop', { job: x.job }).catch(function () { /* nobody asks any more: it ends by itself */ }); };
      function ends(r) { ['done', 'failed', 'skipped', 'kept'].forEach(function (f) { sum[f] = sum[f].concat(r[f]); }); sum.at += r.of; ['tight', 'root', 'special', 'group', 'given'].forEach(function (f) { sum[f] += r[f] || 0; }); if (r.error) throw fault(r.error); }
      function next(answer, tries) {
        return act(w, 'paste_go', { job: x.job, answer: answer }).then(function (r) {
          x.r = r;
          paintPaste(x, sum);
          if (r.state === 'done') return ends(r);
          if (r.state !== 'ask') return next(null, 0);
          var e = of[r.asks.id];
          var all = el('input', { type: 'checkbox' });
          var pick = function (v) { return function () { return { taken: v, all: all.checked }; }; };
          return ask(T('taken_title', { name: e.name }), [el('p', { text: T('taken_text') }), list.length > 1 ? el('label', { class: 'rf-check' }, [all, T('taken_all')]) : null],
            [{ text: T('taken_skip'), get: pick('skip') }, { text: T('taken_replace'), get: pick('replace') }, { text: T('taken_both'), cls: 'is-pri', get: pick('both') }], null, true).then(function (v) {
            if (v.all) always = v.taken;
            return next(v, 0);
          });
        }, function (e) {
          // no reception: the server waits two minutes for the next question. Answered while others work: it takes its turn
          if ((e.code !== 'offline' || tries > 5) && e.code !== 'busy' || x.state === 'stopped') throw e;
          return wait(e.code === 'busy' ? 2000 : K.backoff(tries)).then(function () { return next(answer, tries + 1); });
        });
      }
      function piece(pieces) {
        if (!pieces.length || x.state === 'stopped') return null;
        return act(w, 'paste', { ids: pieces[0], to: to, move: move, confirm: confirm, taken: always || 'ask' }).then(function (r) { x.job = r.job; return next(null, 0); }).then(function () { return piece(pieces.slice(1)); });
      }
      during(Promise.resolve(K.pieces(list.map(function (e) { return e.id; }))).then(piece)).catch(function (e) { sum.error = e.code || 'other'; }).then(function () {
        pastes = pastes.filter(function (y) { return y !== x; });
        drawUps();
        if (sum.done.length && !S.bin && !S.fault && !S.over && S.root === w.root && (S.dir === w.dir || S.dir === to)) { if (move) unpick(w); return reload(); }
        return null;
      }).then(function () {
        if (sum.done.length) live.textContent = N(move ? 'paste_done_move' : 'paste_done_copy', sum.done.length);
        var system = sum.failed.filter(function (f) { return f.code === 'system'; }).map(function (f) { return of[f.id]; });
        var bad = sum.failed.filter(function (f) { return f.code !== 'system'; });
        var says = bad.slice(0, 5).map(function (f) { return say(f.code, of[f.id].name, w); }).concat(bad.length > 5 ? [N('and_more', bad.length - 5)] : []);
        if (sum.kept.length) says.push(T('paste_kept', { name: of[sum.kept[0]].name }) + (sum.kept.length > 1 ? ' ' + N('and_more', sum.kept.length - 1) : ''));
        if (sum.tight) says.push(N('paste_tight', sum.tight));
        says = says.concat(notes(sum));
        if (sum.error && sum.error !== 'stopped') says.push((list.length > 1 ? T('partly', { n: sum.done.length.toLocaleString(o.lang), all: list.length.toLocaleString(o.lang) }) + ' ' : '') + say(sum.error, null, w));
        return (says.length ? tell(T(move ? 'move_to' : 'copy_to').replace(/ ?…$/, ''), says.join('\n')) : Promise.resolve()).then(function () {
          if (!system.length || w.turn !== S.turn) return null;
          return typeName(system[0], T('system_move', { name: system[0].name }), T('paste_here_move')).then(function (v) { return v ? pasteNow(w, [system[0]], to, move, v) : null; });
        });
      });
    }
    function paintPaste(x, sum) {
      if (!x.row || !x.r) return;
      var r = x.r;
      // bytes say more than entries when there are any
      var part = r.all ? r.bytes / r.all : 0;
      var all = ((sum.at + Math.min(r.at + (r.at < r.of ? part : 0), r.of)) / x.n);
      x.row.querySelector('i').style.width = Math.round(100 * Math.min(1, r.of === 1 ? part : all)) + '%';
      x.row.querySelector('small').textContent = r.all ? K.size(r.bytes, o.lang) + ' / ' + K.size(r.all, o.lang) : r.files ? N('files_n', r.files) : '';
    }

    // ─── text ───
    var LINE = 21; // px, as in app.css: numbers and the mark of the changed lines go by it
    var TEXT_MAX = 1024 * 1024;

    /** A file as text; what is none can be downloaded. */
    function showText(e) {
      var w = hereOf(e);
      var no = function (code) {
        var plain = code === 'no_text' ? T('text_no_text') : code === 'too_large' ? T('text_too_large') : null;
        return ask(plain ? e.name : T('text_failed'), [el('p', { text: plain || say(code, e.name, w) })], code === 'denied' || code === 'not_found' ? [] : [{ text: T('download'), cls: 'is-pri', value: true }]).then(function (y) { if (y) download(e); });
      };
      if (e.type === 'file' && e.size > TEXT_MAX) return no('too_large');
      host.setAttribute('aria-busy', 'true');
      return act(w, 'text', { id: e.id }).then(function (r) { host.removeAttribute('aria-busy'); startEdit(w, e.name, Object.assign(r, { links: e.links })); }, function (x) { host.removeAttribute('aria-busy'); return no(x.code); });
    }
    function newFile() {
      var w = here();
      var make = function (name, owner) {
        return during(act(w, 'upload', { name: name, size: 0, taken: 'ask', owner: owner }).then(function (u) { return act(w, 'upload_finish', { upload: u.upload }); })).then(function (r) {
          after(w);
          var n = notes(r);
          return (n.length ? tell(name, n.join('\n')) : Promise.resolve()).then(function () { return showText({ id: r.id, name: name, type: 'file', size: 0 }); });
        }, function (x) { return tell(T('new_file'), say(x.code, name, w)); });
      };
      askName(T('new_file'), '', T('create')).then(function (name) {
        if (!name) return null;
        if (!w.root || !S.ask || w.turn !== S.turn || w.dir !== S.dir) return make(name, w.root ? 'folder' : undefined);
        return whose(1, 'new').then(function (owner) { return owner ? make(name, owner) : null; });
      });
    }

    /** A picture: loaded whole, and shown only when its bytes are one. */
    var PICTURE_MAX = 30 * 1024 * 1024;
    var POINTS_MAX = 50e6; // more pixels may be too much for a phone: asked first
    function showPicture(e) {
      var w = hereOf(e);
      var back = document.activeElement;
      var halt = new AbortController();
      var url = null;
      var size = el('span', { class: 'rf-state', role: 'status', text: '…' });
      var stage = el('div', { class: 'rf-stage', tabindex: '-1' });
      var me = { w: w, name: e.name, dirty: function () { return false; } };
      me.end = function () { halt.abort(); if (url) URL.revokeObjectURL(url); if (back && back.isConnected) back.focus(); };
      function no(text) {
        if (edit !== me) return;
        size.textContent = '';
        clear(stage).appendChild(el('div', { class: 'rf-empty', role: 'alert' }, [icon('image', 26), el('p', { text: text })]));
      }
      function load(address) {
        return fetch(address, { credentials: 'same-origin', signal: halt.signal }).then(function (r) {
          if (!r.ok) return answer(r);
          var from = r.body.getReader();
          var parts = [];
          var n = 0;
          return (function next() {
            return from.read().then(function (x) {
              if (x.done) return new Blob(parts, { type: K.pictureType(parts.length ? parts[0] : []) || '' });
              n += x.value.length;
              if (n > PICTURE_MAX) { halt.abort(); throw fault('big'); }
              // the first piece may be shorter than what tells the kind
              if (parts.length === 1 && parts[0].length < 16) { var both = new Uint8Array(parts[0].length + x.value.length); both.set(parts[0]); both.set(x.value, parts[0].length); parts[0] = both; } else parts.push(x.value);
              size.textContent = K.size(n, o.lang);
              return next();
            });
          }());
        });
      }
      clear(page);
      page.appendChild(el('header', { class: 'rf-head' }, [round('back', T('text_back'), endEdit), el('h2', { class: 'rf-title' }, [el('b', { text: e.name })]), size,
        el('button', { class: 'rf-btn', 'aria-label': T('download'), on: { click: function () { download(e); } } }, [icon('down', 15), el('span', { class: 'rf-more-room', text: T('download') })])]));
      page.appendChild(stage);
      page.onkeydown = function (ev) { if (ev.key === 'Escape') { ev.stopPropagation(); endEdit(); } };
      if (edit) edit.end();
      edit = me;
      host.classList.add('is-editing');
      page.hidden = false;
      page.querySelector('button').focus();
      if (e.type === 'file' && e.size > PICTURE_MAX) return no(T('picture_big'));
      return act(w, 'download', { id: e.id, view: true }).then(function (r) { return load(K.downloadUrl(o.base, r.download, w.root)); }).then(function (blob) {
        if (edit !== me) return null;
        if (!blob.type) return no(T('picture_none'));
        return blob.arrayBuffer().then(function (b) {
          if (edit !== me) return null;
          var d = K.pictureSize(new Uint8Array(b), blob.type);
          return d && d.w * d.h <= POINTS_MAX ? put(blob) : askFirst(blob, d);
        });
      }).catch(function (x) { no(x.code === 'big' || x.code === 'too_large' ? T('picture_big') : say(x.code || 'offline', null, w)); });
      function put(blob) {
        url = URL.createObjectURL(blob);
        var img = el('img', { alt: e.name });
        img.onload = function () { size.textContent = img.naturalWidth + ' × ' + img.naturalHeight + ' · ' + K.size(blob.size, o.lang); };
        img.onerror = function () { no(T('picture_none')); };
        img.src = url;
        clear(stage).appendChild(img);
        return null;
      }
      /** Shown it would need a lot of memory, or the file does not say how much: that is up to the person. */
      function askFirst(blob, d) {
        size.textContent = K.size(blob.size, o.lang);
        var get = el('button', { class: 'rf-btn is-pri', text: T('download'), on: { click: function () { download(e); } } });
        clear(stage).appendChild(el('div', { class: 'rf-empty', role: 'alert' }, [icon('image', 26), el('h3', { text: T('picture_huge') }),
          el('p', { text: d ? T('picture_huge_text', { size: d.w.toLocaleString(o.lang) + ' × ' + d.h.toLocaleString(o.lang) }) : T('picture_unknown') }),
          el('div', { class: 'rf-acts' }, [el('button', { class: 'rf-btn', text: T('picture_anyway'), on: { click: function () { put(blob); stage.focus(); } } }), get])]));
        get.focus();
        return null;
      }
    }

    /** The editor takes the place of the list; the strip of the administrator and the line below stay. */
    function startEdit(w, name, r) {
      var was = K.textIn(r.text, r.latin1);
      var back = document.activeElement;
      var numbers = el('pre', { class: 'rf-nums', 'aria-hidden': 'true' });
      var mark = el('div', { class: 'rf-changed', hidden: true });
      var area = el('textarea', { class: 'rf-text', 'aria-label': name, spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', autocorrect: 'off', wrap: 'off', readonly: !S.write });
      var state = el('span', { class: 'rf-state', role: 'status' });
      var title = el('b');
      var drops = el('button', { class: 'rf-btn rf-more-room', text: T('text_drop'), on: { click: revert } });
      var saves = el('button', { class: 'rf-btn is-pri', text: T('text_save'), on: { click: function () { save(); } } });
      var lines = 0;
      var dirty = false;
      var saving = false;
      var utf8 = false; // agreed to
      var unlocked = !r.locked; // agreed to
      var warned = !r.danger; // told once what a mistake in this file can do
      var note = el('div', { class: 'rf-unseen', role: 'status', hidden: true });
      var me = { w: w, name: name, dirty: function () { return dirty; } };

      area.value = was.text;
      function drawLines() {
        var n = 1;
        for (var i = area.value.indexOf('\n'); i >= 0; i = area.value.indexOf('\n', i + 1)) n++;
        if (n !== lines) { lines = n; var t = []; for (var k = 1; k <= n; k++) t.push(k); numbers.textContent = t.join('\n'); }
        dirty = area.value !== was.text;
        var c = dirty ? K.marked(was.text, area.value, area.value.slice(0, area.selectionStart).split('\n').length - 1) : null;
        mark.hidden = !c || !c.now;
        if (c) { mark.style.top = 10 + c.from * LINE + 'px'; mark.style.height = c.now * LINE + 'px'; }
        var un = K.unseen(area.value, was.latin1);
        var says = un ? N(un.turns ? 'text_turns' : 'text_unseen', un.count).split('{{line}}').join(un.line) : '';
        if (note.textContent !== says) note.textContent = says;
        note.hidden = !un;
        drawState();
      }
      function drawState() {
        state.textContent = saving ? T('text_saving') : dirty ? T('text_dirty') : !S.write ? T('read_only') : '';
        drops.disabled = saves.disabled = saving || !dirty;
        area.readOnly = saving || !S.write;
      }
      function follow() { numbers.style.transform = 'translateY(' + -area.scrollTop + 'px)'; mark.style.transform = 'translateY(' + -area.scrollTop + 'px)'; }
      var soon = 0;
      area.addEventListener('input', function () { dirty = true; cancelAnimationFrame(soon); soon = requestAnimationFrame(drawLines); });
      area.addEventListener('scroll', follow);
      page.onkeydown = function (e) {
        e.stopPropagation(); // not the terminal's
        if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') { e.preventDefault(); if (!saves.disabled) save(); }
      };

      function showName() { title.textContent = me.name; title.title = r.path || me.name; area.setAttribute('aria-label', me.name); }
      function revert() {
        sure(T('text_drop_title'), [el('p', { text: T('text_lost', { name: me.name }) })], T('text_drop')).then(function (y) { if (y && edit === me) { area.value = was.text; drawLines(); area.focus(); } });
      }
      function leave() {
        if (saving) return;
        drawLines();
        if (!dirty) { endEdit(); return; }
        ask(T('text_leave', { name: me.name }), [el('p', { text: T('text_leave_text') })], [{ text: T('text_drop'), cls: 'is-danger', value: 'drop' }, { text: T('text_save'), cls: 'is-pri', value: 'save' }]).then(function (v) {
          if (edit !== me) return;
          if (v === 'drop') endEdit();
          if (v === 'save') save(function () { if (edit === me && !dirty) endEdit(); });
        });
      }
      me.end = function () { if (back && back.isConnected) back.focus(); };

      /** The bytes to the device: an upload that replaces the file, if it is still the one that was opened. */
      function put(bytes, a, stampNow) {
        var u = null;
        return act(w, 'upload', Object.assign({ size: bytes.length }, a)).then(function (x) {
          u = x;
          return bytes.length ? sendText(w, u, bytes) : null;
        }).then(function () {
          return act(w, 'upload_finish', { upload: u.upload, stamp: stampNow });
        }).then(function (x) { x.name = u.name; return x; }, function (e) { if (u) takeAway({ w: w }, u, 0); throw e; });
      }
      function save(then) {
        if (saving) return null;
        var text = area.value;
        var bytes = K.textBack(was, text, utf8);
        if (!bytes) {
          return ask(T('text_utf8_title'), [el('p', { text: T('text_utf8') })], [{ text: T('text_utf8_do'), cls: 'is-pri', value: true }]).then(function (y) { if (y && edit === me) { utf8 = true; save(then); } });
        }
        if (bytes.length > TEXT_MAX) return tell(T('text_not_saved'), T('text_grown'));
        if (!warned) {
          return ask(r.danger === 'login' ? T('text_login_title', { name: me.name }) : T('text_system_title', { name: me.name }), [el('p', { text: r.danger === 'login' ? T('text_login') : T('text_system') }), r.gap ? el('p', { text: T('text_gap') }) : null], [{ text: T('text_save'), cls: 'is-pri', value: true }]).then(function (y) { if (y && edit === me) { warned = true; save(then); } });
        }
        if (!unlocked) {
          return ask(T('text_locked_title', { name: me.name }), [el('p', { text: T('text_locked') })], [{ text: T('text_locked_do'), cls: 'is-pri', value: true }]).then(function (y) { if (y && edit === me) { unlocked = true; save(then); } });
        }
        if (r.links > 1) {
          return ask(T('text_links_title', { name: me.name }), [el('p', { text: N('text_links', r.links - 1) })], [{ text: T('text_locked_do'), cls: 'is-pri', value: true }]).then(function (y) { if (y && edit === me) { r.links = 0; save(then); } });
        }
        return store(text, bytes, { dir: r.dir, id: r.id, taken: 'replace', stamp: r.stamp }, then);
      }
      /** x: where it lies now and its stamp; now: the text as it is there. */
      function saved(x, now) {
        r.id = x.id;
        r.stamp = x.stamp;
        if (x.rights) r.rights = x.rights;
        was = now;
        utf8 = false;
        live.textContent = T('text_saved', { name: me.name });
        after(w);
      }
      function sent(x, bytes) { saved(x, K.textOf(bytes, was.latin1 && !utf8)); }
      function store(text, bytes, a, then) {
        saving = true;
        drawState();
        var got = null;
        return during(put(bytes, a)).then(function (x) { got = x; sent(x, bytes); }, function (e) { return refused(e, text, bytes); }).then(function () { saving = false; if (edit === me) drawLines(); return got && rightsOf(got); }).then(function () { if (then) then(); });
      }
      function refused(e, text, bytes) {
        if (e.code === 'keeps_owner') {
          return ask(T('text_not_saved'), [el('p', { text: T(w.root ? 'text_keeps_group' : 'err_keeps_owner') + (S.sudo && !w.root ? ' ' + T('text_as_root') : '') + ' ' + T('text_kept') })], [{ text: T('text_copy'), cls: 'is-pri', value: true }]).then(function (y) { return y && edit === me ? asCopy(bytes) : null; });
        }
        if (e.code !== 'stale') return tell(T('text_not_saved'), say(e.code, me.name, w) + '\n' + T('text_kept'));
        return act(w, 'text', { dir: r.dir, id: r.id }).then(function (n) {
          // it is what we wanted: our own answer was lost on the way, or somebody had the same idea
          var there = K.textIn(n.text, n.latin1);
          if (there.text === text) { saved(n, there); return null; }
          return conflict(n, null, text, bytes);
        }, function (x) { return conflict(null, x.code, text, bytes); });
      }
      function asCopy(bytes) {
        var got = {};
        return during(put(bytes, { dir: r.dir, id: r.id, taken: 'both', rights: r.rights })).then(function (x) { got = x; me.name = x.name; showName(); return act(w, 'text', { dir: r.dir, id: x.id }); }).then(function (n) { r = n; unlocked = warned = true; saved(n, K.textIn(n.text, n.latin1)); return rightsOf(got); }, function (x) { return tell(T('text_not_saved'), say(x.code, me.name, w) + '\n' + T('text_kept')); });
      }
      /** Saved, but not with the rights that were meant */
      function rightsOf(x) { var n = (x.tight ? [T('text_tight')] : []).concat(notes(x)); return n.length ? tell(T('text_saved', { name: me.name }), n.join('\n')) : null; }
      /** Somebody else wrote meanwhile. now: what is there; else `code`, why it cannot be shown. */
      function conflict(now, code, text, bytes) {
        var gone = code === 'not_found';
        var other = !!now && now.rights !== r.rights; // whose it is or who may read it
        var there = now ? K.textIn(now.text, now.latin1) : null;
        var says = gone ? T('text_gone') : !now ? say(code, null, w) : [there.text === was.text && other ? '' : T('text_stale', { when: K.when(now.mtime, o.lang) }), other ? T('text_stale_rights') : ''].filter(Boolean).join(' ');
        return ask(T(gone ? 'text_gone_title' : 'text_stale_title', { name: me.name }), [el('p', { text: says + ' ' + T('text_kept') })], [
          { text: T('text_copy'), value: 'copy' },
          now ? { text: T('text_reload'), value: 'reload' } : null,
          now || gone ? { text: T(gone ? 'text_save' : 'text_replace'), cls: gone ? 'is-pri' : 'is-danger', value: 'replace' } : null,
        ].filter(Boolean)).then(function (v) {
          if (!v || edit !== me) return null;
          if (v === 'reload') { edit = null; startEdit(w, me.name, now); edit.end = me.end; return null; }
          if (v === 'copy') return asCopy(bytes);
          var got = {};
          return during(put(bytes, gone ? { dir: r.dir, id: r.id, taken: 'ask', rights: r.rights } : { dir: r.dir, id: r.id, taken: 'replace', stamp: now.stamp })).then(function (x) {
            if (now) r.rights = now.rights;
            got = x;
            return x.stamp ? x : act(w, 'text', { dir: r.dir, id: x.id });
          }).then(function (x) { sent(x, bytes); return rightsOf(got); }, function (x) { return refused(x, text, bytes); });
        });
      }

      clear(page);
      page.appendChild(el('header', { class: 'rf-head' }, [round('back', T('text_back'), leave, 'rf-back-on'), el('h2', { class: 'rf-title' }, [title]), state, S.write ? drops : null, S.write ? saves : null]));
      page.appendChild(note);
      page.appendChild(el('div', { class: 'rf-sheet' }, [el('div', { class: 'rf-gutter' }, [numbers]), el('div', { class: 'rf-paper' }, [mark, area])]));
      showName();
      edit = me;
      host.classList.add('is-editing');
      page.hidden = false;
      drawLines();
      live.textContent = T('opened', { name: name });
      area.focus({ preventScroll: true });
      area.setSelectionRange(0, 0);
      area.scrollTop = 0;
      follow();
    }
    function endEdit() {
      var was = edit;
      edit = null;
      clear(page).hidden = true;
      page.onkeydown = null;
      host.classList.remove('is-editing');
      if (was) was.end();
    }
    /** All of it in one piece: it is small. Broken off: again a few times, the server says where it stands. */
    function sendText(w, u, bytes) {
      var j = { w: w, root: w.root, file: new Blob([bytes]), size: bytes.length };
      var tries = 0;
      return (function next(at) {
        if (at >= bytes.length) return Promise.resolve();
        return sendPart(j, u, at, bytes.length).then(next, function (e) {
          if (e.code === 'offset' && e.at != null && e.at !== at) return next(e.at);
          if (!K.again(e.code) || tries >= 3) throw e;
          return wait(K.backoff(tries++)).then(function () { return next(at); });
        });
      }(0));
    }

    // ─── rights ───
    /** Who may do what with one file or folder: three lines to tick, as numbers below for those who know them. */
    function showRights(e) {
      var w = hereOf(e);
      act(w, 'rights', { id: e.id }).then(function (r) { if (w.turn === S.turn) askRights(w, e, r); }, function (x) { tell(T('rights'), say(x.code, e.name, w)); });
    }
    function askRights(w, e, r) {
      var dir = r.type === 'dir';
      var mode = r.mode;
      var off = !r.mine;
      var code = el('code', { 'aria-live': 'polite' });
      var warn = el('p', { class: 'rf-err rf-special', role: 'alert' });
      var go = null;
      function paint() {
        code.textContent = T('rights_code', { mode: ('00' + mode.toString(8)).slice(mode > 511 ? -4 : -3) });
        var adds = mode & ~r.mode & 3072;
        warn.textContent = adds ? T(dir ? 'rights_special_dir' : 'rights_special', { owner: adds & 2048 ? r.owner : r.group }) : '';
        if (go) { go.disabled = mode === r.mode; go.classList.toggle('is-danger', !!adds); go.classList.toggle('is-pri', !adds); }
      }
      function box(bit, label) {
        var b = el('input', { type: 'checkbox', checked: !!(mode & bit), disabled: off, 'aria-label': label, on: { change: function () { mode = b.checked ? mode | bit : mode & ~bit; paint(); } } });
        return b;
      }
      var cols = [T('rights_read'), T('rights_write'), T(dir ? 'rights_enter' : 'rights_run')];
      var lines = [[T('rights_owner', { name: r.owner }), 6], [T('rights_group', { name: r.group }), 3], [T('rights_others'), 0]];
      var table = el('div', { class: 'rf-rights', role: 'table', 'aria-label': T('rights') }, [el('div', { role: 'row' }, [el('span', { role: 'columnheader', text: '' })].concat(cols.map(function (c) { return el('span', { role: 'columnheader', text: c }); })))]
        .concat(lines.map(function (l) {
          return el('div', { role: 'row' }, [el('span', { role: 'rowheader', text: l[0] })].concat([4, 2, 1].map(function (b, i) { return el('label', { role: 'cell' }, [box(b << l[1], l[0] + ': ' + cols[i])]); })));
        })));
      // what is special stays away, unless it is there
      var more = el('details', { class: 'rf-more', open: r.mode > 511 }, [el('summary', { text: T('rights_more') })].concat([
        // without a meaning here: only shown when it is set
        dir && !(r.mode & 2048) ? null : [2048, T('rights_setuid', { owner: r.owner })],
        [1024, dir ? T('rights_setgid_dir', { group: r.group }) : T('rights_setgid', { group: r.group })],
        !dir && !(r.mode & 512) ? null : [512, T('rights_sticky')],
      ].map(function (x) { return x ? el('label', { class: 'rf-check' }, [box(x[0], x[1]), el('span', { text: x[1] })]) : null; })));
      var body = [el('p', { text: T(dir ? 'rights_dir' : 'rights_file') }), table, code, off && !(r.mode > 511) ? null : more, warn,
        off ? el('p', { text: !S.write ? T('read_only') : S.sudo && !S.root ? T('rights_not_mine_root', { owner: r.owner }) : T('rights_not_mine', { owner: r.owner }) }) : dir ? el('p', { text: T('rights_only_itself') }) : null];
      var p = ask(off ? T('rights_look') + ': ' + e.name : T('rights_title', { name: e.name }), body, off ? [] : [{ text: T('rights_do'), cls: 'is-pri', get: function () { return true; }, bind: function (b) { go = b; } }]);
      paint();
      p.then(function (y) { if (y) setRights(w, e, r, mode, { special: !!(mode & ~r.mode & 3072) }); });
    }
    /** The server asks for what the person has to agree to: a folder of the system, or that nobody gets in any more. */
    function setRights(w, e, r, mode, yes) {
      return during(act(w, 'chmod', Object.assign({ id: e.id, mode: mode, seen: r.mode }, yes))).then(function () {
        live.textContent = T('rights_done', { name: e.name });
        return after(w);
      }, function (x) {
        if (x.code === 'system' && !yes.confirm) return typeName(e, T('rights_system', { name: e.name }), T('rights_do')).then(function (v) { return v ? setRights(w, e, r, mode, Object.assign({}, yes, { confirm: v })) : null; });
        if (x.code === 'login' && !yes.login) return sure(T('rights_login_title'), [el('p', { class: 'rf-err', text: T('rights_login') })], T('rights_login_do')).then(function (y) { return y ? setRights(w, e, r, mode, Object.assign({}, yes, { login: true })) : null; });
        return tell(T('rights'), say(x.code, e.name, w)).then(function () { return x.code === 'changed' ? showRights(e) : null; });
      });
    }

    // ─── searching ───
    /** Names below the folder that is shown. S.find: { w, text, name, items, input, id, run, r } */
    function startFind() {
      var name = S.crumbs[S.crumbs.length - 1].name;
      var input = el('input', { class: 'rf-in', type: 'search', maxlength: 100, autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', enterkeyhint: 'search', 'aria-label': T('find_in', { name: name }), placeholder: T('find_in', { name: name }) });
      input.addEventListener('keydown', function (e) {
        e.stopPropagation();
        if (e.key === 'Enter') { e.preventDefault(); if (input.value.trim()) seek(input.value.trim()); }
        if (e.key === 'Escape') { e.preventDefault(); endFind(); }
      });
      S.picked = {};
      S.find = { w: here(), text: '', name: name, items: [], input: input, run: 0, on: false, r: null, error: null };
      draw();
      input.focus();
    }
    /** Nobody asks any more, the search on the server ends. */
    function haltFind() {
      var f = S.find;
      if (!f) return;
      f.run++;
      f.on = false;
      if (f.id) act(f.w, 'find_stop', { search: f.id }).catch(function () { /* it ends by itself */ });
      f.id = null;
    }
    function noFind() { haltFind(); S.find = null; }
    function endFind() { noFind(); findBtn.focus(); open(S.dir); }
    function seek(text) {
      var f = S.find;
      if (!text) return;
      haltFind();
      var mine = f.run;
      Object.assign(f, { text: text, items: [], on: true, r: null, error: null });
      f.input.value = text;
      draw();
      var is = function () { return S.find === f && f.run === mine; };
      act(f.w, 'find', { text: text, hidden: S.hidden }).then(function (x) {
        if (!is()) return null;
        f.id = x.search;
        return (function next() {
          return act(f.w, 'find_go', { search: x.search }).then(function (r) {
            if (!is()) return null;
            f.r = r;
            f.items = f.items.concat(r.found);
            if (!r.done) { drawFound(r.found); return next(); }
            f.on = false;
            f.id = null;
            drawFound(r.found);
            live.textContent = findSays().join(' ');
            return null;
          });
        }());
      }).catch(function (e) { if (is()) { f.on = false; f.error = e.code; drawFound([]); } });
    }
    /** How it stands: what was found, and above all what nobody looked at. */
    function findSays() {
      var f = S.find;
      var r = f.r;
      if (f.on || !r) return f.on ? [T('find_on', { n: (r ? r.seen : 0).toLocaleString(o.lang) })] : f.error ? [] : [T('find_stopped')];
      var says = [f.items.length ? N('found', f.items.length) : T('found_none')];
      var l = r.left;
      if (!r.done) says.push(T('find_stopped'));
      else if (r.over !== 'end') says.push(T('find_over_' + r.over));
      if (l.denied) says.push(N('find_denied', l.denied));
      if (l.long || l.depth) says.push(N('find_long', l.long + l.depth));
      if (l.made_up) says.push(T('find_made_up'));
      if (l.hidden) says.push(T('find_hidden'));
      return says;
    }
    /** Not everything was looked at: it stands above the list, not to be missed. */
    function findPart() { var f = S.find; var r = f.r; return !f.on && f.text && !f.error && (!r || !r.done || r.over !== 'end' || r.left.denied || r.left.long || r.left.depth); }
    function drawFind() {
      var f = S.find;
      crumbs.appendChild(el('button', { on: { click: endFind } }, [icon('back', 15), el('span', { text: T('find_back', { name: f.name }) })]));
      tools.appendChild(el('div', { class: 'rf-find' }, [f.input, f.on ? el('button', { class: 'rf-btn', text: T('find_stop'), on: { click: function () { haltFind(); draw(); f.input.focus(); } } })
        : el('button', { class: 'rf-btn is-pri', on: { click: function () { if (f.input.value.trim()) seek(f.input.value.trim()); else f.input.focus(); } } }, [icon('find', 15), T('find')])]));
      f.note = el('p', { class: 'rf-gate' });
      f.ul = el('ul', { class: 'rf-list', hidden: true });
      f.none = el('div', { class: 'rf-empty' });
      main.appendChild(f.note);
      main.appendChild(f.ul);
      main.appendChild(f.none);
      f.shown = 0;
      showFound();
      foot.appendChild(who() || el('span'));
    }
    /** New ones came: they are added, nothing that is there moves. */
    function drawFound() {
      if (S.find.on && S.find.ul && S.find.ul.isConnected) { showFound(); return; }
      var typing = document.activeElement === S.find.input;
      var top = main.scrollTop;
      draw();
      main.scrollTop = top;
      if (typing) S.find.input.focus();
    }
    function showFound() {
      var f = S.find;
      f.items.slice(f.shown).forEach(function (e) { f.ul.appendChild(row(e, 0, f.items)); });
      f.shown = f.items.length;
      f.ul.hidden = !f.shown;
      var says = f.error ? [say(f.error, null, f.w)] : f.text ? findSays() : [];
      clear(f.note).hidden = !says.length || !(f.on || f.shown || findPart() || f.error);
      f.note.classList.toggle('is-part', !!findPart());
      if (findPart()) f.note.appendChild(el('b', { text: T('find_part') + ' ' }));
      f.note.appendChild(document.createTextNode(says.join(' ')));
      clear(f.none).hidden = !!f.shown || f.on || !!f.error;
      if (!f.none.hidden) { f.none.appendChild(icon('find', 26)); f.none.appendChild(el('p', { text: f.text ? f.r && f.r.done ? T('found_none') + (findPart() || !f.r.left.hidden ? '' : ' ' + T('find_hidden')) : T('find_stopped') : T('find_hint') })); }
    }

    // ─── bin ───
    function binDo(w, what, items) {
      var all = S.items;
      return (items ? inPieces(w, 'bin_do', { what: what }, items.map(function (i) { return i.id; })) : during(act(w, 'bin_do', { what: what }))).then(function (r) {
        var f = r.failed || [];
        var of = items || all;
        return after(w).then(function () {
          if (what === 'restore' && r.done.length) live.textContent = N('restored', r.done.length);
          if (r.error) return tell(T('bin'), partly(r, w));
          return f.length ? tell(T('bin'), f.slice(0, 5).map(function (x) { return say(x.code, (of.filter(function (i) { return i.id === x.id; })[0] || {}).name, w); }).join('\n')) : null;
        });
      }).catch(function (e) { return tell(T('bin'), say(e.code, null, w)); });
    }
    function binRow(i) {
      return el('li', { class: 'rf-row is-bin' }, [
        el('span', { class: 'rf-ic is-' + K.kind(i) }, [icon(K.kind(i))]),
        el('span', { class: 'rf-nm' }, [el('b', { text: i.name }), el('small', { text: [i.whose ? T('bin_whose', { name: i.whose }) : '', i.at ? T('bin_at', { when: K.when(i.at / 1000, o.lang) }) : '', i.from ? T('bin_from', { path: i.from }) : ''].filter(Boolean).join(' · ') })]),
        S.write && i.from ? el('button', { class: 'rf-btn is-sm', 'aria-label': T('restore_name', { name: i.name }), text: T('restore'), on: { click: function () { binDo(here(), 'restore', [i]); } } }) : null,
        S.write ? round('trash', T('delete_forever_name', { name: i.name }), function () {
          var w = here();
          sure(T('del_title_one', { name: i.name }), [el('p', { text: T('forever_text') })], T('delete_forever')).then(function (y) { if (y) binDo(w, 'remove', [i]); });
        }) : null]);
    }
    function drawBin() {
      crumbs.appendChild(el('button', { on: { click: function () { open(S.dir); } } }, [icon('back', 15), el('span', { text: T('bin_back') })]));
      crumbs.appendChild(el('b', { text: T('bin') }));
      if (S.write && S.items.length && !S.unread) { // with one of the two unread it is refused
        tools.appendChild(el('button', { class: 'rf-btn', on: { click: function () {
          var w = here();
          sure(T('bin_empty'), [el('p', { text: N('bin_empty_text', S.items.length) })], T('bin_empty')).then(function (y) { if (y) binDo(w, 'empty'); });
        } } }, [icon('trash', 15), T('bin_empty')]));
      }
      if (S.unread) main.appendChild(el('p', { class: 'rf-err', role: 'alert', text: (S.unread === 'account_trash' ? '' : T('bin_unread') + ' ') + say(S.unread, null, here()) }));
      main.appendChild(S.items.length ? el('ul', { class: 'rf-list' }, S.items.map(binRow)) : el('div', { class: 'rf-empty' }, [icon('trash', 26), el('p', { text: T('bin_none') })]));
      foot.appendChild(el('span', { text: T('bin_days') }));
    }

    // ─── drawing ───
    /** The path as buttons into `nav`; to(dir): one was chosen. */
    function crumbsOf(nav, list, to) {
      list.forEach(function (c, i) {
        if (i) nav.appendChild(el('i', { 'aria-hidden': 'true', text: '›' }));
        if (i && i === list.length - 1) nav.appendChild(el('b', { 'aria-current': 'page', text: c.name }));
        else nav.appendChild(el('button', { 'aria-label': i ? null : T('top'), on: { click: function () { to(c.dir); } } }, [i ? el('span', { text: c.name }) : icon('home', 15)]));
      });
    }
    function draw() {
      var top = main.scrollTop;
      main.onscroll = null; // of the list before: it would go on drawing into what comes now
      [crumbs, tools, main, foot].forEach(clear);
      if (S.fault) { drawFault(); return; }
      if (S.bin) { drawBin(); return; }
      if (S.find) { drawFind(); return; }
      crumbsOf(crumbs, S.crumbs, open);
      crumbs.scrollLeft = crumbs.scrollWidth;
      drawTools();
      var list = shown();
      drawList(list, top);
      main.scrollTop = top;
      if (S.more) foot.appendChild(el('span', { text: T('too_many', { n: S.entries.length.toLocaleString(o.lang) }) }));
      else foot.appendChild(who() || el('span', { text: N('entries', list.length) }));
      var by = whoChanges();
      if (by) foot.appendChild(by);
      if (S.free != null) foot.appendChild(el('span', { text: T('free', { size: K.size(S.free, o.lang) }) }));
    }
    function drawTools() {
      clear(tools);
      var p = chosen();
      if (p.length) drawSelection(p);
      else if (S.write) {
        tools.appendChild(el('button', { class: 'rf-btn is-pri', on: { click: function () { pickFor = here(); pickFiles.click(); } } }, [icon('up', 15), T('upload')]));
        tools.appendChild(el('button', { class: 'rf-btn', on: { click: newFolder } }, [icon('plus', 15), T('new_folder')]));
        tools.appendChild(el('button', { class: 'rf-btn rf-more-room', on: { click: newFile } }, [icon('file', 15), T('new_file')]));
      } else tools.appendChild(el('span', { class: 'rf-note', text: T('read_only') }));
    }
    /** Ticks changed: only the rows concerned and the tools, never the whole list. */
    function picked(list, some) {
      some.forEach(function (e) {
        var r = rows[e.id];
        if (!r) return;
        r.tick.checked = !!S.picked[e.id];
        r.li.classList.toggle('is-on', r.tick.checked);
      });
      if (bar) {
        var n = list.filter(function (e) { return S.picked[e.id]; }).length;
        bar.checked = n === list.length;
        bar.indeterminate = n > 0 && n < list.length;
      }
      drawTools();
    }
    /** „Angemeldet als demo“ / „Konto demo, gerade als root“, the name in bold; null when the account is not known. */
    function who() {
      if (!S.account) return null;
      var t = T(S.root ? 'signed_root' : 'signed_in').split('{{account}}');
      return el('span', null, [t[0], el('b', { text: S.account }), t[1], S.root ? el('b', { class: 'is-root', text: 'root' }) : null]);
    }
    /** As root: who changes something in this folder, when it is not simply root */
    function whoChanges() {
      var w = S.way && S.way.way;
      var text = w === 'move' ? T('way_move') : w === 'account' ? T('way_account', { name: S.way.as }) : w === 'lost' ? T('way_lost', { name: S.way.as }) : '';
      return text && !S.fault && !S.bin ? el('span', { class: 'rf-way' + (w === 'lost' ? ' is-lost' : ''), text: text }) : null;
    }
    function drawFault() {
      var c = S.fault.code;
      var over = c === 'root_over';
      var denied = c === 'denied' || over;
      var rise = denied && S.sudo && !S.root;
      main.appendChild(el('div', { class: 'rf-empty is-err', role: 'alert' }, [
        el('span', { class: 'rf-big' }, [icon(denied ? 'lock' : 'close', 26)]),
        el('h3', { text: T(over ? 'root_over_title' : denied ? 'denied_title' : 'fault_title') }), el('p', { text: over || !denied || S.root ? say(c, null, here()) : S.account ? T('denied_as', { account: S.account }) : T('denied_text') }),
        el('div', { class: 'rf-acts' }, [
          !S.over && S.home && S.fault.dir !== S.home ? el('button', { class: 'rf-btn' + (denied && !rise ? ' is-pri' : ''), text: S.account && !S.root ? T('to_account', { account: S.account }) : T('to_home'), on: { click: function () { open(S.home); } } }) : null,
          rise ? el('button', { class: 'rf-btn is-pri', on: { click: becomeRoot } }, [icon('shield', 15), T('root_open')]) : null,
          S.over || denied ? null : el('button', { class: 'rf-btn is-pri', text: T('retry'), on: { click: function () { if (S.fault.dir && c !== 'idle') open(S.fault.dir); else begin(); } } })])]));
      if (S.account && !S.over) foot.appendChild(who());
    }
    function drawSelection(p) {
      var bytes = p.reduce(function (n, e) { return n + (e.type === 'file' && e.size ? e.size : 0); }, 0);
      var one = p.length === 1 ? p[0] : null;
      var b = function (name, key, cls, fn) { return el('button', { class: 'rf-btn' + cls, 'aria-label': T(key), title: T(key), on: { click: fn } }, [icon(name, 15), el('span', { text: T(key) })]); };
      var more = b('more', 'more', '', function () { openMenu(more, (one ? menuOf(one) : menuOfMany(p)).filter(function (i) { return !i.danger; })); });
      more.setAttribute('aria-haspopup', 'menu');
      tools.appendChild(el('div', { class: 'rf-sel' }, [
        el('b', { text: N('picked', p.length) }), el('small', { text: bytes ? K.size(bytes, o.lang) : '' }), el('span', { class: 'rf-grow' }),
        one && K.isFile(one) ? b('down', 'download', '', function () { download(one); }) : b('down', 'download_zip', '', function () { zip(p); }),
        S.write ? b('trash', 'delete', ' is-red', function () { remove(p); }) : null,
        S.write ? more : null,
        round('close', T('pick_none'), function () { S.picked = {}; var l = shown(); picked(l, l); })]));
    }
    function menuOf(e) {
      return [
        K.isFolder(e) ? { icon: 'folder', text: T('open'), run: function () { enter(e); } } : null,
        e.dir ? { icon: 'folder', text: T('find_place'), run: function () { open(e.dir); } } : null,
        K.maybeText(e) ? { icon: 'text', text: T(S.write ? 'text_edit' : 'text_view'), run: function () { showText(e); } } : null,
        K.maybePicture(e) ? { icon: 'image', text: T('text_view'), run: function () { showPicture(e); } } : null,
        K.isFile(e) && !(S.picked[e.id] && chosen().length > 1) ? { icon: 'down', text: T('download'), run: function () { download(e); } } : null,
      ].concat(onDevice(S.picked[e.id] ? chosen() : [e]), [
        S.write ? { icon: 'edit', text: T('rename'), run: function () { rename(e); } } : null,
        e.type === 'file' || e.type === 'dir' ? { icon: 'lock', text: T(S.write ? 'rights' : 'rights_look'), run: function () { showRights(e); } } : null,
      ], pathInto(S.picked[e.id] ? chosen() : [e]), [
        S.write ? { icon: 'trash', text: T('delete'), danger: true, run: function () { remove(S.picked[e.id] ? chosen() : [e]); } } : null,
      ]).filter(Boolean);
    }
    /** What goes with one entry and with many. */
    function menuOfMany(list) {
      return onDevice(list).concat(pathInto(list));
    }
    function pathInto(list) {
      return o.insert && list.length <= 100 ? [{ icon: 'term', text: N('path_insert', list.length), run: function () { insertPath(list); } }] : [];
    }
    /** The paths as words for the line that is being typed in the terminal. Nothing is run: that is up to the person. */
    function insertPath(list) {
      var words = list.map(function (e) { return K.shellPath(e.dir || S.dir, e.id); });
      if (!o.insert(words.join(' ') + ' ')) { tell(N('path_insert', list.length), T('path_offline')); return; }
      live.textContent = N('path_done', list.length);
      if (o.covers && o.covers()) close(); // on a phone the terminal lies below
    }
    function onDevice(list) {
      var pack = list.length > 1 || K.isFolder(list[0]) ? [{ icon: 'down', text: T('download_zip'), run: function () { zip(list); } }] : [];
      if (!S.write) return pack;
      return pack.concat([
        { icon: 'copy', text: T('copy_to'), run: function () { paste(list, false); } },
        { icon: 'move', text: T('move_to'), run: function () { paste(list, true); } },
      ]);
    }
    /** Open the folder of an entry: the path of this folder and its name, as bytes. */
    function enter(e) { open(K.within(e.dir || S.dir, e.id)); }
    function use(e) {
      if (K.isFolder(e)) enter(e);
      else if (K.maybeText(e)) showText(e);
      else if (K.maybePicture(e)) showPicture(e);
      else if (K.isFile(e)) download(e);
      else tell(e.name, T(e.type === 'link' ? 'link_gone' : 'err_not_file'));
    }
    function sortHead(by, cls) {
      var on = S.by === by;
      return el('button', { class: cls, 'aria-label': T('sort_' + by) + (on ? ', ' + T(S.desc ? 'sort_down' : 'sort_up') : ''), on: { click: function () { S.desc = on ? !S.desc : false; S.by = by; draw(); } } },
        [T('col_' + by), on ? el('i', { 'aria-hidden': 'true', text: S.desc ? ' ↓' : ' ↑' }) : null]);
    }
    function row(e, i, list) {
      var k = K.kind(e);
      var more = round('more', T('more_of', { name: e.name }), function () { openMenu(more, menuOf(e)); });
      more.setAttribute('aria-haspopup', 'menu');
      var bytes = e.type === 'file' ? K.size(e.size, o.lang) : '';
      var date = K.when(e.mtime, o.lang);
      var last = S.root ? e.owner || '' : bytes; // the owner takes the place of the size
      var tick = el('input', { type: 'checkbox', checked: !!S.picked[e.id], 'aria-label': T('pick_name', { name: e.name }), on: { click: function (ev) {
        // Shift: everything between the last tick and this one
        var some = ev.shiftKey && S.last != null ? list.slice(Math.min(S.last, i), Math.max(S.last, i) + 1) : [e];
        some.forEach(function (x) { S.picked[x.id] = tick.checked; });
        S.last = i;
        picked(list, some);
      } } });
      var li = el('li', { class: 'rf-row' + (e.dir ? ' is-found' : '') + (!e.dir && S.picked[e.id] ? ' is-on' : ''), on: { contextmenu: function (ev) { ev.preventDefault(); openMenu({ x: ev.clientX, y: ev.clientY }, menuOf(e)); } } }, [
        e.dir ? el('span') : el('label', { class: 'rf-tick' }, [tick]),
        el('button', { class: 'rf-open', title: e.link ? T('link_to', { path: e.link.target || '?' }) : e.name, on: { click: function () { use(e); } } }, [
          el('span', { class: 'rf-ic is-' + k }, [icon(k)]),
          el('span', { class: 'rf-nm' }, [el('b', { text: e.name }), el('small', { class: e.link || e.dir ? null : 'rf-sub', text: e.dir ? T('find_where', { path: e.where || S.find.name }) : e.link ? '→ ' + (e.link.target || '?') : [last, date].filter(Boolean).join(' · ') })]),
          e.replaced ? el('span', { class: 'rf-mark', text: T('replaced') }) : null]),
        el('span', { class: 'rf-c2', text: date }), el('span', { class: 'rf-c3', text: last, title: S.root ? last : null }), more]);
      if (!e.dir) rows[e.id] = { li: li, tick: tick };
      return li;
    }
    function drawList(list, top) {
      rows = {};
      bar = null;
      if (!list.length) {
        main.appendChild(el('div', { class: 'rf-empty' }, [icon('folder', 26), el('p', { text: T(S.entries.length ? 'only_hidden' : 'empty') })]));
        return;
      }
      var n = list.filter(function (e) { return S.picked[e.id]; }).length;
      var all = el('input', { type: 'checkbox', checked: n === list.length, indeterminate: n > 0 && n < list.length, 'aria-label': T('pick_all'), on: { change: function () { var on = all.checked; S.picked = {}; if (on) list.forEach(function (e) { S.picked[e.id] = true; }); picked(list, list); } } });
      bar = all;
      var head = el('li', { class: 'rf-row is-head' }, [el('label', { class: 'rf-tick' }, [all]), sortHead('name', 'rf-c1'), sortHead('mtime', 'rf-c2'), S.root ? sortHead('owner', 'rf-c3') : sortHead('size', 'rf-c3'), el('span')]);
      var ul = el('ul', { class: 'rf-list' }, [head]);
      main.appendChild(ul);
      var at = 0;
      function more() {
        var some = document.createDocumentFragment();
        for (var end = Math.min(list.length, at + STEP); at < end; at++) some.appendChild(row(list[at], at, list));
        ul.appendChild(some);
      }
      function near() { return at < list.length && main.scrollTop + 2 * main.clientHeight > main.scrollHeight - 200; }
      // as far as it was drawn before, so that the place stays
      do more(); while (at < list.length && top && main.scrollHeight < top + main.clientHeight);
      main.onscroll = at < list.length ? function () { while (near()) more(); if (at >= list.length) main.onscroll = null; } : null;
    }

    // ─── uploads ───
    function add(list, w) {
      if (!list.length || !S.write || !w || !w.dir) return;
      if (!w.root || !S.ask || w.turn !== S.turn || w.dir !== S.dir) { put(w, list, w.root ? 'folder' : undefined); return; }
      whose(list.length).then(function (owner) { if (owner) put(w, list, owner); });
    }
    /** As administrator into a folder of somebody else → 'folder' | 'root' | 'account' | null */
    function whose(n, made) {
      var name = S.crumbs[S.crumbs.length - 1].name;
      var pick = 'folder';
      var t = T(made ? 'whose_new' : 'whose_text', { name: name }).split('{{owner}}');
      var kinds = [['folder', T('whose_folder', { owner: S.owner })], ['root', 'root']].concat(S.account && S.account !== S.owner ? [['account', S.account]] : []);
      var first = null;
      var box = el('div', { class: 'rf-radio', role: 'radiogroup', 'aria-label': N('whose', n) }, kinds.map(function (k) {
        var r = el('input', { type: 'radio', name: 'rf-whose', value: k[0], checked: k[0] === pick, on: { change: function () { pick = k[0]; } } });
        first = first || r;
        return el('label', null, [r, el('span', { text: k[1] })]);
      }));
      return ask(N('whose', n), [el('p', null, [t[0], el('b', { text: S.owner }), t[1]]), box], [{ text: T(made ? 'create' : 'upload'), cls: 'is-pri', enter: true, get: function () { return pick; } }], first);
    }
    function put(w, list, owner) {
      var made = {};
      list.forEach(function (x) { jobs.push({ file: x.file, name: x.folders.concat(x.file ? x.file.name : []).join('/'), folders: x.folders, dir: w.dir, root: w.root, w: w, owner: owner, made: made, size: x.file ? x.file.size : 0, sent: 0, state: 'wait' }); });
      drawUps();
      work();
    }
    function check(j) { if (j.state === 'stopped') throw fault('stopped'); }
    function active(j) { return j.state === 'wait' || j.state === 'run'; }

    /** A request of an upload: as whom it began, whatever the page shows meanwhile. */
    function actOf(j, op, a) { return act(j.w, op, a); }
    /** The folder a file goes to: the one that was open, in it the folders of the upload. */
    function folderOf(j) {
      if (!j.folders.length) return Promise.resolve(j.dir);
      var key = '/' + j.folders.join('/');
      if (!j.made[key]) j.made[key] = actOf(j, 'folders', { dir: j.dir, names: j.folders, owner: j.owner }).then(function (r) { count(r); return r.dir; }, function (e) { delete j.made[key]; throw e; });
      return j.made[key];
    }
    /** → { upload, part } | null (skipped) */
    function begun(j, dir, taken) {
      return actOf(j, 'upload', { dir: dir, name: j.file.name, size: j.size, taken: taken, owner: j.owner }).catch(function (e) {
        if (e.code !== 'exists' || taken !== 'ask') throw e;
        if (always) return always === 'skip' ? null : begun(j, dir, always);
        var all = el('input', { type: 'checkbox' });
        var left = jobs.some(function (x) { return x.state === 'wait'; });
        var pick = function (v) { return function () { if (all.checked) always = v; return v; }; };
        return ask(T('taken_title', { name: j.file.name }), [el('p', { text: T('taken_text') }), left ? el('label', { class: 'rf-check' }, [all, T('taken_all')]) : null],
          [{ text: T('taken_skip'), get: pick('skip') }, { text: T('taken_replace'), get: pick('replace') }, { text: T('taken_both'), cls: 'is-pri', get: pick('both') }], null, true).then(function (v) { return v && v !== 'skip' ? begun(j, dir, v) : null; });
      });
    }
    function sendPart(j, u, at, part) {
      return new Promise(function (ok, no) {
        var x = new XMLHttpRequest();
        j.xhr = x;
        x.open('PUT', o.base + '/upload/' + encodeURIComponent(u.upload) + '?at=' + at + (j.root ? '&as=root' : ''));
        x.setRequestHeader('X-CSRF-Token', o.csrf);
        x.setRequestHeader('Content-Type', 'application/octet-stream');
        x.upload.onprogress = function (e) { j.sent = at + e.loaded; paint(j); };
        x.onload = function () {
          var b = {};
          try { b = JSON.parse(x.responseText); } catch (e) { /* a proxy */ }
          if (x.status === 200 && b.ok) { ok(b.at); return; }
          lost(b.error, j.w);
          no(fault(b.error || (x.status === 429 ? 'busy' : x.status >= 500 ? 'offline' : 'other'), b));
        };
        x.onerror = function () { no(fault('offline')); };
        x.onabort = function () { no(fault('stopped')); };
        x.send(j.file.slice(at, Math.min(j.size, at + part)));
      });
    }
    function send(j, u) {
      var tries = 0;
      var part = K.nextPart(null, 0, u.part);
      function next(at) {
        check(j);
        if (at >= j.size) return Promise.resolve();
        var began = Date.now();
        return sendPart(j, u, at, part).then(function (to) { tries = 0; j.note = ''; part = K.nextPart(part, Date.now() - began, u.part); return next(to); }, function (e) {
          part = K.nextPart(part, Infinity, u.part);
          // the server knows better where the upload stands (an answer that was lost)
          if (e.code === 'offset' && e.at != null && e.at !== at && e.at <= j.size) return next(e.at);
          var ms = K.again(e.code) ? K.backoff(tries++) : null;
          if (ms == null) throw e;
          j.note = T('up_again');
          paint(j);
          return wait(ms).then(function () { return next(at); });
        });
      }
      return next(0);
    }
    /** Its part goes from the device. No reception just now: again, a few minutes long; then the server does it. */
    function takeAway(j, u, tries) {
      if (S.over) return;
      actOf(j, 'upload_cancel', { upload: u.upload }).catch(function (e) {
        if (K.again(e.code) && tries < 12) wait(K.backoff(tries) || 30000).then(function () { takeAway(j, u, tries + 1); });
      });
    }
    function one(j) {
      j.state = 'run';
      drawUps();
      return folderOf(j).then(function (dir) {
        check(j);
        if (!j.file) return null; // an empty folder
        return begun(j, dir, 'ask').then(function (u) {
          if (!u) { j.state = 'stopped'; return null; }
          // from here on there is a part on the device: whatever happens now, also „stopped“ meanwhile, it is taken away
          return Promise.resolve().then(function () { return send(j, u); }).then(function () { check(j); return actOf(j, 'upload_finish', { upload: u.upload }); }).then(function (r) { count(r); }).catch(function (e) {
            takeAway(j, u, 0);
            throw e;
          });
        });
      }).then(function () { if (j.state === 'run') { j.state = 'done'; j.sent = j.size; } }, function (e) { if (j.state !== 'stopped') { j.state = 'failed'; j.why = e.code; } });
    }
    var said = { root: 0, special: 0, group: 0 }; // of the uploads since the last time all were done
    function count(r) { said.root += r.root || 0; said.special += r.special || 0; said.group += r.group || 0; }
    function work() {
      if (working) return;
      var j = jobs.filter(function (x) { return x.state === 'wait'; })[0];
      if (!j) {
        always = null;
        var bad = jobs.filter(function (x) { return x.state === 'failed'; }).length;
        var good = jobs.filter(function (x) { return x.state === 'done'; }).length;
        if (jobs.length) live.textContent = N('up_ready', good) + (bad ? ' ' + N('up_bad', bad) : '');
        if (good && !S.bin && !S.over && !S.fault) reload();
        var n = notes(said);
        said = { root: 0, special: 0, group: 0 };
        if (n.length) tell(T('upload'), n.join('\n'));
        // all went well: the list of uploads goes by itself
        clearTimeout(tidy);
        if (jobs.length && !bad) tidy = setTimeout(function () { if (!jobs.some(active) && !ups.contains(document.activeElement)) { jobs = []; drawUps(); } }, 8000);
        return;
      }
      working = true;
      one(j).then(function () { working = false; j.xhr = null; drawUps(); work(); });
    }
    function stop(j) { if (!active(j)) return; j.state = 'stopped'; if (j.xhr) j.xhr.abort(); }
    function stateOf(j) {
      if (j.state === 'run') return j.note || (j.size ? Math.min(99, Math.floor(100 * j.sent / j.size)) + ' %' : '…');
      if (j.state === 'failed') return why(j.why, j.root);
      return T('up_' + j.state);
    }
    function paint(j) {
      if (!j.row) return;
      j.row.querySelector('i').style.width = (j.state === 'done' ? 100 : j.size ? 100 * j.sent / j.size : 0) + '%';
      j.row.querySelector('small').textContent = stateOf(j);
    }
    function drawUps() {
      clear(ups).hidden = !jobs.length && !pastes.length;
      pastes.forEach(function (x) {
        var name = N(x.move ? 'pasting_move' : 'pasting_copy', x.n);
        x.row = el('div', { class: 'rf-up is-run' }, [el('div', null, [el('span', { text: name }), el('small'), round('close', T('up_stop', { name: name }), function () { x.stop(); })]), el('div', { class: 'rf-bar' }, [el('i')])]);
        ups.appendChild(x.row);
      });
      if (!jobs.length) return;
      var left = jobs.filter(active);
      ups.appendChild(el('div', { class: 'rf-ups-head' }, [el('b', { text: left.length ? N('up_running', left.length) : T('uploads') }),
        left.length ? el('button', { class: 'rf-link', text: T('up_stop_all'), on: { click: function () { left.forEach(stop); drawUps(); } } }) : round('close', T('close'), function () { jobs = []; drawUps(); })]));
      // what runs and what went wrong first; of hundreds of finished ones only the number
      var order = ['run', 'failed', 'wait', 'done', 'stopped'];
      jobs.forEach(function (j) { j.row = null; });
      jobs.slice().sort(function (a, b) { return order.indexOf(a.state) - order.indexOf(b.state); }).slice(0, 20).forEach(function (j) {
        j.row = el('div', { class: 'rf-up is-' + j.state }, [el('div', null, [el('span', { text: j.name }), el('small'),
          active(j) ? round('close', T('up_stop', { name: j.name }), function () { stop(j); drawUps(); }) : el('span', { class: 'rf-ib' }, [j.state === 'done' ? icon('check', 15) : null])]),
        el('div', { class: 'rf-bar' }, [el('i')])]);
        ups.appendChild(j.row);
        paint(j);
      });
      if (jobs.length > 20) ups.appendChild(el('small', { text: N('and_more', jobs.length - 20) }));
    }

    // ─── drag and drop ───
    function holds(e) { return S.write && !S.bin && !S.fault && S.dir && e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') >= 0; }
    // shown while something hangs over the area: every dragover says so again, leaving it (not one of its parts) ends it
    function over(e) {
      if (!holds(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      if (!drop.hidden) return;
      drop.hidden = false;
      drop.querySelector('b').textContent = T('drop', { name: S.crumbs[S.crumbs.length - 1].name });
    }
    host.addEventListener('dragenter', over);
    host.addEventListener('dragover', over);
    host.addEventListener('dragleave', function (e) { if (!host.contains(e.relatedTarget)) drop.hidden = true; });
    host.addEventListener('drop', function (e) {
      drop.hidden = true;
      if (!holds(e)) return;
      e.preventDefault();
      var w = here();
      K.fromDrop(e.dataTransfer).then(function (l) { add(l, w); }, function () { tell(T('uploads'), T('drop_failed')); });
    });
    function busy() { return jobs.some(active) || !!(edit && edit.dirty()); }
    window.addEventListener('beforeunload', function (e) { if (busy()) { e.preventDefault(); e.returnValue = ''; } });

    // the page goes: the connection to the device and the administrator with it, not after half an hour
    window.addEventListener('pagehide', function (e) {
      if (e.persisted || S.over) return;
      fetch(o.base + '/do', { method: 'POST', keepalive: true, credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': o.csrf }, body: '{"op":"bye"}' }).catch(function () { /* gone */ });
    });

    begin();
    return { reload: reload, busy: busy };
  }

  window.GCFiles = { mount: mount };
}());
