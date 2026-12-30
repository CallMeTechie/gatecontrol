'use strict';

// The cursor goes into the first field of a dialog a moment after it opened. On a busy computer that moment comes late, when
// somebody is in another field already: what they type would go on in the first one — a password in the open in a name.
//
//   GCFocus.later(target, { within, ms })   target: something with focus(), or a function that gives it (looked up only then)
//     within  the dialog or form; ms  the delay (default 0)
//   Nothing happens when a person got there first: another field of `within` has the focus, or something was typed or
//   pressed in it since.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.GCFocus = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  const FIELD = 'input, select, textarea, [contenteditable]';
  const SIGNS = ['keydown', 'input', 'pointerdown'];

  function later(target, opts) {
    const o = opts || {};
    const box = o.within;
    const doc = box.ownerDocument;
    const was = doc.activeElement;
    let touched = false;
    const touch = () => { touched = true; };
    SIGNS.forEach((e) => box.addEventListener(e, touch, true));
    setTimeout(() => {
      SIGNS.forEach((e) => box.removeEventListener(e, touch, true));
      const at = doc.activeElement;
      if (touched || (at && at !== was && box.contains(at) && at.matches(FIELD))) return;
      const to = typeof target === 'function' ? target() : target;
      try { if (to) to.focus(); } catch (_) { /* gone */ }
    }, o.ms || 0);
  }

  return { later };
}));
