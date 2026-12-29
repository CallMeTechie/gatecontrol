/* Marking, copying and pasting in the SSH terminal (remote-term.js): a small menu at the marked text,
   the same menu on a right click, a long press on a phone, the shortcuts.

   Why not just the selection of xterm.js: when a program takes the mouse (Claude Code, vim, tmux with
   mouse on), xterm.js marks only with Shift held — and forgets the marked text with the next mouse report
   it sends (coreService.onUserInput → clearSelection), i.e. as soon as the mouse moves in mode 1003.
   So here: the text is taken when the mouse button is released and kept until it is copied or dropped,
   whatever the program draws; a drag marks, a click and the wheel still reach the program. */
(function () {
  'use strict';
  var K = window.GCTermKit;
  var DRAG = 5; // px: less is a click
  var LONG_PRESS = 450;
  var STORE = 'gc-term-mouse'; // 'program': a drag belongs to the program (per browser)

  window.GCTermCopy = { attach: function (o) {
    var term = o.term;
    var host = o.host;
    var view = o.view;
    var T = o.T;
    var $ = function (id) { return document.getElementById(id); };
    var display = $('rterm-display');
    var menu = $('rterm-menu');
    var hintEl = $('rterm-hint');
    var markBtn = $('rterm-btn-mark');
    var mac = /^Mac/.test(navigator.platform || '');
    var toProgram = false;
    try { toProgram = localStorage.getItem(STORE) === 'program'; } catch (e) { /* storage off */ }

    var kept = null;       // the marked text, taken when the button was released
    var keptNo = 0;
    var ctrlC = 'ready';   // 'ready' | 'held' (the key that copied is still down) | 'used': Ctrl+C copies a marked text at most once
    var drag = null;       // a held mouse button: { x, y, from, down, moved, own }
    var native = false;    // xterm.js marks itself (no mouse mode)
    var foreign = null;    // a drag that belongs to the program: { x, y }
    var passing = false;   // our own events for the program
    var closing = false;   // this press closed the menu
    var press = null;      // a finger: { x, y, timer, word, on }
    var touch = false;     // the last pointer was a finger
    var pending = null;    // text for the copy event of execCommand
    var told = false;

    function tracking() { return term.modes.mouseTrackingMode !== 'none'; }
    /** Does a drag mark (and a right click open the menu), although the program takes the mouse? */
    function marks() { return view || !toProgram; }
    function stop(e) { e.preventDefault(); e.stopPropagation(); }
    function isOpen() { return !menu.hidden; }
    function focusTerm() { if (!view && !touch) term.focus(); }

    // ─── The hint above the toolbar ───
    var hintTimer = null;
    function hint(key, ms) {
      hintEl.textContent = T(key);
      hintEl.hidden = false;
      clearTimeout(hintTimer);
      hintTimer = setTimeout(function () { hintEl.hidden = true; }, ms || 6000);
    }

    // ─── The marked text ───
    function current() { return kept || K.cleanSelection(term.getSelection()); }
    function take() {
      kept = K.cleanSelection(term.getSelection()) || null;
      keptNo++;
      ctrlC = 'ready';
      return !!kept;
    }
    function drop() {
      hideMenu();
      if (kept && tracking()) term.clearSelection();
      kept = null;
    }

    function discard() { drop(); term.clearSelection(); }

    // ─── Cells: positions counted through the lines of the buffer (row * cols + col) ───
    function grid() {
      var r = host.querySelector('.xterm-screen').getBoundingClientRect();
      return { left: r.left, top: r.top, w: r.width / term.cols, h: r.height / term.rows };
    }
    function pos(x, y, round) {
      var g = grid();
      var col = Math.max(0, Math.min(term.cols, round((x - g.left) / g.w)));
      var row = Math.max(0, Math.min(term.rows - 1, Math.floor((y - g.top) / g.h)));
      return (term.buffer.active.viewportY + row) * term.cols + col;
    }
    function select(a, b) {
      var from = Math.min(a, b);
      if (a === b) { term.clearSelection(); return; }
      term.select(from % term.cols, Math.floor(from / term.cols), Math.abs(b - a));
    }
    /** The word at a position as { from, to }; an empty cell → nothing marked yet. */
    function word(p) {
      var line = term.buffer.active.getLine(Math.floor(p / term.cols));
      var col = p % term.cols;
      var solid = function (c) { var x = c >= 0 && c < term.cols && line && line.getCell(c); return !!x && (x.getWidth() === 0 || (x.getChars() !== '' && !/^[\s()[\]{}'"`,;|]$/.test(x.getChars()))); };
      if (!solid(col)) return { from: p, to: p };
      var a = col;
      var b = col + 1;
      while (solid(a - 1)) a--;
      while (solid(b)) b++;
      return { from: p - col + a, to: p - col + b };
    }

    // ─── Copy and paste ───
    /** Without the clipboard API (http) or when it refuses: the copy command on xterm's own text field. */
    function legacyCopy(text) {
      var ta = term.textarea;
      var before = document.activeElement;
      var done = false;
      if (!ta) return false;
      ta.value = text;
      ta.focus({ preventScroll: true });
      ta.select();
      pending = text;
      try { done = document.execCommand('copy') && pending === null; } catch (e) { /* not allowed */ }
      pending = null;
      ta.value = '';
      if (before && before !== ta && before.focus) before.focus({ preventScroll: true });
      return done;
    }
    function write(text) {
      if (!navigator.clipboard || !navigator.clipboard.writeText) return Promise.resolve(legacyCopy(text));
      return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return legacyCopy(text); });
    }
    function copied() {
      discard();
      hint('copied', 2000);
    }
    function copy() {
      var text = current();
      if (!text) { hint(touch ? 'mark_touch' : (tracking() && !marks() ? (mac ? 'mark_option' : 'mark_shift') : 'mark_drag')); return; }
      var no = keptNo;
      write(text).then(function (ok) {
        if (!ok) hint('copy_failed');
        else if (no === keptNo) copied();
        else hint('copied', 2000);
      });
    }
    function paste() {
      var failed = function () { hint(mac ? 'paste_failed_mac' : 'paste_failed', 9000); focusTerm(); };
      drop();
      if (!navigator.clipboard || !navigator.clipboard.readText) { failed(); return; }
      // term.paste: bracketed when the program asked for it (mode 2004), so several lines do not run by themselves
      navigator.clipboard.readText().then(function (txt) { if (txt) term.paste(txt); focusTerm(); }, failed);
    }

    // ─── The menu ───
    function items() { return Array.prototype.filter.call(menu.querySelectorAll('[role=menuitem]'), function (b) { return !b.hidden; }); }
    function hideMenu() { menu.hidden = true; }
    /** At x, below `bottom` or above `top` (client px) — never over the marked text while there is room. */
    function openMenu(x, top, bottom, full) {
      var has = !!current();
      var copyItem = $('rterm-menu-copy');
      copyItem.setAttribute('aria-disabled', has ? 'false' : 'true');
      $('rterm-menu-copy-key').textContent = has ? T(mac ? 'key_copy_mac' : 'key_copy') : T('nothing_marked');
      if ($('rterm-menu-paste')) $('rterm-menu-paste-key').textContent = T(mac ? 'key_paste_mac' : 'key_paste');
      $('rterm-menu-all').hidden = !full;
      menu.hidden = false;
      var d = display.getBoundingClientRect();
      var w = menu.offsetWidth;
      var h = menu.offsetHeight;
      var y = bottom + 6 - d.top;
      if (y + h > d.height - 4) y = top - 6 - h - d.top;
      if (y < 4) y = Math.max(4, Math.min(bottom - d.top, d.height - h - 4));
      menu.style.left = Math.max(4, Math.min(x - d.left, d.width - w - 4)) + 'px';
      menu.style.top = y + 'px';
    }
    function menuAtSelection(x) {
      var p = term.getSelectionPosition();
      if (!p) return;
      var g = grid();
      var first = term.buffer.active.viewportY;
      // the last line counts only when something in it is marked
      var last = p.end.x === 0 && p.end.y > p.start.y ? p.end.y - 1 : p.end.y;
      openMenu(x, g.top + Math.max(0, p.start.y - first) * g.h, g.top + Math.min(term.rows, last - first + 1) * g.h, false);
    }
    function marked(x) { if (take()) menuAtSelection(x); }

    menu.addEventListener('mousedown', function (e) { e.preventDefault(); }); // the terminal keeps the focus
    menu.addEventListener('contextmenu', function (e) { e.preventDefault(); });
    menu.addEventListener('keydown', function (e) {
      var l = items();
      var i = l.indexOf(document.activeElement);
      var to = { ArrowDown: (i + 1) % l.length, ArrowUp: (i - 1 + l.length) % l.length, Home: 0, End: l.length - 1 }[e.key];
      if (to !== undefined) { stop(e); l[to].focus(); return; }
      if (e.key === 'Escape' || e.key === 'Tab') { stop(e); discard(); term.focus(); }
    });
    $('rterm-menu-copy').addEventListener('click', function () { if (current()) { copy(); focusTerm(); } });
    if ($('rterm-menu-paste')) $('rterm-menu-paste').addEventListener('click', paste);
    $('rterm-menu-all').addEventListener('click', function () {
      var r = menu.getBoundingClientRect();
      term.selectAll();
      take();
      openMenu(r.left, r.top, r.top - 6, true);
      focusTerm();
    });

    // ─── The mouse ───
    document.addEventListener('pointerdown', function (e) {
      touch = e.pointerType === 'touch';
      closing = isOpen() && !menu.contains(e.target);
      if (!closing) return;
      if (host.contains(e.target) && e.button === 0) drop(); else hideMenu();
    }, true);

    /** A click we held back: the program gets press and release now. */
    function pass(d, up) {
      // not the element under the press: a redraw of the row has replaced it by now
      var screen = host.querySelector('.xterm-screen');
      var ev = function (type, e, buttons) {
        screen.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window, detail: e.detail, button: 0, buttons: buttons,
          clientX: e.clientX, clientY: e.clientY, screenX: e.screenX, screenY: e.screenY, ctrlKey: e.ctrlKey, altKey: e.altKey, metaKey: e.metaKey, shiftKey: e.shiftKey }));
      };
      passing = true;
      try { ev('mousedown', d.down, 1); ev('mouseup', up, 0); } finally { passing = false; }
    }

    host.addEventListener('mousedown', function (e) {
      if (passing) return;
      native = false;
      foreign = null;
      if (e.button === 2) { if (tracking() && (marks() || e.shiftKey)) e.stopPropagation(); return; }
      if (e.button !== 0) return;
      if (!tracking()) { kept = null; native = true; return; }
      var force = e.shiftKey || (mac && e.altKey);
      if (!marks() && !force) { foreign = { x: e.clientX, y: e.clientY }; return; }
      if (e.detail > 1 && (mac ? e.altKey : e.shiftKey)) { native = true; return; } // Shift + double click: xterm.js marks the word
      stop(e);
      kept = null;
      term.clearSelection();
      term.focus();
      drag = { x: e.clientX, y: e.clientY, from: pos(e.clientX, e.clientY, Math.round), down: e, moved: false, own: force || closing };
    }, true);

    window.addEventListener('mousemove', function (e) {
      if (passing) return;
      if (drag) {
        e.stopPropagation();
        if (!e.buttons) { endDrag(e); return; } // released outside of the window
        if (!drag.moved && Math.abs(e.clientX - drag.x) + Math.abs(e.clientY - drag.y) < DRAG) return;
        drag.moved = true;
        select(drag.from, pos(e.clientX, e.clientY, Math.round));
        return;
      }
      if (foreign && e.buttons && Math.abs(e.clientX - foreign.x) + Math.abs(e.clientY - foreign.y) >= 2 * DRAG) { foreign = null; tellOnce(mac ? 'mark_option' : 'mark_shift'); }
      // a moving mouse is reported in mode 1003, and the report would clear the marked text
      if (kept && !e.buttons && tracking() && host.contains(e.target)) e.stopPropagation();
    }, true);

    function endDrag(e) {
      var d = drag;
      drag = null;
      if (!d.moved) { if (!d.own) pass(d, e); return; }
      select(d.from, pos(e.clientX, e.clientY, Math.round));
      marked(e.clientX);
      if (marks() && !d.down.shiftKey && !view) tellOnce('mouse_marks');
    }
    window.addEventListener('mouseup', function (e) {
      if (passing || e.button !== 0) return;
      foreign = null;
      if (drag) { e.stopPropagation(); endDrag(e); } else if (native) { native = false; marked(e.clientX); }
    }, true);
    function tellOnce(key) { if (!told) { told = true; hint(key, 9000); } }

    // positions change: the menu goes, the text stays
    host.addEventListener('wheel', hideMenu, { capture: true, passive: true });
    term.onResize(hideMenu);

    // Right click: our menu. Shift + right click: the browser's. When the mouse belongs to the program: its own, ours with Shift.
    host.addEventListener('contextmenu', function (e) {
      drag = null;
      native = false;
      if (press || (touch && isOpen())) { stop(e); return; } // the long press of the browser
      var byKey = e.button !== 2 && !(mac && e.ctrlKey);
      if (!byKey && (tracking() && !marks() ? !e.shiftKey : e.shiftKey)) return;
      stop(e);
      if (byKey) {
        var b = term.buffer.active;
        var g = grid();
        var row = Math.min(term.rows - 1, b.baseY + b.cursorY - b.viewportY);
        openMenu(g.left + b.cursorX * g.w, g.top + row * g.h, g.top + (row + 1) * g.h, true);
        items()[0].focus();
      } else openMenu(e.clientX, e.clientY, e.clientY - 4, true);
    }, true);
    // after xterm.js has put its text field under the pointer: „Kopieren“ of the browser's menu works with the kept text
    host.addEventListener('contextmenu', function () {
      if (kept && term.textarea) { term.textarea.value = kept; term.textarea.select(); }
    });
    host.addEventListener('copy', function (e) {
      var text = pending || current();
      if (!text || !e.clipboardData) return;
      e.clipboardData.setData('text/plain', text);
      stop(e);
      if (pending) pending = null; else setTimeout(copied, 0);
    }, true);

    // ─── A finger: a long press marks the word, moving on marks more ───
    function reach(x, y) {
      var p = pos(x, y, Math.floor);
      select(Math.min(press.word.from, p), Math.max(press.word.to, p + 1));
    }
    // Touch events go to the element of the first touch, and marking redraws the row, which takes that element
    // out of the page: the host would not hear of them any more. So the listeners sit on the element itself.
    function move(e) {
      var t = e.touches[0];
      if (!press || !t) return;
      if (press.word) { stop(e); press.x = t.clientX; press.y = t.clientY; reach(t.clientX, t.clientY); return; }
      if (Math.abs(t.clientX - press.x) + Math.abs(t.clientY - press.y) > 2 * DRAG) release();
    }
    function lift(e) {
      if (!press) return;
      var p = press;
      release();
      if (p.word) { if (e.cancelable) e.preventDefault(); e.stopPropagation(); marked(p.x); }
    }
    function release() {
      if (!press) return;
      clearTimeout(press.timer);
      press.on.removeEventListener('touchmove', move);
      press.on.removeEventListener('touchend', lift);
      press.on.removeEventListener('touchcancel', lift);
      press = null;
    }
    host.addEventListener('touchstart', function (e) {
      release();
      if (e.touches.length !== 1) return;
      var t = e.touches[0];
      var p = { x: t.clientX, y: t.clientY, word: null, on: e.target };
      p.timer = setTimeout(function () {
        p.word = word(pos(p.x, p.y, Math.floor));
        select(p.word.from, p.word.to);
      }, LONG_PRESS);
      p.on.addEventListener('touchmove', move, { passive: false });
      p.on.addEventListener('touchend', lift, { passive: false });
      p.on.addEventListener('touchcancel', lift, { passive: false });
      press = p;
    }, { capture: true, passive: true });

    // ─── The keyboard ───
    function visible() {
      var p = term.getSelectionPosition();
      var first = term.buffer.active.viewportY;
      return !!p && p.start.y < first + term.rows && p.end.y >= first;
    }
    term.attachCustomKeyEventHandler(function (e) {
      if (e.type !== 'keydown') return true;
      var ctrl = e.ctrlKey && !e.altKey && !e.metaKey;
      var c = e.keyCode === 67;
      // Ctrl+Shift+C (never the developer tools while the terminal has the focus), Ctrl+Insert, Cmd+C
      if ((ctrl && c && e.shiftKey) || (ctrl && e.keyCode === 45 && !e.shiftKey) || (mac && c && e.metaKey && !e.ctrlKey && current())) {
        e.preventDefault();
        if (!e.repeat) copy();
        return false;
      }
      // Ctrl+C copies a text one can see marked, once; without one, and the second time, it is ^C as ever
      if (ctrl && c) {
        if (e.repeat && ctrlC === 'held') { e.preventDefault(); return false; }
        if (ctrlC === 'ready' && current() && (isOpen() || visible())) { ctrlC = 'held'; e.preventDefault(); copy(); return false; }
        ctrlC = 'used';
        drop();
        return true;
      }
      if (e.key === 'Escape' && isOpen()) { e.preventDefault(); discard(); return false; }
      if (['Shift', 'Control', 'Alt', 'AltGraph', 'Meta', 'CapsLock', 'ContextMenu'].indexOf(e.key) < 0) drop();
      return true;
    });

    // ─── The toolbar ───
    $('rterm-btn-copy').addEventListener('mousedown', function (e) { e.preventDefault(); });
    $('rterm-btn-copy').addEventListener('click', function () { copy(); focusTerm(); });
    if ($('rterm-btn-paste')) $('rterm-btn-paste').addEventListener('click', paste);
    if (markBtn) {
      var paint = function () { markBtn.setAttribute('aria-pressed', toProgram ? 'false' : 'true'); };
      paint();
      markBtn.addEventListener('mousedown', function (e) { e.preventDefault(); });
      markBtn.addEventListener('click', function () {
        toProgram = !toProgram;
        try { localStorage.setItem(STORE, toProgram ? 'program' : 'mark'); } catch (e) { /* this page only */ }
        paint();
        hint(toProgram ? (mac ? 'mark_option' : 'mark_shift') : 'mouse_marks');
        focusTerm();
      });
      // only while a program takes the mouse
      term.onWriteParsed(function () { var off = !tracking(); if (markBtn.hidden !== off) markBtn.hidden = off; });
    }
  } };
})();
