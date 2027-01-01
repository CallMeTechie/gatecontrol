'use strict';

// Settings page (templates/aurora/pages/settings.njk).
//
// Structure: the start page and 26 sections (<section data-section>), one
// visible at a time, each with its own address: /settings (start),
// /settings/<section>. The menu entries are links; the page switches between
// sections without a reload (history.pushState) and the server renders the
// same page for each address. Old addresses still work: #<section>, old tab
// names and old element ids (GCSettingsUI.resolveLocation) here, ?tab= and
// /settings/<old tab> on the server (routes/index.js settingsTarget).
//
// Save model: every input with data-st-field belongs to its section. Each
// section has a load() that fills the fields and records their saved values,
// and save groups — { fields, save(values, dirty) } — that talk to the
// existing endpoints. A change shows the sticky save bar ("N ungespeicherte
// Änderungen · Verwerfen · Speichern"), changed rows are marked; Speichern
// runs the groups with dirty fields, field errors (400 { fields }) appear next
// to the inputs. Leaving a section or the page with unsaved changes asks
// first. Immediate actions (test, restart, upload, list items, dialogs) stay
// buttons. Every section writes its current state into the status line of
// its page head (setStatus).
//
// DOM is built with GCDialog.el / textContent only — never from HTML strings.
(function () {
  const page = document.getElementById('st-page');
  if (!page) return;
  const U = window.GCSettingsUI;
  const D = window.GCDialog;
  const O = window.GCOpsUI;
  const TG = window.GCTlsUI || null;
  const api = window.api;
  const lang = (window.GC && window.GC.language) || undefined;

  // ── Strings: the page island merges into GC.t (ops-ui / client-policy-form read it there) ──
  window.GC = window.GC || {};
  window.GC.t = window.GC.t || {};
  try { Object.assign(window.GC.t, JSON.parse(document.getElementById('st-i18n').textContent || '{}')); } catch (_) { /* keys stay visible */ }
  function t(key, params) { return U.fmt(window.GC.t[key] != null ? window.GC.t[key] : key, params); }
  function tp(key, n, params) { return t(key + (Number(n) === 1 ? '_one' : '_other'), Object.assign({ n }, params || {})); }

  let FEATURES = {};
  try { FEATURES = JSON.parse(page.dataset.features || '{}'); } catch (_) { FEATURES = {}; }
  let CATALOGUE = [];
  try { CATALOGUE = JSON.parse(document.getElementById('st-catalogue').textContent || '[]'); } catch (_) { CATALOGUE = []; }

  // ── Small helpers ──
  const $ = (id) => document.getElementById(id);
  const el = D.el;
  const NS = 'http://www.w3.org/2000/svg';
  function icon(d, size) {
    const svg = document.createElementNS(NS, 'svg');
    [['viewBox', '0 0 24 24'], ['width', String(size || 15)], ['height', String(size || 15)], ['fill', 'none'], ['stroke', 'currentColor'],
      ['stroke-width', '2'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round'], ['aria-hidden', 'true']].forEach((a) => svg.setAttribute(a[0], a[1]));
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
    return svg;
  }
  const ICON_TRASH = 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3';
  function call(p) {
    return Promise.resolve(p).then((r) => r || { ok: false }, (e) => (e && e.data) || { ok: false, error: (e && e.message) || t('st.err.generic') });
  }
  function toast(msg, type) { if (window.showToast) window.showToast(msg, type || 'success'); }
  function errText(r) {
    if (r && r.feature) return t('st.err.license');
    return (r && r.error) || t('st.err.generic');
  }
  function pill(state, text) { return el('span', { class: 'st-pill', 'data-state': state, text }); }
  function busy(btn, on) { if (!btn) return; if (on) window.btnLoading(btn); else window.btnReset(btn); }
  function clear(node) { while (node && node.firstChild) node.removeChild(node.firstChild); }
  function empty(text) { return el('li', { class: 'st-empty', text }); }
  // `manual`: when neither the clipboard nor the old way works, a dialog with the text selected
  // (copy by hand, one line) — for commands that are never shown on the page (update.sh)
  function copyText(text, { manual = false } = {}) {
    const done = () => toast(t('st.copied'));
    const failed = () => {
      if (!manual || !window.GCDialog) return;
      const line = String(text).split('\n').map((l) => l.trim()).filter(Boolean).join(' && ');
      window.GCDialog.prompt({ title: t('st.copy_manual'), value: line, maxLength: 4000, trim: false, okLabel: 'OK' });
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, () => { if (fallbackCopy(text)) done(); else failed(); });
    } else if (fallbackCopy(text)) done();
    else failed();
  }
  function fallbackCopy(text) {
    const ta = el('textarea', { readonly: true, style: 'position:fixed;opacity:0' });
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
    ta.remove();
    return ok;
  }
  function fmtTime(d) {
    try { return new Date(d).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' }); } catch (_) { return ''; }
  }

  // ══ Fields ════════════════════════════════════════════════════════════
  const CUSTOM = {}; // field name → { get(), set(v) }
  function sectionEl(id) { return document.querySelector('.st-section[data-section="' + id + '"]'); }
  function fieldEls(id) {
    const root = sectionEl(id);
    return root ? Array.from(root.querySelectorAll('[data-st-field]')) : [];
  }
  function fieldEl(id, name) {
    const root = sectionEl(id);
    return root ? root.querySelector('[data-st-field="' + name + '"]') : null;
  }
  function getField(node) {
    const name = node.dataset.stField;
    if (CUSTOM[name]) return CUSTOM[name].get();
    if (node.getAttribute('role') === 'switch') return node.getAttribute('aria-checked') === 'true';
    if (node.classList.contains('st-seg')) return node.dataset.value || '';
    if (node.type === 'checkbox') return node.checked;
    return node.value;
  }
  function setField(node, v) {
    const name = node.dataset.stField;
    if (CUSTOM[name]) { CUSTOM[name].set(v); return; }
    if (node.getAttribute('role') === 'switch') { node.setAttribute('aria-checked', v ? 'true' : 'false'); return; }
    if (node.classList.contains('st-seg')) { setSeg(node, v == null ? '' : String(v)); return; }
    if (node.type === 'checkbox') { node.checked = !!v; return; }
    node.value = v == null ? '' : String(v);
    if (node.type === 'range') syncRange(node);
  }
  function setSeg(node, v) {
    node.dataset.value = v;
    node.querySelectorAll('.st-seg-btn').forEach((b) => b.setAttribute('aria-pressed', b.dataset.value === v ? 'true' : 'false'));
  }
  function syncRange(node) {
    const out = document.querySelector('output[for="' + node.id + '"]');
    if (out) out.textContent = node.value + ' s';
  }
  function valuesOf(id) {
    const out = {};
    fieldEls(id).forEach((n) => { out[n.dataset.stField] = getField(n); });
    return out;
  }

  // Per section: saved values (baseline) and whether it was loaded.
  const baseline = {};
  /** Set fields from `vals` ({ field: value }) and record them as saved. */
  function fill(id, vals) {
    baseline[id] = baseline[id] || {};
    for (const [name, v] of Object.entries(vals)) {
      const node = fieldEl(id, name);
      if (!node) continue;
      setField(node, v);
      baseline[id][name] = getField(node);
    }
    applyShows(id);
  }
  /** Mark fields as saved with their current values. */
  function commit(id, names) {
    baseline[id] = baseline[id] || {};
    const cur = valuesOf(id);
    (names || Object.keys(cur)).forEach((n) => { if (n in cur) baseline[id][n] = cur[n]; });
  }
  function dirtyOf(id) { return U.dirtyFields(baseline[id] || {}, valuesOf(id)); }

  // data-st-show="field=value" / "field!=value": rows that only matter for one choice.
  function applyShows(id) {
    const root = sectionEl(id);
    if (!root) return;
    const vals = valuesOf(id);
    root.querySelectorAll('[data-st-show]').forEach((n) => {
      const m = /^([\w-]+)(!?=)(.*)$/.exec(n.dataset.stShow);
      if (!m) return;
      const v = U.valueKey(vals[m[1]]);
      n.hidden = m[2] === '=' ? v !== m[3] : v === m[3];
    });
  }

  // Field errors
  function errNode(node) {
    if (!node) return null;
    return $(node.id + '-err') || (node.closest('.st-row') && node.closest('.st-row').querySelector('.st-err')) || null;
  }
  function showFieldError(id, name, msg) {
    const node = fieldEl(id, name);
    const e = errNode(node);
    if (node && node.setAttribute) node.setAttribute('aria-invalid', 'true');
    if (e) { e.textContent = msg; e.hidden = false; return true; }
    return false;
  }
  function clearErrors(id) {
    const root = sectionEl(id);
    if (!root) return;
    root.querySelectorAll('[aria-invalid="true"]').forEach((n) => n.removeAttribute('aria-invalid'));
    root.querySelectorAll('.st-err').forEach((n) => { n.textContent = ''; n.hidden = true; });
    $('st-savebar-err').hidden = true;
  }

  // Controls: switches and segments change on click.
  document.addEventListener('click', (e) => {
    const sw = e.target.closest('.st-switch');
    if (sw && !sw.disabled && page.contains(sw)) {
      sw.setAttribute('aria-checked', sw.getAttribute('aria-checked') === 'true' ? 'false' : 'true');
      sw.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }
    const sb = e.target.closest('.st-seg-btn');
    if (sb && !sb.disabled && page.contains(sb)) {
      const seg = sb.closest('.st-seg');
      if (seg.dataset.value === sb.dataset.value) return;
      setSeg(seg, sb.dataset.value);
      seg.dispatchEvent(new Event('change', { bubbles: true }));
    }
  });
  page.addEventListener('input', (e) => {
    if (e.target.type === 'range') syncRange(e.target);
    onFieldChange(e);
  });
  page.addEventListener('change', onFieldChange);
  function onFieldChange(e) {
    const sec = e.target.closest && e.target.closest('.st-section');
    if (!sec || sec.dataset.section !== current) return;
    applyShows(current);
    const field = e.target.closest('[data-st-field]');
    if (field) {
      field.removeAttribute('aria-invalid');
      const er = errNode(field);
      if (er && er.textContent) { er.textContent = ''; er.hidden = true; }
    }
    const s = SECTIONS[current];
    if (s && s.onChange) s.onChange(e);
    updateBar();
  }

  // ══ Save bar ══════════════════════════════════════════════════════════
  const bar = $('st-savebar');
  const barText = $('st-savebar-text');
  const barErr = $('st-savebar-err');
  const savedLine = $('st-saved');
  let lastSaved = null;
  let saving = false;
  try { page.style.setProperty('--stx-chg', JSON.stringify(' · ' + t('st.save.changed'))); } catch (_) { /* cosmetic */ }
  function markChanged(dirty) {
    const root = current && sectionEl(current);
    if (!root) return;
    const d = new Set(dirty);
    root.querySelectorAll('[data-st-field]').forEach((n) => {
      const row = n.closest('.st-row');
      if (!row || row.querySelector('[data-st-field] [data-st-field]')) return;
      if (d.has(n.dataset.stField)) row.setAttribute('data-changed', ''); else row.removeAttribute('data-changed');
    });
  }
  function updateBar() {
    const dirty = current ? dirtyOf(current) : [];
    const n = dirty.length;
    markChanged(dirty);
    bar.hidden = n === 0;
    if (n) barText.textContent = tp('st.save.count', n);
    savedLine.textContent = !n && lastSaved ? t('st.save.saved_at', { time: fmtTime(lastSaved) }) : '';
  }
  $('st-discard').addEventListener('click', () => discard());
  $('st-save').addEventListener('click', () => save());

  function discard() {
    if (!current) return;
    const id = current;
    clearErrors(id);
    const b = baseline[id] || {};
    fieldEls(id).forEach((n) => { if (n.dataset.stField in b) setField(n, b[n.dataset.stField]); });
    applyShows(id);
    const s = SECTIONS[id];
    if (s && s.onDiscard) s.onDiscard();
    updateBar();
  }

  /** Client-side checks: numbers within min/max of their input. */
  function validate(id, dirty) {
    let ok = true;
    for (const name of dirty) {
      const node = fieldEl(id, name);
      if (!node) continue;
      const decimal = node.dataset && node.dataset.stDecimal;
      if (!decimal && node.type !== 'number' && node.type !== 'range') continue;
      const lo = Number(node.getAttribute('min'));
      const hi = Number(node.getAttribute('max'));
      const bad = decimal ? U.checkDecimal(node.value, lo, hi) : U.checkNumber(node.value, lo, hi);
      if (bad) { showFieldError(id, name, t(decimal ? 'st.err.range_decimal' : 'st.err.range', bad)); ok = false; }
    }
    const s = SECTIONS[id];
    const loose = [];
    if (s.validate) {
      const errs = s.validate(valuesOf(id), dirty) || {};
      for (const [name, msg] of Object.entries(errs)) { if (!showFieldError(id, name, msg)) loose.push(msg); ok = false; }
    }
    if (loose.length) { barErr.textContent = loose.join(' · '); barErr.hidden = false; }
    return ok;
  }

  async function save() {
    if (!current || saving) return false;
    const id = current;
    const s = SECTIONS[id];
    const dirty = dirtyOf(id);
    if (!dirty.length) return true;
    clearErrors(id);
    if (!validate(id, dirty)) { focusFirstError(id); return false; }
    const vals = valuesOf(id);
    const plan = U.savePlan(s.groups || [], dirty);
    for (const g of plan) {
      const asks = g.confirm ? [].concat(g.confirm(vals, dirty) || []) : [];
      for (const a of asks) if (!(await D.confirm(a))) return false;
    }
    saving = true;
    const btn = $('st-save');
    busy(btn, true);
    let allOk = true;
    const messages = [];
    try {
      for (const g of plan) {
        const r = await call(g.save(vals, dirty));
        if (r && r.ok) {
          commit(id, g.fields);
          if (r.warning) messages.push(r.warning);
          if (g.after) await g.after(r);
          continue;
        }
        allOk = false;
        let shown = false;
        if (r && r.fields) {
          for (const [k, msg] of Object.entries(r.fields)) {
            const name = (g.map && g.map[k]) || k;
            if (showFieldError(id, name, msg)) shown = true;
          }
        }
        if (!shown && g.errorField && !(r && r.feature)) shown = showFieldError(id, g.errorField, errText(r));
        if (!shown) messages.push(errText(r));
      }
    } finally {
      busy(btn, false);
      saving = false;
    }
    if (messages.length) { barErr.textContent = messages.join(' · '); barErr.hidden = false; }
    if (allOk) {
      lastSaved = new Date();
      if (!messages.length) toast(t('st.save.done'));
    } else {
      focusFirstError(id);
    }
    updateBar();
    if (allOk && messages.length) { bar.hidden = false; barText.textContent = t('st.save.saved_with_note'); }
    return allOk;
  }
  function focusFirstError(id) {
    const root = sectionEl(id);
    const bad = root && root.querySelector('[aria-invalid="true"]');
    if (bad && bad.focus) bad.focus();
  }

  window.addEventListener('beforeunload', (e) => {
    if (current && dirtyOf(current).length) { e.preventDefault(); e.returnValue = ''; }
  });

  // ══ Navigation ════════════════════════════════════════════════════════
  const SECTIONS = {};
  // Sections with their own script (loaded before this one), e.g. KI-Anbieter
  // (settings-ai.js): { load(), fills?, groups?, validate? }.
  Object.assign(SECTIONS, window.GCSettingsExt || {});
  const nav = $('st-nav');
  const navItems = Array.from(nav.querySelectorAll('a[data-section]'));
  const known = Array.from(document.querySelectorAll('.st-section[data-section]')).map((n) => n.dataset.section);
  const crumb = document.querySelector('.page-crumb');
  const baseTitle = crumb ? crumb.textContent.split(' / ')[0] : '';
  const appTitle = (document.title.split(' — ')[1] || '').trim();
  let current = null;
  const loaded = {};
  let loading = Promise.resolve(); // the load of the section shown last (GCSettings.whenLoaded)

  function sectionOfElement(elId) {
    const node = document.getElementById(elId);
    const sec = node && node.closest && node.closest('.st-section');
    return sec ? sec.dataset.section : null;
  }
  function addressOf(id, anchor) { return U.sectionPath(id) + (anchor ? '#' + anchor : ''); }

  /**
   * Show a section. opts: push (new history entry), anchor (element id to
   * scroll to), focus (move focus to the heading), force (no unsaved-changes
   * question), keep (do not reload an already loaded section).
   */
  async function show(id, opts) {
    const o = opts || {};
    if (!known.includes(id)) id = 'start';
    if (current && id !== current && dirtyOf(current).length && !o.force) {
      const n = dirtyOf(current).length;
      const ok = await D.confirm({
        title: t('st.leave.title'),
        message: tp('st.leave.message', n, { section: navLabel(current) }),
        okLabel: t('st.leave.discard'),
        danger: true,
      });
      if (!ok) {
        syncNav();
        try { history.replaceState(null, '', addressOf(current)); } catch (_) { /* cosmetic */ }
        return false;
      }
      discard();
    }
    const changedSection = current !== id;
    if (changedSection) {
      document.querySelectorAll('.st-section').forEach((s) => { s.hidden = s.dataset.section !== id; });
      current = id;
      page.dataset.section = id;
      barErr.hidden = true;
      applySearchToSection();
      if (crumb) crumb.textContent = id === 'start' ? baseTitle : baseTitle + ' / ' + navLabel(id);
      if (appTitle) document.title = (crumb ? crumb.textContent : navLabel(id)) + ' — ' + appTitle;
    }
    syncNav();
    const target = o.anchor ? document.getElementById(o.anchor) : null;
    const want = addressOf(id, target ? o.anchor : null);
    if (location.pathname + location.hash !== want || location.search) {
      try {
        if (o.push && changedSection) history.pushState({ section: id }, '', want);
        else history.replaceState({ section: id }, '', want);
      } catch (_) { /* cosmetic */ }
    }
    const s = SECTIONS[id];
    if (s && s.load && !(o.keep && loaded[id])) {
      loading = (async () => {
        try {
          const vals = await s.load();
          if (s.fills && vals && typeof vals === 'object') fill(id, vals);
        } catch (err) { console.warn('[settings] loading', id, err); }
      })();
      await loading;
      loaded[id] = true;
      applyShows(id);
    }
    updateBar();
    if (target) setTimeout(() => target.scrollIntoView({ behavior: 'smooth', block: 'start' }), 30);
    else if (o.focus) { const h = $('st-h-' + id); if (h) h.focus({ preventScroll: true }); window.scrollTo({ top: 0 }); }
    return true;
  }
  function navLabel(id) {
    const b = navItems.find((x) => x.dataset.section === id);
    const l = b && b.querySelector('.stx-sl-l');
    return l ? l.textContent : id;
  }
  function syncNav() {
    navItems.forEach((b) => {
      if (b.dataset.section === current) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    });
  }
  // Links to a section (menu, start page, hints) switch without a reload;
  // a modified click (new tab) and the plugin area stay normal links.
  document.addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.target.closest && e.target.closest('a[href]');
    if (!a || a.target === '_blank' || a.hasAttribute('download') || a.dataset.ext) return;
    let url;
    try { url = new URL(a.getAttribute('href'), location.href); } catch (_) { return; }
    if (url.origin !== location.origin) return;
    const id = U.sectionFromPath(url.pathname, known);
    if (!id) return;
    e.preventDefault();
    const anchor = url.hash ? url.hash.slice(1) : null;
    show(id, { push: true, focus: !anchor, anchor, keep: id === current });
  });
  // Back / forward and a changed hash (also old addresses like #backup typed
  // into the address bar): the path names the section, an old hash wins.
  function followLocation() {
    const r = location.hash ? U.resolveLocation({ hash: location.hash, search: '' }, { known: known.concat(['plugins']), sectionOfElement }) : null;
    if (r && r.section === 'plugins') { location.assign(U.sectionPath('plugins')); return; }
    const id = r ? r.section : U.sectionFromPath(location.pathname, known);
    if (id) show(id, { keep: id === current, anchor: r ? r.anchor : null });
  }
  window.addEventListener('popstate', followLocation);
  window.addEventListener('hashchange', followLocation);
  function setDot(id, on) {
    const b = navItems.find((x) => x.dataset.section === id);
    const dot = b && b.querySelector('[data-dot]');
    if (dot) dot.hidden = !on;
  }
  /** The status line of a section's page head (its current state). */
  function setStatus(id, text) {
    const n = $('st-status-' + id);
    if (n && text) n.textContent = text;
  }
  /** The short state of an area in the menu (phone) and on the start page. */
  function setState(id, text) {
    document.querySelectorAll('[data-state-of="' + id + '"]').forEach((n) => { n.textContent = text || ''; });
  }

  // "Hinzufügen" panels: the page or card action opens the form above the list.
  function addPanel(btnId, panelId) {
    const btn = $(btnId);
    const panel = $(panelId);
    if (!btn || !panel) return null;
    const close = (back) => {
      panel.hidden = true;
      btn.setAttribute('aria-expanded', 'false');
      panel.querySelectorAll('.st-err').forEach((x) => { x.hidden = true; });
      if (back) btn.focus();
    };
    btn.addEventListener('click', () => {
      if (!panel.hidden) { close(false); return; }
      panel.hidden = false;
      btn.setAttribute('aria-expanded', 'true');
      const f = panel.querySelector('input:not([type="color"]):not([disabled])');
      if (f) f.focus();
    });
    panel.querySelectorAll('[data-add-cancel]').forEach((b) => b.addEventListener('click', () => {
      panel.querySelectorAll('input:not([type="color"])').forEach((i) => { i.value = ''; });
      close(true);
    }));
    panel.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); close(true); } });
    return { close };
  }

  // ── Search ──
  const search = $('st-search');
  const searchCount = $('st-search-count');
  let query = '';
  function sectionText(id) {
    const sec = sectionEl(id);
    const link = navItems.find((x) => x.dataset.section === id);
    return [navLabel(id), sec ? sec.dataset.stKeywords : (link && link.dataset.stKeywords) || '', sec ? sec.textContent : ''].join(' ');
  }
  function runSearch() {
    query = search.value;
    let shown = 0;
    navItems.forEach((b) => {
      if (b.dataset.section === 'start') return;
      const hit = U.matches(sectionText(b.dataset.section), query);
      b.parentElement.hidden = !hit;
      if (hit) shown++;
    });
    nav.querySelectorAll('.stx-grp').forEach((g) => {
      g.hidden = !g.querySelector('li:not([hidden])');
    });
    $('st-nav-empty').hidden = shown > 0;
    nav.classList.toggle('stx-searching', !!query.trim());
    searchCount.textContent = query.trim() ? tp('st.search_count', shown) : '';
    applySearchToSection();
  }
  function applySearchToSection() {
    const sec = current && sectionEl(current);
    if (!sec) return;
    const head = [navLabel(current), sec.dataset.stKeywords, (sec.querySelector('.stx-ph') || {}).textContent].join(' ');
    const whole = !query.trim() || current === 'start' || U.matches(head, query);
    sec.querySelectorAll('.stx-card').forEach((c) => { c.classList.toggle('st-search-miss', !whole && !U.matches(c.textContent, query)); });
  }
  search.addEventListener('input', runSearch);
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { search.value = ''; runSearch(); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      const first = navItems.find((b) => b.dataset.section !== 'start' && !b.parentElement.hidden);
      if (!first) return;
      if (first.dataset.ext) location.assign(first.getAttribute('href'));
      else show(first.dataset.section, { push: true, focus: true });
    }
  });

  // Copy buttons of read-only rows.
  page.addEventListener('click', (e) => {
    const c = e.target.closest('[data-st-copy]');
    if (c) { const v = $(c.dataset.stCopy); if (v) copyText(v.textContent.trim()); }
  });

  // Shared action: clear the activity log (Daten + Gefahrenzone).
  document.querySelectorAll('[data-st-action="clear-logs"]').forEach((b) => b.addEventListener('click', async () => {
    if (!(await D.confirm({ title: t('st.cleanup.confirm_title'), message: t('st.cleanup.confirm'), okLabel: t('st.cleanup.confirm_ok'), danger: true }))) return;
    busy(b, true);
    const r = await call(api.post('/api/v1/settings/clear-logs', {}));
    busy(b, false);
    if (r.ok) toast(t('st.cleanup.done', { n: r.deleted || 0 }));
    else toast(errText(r), 'error');
  }));

  // ══ Sections ══════════════════════════════════════════════════════════
  const get = (url) => call(api.get(url));
  const put = (url, body) => call(api.put(url, body));
  const post = (url, body) => call(api.post(url, body || {}));
  const del = (url) => call(api.del(url));
  const int = (v) => parseInt(v, 10);

  // ── Start (/settings): tiles, "Braucht deine Aufmerksamkeit", every area's
  // state (GET /api/v1/settings/overview), the services (WireGuard, Caddy).
  const ICONS = {
    updates: 'M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5', backup: 'M12 3v12M7 10l5 5 5-5M4 21h16',
    domains: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3 12h18M12 3a14 14 0 0 1 0 18', plugins: 'M14 4h-4v3H7v4h3v3h4v-3h3V7h-3zM5 20h14',
    lizenz: 'M15 7a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM12 10v11M12 14h3M12 18h2', email: 'M3 5h18v14H3zM3 6l9 7 9-7',
    service: 'M5 12h14M12 5v14M7 7l10 10',
  };
  const start = { overview: null, services: {}, svcDone: 0 };
  function svcName(id) { return id === 'wg' ? 'WireGuard' : 'Caddy'; }
  function attentionRows() {
    const rows = ((start.overview && start.overview.attention) || []).slice();
    ['wg', 'caddy'].forEach((k) => {
      if (start.services[k] === 'crit') rows.unshift({ id: k + '_down', kind: k + '_down', tone: 'crit', section: 'start', href: '#st-c-services', params: {} });
    });
    return rows;
  }
  function attText(r, part) {
    const p = Object.assign({}, r.params || {});
    if (p.at) p.at = O.fmtAgo(p.at, lang) || O.fmtDateTime(p.at, lang);
    return t('st.att.' + r.kind + '.' + part, p);
  }
  function renderAttention() {
    const rows = attentionRows();
    const box = $('st-att-list');
    clear(box);
    if (!rows.length) box.appendChild(el('li', { class: 'st-empty', text: t('st.att.none') }));
    rows.forEach((r) => {
      const tone = r.tone === 'crit' ? 'crit' : 'warn';
      const a = el('a', { class: 'pgx-btn pgx-btn-sm', href: r.href, text: attText(r, 'action') });
      box.appendChild(el('li', { class: 'stx-row stx-att', 'data-tone': tone, 'data-kind': r.kind }, [
        el('span', { class: 'pgx-ic', 'data-size': 'sm' }, [icon(ICONS[r.section] || ICONS.service, 18)]),
        el('span', { class: 'stx-nm' }, [el('b', { text: attText(r, 'title') }), el('small', { text: attText(r, 'sub') })]),
        el('span', { class: 'pgx-pill', 'data-tone': tone, text: attText(r, 'pill') }),
        a,
      ]));
    });
    const n = rows.length;
    $('st-att-n').textContent = String(n);
    const cnt = $('st-att-count');
    cnt.textContent = String(n);
    cnt.hidden = n === 0;
    cnt.setAttribute('aria-label', tp('st.att.count', n));
    const ov = start.overview;
    setStatus('start', (ov && ov.version ? t('st.start.status', { version: ov.version }) : $('st-status-start').textContent.split(' · ')[0])
      + (n ? ' · ' + tp('st.start.points', n) : ' · ' + t('st.start.all_good')));
    // dots in the menu: every area with an open point
    const by = {};
    rows.forEach((r) => { by[r.section] = true; });
    navItems.forEach((b) => { if (b.dataset.section !== 'start') setDot(b.dataset.section, !!by[b.dataset.section]); });
  }
  function renderOverview() {
    const ov = start.overview;
    if (!ov) return;
    Object.entries(ov.states || {}).forEach(([id, st]) => {
      const p = Object.assign({}, st.params || {});
      if (p.at) p.at = O.fmtAgo(p.at, lang) || O.fmtDateTime(p.at, lang);
      if (p.plan) p.plan = t('license.plan_' + p.plan) !== 'license.plan_' + p.plan ? t('license.plan_' + p.plan) : p.plan;
      setState(id, p.n != null ? tp(st.key, p.n, p) : t(st.key, p));
    });
    const d = ov.tiles && ov.tiles.domains;
    if (d) {
      $('st-tile-domains-v').textContent = String(d.total);
      $('st-tile-domains-s').textContent = d.failed ? tp('st.tile.domains_failed', d.failed) : d.pending ? tp('st.tile.domains_pending', d.pending) : (d.total ? t('st.tile.domains_ok') : t('st.domains.none'));
      $('st-tile-domains').dataset.tone = d.failed ? 'crit' : d.pending ? 'warn' : 'good';
    }
    const b = ov.tiles && ov.tiles.backup;
    if (b) {
      $('st-tile-backup-v').textContent = b.last ? fmtTime(b.last.at) : '–';
      const sub = [];
      if (b.last) sub.push(O.fmtAgo(b.last.at, lang) || O.fmtDateTime(b.last.at, lang));
      if (b.last && b.last.size) sub.push(O.fmtBytes(b.last.size));
      sub.push(b.offsite ? tp('st.tile.backup_targets', b.offsite) : t('st.tile.backup_local'));
      $('st-tile-backup-s').textContent = b.last ? sub.join(' · ') : t('st.bk.never');
      $('st-tile-backup').dataset.tone = b.failing ? 'crit' : 'blue';
    }
    const upd = $('st-start-update');
    upd.hidden = !(ov.updates && ov.updates.lastAction === 'waiting_window');
  }
  function renderServices() {
    const s = start.services;
    const known2 = ['wg', 'caddy'].filter((k) => s[k]);
    if (known2.length < 2) return;
    const ok = known2.filter((k) => s[k] === 'good').length;
    $('st-tile-services-v').textContent = ok + ' / 2';
    const bad = known2.filter((k) => s[k] === 'crit').map(svcName);
    $('st-tile-services-s').textContent = bad.length ? t('st.tile.services_bad', { names: bad.join(', ') }) : (ok === 2 ? t('st.tile.services_ok') : t('st.services.unknown'));
    $('st-tile-services').dataset.tone = bad.length ? 'crit' : ok === 2 ? 'good' : 'warn';
  }
  SECTIONS.start = {
    async load() {
      const wgDetail = $('st-svc-wg-detail');
      if (!wgDetail.dataset.base) wgDetail.dataset.base = wgDetail.textContent;
      const [ov, wg, caddy] = await Promise.all([get('/api/v1/settings/overview'), get('/api/v1/wg/status'), get('/api/v1/caddy/status')]);
      if (ov.ok) start.overview = ov.data;
      const wgOk = !!(wg && wg.running);
      setService('st-svc-wg', wg && wg.ok !== false ? (wgOk ? 'good' : 'crit') : 'warn');
      const online = wg && Array.isArray(wg.peers) ? wg.peers.filter((p) => p.isOnline).length : null;
      wgDetail.textContent = wgDetail.dataset.base + (online != null && wgOk ? ' · ' + tp('st.services.wg_peers', online) : '');
      const cOk = !!(caddy && caddy.running);
      setService('st-svc-caddy', caddy && caddy.ok !== false ? (cOk ? 'good' : 'crit') : 'warn');
      $('st-svc-caddy-detail').textContent = cOk
        ? t('st.services.caddy_detail', { http: caddy.httpRoutes || 0, l4: caddy.l4Routes || 0 })
        : '';
      renderServices();
      renderOverview();
      renderAttention();
    },
  };
  function setService(id, state) {
    const row = $(id);
    row.dataset.state = state;
    $(id + '-state').dataset.state = state;
    $(id + '-state').textContent = t(state === 'good' ? 'st.services.running' : state === 'crit' ? 'st.services.stopped' : 'st.services.unknown');
    start.services[id === 'st-svc-wg' ? 'wg' : 'caddy'] = state;
  }
  $('st-wg-restart').addEventListener('click', async (e) => {
    const b = e.currentTarget;
    if (!(await D.confirm({ title: t('st.services.wg_restart_title'), message: t('settings.svc.wg_restart_confirm'), okLabel: t('st.services.wg_restart_ok') }))) return;
    busy(b, true);
    const r = await post('/api/v1/wg/restart');
    busy(b, false);
    if (r.ok && r.success) { toast(t('st.services.wg_restarted')); SECTIONS.start.load(); } else toast(r.ok ? t('settings.svc.wg_restart_failed') : errText(r), 'error');
  });
  $('st-caddy-reload').addEventListener('click', async (e) => {
    const b = e.currentTarget;
    busy(b, true);
    const r = await post('/api/v1/caddy/reload');
    busy(b, false);
    if (r.ok && r.success) { toast(t('st.services.caddy_reloaded')); SECTIONS.start.load(); } else toast(errText(r), 'error');
  });
  const startBackup = $('st-start-backup');
  if (startBackup) startBackup.addEventListener('click', async () => {
    busy(startBackup, true);
    const r = await post('/api/v1/settings/autobackup/run');
    busy(startBackup, false);
    if (r.ok) { toast(t('st.bk.run_ok', { file: r.filename })); SECTIONS.start.load(); } else toast(errText(r), 'error');
  });

  // ── Domains & Zertifikate ──
  const domList = $('st-dom-list');
  let domFilter = 'all';
  let domItems = [];
  function domainRow(d) {
    const state = d.status === 'verified' ? 'good' : d.status === 'failed' ? 'crit' : 'warn';
    const label = t(d.status === 'verified' ? 'st.domains.verified' : d.status === 'failed' ? 'st.domains.failed' : 'st.domains.pending');
    const check = TG ? TG.parseCheck(d.check_json) : null;
    const code = TG ? TG.dnsCode(d) : null;
    let detail;
    if (d.status === 'failed') detail = code && TG ? TG.dnsCodeText(code) : (d.last_error || '');
    else if (d.status === 'verified') detail = d.verified_at ? t('st.domains.verified_at', { when: O.fmtAgo(d.verified_at, lang) || O.fmtDateTime(d.verified_at, lang) }) : '';
    else detail = t('st.domains.unchecked');
    const info = el('div', { class: 'st-li-main' }, [
      el('div', { class: 'st-li-title st-mono', text: d.domain }),
      detail ? el('div', { class: 'st-li-sub', text: detail }) : null,
      check && check.detail && d.status === 'failed' ? el('div', { class: 'st-li-sub st-mono', text: String(check.detail) }) : null,
    ]);
    if (check && TG) {
      const box = TG.recordsEl(check);
      box.hidden = true;
      const tg = el('button', { type: 'button', class: 'st-link-btn', 'aria-expanded': 'false', text: t('settings.tls.records_show') });
      tg.addEventListener('click', () => { box.hidden = !box.hidden; tg.setAttribute('aria-expanded', box.hidden ? 'false' : 'true'); });
      info.appendChild(el('div', { class: 'st-li-extra' }, [tg, box]));
      const caa = TG.caaEl ? TG.caaEl(check, { compact: true }) : null;
      if (caa) info.appendChild(caa);
    }
    const verify = el('button', { type: 'button', class: 'pgx-btn pgx-btn-sm', text: t('st.domains.recheck') });
    verify.addEventListener('click', async () => {
      busy(verify, true);
      const r = await post('/api/v1/settings/domains/' + d.id + '/verify');
      busy(verify, false);
      if (r.ok) SECTIONS.domains.loadList(); else toast(errText(r), 'error');
    });
    const remove = el('button', { type: 'button', class: 'st-icon-btn', 'aria-label': t('st.domains.remove_label', { domain: d.domain }), title: t('st.domains.remove_label', { domain: d.domain }) }, [icon(ICON_TRASH)]);
    remove.addEventListener('click', async () => {
      // "Namen im VPN" hangs on this domain: say so before it goes (the names go on working)
      const names = await get('/api/v1/settings/vpn-names');
      const zone = names.ok && names.data.custom && names.data.base_domain === String(d.domain).toLowerCase() ? names.data.primary : '';
      if (!(await D.confirm({ title: t('st.domains.remove_title'), message: t('st.domains.remove_msg', { domain: d.domain }),
        detail: zone ? t('st.names.remove_detail', { zone }) : undefined, okLabel: t('st.remove'), danger: true }))) return;
      const r = await del('/api/v1/settings/domains/' + d.id);
      if (r.ok) SECTIONS.domains.loadList(); else toast(errText(r), 'error');
    });
    return el('li', { class: 'st-li', 'data-domain': d.domain, 'data-state': state }, [
      el('span', { class: 'pgx-ic', 'data-size': 'sm' }, [icon(ICONS.domains, 18)]),
      info, pill(state, label), el('div', { class: 'st-li-actions' }, [verify, remove]),
    ]);
  }
  function renderDomains() {
    clear(domList);
    const list = domItems.filter((d) => domFilter === 'all' || (domFilter === 'verified' ? d.status === 'verified' : d.status !== 'verified'));
    if (!domItems.length) domList.appendChild(empty(t('st.domains.none')));
    else if (!list.length) domList.appendChild(empty(t('st.domains.none_filtered')));
    list.forEach((d) => domList.appendChild(domainRow(d)));
  }
  $('st-dom-filter').addEventListener('change', () => { domFilter = $('st-dom-filter').dataset.value || 'all'; renderDomains(); });
  SECTIONS.domains = {
    async loadList() {
      const r = await get('/api/v1/settings/domains');
      if (!r.ok) { clear(domList); domList.appendChild(empty(errText(r))); return r; }
      domItems = r.data.domains || [];
      renderDomains();
      const ok = domItems.filter((d) => d.status === 'verified').length;
      const open = domItems.filter((d) => d.status !== 'verified');
      $('st-dom-f-all').textContent = String(domItems.length);
      $('st-dom-f-verified').textContent = String(ok);
      $('st-dom-f-open').textContent = String(open.length);
      $('st-dom-t-ok').textContent = ok + ' / ' + domItems.length;
      $('st-dom-t-pending').textContent = String(open.length);
      $('st-dom-t-pending-s').textContent = open.length ? open.slice(0, 2).map((d) => d.domain).join(', ') + (open.length > 2 ? ' …' : '') : t('st.domains.tile_pending_none');
      $('st-dom-t-ip').textContent = r.data.serverIp || '—';
      $('st-dom-t-ip-s').textContent = r.data.serverIpOverride ? t('st.domains.tile_ip_fixed') : t('st.domains.tile_ip_auto');
      $('st-r-ip4').textContent = r.data.serverIp || '—';
      $('st-r-ip6').textContent = r.data.serverIpv6 || '—';
      $('st-dom-ipwarn').hidden = !r.data.serverIpWarning;
      setDot('domains', domItems.some((d) => d.status !== 'verified') || !!r.data.serverIpWarning);
      setStatus('domains', [tp('st.domains.status_n', domItems.length), open.length ? tp('st.domains.status_open', open.length) : t('st.domains.status_all_ok')].join(' · '));
      return r;
    },
    async loadCerts() {
      const r = await get('/api/v1/tls/status');
      if (!r.ok) return;
      const issued = (r.hosts || []).filter((h) => h.state === 'issued' && h.days_left != null);
      const failed = (r.hosts || []).filter((h) => h.state === 'failed' || h.state === 'paused').length;
      const min = issued.length ? Math.min(...issued.map((h) => h.days_left)) : null;
      $('st-dom-t-certs').textContent = min == null ? '–' : tp('st.domains.tile_days', min);
      $('st-dom-t-certs-s').textContent = failed ? tp('st.domains.tile_certs_failed', failed) : (min == null ? t('st.domains.tile_certs_none') : t('st.domains.tile_certs_sub'));
    },
    async load() {
      const [r, acme, tls] = await Promise.all([this.loadList(), get('/api/v1/settings/acme-email'), get('/api/v1/settings/tls'), this.loadCerts()]);
      const vals = {};
      if (r.ok) { vals['srv-ip'] = r.data.serverIpOverride || ''; vals['srv-ip6'] = r.data.serverIpv6Override || ''; }
      if (acme.ok) {
        vals['acme-email'] = acme.data.email;
        $('st-acme').placeholder = acme.data.inherited ? t('st.acme.email_ph_env') : t('st.acme.email_ph');
      }
      if (tls.ok) vals['tls-attempts'] = tls.max_attempts;
      fill('domains', vals);
    },
    groups: [
      { fields: ['srv-ip', 'srv-ip6'], errorField: 'srv-ip',
        save: (v) => api.put('/api/v1/settings/domains/server-ip', { ip: v['srv-ip'].trim(), ipv6: v['srv-ip6'].trim() }),
        after: () => SECTIONS.domains.loadList() },
      { fields: ['acme-email'], errorField: 'acme-email',
        save: (v) => api.put('/api/v1/settings/acme-email', { email: v['acme-email'].trim() })
          .then((r) => (r && r.ok && r.warning ? Object.assign({}, r, { warning: t(r.warning) }) : r)) },
      { fields: ['tls-attempts'], map: { max_attempts: 'tls-attempts' }, errorField: 'tls-attempts',
        save: (v) => api.put('/api/v1/settings/tls', { max_attempts: int(v['tls-attempts']) }) },
    ],
  };
  const domAdd = addPanel('st-dom-addbtn', 'st-dom-add');
  $('st-dom-add').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('st-dom-input');
    const err = $('st-dom-add-err');
    err.hidden = true;
    const domain = input.value.trim();
    if (!domain) { input.focus(); return; }
    const b = e.currentTarget.querySelector('button[type="submit"]');
    busy(b, true);
    const r = await post('/api/v1/settings/domains', { domain });
    busy(b, false);
    if (r.ok) { input.value = ''; if (domAdd) domAdd.close(true); SECTIONS.domains.loadList(); } else { err.textContent = errText(r); err.hidden = false; input.focus(); }
  });

  // ── VPN & Netzwerk ──
  // "Namen im VPN": the zone of the device names (GET/PUT /api/v1/settings/vpn-names).
  // The card has four states (data-state): own — a domain of the admin,
  // std — the legacy zone, clash — the subdomain is taken, gone — the saved
  // domain was removed from "Domains / Routen".
  const VN_EXAMPLE = 'laptop-buero';
  const vn = { saved: null, check: null, checkKey: '', timer: null, seq: 0 };
  function vnKey(v) { return v['vn-domain'] + '|' + String(v['vn-sub'] || '').trim().toLowerCase(); }
  function vnZone(v) {
    const sub = String(v['vn-sub'] || '').trim().toLowerCase();
    return v['vn-domain'] ? sub + '.' + v['vn-domain'] : (vn.saved ? vn.saved.legacy : '');
  }
  function renderNames() {
    const d = vn.saved;
    if (!d) return;
    const v = valuesOf('netzwerk');
    const own = !!v['vn-domain'];
    const dirty = vnKey(v) !== vnKey({ 'vn-domain': d.base_domain, 'vn-sub': d.sub });
    const bad = own && vn.check && vn.checkKey === vnKey(v) && !vn.check.free ? vn.check : null;
    const gone = d.removed && own && v['vn-domain'] === d.base_domain;
    const card = $('card-vpn-names');
    card.dataset.state = bad ? 'clash' : gone ? 'gone' : own ? 'own' : 'std';
    $('st-vn-active').hidden = !(d.custom && !d.removed && !dirty);
    // Unterbereich: only with an own domain
    const subIn = $('st-vn-sub');
    subIn.hidden = !own;
    $('st-vn-suffix').hidden = !own;
    $('st-vn-suffix').textContent = own ? '.' + v['vn-domain'] : '';
    $('st-vn-sub-off').hidden = own;
    const subErr = $('st-vn-sub-err');
    if (bad) { subIn.setAttribute('aria-invalid', 'true'); subErr.textContent = bad.error; subErr.hidden = false; } else if (subErr.dataset.vn) { subIn.removeAttribute('aria-invalid'); subErr.textContent = ''; subErr.hidden = true; }
    subErr.dataset.vn = bad ? '1' : '';
    if (gone) $('st-vn-domain').setAttribute('aria-invalid', 'true'); else $('st-vn-domain').removeAttribute('aria-invalid');
    // Vorschau
    const name = $('st-vn-preview-name');
    const note = $('st-vn-preview-note');
    const zone = vnZone(v);
    const subOk = !own || /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(String(v['vn-sub'] || '').trim().toLowerCase());
    $('st-vn-preview').hidden = !!bad || !subOk;
    clear(name);
    name.appendChild(document.createTextNode(VN_EXAMPLE));
    name.appendChild(el('i', { text: '.' + zone }));
    $('st-vn-preview').dataset.copy = VN_EXAMPLE + '.' + zone;
    clear(note);
    if (bad || !subOk) note.textContent = t('st.names.preview_wait');
    else if (own && zone !== d.legacy) {
      const parts = t('st.names.legacy_note', { name: '\u0000' }).split('\u0000');
      note.appendChild(document.createTextNode(parts[0]));
      note.appendChild(el('span', { class: 'st-mono', text: VN_EXAMPLE + '.' + d.legacy }));
      note.appendChild(document.createTextNode(parts[1] || ''));
    }
    // Domain entfernt
    const box = $('st-vn-removed');
    box.hidden = !gone;
    clear(box);
    if (gone) {
      box.appendChild(el('b', { text: t('st.names.removed_b', { domain: d.base_domain }) }));
      box.appendChild(document.createTextNode(' ' + t('st.names.removed', { zone: d.primary, legacy: d.legacy })));
    }
    $('st-vn-back-row').hidden = !gone;
  }
  // The live check (the same checks as the save): after the last keystroke.
  function scheduleNameCheck() {
    const v = valuesOf('netzwerk');
    clearTimeout(vn.timer);
    if (!v['vn-domain']) { vn.check = null; vn.checkKey = ''; return; }
    const key = vnKey(v);
    if (key === vn.checkKey) return;
    vn.timer = setTimeout(async () => {
      const seq = ++vn.seq;
      const r = await post('/api/v1/settings/vpn-names/check', { base_domain: v['vn-domain'], sub: String(v['vn-sub'] || '').trim() });
      if (seq !== vn.seq || !r.ok) return;
      vn.check = r.data;
      vn.checkKey = key;
      renderNames();
    }, 250);
  }
  function fmtWritten(iso) {
    if (!iso) return t('st.names.written_never');
    const d = new Date(iso);
    if (isNaN(d)) return t('st.names.written_never');
    const time = fmtTime(d);
    if (d.toDateString() === new Date().toDateString()) return t('st.names.today', { time });
    return d.toLocaleDateString(lang, { day: '2-digit', month: '2-digit', year: 'numeric' }) + ', ' + time;
  }
  async function loadNameState() {
    const r = await get('/api/v1/settings/vpn-names/status');
    if (!r.ok) return;
    const d = r.data;
    const svc = $('st-vn-service');
    svc.dataset.state = d.service === 'running' ? 'good' : d.service === 'off' ? '' : d.service === 'stale' ? 'warn' : 'crit';
    svc.dataset.service = d.service;
    svc.textContent = t('st.names.service_' + d.service);
    $('st-vn-written').textContent = fmtWritten(d.written);
    const e = d.entries || {};
    const box = $('st-vn-entries');
    clear(box);
    box.appendChild(document.createTextNode(String(e.total || 0) + ' '));
    box.appendChild(el('span', { class: 'vn-muted', text: '· ' + [tp('st.names.n_devices', e.devices || 0), tp('st.names.n_routes', e.routes || 0), tp('st.names.n_portal', e.portal || 0)].join(', ') }));
    const stale = $('st-vn-stale');
    stale.textContent = String(d.stale || 0);
    stale.dataset.state = d.stale ? 'warn' : '';
    $('st-vn-stale-link').hidden = !d.stale;
    const fixed = d.fixed || [];
    $('st-vn-fixed-n').textContent = tp((d.zones || []).length > 1 ? 'st.names.fixed_both' : 'st.names.fixed_one', fixed.length);
    const list = $('st-vn-fixed-list');
    clear(list);
    fixed.forEach((f) => {
      const li = el('li', { text: f.fqdns[0] });
      f.fqdns.slice(1).forEach((x) => li.appendChild(el('span', { text: x })));
      li.appendChild(el('span', { text: f.ip }));
      list.appendChild(li);
    });
  }
  async function loadNames() {
    const [n, dm] = await Promise.all([get('/api/v1/settings/vpn-names'), get('/api/v1/settings/domains')]);
    if (!n.ok) return {};
    const d = n.data;
    vn.saved = d;
    vn.check = null;
    vn.checkKey = '';
    const sel = $('st-vn-domain');
    while (sel.options.length > 1) sel.remove(1);
    const known = dm.ok ? (dm.data.domains || []) : [];
    known.forEach((x) => sel.appendChild(el('option', { value: x.domain, text: x.domain })));
    if (d.base_domain && !known.some((x) => x.domain === d.base_domain)) {
      sel.appendChild(el('option', { value: d.base_domain, text: t('st.names.removed_option', { domain: d.base_domain }) }));
    }
    return { 'vn-domain': d.base_domain || '', 'vn-sub': d.custom ? d.sub : d.default_sub };
  }
  // "Zertifikat für die Namen": the wildcard certificate *.<zone> via ACME
  // DNS-01 (GET/PUT/DELETE /api/v1/settings/vpn-cert, POST …/test, …/renew;
  // services/vpnCert.js). The card has one view at a time (data-view):
  // locked, nozone, off, setup, pending, active, error. The setup fields
  // (vc-*) are saved with the save bar like every setting; "Testen" acts at
  // once and saves nothing. Credential values never come back from the
  // server — a stored secret shows as "gespeichert", left empty it stays.
  const VC_TONE = { desec_delegated: 'good', hetzner: 'warn', ionos: 'warn', netcup: 'warn', inwx: 'warn', allinkl: 'crit', ovh: 'good', desec: 'good', cloudflare: 'good', rfc2136: 'good', acmedns: 'good' };
  const VC_PH = {
    ionos: { api_token: 'präfix.geheimnis' },
    netcup: { customer_number: '12345' },
    allinkl: { kas_username: 'w0123456' },
    rfc2136: { server: 'ns1.example.com:53', key_name: 'gatecontrol' },
    acmedns: { server_url: 'https://acme-dns.example.com', fulldomain: '…​.auth.acme-dns.io' },
  };
  const VC_DELAY = { netcup: 300, hetzner: 30 };
  const VC_STEPS = ['login', 'zone', 'write', 'visible', 'delete'];
  const vc = { saved: null, setup: false, poll: null, testPoll: null, catalog: [] };
  const vcEye = 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z';
  function vcMeta(id) { return vc.catalog.find((p) => p.id === id) || null; }
  function vcHas(key) { return window.GC.t[key] != null; }
  function vcDate(iso) {
    const d = new Date(iso);
    return isNaN(d) ? '' : d.toLocaleDateString(lang, { day: '2-digit', month: '2-digit', year: 'numeric' });
  }
  // every credential field of the catalog, as save-bar field name
  function vcCredFields() {
    const out = new Set();
    vc.catalog.forEach((p) => p.fields.forEach((f) => out.add('vc-f-' + f.key)));
    return Array.from(out);
  }
  function vcFieldMap() {
    const m = { provider: 'vc-provider', delegate: 'vc-delegate', propagation_delay: 'vc-delay' };
    vc.catalog.forEach((p) => p.fields.forEach((f) => { m[f.key] = 'vc-f-' + f.key; }));
    return m;
  }
  function vcUsesDelegate(v) {
    const id = v['vc-provider'];
    const m = vcMeta(id);
    if (!m || m.own_cname) return false;
    return m.delegated || v['vc-cname'] === true;
  }
  /** The request body of the setup (save and test): only filled credential fields. */
  function vcBody(v) {
    const m = vcMeta(v['vc-provider']);
    const credentials = {};
    if (m) m.fields.forEach((f) => { const x = String(v['vc-f-' + f.key] || '').trim(); if (x) credentials[f.key] = x; });
    return {
      provider: v['vc-provider'],
      credentials,
      delegate: vcUsesDelegate(v) ? String(v['vc-delegate'] || '').trim() : '',
      propagation_delay: v['vc-delay'] === '' ? undefined : int(v['vc-delay']),
    };
  }
  function vcText(node, key, params) {
    clear(node);
    // {code} parts of the text (names, records) in monospace
    const s = t(key, params);
    s.split(/(\[\[[^\]]*\]\])/).forEach((part) => {
      const m = /^\[\[(.*)\]\]$/.exec(part);
      node.appendChild(m ? el('span', { class: 'st-mono', text: m[1] }) : document.createTextNode(part));
    });
    return node;
  }
  function vcBox(node, bold, rest) {
    clear(node);
    if (bold) node.appendChild(el('b', { text: bold }));
    if (rest) node.appendChild(document.createTextNode((bold ? ' ' : '') + rest));
    node.hidden = !bold && !rest;
  }
  function vcView() {
    const d = vc.saved;
    if (!d) return 'nozone';
    if (!d.licensed) return 'locked';
    if (d.state === 'no_zone') return 'nozone';
    if (vc.setup) return 'setup';
    if (d.state === 'off' || d.state === 'zone_changed') return 'off';
    if (d.state === 'pending') return 'pending';
    if (d.state === 'active') return 'active';
    return 'error';
  }
  /** The input rows of the chosen provider (rebuilt on a provider change). */
  function vcRenderFields(id, keep) {
    const box = $('st-vc-fields');
    clear(box);
    const d = vc.saved || {};
    const m = vcMeta(id);
    const rights = $('st-vc-rights');
    if (!m) { rights.hidden = true; return; }
    const same = id === d.provider;
    rights.dataset.tone = VC_TONE[id] || 'warn';
    const base = (d.detected && d.detected.base) || '';
    const words = { zone: d.zone || '', base, sub: base && d.zone && d.zone.endsWith('.' + base) ? d.zone.slice(0, -(base.length + 1)) : '' };
    vcBox(rights, t('st.vc.r.' + id + '_b'), t('st.vc.r.' + id, words));
    const fresh = {};
    m.fields.forEach((f) => {
      const name = 'vc-f-' + f.key;
      const fid = 'st-vc-f-' + f.key;
      const labelKey = 'st.vc.f.' + id + '.' + f.key;
      const label = vcHas(labelKey) ? t(labelKey) : t('st.vc.f.' + f.key);
      const hintKey = labelKey + '_hint';
      const stored = same && (d.fields_set || []).includes(f.key);
      const hint = [vcHas(hintKey) ? t(hintKey, words) : '', !f.required ? t('st.vc.optional') : ''].filter(Boolean).join(' ');
      const text = el('div', { class: 'st-row-text' }, [
        el('label', { class: 'st-label', for: fid, id: fid + '-label', text: label }),
        hint ? el('span', { class: 'st-hint', id: fid + '-hint', text: hint }) : null,
        el('span', { class: 'st-err', id: fid + '-err', role: 'alert', hidden: true })]);
      let ctl;
      if (f.kind === 'select') {
        ctl = el('select', { class: 'st-select', id: fid, 'data-st-field': name, 'aria-describedby': fid + '-err' },
          (f.options || []).map((o) => el('option', { value: o, text: o })));
      } else {
        ctl = el('input', {
          type: f.kind === 'secret' ? 'password' : 'text', class: 'st-input st-mono', id: fid, 'data-st-field': name,
          maxlength: '4096', autocomplete: f.kind === 'secret' ? 'new-password' : 'off', spellcheck: 'false', autocapitalize: 'none',
          placeholder: stored && f.kind === 'secret' ? t('st.vc.stored') : ((VC_PH[id] && VC_PH[id][f.key]) || ''),
          'aria-describedby': (hint ? fid + '-hint ' : '') + fid + '-err',
        });
      }
      const ctlBox = el('div', { class: 'st-row-ctl' }, ctl);
      if (f.kind === 'secret') {
        const eye = el('button', { type: 'button', class: 'st-icon-btn', 'aria-label': t('st.vc.show'), title: t('st.vc.show'), 'aria-pressed': 'false' }, icon(vcEye, 15));
        eye.addEventListener('click', () => {
          const shown = ctl.type === 'text';
          ctl.type = shown ? 'password' : 'text';
          eye.setAttribute('aria-pressed', shown ? 'false' : 'true');
        });
        ctlBox.appendChild(eye);
      }
      box.appendChild(el('div', { class: 'st-row', 'data-st-row': name }, [text, ctlBox]));
      const plain = same && d.fields_plain ? d.fields_plain[f.key] : undefined;
      fresh[name] = keep && keep[name] != null ? keep[name] : (plain != null ? plain : (f.kind === 'select' ? (f.options || [])[0] : ''));
    });
    // a new row starts "saved" with its first value; only typing makes it dirty
    fill('netzwerk', fresh);
  }
  function vcRenderChecks(test) {
    const list = $('st-vc-checks');
    clear(list);
    list.hidden = !test;
    if (!test) return;
    const steps = test.steps || [];
    let runningShown = false;
    steps.forEach((s, i) => {
      let state = s.status === 'ok' ? 'ok' : s.status === 'fail' ? 'bad' : s.status === 'skip' ? 'skip' : '';
      if (!state && test.running && !runningShown) { state = 'run'; runningShown = true; }
      const zone = (steps[1] && steps[1].detail) || (test.result && test.result.zone) || '';
      // the device area's challenge: only when the test ran it (passing on is on)
      if (s.step === 'devices' && !test.devices) return;
      const label = s.step === 'zone' && zone ? t('st.vc.step.zone_named', { zone })
        : s.step === 'devices' ? t('st.vc.step.devices', { name: s.detail || (test.devices && (test.devices.lookup || test.devices.record)) || '' }) : t('st.vc.step.' + s.step);
      const body = el('span', {}, label);
      if (s.step === 'visible' && state === 'ok' && test.result && test.result.ok) {
        const secs = Math.round((test.result.propagation_ms || 0) / 1000);
        const small = el('small', { text: t('st.vc.step.visible_done', { s: secs, ns: (test.result.nameservers || []).join(', '), d: test.result.suggested_delay }) + ' ' });
        const take = el('button', { type: 'button', class: 'vn-link', text: t('st.vc.take') });
        take.addEventListener('click', () => {
          const n = fieldEl('netzwerk', 'vc-delay');
          if (n) { n.value = String(test.result.suggested_delay); n.dispatchEvent(new Event('input', { bubbles: true })); }
          $('st-vc-adv').open = true;
        });
        small.appendChild(take);
        body.appendChild(small);
      }
      if (state === 'bad') {
        const code = s.code || (test.result && test.result.code) || '';
        const why = vcHas('st.vc.code.' + code) ? t('st.vc.code.' + code) : '';
        const said = s.error ? t('st.vc.said', { error: s.error }) : '';
        body.appendChild(el('small', { text: [why, said].filter(Boolean).join(' ') }));
      }
      list.appendChild(el('li', { 'data-s': state }, [el('span', { class: 'vc-ic', 'aria-hidden': 'true', text: state === 'ok' ? '✓' : state === 'bad' ? '✕' : state === 'run' ? '…' : state === 'skip' ? '–' : String(i + 1) }), body]));
    });
    if (!test.running && test.result && !test.result.ok && !steps.some((s) => s.status === 'fail')) {
      const code = test.result.code || '';
      list.appendChild(el('li', { 'data-s': 'bad' }, [el('span', { class: 'vc-ic', 'aria-hidden': 'true', text: '✕' }),
        el('span', { text: [vcHas('st.vc.code.' + code) ? t('st.vc.code.' + code) : t('st.err.generic'), test.result.error ? t('st.vc.said', { error: test.result.error }) : ''].filter(Boolean).join(' ') })]));
    }
  }
  function vcPill(view, dirty) {
    const d = vc.saved || {};
    const p = $('st-vc-pill');
    let key = null; let state = '';
    if (view === 'setup' && !dirty) { const was = vc.setup; vc.setup = false; view = vcView(); vc.setup = was; }
    if (view === 'setup') { key = 'st.vc.pill.unsaved'; state = 'info'; }
    else if (view === 'off') { key = d.state === 'zone_changed' ? 'st.vc.pill.zone_changed' : 'st.vc.pill.off'; state = d.state === 'zone_changed' ? 'warn' : ''; }
    else if (view === 'pending') { key = 'st.vc.pill.pending'; state = 'info'; }
    else if (view === 'active') {
      const soon = d.certificate && d.certificate.days_left != null && d.certificate.days_left < 14;
      key = soon ? 'st.vc.pill.expiring' : 'st.vc.pill.active'; state = soon ? 'warn' : 'good';
    } else if (view === 'error') { key = 'st.vc.pill.' + d.state; state = d.state === 'failed' ? 'warn' : 'crit'; }
    p.hidden = !key;
    if (key) { p.textContent = t(key); p.dataset.state = state; }
  }
  function vcErrorBox() {
    const d = vc.saved || {};
    const c = d.certificate || {};
    const name = d.provider ? t('st.vc.p.' + d.provider) : '';
    const err = (d.suspended && d.suspended.error) || c.last_error || '';
    const said = err ? t('st.vc.said_by', { provider: name, error: err }) : '';
    const still = c.days_left != null && c.days_left > 0 && c.not_after ? t('st.vc.err.still', { date: vcDate(c.not_after) }) : '';
    let bold = ''; let rest = '';
    if (d.state === 'paused' && c.paused_reason === 'preflight') {
      bold = t('st.vc.err.caa_b');
      const pf = c.preflight || {};
      rest = t('st.vc.err.caa', { zone: d.zone || '', suggestion: pf.caa_suggestion || '' });
    } else if (d.state === 'paused') {
      bold = t('st.vc.err.paused_b', { n: c.attempts || c.max_attempts || 0 });
      rest = [said, t('st.vc.err.paused'), still, t('st.vc.err.fix')].filter(Boolean).join(' ');
    } else if (d.state === 'failed') {
      bold = t('st.vc.err.failed_b');
      rest = [said, t('st.vc.err.failed', { n: c.attempts || 1, max: c.max_attempts || '' }), still].filter(Boolean).join(' ');
    } else if (d.state === 'suspended') {
      bold = t('st.vc.err.suspended_b');
      rest = [said, t('st.vc.err.suspended'), still].filter(Boolean).join(' ');
    } else if (d.state === 'unreadable') {
      bold = t('st.vc.err.unreadable_b');
      rest = t('st.vc.err.unreadable');
    }
    vcBox($('st-vc-error'), bold, rest);
  }
  function renderCert() {
    const d = vc.saved;
    const card = $('card-vpn-cert');
    if (!card || !d) return;
    const v = valuesOf('netzwerk');
    // the setup fields (not those of "An Geräte weitergeben" and "Links auf die neue Adresse")
    const dirty = dirtyOf('netzwerk').some((f) => f.startsWith('vc-') && !f.startsWith('vc-share') && f !== 'vc-links');  // vc-share-label belongs to passing on
    if (dirty) vc.setup = true;
    const view = vcView();
    card.dataset.view = view;
    card.querySelectorAll('[data-vc-show]').forEach((n) => { n.hidden = !n.dataset.vcShow.split(' ').includes(view); });
    // the card's actions in its head, by view
    $('st-vc-cancel').hidden = view !== 'setup' || dirty || !(d.provider || d.state === 'zone_changed');
    vcPill(view, dirty);
    const zone = d.zone || '';
    if (zone) vcText($('st-vc-desc'), 'st.vc.desc', { zone: '[[' + zone + ']]' }); else $('st-vc-desc').textContent = t('st.vc.desc_nozone');
    $('st-vc-wildcard').textContent = d.wildcard || '';
    vcText($('st-vc-covers-hint'), 'st.vc.covers_hint', { a: '[[nas-web.' + zone + ']]', b: '[[a.b.' + zone + ']]' });
    // off
    const home = 'home.' + (d.legacy || '');
    vcText($('st-vc-today'), 'st.vc.today', { portal: '[[' + home + ']]', zone: '[[' + zone + ']]' });
    const zc = $('st-vc-zonechanged');
    zc.hidden = d.state !== 'zone_changed';
    if (d.state === 'zone_changed') vcText(zc, 'st.vc.zone_changed', { old: '[[' + (d.stored_zone || '') + ']]', zone: '[[' + zone + ']]' });
    const det = d.detected && d.detected.provider ? d.detected : null;
    $('st-vc-detected-off').textContent = det ? t('st.vc.detected', { base: det.base, provider: t('st.vc.p.' + det.provider) }) : '';
    // setup
    $('st-vc-provider-hint').textContent = det ? t('st.vc.detected', { base: det.base, provider: t('st.vc.p.' + det.provider) }) + '.' : t('st.vc.provider_hint');
    const m = vcMeta(v['vc-provider']);
    $('st-vc-cname-wrap').hidden = !m || m.delegated || m.own_cname;
    $('st-vc-delegate-row').hidden = !vcUsesDelegate(v);
    vcText($('st-vc-delegate-hint'), 'st.vc.delegate_hint', { name: '[[_acme-challenge.' + zone + ']]' });
    // where the test record lands: the challenge name, or the CNAME target as typed
    let target = '_acme-challenge.' + zone;
    if (m && m.own_cname) target = String(v['vc-f-fulldomain'] || '').trim().toLowerCase();
    else if (vcUsesDelegate(v)) {
      const dl = String(v['vc-delegate'] || '').trim().toLowerCase().replace(/\.$/, '');
      target = dl ? (dl.startsWith('_acme-challenge.') ? dl : '_acme-challenge.' + dl) : '';
    }
    const plain = m && m.own_cname ? t('st.vc.test_target_acmedns') : t('st.vc.test_target_delegate');
    vcText($('st-vc-test-hint'), 'st.vc.test_hint', { name: target ? '[[' + target + ']]' : plain });
    $('st-vc-test').disabled = !m;
    // active / error
    const c = d.certificate || {};
    const valid = c.not_after && c.days_left != null && c.days_left > 0;
    $('st-vc-cert-row').hidden = !valid;
    if (valid) {
      const node = $('st-vc-valid');
      clear(node);
      node.appendChild(document.createTextNode(t('st.vc.valid_until', { date: vcDate(c.not_after) }) + ' '));
      node.appendChild(el('span', { class: 'st-hint', text: tp('st.vc.days_left', c.days_left) }));
    }
    $('st-vc-provider-name').textContent = d.provider ? t('st.vc.p.' + d.provider) : '';
    $('st-vc-saved').textContent = d.saved_at ? t('st.vc.saved_at', { date: vcDate(d.saved_at) }) : '';
    const used = d.used_by || [];
    $('st-vc-used-row').hidden = !used.length;
    vcText($('st-vc-used-hint'), 'st.vc.used_hint', { zone: '[[' + zone + ']]' });
    const ub = $('st-vc-used');
    clear(ub);
    used.forEach((u) => ub.appendChild(el('span', { class: 'vn-name' }, [el('code', { text: u.host }), el('small', { text: t('st.vc.used_' + u.kind) })])));
    // a service directly on a device keeps its own certificate: a route with a name of its own
    const rb = $('st-vc-routes');
    vcText(rb, 'st.vc.routes_box', { device: '[[nas.' + zone + ':5001]]', route: '[[nas-web.' + zone + ']]' });
    rb.appendChild(document.createTextNode(' '));
    rb.appendChild(el('a', { href: '/routes', class: 'vn-link', text: t('st.vc.routes_link') }));
    vcErrorBox();
    vcRenderLinks();
    vcRenderShare();
    $('st-vc-renew').hidden = !(view === 'active' && d.renew_possible);
    $('st-vc-retry').hidden = !(view === 'error' && d.renew_possible);
    // poll while Caddy fetches (pending, or failed and retrying)
    const wantPoll = view === 'pending' || (view === 'error' && d.state === 'failed');
    if (wantPoll && !vc.poll) {
      vc.poll = setInterval(async () => {
        if (current !== 'netzwerk' || vc.setup) return;
        const r = await get('/api/v1/settings/vpn-cert');
        if (r.ok) { vc.saved = r.data; renderCert(); }
      }, 10000);
    } else if (!wantPoll && vc.poll) { clearInterval(vc.poll); vc.poll = null; }
  }
  async function loadCert() {
    const r = await get('/api/v1/settings/vpn-cert');
    if (!r.ok) return {};
    const d = r.data;
    vc.saved = d;
    vc.catalog = d.catalog || [];
    vc.setup = false;
    vcRenderFields(d.provider || '');
    vcRenderChecks(d.test && (d.test.running || d.test.result) ? d.test : null);
    if (d.test && d.test.running) vcPollTest();
    vcRenderSharePeers();
    const sh = d.share || {};
    return { 'vc-links': !!(d.links && d.links.enabled), 'vc-share': !!sh.enabled, 'vc-share-label': sh.label || sh.default_label || '', 'vc-share-peers': (sh.allowed || []).slice().sort((a, b) => a - b), 'vc-provider': d.provider || '', 'vc-delay': d.propagation_delay, 'vc-cname': !!(d.delegate && d.provider !== 'desec_delegated'), 'vc-delegate': d.delegate || '' };
  }
  // "An Geräte weitergeben": the allowed devices as a list of checkboxes (one field)
  CUSTOM['vc-share-peers'] = {
    get() { return Array.from(document.querySelectorAll('#st-vc-share-peers input[type=checkbox]:checked')).map((c) => Number(c.value)).sort((a, b) => a - b); },
    set(v) {
      const want = new Set((Array.isArray(v) ? v : []).map(Number));
      document.querySelectorAll('#st-vc-share-peers input[type=checkbox]').forEach((c) => { c.checked = want.has(Number(c.value)); });
    },
  };
  // a gateway in "Darf abholen": has it fetched the certificate? (same states as on the gateway page)
  const VC_CERT_STATE = { fetched: 'good', stale: 'warn', pending: 'off', too_old: 'warn' };
  function vcCertPill(c) {
    if (!c || !VC_CERT_STATE[c.state]) return null;
    const node = pill(VC_CERT_STATE[c.state], t('st.vc.cert_' + c.state));
    node.classList.add('vc-cert-state');
    node.dataset.vcState = c.state;
    if (c.state === 'too_old') node.title = t('st.vc.cert_too_old_hint', { version: c.min_version || '1.43.0' });
    else if (c.fingerprint) node.title = c.fingerprint.slice(0, 8) + '…' + (c.not_after ? ' · ' + vcDate(c.not_after) : '');
    return node;
  }
  function vcRenderSharePeers() {
    const d = vc.saved || {};
    const sh = d.share || { peers: [] };
    const box = $('st-vc-share-peers');
    const keep = CUSTOM['vc-share-peers'].get();
    clear(box);
    sh.peers.forEach((p) => {
      const cb = el('input', { type: 'checkbox', value: String(p.id) });
      box.appendChild(el('label', { class: 'st-check' }, [cb, el('span', { text: p.name + (p.gateway ? ' · ' + t('st.vc.share_gateway') : '') }), vcCertPill(p.cert)]));
    });
    if (!sh.peers.length) box.appendChild(el('span', { class: 'st-hint', text: t('st.vc.share_no_peers') }));
    CUSTOM['vc-share-peers'].set(keep.length ? keep : sh.allowed);
  }
  // "Links auf die neue Adresse": which name the links get, and who cannot open it
  function vcRenderLinks() {
    const l = (vc.saved && vc.saved.links) || {};
    if (l.public_portal) vcText($('st-vc-links-note'), 'st.vc.links_public', {});
    else vcText($('st-vc-links-note'), 'st.vc.links_note', { new: '[[' + (l.new_host || '') + ']]', old: '[[' + (l.old_host || '') + ']]' });
  }
  function vcRenderShare() {
    const d = vc.saved || {};
    const sh = d.share || {};
    const v = valuesOf('netzwerk');
    const on = v['vc-share'] === true;
    $('st-vc-share-peers-row').hidden = !on;
    // only the device area's wildcard is passed on — the main one never
    const label = String(v['vc-share-label'] || sh.label || '').trim().toLowerCase();
    const dz = label && d.zone ? label + '.' + d.zone : (sh.device_zone || '');
    vcText($('st-vc-share-risk'), 'st.vc.share_risk', { area: '[[*.' + dz + ']]', zone: '[[*.' + (d.zone || '') + ']]' });
    $('st-vc-share-area').hidden = !on;
    // renamed only while passing on is off (the devices hold certificates of the old name)
    const labelInput = $('st-vc-share-label');
    labelInput.disabled = !!sh.enabled;
    vcText($('st-vc-share-area-note'), sh.enabled ? 'st.vc.devices_note_on' : 'st.vc.devices_note',
      { wildcard: '[[*.' + dz + ']]', example: '[[nas.' + dz + ']]', zone: '[[*.' + (d.zone || '') + ']]', free: (sh.reserved || []).map((r) => '[[' + r + ']]').join(', ') });
    const cn = sh.cname;
    $('st-vc-share-cname').hidden = !(on && cn);
    if (cn) vcText($('st-vc-share-cname'), 'st.vc.devices_cname', { record: '[[_acme-challenge.' + dz + '.  CNAME  ' + cn.target + '.]]' });
    const c = sh.certificate;
    $('st-vc-share-cert-row').hidden = !(sh.enabled && on);
    let certText = t('st.vc.devices_cert_pending');
    if (c && c.state === 'issued' && c.not_after && c.days_left > 0) certText = t('st.vc.devices_cert_valid', { date: vcDate(c.not_after) });
    else if (c && (c.state === 'failed' || c.state === 'paused')) certText = t('st.vc.devices_cert_failed') + (c.last_error ? ' ' + t('st.vc.said', { error: c.last_error }) : '');
    $('st-vc-share-cert').textContent = certText;
    const mig = sh.main_key_renewed_at && Date.now() - Date.parse(sh.main_key_renewed_at) < 30 * 86400000;
    $('st-vc-share-migrated').hidden = !mig;
    if (mig) vcText($('st-vc-share-migrated'), 'st.vc.devices_migrated', { zone: '[[*.' + (d.zone || '') + ']]', area: '[[*.' + dz + ']]', date: vcDate(sh.main_key_renewed_at) });
    $('st-vc-share-fp-row').hidden = !(on && sh.enabled && sh.fingerprint);
    $('st-vc-share-fp').textContent = sh.fingerprint ? sh.fingerprint.replace(/(.{8})(?=.)/g, '$1 ') : '';
    $('st-vc-rotate').hidden = !(vcView() === 'active' && sh.used);
  }

  function vcPollTest() {
    if (vc.testPoll) return;
    vc.testPoll = setInterval(async () => {
      const r = await get('/api/v1/settings/vpn-cert/test');
      if (!r.ok || !r.data) return;
      vcRenderChecks(r.data);
      if (!r.data.running) {
        clearInterval(vc.testPoll); vc.testPoll = null;
        busy($('st-vc-test'), false);
        const g = await get('/api/v1/settings/vpn-cert');
        if (g.ok) { vc.saved = Object.assign({}, vc.saved, { last_test: g.data.last_test }); }
      }
    }, 1500);
  }
  function vcStartSetup(provider) {
    vc.setup = true;
    const sel = $('st-vc-provider');
    if (provider != null && sel.value !== provider) {
      sel.value = provider;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    renderCert();
    sel.focus();
  }
  $('st-vc-setup').addEventListener('click', () => {
    const d = vc.saved || {};
    vcStartSetup(d.provider || (d.detected && d.detected.provider) || 'desec_delegated');
  });
  $('st-vc-change').addEventListener('click', () => vcStartSetup(null));
  $('st-vc-cancel').addEventListener('click', () => { vc.setup = false; vcRenderChecks(null); renderCert(); });
  $('st-vc-fix').addEventListener('click', () => vcStartSetup(null));
  $('st-vc-test').addEventListener('click', async (e) => {
    const v = valuesOf('netzwerk');
    const body = vcBody(v);
    delete body.propagation_delay;
    busy(e.currentTarget, true);
    const r = await post('/api/v1/settings/vpn-cert/test', body);
    if (!r.ok) {
      busy(e.currentTarget, false);
      if (r.fields) { const map = vcFieldMap(); for (const [k, msg] of Object.entries(r.fields)) showFieldError('netzwerk', map[k] || k, msg); }
      else toast(errText(r), 'error');
      return;
    }
    vcRenderChecks(r.data);
    vcPollTest();
  });
  async function vcAction(btn, fn, doneKey) {
    busy(btn, true);
    const r = await fn();
    busy(btn, false);
    if (!r.ok) { toast(errText(r), 'error'); if (r.code === 'preflight_failed') { const g = await get('/api/v1/settings/vpn-cert'); if (g.ok) { vc.saved = g.data; renderCert(); } } return; }
    vc.saved = r.data;
    vc.setup = false;
    if (doneKey) toast(t(doneKey));
    fill('netzwerk', { 'vc-provider': r.data.provider || '', 'vc-delegate': r.data.delegate || '', 'vc-delay': r.data.propagation_delay });
    vcRenderFields(r.data.provider || '');
    renderCert();
    updateBar();
  }
  $('st-vc-rotate').addEventListener('click', async (e) => {
    const ok = await D.confirm({ title: t('st.vc.rotate_title'), message: t('st.vc.rotate_confirm'), okLabel: t('st.vc.rotate'), danger: true });
    if (!ok) return;
    vcAction(e.currentTarget, () => post('/api/v1/settings/vpn-cert/rotate-key'), 'st.vc.rotate_done');
  });
  $('st-vc-renew').addEventListener('click', (e) => vcAction(e.currentTarget, () => post('/api/v1/settings/vpn-cert/renew'), 'st.vc.renew_done'));
  $('st-vc-retry').addEventListener('click', (e) => vcAction(e.currentTarget, () => post('/api/v1/settings/vpn-cert/renew'), 'st.vc.renew_done'));
  $('st-vc-off').addEventListener('click', async (e) => {
    const ok = await D.confirm({ title: t('st.vc.off_title'), message: t('st.vc.off_confirm'), okLabel: t('st.vc.off'), danger: true });
    if (!ok) return;
    vcAction(e.currentTarget, () => del('/api/v1/settings/vpn-cert'), 'st.vc.off_done');
  });
  // „DNS-Server für Peers“: devices it does not hold for yet, devices with servers of their own (services/peerDns.js)
  let dnsNow = null;
  function renderDns(d) {
    dnsNow = d;
    const later = d.is_custom && d.not_yet > 0;
    $('st-dns-later').hidden = !later;
    $('st-dns-now').disabled = !!$('st-dns').disabled || d.on_trial;
    $('st-dns-later-hint').textContent = t(d.on_trial ? 'st.vpn.dns_on_trial' : 'st.vpn.dns_later_hint');
    if (later) $('st-dns-later-n').textContent = t(d.not_yet === 1 ? 'st.vpn.dns_later_one' : 'st.vpn.dns_later_other', { n: d.not_yet });
    $('st-dns-own').hidden = !d.own;
    if (d.own) $('st-dns-own-n').textContent = t(d.own === 1 ? 'st.vpn.dns_own_one' : 'st.vpn.dns_own_other', { n: d.own });
  }
  async function loadDns() { const r = await get('/api/v1/settings/dns'); if (r.ok) renderDns(r.data); }
  /** These devices leave the DNS protection of the VPN; '' when none does. p: { devices, children } */
  function dnsLeaves(p) {
    if (!p || !p.devices) return '';
    return ' ' + t(p.devices === 1 ? 'st.vpn.dns_leaves_one' : 'st.vpn.dns_leaves_other', { n: p.devices }) + (p.children ? ' ' + t(p.devices === 1 ? 'st.vpn.dns_leaves_child_only' : p.children === 1 ? 'st.vpn.dns_leaves_child_one' : 'st.vpn.dns_leaves_child_other', { n: p.children }) : '');
  }
  $('st-dns-now').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    await loadDns(); // who it is about may have changed since the page was opened
    const d = dnsNow;
    if (!d || !d.not_yet || d.on_trial) return;
    const leaves = d.protection && !d.protection.asks_us ? dnsLeaves(d.protection.not_yet) : '';
    const ok = await D.confirm({ title: t('st.vpn.dns_now_title'), message: t(d.not_yet === 1 ? 'st.vpn.dns_now_text_one' : 'st.vpn.dns_now_text_other', { n: d.not_yet, dns: d.dns }) + leaves, okLabel: t('st.vpn.dns_now'), danger: !!leaves });
    if (!ok) return;
    busy(btn, true);
    const r = await post('/api/v1/settings/dns/take-over');
    busy(btn, false);
    if (!r.ok) { toast(errText(r), 'error'); loadDns(); return; }
    toast(t('st.vpn.dns_now_done'));
    loadDns();
  });
  SECTIONS.netzwerk = {
    async load() {
      const [dns, data, rb, names, cert] = await Promise.all([get('/api/v1/settings/dns'), get('/api/v1/settings/data'), get('/api/v1/settings/route-block-default'), loadNames(), loadCert()]);
      const vals = Object.assign({}, names, cert);
      if (dns.ok) { vals.dns = dns.data.dns || ''; renderDns(dns.data); }
      if (data.ok) vals['peer-timeout'] = data.data.peer_online_timeout;
      if (rb.ok) { vals['rb-action'] = rb.data.action || 'not_found'; vals['rb-url'] = rb.data.redirect_url || ''; $('st-rb-unused').hidden = !rb.data.redirect_unused; vals['rb-body'] = rb.data.body || ''; }
      fill('netzwerk', vals);
      renderNames();
      renderCert();
      loadNameState();
    },
    onChange(e) {
      const f = e.target.closest && e.target.closest('[data-st-field]');
      if (f && /^vc-/.test(f.dataset.stField)) {
        if (f.dataset.stField === 'vc-provider') {
          // a provider of its own: fresh fields, its usual waiting time
          vcRenderFields(f.value);
          const d = vc.saved || {};
          if (f.value && f.value !== d.provider) {
            const n = fieldEl('netzwerk', 'vc-delay');
            if (n) n.value = String(VC_DELAY[f.value] || 60);
          }
          vcRenderChecks(null);
        }
        renderCert();
        return;
      }
      if (!f || !/^vn-/.test(f.dataset.stField)) return;
      // a new domain starts with the suggested subdomain again
      if (f.dataset.stField === 'vn-domain' && !$('st-vn-sub').value.trim()) $('st-vn-sub').value = vn.saved ? vn.saved.default_sub : 'vpn';
      scheduleNameCheck();
      renderNames();
    },
    onDiscard() {
      vn.check = null; vn.checkKey = ''; renderNames();
      vc.setup = false;
      vcRenderFields((vc.saved && vc.saved.provider) || '');
      vcRenderChecks(null);
      renderCert();
    },
    validate(v, dirty) {
      const errs = {};
      if (dirty.some((d) => d.startsWith('rb-'))) {
        if (v['rb-action'] === 'redirect' && !/^https?:\/\/[^\s{}]+$/i.test(v['rb-url'].trim())) errs['rb-url'] = t('error.settings.block_redirect_invalid');
        if (v['rb-action'] === 'custom' && !v['rb-body'].trim()) errs['rb-body'] = t('error.settings.block_body_required');
      }
      // the live check already said that this subdomain is taken
      if (dirty.some((d) => d.startsWith('vn-')) && v['vn-domain'] && vn.check && vn.checkKey === vnKey(v) && !vn.check.free) {
        errs[vn.check.fields && vn.check.fields.base_domain ? 'vn-domain' : 'vn-sub'] = vn.check.error;
      }
      return errs;
    },
    groups: [
      { fields: ['dns'], map: { dns: 'dns' }, errorField: 'dns', save: (v) => api.put('/api/v1/settings/dns', { dns: v.dns.trim() }), after: loadDns,
        // other servers than this one: the devices that follow leave its protection
        confirm: (v) => {
          if (!dnsNow) return null;
          const p = dnsNow.protection;
          const list = (v.dns.trim() || dnsNow.default_dns).split(',').map((x) => x.trim()).filter(Boolean);
          const leaves = p && p.asks_us && list.some((x) => x !== dnsNow.gateway_ip) ? dnsLeaves(p.follow) : '';
          return leaves ? { title: t('st.vpn.dns_save_title'), message: leaves.trim(), okLabel: t('st.vpn.dns_save_ok'), danger: true } : null;
        } },
      { fields: ['peer-timeout'], map: { peer_online_timeout: 'peer-timeout' }, errorField: 'peer-timeout',
        save: (v) => api.put('/api/v1/settings/data', { peer_online_timeout: v['peer-timeout'] }) },
      { fields: ['rb-action', 'rb-url', 'rb-body'], map: { action: 'rb-action', body: 'rb-body', redirect_url: 'rb-url' },
        save: (v) => api.put('/api/v1/settings/route-block-default', { action: v['rb-action'], body: v['rb-body'], redirect_url: v['rb-url'].trim() }), after: () => { $('st-rb-unused').hidden = true; } },
      { fields: ['vn-domain', 'vn-sub'], map: { base_domain: 'vn-domain', sub: 'vn-sub' }, errorField: 'vn-sub',
        save: (v) => api.put('/api/v1/settings/vpn-names', { base_domain: v['vn-domain'], sub: String(v['vn-sub'] || '').trim().toLowerCase() }),
        after: async () => {
          fill('netzwerk', await loadNames()); renderNames(); loadNameState();
          // the zone of the certificate follows "Namen im VPN"
          fill('netzwerk', await loadCert()); renderCert();
        } },
      { get fields() { return ['vc-provider', 'vc-delegate', 'vc-delay', 'vc-cname'].concat(vcCredFields()); },
        get map() { return vcFieldMap(); },
        errorField: 'vc-provider',
        confirm: (v) => (!v['vc-provider'] && vc.saved && vc.saved.provider
          ? { title: t('st.vc.off_title'), message: t('st.vc.off_confirm'), okLabel: t('st.vc.off'), danger: true } : null),
        save: (v) => (v['vc-provider'] ? api.put('/api/v1/settings/vpn-cert', vcBody(v)) : api.del('/api/v1/settings/vpn-cert')),
        after: async () => { fill('netzwerk', await loadCert()); renderCert(); } },
      // "Links auf die neue Adresse" (off by default)
      { fields: ['vc-links'], map: { enabled: 'vc-links' }, errorField: 'vc-links',
        save: (v) => api.put('/api/v1/settings/vpn-cert/links', { enabled: v['vc-links'] === true }),
        after: async () => { fill('netzwerk', await loadCert()); renderCert(); } },
      // "An Geräte weitergeben": switching on asks once more (the key fits every name of the device area)
      { fields: ['vc-share', 'vc-share-peers', 'vc-share-label'], map: { enabled: 'vc-share', peers: 'vc-share-peers', device_label: 'vc-share-label' }, errorField: 'vc-share',
        confirm: (v) => (v['vc-share'] && !(vc.saved && vc.saved.share && vc.saved.share.enabled)
          ? { title: t('st.vc.share_confirm_title'), message: t('st.vc.share_risk', { area: '*.' + String(v['vc-share-label'] || '').trim().toLowerCase() + '.' + ((vc.saved && vc.saved.zone) || ''), zone: '*.' + ((vc.saved && vc.saved.zone) || '') }), okLabel: t('st.vc.share_confirm_ok'), danger: true } : null),
        save: (v) => api.put('/api/v1/settings/vpn-cert/share', Object.assign({ enabled: v['vc-share'] === true, peers: v['vc-share-peers'] || [], accept_risk: v['vc-share'] === true },
          // the name of the device area goes along only while it can change (passing on off before)
          vc.saved && vc.saved.share && vc.saved.share.enabled ? {} : { device_label: String(v['vc-share-label'] || '').trim().toLowerCase() })),
        after: async () => { fill('netzwerk', await loadCert()); renderCert(); } },
    ],
  };
  $('st-vn-preview-copy').addEventListener('click', () => copyText($('st-vn-preview').dataset.copy || ''));
  $('st-vn-back').addEventListener('click', async (e) => {
    busy(e.currentTarget, true);
    const r = await put('/api/v1/settings/vpn-names', { base_domain: '' });
    busy(e.currentTarget, false);
    if (!r.ok) { toast(errText(r), 'error'); return; }
    toast(t('st.names.back_done', { zone: r.data.legacy }));
    fill('netzwerk', await loadNames());
    renderNames();
    loadNameState();
    updateBar();
  });

  // ── Daten & Aufbewahrung ──
  const DATA_MAP = { retention_traffic_days: 'ret-traffic', retention_activity_days: 'ret-activity', retention_waf_days: 'ret-waf' };
  SECTIONS.daten = {
    async load() {
      const r = await get('/api/v1/settings/data');
      if (r.ok) {
        fill('daten', { 'ret-traffic': r.data.retention_traffic_days, 'ret-activity': r.data.retention_activity_days, 'ret-waf': r.data.retention_waf_days });
        this.status();
      }
    },
    status() {
      const b = baseline.daten || {};
      setStatus('daten', t('st.daten.status', { traffic: b['ret-traffic'], activity: b['ret-activity'] }));
    },
    groups: [{ fields: Object.values(DATA_MAP), map: DATA_MAP, save: (v, d) => api.put('/api/v1/settings/data', U.pickDirty(DATA_MAP, v, d)),
      after: () => SECTIONS.daten.status() }],
  };

  // ── Anmeldung & Konten ──
  const self2fa = page.dataset.user2fa === '1';
  SECTIONS.anmeldung = {
    timer: null,
    async load() {
      const r = await get('/api/v1/settings/security');
      if (r.ok) {
        const lo = r.data.lockout;
        const pw = r.data.password;
        fill('anmeldung', {
          req2fa: !!r.data.require_2fa, 'lock-on': !!lo.enabled, 'lock-attempts': lo.max_attempts, 'lock-minutes': lo.duration,
          'pw-on': !!pw.complexity_enabled, 'pw-len': pw.min_length, 'pw-upper': !!pw.require_uppercase, 'pw-number': !!pw.require_number, 'pw-special': !!pw.require_special,
        });
        this.status();
      }
      await this.loadLocked();
      clearInterval(this.timer);
      this.timer = setInterval(() => { if (current === 'anmeldung') this.loadLocked(); }, 30000);
    },
    status() {
      const b = baseline.anmeldung || {};
      setStatus('anmeldung', [t(b.req2fa ? 'st.anm.twofa_on' : 'st.anm.twofa_off'),
        b['lock-on'] ? tp('st.anm.lock', b['lock-attempts']) : t('st.anm.lock_off'),
        t(b['pw-on'] ? 'st.anm.pw_on' : 'st.anm.pw_off')].join(' · '));
    },
    async loadLocked() {
      const box = $('st-locked');
      const r = await get('/api/v1/settings/lockout');
      clear(box);
      const list = (r.ok && r.locked) || [];
      if (!list.length) { box.appendChild(empty(t('security.lockout.no_locked'))); return; }
      list.forEach((acc) => {
        const btn = el('button', { type: 'button', class: 'st-btn st-btn-sm', text: t('st.lockout.unlock') });
        btn.addEventListener('click', async () => {
          if (!(await D.confirm({ title: t('st.lockout.unlock_title'), message: t('st.lockout.unlock_msg', { name: acc.identifier }), okLabel: t('st.lockout.unlock_ok') }))) return;
          const res = await del('/api/v1/settings/lockout/' + encodeURIComponent(acc.identifier));
          if (res.ok) { toast(t('st.lockout.unlocked', { name: acc.identifier })); this.loadLocked(); } else toast(errText(res), 'error');
        });
        const meta = [t('st.lockout.remaining', { n: Math.max(1, Math.ceil(acc.remainingSeconds / 60)) }), tp('st.lockout.attempts_n', acc.attempts)];
        if (acc.lastIp) meta.push(t('st.lockout.from', { ip: acc.lastIp }));
        box.appendChild(el('li', { class: 'st-li' }, [
          el('div', { class: 'st-li-main' }, [el('div', { class: 'st-li-title st-mono', text: acc.identifier }), el('div', { class: 'st-li-sub', text: meta.join(' · ') })]),
          pill('warn', t('st.lockout.locked_pill')), btn,
        ]));
      });
    },
    groups: [{
      fields: ['req2fa', 'lock-on', 'lock-attempts', 'lock-minutes', 'pw-on', 'pw-len', 'pw-upper', 'pw-number', 'pw-special'],
      map: { 'lockout.max_attempts': 'lock-attempts', 'lockout.duration': 'lock-minutes', 'password.min_length': 'pw-len' },
      confirm: (v, d) => {
        const asks = [];
        if (d.includes('lock-attempts') && v['lock-on'] && int(v['lock-attempts']) <= 2) {
          asks.push({ title: t('st.confirm.title'), message: t('st.confirm.lockout_low', { n: int(v['lock-attempts']) }), okLabel: t('st.confirm.save_anyway'), danger: true });
        }
        if (d.includes('req2fa') && !v.req2fa) asks.push({ title: t('st.confirm.title'), message: t('st.confirm.req2fa_off'), okLabel: t('st.confirm.save_anyway'), danger: true });
        if (d.includes('req2fa') && v.req2fa && !self2fa) asks.push({ title: t('st.confirm.title'), message: t('st.confirm.req2fa_self'), okLabel: t('st.confirm.save_anyway') });
        return asks;
      },
      save(v, d) {
        const body = {};
        const lo = U.pickDirty({ enabled: 'lock-on', max_attempts: 'lock-attempts', duration: 'lock-minutes' }, v, d);
        const pw = U.pickDirty({ complexity_enabled: 'pw-on', min_length: 'pw-len', require_uppercase: 'pw-upper', require_number: 'pw-number', require_special: 'pw-special' }, v, d);
        if (Object.keys(lo).length) body.lockout = lo;
        if (Object.keys(pw).length) body.password = pw;
        if (d.includes('req2fa')) body.require_2fa = v.req2fa;
        return api.put('/api/v1/settings/security', body);
      },
      after: () => SECTIONS.anmeldung.status(),
    }],
  };

  // ── Gerätebindung ──
  SECTIONS.geraete = {
    async load() {
      const r = await get('/api/v1/settings/machine-binding');
      if (r.ok) { fill('geraete', { 'mb-mode': r.data.mode || 'off' }); this.status(); }
    },
    status() { setStatus('geraete', t('st.mb.status', { mode: t('security.machine_binding.mode_' + ((baseline.geraete || {})['mb-mode'] || 'off')) })); },
    groups: [{
      fields: ['mb-mode'], errorField: 'mb-mode',
      confirm: (v) => ({ title: t('st.confirm.title'), message: t('st.confirm.mb_' + v['mb-mode']), okLabel: t('st.confirm.save_anyway'), danger: true }),
      save: (v) => api.put('/api/v1/settings/machine-binding', { mode: v['mb-mode'] }),
      after: () => SECTIONS.geraete.status(),
    }],
  };

  // ── Peer-Gruppen & Tags ──
  function safeColor(c) { return typeof c === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(c) ? c : '#6b7280'; }
  SECTIONS.gruppen = {
    editing: null,
    groups: [],
    policies: {},
    tags: 0,
    async load() { await Promise.all([this.loadGroups(), this.loadTags()]); },
    status() { setStatus('gruppen', [tp('st.groups.status_groups', this.groups.length), tp('st.groups.status_tags', this.tags)].join(' · ')); },
    async loadGroups() {
      const [r, cp] = await Promise.all([get('/api/v1/peer-groups'), get('/api/v1/settings/client-policy')]);
      this.groups = (r.ok && r.groups) || [];
      this.policies = {};
      if (cp.ok) (cp.data.groups || []).forEach((g) => { this.policies[g.id] = Object.keys(g.policy || {}).length > 0; });
      this.render();
      this.status();
    },
    render() {
      const box = $('st-groups');
      clear(box);
      if (!this.groups.length) { box.appendChild(empty(t('peer_groups.no_groups'))); return; }
      this.groups.forEach((g) => box.appendChild(this.editing === g.id ? this.editRow(g) : this.row(g)));
    },
    row(g) {
      const dot = el('span', { class: 'st-colordot', 'aria-hidden': 'true' });
      dot.style.background = safeColor(g.color);
      const edit = el('button', { type: 'button', class: 'st-btn st-btn-sm', 'aria-label': t('st.groups.edit_label', { name: g.name }), text: t('st.edit') });
      edit.addEventListener('click', () => { this.editing = g.id; this.render(); const f = document.querySelector('[data-group-edit="' + g.id + '"] input'); if (f) f.focus(); });
      return el('li', { class: 'st-li', 'data-group-id': String(g.id) }, [
        dot,
        el('div', { class: 'st-li-main' }, [el('div', { class: 'st-li-title', text: g.name }), g.description ? el('div', { class: 'st-li-sub', text: g.description }) : null]),
        el('span', { class: 'st-li-sub', text: tp('st.groups.peers', g.peer_count || 0) }),
        this.policies[g.id] ? el('span', { class: 'st-chip-accent', text: t('st.groups.own_policy') }) : null,
        edit,
      ]);
    },
    editRow(g) {
      const name = el('input', { type: 'text', class: 'st-input', maxLength: 100, value: g.name || '', 'aria-label': t('st.groups.name') });
      const desc = el('input', { type: 'text', class: 'st-input', maxLength: 255, value: g.description || '', 'aria-label': t('st.groups.desc'), placeholder: t('st.optional') });
      const color = el('input', { type: 'color', class: 'st-color', value: safeColor(g.color), 'aria-label': t('st.groups.color') });
      const err = el('span', { class: 'st-err st-err-block', role: 'alert', hidden: true });
      const saveB = el('button', { type: 'button', class: 'st-btn st-btn-sm st-btn-primary', text: t('common.save') });
      const cancelB = el('button', { type: 'button', class: 'st-btn st-btn-sm st-btn-ghost', text: t('common.cancel') });
      const delB = el('button', { type: 'button', class: 'st-btn st-btn-sm st-btn-danger', text: t('st.delete_dots') });
      saveB.addEventListener('click', async () => {
        if (!name.value.trim()) { err.textContent = t('error.peer_groups.name_required'); err.hidden = false; name.focus(); return; }
        busy(saveB, true);
        const r = await put('/api/v1/peer-groups/' + g.id, { name: name.value.trim(), description: desc.value.trim(), color: color.value });
        busy(saveB, false);
        if (r.ok) { this.editing = null; this.loadGroups(); } else { err.textContent = errText(r); err.hidden = false; }
      });
      cancelB.addEventListener('click', () => { this.editing = null; this.render(); });
      delB.addEventListener('click', async () => {
        if (!(await D.confirm({ title: t('st.groups.delete_title'), message: t('st.groups.delete_msg', { name: g.name }), okLabel: t('common.delete'), danger: true }))) return;
        const r = await del('/api/v1/peer-groups/' + g.id);
        if (r.ok) { this.editing = null; this.loadGroups(); } else { err.textContent = errText(r); err.hidden = false; }
      });
      return el('li', { class: 'st-li st-li-edit', 'data-group-edit': String(g.id) }, [
        el('div', { class: 'st-formline' }, [
          el('div', { class: 'st-fl st-fl-2' }, [name]), el('div', { class: 'st-fl st-fl-3' }, [desc]), el('div', { class: 'st-fl' }, [color]),
          saveB, cancelB, delB, err,
        ]),
      ]);
    },
    async loadTags() {
      const box = $('st-tags');
      const r = await get('/api/v1/tags');
      clear(box);
      const list = (r.ok && r.tags) || [];
      this.tags = list.length;
      this.status();
      if (!list.length) { box.appendChild(empty(t('tags.no_tags'))); return; }
      list.forEach((tag) => {
        const x = el('button', { type: 'button', class: 'st-tag-x', 'aria-label': t('st.tags.remove_label', { name: tag.name }), title: t('st.tags.remove_label', { name: tag.name }), text: '×' });
        x.addEventListener('click', async () => {
          if (!(await D.confirm({ title: t('st.tags.delete_title'), message: t('tags.confirm_delete', { name: tag.name }), okLabel: t('common.delete'), danger: true }))) return;
          const res = await del('/api/v1/tags/' + encodeURIComponent(tag.name));
          if (res.ok) { toast(t('tags.deleted', { n: res.peers_affected || 0 })); this.loadTags(); } else toast(errText(res), 'error');
        });
        box.appendChild(el('li', { class: 'st-tag' }, [
          el('span', { text: tag.name }),
          el('span', { class: 'st-tag-n', text: tag.peer_count > 0 ? String(tag.peer_count) : t('tags.unused') }),
          x,
        ]));
      });
    },
  };
  const groupAdd = addPanel('st-group-addbtn', 'st-group-add');
  const tagAdd = addPanel('st-tag-addbtn', 'st-tag-add');
  $('st-group-add').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('st-g-name');
    const err = $('st-g-err');
    err.hidden = true;
    if (!name.value.trim()) { err.textContent = t('error.peer_groups.name_required'); err.hidden = false; name.focus(); return; }
    const b = e.currentTarget.querySelector('button[type="submit"]');
    busy(b, true);
    const r = await post('/api/v1/peer-groups', { name: name.value.trim(), description: $('st-g-desc').value.trim(), color: $('st-g-color').value });
    busy(b, false);
    if (r.ok) { name.value = ''; $('st-g-desc').value = ''; $('st-g-color').value = '#6b7280'; if (groupAdd) groupAdd.close(true); SECTIONS.gruppen.loadGroups(); } else { err.textContent = errText(r); err.hidden = false; }
  });
  $('st-tag-add').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('st-tag-input');
    const err = $('st-tag-err');
    err.hidden = true;
    if (!input.value.trim()) { err.textContent = t('tags.error_name_required'); err.hidden = false; input.focus(); return; }
    const b = e.currentTarget.querySelector('button[type="submit"]');
    busy(b, true);
    const r = await post('/api/v1/tags', { name: input.value.trim() });
    busy(b, false);
    if (r.ok) { input.value = ''; if (tagAdd) tagAdd.close(true); SECTIONS.gruppen.loadTags(); } else { err.textContent = errText(r); err.hidden = false; }
  });

  // ── Client-Richtlinien ──
  const CPF = window.ClientPolicyForm;
  const cpGlobal = CPF ? CPF.create($('st-cp-global'), { mode: 'global', idPrefix: 'stcp-global', layout: 'rows' }) : null;
  const cpGroup = CPF ? CPF.create($('st-cp-groupform'), { mode: 'override', idPrefix: 'stcp-group', layout: 'rows' }) : null;
  const cpSel = $('st-cp-group');
  if (cpGlobal) CUSTOM['cp-global'] = { get: () => cpGlobal.getValue(), set: (v) => cpGlobal.setValue(v) };
  if (cpGroup) CUSTOM['cp-group'] = { get: () => cpGroup.getValue(), set: (v) => cpGroup.setValue(v) };
  let cpState = null;
  let cpGroupId = '';
  SECTIONS.richtlinien = {
    async load() {
      const [r, cl, hh] = await Promise.all([get('/api/v1/settings/client-policy'), get('/api/v1/settings/client-layout'), get('/api/v1/settings/household')]);
      if (cl.ok) fill('richtlinien', { 'cl-scope': cl.data.scope || 'user' });
      if (hh.ok) { fill('richtlinien', { 'hh-tv': hh.data.enabled !== false }); renderHousehold(hh.data); }
      if (!r.ok) return;
      this.apply(r.data);
    },
    apply(data) {
      cpState = data;
      const warn = $('st-cp-warn');
      const ws = data.warnings || [];
      warn.hidden = !ws.length;
      warn.textContent = ws.map((w) => t('client_policy.' + w.replace('split_tunnel_preset_conflict', 'split_preset_conflict'))).join(' ');
      clear(cpSel);
      data.groups.forEach((g) => cpSel.appendChild(el('option', {
        value: String(g.id),
        text: g.name + (Object.keys(g.policy || {}).length ? ' · ' + t('st.groups.own_policy') : ''),
      })));
      const has = data.groups.length > 0;
      $('st-cp-nogroups').hidden = has;
      $('st-cp-groupbody').hidden = !has;
      $('st-cp-inherit').hidden = !has;
      const own = data.groups.filter((x) => Object.keys(x.policy || {}).length).length;
      setStatus('richtlinien', [t('st.cp.status_global'), tp('st.cp.status_groups', own)].join(' · '));
      if (cpGroupId && data.groups.some((g) => String(g.id) === cpGroupId)) cpSel.value = cpGroupId;
      cpGroupId = cpSel.value;
      if (cpGroup) cpGroup.setInherited(data.global, null);
      const g = data.groups.find((x) => String(x.id) === cpGroupId);
      fill('richtlinien', { 'cp-global': data.global, 'cp-group': g ? g.policy : {} });
    },
    validate(v, d) {
      const errs = {};
      if (d.includes('cp-global') && cpGlobal && !cpGlobal.isValid()) errs['cp-global'] = t('error.client_policy.invalid');
      if (d.includes('cp-group') && cpGroup && !cpGroup.isValid()) errs['cp-group'] = t('error.client_policy.invalid');
      return errs;
    },
    groups: [
      { fields: ['cp-global'], errorField: 'cp-global', save: (v) => api.put('/api/v1/settings/client-policy', v['cp-global']),
        after: (r) => { if (r.data) SECTIONS.richtlinien.apply(r.data); } },
      { fields: ['cp-group'], errorField: 'cp-group', save: (v) => api.put('/api/v1/settings/client-policy/groups/' + cpGroupId, v['cp-group']),
        after: (r) => { if (r.data) SECTIONS.richtlinien.apply(r.data); } },
      // where the order of the apps' Start / Familie tabs applies
      { fields: ['cl-scope'], errorField: 'cl-scope', save: (v) => api.put('/api/v1/settings/client-layout', { scope: v['cl-scope'] }) },
      // GateControl TVs as household devices (services/household.js)
      { fields: ['hh-tv'], errorField: 'hh-tv', save: (v) => api.put('/api/v1/settings/household', { enabled: v['hh-tv'] === true }),
        after: (r) => { if (r.data) renderHousehold(r.data); } },
    ],
  };
  // the household devices and the personal TVs, each with the way to the other side
  function renderHousehold(data) {
    renderHouseholdSignin(data);
    const box = $('st-hh-list');
    if (!box) return;
    clear(box);
    const rows = [...(data.devices || []), ...(data.personal || [])];
    if (!rows.length) { box.appendChild(empty(t('st.hh.none'))); return; }
    rows.forEach((d) => {
      const hh = d.role === 'household';
      const sub = hh ? (d.setUpBy && d.setUpBy.name ? t('st.hh.set_up_by', { name: d.setUpBy.name }) : t('st.hh.household'))
        : t('st.hh.personal_of', { name: (d.owner && d.owner.name) || '—' });
      const btn = el('button', { type: 'button', class: 'pgx-btn pgx-btn-sm', text: hh ? t('st.hh.to_personal') : t('st.hh.to_household'),
        disabled: hh && !(d.setUpBy && d.setUpBy.id) });
      btn.addEventListener('click', async () => {
        const msg = hh ? t('st.hh.to_personal_msg', { name: d.name, person: (d.setUpBy && d.setUpBy.name) || '—' }) : t('st.hh.to_household_msg', { name: d.name });
        if (!(await D.confirm({ title: hh ? t('st.hh.to_personal') : t('st.hh.to_household'), message: msg, okLabel: hh ? t('st.hh.to_personal') : t('st.hh.to_household'), danger: hh }))) return;
        busy(btn, true);
        const r = await post('/api/v1/settings/household/devices/' + d.id + (hh ? '/personal' : '/household'), {});
        busy(btn, false);
        if (r.ok) { renderHousehold(r.data); toast(t('st.hh.saved')); } else toast(errText(r), 'error');
      });
      box.appendChild(el('li', { class: 'st-li' }, [el('div', { class: 'st-li-main' }, [el('div', { class: 'st-li-title', text: d.name }), el('div', { class: 'st-li-sub', text: sub + (d.pinned ? ' · ' + t('st.hh.pinned') : '') })]), btn]));
    });
  }
  // personal sign-in on the TVs (services/householdSignin.js): which children may, who is signed in now
  function hhRow(title, sub, btn) {
    return el('li', { class: 'st-li' }, [el('div', { class: 'st-li-main' }, [el('div', { class: 'st-li-title', text: title }), el('div', { class: 'st-li-sub', text: sub })]), btn]);
  }
  function renderHouseholdSignin(data) {
    const kids = $('st-hh-children');
    if (kids) {
      clear(kids);
      const list = data.children || [];
      if (!list.length) kids.appendChild(empty(t('st.hh.children_none')));
      list.forEach((c) => {
        const btn = el('button', { type: 'button', class: 'pgx-btn pgx-btn-sm', text: c.allowed ? t('st.hh.child_block') : t('st.hh.child_allow') });
        btn.addEventListener('click', async () => {
          busy(btn, true);
          const r = await put('/api/v1/settings/household/children/' + c.id, { allowed: !c.allowed });
          busy(btn, false);
          if (r.ok) { renderHousehold(r.data); toast(t('st.hh.saved')); } else toast(errText(r), 'error');
        });
        kids.appendChild(hhRow(c.name, c.allowed ? t('st.hh.child_allowed') : t('st.hh.child_blocked'), btn));
      });
    }
    const box = $('st-hh-sessions');
    if (!box) return;
    clear(box);
    const sessions = data.sessions || [];
    if (!sessions.length) { box.appendChild(empty(t('st.hh.sessions_none'))); return; }
    sessions.forEach((x) => {
      const since = new Date(x.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      const btn = el('button', { type: 'button', class: 'pgx-btn pgx-btn-sm', text: t('st.hh.session_end') });
      btn.addEventListener('click', async () => {
        if (!(await D.confirm({ title: t('st.hh.session_end'), message: t('st.hh.session_end_msg', { person: x.person, name: x.device }), okLabel: t('st.hh.session_end'), danger: true }))) return;
        busy(btn, true);
        const r = await del('/api/v1/settings/household/sessions/' + x.id);
        busy(btn, false);
        if (r.ok) { renderHousehold(r.data); toast(t('st.hh.saved')); } else toast(errText(r), 'error');
      });
      box.appendChild(hhRow(x.device, t('st.hh.session_sub', { person: x.person, since, via: x.via === 'pin' ? t('st.hh.via_pin') : t('st.hh.via_phone') }), btn));
    });
  }
  cpSel.addEventListener('change', async () => {
    if (dirtyOf('richtlinien').includes('cp-group')) {
      if (!(await D.confirm({ title: t('st.leave.title'), message: t('st.cp.switch_group'), okLabel: t('st.leave.discard'), danger: true }))) { cpSel.value = cpGroupId; return; }
    }
    cpGroupId = cpSel.value;
    const g = cpState && cpState.groups.find((x) => String(x.id) === cpGroupId);
    fill('richtlinien', { 'cp-group': g ? g.policy : {} });
    updateBar();
  });
  $('st-cp-inherit').addEventListener('click', async (e) => {
    const g = cpState && cpState.groups.find((x) => String(x.id) === cpGroupId);
    if (!g) return;
    if (!(await D.confirm({ title: t('st.cp.inherit_title'), message: t('st.cp.inherit_msg', { name: g.name }), okLabel: t('st.cp.inherit_ok'), danger: true }))) return;
    busy(e.currentTarget, true);
    const r = await put('/api/v1/settings/client-policy/groups/' + g.id, {});
    busy(e.currentTarget, false);
    if (r.ok) { SECTIONS.richtlinien.apply(r.data); updateBar(); toast(t('client_policy.saved')); } else toast(errText(r), 'error');
  });

  // ── Split-Tunnel-Vorgabe ──
  const PRIVATE_CIDRS = [{ cidr: '172.16.0.0/12', label: 'Private 172.x' }, { cidr: '192.168.0.0/16', label: 'Private 192.x' }];
  const LINK_LOCAL = { cidr: '169.254.0.0/16', label: 'Link-Local' };
  let stNets = [];
  CUSTOM['st-networks'] = {
    get: () => stNets.map((n) => ({ label: n.label || '', cidr: n.cidr })),
    set: (v) => { stNets = (v || []).map((n) => ({ label: n.label || '', cidr: n.cidr })); renderNets(); },
  };
  function renderNets() {
    const box = $('st-st-list');
    clear(box);
    if (!stNets.length) { box.appendChild(empty(t('st.st.no_networks'))); return; }
    stNets.forEach((n, i) => {
      const x = el('button', { type: 'button', class: 'st-icon-btn', 'aria-label': t('st.st.remove_label', { name: n.label || n.cidr }), title: t('st.st.remove_label', { name: n.label || n.cidr }), disabled: !FEATURES.split_tunnel_preset }, [icon('M6 6l12 12M18 6L6 18')]);
      x.addEventListener('click', () => {
        stNets.splice(i, 1);
        renderNets();
        $('st-st-networks').dispatchEvent(new Event('change', { bubbles: true }));
        toast(t('st.st.removed_hint'));
      });
      box.appendChild(el('li', { class: 'st-li' }, [el('div', { class: 'st-li-main' }, [el('div', { class: 'st-li-title', text: n.label || '—' }), el('div', { class: 'st-mono st-li-sub', text: n.cidr })]), x]));
    });
  }
  addPanel('st-st-addopen', 'st-st-add');
  $('st-st-addbtn').addEventListener('click', () => {
    const label = $('st-st-label');
    const cidr = $('st-st-cidr');
    const err = $('st-st-networks-err');
    err.hidden = true;
    const c = cidr.value.trim();
    if (!label.value.trim()) { err.textContent = t('settings.split_tunnel_label_required'); err.hidden = false; label.focus(); return; }
    if (!U.cidrOk(c)) { err.textContent = t('settings.split_tunnel_cidr_invalid'); err.hidden = false; cidr.focus(); return; }
    if (stNets.some((n) => n.cidr === c)) { err.textContent = t('st.st.duplicate'); err.hidden = false; cidr.focus(); return; }
    stNets.push({ label: label.value.trim(), cidr: c });
    label.value = '';
    cidr.value = '';
    renderNets();
    $('st-st-networks').dispatchEvent(new Event('change', { bubbles: true }));
    label.focus();
  });
  ['st-st-label', 'st-st-cidr'].forEach((idx) => $(idx).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('st-st-addbtn').click(); } }));
  SECTIONS.splittunnel = {
    async load() {
      const r = await get('/api/v1/settings/split-tunnel');
      if (!r.ok) return;
      const nets = r.networks || [];
      const priv = PRIVATE_CIDRS.every((p) => nets.some((n) => n.cidr === p.cidr));
      const ll = nets.some((n) => n.cidr === LINK_LOCAL.cidr);
      const custom = nets.filter((n) => !((priv && PRIVATE_CIDRS.some((p) => p.cidr === n.cidr)) || (ll && n.cidr === LINK_LOCAL.cidr)));
      fill('splittunnel', { 'st-mode': r.mode || 'off', 'st-private': priv, 'st-linklocal': ll, 'st-lock': !!r.locked, 'st-networks': custom });
      this.status();
    },
    status() {
      const b = baseline.splittunnel || {};
      const parts = [t('st.st.status_' + (b['st-mode'] || 'off'))];
      if (b['st-mode'] && b['st-mode'] !== 'off') parts.push(tp('st.st.status_nets', (b['st-networks'] || []).length));
      if (b['st-lock']) parts.push(t('st.st.status_locked'));
      setStatus('splittunnel', parts.join(' · '));
    },
    groups: [{
      fields: ['st-mode', 'st-private', 'st-linklocal', 'st-lock', 'st-networks'],
      map: { mode: 'st-mode', networks: 'st-networks' },
      save(v) {
        let networks = v['st-networks'].slice();
        if (v['st-private']) networks = PRIVATE_CIDRS.concat(networks);
        if (v['st-linklocal']) networks.push(LINK_LOCAL);
        return api.put('/api/v1/settings/split-tunnel', { mode: v['st-mode'], networks, locked: v['st-lock'] });
      },
      after: () => SECTIONS.splittunnel.status(),
    }],
  };

  // ── Client-Updates ──
  const PRODUCT_KEYS = { pro: 'client_updates.product_pro', community: 'client_updates.product_community', android: 'client_updates.product_android', 'android-tv': 'client_updates.product_android_tv', unknown: 'client_updates.product_unknown' };
  const PRODUCT_TONES = { pro: 'violet', community: 'blue', android: 'good', 'android-tv': 'good', unknown: '' };
  function renderVersions(ov) {
    const tiles = $('st-cu-overview');
    const box = $('st-cu-versions');
    clear(tiles);
    clear(box);
    const products = (ov && ov.products) || [];
    const unrep = $('st-cu-unreported');
    unrep.textContent = ov && ov.unreported > 0 ? t('client_updates.overview_unreported', { count: ov.unreported }) : '';
    unrep.hidden = !unrep.textContent;
    const total = products.reduce((n, p) => n + (p.total || 0), 0);
    const below = products.reduce((n, p) => n + p.versions.filter((v) => v.below_min).reduce((m, v) => m + v.count, 0), 0);
    setStatus('clientupdates', [t('st.cu.status_channel', { channel: t('client_updates.channel_' + ((baseline.clientupdates || {})['cu-channel'] || 'stable')) }), tp('st.cu.devices', total)]
      .concat(below ? [tp('st.cu.status_below', below)] : []).join(' · '));
    if (!products.length) {
      tiles.hidden = true;
      box.appendChild(el('p', { class: 'st-empty', text: t('client_updates.overview_empty') }));
      return;
    }
    tiles.hidden = false;
    products.forEach((p) => {
      tiles.appendChild(el('div', { class: 'pgx-card pgx-stat stx-tile', 'data-tone': PRODUCT_TONES[p.product] || null }, [
        el('span', { class: 'pgx-lbl', text: t(PRODUCT_KEYS[p.product] || PRODUCT_KEYS.unknown) }),
        el('b', { text: String(p.total) }),
        el('span', { class: 'pgx-stat-d', text: p.min_version ? t('client_updates.overview_min', { version: p.min_version }) : t('st.cu.no_min') }),
      ]));
      const max = Math.max(1, ...p.versions.map((v) => v.count));
      box.appendChild(el('div', { class: 'stx-vgroup' }, [
        el('div', { class: 'stx-vhead' }, [el('b', { text: t(PRODUCT_KEYS[p.product] || PRODUCT_KEYS.unknown) }), el('span', { class: 'st-li-sub', text: tp('st.cu.devices', p.total) })]),
        el('ul', { class: 'st-bars' }, p.versions.map((v) => {
          const fillEl = el('span', { class: 'st-bar-fill' + (v.below_min ? ' st-bar-warn' : '') });
          fillEl.style.width = Math.round((v.count / max) * 100) + '%';
          return el('li', { class: 'st-bar-row', 'data-below-min': v.below_min ? '1' : null }, [
            el('div', { class: 'st-bar-head' }, [
              el('span', { class: 'st-mono', text: v.version }),
              v.below_min ? el('span', { class: 'st-bar-flag', text: t('client_updates.overview_below_min') }) : null,
              el('span', { class: 'st-strong st-push', text: String(v.count) }),
            ]),
            el('span', { class: 'st-bar-track' }, [fillEl]),
          ]);
        })),
      ]));
    });
  }
  SECTIONS.clientupdates = {
    async load() {
      const r = await get('/api/v1/settings/client-updates');
      if (!r.ok) { renderVersions(null); return; }
      fill('clientupdates', { 'cu-channel': r.data.default_channel || 'stable', 'cu-min-pro': (r.data.min_versions && r.data.min_versions.pro) || '', 'cu-min-community': (r.data.min_versions && r.data.min_versions.community) || '' });
      renderVersions(r.data.overview);
    },
    validate(v) {
      const errs = {};
      ['cu-min-pro', 'cu-min-community'].forEach((f) => { if (!U.semverOk(v[f])) errs[f] = t('error.client_updates.invalid_min_version'); });
      return errs;
    },
    groups: [{
      fields: ['cu-channel', 'cu-min-pro', 'cu-min-community'], errorField: 'cu-min-pro',
      save: (v) => api.put('/api/v1/settings/client-updates', { default_channel: v['cu-channel'], min_versions: { pro: v['cu-min-pro'].trim(), community: v['cu-min-community'].trim() } }),
      after: (r) => { if (r.data) renderVersions(r.data.overview); },
    }],
  };

  // ── E-Mail-Versand ──
  let smtpSaved = null;
  SECTIONS.email = {
    async load() {
      const r = await get('/api/v1/smtp/settings');
      if (!r.ok) return;
      const d = r.data;
      smtpSaved = d;
      $('st-smtp-pw').placeholder = d.hasPassword ? t('st.secret_set') : '';
      $('st-smtp-pw-clear').hidden = !d.hasPassword;
      fill('email', { 'smtp-host': d.host || '', 'smtp-port': d.port || '', 'smtp-tls': d.secure ? 'tls' : 'starttls', 'smtp-user': d.user || '', 'smtp-password': '', 'smtp-from': d.from || '' });
      const configured = !!(d.host && d.port);
      setStatus('email', configured ? t('st.smtp.status_ok', { host: d.host }) : t('st.smtp.status_none'));
      const st = $('st-smtp-state');
      st.hidden = false;
      st.dataset.state = configured ? 'good' : 'warn';
      st.textContent = t(configured ? 'st.smtp.pill_ok' : 'st.smtp.pill_none');
    },
    groups: [{
      fields: ['smtp-host', 'smtp-port', 'smtp-tls', 'smtp-user', 'smtp-password', 'smtp-from'],
      map: { host: 'smtp-host', port: 'smtp-port', from: 'smtp-from', password: 'smtp-password' }, errorField: 'smtp-host',
      save(v) {
        const body = { host: v['smtp-host'].trim(), port: v['smtp-port'], user: v['smtp-user'].trim(), from: v['smtp-from'].trim(), secure: v['smtp-tls'] === 'tls' };
        if (v['smtp-password']) body.password = v['smtp-password'];
        return api.put('/api/v1/smtp/settings', body);
      },
      after: () => SECTIONS.email.load(),
    }],
  };
  $('st-smtp-pw-clear').addEventListener('click', async (e) => {
    if (!smtpSaved) return;
    if (!(await D.confirm({ title: t('st.smtp.password_clear_title'), message: t('settings.autosave.clear_secret_confirm'), okLabel: t('st.remove'), danger: true }))) return;
    busy(e.currentTarget, true);
    const r = await put('/api/v1/smtp/settings', { host: smtpSaved.host, port: smtpSaved.port, user: smtpSaved.user, from: smtpSaved.from, secure: smtpSaved.secure, clear_password: true });
    busy(e.currentTarget, false);
    if (r.ok) { toast(t('st.smtp.password_cleared')); SECTIONS.email.load(); } else toast(errText(r), 'error');
  });
  $('st-smtp-test').addEventListener('click', async (e) => {
    const b = e.currentTarget;
    const msg = $('st-smtp-test-msg');
    if (dirtyOf('email').length) { msg.textContent = t('st.smtp.test_save_first'); msg.dataset.tone = 'warn'; msg.hidden = false; return; }
    const rec = await get('/api/v1/settings/alerts');
    const first = rec.ok ? String(rec.data.email || '').split(',')[0].trim() : '';
    const to = await D.prompt({
      title: t('st.smtp.test'), label: t('st.smtp.test_to'), value: first, placeholder: 'admin@example.com', okLabel: t('st.smtp.test_send'), maxLength: 254,
      validate: (v) => (U.recipientsOk(v) && v && !v.includes(',') ? null : t('error.settings.recipient_invalid')),
    });
    if (!to) return;
    busy(b, true);
    msg.textContent = '';
    msg.hidden = true;
    const r = await post('/api/v1/smtp/test', { email: to });
    busy(b, false);
    msg.textContent = r.ok ? t('settings.smtp_test_sent', { email: to }) : errText(r);
    msg.dataset.tone = r.ok ? 'good' : 'crit';
    msg.hidden = false;
  });

  // ── Benachrichtigungen ──
  // Recipient + monitoring checks. The event matrix (e-mail per event, webhook
  // counts) moved into the rules of the notification centre (/notifications,
  // docs/feature-notification-center.md); this section only links there, so
  // `events` is neither shown nor sent from here any more.
  const ALERT_MAP = { email: 'al-email', backup_reminder_days: 'al-backup', resource_cpu_threshold: 'al-cpu', resource_ram_threshold: 'al-ram', resource_disk_threshold: 'al-disk' };
  // Recommended values for checks nobody ever set: offered, never switched on
  // by themselves. „Aus lassen“ stores the 0, so the question does not return.
  let alSuggest = {};
  function showSuggestion(s) {
    alSuggest = s;
    const box = $('st-al-suggest');
    box.hidden = !Object.keys(s).length;
    if (box.hidden) return;
    const parts = [];
    if (s.resource_disk_threshold) parts.push(t('st.checks.suggest_disk', { n: s.resource_disk_threshold }));
    if (s.backup_reminder_days) parts.push(t('st.checks.suggest_backup', { n: s.backup_reminder_days }));
    $('st-al-suggest-text').textContent = [t('st.checks.suggest_text'), ...parts].join(' ');
  }
  async function answerSuggestion(btn, on) {
    busy(btn, true);
    const fields = Object.keys(alSuggest);
    const values = Object.fromEntries(fields.map((k) => [k, on ? alSuggest[k] : 0]));
    const r = await api.put('/api/v1/settings/alerts', values);
    busy(btn, false);
    if (!r.ok) { toast(errText(r), 'error'); return; }
    fill('benachrichtigungen', Object.fromEntries(fields.map((k) => [ALERT_MAP[k], values[k]])));
    showSuggestion({});
    toast(t(on ? 'st.checks.suggest_done' : 'st.checks.suggest_kept'));
  }
  $('st-al-suggest-on').addEventListener('click', (e) => answerSuggestion(e.currentTarget, true));
  $('st-al-suggest-off').addEventListener('click', (e) => answerSuggestion(e.currentTarget, false));
  SECTIONS.benachrichtigungen = {
    async load() {
      const r = await get('/api/v1/settings/alerts');
      if (!r.ok) return;
      const d = r.data;
      const note = $('st-al-smtp');
      clear(note);
      if (d.smtp && d.smtp.configured) note.appendChild(document.createTextNode(t('st.notify.smtp_ok', { host: d.smtp.host })));
      else {
        note.appendChild(document.createTextNode(t('st.notify.smtp_missing') + ' '));
        note.appendChild(el('a', { href: '/settings/email', class: 'st-link', text: t('st.nav.email') }));
      }
      note.classList.toggle('st-note-warn', !(d.smtp && d.smtp.configured));
      fill('benachrichtigungen', {
        'al-email': d.email || '', 'al-backup': d.backup_reminder_days,
        'al-cpu': d.resource_cpu_threshold, 'al-ram': d.resource_ram_threshold, 'al-disk': d.resource_disk_threshold,
      });
      showSuggestion(d.suggestions || {});
      this.status();
    },
    status() {
      const b = baseline.benachrichtigungen || {};
      const n = String(b['al-email'] || '').split(',').map((x) => x.trim()).filter(Boolean).length;
      setStatus('benachrichtigungen', n ? tp('st.notify.status', n, { first: String(b['al-email']).split(',')[0].trim() }) : t('st.notify.status_none'));
    },
    validate(v, d) { return d.includes('al-email') && !U.recipientsOk(v['al-email']) ? { 'al-email': t('error.settings.recipient_invalid') } : {}; },
    groups: [{
      fields: Object.values(ALERT_MAP), map: ALERT_MAP,
      save: (v, d) => api.put('/api/v1/settings/alerts', U.pickDirty(ALERT_MAP, v, d, (val, f) => (f === 'al-email' ? String(val).trim() : val))),
      after: () => SECTIONS.benachrichtigungen.status(),
    }],
  };

  // ── Webhooks ──
  const whList = $('st-wh-list');
  let whItems = [];
  let whEditing = null;
  function groupNames(ids) { return ids.map((g) => t('st.egroup.' + g)).join(', '); }
  function hookSummary(h) {
    const s = U.webhookSummary(CATALOGUE, h.events);
    if (s.all) return t('st.wh.all_events');
    if (!s.rows) return t('st.wh.custom_events', { list: String(h.events) });
    return groupNames(s.groups) + ' · ' + tp('st.wh.n_events', s.rows);
  }
  function hookRow(h) {
    let host = '';
    try { host = new URL(h.url).host; } catch (_) { host = h.url; }
    const test = el('button', { type: 'button', class: 'st-btn st-btn-sm', text: t('st.test') });
    test.addEventListener('click', async () => {
      busy(test, true);
      const r = await post('/api/v1/webhooks/' + h.id + '/test');
      busy(test, false);
      if (r.ok) toast(t('settings.webhook_test_ok', { status: r.status }));
      else toast(t('settings.webhook_test_failed', { error: errText(r) }), 'error');
    });
    const edit = el('button', { type: 'button', class: 'st-btn st-btn-sm', 'aria-label': t('st.wh.edit_label', { name: h.description || host }), text: t('st.edit') });
    edit.addEventListener('click', () => openHook(h));
    return el('li', { class: 'st-li', 'data-webhook-id': String(h.id) }, [
      el('div', { class: 'st-li-main' }, [
        el('div', { class: 'st-li-title', text: h.description || host }),
        el('div', { class: 'st-li-sub st-mono st-wrap', text: h.url }),
        el('div', { class: 'st-li-sub', 'data-events': h.events, text: hookSummary(h) }),
      ]),
      pill(h.enabled ? 'good' : 'off', t(h.enabled ? 'st.wh.active' : 'st.wh.paused')),
      el('div', { class: 'st-li-actions' }, [test, edit]),
    ]);
  }
  SECTIONS.webhooks = {
    async load() {
      const r = await get('/api/v1/webhooks');
      whItems = (r.ok && r.webhooks) || [];
      clear(whList);
      if (!r.ok) { whList.appendChild(empty(errText(r))); return; }
      if (!whItems.length) whList.appendChild(empty(t('settings.webhooks_empty')));
      whItems.forEach((h) => whList.appendChild(hookRow(h)));
      setStatus('webhooks', whItems.length ? tp('st.wh.status', whItems.length, { active: whItems.filter((h) => h.enabled).length }) : t('st.wh.status_none'));
    },
  };
  // Dialog
  const whGroups = $('st-wh-groups');
  const whBoxes = {};
  (function buildHookEvents() {
    CATALOGUE.forEach((g) => {
      const box = el('fieldset', { class: 'st-wh-group' }, [el('legend', { class: 'st-wh-legend', text: t('st.egroup.' + g.id) })]);
      g.events.forEach((ev) => {
        const cb = el('input', { type: 'checkbox', value: ev.id });
        whBoxes[ev.id] = cb;
        box.appendChild(el('label', { class: 'st-check' }, [cb, el('span', { text: t('st.event.' + ev.id) })]));
      });
      whGroups.appendChild(box);
    });
  })();
  function syncHookScope() {
    const pick = $('st-wh-pick').checked;
    whGroups.hidden = !pick;
  }
  $('st-wh-all').addEventListener('change', syncHookScope);
  $('st-wh-pick').addEventListener('change', syncHookScope);
  function openHook(h) {
    whEditing = h || null;
    const title = $('st-wh-title');
    title.textContent = h ? title.dataset.edit : title.dataset.add;
    ['st-wh-url-err', 'st-wh-events-err', 'st-wh-err'].forEach((x) => { $(x).hidden = true; $(x).textContent = ''; });
    $('st-wh-url').value = h ? h.url : '';
    // Without the licence an existing webhook keeps its target (a new URL is a new webhook).
    $('st-wh-url').disabled = !!h && !FEATURES.webhooks;
    $('st-wh-desc').value = h ? (h.description || '') : '';
    $('st-wh-enabled').checked = h ? !!h.enabled : true;
    const all = !h || String(h.events).trim() === '*';
    $('st-wh-all').checked = all;
    $('st-wh-pick').checked = !all;
    const rows = new Set(all ? [] : U.eventRows(CATALOGUE, h.events));
    Object.keys(whBoxes).forEach((id) => { whBoxes[id].checked = rows.has(id); });
    syncHookScope();
    $('st-wh-delete').hidden = !h;
    window.openModal('st-wh-modal');
    $(h && !FEATURES.webhooks ? 'st-wh-desc' : 'st-wh-url').focus();
  }
  $('st-wh-add').addEventListener('click', () => openHook(null));
  $('st-wh-form').addEventListener('submit', (e) => { e.preventDefault(); saveHook(); });
  $('st-wh-save').addEventListener('click', saveHook);
  async function saveHook() {
    const urlErr = $('st-wh-url-err');
    const evErr = $('st-wh-events-err');
    const err = $('st-wh-err');
    [urlErr, evErr, err].forEach((x) => { x.hidden = true; });
    const url = $('st-wh-url').value.trim();
    if (!/^https?:\/\/\S+$/i.test(url)) { urlErr.textContent = t('error.webhooks.url_invalid'); urlErr.hidden = false; $('st-wh-url').focus(); return; }
    let events = '*';
    if ($('st-wh-pick').checked) {
      const ids = Object.keys(whBoxes).filter((id) => whBoxes[id].checked);
      if (!ids.length) { evErr.textContent = t('st.wh.events_required'); evErr.hidden = false; return; }
      events = U.typesOfRows(CATALOGUE, ids);
    }
    const body = { url, description: $('st-wh-desc').value.trim(), events, enabled: $('st-wh-enabled').checked };
    if (whEditing && $('st-wh-url').disabled) delete body.url;
    const btn = $('st-wh-save');
    busy(btn, true);
    const r = whEditing ? await put('/api/v1/webhooks/' + whEditing.id, body) : await post('/api/v1/webhooks', body);
    busy(btn, false);
    if (r.ok) { window.closeModal('st-wh-modal'); toast(t('st.wh.saved')); SECTIONS.webhooks.load(); return; }
    err.textContent = errText(r);
    err.hidden = false;
  }
  $('st-wh-delete').addEventListener('click', async () => {
    if (!whEditing) return;
    const name = whEditing.description || whEditing.url;
    if (!(await D.confirm({ title: t('st.wh.delete_title'), message: t('st.wh.delete_msg', { name }), okLabel: t('common.delete'), danger: true }))) return;
    const r = await del('/api/v1/webhooks/' + whEditing.id);
    if (r.ok) { window.closeModal('st-wh-modal'); toast(t('st.wh.deleted')); SECTIONS.webhooks.load(); } else { $('st-wh-err').textContent = errText(r); $('st-wh-err').hidden = false; }
  });

  // ── Monitoring ──
  SECTIONS.monitoring = {
    async load() {
      const [m, gw, me] = await Promise.all([get('/api/v1/settings/monitoring'), get('/api/v1/settings/gateway-failover'), get('/api/v1/settings/metrics')]);
      const vals = {};
      if (m.ok) vals['mon-interval'] = m.data.interval;
      if (gw.ok) vals['gw-down'] = gw.data.gateway_down_threshold_s;
      if (me.ok) vals.prom = !!me.data.enabled;
      fill('monitoring', vals);
      this.status();
    },
    status() {
      const b = baseline.monitoring || {};
      setStatus('monitoring', [t('st.mon.status', { n: b['mon-interval'] }), t('st.mon.status_gw', { n: b['gw-down'] }), t(b.prom ? 'st.mon.prom_on' : 'st.mon.prom_off')].join(' · '));
    },
    groups: [
      { fields: ['mon-interval'], map: { interval: 'mon-interval' }, errorField: 'mon-interval', save: (v) => api.put('/api/v1/settings/monitoring', { interval: v['mon-interval'] }) },
      { fields: ['gw-down'], map: { gateway_down_threshold_s: 'gw-down' }, errorField: 'gw-down', save: (v) => api.put('/api/v1/settings/gateway-failover', { gateway_down_threshold_s: int(v['gw-down']) }) },
      { fields: ['prom'], errorField: 'prom', save: (v) => api.put('/api/v1/settings/metrics', { enabled: v.prom }), after: () => SECTIONS.monitoring.status() },
    ],
  };

  // ── Geo-IP ──
  SECTIONS.geoip = {
    async load() {
      const r = await get('/api/v1/settings/ip2location');
      const has = !!(r.ok && r.data.has_api_key);
      $('st-geo-key').placeholder = has ? t('st.secret_set') : '';
      $('st-geo-clear').hidden = !has;
      const state = $('st-geo-state');
      if (!state.dataset.tested) state.textContent = has ? t('st.geo.key_set') : t('st.geo.no_key');
      setStatus('geoip', has ? t('st.geo.status_set') : t('st.geo.status_none'));
      fill('geoip', { 'geo-key': '' });
    },
    groups: [{ fields: ['geo-key'], errorField: 'geo-key', save: (v) => api.put('/api/v1/settings/ip2location', { api_key: v['geo-key'] }),
      after: () => SECTIONS.geoip.load() }],
  };
  $('st-geo-test').addEventListener('click', async (e) => {
    const state = $('st-geo-state');
    busy(e.currentTarget, true);
    const r = await post('/api/v1/settings/ip2location/test', {});
    busy(e.currentTarget, false);
    state.dataset.tested = '1';
    state.textContent = r.ok && r.data
      ? t('st.geo.test_ok', { country: r.data.country_name + ' (' + r.data.country_code + ')', ip: r.data.ip })
      : t('st.geo.test_failed', { error: errText(r) });
    state.classList.toggle('st-note-warn', !(r.ok && r.data));
  });
  $('st-geo-clear').addEventListener('click', async (e) => {
    if (!(await D.confirm({ title: t('st.geo.clear_title'), message: t('settings.autosave.clear_secret_confirm'), okLabel: t('st.remove'), danger: true }))) return;
    busy(e.currentTarget, true);
    const r = await put('/api/v1/settings/ip2location', { api_key: '', clear: true });
    busy(e.currentTarget, false);
    if (r.ok) { delete $('st-geo-state').dataset.tested; toast(t('st.geo.cleared')); SECTIONS.geoip.load(); } else toast(errText(r), 'error');
  });

  // ── Portal ──
  let portalSaved = { host: '', internal: '' };
  const PORTAL_MAP = { enabled: 'po-on', autoappear: 'po-auto', trust_owner_mapping: 'po-trust' };
  const WIDGET_MAP = { device: 'w-device', traffic: 'w-traffic', services: 'w-services' };
  function renderPortalPreview() {
    const v = valuesOf('portal');
    const host = U.portalHost(v['po-domain'], v['po-prefix'], portalSaved.internal);
    const box = $('st-po-preview');
    clear(box);
    box.appendChild(document.createTextNode(t('st.portal.reachable') + ' '));
    box.appendChild(el('strong', { class: 'st-mono', text: 'https://' + host }));
    if (host !== portalSaved.host) box.appendChild(document.createTextNode(' · ' + t('settings.portal.switch_warning')));
    $('st-po-prefix').disabled = !v['po-domain'];
  }
  SECTIONS.portal = {
    async load() {
      const [p, dm] = await Promise.all([get('/api/v1/settings/portal'), get('/api/v1/settings/domains')]);
      if (!p.ok) return;
      const d = p.data;
      const sel = $('st-po-domain');
      while (sel.options.length > 1) sel.remove(1);
      const verified = dm.ok ? (dm.data.domains || []).filter((x) => x.status === 'verified') : [];
      verified.forEach((x) => sel.appendChild(el('option', { value: x.domain, text: x.domain })));
      if (d.base_domain && !verified.some((x) => x.domain === d.base_domain)) sel.appendChild(el('option', { value: d.base_domain, text: d.base_domain }));
      $('st-po-nodomains').hidden = verified.length > 0;
      portalSaved = { host: d.effectiveHost || '', internal: d.internalHost || '' };
      setStatus('portal', d.enabled ? t('st.portal.status_on', { host: d.effectiveHost || '' }) : t('st.portal.status_off'));
      const open = $('st-po-open');
      open.hidden = !(d.enabled && d.effectiveHost);
      if (d.effectiveHost) open.href = 'https://' + d.effectiveHost;
      const w = d.widgets || {};
      fill('portal', {
        'po-on': !!d.enabled, 'po-auto': d.autoappear !== false, 'po-trust': !!d.trustOwnerMapping,
        'w-device': !!w.device, 'w-traffic': !!w.traffic, 'w-services': !!w.services,
        'po-domain': d.base_domain || '', 'po-prefix': d.prefix == null ? 'home' : d.prefix,
      });
      renderPortalPreview();
    },
    onChange: renderPortalPreview,
    onDiscard: renderPortalPreview,
    groups: [
      { fields: Object.values(PORTAL_MAP).concat(Object.values(WIDGET_MAP)),
        save(v, d) {
          const body = U.pickDirty(PORTAL_MAP, v, d);
          const widgets = U.pickDirty(WIDGET_MAP, v, d);
          if (Object.keys(widgets).length) body.widgets = widgets;
          return api.put('/api/v1/settings/portal', body);
        },
        after: () => setStatus('portal', (baseline.portal || {})['po-on'] ? t('st.portal.status_on', { host: portalSaved.host }) : t('st.portal.status_off')) },
      { fields: ['po-domain', 'po-prefix'], errorField: 'po-prefix',
        confirm: (v) => ({ title: t('settings.portal.switch_title'), message: t('st.confirm.portal', { host: 'https://' + U.portalHost(v['po-domain'], v['po-prefix'], portalSaved.internal) }), okLabel: t('st.confirm.switch') }),
        save: (v) => api.put('/api/v1/settings/portal', { base_domain: v['po-domain'], prefix: v['po-prefix'].trim() }),
        after: () => SECTIONS.portal.load() },
    ],
  };

  // ── Backups ──
  const BK = '/api/v1/settings/backup';
  const bk = { auto: null, targets: null, files: [], busy: {}, results: {}, tfiles: {}, candidates: null, pubkey: null, offsite: null, choices: null, sources: null };
  const passEl = $('st-off-pass');
  const pass2El = $('st-off-pass2');
  CUSTOM['off-pass'] = {
    get: () => (passEl.value || pass2El.value ? passEl.value + '\u0000' + pass2El.value : ''),
    set: (v) => { const s = String(v || '').split('\u0000'); passEl.value = s[0] || ''; pass2El.value = s[1] || ''; renderStrength(); },
  };
  function renderStrength() {
    const r = O.passphraseStrength(passEl.value);
    const box = $('st-off-strength');
    const text = $('st-off-strength-text');
    const mismatch = pass2El.value !== '' && pass2El.value !== passEl.value;
    box.dataset.level = r.level;
    box.classList.toggle('st-mismatch', mismatch);
    if (mismatch) text.textContent = t('offsite.passphrase_mismatch');
    else if (r.level === 'short') text.textContent = t('offsite.strength_short', { n: r.missing });
    else if (r.level === 'weak') text.textContent = t('offsite.strength_weak');
    else if (r.level === 'ok') text.textContent = t('offsite.strength_ok');
    else if (r.level === 'strong') text.textContent = t('offsite.strength_strong');
    else text.textContent = bk.offsite && bk.offsite.passphrase_set ? t('offsite.passphrase_set') : t('offsite.passphrase_missing');
  }
  [passEl, pass2El].forEach((n) => n.addEventListener('input', () => { renderStrength(); $('st-off-passfield').dispatchEvent(new Event('change', { bubbles: true })); }));

  function bkHero() {
    const a = bk.auto;
    const newest = bk.files[0];
    const last = (a && a.lastRun) || (newest && newest.created) || null;
    $('st-bk-last').textContent = last ? (O.fmtAgo(last, lang) || O.fmtDateTime(last, lang)) : t('st.bk.never');
    const newestIncomplete = !!(newest && Array.isArray(newest.incomplete) && newest.incomplete.length);
    $('st-bk-last-sub').textContent = newest ? O.fmtDateTime(newest.created, lang) + ' · ' + O.fmtBytes(newest.size) + (newestIncomplete ? ' · ' + O.incompleteLine(newest.incomplete) : '') : '';
    const next = a ? U.nextBackupAt(a.lastRun, a.schedule, a.enabled, Date.now()) : null;
    $('st-bk-next').textContent = next ? O.fmtDateTime(new Date(next).toISOString(), lang) : t('st.bk.auto_off');
    $('st-bk-next-sub').textContent = a && a.enabled ? t('autobackup.schedule_' + a.schedule) : '';
    const ts = bk.targets || [];
    const enabled = ts.filter((x) => x.enabled);
    const failing = enabled.filter((x) => x.last_status === 'failed' || x.last_verify_status === 'failed');
    $('st-bk-off').textContent = enabled.length ? t('st.bk.off_ok', { ok: enabled.length - failing.length, n: enabled.length }) : t('st.bk.off_none');
    $('st-bk-off-sub').textContent = failing.length ? t('st.bk.off_failing', { names: failing.map((x) => x.name).join(', ') }) : '';
    $('st-bk-off-stat').dataset.tone = failing.length ? 'crit' : enabled.length ? 'good' : 'warn';
    setDot('backup', failing.length > 0 || newestIncomplete || (FEATURES.scheduled_backups && !enabled.length));
    const parts = [last ? t('st.bk.status_last', { when: O.fmtAgo(last, lang) || O.fmtDateTime(last, lang) }) : t('st.bk.never_long')];
    parts.push(a && a.enabled ? t('st.bk.status_auto', { schedule: t('autobackup.schedule_' + a.schedule) }) : t('st.bk.auto_off'));
    parts.push(enabled.length ? tp('st.bk.status_targets', enabled.length) : t('st.bk.status_local'));
    setStatus('backup', parts.join(' · '));
  }
  async function loadTargets() {
    const r = await get(BK + '/targets');
    if (r.ok) bk.targets = r.targets || [];
    renderTargets(r.ok ? null : errText(r));
    bkHero();
  }
  function targetResult(res, tg) {
    if (!res) return null;
    return el('div', { class: 'st-result', 'data-state': res.ok ? 'good' : 'crit', role: 'status' }, [
      el('span', { text: res.text }),
      // the NAS's certificate: a plain card instead of the technical error
      res.tls && res.tls.cert ? trustCard(tg, res.tls) : (res.detail ? el('code', { class: 'st-code', text: res.detail }) : null),
      res.trusted ? rememberedCard(res.trusted) : null,
      res.lines && res.lines.length ? el('div', { class: 'st-li-sub', text: res.lines.join(' · ') }) : null,
      res.warnings && res.warnings.length ? el('ul', { class: 'st-warnlist' }, res.warnings.map((w) => el('li', { text: w }))) : null,
      res.note ? el('div', { class: 'st-li-sub', text: res.note }) : null,
      res.hint && !(res.tls && res.tls.cert) ? el('div', { class: 'st-li-sub st-warn-text', text: res.hint }) : null,
    ]);
  }
  // ── The NAS's certificate (services/offsite withTrust, storageTargets/trust.js) ──
  const certDay = (iso) => O.fmtDate(String(iso || '').slice(0, 10), lang);
  const certCn = (dn) => { const m = /(?:^|, )CN=([^,]+)/.exec(dn || ''); return m ? m[1] : String(dn || ''); };
  /** Names, issuer, validity, fingerprint — folded away under "Details". */
  function certDetails(c) {
    const rows = [[t('offsite.trust_names'), (c.names && c.names.length ? c.names.join(', ') : certCn(c.subject))], [t('offsite.trust_issuer'), c.issuer || ''],
      [t('offsite.trust_valid'), certDay(c.validFrom) + ' – ' + certDay(c.validTo)], [t('offsite.trust_fp'), O.formatFingerprint(c.fingerprint)]];
    return el('details', { class: 'st-adv st-cert-details' }, [el('summary', { text: t('offsite.details') }),
      el('dl', { class: 'st-cert-kv' }, rows.reduce((a, r) => a.concat([el('dt', { text: r[0] }), el('dd', { class: 'st-mono', text: r[1] })]), []))]);
  }
  /** "Zertifikat der NAS gemerkt": remembered on the first contact through the VPN. */
  function rememberedCard(c) {
    return el('div', { class: 'st-trustcard', 'data-state': 'remembered' }, [
      el('b', { text: t('offsite.trust_remembered') }),
      el('span', { class: 'st-li-sub', text: t('offsite.trust_remembered_text') }),
      el('span', { class: 'st-li-sub', text: t('offsite.trust_device_line', { device: c.device || certCn(c.subject), to: certDay(c.validTo) }) }),
      certDetails(c),
    ]);
  }
  /**
   * After a certificate failure: plain words, the device and its validity,
   * "Diesem Gerät vertrauen" / "Neues Zertifikat vertrauen" (stores exactly
   * the certificate shown: POST …/trust with its fingerprint).
   */
  function trustCard(tg, x) {
    const c = x.cert;
    const state = x.state;
    const viaKind = tg && tg.config && tg.config.via ? tg.config.via.kind : 'host';
    const kids = [];
    if (state === 'untrusted' || state === 'changed') {
      kids.push(el('b', { text: t(state === 'changed' ? 'offsite.trust_changed_title' : 'offsite.trust_title') }));
      kids.push(el('span', { class: 'st-li-sub', text: t(state === 'changed' ? 'offsite.trust_changed_text' : 'offsite.trust_text') }));
      kids.push(el('span', { class: 'st-li-sub', text: t('offsite.trust_device_line', { device: c.device || certCn(c.subject), to: certDay(c.validTo) }) }));
      kids.push(el('span', { class: 'st-li-sub', text: t(state === 'changed' ? 'offsite.trust_changed_hint' : (viaKind === 'host' ? 'offsite.trust_hint_direct' : 'offsite.trust_hint_vpn')) }));
    } else if (state === 'name') {
      kids.push(el('span', { class: 'st-li-sub', text: t('offsite.trust_name', { host: x.host || '', names: (c.names || []).join(', ') || certCn(c.subject) }) }));
      kids.push(el('span', { class: 'st-li-sub', text: t(viaKind === 'host' ? 'offsite.trust_name_fix' : 'offsite.trust_name_vpn', { name: c.device || certCn(c.subject) }) }));
    } else {
      const key = { expired: 'offsite.trust_expired', not_yet_valid: 'offsite.trust_not_yet_valid', decrypts: 'offsite.trust_decrypts' }[state] || 'offsite.trust_other';
      kids.push(el('span', { class: 'st-li-sub', text: t(key, { to: certDay(c.validTo), from: certDay(c.validFrom) }) }));
    }
    kids.push(certDetails(c));
    if (tg && (state === 'untrusted' || state === 'changed')) {
      const b = el('button', { type: 'button', class: 'pgx-btn pgx-btn-pri pgx-btn-sm', 'data-action': 'trust', id: 'st-ot-trust-' + tg.id,
        text: t(state === 'changed' ? 'offsite.trust_new_btn' : 'offsite.trust_btn'), disabled: !FEATURES.scheduled_backups || !!bk.busy[tg.id] });
      b.addEventListener('click', () => trustTarget(tg, c.fingerprint));
      kids.push(el('div', { class: 'st-btnrow' }, [b]));
    }
    return el('div', { class: 'st-trustcard', 'data-state': state || '' }, kids);
  }
  async function trustTarget(tg, fingerprint) {
    bk.busy[tg.id] = 'trust'; renderTargets();
    const r = await post(BK + '/targets/' + tg.id + '/trust', { fingerprint });
    delete bk.busy[tg.id];
    if (!r.ok) {
      bk.results[tg.id] = { ok: false, text: O.errorText(r), detail: O.errorDetail(r) };
      renderTargets();
      return;
    }
    toast(t('offsite.trust_done'));
    await loadTargets();
    const fresh = (bk.targets || []).find((x) => x.id === tg.id) || tg;
    testTarget(fresh);
  }
  function targetFiles(tg) {
    const f = bk.tfiles[tg.id];
    if (!f) return null;
    let body;
    if (f.error) body = el('div', { class: 'st-result', 'data-state': 'crit', text: f.error });
    else if (!f.files.length) body = el('p', { class: 'st-empty', text: t('offsite.files_empty') });
    else {
      body = el('ul', { class: 'st-sublist' }, f.files.map((x) => el('li', {}, [
        el('span', { class: 'st-mono st-grow', text: x.name }), el('span', { class: 'st-li-sub', text: O.fmtBytes(x.size) + (x.modified ? ' · ' + O.fmtDateTime(x.modified, lang) : '') }),
      ])));
    }
    return el('div', { class: 'st-tfiles', id: 'st-tfiles-' + tg.id }, [el('div', { class: 'st-sub-title', text: t('offsite.files_title') }), body, el('p', { class: 'st-hint', text: t('offsite.files_note') })]);
  }
  function tbtn(tg, name, label, fn, extra) {
    const b = el('button', Object.assign({ type: 'button', class: 'pgx-btn pgx-btn-sm' + (name === 'delete' ? ' pgx-btn-danger' : ''), 'data-action': name, text: label, disabled: !FEATURES.scheduled_backups || !!bk.busy[tg.id] }, extra || {}));
    if (bk.busy[tg.id] === name) b.classList.add('is-loading');
    b.addEventListener('click', () => fn(tg));
    return b;
  }
  function renderTargets(error) {
    const box = $('st-off-targets');
    clear(box);
    if (error && !bk.targets) { box.appendChild(empty(error)); return; }
    const list = bk.targets || [];
    if (!list.length) { box.appendChild(empty(t('offsite.targets_empty'))); return; }
    list.forEach((tg) => {
      const st = O.targetStatus(tg, bk.busy[tg.id] === 'run');
      const state = st.cls === 'tag-green' ? 'good' : st.cls === 'tag-red' ? 'crit' : st.cls === 'tag-blue' ? 'info' : 'off';
      const meta = [O.targetSummary(tg), t('offsite.keep', { n: tg.keep }),
        tg.last_run_at ? t('offsite.last_run', { x: O.fmtAgo(tg.last_run_at, lang) }) : t('offsite.never_run'),
        tg.last_verify_at ? t('offsite.verify_last', { x: O.fmtAgo(tg.last_verify_at, lang) }) : t('offsite.verify_never')];
      box.appendChild(el('li', { class: 'st-li st-li-target' + (tg.enabled ? '' : ' st-paused'), 'data-target-id': String(tg.id), 'data-type': tg.type }, [
        el('span', { class: 'st-typebadge', text: O.TYPE_LABELS[tg.type] || tg.type }),
        el('div', { class: 'st-li-main' }, [
          el('div', { class: 'st-li-title', text: tg.name }),
          el('div', { class: 'st-li-sub', text: meta.join(' · ') }),
          tg.config_error ? el('div', { class: 'st-li-sub st-crit', text: t('offsite.config_error') }) : null,
          tg.last_status === 'failed' && tg.last_error ? el('code', { class: 'st-code st-crit', text: tg.last_error }) : null,
          tg.last_status === 'failed' && O.hintText(tg.last_error_hint) ? el('div', { class: 'st-li-sub st-warn-text', text: O.hintText(tg.last_error_hint) }) : null,
          // SMB from before the switch: still unencrypted until it is edited
          tg.type === 'smb' && tg.config && tg.config.encrypt !== true ? el('div', { class: 'st-li-sub', 'data-hint': 'smb_encrypt', text: t('offsite.smb_encrypt_tip') }) : null,
          tg.last_incomplete ? incompleteBlock(tg.last_incomplete.plugins) : null,
        ]),
        el('div', { class: 'st-li-pills' }, [tg.enabled ? null : pill('off', t('offsite.paused')), pill(state, t(st.key))]),
        el('div', { class: 'st-li-actions st-li-actions-wrap' }, [
          tbtn(tg, 'test', t('offsite.act_test'), testTarget),
          tbtn(tg, 'run', t('offsite.act_run'), runTarget),
          tbtn(tg, 'verify', t('st.bk.act_verify'), verifyTarget),
          tbtn(tg, 'files', t('offsite.act_files'), toggleFiles, { 'aria-expanded': bk.tfiles[tg.id] ? 'true' : 'false', 'aria-controls': 'st-tfiles-' + tg.id }),
          tbtn(tg, 'edit', t('st.edit'), openTarget),
          tbtn(tg, 'delete', t('st.delete_dots'), deleteTarget),
        ]),
        targetResult(bk.results[tg.id], tg),
        targetFiles(tg),
      ]));
    });
  }
  async function testTarget(tg) {
    bk.busy[tg.id] = 'test'; delete bk.results[tg.id]; renderTargets();
    const r = await post(BK + '/targets/' + tg.id + '/test');
    bk.results[tg.id] = r.ok ? { ok: true, text: t('offsite.test_ok'), detail: r.detail || '', trusted: r.trusted || null }
      : { ok: false, text: O.errorCode(r) === 'TRANSPORT_FAILED' ? t('offsite.test_failed') : O.errorText(r), detail: O.errorDetail(r), hint: O.hintText(r.hint), tls: r.tls || null, trusted: r.trusted || null };
    delete bk.busy[tg.id]; renderTargets();
  }
  async function runTarget(tg) {
    bk.busy[tg.id] = 'run'; delete bk.results[tg.id]; renderTargets();
    const r = await post(BK + '/targets/' + tg.id + '/run');
    if (r.ok) {
      bk.results[tg.id] = { ok: true, text: t('offsite.run_ok', { file: r.file || '' }) + (r.deleted ? ' · ' + t('offsite.run_deleted', { n: r.deleted }) : ''), trusted: r.trusted || null };
      delete bk.tfiles[tg.id];
    } else {
      bk.results[tg.id] = { ok: false, text: O.errorText(r), detail: O.errorCode(r) === 'UPLOAD_FAILED' ? '' : O.errorDetail(r), hint: O.hintText(r.hint), tls: r.tls || null };
      if (O.errorCode(r) === 'PASSPHRASE_NOT_SET') passEl.focus();
    }
    delete bk.busy[tg.id];
    await loadTargets();
  }
  async function verifyTarget(tg) {
    bk.busy[tg.id] = 'verify'; bk.results[tg.id] = { ok: true, text: t('offsite.verify_running') }; renderTargets();
    const r = await post(BK + '/targets/' + tg.id + '/verify');
    bk.results[tg.id] = r.ok
      ? { ok: true, text: t('offsite.verify_ok', { file: r.file || '' }), lines: O.verifyLines(r, lang), warnings: (r.warnings || []).map(O.verifyWarningText).filter(Boolean), note: t('offsite.verify_note') }
      : { ok: false, text: t('offsite.verify_failed') + ' · ' + O.errorText(r), detail: O.errorDetail(r), hint: O.hintText(r.hint), tls: r.tls || null };
    delete bk.busy[tg.id];
    await loadTargets();
  }
  async function toggleFiles(tg) {
    if (bk.tfiles[tg.id]) { delete bk.tfiles[tg.id]; renderTargets(); return; }
    bk.busy[tg.id] = 'files'; renderTargets();
    const r = await get(BK + '/targets/' + tg.id + '/files');
    bk.tfiles[tg.id] = r.ok ? { files: r.files || [] } : { error: O.errorText(r) };
    delete bk.busy[tg.id]; renderTargets();
  }
  async function deleteTarget(tg) {
    if (!(await D.confirm({ title: t('offsite.delete_title'), message: t('offsite.delete_msg', { name: tg.name }), detail: t('offsite.delete_detail'), okLabel: t('common.delete'), danger: true }))) return;
    bk.busy[tg.id] = 'delete'; renderTargets();
    const r = await del(BK + '/targets/' + tg.id);
    delete bk.busy[tg.id];
    if (r.ok) { toast(t('offsite.deleted_target')); delete bk.results[tg.id]; } else toast(O.errorText(r), 'error');
    loadTargets();
  }

  // Target dialog
  let otEditing = null;
  let otType = 'sftp';
  const otModal = $('st-ot-modal');
  const otErr = $('st-ot-err');
  const OT_INPUTS = { host: 'st-ot-host', port: 'st-ot-port', username: 'st-ot-user', path: 'st-ot-path', share: 'st-ot-share', domain: 'st-ot-domain',
    endpoint: 'st-ot-endpoint', region: 'st-ot-region', bucket: 'st-ot-bucket', prefix: 'st-ot-prefix', access_key_id: 'st-ot-akid',
    secret_access_key: 'st-ot-secret', url: 'st-ot-url', password: 'st-ot-pw', via: 'st-ot-via', routeId: 'st-ot-via-route', tls_ca: 'st-ot-ca',
    password_from_storage_target: 'st-ot-src' };
  // "Verbindung": peers and routes as for the storage targets (GET /api/v1/storage-targets/choices)
  const viaSel = $('st-ot-via');
  const viaPeer = $('st-ot-via-peer');
  const viaRoute = $('st-ot-via-route');
  let otSource = null; // the storage target taken over ("Speicherziel übernehmen")
  function loadViaChoices() {
    // one request, shared: the fills resolve in the order they were asked for
    if (!bk.choices) bk.choices = get('/api/v1/storage-targets/choices').then((r) => (r.ok ? { peers: r.peers || [], routes: r.routes || [] } : { peers: [], routes: [] }));
    return bk.choices;
  }
  function fillSelect(sel, items, value) {
    while (sel.options.length) sel.remove(0);
    items.forEach((x) => sel.appendChild(el('option', { value: String(x[0]), text: x[1] })));
    if (value != null && items.some((x) => String(x[0]) === String(value))) sel.value = String(value);
    sel.disabled = !items.length;
  }
  // WebDAV and S3 speak HTTP(S): any route, the peer's port in its own field; SMB / SFTP: L4 routes
  const httpish = (type) => type === 'webdav' || type === 's3';
  /** The peer / route lists for `type` (WebDAV, S3: L4 and HTTP routes, SMB/SFTP: L4 only), keeping `v`. */
  async function fillVia(type, v) {
    const c = await loadViaChoices();
    const keep = v || { peerId: viaPeer.value, routeId: viaRoute.value };
    fillSelect(viaPeer, c.peers.map((p) => [p.id, p.label + ' (' + p.ip + ')']), keep.peerId);
    const routes = httpish(type) ? c.routes : c.routes.filter((r) => r.type === 'l4');
    fillSelect(viaRoute, routes.map((r) => [r.id, r.label + (httpish(type) ? ' · ' + (r.type === 'l4' ? 'L4' : 'HTTP') : '') + (r.gateway ? ' · Gateway' : '')]), keep.routeId);
  }
  /** Show what the chosen "Verbindung" needs (after otShowType's data-for pass). */
  function viaSync() {
    const type = otType;
    const has = httpish(type) || type === 'smb' || type === 'sftp';
    const k = has ? viaSel.value || 'host' : 'host';
    viaSel.querySelectorAll('option[data-label-webdav]').forEach((o) => { o.textContent = httpish(type) ? o.dataset.labelWebdav : o.dataset.labelTcp; });
    $('st-ot-via-peer-row').hidden = !has || k !== 'peer';
    $('st-ot-via-route-row').hidden = !has || k !== 'route';
    $('st-ot-via-port-row').hidden = !httpish(type) || k !== 'peer';
    const ph = $('st-ot-via-port-h');
    ph.textContent = type === 's3' ? ph.dataset.s3 : ph.dataset.webdav;
    $('st-ot-url-via-h').hidden = type !== 'webdav' || k === 'host';
    $('st-ot-endpoint-via-h').hidden = type !== 's3' || k === 'host';
    $('st-ot-host-via-h').hidden = !(type === 'smb' || type === 'sftp') || k === 'host';
    $('st-ot-port-row').hidden = !(type === 'smb' || type === 'sftp') || k === 'route';
    const rh = $('st-ot-via-route-h');
    rh.textContent = httpish(type) ? rh.dataset.webdav : rh.dataset.tcp;
  }
  viaSel.addEventListener('change', viaSync);
  // "Verbindung verschlüsseln (SMB3)": what it means, on and off
  const encEl = $('st-ot-encrypt');
  function encryptSync() {
    const h = $('st-ot-encrypt-h');
    const old = !!(otEditing && otEditing.type === 'smb' && otEditing.config && otEditing.config.encrypt !== true);
    h.textContent = encEl.checked ? h.dataset.on : (old ? h.dataset.old : h.dataset.off);
    h.classList.toggle('st-warn-text', !encEl.checked);
  }
  encEl.addEventListener('change', encryptSync);
  function setVia(v, type) {
    const k = v && (v.kind === 'peer' || v.kind === 'route') ? v.kind : 'host';
    viaSel.value = k;
    $('st-ot-via-port').value = httpish(type) && k === 'peer' && v.port ? String(v.port) : '';
    if ((type === 'smb' || type === 'sftp') && k === 'peer' && v.port) $('st-ot-port').value = String(v.port);
    return fillVia(type, v || {}).then(viaSync);
  }
  /** The certificate this target trusts, in plain words ("Vertrautes Zertifikat: synology, gültig bis …"). */
  function caNote(cfg) {
    const n = $('st-ot-ca-set');
    const info = cfg && cfg.tls_ca_info;
    n.hidden = !(info && info.length);
    if (!n.hidden) n.textContent = t('offsite.trust_stored', { device: info[0].device || certCn(info[0].subject), to: certDay(info[0].validTo) });
  }
  // "Speicherziel von Drive/Plugins übernehmen" (GET /targets/storage-sources): WebDAV and SMB
  const srcSel = $('st-ot-src');
  async function fillSources(type) {
    if (!bk.sources) bk.sources = get(BK + '/targets/storage-sources').then((r) => (r.ok ? (r.sources || []) : []));
    const sources = await bk.sources;
    while (srcSel.options.length > 1) srcSel.remove(1);
    sources.filter((x) => x.kind === type).forEach((x) => srcSel.appendChild(el('option', { value: String(x.id), text: x.label + ' · ' + x.display })));
    srcSel.value = otSource && otSource.kind === type ? String(otSource.id) : '';
    srcSel.disabled = srcSel.options.length < 2;
  }
  function sourceNote() {
    const n = $('st-ot-src-note');
    if (!otSource) { n.hidden = true; return; }
    const name = otSource.label;
    let text = t(otSource.kind === 'webdav' ? 'offsite.f_source_filled_webdav' : 'offsite.f_source_filled_smb', { name });
    text += ' ' + (otSource.password_unreadable ? t('offsite.f_source_pw_unreadable', { name })
      : otSource.has_password ? t('offsite.f_source_pw', { name }) : t('offsite.f_source_pw_none', { name }));
    n.textContent = text;
    n.hidden = false;
  }
  srcSel.addEventListener('change', async () => {
    const src = (await (bk.sources || Promise.resolve([]))).find((x) => String(x.id) === srcSel.value) || null;
    otSource = src;
    if (src) {
      const c = src.config || {};
      if (src.kind === 'webdav') {
        $('st-ot-url').value = c.url || '';
        $('st-ot-ca').value = c.tls_ca || '';
      } else {
        $('st-ot-host').value = c.host || '';
        $('st-ot-port').value = c.port ? String(c.port) : '';
        $('st-ot-share').value = c.share || '';
        $('st-ot-path').value = c.path || '';
        $('st-ot-domain').value = c.domain || '';
      }
      $('st-ot-user').value = c.username || '';
      $('st-ot-pw').value = '';
      if (!$('st-ot-name').value.trim()) $('st-ot-name').value = String(src.label).slice(0, 64);
      await setVia(c.via, otType);
      const focus = src.kind === 'webdav' ? $('st-ot-url') : $('st-ot-path');
      focus.focus();
    }
    sourceNote();
  });
  function otShowType(type) {
    otType = type;
    otModal.querySelectorAll('.st-typecard').forEach((c) => c.setAttribute('aria-pressed', c.dataset.type === type ? 'true' : 'false'));
    otModal.querySelectorAll('[data-for]').forEach((n) => { n.hidden = n.dataset.for.split(' ').indexOf(type) < 0; });
    $('st-ot-port').placeholder = O.DEFAULT_PORTS[type] ? String(O.DEFAULT_PORTS[type]) : '';
    const cfg = (otEditing && otEditing.config) || {};
    const hasPw = !!(otEditing && (type === 'smb' || type === 'webdav') && cfg.has_password);
    $('st-ot-clearpw-row').hidden = !hasPw;
    $('st-ot-pw-hint').hidden = !hasPw;
    $('st-ot-secret-hint').hidden = !(otEditing && type === 's3' && cfg.has_secret_access_key);
    if (type === 'sftp') loadPubkey();
    if (type === 'sftp' || type === 'smb') fillCandidates(type);
    if (otSource && otSource.kind !== type) { otSource = null; sourceNote(); }
    if (type === 'webdav' || type === 'smb') fillSources(type);
    if (httpish(type) || type === 'smb' || type === 'sftp') fillVia(type).then(viaSync);
    viaSync();
    encryptSync();
  }
  otModal.querySelectorAll('.st-typecard').forEach((c) => c.addEventListener('click', () => { if (!otEditing) { otErr.hidden = true; otShowType(c.dataset.type); } }));
  function openTarget(tg) {
    otEditing = tg || null;
    bk.choices = null; // peers, routes and storage targets as they are now
    bk.sources = null;
    otErr.hidden = true;
    $('st-ot-form').reset();
    otModal.querySelectorAll('[aria-invalid]').forEach((n) => n.removeAttribute('aria-invalid'));
    const title = $('st-ot-title');
    title.textContent = otEditing ? title.dataset.edit : title.dataset.add;
    otModal.querySelectorAll('.st-typecard').forEach((c) => { c.disabled = !!otEditing && c.dataset.type !== otEditing.type; });
    $('st-ot-type-hint').hidden = !!otEditing;
    if (otEditing) {
      const c = otEditing.config || {};
      $('st-ot-name').value = otEditing.name || '';
      $('st-ot-keep').value = otEditing.keep || 14;
      $('st-ot-enabled').checked = !!otEditing.enabled;
      ['host', 'port', 'username', 'path', 'share', 'domain', 'endpoint', 'region', 'bucket', 'prefix', 'url', 'access_key_id'].forEach((k) => {
        if (c[k] != null && OT_INPUTS[k]) $(OT_INPUTS[k]).value = String(c[k]);
      });
      $('st-ot-pathstyle').checked = !!c.path_style;
      $('st-ot-ca').value = c.tls_ca || '';
      encEl.checked = c.encrypt === true;
    }
    $('st-ot-l4').value = '';
    $('st-ot-l4-note').hidden = true;
    otSource = null;
    sourceNote();
    caNote(otEditing && otEditing.config);
    const cfg0 = (otEditing && otEditing.config) || {};
    viaSel.value = cfg0.via && (cfg0.via.kind === 'peer' || cfg0.via.kind === 'route') ? cfg0.via.kind : 'host';
    otShowType(otEditing ? otEditing.type : 'sftp');
    if (otEditing) setVia(cfg0.via, otEditing.type);
    window.openModal('st-ot-modal');
    (otEditing ? $('st-ot-name') : otModal.querySelector('.st-typecard[aria-pressed="true"]')).focus();
  }
  $('st-off-add').addEventListener('click', () => openTarget(null));
  $('st-ot-form').addEventListener('submit', (e) => { e.preventDefault(); saveTarget(); });
  $('st-ot-save').addEventListener('click', saveTarget);
  function otError(text, inputId) {
    otErr.textContent = text;
    otErr.hidden = false;
    const input = inputId && $(inputId);
    if (input) { input.setAttribute('aria-invalid', 'true'); input.focus(); }
  }
  async function saveTarget() {
    otErr.hidden = true;
    otModal.querySelectorAll('[aria-invalid]').forEach((n) => n.removeAttribute('aria-invalid'));
    const val = (id) => $(id).value;
    const values = {
      name: val('st-ot-name'), keep: val('st-ot-keep'), enabled: $('st-ot-enabled').checked,
      host: val('st-ot-host'), port: val('st-ot-port'), username: val('st-ot-user'), path: val('st-ot-path'), share: val('st-ot-share'),
      domain: val('st-ot-domain'), endpoint: val('st-ot-endpoint'), region: val('st-ot-region'), bucket: val('st-ot-bucket'),
      prefix: val('st-ot-prefix'), access_key_id: val('st-ot-akid'), secret_access_key: val('st-ot-secret'), url: val('st-ot-url'),
      password: val('st-ot-pw'), clear_password: $('st-ot-clearpw').checked, path_style: $('st-ot-pathstyle').checked,
      via: val('st-ot-via'), via_peer: val('st-ot-via-peer'), via_route: val('st-ot-via-route'), via_port: val('st-ot-via-port'),
      tls_ca: val('st-ot-ca'), password_from: otSource && otSource.kind === otType && otSource.has_password ? otSource.id : null,
      encrypt: encEl.checked,
    };
    if (!values.name.trim()) { otError(O.errorText({ code: 'INVALID_NAME' }), 'st-ot-name'); return; }
    const body = O.targetPayload(otType, values, !!otEditing);
    const wasNew = !otEditing;
    const btn = $('st-ot-save');
    busy(btn, true);
    const r = otEditing ? await put(BK + '/targets/' + otEditing.id, body) : await post(BK + '/targets', body);
    busy(btn, false);
    if (r.ok && r.target) {
      otSource = null;
      window.closeModal('st-ot-modal');
      toast(t('offsite.saved_target'));
      delete bk.results[r.target.id];
      await loadTargets();
      const tg = (bk.targets || []).find((x) => x.id === r.target.id);
      if (tg) testTarget(tg); // "Speichern & testen" (for SFTP this also shows whether the key is in place)
      return;
    }
    const code = O.errorCode(r);
    const field = code === 'INVALID_CONFIG' || code === 'SECRET_AGAIN' ? O.configField(r) : null;
    const fieldInput = field === 'port' && otType === 'webdav' ? 'st-ot-via-port' : field ? OT_INPUTS[field] : null;
    otError(O.errorText(r), fieldInput || (code === 'INVALID_NAME' ? 'st-ot-name' : code === 'INVALID_KEEP' ? 'st-ot-keep' : null));
    if (wasNew && r.feature) otError(t('st.err.license'));
  }
  const l4 = $('st-ot-l4');
  async function fillCandidates(type) {
    if (!bk.candidates) {
      const r = await get(BK + '/targets/l4-candidates');
      bk.candidates = r.ok ? (r.routes || []) : [];
    }
    const list = O.sortCandidates(bk.candidates, type);
    while (l4.options.length > 1) l4.remove(1);
    list.forEach((c) => {
      const flags = [];
      if (!c.internal) flags.push(t('offsite.l4_public'));
      if (!c.enabled) flags.push(t('offsite.l4_off'));
      const lbl = /^L4 :\d+$/.test(String(c.label)) ? c.label : c.label + ' · TCP :' + c.listen_port;
      l4.appendChild(el('option', { value: String(c.route_id), text: lbl + ' → ' + c.target + (flags.length ? ' (' + flags.join(', ') + ')' : '') }));
    });
    l4.disabled = !list.length;
  }
  l4.addEventListener('change', () => {
    const c = (bk.candidates || []).find((x) => String(x.route_id) === l4.value);
    const note = $('st-ot-l4-note');
    if (!c) { note.hidden = true; return; }
    $('st-ot-host').value = c.connect_host;
    $('st-ot-port').value = String(c.connect_port);
    if (!$('st-ot-name').value.trim()) $('st-ot-name').value = String(c.label).slice(0, 64);
    let text = t('offsite.l4_filled', { host: c.connect_host, port: c.connect_port });
    if (!c.internal) text += ' ' + t('offsite.l4_public_warn');
    if (!c.enabled) text += ' ' + t('offsite.l4_off_warn');
    note.textContent = text;
    note.classList.toggle('st-warn-text', !c.internal || !c.enabled);
    note.hidden = false;
  });
  const pubkey = $('st-ot-pubkey');
  async function loadPubkey() {
    if (bk.pubkey) { pubkey.value = bk.pubkey; return; }
    if (!FEATURES.scheduled_backups) { pubkey.value = ''; pubkey.placeholder = t('st.err.license'); return; }
    const r = await get(BK + '/ssh-key');
    if (r.ok && r.public_key) { bk.pubkey = r.public_key; pubkey.value = r.public_key; } else { pubkey.value = ''; pubkey.placeholder = O.errorText(r); }
  }
  $('st-ot-keycopy').addEventListener('click', () => { if (pubkey.value) copyText(pubkey.value); });
  $('st-ot-keyrotate').addEventListener('click', async (e) => {
    if (!FEATURES.scheduled_backups) return;
    if (!(await D.confirm({ title: t('offsite.key_rotate_title'), message: t('offsite.key_rotate_msg'), okLabel: t('offsite.key_rotate_ok'), danger: true }))) return;
    busy(e.currentTarget, true);
    const r = await post(BK + '/ssh-key/rotate');
    busy(e.currentTarget, false);
    if (r.ok && r.public_key) { bk.pubkey = r.public_key; pubkey.value = r.public_key; toast(t('offsite.key_rotated')); } else toast(O.errorText(r), 'error');
  });

  // A backup in which a plugin part is missing (plugins_incomplete): the line and what to do.
  function incompleteBlock(list) {
    if (!Array.isArray(list) || !list.length) return null;
    return el('div', { class: 'st-incomplete', role: 'note' }, [
      el('div', { class: 'st-li-sub st-warn-text st-incomplete-line', text: O.incompleteLine(list) }),
    ].concat(O.incompleteHelp(list).map((x) => el('p', { class: 'st-hint st-incomplete-help', text: x }))));
  }
  // A backup carries every password hash: „Bist du es?“ first, then the file with the token in a header (never in the address).
  async function takeBackup(url, fallbackName) {
    const token = await window.GCConfirm.ask({ method: 'GET', path: url, level: 'strong', text: t('st.bk.confirm_text') });
    if (!token) return null;
    const resp = await fetch(url, { credentials: 'same-origin', headers: { 'X-GC-Confirm': token } });
    if (!resp.ok) {
      const j = await resp.json().catch(() => null);
      throw new Error((j && j.error) || t('st.bk.download_failed'));
    }
    const blob = await resp.blob();
    const m = (resp.headers.get('Content-Disposition') || '').match(/filename="([^"]+)"/);
    const href = URL.createObjectURL(blob);
    const a = el('a', { href, download: m ? m[1] : fallbackName });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 10000);
    return resp;
  }
  function downloadButton(url, name) {
    const b = el('button', { type: 'button', class: 'st-btn st-btn-sm', 'data-bk-download': name, text: t('st.download') });
    b.addEventListener('click', async () => {
      busy(b, true);
      try { await takeBackup(url, name); } catch (err) { toast(t('settings.backup_failed', { error: err.message }), 'error'); }
      busy(b, false);
    });
    return b;
  }
  async function loadFiles() {
    const box = $('st-bk-files');
    const r = await get('/api/v1/settings/autobackup/list');
    bk.files = (r.ok && r.files) || [];
    clear(box);
    if (!bk.files.length) { box.appendChild(empty(t('autobackup.no_files'))); return; }
    bk.files.forEach((f) => {
      const dl = downloadButton('/api/v1/settings/autobackup/download/' + encodeURIComponent(f.filename), f.filename);
      const rm = el('button', { type: 'button', class: 'st-icon-btn', 'aria-label': t('st.bk.delete_label', { name: f.filename }), title: t('st.bk.delete_label', { name: f.filename }) }, [icon(ICON_TRASH)]);
      rm.addEventListener('click', async () => {
        if (!(await D.confirm({ title: t('st.bk.delete_title'), message: t('autobackup.confirm_delete'), okLabel: t('common.delete'), danger: true }))) return;
        const res = await del('/api/v1/settings/autobackup/' + encodeURIComponent(f.filename));
        if (res.ok) { loadFiles().then(bkHero); } else toast(errText(res), 'error');
      });
      const inc = incompleteBlock(f.incomplete);
      box.appendChild(el('li', { class: 'st-li' + (inc ? ' st-li-incomplete' : ''), 'data-incomplete': inc ? '1' : null }, [
        el('div', { class: 'st-li-main' }, [f.kind === 'before_restore' ? el('div', { class: 'st-li-title', text: t('st.bk.before_kind') }) : null, el('span', { class: 'st-mono st-wrap', text: f.filename }), inc]),
        el('span', { class: 'st-li-sub', text: O.fmtBytes(f.size) + ' · ' + O.fmtDateTime(f.created, lang) }),
        el('div', { class: 'st-li-actions' }, [dl, rm]),
      ]));
    });
  }
  async function loadPremig() {
    const box = $('st-premig');
    const r = await get(BK + '/pre-migration');
    clear(box);
    if (!r.ok) { box.appendChild(empty(O.errorText(r))); return; }
    const files = r.files || [];
    if (!files.length) { box.appendChild(empty(t('premig.empty'))); return; }
    files.forEach((f) => {
      const rm = el('button', { type: 'button', class: 'st-icon-btn', 'aria-label': t('st.bk.delete_label', { name: f.name }), title: t('st.bk.delete_label', { name: f.name }) }, [icon(ICON_TRASH)]);
      rm.addEventListener('click', async () => {
        if (!(await D.confirm({ title: t('st.bk.delete_title'), message: t('premig.confirm_delete'), okLabel: t('common.delete'), danger: true }))) return;
        const res = await del(BK + '/pre-migration/' + encodeURIComponent(f.name));
        if (res.ok) loadPremig(); else toast(errText(res), 'error');
      });
      box.appendChild(el('li', { class: 'st-li', 'data-name': f.name }, [
        el('div', { class: 'st-li-main' }, [el('div', { class: 'st-li-title', text: f.kind === 'restore' ? t('premig.restore') : t('premig.versions', { from: f.from_version || '?', to: f.to_version || '?' }) }), el('div', { class: 'st-li-sub st-mono', text: f.name })]),
        el('span', { class: 'st-li-sub', text: O.fmtBytes(f.size) + ' · ' + O.fmtDateTime(f.created_at, lang) }),
        el('div', { class: 'st-li-actions' }, [downloadButton(BK + '/pre-migration/' + encodeURIComponent(f.name), f.name), rm]),
      ]));
    });
  }
  SECTIONS.backup = {
    async load() {
      const [a, off] = await Promise.all([get('/api/v1/settings/autobackup'), get(BK + '/offsite')]);
      if (a.ok) bk.auto = a.data;
      if (off.ok) bk.offsite = off;
      $('st-off-abhint').hidden = !(a.ok && !a.data.enabled);
      fill('backup', {
        'ab-on': !!(a.ok && a.data.enabled), 'ab-schedule': (a.ok && a.data.schedule) || 'daily', 'ab-keep': (a.ok && a.data.retention) || 5,
        'off-pass': '', 'off-key': !(off.ok && off.include_key === false),
      });
      passEl.placeholder = off.ok && off.passphrase_set ? t('st.secret_set') : t('offsite.passphrase_ph_new');
      renderStrength();
      await Promise.all([loadTargets(), loadFiles(), loadPremig()]);
      bkHero();
    },
    validate(v, d) {
      if (!d.includes('off-pass')) return {};
      const s = O.passphraseStrength(passEl.value);
      if (passEl.value !== pass2El.value) return { 'off-pass': t('offsite.passphrase_mismatch') };
      if (s.level === 'short' || s.level === 'empty') return { 'off-pass': t('offsite.strength_short', { n: s.missing }) };
      return {};
    },
    groups: [
      { fields: ['ab-on', 'ab-schedule', 'ab-keep'], map: { retention: 'ab-keep', schedule: 'ab-schedule' }, errorField: 'ab-on',
        save: (v) => api.put('/api/v1/settings/autobackup', { enabled: v['ab-on'], schedule: v['ab-schedule'], retention: v['ab-keep'] }),
        after: async () => { const a = await get('/api/v1/settings/autobackup'); if (a.ok) { bk.auto = a.data; $('st-off-abhint').hidden = a.data.enabled; } bkHero(); } },
      { fields: ['off-pass'], errorField: 'off-pass', save: () => api.put(BK + '/offsite', { passphrase: passEl.value }),
        after: (r) => { bk.offsite = r; passEl.value = ''; pass2El.value = ''; commit('backup', ['off-pass']); passEl.placeholder = t('st.secret_set'); renderStrength(); } },
      { fields: ['off-key'], errorField: 'off-key', save: (v) => api.put(BK + '/offsite', { include_key: v['off-key'] }) },
    ],
  };
  $('st-bk-run').addEventListener('click', async (e) => {
    const b = e.currentTarget;
    busy(b, true);
    const r = await post('/api/v1/settings/autobackup/run');
    busy(b, false);
    const msg = $('st-bk-msg');
    const incomplete = r.ok && Array.isArray(r.incomplete) && r.incomplete.length > 0;
    msg.textContent = r.ok ? t(incomplete ? 'st.bk.run_incomplete' : 'st.bk.run_ok', { file: r.filename }) + (incomplete ? ' ' + O.incompleteLine(r.incomplete) : '') : errText(r);
    msg.dataset.tone = r.ok ? (incomplete ? 'warn' : 'good') : 'crit';
    msg.hidden = false;
    if (r.ok) { const a = await get('/api/v1/settings/autobackup'); if (a.ok) bk.auto = a.data; await loadFiles(); bkHero(); }
  });
  $('st-bk-download').addEventListener('click', async (e) => {
    const b = e.currentTarget;
    busy(b, true);
    try {
      const resp = await takeBackup('/api/v1/settings/backup', 'gatecontrol-backup.json');
      if (resp && Number(resp.headers.get('X-GC-Backup-Incomplete')) > 0) toast(t('st.bk.download_incomplete'), 'warning');
    } catch (err) { toast(t('settings.backup_failed', { error: err.message }), 'error'); }
    busy(b, false);
  });
  document.addEventListener('gc:backup', () => { if (current === 'backup') { clearTimeout(bk.sse); bk.sse = setTimeout(loadTargets, 400); } });

  // Restore
  let rsFile = null;
  let rsReady = false;
  let rsPluginAware = false;
  $('st-rs-pick').addEventListener('click', () => $('st-rs-file').click());
  $('st-rs-file').addEventListener('change', (e) => {
    rsFile = e.target.files[0] || null;
    $('st-rs-passrow').hidden = true;
    $('st-rs-pass').value = '';
    if (rsFile) previewRestore();
  });
  $('st-rs-check').addEventListener('click', previewRestore);
  $('st-rs-pass').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); previewRestore(); } });
  function restoreForm(without, run) {
    const fd = new FormData();
    fd.append('backup', rsFile);
    if (!$('st-rs-passrow').hidden && $('st-rs-pass').value) fd.append('passphrase', $('st-rs-pass').value);
    if (without) fd.append('without_backup', '1');
    if (run) fd.append('run', run);
    if (run && rsChoice.some((x) => x.take)) fd.append('homes', JSON.stringify(rsChoice.filter((x) => x.take).map((x) => ({ key: x.key, digest: x.digest }))));
    return fd;
  }
  async function restoreCall(url, token, without) {
    const run = token ? [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('') : null;
    try {
      const resp = await fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'X-CSRF-Token': window.GC.csrfToken, ...(token ? { 'X-GC-Confirm': token } : {}) }, body: restoreForm(without, run) });
      return await resp.json();
    } catch (err) { return run ? restoreWait(run) : { ok: false, error: t('st.bk.cut_preview') }; }
  }
  /** The connection is cut, or something in between answered: the server goes on with it. Asks what became of it. → its answer */
  async function restoreWait(run) {
    const prev = $('st-rs-preview');
    const say = (key) => { prev.textContent = t(key); prev.dataset.state = 'warn'; };
    const over = (key) => ({ ok: false, code: 'cut', error: t(key) });
    say('st.bk.cut_asking');
    let unknown = 0;
    for (const end = Date.now() + 45 * 60000; Date.now() < end;) {
      await new Promise((ok) => { setTimeout(ok, 3000); });
      let r = null;
      try {
        const resp = await fetch('/api/v1/settings/restore/run/' + run, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
        // the sign-in is gone: the accounts of the backup count now
        if (resp.status === 401 || resp.status === 403 || resp.redirected) return over('st.bk.cut_signin');
        r = await resp.json();
      } catch { continue; }
      if (r.state === 'done') return r.answer;
      if (r.state === 'running') { unknown = 0; say('st.bk.cut_running'); }
      // the file may still be on its way for a moment
      else if (r.state === 'unknown' && ++unknown >= 5) return over('st.bk.cut_unknown');
    }
    return over('st.bk.cut_long');
  }
  function restoreError(r) {
    if (r && (r.code === 'PASSPHRASE_REQUIRED' || r.code === 'DECRYPT_FAILED')) { $('st-rs-passrow').hidden = false; $('st-rs-pass').focus(); }
    // the reasons of a restore come as whole sentences
    if (r && r.error && /^[a-z_]+$/.test(r.code || '')) return r.error + (Array.isArray(r.errors) && r.errors.length ? ` (${r.errors.slice(0, 3).join('; ')})` : '');
    return r && r.code ? O.errorText(r, ['offsite.err.generic', r.error || '']) : (r && r.error) || t('st.err.generic');
  }
  /** What becomes of the home network: its settings are in no backup (services/backupKeep.js) → sentences, `warn` when something is lost */
  function homeLines(s) {
    const h = s.home || {};
    const a = s.accounts || {};
    const names = (l) => (l || []).join(', ');
    const has = (l) => Array.isArray(l) && l.length > 0;
    const out = [];
    // those there is something to choose for stand below (homeChoices)
    const c = s.home_choice || {};
    const asked = (c.homes || []).flatMap((x) => x.names);
    const keeps = (h.keeps || []).filter((n) => !asked.includes(n));
    const bare = (h.bare || []).filter((n) => !(c.fresh || []).includes(n) && !(c.joins || []).includes(n));
    if (has(keeps)) out.push({ text: t('st.bk.home_keeps', { names: names(keeps) }) });
    if (has(s.locked)) out.push({ text: t('st.bk.home_locked', { names: names(s.locked) }) });
    for (const k of ['admins', 'opens', 'bares', 'accesses', 'owners', 'releases', 'ends', 'factors', 'unlocked']) if (has(s[k])) out.push({ warn: true, text: t('st.bk.' + k, { names: names(s[k]) }) });
    if (has(s.people)) out.push({ warn: true, text: t('st.bk.home_people', { names: names(s.people) }) });
    if (has(c.joins)) out.push({ warn: true, text: t('st.bk.hm.joins', { names: names(c.joins) }) });
    if (has(c.fresh)) out.push({ warn: true, text: t('st.bk.hm.fresh', { names: names(c.fresh) }) });
    if (has(bare)) out.push({ warn: true, text: t('st.bk.home_bare', { names: names(bare) }) });
    if (has(h.bare)) out.push({ warn: true, text: t('st.bk.home_bare_dhcp') });
    if (has(h.gone)) out.push({ warn: true, text: t('st.bk.home_gone', { names: names(h.gone) }) });
    if (has(h.assigns)) out.push({ warn: true, text: t('st.bk.home_gone_dhcp', { names: names(h.assigns) }) });
    const to = s.targets || {};
    if (has(to.off)) out.push({ warn: true, text: t('st.bk.targets_off', { names: names(to.off) }) });
    if (has(to.fewer)) out.push({ warn: true, text: t('st.bk.targets_fewer', { names: names(to.fewer) }) });
    if (has(to.ways)) out.push({ warn: true, text: t('st.bk.targets_ways', { names: names(to.ways) }) });
    if (has(to.standing_in)) out.push({ warn: true, text: t('st.bk.targets_standing_in', { names: names(to.standing_in) }) });
    if (a.passkeys || a.connected) out.push({ text: t('st.bk.keeps_accounts', a) });
    return out;
  }
  let rsHome = [];
  const cap = (l, max) => (l.length > max ? l.slice(0, max - 1).concat(t('st.bk.hm.more', { n: l.length - max + 1 })) : l);
  let rsChoice = []; // [{ key, names, take }]: for which home network the backup was chosen
  /** „So lassen, wie es heute ist“ or „Aus der Sicherung“, for every home network that is there today and in the file (services/backupHome.js) */
  function homeChoices(s, date) {
    rsChoice = ((s.home_choice || {}).homes || []).map((h) => ({ key: h.key, digest: h.digest, names: h.names, take: false, warn: [...h.filter, ...h.devices].filter((x) => x.warn).map((x) => x.text) }));
    return ((s.home_choice || {}).homes || []).map((h, i) => {
      const box = el('div', { class: 'st-hm', 'data-home': h.names.join(', ') }, [el('h3', { id: 'st-hm-' + i, text: t('st.bk.hm.title', { names: h.names.join(', ') }) })]);
      if (h.same) { box.appendChild(el('p', { class: 'st-hint', text: t('st.bk.hm.same') })); return box; }
      const row = (name, lines, when) => [el('dt', { text: t('st.bk.hm.' + name) }), el('dd', null, [...cap(lines, 12).map((x) => el('div', { class: x.warn ? 'st-warn-text' : '', text: x.text || x })), ...(when ? [el('span', { class: 'st-hint', text: t('st.bk.hm.back') })] : [])])];
      const filter = [...(h.unclear ? [t('st.bk.hm.unclear')] : []), ...(h.filter.length ? h.filter : h.profiles.length ? [] : [t('st.bk.hm.filter_none')]), ...(h.profiles.length ? [t('st.bk.hm.profiles', { names: h.profiles.join(', ') })] : []), ...(h.url_lost ? [t('st.bk.hm.url_lost')] : [])];
      const some = (k, n) => (n ? [t('st.bk.hm.' + k + (n === 1 ? '_1' : '_n'), { n })] : []);
      const devices = [...h.devices, ...some('renamed', h.renamed), ...some('added', h.added)];
      const what = el('dl', { class: 'st-hm-what', hidden: true }, [...row('filter', filter, h.filter.length || h.profiles.length), ...row('devices', devices.length ? devices : [t('st.bk.hm.devices_none')], h.devices.length), ...row('rest', [h.rest.length ? t('st.bk.hm.rest_open', { what: h.rest.map((k) => t('st.bk.hm.kind_' + k)).join(', ') }) : t('st.bk.hm.rest_d')])]);
      const option = (take) => {
        const input = el('input', { type: 'radio', name: 'st-hm-' + i, value: take ? 'backup' : 'today' });
        input.checked = !take;
        input.addEventListener('change', () => { rsChoice[i].take = take; what.hidden = !take; });
        return el('label', { class: 'st-hm-o' }, [input, el('span', null, [el('strong', { text: t(take ? 'st.bk.hm.take' : 'st.bk.hm.keep', { date }) }), el('span', { class: 'st-hint', text: t(take ? 'st.bk.hm.take_d' : 'st.bk.hm.keep_d') })])]);
      };
      box.append(el('p', { class: 'st-hint', text: t('st.bk.hm.lead') }), el('div', { class: 'st-hm-opts', role: 'radiogroup', 'aria-labelledby': 'st-hm-' + i }, [option(false), option(true)]), el('div', { 'aria-live': 'polite' }, [what]));
      return box;
    });
  }
  async function previewRestore() {
    if (!rsFile) return;
    $('st-rs-box').hidden = false;
    const prev = $('st-rs-preview');
    prev.textContent = t('common.loading');
    rsReady = false;
    rsPluginAware = false;
    $('st-rs-go').hidden = true;
    const r = await restoreCall('/api/v1/settings/restore/preview');
    if (!r.ok) { prev.textContent = restoreError(r); prev.dataset.state = 'crit'; return; }
    const s = r.summary;
    let line = t('st.bk.restore_summary', { peers: s.peers, routes: s.routes, settings: s.settings, webhooks: s.webhooks, date: O.fmtDateTime(s.created_at, lang) });
    if (r.encrypted) line += ' · ' + t('offsite.restore_encrypted') + ' · ' + t(r.include_key ? 'offsite.restore_with_key' : 'offsite.restore_without_key') + (r.gc_version ? ' · v' + r.gc_version : '');
    prev.textContent = line;
    prev.dataset.state = '';
    const inc = Array.isArray(s.plugins_incomplete) && s.plugins_incomplete.length ? s.plugins_incomplete : null;
    if (inc) {
      prev.appendChild(el('div', { class: 'st-warn-text st-incomplete-line', text: t('st.bk.restore_incomplete') + ' ' + O.incompleteItems(inc).join('; ') }));
      prev.dataset.state = 'warn';
    }
    // what gets lost by it: also in the question before (services/backupKeep.js, backupRules.js)
    rsHome = homeLines(s);
    if (s.rules_lost && s.rules_lost.length) rsHome.push({ warn: true, rules: true, text: t('st.bk.rules_lost', { names: s.rules_lost.join(', ') }) });
    if (s.rules_without) rsHome.push({ warn: true, rules: true, text: t('st.bk.rules_without') });
    rsHome.forEach((x) => prev.appendChild(el('div', { class: (x.warn ? 'st-warn-text ' : '') + (x.rules ? 'st-rules-line' : 'st-home-line'), text: x.text })));
    homeChoices(s, O.fmtDateTime(s.created_at, lang).split(',')[0]).forEach((x) => prev.appendChild(x));
    if (rsHome.some((x) => x.warn)) prev.dataset.state = 'warn';
    rsPluginAware = !!s.plugin_aware;
    if (s.no_admin) { prev.appendChild(el('div', { class: 'st-incomplete-line st-no-admin', text: t('st.bk.no_admin') })); prev.dataset.state = 'crit'; return; }
    rsReady = true;
    $('st-rs-go').hidden = false;
  }
  $('st-rs-go').addEventListener('click', async (e) => {
    if (!rsReady) return;
    const detail = t('settings.restore_warning_detail') + ' ' + t('settings.restore_warning_devices') + (rsPluginAware ? ' ' + t('settings.restore_warning_plugins') : '');
    if (!(await D.confirm({ danger: true, title: t('settings.restore_confirm'), message: [t('settings.restore_warning'), ...rsHome.filter((x) => x.warn).map((x) => x.text), ...(rsChoice.some((x) => x.take) ? [t('st.bk.hm.warn', { names: rsChoice.filter((x) => x.take).flatMap((x) => x.names).join(', ') }), ...cap(rsChoice.filter((x) => x.take).flatMap((x) => x.warn), 6)] : [])], detail, okLabel: t('settings.restore_confirm_ok') }))) return;
    // „Bist du es?“ before the file goes out (it can be large)
    const btn = $('st-rs-go');
    const token = await window.GCConfirm.ask({ method: 'POST', path: '/api/v1/settings/restore', level: 'admin' });
    if (!token) return;
    busy(btn, true);
    let r = await restoreCall('/api/v1/settings/restore', token);
    busy(btn, false);
    // the whole backup before it is not possible: with the copy of the database alone only when the person says so
    if (!r.ok && r.code === 'backup_before') {
      const missing = Array.isArray(r.incomplete) ? O.incompleteItems(r.incomplete).join('; ') : '';
      const go = await D.confirm({ danger: true, title: t('st.bk.before_ask_title'), message: [r.error + (missing ? ` (${missing})` : ''), t('st.bk.before_ask')], okLabel: t('st.bk.before_ask_ok') });
      const again = go && await window.GCConfirm.ask({ method: 'POST', path: '/api/v1/settings/restore', level: 'admin' });
      if (again) { busy(btn, true); r = await restoreCall('/api/v1/settings/restore', again, true); busy(btn, false); }
    }
    if (r.ok) {
      const x = r.restored;
      const put = x.home_put || { homes: [], fresh: [], left: [] };
      const without = ((x.home && x.home.bare) || []).filter((n) => !put.fresh.includes(n) && !(put.decide || []).includes(n) && !(put.joined || []).includes(n));
      const bare = without.length ? [t('st.bk.home_done_bare', { names: without.join(', ') })] : [];
      if (put.homes.length) bare.push(t('st.bk.hm.done', { names: put.homes.join(', ') }));
      if (put.fresh.length) bare.push(t('st.bk.hm.done_fresh', { names: put.fresh.join(', ') }));
      if ((put.decide || []).length) bare.push(t('st.bk.hm.decide', { names: put.decide.join(', ') }));
      if (put.left.length) bare.push(t('st.bk.hm.left', { names: put.left.join(', ') }));
      if (x.people && x.people.length) bare.push(t('st.bk.home_people', { names: x.people.join(', ') }));
      if (x.factors && x.factors.length) bare.push(t('st.bk.factors', { names: x.factors.join(', ') }));
      if (x.ends && x.ends.length) bare.push(t('st.bk.ends', { names: x.ends.join(', ') }));
      if (x.releases && x.releases.length) bare.push(t('st.bk.releases', { names: x.releases.join(', ') }));
      if (x.owners && x.owners.length) bare.push(t('st.bk.owners', { names: x.owners.join(', ') }));
      if (x.accounts && (x.accounts.passkeys || x.accounts.connected)) bare.push(t('st.bk.done_accounts'));
      if (x.targets && x.targets.off.length) bare.push(t('st.bk.targets_off', { names: x.targets.off.join(', ') }));
      if (x.targets && x.targets.fewer.length) bare.push(t('st.bk.targets_fewer', { names: x.targets.fewer.join(', ') }));
      if (x.targets && x.targets.ways.length) bare.push(t('st.bk.targets_ways', { names: x.targets.ways.join(', ') }));
      if (x.targets && x.targets.standing_in.length) bare.push(t('st.bk.targets_standing_in', { names: x.targets.standing_in.join(', ') }));
      if (x.rules_lost && x.rules_lost.length) bare.push(t('st.bk.rules_done', { names: x.rules_lost.join(', ') }));
      if (x.missing && x.missing.length) bare.push(t('st.bk.missing', { parts: x.missing.map((m) => t('st.bk.part.' + m.what) + (m.names.length ? ` (${m.names.join(', ')})` : m.count > 1 ? ` (${m.count})` : '')).join(', ') }));
      if (x.backup) bare.push(t('st.bk.before_made', { name: x.backup }));
      if (x.copy) bare.push(t('st.bk.copy', { name: x.copy }));
      await D.alert({ title: t('settings.restore_done_title'), message: [t('settings.restore_done', { peers: x.peers, routes: x.routes, settings: x.settings, webhooks: x.webhooks }), ...bare] });
      window.location.reload();
    } else if (r.code === 'home_changed') {
      await previewRestore();
      await D.alert({ message: r.error, danger: true });
    } else { $('st-rs-preview').textContent = restoreError(r); $('st-rs-preview').dataset.state = 'crit'; }
  });

  // ── Updates ──
  let auSaved = null;
  function renderTimeline() {
    const v = valuesOf('updates');
    const segs = U.windowSegments(v['au-from'], v['au-to']);
    const w1 = $('st-au-win1');
    const w2 = $('st-au-win2');
    [w1, w2].forEach((w, i) => {
      const s = segs[i];
      w.hidden = !s;
      if (s) { w.style.left = s.left + '%'; w.style.width = s.width + '%'; }
    });
    const nowStr = O.timeIn(v['au-tz']) || '';
    const nowMin = U.minutesOf(nowStr);
    const now = $('st-au-now');
    now.hidden = nowMin == null;
    if (nowMin != null) now.style.left = (nowMin / 14.4) + '%';
    const wait = nowMin == null ? null : U.minutesToWindow(v['au-from'], v['au-to'], nowMin);
    const parts = [t('st.au.caption_tz', { tz: String(v['au-tz']).replace(/_/g, ' ') })];
    if (nowStr) parts.push(t('st.au.caption_now', { time: nowStr }));
    if (wait === 0) parts.push(t('st.au.caption_open'));
    else if (wait != null) parts.push(t('st.au.caption_next', { h: Math.floor(wait / 60), m: wait % 60 }));
    if (!segs.length) parts.push(t('autoupdate.window_same'));
    $('st-au-caption').textContent = parts.join(' · ');
  }
  function renderUpdateSh() {
    const u = auSaved && auSaved.update_sh;
    const state = $('st-ush-state');
    let mismatch = false;
    if (!u || u.image_version == null) state.textContent = t('st.ush.unknown_state');
    else if (u.matches) state.textContent = t('st.ush.ok');
    else {
      mismatch = true;
      state.textContent = u.host_version == null ? t('updatesh.unknown') : t('updatesh.mismatch', { host: u.host_version, image: u.image_version });
    }
    state.classList.toggle('st-warn-text', mismatch);
    const waiting = !!(auSaved && auSaved.last_action === 'waiting_window');
    $('st-au-waiting').hidden = !waiting;
    $('st-au-trigger').hidden = !waiting;
    setDot('updates', mismatch || waiting);
    if (auSaved) {
      const parts = [t('st.au.status_version', { version: auSaved.running_version || '' }), t(auSaved.mode === 'manual' ? 'st.au.status_manual' : 'st.au.status_auto')];
      const w = auSaved.window || {};
      if (w.enabled) parts.push(t('st.au.status_window', { from: w.start, to: w.end }));
      if (waiting) parts.push(t('st.au.status_waiting'));
      setStatus('updates', parts.join(' · '));
    }
  }
  async function loadAutoUpdate() {
    const d = await get('/api/v1/system/auto-update');
    if (!d || d.ok === false) return null;
    auSaved = d;
    return d;
  }
  SECTIONS.updates = {
    async load() {
      const d = await loadAutoUpdate();
      if (!d) return;
      const w = d.window || {};
      let tz = w.tz || O.DEFAULT_TZ;
      const browserTz = O.browserTimeZone(window.Intl);
      if (!w.enabled && tz === O.DEFAULT_TZ && browserTz && browserTz !== tz && O.timeIn(browserTz)) tz = browserTz;
      const tzSel = $('st-au-tz');
      clear(tzSel);
      O.timeZones(window.Intl, tz).forEach((z) => tzSel.appendChild(el('option', { value: z, text: z.replace(/_/g, ' ') })));
      fill('updates', {
        'au-mode': d.mode || 'auto', 'au-win': !!w.enabled, 'au-from': O.isHHMM(w.start) ? w.start : '03:00', 'au-to': O.isHHMM(w.end) ? w.end : '05:00',
        'au-tz': tz, 'au-mail': d.notify_email !== false,
      });
      renderUpdateSh();
      renderTimeline();
    },
    onChange: renderTimeline,
    onDiscard: renderTimeline,
    validate(v, d) {
      if (!d.some((x) => ['au-win', 'au-from', 'au-to', 'au-tz'].includes(x))) return {};
      const p = O.windowProblem({ enabled: v['au-win'], start: v['au-from'], end: v['au-to'], tz: v['au-tz'] });
      return p ? { 'au-from': p === 'same' ? t('autoupdate.window_same') : O.errorText({ code: 'INVALID_WINDOW' }) } : {};
    },
    groups: [
      { fields: ['au-mode'], errorField: 'au-mode', save: (v) => api.put('/api/v1/system/auto-update', { mode: v['au-mode'] }), after: (r) => { auSaved = r; renderUpdateSh(); } },
      { fields: ['au-win', 'au-from', 'au-to', 'au-tz'], errorField: 'au-from',
        save: (v) => api.put('/api/v1/system/auto-update', { window: { enabled: v['au-win'], start: v['au-from'], end: v['au-to'], tz: v['au-tz'] } }),
        after: (r) => { auSaved = r; renderUpdateSh(); } },
      { fields: ['au-mail'], errorField: 'au-mail', save: (v) => api.put('/api/v1/system/auto-update', { notify_email: v['au-mail'] }) },
    ],
  };
  setInterval(() => { if (current === 'updates') renderTimeline(); }, 30000);
  $('st-au-trigger').addEventListener('click', async (e) => {
    const b = e.currentTarget;
    busy(b, true);
    const r = await post('/api/v1/system/auto-update/trigger');
    busy(b, false);
    const reasons = { cooldown: 'autoupdate.trigger_cooldown', stale_no_cron: 'autoupdate.not_configured', not_manual_mode: 'autoupdate.trigger_not_manual', backup_running: 'autoupdate.err.backup_running' };
    if (r.queued) toast(t('autoupdate.trigger_queued'));
    else toast(t(reasons[r.reason] || 'autoupdate.err.generic'), 'error');
  });
  $('st-ush-show').addEventListener('click', (e) => {
    const box = $('st-ush-cmds');
    box.hidden = !box.hidden;
    e.currentTarget.setAttribute('aria-expanded', box.hidden ? 'false' : 'true');
  });
  // the commands carry the address of the update source: copied, never shown (settings.njk)
  $('st-ush-copy').addEventListener('click', () => copyText($('st-ush-cmd').textContent, { manual: true }));

  // ── Lizenz ──
  const licForm = $('st-lic-form');
  if (licForm) licForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const msg = $('st-lic-msg');
    const b = licForm.querySelector('button[type="submit"]');
    busy(b, true);
    const r = await post('/api/v1/license/activate', { license_key: $('st-lic-key').value.trim(), signing_key: $('st-lic-sig').value.trim() });
    busy(b, false);
    if (r.ok) { toast(t('license.activated')); setTimeout(() => location.reload(), 900); } else { msg.textContent = errText(r); msg.dataset.tone = 'crit'; }
  });
  // last failed online check (offline grace): the times in local time
  const licLast = $('st-lic-lastcheck');
  if (licLast) {
    const d = licLast.dataset;
    licLast.textContent = t('st.lic.last_check_failed', { reason: d.reason || '', at: O.fmtDateTime(d.at, lang) })
      + (d.next ? ' ' + t('st.lic.next_check', { at: O.fmtDateTime(d.next, lang) }) : '');
  }
  const licRefresh = $('st-lic-refresh');
  if (licRefresh) licRefresh.addEventListener('click', async () => {
    busy(licRefresh, true);
    const r = await post('/api/v1/license/refresh');
    busy(licRefresh, false);
    if (r.ok) { toast(t('license.refresh_success')); setTimeout(() => location.reload(), 900); } else toast(errText(r), 'error');
  });
  const licRemove = $('st-lic-remove');
  if (licRemove) licRemove.addEventListener('click', async () => {
    if (!(await D.confirm({ title: t('st.lic.remove_title'), message: t('license.remove_confirm'), okLabel: t('st.lic.remove_ok'), danger: true }))) return;
    busy(licRemove, true);
    const r = await del('/api/v1/license');
    busy(licRemove, false);
    if (r.ok) { toast(t('license.removed')); setTimeout(() => location.reload(), 900); } else toast(errText(r), 'error');
  });

  // ── Lizenz · Produkt eingestellt (eol.json, docs/feature-license-eol.md) ──
  const eolPick = $('st-lic-eol-pick');
  const eolFile = $('st-lic-eol-file');
  if (eolPick && eolFile) {
    eolPick.addEventListener('click', () => eolFile.click());
    eolFile.addEventListener('change', async () => {
      const f = eolFile.files && eolFile.files[0];
      eolFile.value = '';
      if (!f) return;
      const msg = $('st-lic-eol-msgline');
      msg.textContent = '';
      if (f.size > 32 * 1024) { msg.textContent = t('st.lic.eol_upload_hint'); msg.dataset.tone = 'crit'; return; }
      busy(eolPick, true);
      let content = '';
      try { content = await f.text(); } catch (_) { content = ''; }
      const r = await post('/api/v1/license/eol', { content });
      busy(eolPick, false);
      if (r.ok) { toast(t('st.lic.eol_imported')); setTimeout(() => location.reload(), 900); } else { msg.textContent = errText(r); msg.dataset.tone = 'crit'; }
    });
  }
  const eolRemove = $('st-lic-eol-remove');
  if (eolRemove) eolRemove.addEventListener('click', async () => {
    busy(eolRemove, true);
    const r = await del('/api/v1/license/eol');
    busy(eolRemove, false);
    if (r.ok) { toast(t('st.lic.eol_removed')); setTimeout(() => location.reload(), 900); } else toast(errText(r), 'error');
  });

  // ── Gefahrenzone ──
  $('st-wg-stop').addEventListener('click', () => {
    $('st-wgstop-pw').value = '';
    $('st-wgstop-err').hidden = true;
    window.openModal('st-wgstop-modal');
    $('st-wgstop-pw').focus();
  });
  $('st-wgstop-form').addEventListener('submit', (e) => { e.preventDefault(); $('st-wgstop-go').click(); });
  $('st-wgstop-go').addEventListener('click', async (e) => {
    const pw = $('st-wgstop-pw');
    const err = $('st-wgstop-err');
    err.hidden = true;
    if (!pw.value) { err.textContent = t('error.wireguard.password_required'); err.hidden = false; pw.focus(); return; }
    busy(e.currentTarget, true);
    const r = await post('/api/v1/wg/stop', { password: pw.value });
    busy(e.currentTarget, false);
    if (r.ok) { window.closeModal('st-wgstop-modal'); toast(t('st.danger.wg_stopped')); } else { err.textContent = errText(r); err.hidden = false; pw.focus(); }
  });

  // ══ Start ═════════════════════════════════════════════════════════════
  // The section the server rendered (/settings/<section>); on /settings an old
  // address (#backup, #security, #smtp-host …) still leads to its section.
  let first = page.dataset.section;
  let anchor = null;
  if (location.hash) {
    const r = U.resolveLocation({ hash: location.hash, search: '' }, { known: known.concat(['plugins']), sectionOfElement });
    if (r && r.section === 'plugins') { location.replace(U.sectionPath('plugins')); return; }
    if (r && first === 'start') { first = r.section; anchor = r.anchor; }
    else if (r && r.anchor && sectionOfElement(r.anchor) === first) anchor = r.anchor;
  }
  show(known.includes(first) ? first : 'start', { anchor, force: true });
  // Open points, dots and the areas' states also on the other pages (menu,
  // phone list); the start page loads them itself.
  if (first !== 'start') {
    (async function points() {
      const [ov, wg, caddy] = await Promise.all([get('/api/v1/settings/overview'), get('/api/v1/wg/status'), get('/api/v1/caddy/status')]);
      if (!ov.ok) return;
      start.overview = ov.data;
      if (wg && wg.ok !== false) start.services.wg = wg.running ? 'good' : 'crit';
      if (caddy && caddy.ok !== false) start.services.caddy = caddy.running ? 'good' : 'crit';
      renderOverview();
      renderAttention();
    })();
  }

  // For tests and the quick search on this page.
  window.GCSettings = {
    show, go: (id) => show(id, { push: true, focus: true }), save, discard,
    dirty: () => (current ? dirtyOf(current) : []), current: () => current,
    // resolves once the shown section has its saved values (tests: act only after that)
    whenLoaded: () => loading.then(() => current),
  };
})();
