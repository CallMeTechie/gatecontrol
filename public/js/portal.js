// public/js/portal.js — GateControl portal (redesign "variant A": tabs).
//
// Start · Dienste · Zuhause · Fahrzeug · Netzwerk · Meine Geräte · Gruppen;
// pages without a tab: Mitteilungen, Meine Benachrichtigungen, Mein Profil (› Meine Orte).
// The tabs are URL-addressable (#start, #dienste, #zuhause, #fahrzeug,
// #netzwerk, #geraete, #gruppen) and a WAI-ARIA tablist (arrow keys, Home/End). Every area that
// is unlicensed or has no data is hidden (tab, panel and start card).
//
// Data: /api/v1/portal/* (device, traffic, services,
// me/devices, me/enrollment, plugins/start + search, groups). "Zuhause" and
// "Fahrzeug" hold plugin sections only (sandboxed frames, docs/plugins.md
// "Portal"). Managing devices needs a portal or web session (ctx.loggedIn);
// the server checks again. "Gerät sperren" asks first.
//
// Rendering: DOM nodes and textContent only — never innerHTML. Strings come
// from the #portal-i18n island (every portal.* key), context from #portal-ctx.
'use strict';
(function () {
  var doc = document;

  function readJson(id) {
    try { return JSON.parse((doc.getElementById(id) || {}).textContent || '{}') || {}; } catch (_) { return {}; }
  }
  var I18N = readJson('portal-i18n');
  var CTX = readJson('portal-ctx');
  var TABS = CTX.tabs || {};
  var LANG = (doc.documentElement.lang || 'de').slice(0, 2).toLowerCase();
  var noMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function T(key, params) {
    var s = Object.prototype.hasOwnProperty.call(I18N, key) ? String(I18N[key]) : key;
    if (params) {
      Object.keys(params).forEach(function (k) {
        s = s.split('{{' + k + '}}').join(String(params[k]));
      });
    }
    return s;
  }

  // ─── DOM helpers ────────────────────────────────────────────────────────
  // Attributes el() may set: a fixed list of literal names, so no text
  // (server, cloud or exception text) can become an event handler, a script
  // URL or markup. href/src only for same-origin paths, #hash, https URLs
  // (src additionally data:image/png;base64 for the setup QR code).
  var SVGNS = 'http://www.w3.org/2000/svg';
  function safeUrl(v, allowDataPng) {
    var s = String(v == null ? '' : v);
    if (/^\/(?![/\\])/.test(s) && s.indexOf('\\') < 0) return s;
    if (/^#[\w-]*$/.test(s)) return s;
    if (allowDataPng && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(s)) return s;
    try {
      var u = new URL(s);
      if (u.protocol === 'https:') return u.href;
    } catch (_) { /* not a URL */ }
    return '#';
  }
  var PLAIN_ATTRS = ['id', 'title', 'role', 'name', 'placeholder', 'inputmode', 'autocomplete', 'min', 'max', 'step', 'pattern',
    'aria-label', 'aria-hidden', 'aria-pressed', 'aria-checked', 'aria-expanded', 'aria-controls', 'aria-live', 'aria-modal',
    'aria-labelledby', 'aria-describedby', 'aria-valuenow', 'aria-valuemin', 'aria-valuemax', 'aria-valuetext', 'aria-busy', 'tabindex',
    'data-id', 'data-act', 'data-mode', 'data-step', 'data-cmd', 'data-day', 'data-veh', 'data-timer', 'data-scope', 'data-range',
    'data-goto', 'data-section', 'data-tone', 'data-on', 'data-state', 'data-topic', 'alt', 'loading', 'maxlength', 'for', 'datetime', 'width', 'height'];
  function setAttr(n, k, v) {
    var s = v === true ? '' : String(v);
    if (k === 'href') { n.setAttribute('href', safeUrl(v, false)); return; }
    if (k === 'src') { n.setAttribute('src', safeUrl(v, true)); return; }
    if (k === 'target') { if (s === '_blank') n.target = '_blank'; return; }
    if (k === 'rel') { n.rel = s; return; }
    if (PLAIN_ATTRS.indexOf(k) >= 0) n.setAttribute(k, s);
  }
  function el(tag, props, children) {
    var n = doc.createElement(tag);
    var p = props || {};
    Object.keys(p).forEach(function (k) {
      var v = p[k];
      if (v == null || v === false) return;
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else if (k === 'on') Object.keys(v).forEach(function (ev) { n.addEventListener(ev, v[ev]); });
      else if (k === 'checked' || k === 'disabled' || k === 'value' || k === 'selected' || k === 'hidden' || k === 'type' || k === 'open') n[k] = v;
      else setAttr(n, k, v);
    });
    [].concat(children == null ? [] : children).forEach(function (c) {
      if (c == null || c === false) return;
      // A string becomes a Text node — never markup.
      n.append(c instanceof window.Node ? c : String(c));
    });
    return n;
  }
  function icon(d, size) {
    var svg = doc.createElementNS(SVGNS, 'svg');
    [['viewBox', '0 0 24 24'], ['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '1.9'], ['stroke-linecap', 'round'],
      ['stroke-linejoin', 'round'], ['aria-hidden', 'true'], ['width', String(size || 18)], ['height', String(size || 18)]]
      .forEach(function (a) { svg.setAttribute(a[0], a[1]); });
    var path = doc.createElementNS(SVGNS, 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
    return svg;
  }
  var ICON = {
    ac: 'M2 4h20v10H2zM6 18v1M10 18v2M14 18v2M18 18v1',
    pc: 'M3 5h18v11H3zM8 20h8M12 16v4',
    car: 'M5 16l1.5-5h11L19 16M4 16h16v3H4zM7 19v2M17 19v2',
  };
  function $(id) { return doc.getElementById(id); }
  function clear(n) { while (n && n.firstChild) n.removeChild(n.firstChild); return n; }
  function show(n, on) { if (n) n.hidden = !on; }
  function setText(id, text) { var n = $(id); if (n) n.textContent = text; }

  // ─── Formatting ─────────────────────────────────────────────────────────
  var BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];
  function fmtBytes(bytes) {
    var v = Number(bytes);
    if (!isFinite(v) || v <= 0) return '0 B';
    var i = 0;
    while (v >= 1024 && i < BYTE_UNITS.length - 1) { v /= 1024; i++; }
    var num = i === 0 ? String(Math.round(v)) : new Intl.NumberFormat(LANG, { maximumFractionDigits: 1 }).format(v);
    return num + ' ' + BYTE_UNITS[i];
  }
  function toDate(v) {
    if (v == null || v === '') return null;
    if (typeof v === 'number') return new Date(v < 1e12 ? v * 1000 : v);
    var s = String(v);
    var d = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(' ', 'T') + 'Z');
    return isNaN(d.getTime()) ? null : d;
  }
  var rtf = null;
  try { rtf = new Intl.RelativeTimeFormat(LANG, { numeric: 'auto' }); } catch (_) { rtf = null; }
  function rel(v) {
    var d = toDate(v);
    if (!d) return '–';
    var sec = Math.round((d.getTime() - Date.now()) / 1000);
    var abs = Math.abs(sec);
    if (abs < 45) return T('portal.time.now');
    if (!rtf) return d.toLocaleString(LANG);
    if (abs < 3600) return rtf.format(Math.round(sec / 60), 'minute');
    if (abs < 86400) return rtf.format(Math.round(sec / 3600), 'hour');
    if (abs < 86400 * 45) return rtf.format(Math.round(sec / 86400), 'day');
    return rtf.format(Math.round(sec / (86400 * 30)), 'month');
  }
  function fmtDate(v) {
    var d = toDate(v);
    if (!d) return '';
    try { return d.toLocaleDateString(LANG, { day: '2-digit', month: '2-digit', year: 'numeric' }); } catch (_) { return d.toISOString().slice(0, 10); }
  }

  // ─── Network ────────────────────────────────────────────────────────────
  function getJson(url) {
    return fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } })
      .then(function (r) { return r.json().catch(function () { return null; }).then(function (body) { return { status: r.status, body: body }; }); });
  }
  function send(method, url, body) {
    var headers = { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF-Token': CTX.csrf || '' };
    return fetch(url, { method: method, credentials: 'same-origin', headers: headers, body: body === undefined ? undefined : JSON.stringify(body) })
      .then(function (r) { return r.json().catch(function () { return null; }).then(function (b) { return { status: r.status, body: b }; }); });
  }
  function okData(res) { return !!(res && res.status === 200 && res.body && res.body.ok && res.body.data != null); }

  // ─── Small UI pieces ────────────────────────────────────────────────────
  var toastBox = null;
  var toastTimer = null;
  function toast(text, tone) {
    if (!toastBox) { toastBox = el('div', { class: 'pt-toast', role: 'status', 'aria-live': 'polite' }); doc.body.appendChild(toastBox); }
    clear(toastBox).appendChild(el('div', { class: 'pt-toast-item' + (tone === 'error' ? ' is-error' : '') }, text));
    toastBox.classList.add('is-on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastBox.classList.remove('is-on'); }, 3200);
  }
  function message(id, text) {
    var n = $(id);
    if (!n) return;
    n.textContent = text || '';
    n.hidden = !text;
  }
  function empty(text) { return el('div', { class: 'pt-empty' }, text); }

  // In-app confirmation (no window.confirm). Promise<boolean>; Escape, the
  // backdrop and "Abbrechen" answer false; focus returns to the opener.
  function portalConfirm(o) {
    return new Promise(function (resolve) {
      var prev = doc.activeElement;
      var titleId = 'pt-dlg-t-' + Date.now();
      var cancel = el('button', { type: 'button', class: 'pt-btn' }, o.cancelLabel || T('portal.cancel'));
      var ok = el('button', { type: 'button', class: 'pt-btn ' + (o.danger ? 'pt-btn-danger-solid' : 'pt-btn-primary') }, o.okLabel || T('portal.ok'));
      var box = el('div', { class: 'pt-dialog', role: o.danger ? 'alertdialog' : 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId }, [
        el('h2', { class: 'pt-h2', id: titleId }, o.title || ''),
        o.message ? el('p', { class: 'pt-dialog-text' }, o.message) : null,
        el('div', { class: 'pt-dialog-foot' }, [cancel, ok]),
      ]);
      var overlay = el('div', { class: 'pt-overlay' }, box);
      var done = false;
      function close(v) {
        if (done) return;
        done = true;
        doc.removeEventListener('keydown', onKey, true);
        overlay.remove();
        if (prev && prev.focus && doc.contains(prev)) { try { prev.focus(); } catch (_) { /* cosmetic */ } }
        resolve(v);
      }
      function onKey(e) {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(false); }
        if (e.key === 'Tab') { // keep focus inside the two buttons
          e.preventDefault();
          (doc.activeElement === ok ? cancel : ok).focus();
        }
      }
      cancel.addEventListener('click', function () { close(false); });
      ok.addEventListener('click', function () { close(true); });
      overlay.addEventListener('click', function (e) { if (e.target === overlay) close(false); });
      doc.addEventListener('keydown', onKey, true);
      doc.body.appendChild(overlay);
      (o.danger ? cancel : ok).focus();
    });
  }

  // ─── Theme ──────────────────────────────────────────────────────────────
  (function initTheme() {
    var html = doc.documentElement;
    function stored() { try { return localStorage.getItem('gc-portal-theme'); } catch (_) { return null; } }
    if (window.matchMedia) {
      window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function (e) {
        if (!stored()) html.setAttribute('data-theme', e.matches ? 'dark' : 'light');
      });
    }
    var btn = $('themeBtn');
    if (btn) btn.addEventListener('click', function () {
      var next = html.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      html.setAttribute('data-theme', next);
      try { localStorage.setItem('gc-portal-theme', next); } catch (_) { /* storage unavailable — theme just won't persist */ }
    });
  })();

  // ─── Greeting ───────────────────────────────────────────────────────────
  (function greet() {
    var h = $('pt-greeting');
    if (!h || !CTX.person || !CTX.firstName) return;
    var hour = new Date().getHours();
    var key = hour < 11 ? 'portal.greet.morning' : (hour < 18 ? 'portal.greet.day' : 'portal.greet.evening');
    h.textContent = T(key, { name: CTX.firstName });
  })();

  // ─── Tabs ───────────────────────────────────────────────────────────────
  var tabList = doc.querySelector('.pt-tablist');
  function tabs() { return Array.prototype.slice.call(doc.querySelectorAll('.pt-tab')).filter(function (t) { return !t.hidden; }); }
  // Pages without a tab of their own (data-extra: #mitteilungen,
  // #benachrichtigungen) are addressed the same way; no tab is selected then.
  function extraPanels() { return Array.prototype.slice.call(doc.querySelectorAll('.pt-panel[data-extra]')).filter(function (p) { return !p.hasAttribute('data-off'); }); }
  function isExtra(id) { return extraPanels().some(function (p) { return p.getAttribute('data-panel') === id; }); }
  function validTab(id) { return tabs().some(function (t) { return t.getAttribute('data-tab') === id; }) || isExtra(id); }
  var panelListeners = [];
  function onPanel(fn) { panelListeners.push(fn); }
  // "#plg-<id>" of a plugin without a tab of its own (links from its
  // notifications): the GateControl tab holding its first visible section.
  function pluginSection(id) {
    if (!/^plg-[a-z0-9]+(-[a-z0-9]+)*$/.test(id) || validTab(id)) return null;
    var secs = doc.querySelectorAll('.pt-plugin-section[data-plugin]');
    for (var i = 0; i < secs.length; i++) {
      if (secs[i].hidden || 'plg-' + secs[i].getAttribute('data-plugin') !== id) continue;
      var panel = secs[i].closest('.pt-panel');
      if (panel && validTab(panel.getAttribute('data-panel'))) return { tab: panel.getAttribute('data-panel'), el: secs[i] };
    }
    return null;
  }
  function activate(id, opts) {
    var o = opts || {};
    var ps = pluginSection(id);
    if (ps) id = ps.tab;
    if (!validTab(id)) id = 'start';
    var extra = isExtra(id);
    var list = tabs();
    list.forEach(function (t, i) {
      var on = t.getAttribute('data-tab') === id;
      t.setAttribute('aria-selected', on ? 'true' : 'false');
      // keep one tab reachable with the keyboard while a page without a tab is open
      t.setAttribute('tabindex', on || (extra && i === 0) ? '0' : '-1');
      if (on && t.scrollIntoView && tabList && tabList.scrollWidth > tabList.clientWidth) {
        try { t.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (_) { /* old browsers */ }
      }
      if (on && o.focus) t.focus();
    });
    doc.querySelectorAll('.pt-panel').forEach(function (p) { p.hidden = p.getAttribute('data-panel') !== id; });
    panelListeners.forEach(function (fn) { try { fn(id); } catch (_) { /* a page's own problem */ } });
    if (o.push && location.hash !== '#' + id) {
      try { history.pushState(null, '', '#' + id); } catch (_) { location.hash = id; }
    }
    if (o.scroll) window.scrollTo(0, 0);
    if (ps && ps.el.scrollIntoView) { try { ps.el.scrollIntoView({ block: 'start' }); } catch (_) { /* old browsers */ } }
    // Redraw the traffic chart once its tab is visible (fixed id, no lookup by name).
    if (id === 'netzwerk' && traffic) renderTraffic();
  }
  if (tabList) {
    tabList.addEventListener('click', function (e) {
      var t = e.target.closest('.pt-tab');
      if (!t) return;
      e.preventDefault();
      activate(t.getAttribute('data-tab'), { push: true });
    });
    tabList.addEventListener('keydown', function (e) {
      var list = tabs();
      var i = list.indexOf(doc.activeElement);
      if (i < 0) return;
      var next = null;
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = list[(i + 1) % list.length];
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = list[(i - 1 + list.length) % list.length];
      else if (e.key === 'Home') next = list[0];
      else if (e.key === 'End') next = list[list.length - 1];
      if (!next) return;
      e.preventDefault();
      activate(next.getAttribute('data-tab'), { focus: true, push: true });
    });
  }
  doc.addEventListener('click', function (e) {
    var a = e.target.closest('[data-goto]');
    if (!a) return;
    e.preventDefault();
    var id = a.getAttribute('data-goto');
    activate(id, { push: true, scroll: true });
    var panel = $('panel-' + id);
    if (panel && !panel.hidden) panel.focus({ preventScroll: true });
    // a plugin section inside the tab (Start tiles, search results)
    var sec = a.getAttribute('data-section') ? $(a.getAttribute('data-section')) : null;
    if (sec && sec.scrollIntoView && panel && !panel.hidden) { try { sec.scrollIntoView({ block: 'start', behavior: noMotion ? 'auto' : 'smooth' }); } catch (_) { /* old browsers */ } }
  });
  window.addEventListener('popstate', function () { activate(location.hash.slice(1)); });
  window.addEventListener('hashchange', function () { activate(location.hash.slice(1)); });

  // Hide an area that has nothing to show: its start card(s), tab and panel.
  function hideArea(area, tab) {
    doc.querySelectorAll('[data-area="' + area + '"]').forEach(function (c) { c.hidden = true; });
    if (!tab) return;
    var t = $('tab-' + tab);
    var p = $('panel-' + tab);
    if (t) t.hidden = true;
    if (p) p.hidden = true;
    if (location.hash.slice(1) === tab) activate('start');
  }

  // ═══ Device + traffic (status strip, Netzwerk) ════════════════════════
  var traffic = null;
  var trafficRange = '7d';
  var netState = { device: TABS.device ? 'pending' : 'off', traffic: TABS.traffic ? 'pending' : 'off' };
  function netSettled(part, ok) {
    netState[part] = ok ? 'ok' : 'none';
    var keys = Object.keys(netState);
    if (keys.some(function (k) { return netState[k] === 'pending'; })) return;
    if (!keys.some(function (k) { return netState[k] === 'ok'; })) hideArea('net', 'netzwerk');
  }

  function loadDevice() {
    if (!TABS.device) return;
    getJson('/api/v1/portal/device').then(function (res) {
      if (!okData(res)) { hideArea('device'); netSettled('device', false); return; }
      var d = res.body.data;
      var ip = String(d.allowed_ips || '').split(',')[0].split('/')[0];
      var strip = $('pt-strip-state');
      if (strip) strip.classList.toggle('is-off', !d.isOnline);
      setText('pt-strip-state-text', d.isOnline ? T('portal.strip.active') : T('portal.strip.inactive'));
      setText('pt-strip-device', d.name || '');
      setText('pt-strip-ip', ip || '–');
      setText('pt-strip-hs', rel(d.latestHandshake));
      var st = $('pt-d-status');
      if (st) { st.textContent = d.isOnline ? T('portal.device.online') : T('portal.device.offline'); st.setAttribute('data-tone', d.isOnline ? 'good' : 'muted'); }
      setText('pt-d-ip', ip || '–');
      setText('pt-d-dns', d.dns || '–');
      setText('pt-d-hs', rel(d.latestHandshake));
      setText('pt-d-xfer', '↓ ' + fmtBytes(d.transferRx) + ' · ↑ ' + fmtBytes(d.transferTx));
      netSettled('device', true);
    }).catch(function () { netSettled('device', false); });
  }

  var weekday = null;
  try { weekday = new Intl.DateTimeFormat(LANG, { weekday: 'short' }); } catch (_) { weekday = null; }
  function bucketLabel(iso, range, i) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(i + 1);
    if (range === '24h') return String(d.getHours()).padStart(2, '0');
    if (range === '30d') return d.toLocaleDateString(LANG, { day: '2-digit', month: '2-digit' });
    return weekday ? weekday.format(d) : String(i + 1);
  }
  function renderBars(host, series, opts) {
    if (!host) return;
    clear(host);
    var o = opts || {};
    var max = Math.max.apply(null, series.map(function (b) { return o.split ? Math.max(b.rx || 0, b.tx || 0) : (b.rx || 0) + (b.tx || 0); }).concat([1]));
    series.forEach(function (b, i) {
      var col = el('div', { class: 'pt-bar-col' });
      if (o.split) {
        var rx = el('span', { class: 'pt-bar is-rx' });
        var tx = el('span', { class: 'pt-bar is-tx' });
        rx.style.setProperty('--h', Math.max(2, Math.round((b.rx || 0) / max * 100)) + '%');
        tx.style.setProperty('--h', Math.max(2, Math.round((b.tx || 0) / max * 100)) + '%');
        col.appendChild(el('div', { class: 'pt-bar-pair' }, [rx, tx]));
      } else {
        var bar = el('span', { class: 'pt-bar' });
        bar.style.setProperty('--h', Math.max(3, Math.round(((b.rx || 0) + (b.tx || 0)) / max * 100)) + '%');
        col.appendChild(bar);
      }
      if (o.labels) col.appendChild(el('span', { class: 'pt-bar-label' }, o.labels(b, i)));
      host.appendChild(col);
    });
    if (!noMotion) host.classList.add('is-anim');
  }
  function renderTraffic() {
    if (!traffic || !traffic.series) return;
    var series = traffic.series[trafficRange] || [];
    renderBars($('pt-chart'), series, { split: true, labels: function (b, i) { return bucketLabel(b.t, trafficRange, i); } });
    var total = series.reduce(function (s, b) { return s + (b.rx || 0) + (b.tx || 0); }, 0);
    var days = trafficRange === '24h' ? 1 : (trafficRange === '7d' ? 7 : 30);
    var peakIdx = -1;
    var peakVal = -1;
    series.forEach(function (b, i) { var v = (b.rx || 0) + (b.tx || 0); if (v > peakVal) { peakVal = v; peakIdx = i; } });
    setText('pt-t-total', fmtBytes(total));
    setText('pt-t-avg', fmtBytes(Math.round(total / days)));
    setText('pt-t-peak', peakIdx >= 0 && peakVal > 0 ? fmtBytes(peakVal) + ' (' + bucketLabel(series[peakIdx].t, trafficRange, peakIdx) + ')' : '–');
    setText('pt-chart-sr', T('portal.traffic.sr', { total: fmtBytes(total) }));
    var seg = $('pt-traffic-seg');
    if (seg) seg.querySelectorAll('button').forEach(function (b) { b.setAttribute('aria-pressed', b.getAttribute('data-range') === trafficRange ? 'true' : 'false'); });
  }
  function loadTraffic() {
    if (!TABS.traffic) return;
    var seg = $('pt-traffic-seg');
    if (seg) {
      seg.addEventListener('click', function (e) {
        var b = e.target.closest('button[data-range]');
        if (!b) return;
        trafficRange = b.getAttribute('data-range');
        renderTraffic();
      });
    }
    getJson('/api/v1/portal/traffic').then(function (res) {
      if (!okData(res)) {
        hideArea('traffic');
        var bars = $('pt-start-bars');
        if (bars && bars.parentNode) bars.parentNode.hidden = true;
        netSettled('traffic', false);
        return;
      }
      traffic = res.body.data;
      renderTraffic();
      var week = (traffic.series && traffic.series['7d']) || [];
      renderBars($('pt-start-bars'), week, {});
      var axis = clear($('pt-start-bars-axis'));
      if (axis && week.length) {
        axis.appendChild(el('span', null, bucketLabel(week[0].t, '7d', 0)));
        axis.appendChild(el('span', null, bucketLabel(week[week.length - 1].t, '7d', week.length - 1)));
      }
      var weekTotal = week.reduce(function (s, b) { return s + (b.rx || 0) + (b.tx || 0); }, 0);
      setText('pt-start-bars-sr', T('portal.traffic.sr', { total: fmtBytes(weekTotal) }));
      if (traffic.last24h) {
        setText('pt-strip-today', '↓ ' + fmtBytes(traffic.last24h.rx) + ' · ↑ ' + fmtBytes(traffic.last24h.tx));
        show($('pt-strip-today-wrap'), true);
      }
      netSettled('traffic', true);
    }).catch(function () { netSettled('traffic', false); });
  }

  // ═══ Services ═══════════════════════════════════════════════════════════
  var services = [];
  var PALETTE = 5;
  var RECENT_KEY = 'gc-portal-recent';
  function recentIds() {
    try { var v = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); return Array.isArray(v) ? v.slice(0, 10) : []; } catch (_) { return []; }
  }
  function remember(id) {
    try {
      var list = recentIds().filter(function (x) { return x !== id; });
      list.unshift(id);
      localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 10)));
    } catch (_) { /* storage unavailable */ }
  }
  function letter(name) { return (Array.from(String(name || '?').trim())[0] || '?').toUpperCase(); }
  function validHost(h) { return /^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(String(h || '')); }
  function serviceTile(s, idx, large) {
    var badge = el('span', { class: 'pt-badge pt-badge-c' + (idx % PALETTE) + (large ? ' is-lg' : ''), 'aria-hidden': 'true' }, letter(s.name));
    var text = el('span', { class: 'pt-tile-text' }, [
      el('b', { class: 'pt-tile-name' }, s.name),
      el('span', { class: 'pt-tile-host' }, s.domain),
      large ? el('span', { class: 'pt-tile-state' }, T('portal.services.web')) : null,
    ]);
    var href = validHost(s.domain) ? 'https://' + s.domain : '#';
    return el('a', { class: large ? 'pt-svc' : 'pt-tile', href: href, target: '_blank', rel: 'noopener noreferrer',
      on: { click: function () { remember('http:' + s.id); } } }, [badge, text]);
  }
  function copyText(text, btn) {
    var done = function () {
      var old = btn.textContent;
      btn.textContent = T('portal.services.copied');
      setTimeout(function () { btn.textContent = old; }, 1800);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, function () { toast(text); });
    else toast(text);
  }
  function renderServices() {
    var http = services;
    var grid = $('pt-services');
    if (grid) {
      clear(grid);
      if (!http.length) grid.appendChild(empty(T('portal.services.none')));
      http.forEach(function (s, i) { grid.appendChild(serviceTile(s, i, true)); });
    }
    var start = $('pt-start-services');
    if (start) {
      clear(start);
      var rec = recentIds();
      var rank = function (s) { var i = rec.indexOf('http:' + s.id); return i < 0 ? 99 : i; };
      var byRecent = http.slice().sort(function (a, b) { return rank(a) - rank(b); });
      show($('pt-services-sub'), http.some(function (s) { return rank(s) < 99; }));
      byRecent.slice(0, 5).forEach(function (s) { start.appendChild(serviceTile(s, http.indexOf(s), false)); });
    }
    setText('pt-services-all', services.length === 1 ? T('portal.services.all_one') : T('portal.services.all', { count: services.length }));
  }
  function loadServices() {
    if (!TABS.services) return;
    getJson('/api/v1/portal/services').then(function (res) {
      if (!okData(res) || !Array.isArray(res.body.data) || !res.body.data.length) { hideArea('services', 'dienste'); return; }
      services = res.body.data;
      renderServices();
    }).catch(function () { hideArea('services', 'dienste'); });
  }

  // ═══ Meine Geräte ═══════════════════════════════════════════════════════
  var devices = [];
  function platformText(p) {
    if (!p || !p.platform) return '';
    var pl = String(p.platform).toLowerCase();
    var name = pl === 'android-tv' ? T('portal.devices.tv') : pl === 'android' ? T('portal.devices.android') : (/^win/.test(pl) ? T('portal.devices.windows') : String(p.platform));
    return name + (p.client_version ? ' ' + p.client_version : '');
  }
  function deviceMeta(d) {
    var p = d.peer;
    var parts = [];
    var plat = platformText(p);
    if (plat) parts.push(plat);
    if (p && p.online) parts.push(T('portal.devices.connected', { when: rel(p.last_handshake) }));
    else if (d.last_used_at) parts.push(T('portal.devices.last_seen', { when: rel(d.last_used_at) }));
    if (d.expires_at) parts.push(T('portal.devices.expires', { date: fmtDate(d.expires_at) }));
    return parts.join(' · ');
  }
  function lockDevice(d) {
    // Sensitive: locking an own device asks first.
    portalConfirm({ title: T('portal.devices.lock_title', { name: d.name }), message: T('portal.devices.lock_text') + (d.this_device ? ' ' + T('portal.devices.lock_own') : '') + ' ' + T('portal.devices.lock_browser'), okLabel: T('portal.devices.lock_ok'), danger: true })
      .then(function (ok) {
        if (!ok) return;
        send('DELETE', '/api/v1/portal/me/devices/' + Number(d.id)).then(function (res) {
          if (res.body && res.body.ok) { toast(res.body.vpn_pending ? T('portal.devices.vpn_pending') : T('portal.devices.locked', { name: d.name }), res.body.vpn_pending ? 'error' : undefined); loadDevices(); return; }
          toast(T('portal.devices.lock_failed'), 'error');
        }).catch(function () { toast(T('portal.devices.lock_failed'), 'error'); });
      });
  }
  function renderDevices() {
    var list = $('pt-devices');
    if (list) {
      clear(list);
      if (!devices.length) list.appendChild(el('li', { class: 'pt-empty' }, T('portal.devices.none')));
      devices.forEach(function (d) {
        var on = !!(d.peer && d.peer.online);
        list.appendChild(el('li', { class: 'pt-dev', 'data-id': String(d.id) }, [
          el('span', { class: 'pt-dot' + (on ? '' : ' is-off'), 'aria-hidden': 'true' }),
          el('div', { class: 'pt-grow' }, [
            el('div', null, [el('b', null, d.name), el('span', { class: 'pt-small pt-muted' }, ' · ' + (on ? T('portal.devices.online') : T('portal.devices.offline')))]),
            el('div', { class: 'pt-small pt-muted' }, deviceMeta(d)),
          ]),
          el('span', { class: 'pt-small pt-muted pt-dev-usage' }, d.usage === 'multi' ? T('portal.devices.usage_multi') : T('portal.devices.usage_single')),
          el('button', { type: 'button', class: 'pt-btn pt-btn-sm pt-btn-danger', 'data-act': 'lock', on: { click: function () { lockDevice(d); } } }, T('portal.devices.lock')),
        ]));
      });
    }
    var mini = $('pt-start-devices');
    if (mini) {
      clear(mini);
      if (!devices.length) mini.appendChild(el('li', { class: 'pt-empty' }, T('portal.devices.none')));
      devices.slice(0, 4).forEach(function (d) {
        var on = !!(d.peer && d.peer.online);
        mini.appendChild(el('li', { class: 'pt-dev' }, [el('span', { class: 'pt-dot' + (on ? '' : ' is-off'), 'aria-hidden': 'true' }), el('b', { class: 'pt-grow' }, d.name),
          el('span', { class: 'pt-small pt-muted' }, on ? T('portal.devices.online') : T('portal.devices.offline'))]));
      });
    }
  }
  function loadDevices() {
    if (!TABS.devices) return;
    getJson('/api/v1/portal/me/devices').then(function (res) {
      if (!res.body || !res.body.ok) { hideArea('devices', 'geraete'); return; }
      devices = res.body.devices || [];
      var canEnroll = !!res.body.can_enroll;
      show($('pt-enroll'), canEnroll);
      setText('pt-devices-foot', canEnroll ? T('portal.devices.lost_self') : T('portal.devices.lost_admin'));
      renderDevices();
    }).catch(function () { hideArea('devices', 'geraete'); });
  }
  (function wireEnroll() {
    var btn = $('pt-enroll');
    if (!btn) return;
    btn.addEventListener('click', function () {
      var prev = doc.activeElement;
      var titleId = 'pt-enroll-t';
      var err = el('div', { class: 'pt-alert', role: 'alert', hidden: true });
      var codeBox = el('div', { class: 'pt-code', hidden: true });
      var create = el('button', { type: 'button', class: 'pt-btn pt-btn-primary' }, T('portal.devices.enroll_create'));
      var closeBtn = el('button', { type: 'button', class: 'pt-btn' }, T('portal.close'));
      var timer = null;
      // GateControl TV: the code the TV shows couples it to this account (POST me/pair/approve)
      var tvCode = el('input', { type: 'text', class: 'pt-grp-input', id: 'pt-tv-code', autocomplete: 'off', autocapitalize: 'characters', maxlength: '9', placeholder: 'ABCD-EFGH' });
      var tvName = el('input', { type: 'text', class: 'pt-grp-input', id: 'pt-tv-name', autocomplete: 'off', maxlength: '50', placeholder: T('portal.devices.tv_name_ph') });
      var tvBtn = el('button', { type: 'button', class: 'pt-btn' }, T('portal.devices.tv_pair'));
      var tvMsg = el('div', { class: 'pt-small', role: 'status', 'aria-live': 'polite' });
      var tvBox = el('div', { class: 'pt-tv-pair' }, [
        el('b', null, T('portal.devices.tv_title')),
        el('p', { class: 'pt-small pt-muted' }, T('portal.devices.tv_text')),
        el('label', { class: 'pt-field-label' }, [T('portal.devices.tv_code'), tvCode]),
        el('label', { class: 'pt-field-label' }, [T('portal.devices.tv_name'), tvName]),
        el('div', { class: 'pt-dialog-foot' }, [tvBtn]), tvMsg,
      ]);
      var box = el('div', { class: 'pt-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId }, [
        el('h2', { class: 'pt-h2', id: titleId }, T('portal.devices.new')),
        el('p', { class: 'pt-dialog-text' }, T('portal.devices.enroll_text')),
        codeBox, err,
        el('div', { class: 'pt-dialog-foot' }, [closeBtn, create]),
        tvBox,
      ]);
      tvBtn.addEventListener('click', function () {
        if (!tvCode.value.trim()) { tvCode.focus(); return; }
        tvBtn.disabled = true;
        tvMsg.textContent = '';
        send('POST', '/api/v1/portal/me/pair/approve', { code: tvCode.value, name: tvName.value || undefined }).then(function (res) {
          tvBtn.disabled = false;
          var b = res.body || {};
          if (res.status === 200 && b.ok) {
            tvMsg.textContent = T('portal.devices.tv_ok', { name: b.name || '' });
            tvCode.value = '';
            return;
          }
          tvMsg.textContent = b.error === 'locked' ? T('portal.devices.tv_locked') : b.error === 'invalid_code' ? T('portal.devices.tv_wrong') : T('portal.devices.tv_failed');
        }).catch(function () { tvBtn.disabled = false; tvMsg.textContent = T('portal.devices.tv_failed'); });
      });
      var overlay = el('div', { class: 'pt-overlay' }, box);
      function close() {
        if (timer) clearInterval(timer);
        doc.removeEventListener('keydown', onKey, true);
        overlay.remove();
        if (prev && prev.focus) prev.focus();
      }
      function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); close(); } }
      closeBtn.addEventListener('click', close);
      overlay.addEventListener('click', function (e) { if (e.target === overlay) close(); });
      doc.addEventListener('keydown', onKey, true);
      create.addEventListener('click', function () {
        create.disabled = true;
        err.hidden = true;
        send('POST', '/api/v1/portal/me/enrollment', {}).then(function (res) {
          create.disabled = false;
          var b = res.body || {};
          if (res.status !== 201 || !b.ok) { err.textContent = T('portal.devices.enroll_failed'); err.hidden = false; return; }
          clear(codeBox);
          var count = el('div', { class: 'pt-small pt-muted', 'aria-live': 'polite' });
          codeBox.appendChild(el('img', { class: 'pt-qr', src: b.qr, alt: T('portal.devices.qr'), width: '200', height: '200' }));
          codeBox.appendChild(el('div', { class: 'pt-code-value' }, String(b.code || '')));
          codeBox.appendChild(count);
          codeBox.appendChild(el('p', { class: 'pt-small pt-muted' }, T('portal.devices.enroll_help')));
          // Linux (Fernzugriff stage 4): the agent takes the same code on the command line
          if (b.url) {
            codeBox.appendChild(el('p', { class: 'pt-small pt-code-linux' }, [el('b', null, T('portal.devices.linux_enroll')), ' ', T('portal.devices.linux_enroll_text')]));
            codeBox.appendChild(el('code', { class: 'pt-code-cmd' }, 'sudo gatecontrol-agent enroll ' + b.url + ' ' + String(b.code || '')));
          }
          codeBox.hidden = false;
          create.textContent = T('portal.devices.enroll_again');
          if (timer) clearInterval(timer);
          var tick = function () {
            var left = Math.max(0, Math.floor((Number(b.expiresAt) - Date.now()) / 1000));
            count.textContent = left ? T('portal.devices.valid', { time: Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0') }) : T('portal.devices.expired');
            if (!left && timer) { clearInterval(timer); timer = null; }
          };
          tick();
          timer = setInterval(tick, 1000);
          loadDevices();
        }).catch(function () { create.disabled = false; err.textContent = T('portal.devices.enroll_failed'); err.hidden = false; });
      });
      doc.body.appendChild(overlay);
      create.focus();
    });
  })();

  // ═══ Plugins: Start tiles (declarative data, rendered here) ═════════════
  // GET /api/v1/portal/plugins/start → [{ title, value, unit, state, icon, goto, anchor }]
  // goto = the portal tab (zuhause, fahrzeug, plg-<id>), anchor = the plugin's section in it.
  // Since 1.197.0 a tile may also bring qrImage (a PNG data URL drawn by the server),
  // secret { label, value } (hidden until "Anzeigen") and until (ISO): such a tile is a
  // card of its own with a countdown, dropped when its time is up.
  // Since 1.198.0 the open Start tab asks for its tiles again by itself — there is no live
  // channel for the Start tab (the plugin event streams belong to plugin frames): every
  // minute while the page is visible and Start is the open tab, and at once when the page
  // or the Start tab comes back into view (at most once per TILE_MIN_GAP_MS). A hidden
  // page or another tab asks nothing; never two requests at a time. An unchanged answer
  // keeps the DOM. A new share or one that ended shows within a minute.
  var TILE_STATES = ['on', 'off', 'good', 'warn', 'crit'];
  var TILE_REFRESH_MS = 60000;
  var TILE_MIN_GAP_MS = 15000;
  var tileTimer = null;
  var tileBusy = false;
  var tileAt = 0;
  var tileClock = null;
  var lastTiles = null;
  function tileLeft(ms) {
    var s = Math.max(0, Math.floor(ms / 1000));
    if (s < 3600) return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
    if (s < 2 * 86400) return T('portal.tile.hours', { h: Math.floor(s / 3600), m: String(Math.floor((s % 3600) / 60)).padStart(2, '0') });
    return T('portal.tile.days', { d: Math.floor(s / 86400) });
  }
  function pluginTile(t) {
    var tone = TILE_STATES.indexOf(t.state) >= 0 ? t.state : null;
    var value = t.value == null ? '' : String(t.value) + (t.unit ? ' ' + t.unit : '');
    var rich = typeof t.qrImage === 'string' || (t.secret && typeof t.secret === 'object') || typeof t.until === 'string';
    if (!rich) {
      return el('a', { class: 'pt-plg-tile', href: '#' + t.goto, 'data-goto': t.goto, 'data-section': t.anchor || null, 'data-tone': tone }, [
        t.icon ? icon(t.icon, 16) : null,
        el('span', { class: 'pt-plg-tile-t' }, t.title),
        value ? el('b', null, value) : null,
      ]);
    }
    var until = typeof t.until === 'string' ? Date.parse(t.until) : NaN;
    var left = isFinite(until) ? el('span', { class: 'pt-plg-qr-left pt-small pt-muted', 'aria-live': 'off' }) : null;
    var secret = null;
    if (t.secret && typeof t.secret.value === 'string' && t.secret.value) {
      var shown = false;
      var val = el('code', { class: 'pt-plg-qr-secret' }, '••••••••');
      var toggle = el('button', { type: 'button', class: 'pt-btn pt-btn-sm', 'aria-pressed': 'false' }, T('portal.tile.show'));
      toggle.addEventListener('click', function () {
        shown = !shown;
        val.textContent = shown ? t.secret.value : '••••••••';
        toggle.textContent = T(shown ? 'portal.tile.hide' : 'portal.tile.show');
        toggle.setAttribute('aria-pressed', shown ? 'true' : 'false');
      });
      secret = el('div', { class: 'pt-plg-qr-row' }, [el('span', { class: 'pt-small pt-muted' }, String(t.secret.label || '')), val, toggle]);
    }
    var card = el('div', { class: 'pt-plg-qr', 'data-tone': tone }, [
      el('a', { class: 'pt-plg-qr-head', href: '#' + t.goto, 'data-goto': t.goto, 'data-section': t.anchor || null }, [
        t.icon ? icon(t.icon, 16) : null,
        el('span', { class: 'pt-plg-tile-t' }, t.title),
        value ? el('b', null, value) : null,
      ]),
      typeof t.qrImage === 'string' ? el('img', { class: 'pt-plg-qr-img', src: t.qrImage, alt: T('portal.tile.qr', { title: t.title }), width: '200', height: '200' }) : null,
      secret,
      left,
    ]);
    if (left) { card._until = until; card._left = left; }
    return card;
  }
  /** Countdown of timed tiles; a tile whose time is up goes (and its card when it was the last one). */
  function tickTiles() {
    var cards = doc.querySelectorAll('.pt-plg-qr');
    var timed = 0;
    for (var i = 0; i < cards.length; i++) {
      var c = cards[i];
      if (!c._left) continue;
      var ms = c._until - Date.now();
      if (ms <= 0) {
        var box = c.parentNode;
        c.remove();
        if (box && !box.children.length) {
          box.hidden = true;
          var card = $(box.id.replace('pt-start-tiles-', 'pt-start-card-'));
          if (card) card.hidden = true;
        }
        continue;
      }
      timed++;
      c._left.textContent = T('portal.tile.left', { time: tileLeft(ms) });
    }
    if (!timed && tileClock) { clearInterval(tileClock); tileClock = null; }
  }
  /** Is the Start tab what the person sees right now? */
  function startShown() {
    var p = $('panel-start');
    return !doc.hidden && !!p && !p.hidden;
  }
  /** The next round in a minute; it only asks when Start is in view (else it waits for it). */
  function scheduleTiles() {
    clearTimeout(tileTimer);
    tileTimer = setTimeout(function () {
      tileTimer = null;
      if (startShown()) loadPluginStart();
    }, TILE_REFRESH_MS);
  }
  /** Start came into view (page visible again, focus, the tab opened): ask now unless just asked. */
  function tilesBack() {
    if (!TABS.plugins || !startShown()) return;
    if (Date.now() - tileAt < TILE_MIN_GAP_MS) { if (!tileTimer && !tileBusy) scheduleTiles(); return; }
    loadPluginStart();
  }
  function loadPluginStart() {
    if (!TABS.plugins || tileBusy) return;
    clearTimeout(tileTimer);
    tileTimer = null;
    tileBusy = true;
    tileAt = Date.now();
    getJson('/api/v1/portal/plugins/start').then(function (res) {
      var list = res && res.status === 200 && res.body && Array.isArray(res.body.tiles) ? res.body.tiles : [];
      var same = JSON.stringify(list) === lastTiles; // unchanged: keep the DOM (a password shown stays shown)
      lastTiles = JSON.stringify(list);
      var by = {};
      list.forEach(function (t) {
        if (!t || typeof t.goto !== 'string' || !/^[a-z0-9-]{1,80}$/.test(t.goto)) return;
        (by[t.goto] = by[t.goto] || []).push(t);
      });
      if (!same) {
        // a card that had tiles before and has none now (a refresh) is hidden again
        var boxes = doc.querySelectorAll('.pt-plg-tiles');
        for (var i = 0; i < boxes.length; i++) {
          var gone = boxes[i].id.replace('pt-start-tiles-', '');
          if (by[gone] || !boxes[i].children.length) continue;
          clear(boxes[i]);
          boxes[i].hidden = true;
          var old = $('pt-start-card-' + gone);
          if (old) old.hidden = true;
        }
        Object.keys(by).forEach(function (goto) {
          var box = $('pt-start-tiles-' + goto);
          if (!box) return;
          clear(box);
          by[goto].forEach(function (t) { box.appendChild(pluginTile(t)); });
          box.hidden = false;
          var card = $('pt-start-card-' + goto);
          if (card) card.hidden = false;
        });
      }
      tickTiles();
      if (!tileClock && doc.querySelector('.pt-plg-qr')) tileClock = setInterval(tickTiles, 1000);
    }).catch(function () { /* tiles are optional */ }).then(function () {
      tileBusy = false;
      scheduleTiles();
    });
  }
  doc.addEventListener('visibilitychange', function () { if (!doc.hidden) tilesBack(); });
  window.addEventListener('focus', tilesBack);
  onPanel(function (id) { if (id === 'start') tilesBack(); });

  // ═══ Search (start) ═════════════════════════════════════════════════════
  (function wireSearch() {
    var input = $('pt-search');
    var box = $('pt-results');
    if (!input || !box) return;
    function hit(label, sub, href, goto, extra) {
      return el('a', { class: 'pt-result', href: href, 'data-goto': goto || null, target: goto ? null : '_blank', rel: goto ? null : 'noopener noreferrer',
        on: extra ? { click: extra } : null }, [el('b', null, label), el('span', { class: 'pt-small pt-muted' }, sub)]);
    }
    // Plugins answer through the server (each with a timeout); results come after the local ones.
    var pluginTimer = null;
    var pluginSeq = 0;
    function pluginSearch(raw, hits) {
      clearTimeout(pluginTimer);
      var seq = ++pluginSeq;
      if (!TABS.plugins || raw.length < 2) return;
      pluginTimer = setTimeout(function () {
        getJson('/api/v1/portal/plugins/search?q=' + encodeURIComponent(raw)).then(function (res) {
          if (seq !== pluginSeq) return; // the query changed meanwhile
          var list = res && res.status === 200 && res.body && Array.isArray(res.body.results) ? res.body.results : [];
          var add = [];
          list.forEach(function (r) {
            if (!r || typeof r.goto !== 'string' || !/^[a-z0-9-]{1,80}$/.test(r.goto)) return;
            add.push(el('a', { class: 'pt-result', href: '#' + r.goto, 'data-goto': r.goto, 'data-section': r.anchor || null },
              [el('b', null, r.title), el('span', { class: 'pt-small pt-muted' }, r.subtitle || '')]));
          });
          if (!add.length) return;
          if (!hits) clear(box);
          add.slice(0, 12).forEach(function (h) { box.appendChild(h); });
          box.hidden = false;
        }).catch(function () { /* search of plugins is optional */ });
      }, 250);
    }
    function run() {
      var raw = input.value.trim();
      var q = raw.toLowerCase();
      clear(box);
      if (!q) { box.hidden = true; pluginSearch(''); return; }
      var hits = [];
      var match = function (s) { return String(s || '').toLowerCase().indexOf(q) >= 0; };
      services.forEach(function (s) {
        if (!match(s.name) && !match(s.domain) && !match(s.host)) return;
        hits.push(hit(s.name, s.domain, validHost(s.domain) ? 'https://' + s.domain : '#', null, function () { remember('http:' + s.id); }));
      });
      devices.forEach(function (d) { if (match(d.name)) hits.push(hit(d.name, T('portal.tab.devices'), '#geraete', 'geraete')); });
      var found = hits.length;
      if (!hits.length) hits.push(empty(T('portal.search_none')));
      hits.slice(0, 12).forEach(function (h) { box.appendChild(h); });
      box.hidden = false;
      pluginSearch(raw, found);
    }
    input.addEventListener('input', run);
    input.addEventListener('keydown', function (e) { if (e.key === 'Escape') { input.value = ''; run(); } });
  })();

  // ═══ Notifications: bell, Mitteilungen, Meine Benachrichtigungen ════════
  // docs/feature-notification-center.md "Portal". Data: /api/v1/portal/me/notify/*
  //   GET prefs → { topics:[{id,label,enabled,locked,email}], quiet_from, quiet_to, tz,
  //                 critical_bypass, devices:[{token_id,name,state,queued}], email_to, email_ready }
  //                 (email: the e-mail channel of a plugin topic, null for the others — 1.225.0)
  //   PUT prefs (partial), GET inbox?limit&before → { items, unread },
  //   POST read { ids } | { all:true }, POST test { token_id? }.
  // Live: the bell polls the inbox every POLL_MS while the page is visible
  // (and once when it becomes visible again) — no stream from the portal.
  var NOTIFY_API = '/api/v1/portal/me/notify';
  var POLL_MS = 60000;
  var PAGE = 30;
  var RECENT = 5;
  var nf = { prefs: null, prefsReq: null, items: [], recent: [], unread: 0, more: false, loaded: false, failed: false, lastPoll: 0, timer: null, known: false, announced: null };
  var TOPIC_ICON = {
    security: 'M12 2l8 4v6c0 5-3.5 8.5-8 10-4.5-1.5-8-5-8-10V6z',
    devices: 'M8 2h8a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zM11 18h2',
    services: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 2',
    system: 'M4 4h16v6H4zM4 14h16v6H4zM8 7h.01M8 17h.01',
    admin_notice: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z',
    plugin: 'M10 3h4v3a2 2 0 1 0 4 0V3h3v7h-3a2 2 0 1 0 0 4h3v7h-7v-3a2 2 0 1 0-4 0v3H3v-7h3a2 2 0 1 0 0-4H3V3z',
  };
  function plural(base, n) { return T(base + (n === 1 ? '_one' : '_other'), { count: n }); }
  function browserTz() { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (_) { return ''; } }
  function isObj(v) { return v != null && typeof v === 'object' && !Array.isArray(v); }
  function panelOpen(id) { var p = $('panel-' + id); return !!(p && !p.hidden); }
  function topicLabel(id) {
    var list = nf.prefs && Array.isArray(nf.prefs.topics) ? nf.prefs.topics : [];
    for (var i = 0; i < list.length; i++) if (list[i] && list[i].id === id) return String(list[i].label || '');
    return '';
  }

  // ── Bell ──
  function setUnread(n) {
    nf.unread = Math.max(0, Number(n) || 0);
    var bell = $('pt-bell');
    if (bell) {
      var label = nf.unread ? T('portal.notify.unread_label', { count: nf.unread }) : T('portal.notify.inbox');
      bell.setAttribute('aria-label', label);
      bell.setAttribute('title', label);
      bell.classList.toggle('has-unread', nf.unread > 0);
    }
    var c = $('pt-bell-count');
    if (c) { c.textContent = nf.unread > 99 ? '99+' : String(nf.unread); c.hidden = !nf.unread; }
    var all = $('pt-inbox-readall');
    if (all) all.disabled = !nf.unread;
    show($('pt-np-readall'), nf.unread > 0);
  }

  // ── Inbox items ──
  function factsList(it) {
    var facts = isObj(it.data) && Array.isArray(it.data.facts) ? it.data.facts.filter(function (f) { return isObj(f) && f.label != null && f.value != null; }) : [];
    if (!facts.length) return null;
    var dl = el('dl', { class: 'pt-facts' });
    facts.slice(0, 6).forEach(function (f) { dl.appendChild(el('dt', null, String(f.label))); dl.appendChild(el('dd', null, String(f.value))); });
    return dl;
  }
  function inboxItem(it, mini) {
    var unread = it.state !== 'read';
    var label = topicLabel(it.topic);
    var prio = it.priority === 'critical' || it.priority === 'high'
      ? el('span', { class: 'pt-prio', 'data-tone': it.priority === 'critical' ? 'crit' : 'warn' }, T('portal.notify.prio.' + it.priority)) : null;
    var meta = el('div', { class: 'pt-small pt-muted pt-inbox-meta' }, [
      label ? label + ' · ' : null,
      el('time', { datetime: String(it.created_at || '') }, rel(it.created_at)),
      it.silent ? ' · ' + T('portal.notify.silent') : null,
    ]);
    var readBtn = unread && !mini ? el('button', { type: 'button', class: 'pt-btn pt-btn-sm', 'data-act': 'read',
      'aria-label': T('portal.notify.mark_read_label', { title: it.title }), on: { click: function () { markRead([it.id]); } } }, T('portal.notify.mark_read')) : null;
    return el('li', { class: 'pt-inbox-item' + (unread ? ' is-unread' : ''), 'data-id': String(it.id), 'data-state': unread ? 'unread' : 'read' }, [
      el('span', { class: 'pt-unread-dot', 'aria-hidden': 'true' }),
      el('div', { class: 'pt-grow' }, [
        el('div', { class: 'pt-inbox-title' }, [unread ? el('span', { class: 'pt-sr' }, T('portal.notify.unread') + ': ') : null, el('b', null, String(it.title || '')), prio]),
        !mini && it.body ? el('p', { class: 'pt-inbox-body' }, String(it.body)) : null,
        !mini ? factsList(it) : null,
        meta,
      ]),
      readBtn,
    ]);
  }
  function renderInbox() {
    var list = $('pt-inbox');
    if (list) {
      clear(list);
      if (nf.failed && !nf.items.length) {
        list.appendChild(el('li', { class: 'pt-empty' }, [T('portal.notify.load_failed') + ' ',
          el('button', { type: 'button', class: 'pt-linkbtn', on: { click: function () { loadInbox(false); } } }, T('portal.notify.retry'))]));
      } else if (!nf.items.length) {
        list.appendChild(el('li', { class: 'pt-empty pt-inbox-empty' }, T('portal.notify.empty')));
      }
      nf.items.forEach(function (it) { list.appendChild(inboxItem(it, false)); });
    }
    show($('pt-inbox-more-wrap'), nf.more);
  }
  // ── Plugin frames with ui.inbox (window.GC.inbox, public/js/plugin-bridge.js) ──
  // The bridge hears this page's state as a `gc:inbox` DOM event: the unread
  // count and the newest item's title, time and priority — nothing else
  // (no body, no data, no ids) and nobody else's inbox.
  function announceInbox(force) {
    if (!nf.known) return;
    var it = nf.recent[0] || nf.items[0] || null;
    var detail = { unread: nf.unread, latest: it ? { title: String(it.title || ''), createdAt: String(it.created_at || ''), priority: String(it.priority || 'normal') } : null };
    var key = JSON.stringify(detail);
    if (!force && key === nf.announced) return;
    nf.announced = key;
    try { doc.dispatchEvent(new CustomEvent('gc:inbox', { detail: detail })); } catch (_) { /* old browsers */ }
  }
  function renderRecent() {
    announceInbox(false);
    var list = $('pt-np-recent');
    if (!list) return;
    clear(list);
    if (!nf.recent.length) list.appendChild(el('li', { class: 'pt-empty' }, nf.failed ? T('portal.notify.load_failed') : T('portal.notify.empty')));
    nf.recent.forEach(function (it) { list.appendChild(inboxItem(it, true)); });
  }
  function validItems(body) { return body && Array.isArray(body.items) ? body.items.filter(function (it) { return isObj(it) && it.id != null; }) : []; }

  /** Full page for #mitteilungen (more = the next older page). */
  function loadInbox(more) {
    var last = nf.items.length ? nf.items[nf.items.length - 1].id : null;
    var url = NOTIFY_API + '/inbox?limit=' + PAGE + (more && last != null ? '&before=' + encodeURIComponent(String(last)) : '');
    var btn = $('pt-inbox-more');
    if (btn) btn.disabled = true;
    return getJson(url).then(function (res) {
      if (btn) btn.disabled = false;
      if (res.status !== 200 || !res.body || !res.body.ok) { nf.failed = true; renderInbox(); return; }
      var items = validItems(res.body);
      nf.failed = false;
      nf.loaded = true;
      nf.known = true;
      nf.items = more ? nf.items.concat(items) : items;
      nf.more = items.length >= PAGE;
      if (!more) nf.recent = items.slice(0, RECENT);
      setUnread(res.body.unread);
      renderInbox();
      renderRecent();
    }).catch(function () { if (btn) btn.disabled = false; nf.failed = true; renderInbox(); });
  }
  /** Bell count + "Zuletzt" (small); the full page refreshes itself while open (first page only). */
  function poll() {
    nf.lastPoll = Date.now();
    if (panelOpen('mitteilungen') && nf.items.length <= PAGE) return loadInbox(false);
    return getJson(NOTIFY_API + '/inbox?limit=' + RECENT).then(function (res) {
      if (res.status !== 200 || !res.body || !res.body.ok) {
        if (res.status === 401 || res.status === 403) stopPolling(); // signed out meanwhile
        nf.failed = !nf.recent.length;
        renderRecent();
        return;
      }
      nf.failed = false;
      nf.known = true;
      nf.recent = validItems(res.body).slice(0, RECENT);
      setUnread(res.body.unread);
      renderRecent();
      if (panelOpen('benachrichtigungen')) refreshDevices();
    }).catch(function () { /* next round */ });
  }
  function stopPolling() { if (nf.timer) { clearInterval(nf.timer); nf.timer = null; } }
  function startPolling() {
    stopPolling();
    nf.timer = setInterval(function () { if (!doc.hidden) poll(); }, POLL_MS);
    doc.addEventListener('visibilitychange', function () {
      if (!doc.hidden && nf.timer && Date.now() - nf.lastPoll > POLL_MS) poll();
    });
  }
  function markRead(ids) {
    var body = ids ? { ids: ids } : { all: true };
    return send('POST', NOTIFY_API + '/read', body).then(function (res) {
      if (!res.body || !res.body.ok) { toast(T('portal.notify.save_failed'), 'error'); return; }
      var hit = function (it) { return !ids || ids.indexOf(it.id) >= 0; };
      nf.items.forEach(function (it) { if (hit(it)) it.state = 'read'; });
      nf.recent.forEach(function (it) { if (hit(it)) it.state = 'read'; });
      setUnread(ids ? nf.unread - (Number(res.body.updated) || 0) : 0);
      renderInbox();
      renderRecent();
      if (!ids) toast(T('portal.notify.marked_all'));
      poll(); // exact count from the server
    }).catch(function () { toast(T('portal.notify.save_failed'), 'error'); });
  }

  // ── Meine Benachrichtigungen ──
  function loadPrefs(force) {
    if (nf.prefsReq && !force) return nf.prefsReq;
    nf.prefsReq = getJson(NOTIFY_API + '/prefs').then(function (res) {
      if (res.status !== 200 || !res.body || !res.body.ok) {
        nf.prefsReq = null;
        prefsFailed();
        return null;
      }
      nf.prefs = res.body;
      message('pt-np-msg', '');
      show($('pt-np-grid'), true);
      renderPrefs();
      return nf.prefs;
    }).catch(function () { nf.prefsReq = null; prefsFailed(); return null; });
    return nf.prefsReq;
  }
  function prefsFailed() {
    var box = $('pt-np-msg');
    if (!box) return;
    clear(box);
    box.appendChild(doc.createTextNode(T('portal.notify.prefs_failed') + ' '));
    box.appendChild(el('button', { type: 'button', class: 'pt-linkbtn', on: { click: function () { loadPrefs(true); } } }, T('portal.notify.retry')));
    box.hidden = false;
    show($('pt-np-grid'), !!nf.prefs);
  }
  function savePrefs(patch) {
    return send('PUT', NOTIFY_API + '/prefs', patch).then(function (res) {
      if (res.status === 200 && res.body && res.body.ok) { nf.prefs = res.body; toast(T('portal.notify.saved')); return true; }
      toast(T('portal.notify.save_failed'), 'error');
      return false;
    }).catch(function () { toast(T('portal.notify.save_failed'), 'error'); return false; });
  }
  function topicRow(t, i) {
    var id = 'pt-np-topic-' + i;
    var plugin = /^plugin:/.test(String(t.id));
    var desc = plugin ? T('portal.notify.topic_desc.plugin') : T('portal.notify.topic_desc.' + t.id);
    if (t.locked) desc += ' · ' + T('portal.notify.locked');
    var input = el('input', { type: 'checkbox', class: 'pt-switch', role: 'switch', id: id, checked: !!t.enabled, disabled: !!t.locked, 'aria-describedby': id + '-d' });
    input.addEventListener('change', function () {
      var want = input.checked;
      input.disabled = true;
      savePrefs({ topics: [{ id: t.id, enabled: want }] }).then(function (ok) {
        input.disabled = false;
        if (!ok) input.checked = !want;
      });
    });
    var mail = typeof t.email === 'boolean';
    var lab = el('label', { class: (mail ? '' : 'pt-grow ') + 'pt-topic-text', for: id }, [el('b', null, String(t.label || t.id)), el('span', { class: 'pt-small pt-muted pt-block', id: id + '-d' }, desc)]);
    return el('li', { class: 'pt-topic' + (t.locked ? ' is-locked' : ''), 'data-topic': String(t.id) }, [
      el('span', { class: 'pt-topic-ic', 'aria-hidden': 'true' }, icon(TOPIC_ICON[plugin ? 'plugin' : t.id] || TOPIC_ICON.plugin, 18)),
      mail ? el('div', { class: 'pt-grow' }, [lab, topicMail(t, i)]) : lab,
      input,
    ]);
  }
  // The e-mail channel of a plugin topic (since 1.225.0): the pushes also by e-mail to the account
  // address, through the server's SMTP — the person's choice, independent of the switch on the right.
  function topicMail(t, i) {
    var id = 'pt-np-mail-' + i;
    var to = nf.prefs && nf.prefs.email_to ? String(nf.prefs.email_to) : '';
    var ready = !!(nf.prefs && nf.prefs.email_ready);
    var box = el('input', { type: 'checkbox', id: id, checked: !!t.email, disabled: !to || !ready });
    box.addEventListener('change', function () {
      var want = box.checked;
      box.disabled = true;
      savePrefs({ topics: [{ id: t.id, email: want }] }).then(function (ok) {
        box.disabled = false;
        if (!ok) box.checked = !want;
      });
    });
    var label = to ? T('portal.notify.email_to', { address: to }) : T('portal.notify.email');
    var note = !ready ? T('portal.notify.email_no_smtp') : (!to ? T('portal.notify.email_no_address') : '');
    return el('label', { class: 'pt-check pt-topic-mail', for: id, 'data-mail': String(t.id) }, [box, el('span', null, label + (note ? ' · ' + note : ''))]);
  }
  function renderTopics() {
    var list = $('pt-np-topics');
    if (!list) return;
    clear(list);
    (nf.prefs.topics || []).filter(isObj).forEach(function (t, i) { list.appendChild(topicRow(t, i)); });
  }
  var DEVICE_STATES = ['connected', 'restricted', 'offline', 'push_off', 'unsupported'];
  // No push at all: no app (unsupported) or push never switched on in the app (push_off).
  function noPush(state) { return state === 'unsupported' || state === 'push_off'; }
  function testDevice(d, btn) {
    btn.disabled = true;
    send('POST', NOTIFY_API + '/test', { token_id: Number(d.token_id) }).then(function (res) {
      btn.disabled = false;
      if (res.status === 200 && res.body && res.body.ok) {
        toast(T(d.state === 'connected' || d.state === 'restricted' ? 'portal.notify.test_sent' : 'portal.notify.test_later', { name: d.name }));
        setTimeout(function () { refreshDevices(); poll(); }, 1500);
        return;
      }
      toast(res.status === 429 ? T('portal.notify.rate_limited') : T('portal.notify.test_failed'), 'error');
    }).catch(function () { btn.disabled = false; toast(T('portal.notify.test_failed'), 'error'); });
  }
  function deviceRow(d) {
    var state = DEVICE_STATES.indexOf(d.state) >= 0 ? d.state : 'offline';
    var parts = [T('portal.notify.state.' + state)];
    var queued = Number(d.queued) || 0;
    if (queued > 0) parts.push(plural('portal.notify.queued', queued));
    var tone = state === 'connected' ? 'good' : (state === 'restricted' ? 'warn' : 'muted');
    var btn = null;
    if (!noPush(state)) {
      btn = el('button', { type: 'button', class: 'pt-btn pt-btn-sm', 'data-act': 'test', 'aria-label': T('portal.notify.test_label', { name: d.name }) }, T('portal.notify.test'));
      btn.addEventListener('click', function () { testDevice(d, btn); });
    }
    return el('li', { class: 'pt-recv-item', 'data-id': String(d.token_id), 'data-state': state }, [
      el('span', { class: 'pt-dot' + (state === 'connected' ? '' : (state === 'restricted' ? ' is-warn' : ' is-off')), 'aria-hidden': 'true' }),
      el('div', { class: 'pt-grow' }, [el('b', { class: 'pt-recv-name' }, String(d.name || '')), el('div', { class: 'pt-small', 'data-tone': tone }, parts.join(' · '))]),
      btn,
    ]);
  }
  function renderNpDevices() {
    var list = $('pt-np-devices');
    if (!list || !nf.prefs) return;
    clear(list);
    var devs = (nf.prefs.devices || []).filter(isObj);
    if (!devs.some(function (d) { return !noPush(d.state); })) list.appendChild(el('li', { class: 'pt-empty' }, T('portal.notify.no_devices')));
    devs.forEach(function (d) { list.appendChild(deviceRow(d)); });
  }
  function refreshDevices() {
    getJson(NOTIFY_API + '/prefs').then(function (res) {
      if (res.status !== 200 || !res.body || !res.body.ok || !nf.prefs) return;
      nf.prefs.devices = res.body.devices;
      renderNpDevices();
    }).catch(function () { /* next round */ });
  }
  function quietOn() { return !!(nf.prefs && nf.prefs.quiet_from && nf.prefs.quiet_to); }
  function renderQuiet() {
    var on = quietOn();
    var sw = $('pt-np-quiet-on');
    var from = $('pt-np-from');
    var to = $('pt-np-to');
    if (sw) sw.checked = on;
    if (from) { from.disabled = !on; if (on) from.value = nf.prefs.quiet_from; }
    if (to) { to.disabled = !on; if (to && on) to.value = nf.prefs.quiet_to; }
    show($('pt-np-quiet-fields'), on);
    var crit = $('pt-np-critical');
    if (crit) crit.checked = nf.prefs.critical_bypass !== false;
    var tz = clear($('pt-np-tz'));
    if (!tz) return;
    var mine = browserTz();
    if (!on) { tz.appendChild(doc.createTextNode(T('portal.notify.quiet_off'))); return; }
    if (!mine || !nf.prefs.tz || nf.prefs.tz === mine) { tz.appendChild(doc.createTextNode(T('portal.notify.tz', { tz: nf.prefs.tz || mine }))); return; }
    tz.appendChild(doc.createTextNode(T('portal.notify.tz_other', { tz: nf.prefs.tz, browser: mine }) + ' '));
    tz.appendChild(el('button', { type: 'button', class: 'pt-linkbtn', id: 'pt-np-tz-use', on: { click: function () {
      savePrefs({ tz: mine }).then(renderQuiet);
    } } }, T('portal.notify.tz_use', { tz: mine })));
  }
  var HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
  function saveQuietTimes() {
    var from = ($('pt-np-from') || {}).value || '';
    var to = ($('pt-np-to') || {}).value || '';
    if (!HHMM.test(from) || !HHMM.test(to) || from === to) { toast(T('portal.notify.quiet_invalid'), 'error'); return; }
    var patch = { quiet_from: from, quiet_to: to };
    var tz = browserTz();
    if (tz && !(nf.prefs && nf.prefs.tz && quietOn())) patch.tz = tz; // first time: this browser's zone
    savePrefs(patch).then(renderQuiet);
  }
  (function wireQuiet() {
    var sw = $('pt-np-quiet-on');
    if (!sw) return;
    sw.addEventListener('change', function () {
      if (sw.checked) {
        var from = $('pt-np-from');
        var to = $('pt-np-to');
        if (from && !HHMM.test(from.value)) from.value = '22:00';
        if (to && !HHMM.test(to.value)) to.value = '07:00';
        var patch = { quiet_from: from ? from.value : '22:00', quiet_to: to ? to.value : '07:00' };
        var tz = browserTz();
        if (tz) patch.tz = tz;
        savePrefs(patch).then(renderQuiet);
      } else {
        savePrefs({ quiet_from: null, quiet_to: null }).then(renderQuiet);
      }
    });
    ['pt-np-from', 'pt-np-to'].forEach(function (id) { var n = $(id); if (n) n.addEventListener('change', saveQuietTimes); });
    var crit = $('pt-np-critical');
    if (crit) crit.addEventListener('change', function () {
      var want = crit.checked;
      savePrefs({ critical_bypass: want }).then(function (ok) { if (!ok) crit.checked = !want; });
    });
  })();
  function renderPrefs() {
    if (!nf.prefs) return;
    renderTopics();
    renderNpDevices();
    renderQuiet();
    renderRecent();
    if (nf.items.length) renderInbox(); // topic labels for the full list
  }
  (function wireNotify() {
    if (!TABS.notify) return;
    var all = $('pt-inbox-readall');
    if (all) all.addEventListener('click', function () { markRead(null); });
    var all2 = $('pt-np-readall');
    if (all2) all2.addEventListener('click', function () { markRead(null); });
    var more = $('pt-inbox-more');
    if (more) more.addEventListener('click', function () { loadInbox(true); });
    onPanel(function (id) {
      if (id === 'mitteilungen') { loadPrefs(false); loadInbox(false); }
      if (id === 'benachrichtigungen') { loadPrefs(false); poll(); }
    });
    // a plugin frame with ui.inbox (via plugin-bridge.js): its summary, and "open the inbox"
    doc.addEventListener('gc:inbox-request', function (e) {
      if (e.detail) e.detail.handled = true;
      if (nf.known) announceInbox(true); else poll();
    });
    doc.addEventListener('gc:inbox-open', function (e) {
      if (e.detail) e.detail.handled = true;
      activate('mitteilungen', { push: true, scroll: true });
      var panel = $('panel-mitteilungen');
      if (panel && !panel.hidden) panel.focus({ preventScroll: true });
    });
  })();
  function bootNotify() {
    if (!TABS.notify) return;
    if (!panelOpen('mitteilungen') && !panelOpen('benachrichtigungen')) poll();
    startPolling();
  }

  // ═══ Meine Gruppen (docs/groups.md "Portal") ═════════════════════════════
  // Own groups as chips; the chosen one in detail. A lead or group admin
  // (family: a parent) of exactly that group also sees its members (role
  // select, remove), adds people by their exact user name or e-mail address
  // and keeps invitation links. The server decides who may do what (manage,
  // canEditRole, canRemove); the page only shows it. Data: /api/v1/portal/groups.
  var grp = { list: null, current: null, detail: null, loading: false };
  function roleText(role) { return T('grp.role.' + role); }
  function initials(name) {
    var parts = String(name || '?').trim().split(/\s+/);
    return ((Array.from(parts[0] || '?')[0] || '?') + (parts.length > 1 ? (Array.from(parts[parts.length - 1])[0] || '') : '')).toUpperCase();
  }
  // A person's avatar: profile picture, else the initials on the favourite
  // colour (window.GCAvatar from avatar-edit.js, docs/feature-avatars.md).
  function grpAvatar(p) {
    var n = el('span', { class: 'pt-avatar pt-grp-av', 'aria-hidden': 'true' }, initials(p && p.name));
    if (window.GCAvatar && p) window.GCAvatar.paint(n, { avatarUrl: p.avatarUrl, color: p.color, initials: initials(p.name) });
    return n;
  }
  function grpError(res) { return (res && res.body && res.body.error) || T('portal.groups.failed'); }
  // A small form dialog: fields (nodes), OK runs onOk() → Promise<boolean> (true closes).
  function grpDialog(o) {
    var prev = doc.activeElement;
    var titleId = 'pt-grp-dlg-' + Date.now();
    var err = el('div', { class: 'pt-alert', role: 'alert', hidden: true });
    var cancel = el('button', { type: 'button', class: 'pt-btn' }, o.cancelLabel || T('portal.cancel'));
    var ok = o.okLabel ? el('button', { type: 'button', class: 'pt-btn pt-btn-primary' }, o.okLabel) : null;
    var box = el('div', { class: 'pt-dialog pt-grp-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId }, [
      el('h2', { class: 'pt-h2', id: titleId }, o.title),
      o.text ? el('p', { class: 'pt-dialog-text' }, o.text) : null,
    ].concat(o.fields || []).concat([err, el('div', { class: 'pt-dialog-foot' }, [cancel, ok])]));
    var overlay = el('div', { class: 'pt-overlay' }, box);
    var done = false;
    function close() {
      if (done) return;
      done = true;
      doc.removeEventListener('keydown', onKey, true);
      overlay.remove();
      if (prev && prev.focus && doc.contains(prev)) { try { prev.focus(); } catch (_) { /* cosmetic */ } }
      if (o.onClose) o.onClose();
    }
    function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } }
    cancel.addEventListener('click', close);
    if (ok) {
      ok.addEventListener('click', function () {
        ok.disabled = true;
        err.hidden = true;
        Promise.resolve(o.onOk()).then(function (r) {
          ok.disabled = false;
          if (r === true) close();
          else if (typeof r === 'string') { err.textContent = r; err.hidden = false; }
        }, function () { ok.disabled = false; err.textContent = T('portal.groups.failed'); err.hidden = false; });
      });
    }
    overlay.addEventListener('click', function (e) { if (e.target === overlay) close(); });
    doc.addEventListener('keydown', onKey, true);
    doc.body.appendChild(overlay);
    var first = box.querySelector('input, select');
    (first || ok || cancel).focus();
    return { close: close, box: box };
  }
  function roleSelect(roles, value, label) {
    var s = el('select', { class: 'pt-grp-select', 'aria-label': label });
    roles.forEach(function (r) { s.appendChild(el('option', { value: r, selected: r === value }, roleText(r))); });
    return s;
  }
  function renderGroupChips() {
    var host = $('pt-grp-chips');
    if (!host) return;
    clear(host);
    if (!grp.list || !grp.list.length) { host.appendChild(empty(T('portal.groups.none'))); show($('pt-grp-layout'), false); return; }
    grp.list.forEach(function (g) {
      var on = grp.current === g.id;
      host.appendChild(el('button', { type: 'button', class: 'pt-grp-chip' + (on ? ' is-on' : '') + (g.manage ? ' is-manage' : ''), 'aria-pressed': on ? 'true' : 'false',
        'data-id': String(g.id), on: { click: function () { openGroup(g.id); } } },
      g.path + (g.direct ? ' · ' + roleText(g.role) : '')));
    });
  }
  function sourceLine(d) {
    var parts = [d.direct ? T('portal.groups.you_are', { role: roleText(d.role) }) : T('portal.groups.via_sub')];
    parts.push(T('portal.groups.src.' + (d.group.sourceKind || 'local')));
    if (d.group.endsAt) parts.push(T('portal.groups.ends', { date: fmtDate(d.group.endsAt) }));
    return parts.join(' · ');
  }
  function leadersCard(d) {
    var leads = d.leaders.filter(function (l) { return l.role !== 'deputy'; });
    var deps = d.leaders.filter(function (l) { return l.role === 'deputy'; });
    var row = function (l) { return el('li', { class: 'pt-grp-lrow' }, [grpAvatar(l), el('b', null, l.name || '–'), el('span', { class: 'pt-small pt-muted' }, roleText(l.role))]); };
    var card = el('section', { class: 'pt-card pt-pad pt-grp-card', 'aria-labelledby': 'pt-grp-h-lead' }, [
      el('h2', { class: 'pt-h2', id: 'pt-grp-h-lead' }, T('portal.groups.leaders')),
      leads.length ? el('ul', { class: 'pt-grp-llist' }, leads.map(row)) : el('p', { class: 'pt-small pt-muted' }, d.direct && (d.role === 'lead' || d.role === 'parent') ? T('portal.groups.you_lead') : T('portal.groups.leaders_none')),
      el('h3', { class: 'pt-grp-h3' }, T('portal.groups.deputy')),
      deps.length ? el('ul', { class: 'pt-grp-llist' }, deps.map(row)) : el('p', { class: 'pt-small pt-muted' }, T('portal.groups.deputy_none')),
      el('p', { class: 'pt-foot' }, T('portal.groups.deputy_text') + (d.manage && d.group.kind !== 'family' ? ' ' + T('portal.groups.deputy_hint') : '')),
    ]);
    return card;
  }
  function memberRow(d, m) {
    var meta = [];
    if (m.email) meta.push(m.email);
    if (!m.direct) meta.push(T('portal.groups.from_sub'));
    if (m.source === 'directory') meta.push(T('portal.groups.from_directory'));
    if (!m.enabled) meta.push(T('portal.groups.disabled'));
    var roleNode;
    if (m.canEditRole) {
      roleNode = roleSelect(d.roles, m.role, T('portal.groups.role_of', { name: m.name }));
      if (d.roles.indexOf(m.role) < 0) roleNode.insertBefore(el('option', { value: m.role, selected: true, disabled: true }, roleText(m.role)), roleNode.firstChild);
      roleNode.addEventListener('change', function () {
        var sel = roleNode;
        sel.disabled = true;
        send('PUT', '/api/v1/portal/groups/' + Number(d.group.id) + '/members/' + Number(m.userId), { role: sel.value }).then(function (res) {
          sel.disabled = false;
          if (res.body && res.body.ok) { toast(T('portal.groups.role_saved')); openGroup(d.group.id, true); return; }
          toast(grpError(res), 'error');
          sel.value = m.role;
        }).catch(function () { sel.disabled = false; sel.value = m.role; toast(T('portal.groups.failed'), 'error'); });
      });
    } else {
      roleNode = el('span', { class: 'pt-grp-role' + (m.role === 'lead' || m.role === 'parent' ? ' is-lead' : '') }, roleText(m.role));
    }
    return el('li', { class: 'pt-grp-member' + (m.direct ? '' : ' is-inherited'), 'data-id': String(m.userId) }, [
      grpAvatar(m),
      el('div', { class: 'pt-grow' }, [
        el('div', null, [el('b', null, m.name), m.self ? el('span', { class: 'pt-small pt-muted' }, ' (' + T('portal.groups.you') + ')') : null]),
        meta.length ? el('div', { class: 'pt-small pt-muted pt-grp-meta' }, meta.join(' · ')) : null,
      ]),
      roleNode,
      m.canRemove ? el('button', { type: 'button', class: 'pt-btn pt-btn-sm pt-btn-danger', 'data-act': 'remove', on: { click: function () { removeMember(d, m); } } }, T('portal.groups.remove')) : null,
    ]);
  }
  function removeMember(d, m) {
    portalConfirm({ title: T('portal.groups.remove_title', { name: m.name }), message: T('portal.groups.remove_text'), okLabel: T('portal.groups.remove'), danger: true })
      .then(function (yes) {
        if (!yes) return;
        send('DELETE', '/api/v1/portal/groups/' + Number(d.group.id) + '/members/' + Number(m.userId)).then(function (res) {
          if (res.body && res.body.ok) { toast(T('portal.groups.removed', { name: m.name })); openGroup(d.group.id, true); return; }
          toast(grpError(res), 'error');
        }).catch(function () { toast(T('portal.groups.failed'), 'error'); });
      });
  }
  function addMember(d) {
    var login = el('input', { type: 'text', class: 'pt-grp-input', id: 'pt-grp-login', autocomplete: 'off', maxlength: '200' });
    var role = roleSelect(d.roles, d.roles[0], T('portal.groups.role'));
    grpDialog({
      title: T('portal.groups.add_title'), text: T('portal.groups.add_text'), okLabel: T('portal.groups.add_ok'),
      fields: [
        el('label', { class: 'pt-field-label', for: 'pt-grp-login' }, T('portal.groups.add_login')), login,
        el('label', { class: 'pt-field-label pt-grp-gap' }, [T('portal.groups.role'), role]),
      ],
      onOk: function () {
        var v = login.value.trim();
        if (!v) return T('portal.groups.add_login');
        return send('POST', '/api/v1/portal/groups/' + Number(d.group.id) + '/members', { login: v, role: role.value }).then(function (res) {
          if (res.status === 201 && res.body && res.body.ok) {
            toast(T('portal.groups.added', { name: (res.body.member && res.body.member.name) || v }));
            openGroup(d.group.id, true);
            return true;
          }
          return grpError(res);
        });
      },
    });
  }
  function newInvite(d) {
    var role = roleSelect(d.roles, d.roles[0], T('portal.groups.role'));
    var days = el('input', { type: 'number', class: 'pt-grp-input', min: '1', max: '30', step: '1', value: '7' });
    var uses = el('input', { type: 'number', class: 'pt-grp-input', min: '1', max: '500', step: '1', value: '1' });
    var dlg = grpDialog({
      title: T('portal.groups.invite_new'), text: T('portal.groups.invite_text'), okLabel: T('portal.groups.invite_create'),
      fields: [el('div', { class: 'pt-grp-fields' }, [
        el('label', { class: 'pt-field-label' }, [T('portal.groups.role'), role]),
        el('label', { class: 'pt-field-label' }, [T('portal.groups.invite_days'), days]),
        el('label', { class: 'pt-field-label' }, [T('portal.groups.invite_uses'), uses]),
      ])],
      onOk: function () {
        return send('POST', '/api/v1/portal/groups/' + Number(d.group.id) + '/invites', { role: role.value, expiresInDays: Number(days.value), maxUses: Number(uses.value) }).then(function (res) {
          if (!(res.status === 201 && res.body && res.body.ok && res.body.invite)) return grpError(res);
          dlg.close();
          var url = String(res.body.invite.url || '');
          var copyBtn = el('button', { type: 'button', class: 'pt-btn pt-btn-primary' }, T('portal.groups.copy'));
          copyBtn.addEventListener('click', function () { copyText(url, copyBtn); });
          grpDialog({ title: T('portal.groups.invite_new'), text: T('portal.groups.invite_once'), cancelLabel: T('portal.close'),
            fields: [el('div', { class: 'pt-code pt-grp-link' }, [el('code', { class: 'pt-grp-url' }, url), copyBtn])] });
          openGroup(d.group.id, true);
          return false;
        });
      },
    });
  }
  function revokeInvite(d, inv) {
    send('DELETE', '/api/v1/portal/groups/' + Number(d.group.id) + '/invites/' + encodeURIComponent(inv.id)).then(function (res) {
      if (res.body && res.body.ok) { toast(T('portal.groups.revoked')); openGroup(d.group.id, true); return; }
      toast(grpError(res), 'error');
    }).catch(function () { toast(T('portal.groups.failed'), 'error'); });
  }
  function renderGroup() {
    var d = grp.detail;
    var main = $('pt-grp-main');
    var side = $('pt-grp-side');
    if (!main || !side || !d) return;
    clear(main);
    clear(side);
    show($('pt-grp-layout'), true);
    var head = el('div', { class: 'pt-grp-head' }, [
      el('div', { class: 'pt-grow' }, [el('h2', { class: 'pt-h2' }, d.group.path), el('p', { class: 'pt-small pt-muted pt-grp-sub' }, sourceLine(d))]),
      d.manage ? el('button', { type: 'button', class: 'pt-btn pt-btn-primary', id: 'pt-grp-add', on: { click: function () { addMember(d); } } }, T('portal.groups.add')) : null,
    ]);
    main.appendChild(head);
    if (d.manage) {
      var direct = d.members.filter(function (m) { return m.direct; });
      var inherited = d.members.filter(function (m) { return !m.direct; });
      var ul = el('ul', { class: 'pt-grp-members', id: 'pt-grp-members' }, direct.map(function (m) { return memberRow(d, m); }));
      main.appendChild(el('h3', { class: 'pt-grp-h3' }, T('portal.groups.members') + ' · ' + plural('portal.groups.people', direct.length)));
      main.appendChild(ul);
      if (inherited.length) {
        main.appendChild(el('h3', { class: 'pt-grp-h3' }, T('portal.groups.from_sub_title', { count: inherited.length })));
        main.appendChild(el('ul', { class: 'pt-grp-members' }, inherited.map(function (m) { return memberRow(d, m); })));
      }
      if (d.group.sourceKind === 'directory') main.appendChild(el('p', { class: 'pt-foot' }, T('portal.groups.readonly_dir')));
      main.appendChild(el('p', { class: 'pt-foot' }, T('portal.groups.lead_admin_only')));
      // invitation links
      var inv = el('div', { class: 'pt-grp-invites', id: 'pt-grp-invites' }, [
        el('div', { class: 'pt-card-row pt-row-tight' }, [
          el('h3', { class: 'pt-grp-h3' }, T('portal.groups.invites')),
          el('button', { type: 'button', class: 'pt-btn pt-btn-sm pt-push', id: 'pt-grp-invite', on: { click: function () { newInvite(d); } } }, T('portal.groups.invite_new')),
        ]),
      ]);
      if (!d.invites.length) inv.appendChild(el('p', { class: 'pt-small pt-muted' }, T('portal.groups.invites_none')));
      d.invites.forEach(function (i) {
        inv.appendChild(el('div', { class: 'pt-grp-invite', 'data-id': i.id }, [
          el('span', { class: 'pt-grow pt-small' }, T('portal.groups.invite_row', { role: roleText(i.role), date: fmtDate(i.expiresAt), uses: i.uses, max: i.maxUses == null ? '∞' : i.maxUses })),
          el('button', { type: 'button', class: 'pt-btn pt-btn-sm', on: { click: function () { revokeInvite(d, i); } } }, T('portal.groups.revoke')),
        ]));
      });
      main.appendChild(inv);
    } else {
      main.appendChild(el('p', { class: 'pt-small pt-muted' }, d.group.sourceKind === 'plugin' ? T('portal.groups.readonly_plugin') : plural('portal.groups.people', d.group.memberCount || 0)));
    }
    side.appendChild(leadersCard(d));
  }
  function openGroup(id, force) {
    if (!force && grp.current === id && grp.detail) return;
    grp.current = id;
    renderGroupChips();
    getJson('/api/v1/portal/groups/' + Number(id)).then(function (res) {
      if (grp.current !== id) return;
      if (!res.body || !res.body.ok) { toast(grpError(res), 'error'); return; }
      grp.detail = res.body;
      grp.detail.leaders = Array.isArray(res.body.leaders) ? res.body.leaders : [];
      grp.detail.members = Array.isArray(res.body.members) ? res.body.members : [];
      grp.detail.invites = Array.isArray(res.body.invites) ? res.body.invites : [];
      grp.detail.roles = Array.isArray(res.body.roles) ? res.body.roles : [];
      renderGroup();
    }).catch(function () { toast(T('portal.groups.failed'), 'error'); });
  }
  function loadGroups() {
    if (!TABS.groups || grp.loading) return;
    grp.loading = true;
    getJson('/api/v1/portal/groups').then(function (res) {
      grp.loading = false;
      if (!res.body || !res.body.ok || !Array.isArray(res.body.groups)) { var h = $('pt-grp-chips'); if (h) clear(h).appendChild(empty(T('portal.groups.load_failed'))); return; }
      grp.list = res.body.groups;
      // the first group the viewer maintains, else the first one
      var still = grp.list.some(function (g) { return g.id === grp.current; });
      var first = grp.list.filter(function (g) { return g.manage; })[0] || grp.list[0];
      renderGroupChips();
      if (first) openGroup(still ? grp.current : first.id, true);
    }).catch(function () { grp.loading = false; var h = $('pt-grp-chips'); if (h) clear(h).appendChild(empty(T('portal.groups.load_failed'))); });
  }
  onPanel(function (id) { if (id === 'gruppen') loadGroups(); });

  // ═══ Mein Profil (docs/feature-user-profile.md) ════════════════════════
  // A page without a tab (#profil): the own picture in the header leads here.
  // Left "Über dich", "Telefonnummern", "Weiteres"; right picture & colour,
  // "Erkennung", the plugins' profile sections, "Meine Daten". Every change
  // goes to /api/v1/portal/me/profile… and the answer (the whole profile) is
  // drawn again — the server decides what is allowed (directory fields,
  // limits, numbers switched off). Numbers are shown to their owner only.
  var PROFILE_API = '/api/v1/portal/me/profile';
  var pf = { data: null, loading: false, failed: false };
  var PF_IC = {
    edit: 'M4 20h4L19 9l-4-4L4 16v4zM14 6l4 4',
    plus: 'M12 5v14M5 12h14',
    lock: 'M6 11h12v9H6zM8 11V8a4 4 0 0 1 8 0v3',
    check: 'M5 12l5 5 9-10',
    info: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 8h.01M11 12h1v5h1',
    scan: 'M4 8V5h3M17 5h3v3M20 16v3h-3M7 19H4v-3M9 10h.01M15 10h.01M9 15c2 1.5 4 1.5 6 0',
    all: 'M16 19v-1a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v1M9.5 10a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM21 19v-1a3.5 3.5 0 0 0-2.5-3.4M15.5 4.2a3 3 0 0 1 0 5.6',
    family: 'M4 11l8-6 8 6M6 10v9h12v-9',
    self: 'M6 11h12v9H6zM8 11V8a4 4 0 0 1 8 0v3',
  };
  function pfError(res) { return (res && res.body && res.body.error) || T('myprofile.err.failed'); }
  function visChip(level) {
    var ic = level === 'all' ? PF_IC.all : (level === 'family' ? PF_IC.family : PF_IC.self);
    return el('span', { class: 'pt-vis', 'data-tone': level }, [icon(ic, 13), T('myprofile.vis.' + level)]);
  }
  function lockNote(text) { return el('span', { class: 'pt-pf-note' }, [icon(PF_IC.lock, 13), text]); }
  function pfRow(label, value, end) {
    return el('div', { class: 'pt-pf-row' }, [
      el('div', { class: 'pt-pf-label' }, label),
      el('div', { class: 'pt-pf-value' }, value),
      el('div', { class: 'pt-pf-end' }, end || null),
    ]);
  }
  function pfCard(title, action, lead, rows, id) {
    return el('section', { class: 'pt-card pt-pf-card', id: id || null, 'aria-label': title }, [
      el('div', { class: 'pt-pf-head' }, [el('h2', { class: 'pt-h2' }, title), action || null]),
      lead ? el('p', { class: 'pt-pf-lead' }, lead) : null,
    ].concat(rows));
  }
  function headBtn(label, ic, onClick, id) {
    return el('button', { type: 'button', class: 'pt-linkbtn pt-pf-act', id: id || null, on: { click: onClick } }, [icon(ic, 14), label]);
  }
  function fmtBirthday(b) {
    if (!b) return null;
    var d = new Date(Date.UTC(b.year || 2000, b.month - 1, b.day));
    var s;
    try { s = d.toLocaleDateString(LANG, { day: 'numeric', month: 'long', timeZone: 'UTC' }); } catch (_) { s = b.day + '.' + b.month + '.'; }
    if (b.year && !b.yearHidden) s += ' ' + b.year;
    else if (b.year && b.yearHidden) s += ' · ' + T('myprofile.year_hidden');
    return s;
  }
  function langName(code) { return T('myprofile.lang.' + code) === 'myprofile.lang.' + code ? String(code || '') : T('myprofile.lang.' + code); }
  function fullName(p) { return [p.firstName, p.lastName].filter(Boolean).join(' '); }

  function renderProfile() {
    var host = $('pt-pf-main');
    if (!host) return;
    clear(host);
    var p = pf.data;
    if (!p) {
      host.appendChild(el('div', { class: 'pt-card pt-pad' }, pf.failed
        ? [T('myprofile.load_failed') + ' ', el('button', { type: 'button', class: 'pt-linkbtn', on: { click: function () { loadProfile(true); } } }, T('portal.notify.retry'))]
        : empty(T('portal.loading'))));
      return;
    }
    var locked = p.locked || {};
    var dirNote = function () { return lockNote(T('myprofile.from_directory')); };
    // ── Über dich ──
    host.appendChild(pfCard(T('myprofile.about_you'), headBtn(T('myprofile.edit'), PF_IC.edit, editAbout, 'pt-pf-edit-about'), null, [
      pfRow(T('myprofile.f.display_name'), p.displayName, locked.displayName ? dirNote() : visChip('all')),
      pfRow(T('myprofile.f.name'), fullName(p) || el('span', { class: 'pt-muted' }, T('myprofile.empty_name')), visChip(p.visibility.firstName)),
      pfRow(T('myprofile.f.about'), p.about || el('span', { class: 'pt-muted' }, '–'), visChip(p.visibility.about)),
      pfRow(T('myprofile.f.username'), el('span', { class: 'pt-mono' }, p.username), lockNote(T('myprofile.fixed'))),
    ], 'pt-pf-about'));
    // ── Telefonnummern ──
    if (p.features && p.features.phones) {
      var rows = p.phones.map(function (ph) {
        var stateLine = el('span', { class: 'pt-pf-state', 'data-tone': ph.confirmed ? 'good' : 'warn' },
          [icon(ph.confirmed ? PF_IC.check : PF_IC.info, 13), T('myprofile.state.' + ph.state)]);
        var badges = [stateLine];
        if (ph.useForRecognition && p.recognition.byPhone) badges.push(el('span', { class: 'pt-pf-badge' }, [icon(PF_IC.scan, 13), T('myprofile.recognize_badge')]));
        var editBtn = el('button', { type: 'button', class: 'pt-btn pt-btn-sm pt-pf-iconbtn', 'aria-label': T('myprofile.phone.edit_label', { kind: T('myprofile.kind.' + ph.kind) }), title: T('myprofile.edit'),
          on: { click: function () { editPhone(ph); } } }, icon(PF_IC.edit, 15));
        return pfRow(T('myprofile.kind.' + ph.kind), [el('b', { class: 'pt-mono pt-pf-num' }, ph.number || '–'), el('span', { class: 'pt-pf-badges' }, badges)],
          [visChip(ph.visibility === 'none' ? 'none' : ph.visibility), editBtn]);
      });
      if (!rows.length) rows.push(el('div', { class: 'pt-pf-empty' }, T('myprofile.phone.none')));
      var add = p.phones.length < p.limits.phones ? headBtn(T('myprofile.add'), PF_IC.plus, function () { editPhone(null); }, 'pt-pf-add-phone') : null;
      host.appendChild(pfCard(T('myprofile.phones'), add, T('myprofile.phone.lead'), rows, 'pt-pf-phones'));
    }
    // ── Weiteres ──
    var more = [pfRow(T('myprofile.f.email'), p.email || el('span', { class: 'pt-muted' }, '–'), locked.email ? dirNote() : visChip(p.visibility.email))];
    (p.emails || []).forEach(function (e) {
      var ok = e.state === 'confirmed';
      var acts = [];
      if (!ok && p.features.emailConfirm) acts.push(el('button', { type: 'button', class: 'pt-btn pt-btn-sm', on: { click: function () { codeDialog(e); } } }, T('myprofile.email.enter_code')));
      acts.push(el('button', { type: 'button', class: 'pt-btn pt-btn-sm pt-btn-danger', 'aria-label': T('myprofile.email.remove_label', { address: e.address }), on: { click: function () { removeEmail(e); } } }, T('myprofile.remove')));
      more.push(pfRow(T('myprofile.f.email_more'), [el('span', { class: 'pt-pf-wrap' }, e.address),
        el('span', { class: 'pt-pf-state', 'data-tone': ok ? 'good' : 'warn' }, [icon(ok ? PF_IC.check : PF_IC.info, 13), T(ok ? 'myprofile.email.confirmed' : 'myprofile.email.unconfirmed')])], acts));
    });
    if ((p.emails || []).length < p.limits.emails) {
      more.push(el('div', { class: 'pt-pf-row pt-pf-row-act' }, el('button', { type: 'button', class: 'pt-linkbtn pt-pf-act', id: 'pt-pf-add-email', on: { click: addEmail } }, [icon(PF_IC.plus, 14), T('myprofile.email.add')])));
    }
    more.push(pfRow(T('myprofile.f.birthday'), fmtBirthday(p.birthday) || el('span', { class: 'pt-muted' }, '–'), visChip(p.visibility.birthday)));
    more.push(pfRow(T('myprofile.f.language'), langName(p.language), visChip(p.visibility.language)));
    more.push(pfRow(T('myprofile.f.timezone'), p.timezone || T('myprofile.tz_server', { tz: p.serverTimezone }), el('span', { class: 'pt-pf-note' }, T('myprofile.tz_quiet'))));
    host.appendChild(pfCard(T('myprofile.more'), headBtn(T('myprofile.edit'), PF_IC.edit, editMore, 'pt-pf-edit-more'), null, more, 'pt-pf-more'));
    renderRecognition();
    renderLookVis();
  }

  // "Wer sieht dein Bild?" in the card "Profilbild & Farbe" (visibility.avatar, docs/feature-avatars.md): four
  // levels, saved at once. A narrower level gives the picture a new address — the header and the editor get it.
  var LOOK_LEVELS = ['all', 'contacts', 'family', 'self'];
  var lookEditor = null;
  function renderLookVis() {
    var box = $('pt-look-vis');
    var p = pf.data;
    if (!box || !p) return;
    clear(box);
    var offered = p.options && Array.isArray(p.options.avatarVisibility) ? p.options.avatarVisibility : null;
    if (!offered || !CTX.canEditLook) { box.hidden = true; return; }
    box.hidden = false;
    var current = (p.visibility && p.visibility.avatar) || 'all';
    var list = el('div', { class: 'pt-look-vis-list', role: 'radiogroup', 'aria-labelledby': 'pt-look-vis-h' });
    LOOK_LEVELS.filter(function (l) { return offered.indexOf(l) >= 0; }).forEach(function (l) {
      var r = el('input', { type: 'radio', name: 'pt-look-vis', value: l, checked: l === current, id: 'pt-look-vis-' + l });
      r.addEventListener('change', function () { if (r.checked) saveLookVis(l, box); });
      var sub = T('myprofile.avatar_vis.sub.' + l);
      var subKey = 'myprofile.avatar_vis.sub.' + l;
      list.appendChild(el('label', { class: 'pt-look-vis-opt', for: 'pt-look-vis-' + l }, [r, el('span', null, [
        el('span', { class: 'pt-block' }, T('myprofile.avatar_vis.' + l)),
        sub !== subKey ? el('span', { class: 'pt-small pt-muted pt-block' }, sub) : null,
      ])]));
    });
    box.appendChild(el('b', { class: 'pt-look-vis-h', id: 'pt-look-vis-h' }, T('myprofile.avatar_vis.title')));
    box.appendChild(list);
    box.appendChild(el('p', { class: 'pt-small pt-muted pt-look-vis-foot' }, T('myprofile.avatar_vis.foot')));
  }
  function saveLookVis(level, box) {
    var inputs = box.querySelectorAll('input');
    Array.prototype.forEach.call(inputs, function (i) { i.disabled = true; });
    saveProfile('PATCH', PROFILE_API, { visibility: { avatar: level } }).then(function (r) {
      if (!(r && typeof r === 'object')) { renderLookVis(); return; }
      // the picture may have a new address now
      send('GET', PROFILE_API).then(function (res) {
        var u = res && res.body && res.body.ok ? res.body.user : null;
        if (!u) return;
        if (lookEditor) lookEditor.set(u, res.body.palette);
        if (window.GCAvatar) { window.GCAvatar.paint($('pt-avatar'), u); window.GCAvatar.paint($('pt-pf-avatar'), u); }
      }).catch(function () { /* the next load shows it */ });
    });
  }

  function renderRecognition() {
    var box = $('pt-pf-recog');
    var p = pf.data;
    if (!box || !p) return;
    clear(box);
    box.hidden = false;
    var r = p.recognition;
    function sw(id, label, sub, on, key) {
      var input = el('input', { type: 'checkbox', role: 'switch', class: 'pt-switch', id: id, checked: !!on, 'aria-describedby': id + '-sub' });
      input.addEventListener('change', function () {
        var body = { recognition: {} };
        body.recognition[key] = input.checked;
        input.disabled = true;
        saveProfile('PATCH', PROFILE_API, body).then(function (ok) { input.disabled = false; if (!ok) input.checked = !input.checked; });
      });
      return el('label', { class: 'pt-pf-switch', for: id }, [el('span', { class: 'pt-grow' }, [el('b', null, label), el('span', { class: 'pt-small pt-muted pt-block', id: id + '-sub' }, sub)]), input]);
    }
    box.appendChild(el('h2', { class: 'pt-h2', id: 'pt-h-recog' }, T('myprofile.recognition')));
    box.appendChild(el('p', { class: 'pt-card-lead' }, T('myprofile.recognition_lead')));
    box.appendChild(sw('pt-pf-rec-wa', T('myprofile.rec.whatsapp'), r.whatsappLinked ? T('myprofile.rec.wa_linked') : T('myprofile.rec.wa_not_linked'), r.byWhatsapp, 'byWhatsapp'));
    // stage 7a: one line per further linked service (shown while it is linked or the consent is on)
    var sg = r.networks && r.networks.signal;
    if (sg && (sg.linked || sg.allowed)) {
      box.appendChild(sw('pt-pf-rec-sg', T('myprofile.rec.signal'), sg.linked ? T('myprofile.rec.sg_linked') : T('myprofile.rec.sg_not_linked'), sg.allowed, 'bySignal'));
    }
    // stage 7b: Telegram likewise
    var tg = r.networks && r.networks.telegram;
    if (tg && (tg.linked || tg.allowed)) {
      box.appendChild(sw('pt-pf-rec-tg', T('myprofile.rec.telegram'), tg.linked ? T('myprofile.rec.tg_linked') : T('myprofile.rec.tg_not_linked'), tg.allowed, 'byTelegram'));
    }
    if (p.features && p.features.phones) {
      box.appendChild(sw('pt-pf-rec-phone', T('myprofile.rec.phones'), T('myprofile.rec.phones_sub', { n: r.phonesForRecognition, total: p.phones.length }), r.byPhone, 'byPhone'));
    }
  }

  /** A change → the whole profile back. Returns Promise<true | error text>. */
  // „Bist du es?“ — another e-mail address of a signed-in account (src/middleware/confirmIdentity.js): the password, else
  // the code of the 2FA app. → Promise<{ password } | { code } | null>
  function askConfirm(methods) {
    return new Promise(function (resolve) {
      var byCode = !(methods && methods.password) && !!(methods && methods.totp);
      var input = el('input', byCode
        ? { type: 'text', class: 'pt-grp-input', maxlength: 6, inputmode: 'numeric', autocomplete: 'one-time-code' }
        : { type: 'password', class: 'pt-grp-input', maxlength: 1024, autocomplete: 'current-password' });
      var dlg = grpDialog({
        title: T('myprofile.confirm.title'), text: T('myprofile.confirm.text'), okLabel: T('myprofile.confirm.ok'),
        fields: [field(T(byCode ? 'myprofile.confirm.code' : 'myprofile.confirm.password'), input)],
        onOk: function () { resolve(byCode ? { code: input.value.replace(/\s+/g, '') } : { password: input.value }); return true; },
        onClose: function () { resolve(null); },
      });
      input.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); dlg.box.querySelector('.pt-btn-primary').click(); } });
    });
  }
  function saveProfile(method, url, body, okText) {
    return send(method, url, body).then(function (res) {
      if (res.status !== 403 || !res.body || res.body.code !== 'REAUTH_REQUIRED' || !(res.body.methods.password || res.body.methods.totp)) return res;
      return askConfirm(res.body.methods).then(function (c) { return c ? send(method, url, Object.assign({}, body, { confirm: c })) : res; });
    }).then(function (res) {
      if (res.status >= 200 && res.status < 300 && res.body && res.body.ok) {
        if (res.body.profile) { pf.data = res.body.profile; renderProfile(); }
        toast(okText || T('myprofile.saved'));
        return res.body;
      }
      var msg = pfError(res);
      toast(msg, 'error');
      return msg;
    }).catch(function () { toast(T('myprofile.err.failed'), 'error'); return T('myprofile.err.failed'); });
  }
  function done(r) { return r && typeof r === 'object' ? true : r; }

  function field(label, input, hint) {
    return el('label', { class: 'pt-field-label pt-pf-field' }, [label, input, hint ? el('span', { class: 'pt-small pt-muted pt-block pt-pf-hint' }, hint) : null]);
  }
  function textInput(value, max, extra) {
    var o = { type: 'text', class: 'pt-grp-input', value: value || '', maxlength: max };
    Object.keys(extra || {}).forEach(function (k) { o[k] = extra[k]; });
    return el('input', o);
  }
  function visSelect(levels, value, label) {
    var s = el('select', { class: 'pt-grp-select', 'aria-label': label });
    levels.forEach(function (l) { s.appendChild(el('option', { value: l, selected: l === value }, T('myprofile.vis_long.' + l))); });
    return s;
  }
  function fieldLevels(p) { return p.family ? ['self', 'family', 'all'] : ['self', 'all']; }

  function editAbout() {
    var p = pf.data;
    var lk = p.locked || {};
    var display = textInput(p.displayName, p.limits.displayName, { autocomplete: 'nickname', disabled: !!lk.displayName });
    var first = textInput(p.firstName, p.limits.name, { autocomplete: 'given-name' });
    var last = textInput(p.lastName, p.limits.name, { autocomplete: 'family-name' });
    var about = textInput(p.about, p.limits.about);
    var nameVis = visSelect(fieldLevels(p), p.visibility.firstName, T('myprofile.who_sees_name'));
    var aboutVis = visSelect(fieldLevels(p), p.visibility.about, T('myprofile.who_sees_about'));
    grpDialog({
      title: T('myprofile.about_you'), okLabel: T('myprofile.save'),
      fields: [
        field(T('myprofile.f.display_name'), display, lk.displayName ? T('myprofile.from_directory') : null),
        el('div', { class: 'pt-pf-two' }, [field(T('myprofile.f.first_name'), first), field(T('myprofile.f.last_name'), last)]),
        field(T('myprofile.who_sees_name'), nameVis),
        field(T('myprofile.f.about'), about, T('myprofile.about_hint', { max: p.limits.about })),
        field(T('myprofile.who_sees_about'), aboutVis),
      ],
      onOk: function () {
        var body = { firstName: first.value, lastName: last.value, about: about.value,
          visibility: { firstName: nameVis.value, lastName: nameVis.value, about: aboutVis.value } };
        if (!lk.displayName) body.displayName = display.value;
        return saveProfile('PATCH', PROFILE_API, body).then(done);
      },
    });
  }

  function editMore() {
    var p = pf.data;
    var lk = p.locked || {};
    var email = el('input', { type: 'email', class: 'pt-grp-input', value: p.email || '', maxlength: 255, autocomplete: 'email', disabled: !!lk.email });
    var emailVis = visSelect(fieldLevels(p), p.visibility.email, T('myprofile.who_sees_email'));
    var b = p.birthday;
    var bday = el('input', { type: 'date', class: 'pt-grp-input', value: b && b.year ? b.date : '', max: new Date().toISOString().slice(0, 10) });
    var hideYear = el('input', { type: 'checkbox', checked: !!(b && b.yearHidden) });
    var bdayVis = visSelect(fieldLevels(p), p.visibility.birthday, T('myprofile.who_sees_birthday'));
    var lang = el('select', { class: 'pt-grp-select', 'aria-label': T('myprofile.f.language') });
    ['de', 'en'].forEach(function (l) { lang.appendChild(el('option', { value: l, selected: l === p.language }, langName(l))); });
    var tz = el('select', { class: 'pt-grp-select', 'aria-label': T('myprofile.f.timezone') });
    tz.appendChild(el('option', { value: '', selected: !p.timezone }, T('myprofile.tz_server', { tz: p.serverTimezone })));
    var zones = [];
    try { zones = Intl.supportedValuesOf ? Intl.supportedValuesOf('timeZone') : []; } catch (_) { zones = []; }
    var mine = browserTz();
    [mine, p.timezone].forEach(function (z) { if (z && zones.indexOf(z) < 0) zones.unshift(z); });
    zones.forEach(function (z) { tz.appendChild(el('option', { value: z, selected: z === p.timezone }, z)); });
    grpDialog({
      title: T('myprofile.more'), okLabel: T('myprofile.save'),
      fields: [
        field(T('myprofile.f.email'), email, lk.email ? T('myprofile.from_directory') : null),
        field(T('myprofile.who_sees_email'), emailVis),
        field(T('myprofile.f.birthday'), bday),
        el('label', { class: 'pt-pf-check' }, [hideYear, T('myprofile.hide_year')]),
        field(T('myprofile.who_sees_birthday'), bdayVis),
        field(T('myprofile.f.language'), lang),
        field(T('myprofile.f.timezone'), tz, T('myprofile.tz_quiet')),
      ],
      onOk: function () {
        var body = { language: lang.value, timezone: tz.value || null, visibility: { email: emailVis.value, birthday: bdayVis.value } };
        if (!lk.email) body.email = email.value.trim() || null;
        // a birthday without a year (kept by the apps) stays as it is unless a full date is entered or it is cleared
        if (bday.value) body.birthday = { date: bday.value, yearHidden: hideYear.checked };
        else if (!b || b.year) body.birthday = null;
        return saveProfile('PATCH', PROFILE_API, body).then(function (r) {
          if (r && typeof r === 'object' && body.language && body.language !== LANG) { location.reload(); }
          return done(r);
        });
      },
    });
  }

  /** "Dürfen andere dich an dieser Nummer erkennen?" — once, after the first number is saved. */
  function askRecognition() {
    portalConfirm({ title: T('myprofile.ask.title'), message: T('myprofile.ask.text') + ' ' + T('myprofile.ask.later'), okLabel: T('myprofile.ask.yes'), cancelLabel: T('myprofile.ask.no') })
      .then(function (yes) { saveProfile('PATCH', PROFILE_API, { recognition: { byPhone: !!yes } }, yes ? T('myprofile.rec.on') : T('myprofile.rec.off')); });
  }

  function editPhone(ph) {
    var p = pf.data;
    var kind = el('select', { class: 'pt-grp-select', 'aria-label': T('myprofile.phone.kind') });
    p.options.kinds.forEach(function (k) { kind.appendChild(el('option', { value: k, selected: ph ? ph.kind === k : k === 'mobile' }, T('myprofile.kind.' + k))); });
    var num = el('input', { type: 'tel', class: 'pt-grp-input pt-mono', value: ph ? ph.number || '' : '', maxlength: 40, inputmode: 'tel', autocomplete: 'tel', placeholder: '+49 151 …' });
    var levels = p.family ? ['none', 'family', 'all'] : ['none', 'all'];
    var current = ph ? ph.visibility : 'none';
    var seg = el('div', { class: 'pt-pf-seg', role: 'radiogroup', 'aria-label': T('myprofile.who_sees') });
    var radios = levels.map(function (l) {
      var r = el('input', { type: 'radio', name: 'pt-pf-vis', value: l, checked: l === current });
      seg.appendChild(el('label', { class: 'pt-pf-segbtn' }, [r, el('span', null, T('myprofile.vis_long.' + l))]));
      return r;
    });
    var visHint = el('span', { class: 'pt-small pt-muted pt-block pt-pf-hint', hidden: current !== 'none' }, T('myprofile.vis_none_hint'));
    seg.addEventListener('change', function () { radios.forEach(function (r) { if (r.checked) visHint.hidden = r.value !== 'none'; }); });
    var use = el('input', { type: 'checkbox', role: 'switch', class: 'pt-switch', id: 'pt-pf-use', checked: ph ? ph.useForRecognition : true, 'aria-describedby': 'pt-pf-use-sub' });
    var useSub = ph && ph.confirmed ? T('myprofile.state.' + ph.state) : T('myprofile.phone.unconfirmed_hint');
    var fields = [
      el('div', { class: 'pt-pf-two' }, [field(T('myprofile.phone.kind'), kind), field(T('myprofile.phone.number'), num)]),
      el('span', { class: 'pt-small pt-muted pt-block' }, T('myprofile.phone.number_hint')),
      el('div', { class: 'pt-field-label pt-pf-field' }, [T('myprofile.who_sees'), seg, visHint]),
      el('label', { class: 'pt-pf-switch pt-pf-switch-box', for: 'pt-pf-use' }, [el('span', { class: 'pt-grow' }, [el('b', null, T('myprofile.phone.use')),
        el('span', { class: 'pt-small pt-muted pt-block', id: 'pt-pf-use-sub' }, useSub)]), use]),
    ];
    if (ph) {
      fields.push(el('button', { type: 'button', class: 'pt-btn pt-btn-sm pt-btn-danger pt-pf-remove', on: { click: function () {
        dlg.close();
        portalConfirm({ title: T('myprofile.phone.remove_title'), message: T('myprofile.phone.remove_text'), okLabel: T('myprofile.remove'), danger: true }).then(function (yes) {
          if (yes) saveProfile('DELETE', PROFILE_API + '/phones/' + Number(ph.id), undefined, T('myprofile.phone.removed'));
        });
      } } }, T('myprofile.phone.remove')));
    }
    var first = !ph && !p.phones.length && !p.recognition.phoneAnswered;
    var dlg = grpDialog({
      title: ph ? T('myprofile.phone.edit_title') : T('myprofile.phone.add_title'), okLabel: T('myprofile.save'), fields: fields,
      onOk: function () {
        var vis = 'none';
        radios.forEach(function (r) { if (r.checked) vis = r.value; });
        var body = { kind: kind.value, number: num.value, visibility: vis, useForRecognition: use.checked };
        return saveProfile(ph ? 'PATCH' : 'POST', PROFILE_API + '/phones' + (ph ? '/' + Number(ph.id) : ''), body).then(function (r) {
          if (r && typeof r === 'object' && first) setTimeout(askRecognition, 0);
          return done(r);
        });
      },
    });
  }

  function addEmail() {
    var input = el('input', { type: 'email', class: 'pt-grp-input', maxlength: 255, autocomplete: 'email', placeholder: 'name@example.com' });
    grpDialog({
      title: T('myprofile.email.add'), okLabel: T('myprofile.add'),
      text: pf.data.features.emailConfirm ? T('myprofile.email.add_text') : T('myprofile.email.add_text_nomail'),
      fields: [field(T('myprofile.f.email_more'), input)],
      onOk: function () {
        return saveProfile('POST', PROFILE_API + '/emails', { address: input.value.trim() }).then(function (r) {
          if (r && typeof r === 'object' && r.codeSent && r.email) setTimeout(function () { codeDialog(r.email); }, 0);
          return done(r);
        });
      },
    });
  }

  function codeDialog(e) {
    var input = el('input', { type: 'text', class: 'pt-grp-input pt-mono', maxlength: 6, inputmode: 'numeric', autocomplete: 'one-time-code', pattern: '[0-9]{6}' });
    var resend = el('button', { type: 'button', class: 'pt-linkbtn', on: { click: function () {
      resend.disabled = true;
      saveProfile('POST', PROFILE_API + '/emails/' + Number(e.id) + '/resend', {}, T('myprofile.email.code_sent')).then(function () { resend.disabled = false; });
    } } }, T('myprofile.email.resend'));
    grpDialog({
      title: T('myprofile.email.code_title'), okLabel: T('myprofile.email.confirm'), text: T('myprofile.email.code_text', { address: e.address }),
      fields: [field(T('myprofile.email.code'), input), resend],
      onOk: function () {
        return saveProfile('POST', PROFILE_API + '/emails/' + Number(e.id) + '/confirm', { code: input.value.trim() }, T('myprofile.email.confirmed_toast')).then(done);
      },
    });
  }

  function removeEmail(e) {
    portalConfirm({ title: T('myprofile.email.remove_title'), message: e.address, okLabel: T('myprofile.remove'), danger: true }).then(function (yes) {
      if (yes) saveProfile('DELETE', PROFILE_API + '/emails/' + Number(e.id), undefined, T('myprofile.email.removed'));
    });
  }

  function loadProfile(force) {
    if (!TABS.profile || pf.loading || (pf.data && !force)) return;
    pf.loading = true;
    getJson(PROFILE_API).then(function (res) {
      pf.loading = false;
      if (res.status === 200 && res.body && res.body.ok && res.body.profile) { pf.data = res.body.profile; pf.failed = false; }
      else pf.failed = true;
      renderProfile();
    }).catch(function () { pf.loading = false; pf.failed = true; renderProfile(); });
  }
  // own files that are nowhere any more (GET …/profile/missing-files): said only when there are any
  function loadMissing() {
    var box = $('pt-pf-missing');
    if (!box || !TABS.profile) return;
    getJson(PROFILE_API + '/missing-files').then(function (res) {
      var b = res.status === 200 && res.body && res.body.ok ? res.body : null;
      clear(box);
      show(box, !!(b && b.count));
      if (!b || !b.count) return;
      box.appendChild(el('h2', { class: 'pt-h2', id: 'pt-h-missing' }, T('myprofile.missing.title')));
      box.appendChild(el('p', { class: 'pt-card-lead' }, T('myprofile.missing.lead')));
      box.appendChild(el('ul', { class: 'pt-missing' }, b.files.map(function (f) { return el('li', {}, [el('b', {}, f.path || '–'), el('span', { class: 'pt-small pt-muted pt-block' }, f.plugin),
        f.goneAt ? el('span', { class: 'pt-small pt-muted pt-block pt-gone' }, T('myprofile.missing.gone', { at: fmtDate(f.goneAt) })) : null]); })));
      if (b.count > b.files.length) box.appendChild(el('p', { class: 'pt-small pt-muted' }, T('myprofile.missing.more', { n: b.count - b.files.length })));
      if (b.gone) box.appendChild(el('button', { type: 'button', class: 'pt-btn pt-btn-sm', id: 'pt-pf-missing-clear', on: { click: function () {
        portalConfirm({ title: T('myprofile.missing.clear_title'), message: T('myprofile.missing.clear_text'), okLabel: T('myprofile.missing.clear'), danger: true }).then(function (yes) {
          if (yes) send('DELETE', PROFILE_API + '/missing-files').then(loadMissing);
        });
      } } }, T('myprofile.missing.clear')));
    }).catch(function () { show(box, false); });
  }
  onPanel(function (id) { if (id === 'profil') { loadProfile(false); loadMissing(); } });

  // ═══ Mein Profil › Meine Orte (docs/feature-user-profile.md "Meine Orte") ═══
  // A page without a tab (#orte). Left the list of the own places — or the
  // form of one place —, right the map (Leaflet, loaded when the page opens
  // first; tiles through the server's relay CTX.tiles). A click on the map
  // starts a new place there, or moves the point of the place being edited.
  // No place without a point: "Speichern" stays off until there is one.
  // The address search asks the server (GET …/places/search) on an explicit
  // search only — never while typing (OpenStreetMap's usage policy).
  var PLACES_API = '/api/v1/portal/me/profile/places';
  var SEARCH_API = '/api/v1/portal/me/places/search';
  var PL_IC = {
    home: 'M3 11.5L12 4l9 7.5M5.5 10v10h13V10M10 20v-5h4v5',
    work: 'M4 8h16v11H4zM9 8V5h6v3M4 13h16',
    school: 'M2 9l10-5 10 5-10 5-10-5zM6 11v5c3 2 9 2 12 0v-5',
    gym: 'M3 10v4M6 8v8M18 8v8M21 10v4M6 12h12',
    shop: 'M5 8h14l-1 12H6L5 8zM9 8a3 3 0 0 1 6 0',
    family: 'M16 19v-1a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v1M9.5 10a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM21 19v-1a3.5 3.5 0 0 0-2.5-3.4M15.5 4.2a3 3 0 0 1 0 5.6',
    pin: 'M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21zM12 7.5a2 2 0 1 0 0 4 2 2 0 0 0 0-4z',
    edit: 'M4 20h4L19 9l-4-4L4 16v4zM14 6l4 4',
    trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
    back: 'M15 6l-6 6 6 6',
    search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4',
    point: 'M12 3v3M12 18v3M3 12h3M18 12h3M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z',
  };
  var pl = { data: null, loading: false, failed: false, edit: null, map: null, layer: null, editLayer: null, leaflet: null, results: null, searching: false };

  function plMeta(p) {
    var bits = [];
    if (p.address) bits.push(p.address);
    bits.push(T('myprofile.places.radius_m', { m: p.radiusM }));
    return bits.join(' · ');
  }
  function plUsage(u) {
    var kindKey = 'myprofile.places.kind.' + u.kind;
    var kind = T(kindKey) === kindKey ? u.kind : T(kindKey);
    return (u.pluginName || u.plugin) + ' · ' + u.count + ' × ' + kind;
  }

  // Leaflet once: the vendored script and the stylesheet of the plugin frames (same origin, 'self' in the CSP).
  function loadLeaflet() {
    if (pl.leaflet) return pl.leaflet;
    pl.leaflet = new Promise(function (resolve, reject) {
      if (window.L) { resolve(window.L); return; }
      if (!doc.querySelector('link[data-pt-leaflet]')) {
        var css = doc.createElement('link');
        css.rel = 'stylesheet';
        css.href = '/plugins/_shared/leaflet/leaflet.css';
        css.setAttribute('data-pt-leaflet', '');
        doc.head.appendChild(css);
      }
      var s = doc.createElement('script');
      s.src = '/vendor/leaflet/leaflet.js';
      s.onload = function () { if (window.L) resolve(window.L); else reject(new Error('leaflet')); };
      s.onerror = function () { reject(new Error('leaflet')); };
      doc.head.appendChild(s);
    });
    pl.leaflet.catch(function () { pl.leaflet = null; });
    return pl.leaflet;
  }

  function plColor() {
    var v = '';
    try { v = getComputedStyle(doc.documentElement).getPropertyValue('--teal').trim(); } catch (_) { v = ''; }
    return v || '#0e9b8a';
  }

  function ensureMap() {
    var host = $('pt-pl-map');
    if (!host || !CTX.tiles) return Promise.resolve(null);
    if (pl.map) { pl.map.invalidateSize(); return Promise.resolve(pl.map); }
    return loadLeaflet().then(function (L) {
      if (pl.map) return pl.map;
      pl.map = L.map(host, { zoomControl: true, attributionControl: true, scrollWheelZoom: true });
      L.tileLayer(CTX.tiles, { maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>' }).addTo(pl.map);
      pl.map.setView([51.16, 10.45], 5);
      pl.layer = L.layerGroup().addTo(pl.map);
      pl.editLayer = L.layerGroup().addTo(pl.map);
      pl.map.on('click', function (e) {
        var ll = { lat: Math.round(e.latlng.lat * 1e6) / 1e6, lon: Math.round(e.latlng.lng * 1e6) / 1e6 };
        if (pl.edit) { setEditPoint(ll); return; }
        openPlace(null, ll);
      });
      return pl.map;
    }).catch(function () { show($('pt-pl-maphint'), true); setText('pt-pl-maphint', T('myprofile.places.map_failed')); return null; });
  }

  function drawPlaces(fit) {
    if (!pl.map || !window.L) return;
    var L = window.L;
    pl.layer.clearLayers();
    var color = plColor();
    var list = (pl.data && pl.data.places) || [];
    var bounds = [];
    list.forEach(function (p) {
      if (pl.edit && pl.edit.id === p.id) return;
      var c = L.circle([p.lat, p.lon], { radius: p.radiusM, color: color, weight: 1.5, fillColor: color, fillOpacity: 0.12 });
      var m = L.circleMarker([p.lat, p.lon], { radius: 6, color: '#fff', weight: 2, fillColor: color, fillOpacity: 1 });
      // a click on a place opens it — not "new place here"
      [c, m].forEach(function (x) { x.on('click', function (e) { L.DomEvent.stopPropagation(e); if (!pl.edit) openPlace(p); }); x.addTo(pl.layer); });
      // a DOM node, never markup: Leaflet would put a string into innerHTML
      m.bindTooltip(el('span', null, p.name));
      bounds.push([p.lat, p.lon]);
    });
    if (fit && bounds.length) pl.map.fitBounds(bounds, { padding: [40, 40], maxZoom: 15 });
  }

  function drawEdit(fit) {
    if (!pl.map || !window.L) return;
    var L = window.L;
    pl.editLayer.clearLayers();
    var e = pl.edit;
    if (!e || e.lat == null) return;
    var coral = '';
    try { coral = getComputedStyle(doc.documentElement).getPropertyValue('--coral').trim(); } catch (_) { coral = ''; }
    coral = coral || '#d9602f';
    L.circle([e.lat, e.lon], { radius: e.radiusM, color: coral, weight: 2, fillColor: coral, fillOpacity: 0.15, interactive: false }).addTo(pl.editLayer);
    L.circleMarker([e.lat, e.lon], { radius: 7, color: '#fff', weight: 2, fillColor: coral, fillOpacity: 1, interactive: false }).addTo(pl.editLayer);
    if (fit) pl.map.setView([e.lat, e.lon], Math.max(pl.map.getZoom(), 15));
  }

  function renderPlaces() {
    var host = $('pt-pl-side');
    if (!host) return;
    clear(host);
    if (pl.edit) { host.appendChild(placeForm()); return; }
    var d = pl.data;
    if (!d) {
      host.appendChild(el('div', { class: 'pt-card pt-pad' }, pl.failed
        ? [T('myprofile.places.load_failed') + ' ', el('button', { type: 'button', class: 'pt-linkbtn', on: { click: function () { loadPlaces(true); } } }, T('portal.notify.retry'))]
        : empty(T('portal.loading'))));
      return;
    }
    var addBtn = $('pt-pl-add');
    if (addBtn) addBtn.disabled = d.places.length >= d.limits.places;
    var card = el('section', { class: 'pt-card pt-pl-list', 'aria-labelledby': 'pt-h-pl-list' }, [
      el('div', { class: 'pt-pf-head' }, [el('h2', { class: 'pt-h2', id: 'pt-h-pl-list' }, T('myprofile.places.mine', { n: d.places.length }))]),
    ]);
    if (!d.places.length) card.appendChild(el('div', { class: 'pt-pf-empty' }, T('myprofile.places.none')));
    d.places.forEach(function (p) {
      var used = (p.usedBy || []).reduce(function (n, u) { return n + u.count; }, 0);
      card.appendChild(el('button', { type: 'button', class: 'pt-pl-item', 'data-id': String(p.id), on: { click: function () { openPlace(p); } } }, [
        el('span', { class: 'pt-pl-ic', 'aria-hidden': 'true' }, icon(PL_IC[p.icon] || PL_IC.pin, 18)),
        el('span', { class: 'pt-grow pt-pl-text' }, [
          el('b', { class: 'pt-block' }, p.name),
          el('span', { class: 'pt-small pt-muted pt-block' }, plMeta(p)),
          used ? el('span', { class: 'pt-small pt-pl-used pt-block' }, T('myprofile.places.used_n', { n: used })) : null,
        ]),
        visChip(p.visibility),
      ]));
    });
    card.appendChild(el('p', { class: 'pt-pl-foot' }, T('myprofile.places.foot')));
    host.appendChild(card);
  }

  /** The form of one place (pl.edit: { id|null, name, icon, lat, lon, radiusM, address, visibility, usedBy }). */
  function placeForm() {
    var e = pl.edit;
    var d = pl.data || { limits: { name: 60, address: 200, radius: { min: 50, max: 2000 } }, options: { icons: ['pin'] }, family: false, search: 'off' };
    var lim = d.limits;
    var card = el('section', { class: 'pt-card pt-pl-form', 'aria-labelledby': 'pt-h-pl-form' });
    var head = el('div', { class: 'pt-pf-head' }, [
      el('button', { type: 'button', class: 'pt-btn pt-btn-sm pt-pf-iconbtn', 'aria-label': T('myprofile.places.back'), title: T('myprofile.places.back'), on: { click: closePlace } }, icon(PL_IC.back, 16)),
      el('h2', { class: 'pt-h2', id: 'pt-h-pl-form' }, e.id ? T('myprofile.places.edit_title') : T('myprofile.places.new_title')),
      e.id ? el('button', { type: 'button', class: 'pt-btn pt-btn-sm pt-btn-danger pt-pf-iconbtn pt-pl-del', id: 'pt-pl-delete', 'aria-label': T('myprofile.places.delete'), title: T('myprofile.places.delete'), on: { click: function () { deletePlace(e); } } }, icon(PL_IC.trash, 16)) : null,
    ]);
    card.appendChild(head);
    var body = el('div', { class: 'pt-pl-body' });
    card.appendChild(body);

    // ── the point: address search, map, "Auf der Karte" ──
    if (d.search !== 'off') {
      var q = el('input', { type: 'search', class: 'pt-grp-input', id: 'pt-pl-q', maxlength: 120, placeholder: T('myprofile.places.search_ph'), 'aria-label': T('myprofile.places.search'), autocomplete: 'off' });
      var go = el('button', { type: 'submit', class: 'pt-btn pt-btn-sm pt-pf-iconbtn', 'aria-label': T('myprofile.places.search'), title: T('myprofile.places.search') }, icon(PL_IC.search, 16));
      var form = el('form', { class: 'pt-pl-search', role: 'search' }, [q, go]);
      form.addEventListener('submit', function (ev) { ev.preventDefault(); runSearch(q.value, go); });
      body.appendChild(form);
      var res = el('div', { class: 'pt-pl-results', id: 'pt-pl-results' });
      body.appendChild(res);
      renderResults(res);
    }
    var pointLine = el('p', { class: 'pt-pl-point', id: 'pt-pl-point', 'data-tone': e.lat == null ? 'warn' : 'good' }, [icon(PL_IC.point, 14),
      e.lat == null ? T('myprofile.places.no_point') : T('myprofile.places.point', { lat: e.lat.toFixed(5), lon: e.lon.toFixed(5) })]);
    body.appendChild(pointLine);

    // ── name, symbol, radius, who sees it, address ──
    var name = textInput(e.name, lim.name, { id: 'pt-pl-name', autocomplete: 'off' });
    name.addEventListener('input', function () { e.name = name.value; syncSave(); });
    body.appendChild(field(T('myprofile.places.name'), name));
    var icons = el('div', { class: 'pt-pl-icons', role: 'radiogroup', 'aria-label': T('myprofile.places.icon') });
    (d.options.icons || []).forEach(function (k) {
      var r = el('input', { type: 'radio', name: 'pt-pl-icon', value: k, checked: e.icon === k, 'aria-label': T('myprofile.places.icon.' + k) });
      r.addEventListener('change', function () { if (r.checked) e.icon = k; });
      icons.appendChild(el('label', { class: 'pt-pl-iconbtn', title: T('myprofile.places.icon.' + k) }, [r, el('span', null, icon(PL_IC[k] || PL_IC.pin, 18))]));
    });
    body.appendChild(el('div', { class: 'pt-field-label pt-pf-field' }, [T('myprofile.places.icon'), icons]));
    var out = el('b', { class: 'pt-pl-rv', id: 'pt-pl-radius-v' }, T('myprofile.places.radius_m', { m: e.radiusM }));
    var range = el('input', { type: 'range', class: 'pt-pl-range', id: 'pt-pl-radius', min: lim.radius.min, max: lim.radius.max, step: 10, value: String(e.radiusM), 'aria-valuetext': T('myprofile.places.radius_m', { m: e.radiusM }) });
    range.addEventListener('input', function () {
      e.radiusM = Number(range.value);
      out.textContent = T('myprofile.places.radius_m', { m: e.radiusM });
      range.setAttribute('aria-valuetext', out.textContent);
      drawEdit(false);
    });
    body.appendChild(el('label', { class: 'pt-field-label pt-pf-field', for: 'pt-pl-radius' }, [el('span', { class: 'pt-pl-rl' }, [T('myprofile.places.radius'), out]), range]));
    var levels = d.family ? ['self', 'family', 'all'] : ['self', 'all'];
    if (levels.indexOf(e.visibility) < 0) levels.splice(1, 0, e.visibility);
    var seg = el('div', { class: 'pt-pf-seg', role: 'radiogroup', 'aria-label': T('myprofile.places.who_sees') });
    levels.forEach(function (l) {
      var r = el('input', { type: 'radio', name: 'pt-pl-vis', value: l, checked: l === e.visibility });
      r.addEventListener('change', function () { if (r.checked) e.visibility = l; });
      seg.appendChild(el('label', { class: 'pt-pf-segbtn' }, [r, el('span', null, T('myprofile.places.vis.' + l))]));
    });
    body.appendChild(el('div', { class: 'pt-field-label pt-pf-field' }, [T('myprofile.places.who_sees'), seg]));
    var addr = textInput(e.address, lim.address, { id: 'pt-pl-address', autocomplete: 'off' });
    addr.addEventListener('input', function () { e.address = addr.value; });
    body.appendChild(field(T('myprofile.places.address'), addr, T('myprofile.places.address_hint')));

    // ── "Genutzt von" ──
    if (e.id) {
      var used = e.usedBy || [];
      body.appendChild(el('div', { class: 'pt-pl-usedby' }, [
        el('b', { class: 'pt-block' }, T('myprofile.places.used_by')),
        used.length ? el('ul', { class: 'pt-pl-usedlist' }, used.map(function (u) { return el('li', null, plUsage(u)); }))
          : el('span', { class: 'pt-small pt-muted pt-block' }, T('myprofile.places.unused')),
        used.length ? el('span', { class: 'pt-small pt-muted pt-block' }, T('myprofile.places.used_hint')) : null,
      ]));
    }
    var err = el('p', { class: 'pt-pl-err', id: 'pt-pl-err', role: 'alert', hidden: true });
    body.appendChild(err);
    var save = el('button', { type: 'button', class: 'pt-btn pt-btn-primary', id: 'pt-pl-save', on: { click: function () { savePlace(save, err); } } }, T('myprofile.save'));
    var cancel = el('button', { type: 'button', class: 'pt-btn', on: { click: closePlace } }, T('portal.cancel'));
    body.appendChild(el('div', { class: 'pt-pl-actions' }, [cancel, save]));
    pl.saveBtn = save;
    syncSave();
    return card;
  }

  function syncSave() {
    var e = pl.edit;
    if (pl.saveBtn && e) pl.saveBtn.disabled = e.lat == null || !String(e.name || '').trim();
  }

  function setEditPoint(ll, address) {
    var e = pl.edit;
    if (!e) return;
    e.lat = ll.lat; e.lon = ll.lon;
    if (address != null) {
      e.address = address;
      var a = $('pt-pl-address');
      if (a) a.value = address;
    }
    var line = $('pt-pl-point');
    if (line) {
      line.setAttribute('data-tone', 'good');
      clear(line).appendChild(icon(PL_IC.point, 14));
      line.appendChild(doc.createTextNode(T('myprofile.places.point', { lat: e.lat.toFixed(5), lon: e.lon.toFixed(5) })));
    }
    syncSave();
    drawEdit(address != null);
  }

  function renderResults(box) {
    if (!box) return;
    clear(box);
    var r = pl.results;
    if (pl.searching) { box.appendChild(el('p', { class: 'pt-small pt-muted' }, T('myprofile.places.searching'))); return; }
    if (!r) return;
    if (r.error) { box.appendChild(el('p', { class: 'pt-small pt-pl-err' }, r.error)); return; }
    if (!r.results.length) { box.appendChild(el('p', { class: 'pt-small pt-muted' }, T('myprofile.places.no_results'))); return; }
    var list = el('ul', { class: 'pt-pl-reslist' });
    r.results.forEach(function (h) {
      list.appendChild(el('li', null, el('button', { type: 'button', class: 'pt-pl-res', on: { click: function () {
        if (pl.edit && !String(pl.edit.name || '').trim()) {
          pl.edit.name = h.name;
          var n = $('pt-pl-name');
          if (n) n.value = h.name;
        }
        pl.results = null;
        renderResults($('pt-pl-results'));
        setEditPoint({ lat: h.lat, lon: h.lon }, h.address || h.name);
      } } }, [el('b', { class: 'pt-block' }, h.name), el('span', { class: 'pt-small pt-muted pt-block' }, h.address || '')])));
    });
    box.appendChild(list);
    if (r.attribution) box.appendChild(el('a', { class: 'pt-small pt-muted pt-pl-attr', href: r.attribution.url, target: '_blank', rel: 'noopener noreferrer' }, r.attribution.text));
  }

  function runSearch(text, btn) {
    var q = String(text || '').trim();
    if (q.length < 3) { pl.results = { error: T('myprofile.places.search_short'), results: [] }; renderResults($('pt-pl-results')); return; }
    var url = SEARCH_API + '?q=' + encodeURIComponent(q);
    if (pl.map) {
      var c = pl.map.getCenter();
      url += '&near=' + encodeURIComponent(c.lat.toFixed(2) + ',' + c.lng.toFixed(2));
    }
    pl.searching = true;
    btn.disabled = true;
    renderResults($('pt-pl-results'));
    getJson(url).then(function (res) {
      pl.searching = false;
      btn.disabled = false;
      if (res.status === 200 && res.body && res.body.ok) pl.results = { results: res.body.results || [], attribution: res.body.attribution };
      else pl.results = { error: pfError(res), results: [] };
      renderResults($('pt-pl-results'));
    }).catch(function () { pl.searching = false; btn.disabled = false; pl.results = { error: T('myprofile.err.failed'), results: [] }; renderResults($('pt-pl-results')); });
  }

  function openPlace(p, at) {
    var d = pl.data;
    if (!p && d && d.places.length >= d.limits.places) { toast(T('myprofile.places.err.limit'), 'error'); return; }
    var def = d ? d.limits.radius.default : 150;
    pl.edit = p ? { id: p.id, name: p.name, icon: p.icon, lat: p.lat, lon: p.lon, radiusM: p.radiusM, address: p.address || '', visibility: p.visibility, usedBy: p.usedBy || [] }
      : { id: null, name: '', icon: 'pin', lat: at ? at.lat : null, lon: at ? at.lon : null, radiusM: def, address: '', visibility: 'self', usedBy: [] };
    pl.results = null;
    renderPlaces();
    drawPlaces(false);
    drawEdit(!!(p || at));
    var n = $('pt-pl-name');
    if (n) { try { n.focus({ preventScroll: true }); } catch (_) { n.focus(); } }
  }

  function closePlace() {
    pl.edit = null;
    pl.saveBtn = null;
    pl.results = null;
    if (pl.editLayer) pl.editLayer.clearLayers();
    renderPlaces();
    drawPlaces(false);
  }

  function savePlace(btn, err) {
    var e = pl.edit;
    if (!e || e.lat == null) return;
    var body = { name: String(e.name || '').trim(), icon: e.icon, lat: e.lat, lon: e.lon, radiusM: e.radiusM, visibility: e.visibility, address: String(e.address || '').trim() || null };
    btn.disabled = true;
    err.hidden = true;
    send(e.id ? 'PATCH' : 'POST', PLACES_API + (e.id ? '/' + Number(e.id) : ''), body).then(function (res) {
      if (res.status >= 200 && res.status < 300 && res.body && res.body.ok) {
        toast(T('myprofile.places.saved'));
        pl.edit = null;
        pl.saveBtn = null;
        if (pl.editLayer) pl.editLayer.clearLayers();
        loadPlaces(true);
        return;
      }
      btn.disabled = false;
      err.textContent = pfError(res);
      err.hidden = false;
    }).catch(function () { btn.disabled = false; err.textContent = T('myprofile.err.failed'); err.hidden = false; });
  }

  function deletePlace(e) {
    var used = e.usedBy || [];
    var msg = used.length
      ? T('myprofile.places.delete_used', { list: used.map(plUsage).join(', ') })
      : T('myprofile.places.delete_text');
    portalConfirm({ title: T('myprofile.places.delete_title', { name: e.name }), message: msg, okLabel: T('myprofile.places.delete'), danger: true }).then(function (yes) {
      if (!yes) return;
      send('DELETE', PLACES_API + '/' + Number(e.id) + (used.length ? '?force=1' : '')).then(function (res) {
        if (res.status === 200 && res.body && res.body.ok) {
          toast(T('myprofile.places.deleted'));
          closePlace();
          loadPlaces(true);
          return;
        }
        // in use since the page was loaded: ask once more, with what uses it now
        if (res.status === 409 && res.body && res.body.code === 'IN_USE') {
          e.usedBy = res.body.usedBy || [];
          deletePlace(e);
          return;
        }
        toast(pfError(res), 'error');
      }).catch(function () { toast(T('myprofile.err.failed'), 'error'); });
    });
  }

  function loadPlaces(force) {
    if (!TABS.profile || pl.loading || (pl.data && !force)) return;
    pl.loading = true;
    getJson(PLACES_API).then(function (res) {
      pl.loading = false;
      if (res.status === 200 && res.body && res.body.ok) { pl.data = res.body; pl.failed = false; }
      else pl.failed = true;
      if (!pl.edit) renderPlaces();
      drawPlaces(!force);
    }).catch(function () { pl.loading = false; pl.failed = true; renderPlaces(); });
  }
  (function wirePlaces() {
    var add = $('pt-pl-add');
    if (add) add.addEventListener('click', function () { openPlace(null, null); });
  })();
  onPanel(function (id) {
    if (id !== 'orte') return;
    loadPlaces(false);
    ensureMap().then(function () { drawPlaces(true); drawEdit(false); });
  });

  // Kiosk device (docs/feature-kiosk-devices.md): "Abmelden" unpairs the
  // tablet for good — ask first (a tap on a wall tablet is easy).
  (function wireKioskLogout() {
    var form = $('pt-kiosk-logout');
    if (!form) return;
    var confirmed = false;
    form.addEventListener('submit', function (e) {
      if (confirmed) return;
      e.preventDefault();
      portalConfirm({ title: T('portal.kiosk.logout'), message: form.getAttribute('data-confirm') || '', okLabel: T('portal.kiosk.logout_ok'), danger: true })
        .then(function (yes) { if (yes) { confirmed = true; window.dispatchEvent(new Event('gc:signing-out')); form.submit(); } });
    });
  })();

  // ─── Direct links into a plugin tab ────────────────────────────────────
  // "/portal?<key>=<value>#plg-<id>" (a plugin's own direct link, e.g. a file
  // in Drive): the query reaches that tab's frame ("/portal/plugins/<id>/
  // frame?<key>=<value>"), which reads it from its own location. Simple keys
  // and short values only; afterwards the address bar keeps just the hash.
  (function () {
    var tab = location.hash.slice(1);
    if (!location.search || !/^plg-[a-z0-9]+(-[a-z0-9]+)*$/.test(tab)) return;
    var panel = doc.getElementById('panel-' + tab);
    var f = panel && panel.querySelector('iframe[data-plugin-frame]');
    if (!f) return;
    var q = [];
    try {
      new URLSearchParams(location.search).forEach(function (v, k) {
        if (q.length < 8 && k !== 'section' && /^[a-z][A-Za-z0-9_]{0,31}$/.test(k) && v.length <= 200) q.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
      });
    } catch (_) { return; }
    var src = f.getAttribute('src') || '';
    if (q.length && src) f.setAttribute('src', src + (src.indexOf('?') < 0 ? '?' : '&') + q.join('&'));
    try { history.replaceState(null, '', location.pathname + location.hash); } catch (_) { /* keeps the query */ }
  })();

  // ─── Boot ───────────────────────────────────────────────────────────────
  activate(location.hash.slice(1) || 'start');
  loadDevice();
  loadTraffic();
  loadServices();
  // Own profile picture and favourite colour on "Mein Profil"
  // (docs/feature-avatars.md; signed in, never on a kiosk device).
  (function initLook() {
    var host = $('pt-look');
    if (!host || !CTX.canEditLook || !window.GCAvatar) return;
    lookEditor = window.GCAvatar.editor(host, {
      urls: { profile: '/api/v1/portal/me/profile', avatar: '/api/v1/portal/me/avatar', color: '/api/v1/portal/me/color' },
      csrf: function () { return CTX.csrf || ''; },
      T: function (k) { return T(k); },
      toast: function (text, tone) { toast(text, tone === 'success' ? null : tone); },
      confirm: function (text) { return portalConfirm({ title: T('avatar.remove'), message: text, okLabel: T('avatar.remove'), danger: true }); },
      help: 'avatar.color_help',
      buttonClass: 'pt-btn pt-btn-sm',
      ghostClass: 'pt-btn pt-btn-sm',
      onChange: function (look) { window.GCAvatar.paint($('pt-avatar'), look); window.GCAvatar.paint($('pt-pf-avatar'), look); },
    });
  })();
  loadDevices();
  loadPluginStart();
  bootNotify();
})();
