'use strict';

// The AI assistant's sidebar before the first paint: loaded in the head, right
// after the stylesheet, only while the assistant is switched on
// (templates/aurora/layout.njk). The portal loads a new document per page —
// here the sidebar gets back its state (open or closed, width), so the page is
// laid out once and nothing jumps, and an open one already asks for its
// conversation while the page is still being read (assistant.js takes the
// answers from window.GCAssistantBoot.early). A closed one asks for nothing.
//
// Beside the page (window ≥ 1200 px) the page has to make do with less room.
// Its layout rules look at the window, not at the room that is left, so:
//   - the navigation folds to its icons when the page would get less than it
//     has in the narrowest window with a navigation (PAGE_FULL),
//   - the rules for windows between 981 and 1400 px apply earlier, by the
//     width the sidebar takes ("the page sees the window without it").
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else if (root.document) { root.GCAssistantBoot = api; api.start(root); }
})(typeof self !== 'undefined' ? self : this, function () {
  const DOCK = 1200;      // from here on beside the page, below over it (app.css)
  const PAGE_FULL = 981;  // room for navigation + content: less folds the navigation
  const PAGE_MIN = 800;   // room that stays with a folded navigation (app.css --as-cw)
  const NAV = 250;
  const RAIL = 68;
  const MIN = 320;
  const MAX = 640;
  const DEF = 400;

  /** The width of the sidebar and what it means for the page: { width, dock, rail, shift }. */
  function layout(viewport, wanted) {
    const dock = viewport >= DOCK;
    const max = Math.max(MIN, Math.min(MAX, dock ? viewport - PAGE_MIN : viewport - 120));
    const n = Math.round(Number(wanted));
    const width = Math.min(max, Math.max(MIN, Number.isFinite(n) && n > 0 ? n : DEF));
    const rail = dock && viewport - width < PAGE_FULL;
    return { width, dock, rail, shift: dock ? width - (rail ? NAV - RAIL : 0) : 0 };
  }

  /** '(max-width: 1100px)' → 1100 for the rules that move with the sidebar, else null. */
  function movable(condition) {
    const m = /^\(max-width:\s*(\d{3,4})px\)$/.exec(String(condition || '').trim());
    const n = m ? Number(m[1]) : 0;
    return n >= PAGE_FULL && n <= 1400 ? n : null;
  }
  // rules of the frame itself: topbar and navigation keep the whole window
  const FRAME = /\.(?:topbar|sidebar|app-brand|main-wrap|cp-trigger|as-|bottom-nav)/;

  let rules = null; // [{ media, width }] of app.css
  function collect(doc) {
    const out = [];
    for (const sheet of Array.from(doc.styleSheets)) {
      if (!/\/css\/app\.css/.test(sheet.href || '')) continue;
      let list = [];
      try { list = sheet.cssRules; } catch (_) { list = []; }
      for (let i = 0; i < list.length; i += 1) {
        const r = list[i];
        if (r.type !== 4) continue;
        const width = movable(r.media.mediaText);
        if (width && !Array.from(r.cssRules).some((x) => FRAME.test(x.selectorText || ''))) out.push({ media: r.media, width });
      }
    }
    return out;
  }

  const api = { DOCK, PAGE_MIN, layout, movable, early: null, user: '', start };

  function start(win) {
    const doc = win.document;
    const html = doc.documentElement;
    const me = doc.currentScript;
    api.user = (me && me.dataset.user) || '';
    const read = (s, k) => { try { return win[s].getItem(k); } catch (_) { return null; } };
    let shifted = 0;

    /** Applies the layout for the current window; called again on opening, closing, dragging and resizing. */
    api.apply = function () {
      const open = html.classList.contains('as-open');
      const l = layout(win.innerWidth, read('localStorage', 'gc-as-w'));
      html.classList.toggle('as-rail', open && l.rail);
      const shift = open ? l.shift : 0;
      if (shift !== shifted) {
        if (!rules) rules = collect(doc);
        rules.forEach((r) => { r.media.mediaText = '(max-width: ' + (r.width + shift) + 'px)'; });
        shifted = shift;
      }
      html.style.setProperty('--as-w', l.width + 'px');
      return l;
    };

    if (!me || me.dataset.on !== '1') return;
    let open = read('sessionStorage', 'gc-as-open');
    // a new tab: as in the last one, but never over the page
    if (open === null && win.innerWidth >= DOCK) open = read('localStorage', 'gc-as-open');
    if (open !== '1') return;
    html.classList.add('as-open');
    api.apply();
    const get = (path) => fetch('/api/v1/assistant' + path, { headers: { Accept: 'application/json' }, credentials: 'same-origin' })
      .then((r) => r.json().then((b) => Object.assign({}, b, { status: r.status }), () => ({ ok: false, status: r.status })), () => ({ ok: false, status: 0 }));
    const conv = read('sessionStorage', 'gc-as-conv:' + api.user);
    api.early = { state: get(''), conv: conv === 'new' ? Promise.resolve(null) : get(conv ? '/conversations/' + encodeURIComponent(conv) : '/current') };
  }

  return api;
});
