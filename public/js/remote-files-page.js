/* Puts the file area (remote-files.js) on its page: #rf-main of remote-files.njk, or #rterm-files beside the terminal,
   opened by its button — connected only when it is opened for the first time. */
(function () {
  'use strict';
  var read = function (id) { return JSON.parse(document.getElementById(id).textContent); };
  var cfg = read('rf-cfg');
  // the address comes from the server; anything but a path of this site is a mistake
  if (typeof cfg.base !== 'string' || !/^\/(?!\/)[A-Za-z0-9_/-]+$/.test(cfg.base)) return;
  cfg.texts = read('rf-i18n');
  var page = document.getElementById('rf-main');
  if (page) { cfg.page = true; window.GCFiles.mount(page, cfg); return; }

  var side = document.getElementById('rterm-files');
  var btn = document.getElementById('rterm-btn-files');
  var area = null;
  function show(on) {
    side.hidden = !on;
    side.parentNode.classList.toggle('has-files', on);
    btn.setAttribute('aria-expanded', String(on));
    btn.setAttribute('aria-pressed', String(on));
    // the terminal takes the width that is left (remote-term.js fits on resize)
    window.dispatchEvent(new Event('resize'));
    if (!on) { btn.focus(); return; }
    if (area) area.reload(); else area = window.GCFiles.mount(side, cfg);
  }
  cfg.onClose = function () { show(false); };
  // beside a terminal one may type in: a path into its line (remote-term.js)
  if (window.GCTerm && window.GCTerm.insert) {
    cfg.insert = window.GCTerm.insert;
    cfg.covers = function () { return getComputedStyle(side).position === 'fixed'; };
  }
  btn.addEventListener('click', function () { show(side.hidden); });
}());
