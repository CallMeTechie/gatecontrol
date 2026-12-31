/* The SSH terminal page of gc.remote (templates/aurora/pages/remote-term.njk, stage 3):
   xterm.js on the WebSocket /api/v1/remote/ssh-tunnel, protocol gc-term.v1 (services/remote/term.js).
   A recorded session shows its hint first and a red dot while it runs; the first connection to a
   device asks for the host key; a lost connection reconnects (tmux keeps the session on the device). */
(function () {
  'use strict';
  var K = window.GCTermKit;
  var cfg = JSON.parse(document.getElementById('rterm-cfg').textContent);
  var i18n = JSON.parse(document.getElementById('rterm-i18n').textContent);
  // Fernwartung per SSH of a gateway: the core's texts (services/gatewaySsh) over those of the plugin
  var gwI18n = document.getElementById('rterm-i18n-gw');
  if (gwI18n) { try { var o = JSON.parse(gwI18n.textContent); Object.keys(o).forEach(function (k) { i18n[k] = o[k]; }); } catch (e) { /* plugin texts */ } }
  var ref = typeof cfg.ref === 'string' && /^[A-Za-z0-9_-]{43}$/.test(cfg.ref) ? cfg.ref : null;
  var view = cfg.mode === 'view';
  var $ = function (id) { return document.getElementById(id); };
  var T = function (k) { return i18n[k] != null ? String(i18n[k]) : k; };

  var FONT = '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  var term = new window.Terminal({
    cursorBlink: !view, disableStdin: view, scrollback: 5000, convertEol: false, allowProposedApi: false, macOptionClickForcesSelection: true,
    fontFamily: FONT, fontSize: 14,
    theme: { background: '#0d1117', foreground: '#d7dde4', cursor: '#6ee7b7' },
  });
  var fit = new window.FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open($('rterm-host'));
  try { fit.fit(); } catch (e) { /* hidden */ }
  // The font may arrive after the first measuring: the cells then have the width of another one, and the number of
  // columns is wrong until the window changes. Another value of the option makes xterm measure again.
  if (document.fonts && document.fonts.load) {
    Promise.all(['', 'bold '].map(function (w) { return document.fonts.load(w + '14px "JetBrains Mono"'); })).then(function () {
      term.options.fontFamily = FONT + ', monospace';
      try { fit.fit(); } catch (e) { /* hidden */ }
    }).catch(function () { /* the other font stays, as measured */ });
  }

  var PILL = { connecting: 'rdp-pill--connecting', connected: 'rdp-pill--connected', reconnecting: 'rdp-pill--reconnect', disconnected: 'rdp-pill--disconnect', error: 'rdp-pill--error' };
  function state(s, text) {
    $('rterm-pill').className = 'rdp-pill ' + (PILL[s] || PILL.disconnected);
    $('rterm-status').textContent = text || T(s);
    $('rterm-pill-dot').className = s === 'reconnecting' ? 'rdp-spin' : 'rdp-dot';
  }
  function show(id, on) { $(id).style.display = on ? 'flex' : 'none'; }

  var ws = null;
  var attempt = 0;
  var stopped = false;
  var exited = false;
  var inTmux = false;
  var retryTimer = null;
  var pingTimer = null;
  var enc = new TextEncoder();

  function fail(code) {
    stopped = true;
    clearTimeout(retryTimer);
    show('rterm-reconnect', false);
    show('rterm-hostkey', false);
    state('error');
    $('rterm-error-cause').textContent = code || 'failed';
    $('rterm-error-text').textContent = T(K.errorKey(code));
    show('rterm-error', true);
  }

  /** The session is over: what stands in the terminal stays readable, below it why and the way back in. */
  function over(m) {
    var own = i18n['exited_' + m.reason] != null; // a gateway: the core's sentence stands in the pill
    var e = K.ending(m, inTmux);
    state('disconnected', own ? T('exited_' + m.reason) : T('exited'));
    $('rterm-ended-text').textContent = own || !e.why ? '' : T(e.why);
    $('rterm-again').hidden = !e.again;
    show('rterm-ended', e.again || (!own && !!e.why));
    if (e.again) $('rterm-again').focus();
  }

  function mint() {
    return fetch('/remote/session/' + ref + '/token', { method: 'POST', headers: { 'X-CSRF-Token': cfg.csrf }, credentials: 'same-origin' })
      .then(function (r) {
        return r.json().then(function (b) {
          if (!r.ok || !b.ok) { var e = new Error(b.error || 'mint failed'); e.code = b.error || (r.status === 429 ? 'limit_reached' : 'failed'); e.status = r.status; throw e; }
          return b;
        });
      });
  }

  function sendJson(o) { try { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); } catch (e) { /* closed */ } }

  var ready = false; // the shell takes what is typed
  function connect() {
    ready = false;
    if (!ref) { fail('not_found'); return; }
    stopped = false;
    exited = false;
    show('rterm-error', false);
    show('rterm-ended', false);
    state(attempt ? 'reconnecting' : 'connecting');
    mint().then(function (tk) {
      if (stopped) return;
      var url = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + tk.wsPath;
      ws = new WebSocket(url, [K.PROTOCOL, 'token.' + tk.token]);
      ws.binaryType = 'arraybuffer';
      ws.onopen = function () {
        try { fit.fit(); } catch (e) { /* hidden */ }
        sendJson({ t: 'hello', cols: term.cols, rows: term.rows, term: 'xterm-256color' });
        clearInterval(pingTimer);
        pingTimer = setInterval(function () { sendJson({ t: 'ping' }); }, 25000);
      };
      ws.onmessage = function (ev) {
        if (typeof ev.data !== 'string') { term.write(new Uint8Array(ev.data)); return; }
        var m = K.parseFrame(ev.data);
        if (!m) return;
        if (m.t === 'hostkey') {
          $('rterm-fp').textContent = K.fingerprintText(m.hostKey);
          show('rterm-reconnect', false);
          show('rterm-hostkey', true);
          $('rterm-trust').focus();
        } else if (m.t === 'ready') {
          attempt = 0;
          ready = true;
          show('rterm-reconnect', false);
          show('rterm-hostkey', false);
          state('connected');
          var note = [];
          inTmux = !!(m.tmux && m.tmux.session);
          if (m.tmux && m.tmux.session) note.push(T('tmux_on').split('{{name}}').join(m.tmux.session));
          else if (m.tmux && m.tmux.available === false) note.push(T('no_tmux'));
          if (view) note.push(T('view_only'));
          $('rterm-note').textContent = note.join(' · ');
          $('rterm-note').title = note.join(' · ');
          if (!view) term.focus();
        } else if (m.t === 'exit') {
          exited = true;
          over(m);
        } else if (m.t === 'error') {
          if (K.isFinal(m.code)) fail(m.code);
          else $('rterm-reconnect-sub').textContent = m.code;
        }
      };
      ws.onclose = function () {
        clearInterval(pingTimer);
        ws = null;
        if (stopped) return;
        if (exited) { show('rterm-error', false); return; }
        var wait = K.backoff(attempt++);
        if (wait == null) { fail('failed'); return; }
        state('reconnecting');
        show('rterm-reconnect', true);
        retryTimer = setTimeout(connect, wait);
      };
    }).catch(function (e) {
      if (K.isFinal(e.code) || e.status === 404 || e.status === 403) { fail(e.code); return; }
      var wait = K.backoff(attempt++);
      if (wait == null) { fail(e.code); return; }
      state('reconnecting');
      show('rterm-reconnect', true);
      retryTimer = setTimeout(connect, wait);
    });
  }

  term.onData(function (d) { if (!view && ws && ws.readyState === 1) ws.send(enc.encode(d)); });
  term.onBinary(function (d) {
    if (view || !ws || ws.readyState !== 1) return;
    var b = new Uint8Array(d.length);
    for (var i = 0; i < d.length; i++) b[i] = d.charCodeAt(i) & 255;
    ws.send(b);
  });
  term.onResize(function (s) { sendJson({ t: 'resize', cols: s.cols, rows: s.rows }); });
  var resizeTimer = null;
  window.addEventListener('resize', function () { clearTimeout(resizeTimer); resizeTimer = setTimeout(function () { try { fit.fit(); } catch (e) { /* hidden */ } }, 80); });

  $('rterm-trust').addEventListener('click', function () { show('rterm-hostkey', false); sendJson({ t: 'trust' }); });
  $('rterm-distrust').addEventListener('click', function () { show('rterm-hostkey', false); sendJson({ t: 'distrust' }); });
  $('rterm-retry').addEventListener('click', function () { attempt = 0; connect(); });
  $('rterm-again').addEventListener('click', function () { attempt = 0; connect(); });
  /* fixed addresses only — never one taken from the page */
  $('rterm-back').addEventListener('click', function () { location.href = cfg.back === 'gateways' ? '/gateways' : '/portal'; });
  $('rterm-btn-fullscreen').addEventListener('click', function () {
    var el = document.documentElement;
    if (document.fullscreenElement) document.exitFullscreen(); else if (el.requestFullscreen) el.requestFullscreen();
  });
  /**
   * Text into the line that is being typed, as if pasted → was it taken? Never anything that could send the line off: a
   * line break or another control character is refused, whatever the caller did (remote-files-page.js: a path).
   */
  window.GCTerm = { insert: view ? null : function (text) {
    if (typeof text !== 'string' || !text || text.length > 65536 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(text)) return false;
    if (!ws || ws.readyState !== 1 || !ready) return false;
    term.paste(text);
    term.focus();
    return true;
  } };
  // marking, copy and paste: remote-term-copy.js
  window.GCTermCopy.attach({ term: term, host: $('rterm-host'), view: view, T: T });
  $('rterm-btn-disconnect').addEventListener('click', function () {
    stopped = true;
    clearTimeout(retryTimer);
    if (ws && ws.readyState === 1) sendJson({ t: 'bye' }); else state('disconnected');
  });
  window.addEventListener('beforeunload', function () { stopped = true; if (ws) { try { ws.close(); } catch (e) { /* closed */ } } });

  // ─── A gateway opened from the plugin „Fernzugriff“: the fresh confirmation of the core first (version 11) ───
  function post(path, body) {
    return fetch('/remote/session/' + ref + path, {
      method: 'POST', credentials: 'same-origin', headers: { 'X-CSRF-Token': cfg.csrf, 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
    }).then(function (r) {
      return r.json().then(function (b) {
        if (!r.ok || !b.ok) { var e = new Error(b.error || 'failed'); e.code = b.error || (r.status === 429 ? 'rate_limited' : 'generic'); throw e; }
        return b;
      }, function () { var e = new Error('failed'); e.code = r.status === 429 ? 'rate_limited' : 'generic'; throw e; });
    });
  }

  function confirmFirst() {
    var how = $('rterm-confirm-how');
    var err = $('rterm-confirm-err');
    var ok = $('rterm-confirm-ok');
    var rec = $('rterm-confirm-rec');
    var method = 'password';
    var opts = null;
    var input = null;
    function showErr(code) {
      var k = 'confirm_err.' + code;
      err.textContent = i18n[k] != null ? T(k) : T('confirm_generic');
      err.hidden = false;
    }
    function begin() {
      ok.disabled = true;
      how.textContent = T('confirm_loading');
      post('/reauth', {}).then(function (j) {
        method = j.methods && j.methods.passkey ? 'passkey' : (j.methods && j.methods.totp ? 'totp' : 'password');
        opts = j.passkeyOptions || null;
        how.textContent = '';
        // a factor set up less than a day ago does not count yet; an account without any way to confirm stops here
        var hint = j.methods && j.methods.waiting
          ? T('confirm_waiting').replace('{{time}}', new Date(j.methods.waiting).toLocaleString(document.documentElement.lang || undefined, { dateStyle: 'short', timeStyle: 'short' }))
          : (method === 'password' ? T('confirm_password_hint') : '');
        if (j.methods && j.methods.none) { showErr(j.methods.held ? 'reauth_held' : 'reauth_no_method'); return; }
        var p = document.createElement('p');
        p.className = 'rdp-em-text';
        p.textContent = T('confirm_' + method);
        how.appendChild(p);
        input = null;
        if (method !== 'passkey') {
          input = document.createElement('input');
          input.className = 'form-input rterm-confirm-in';
          input.id = 'rterm-confirm-in';
          input.setAttribute('aria-label', T('confirm_' + method));
          if (method === 'totp') { input.type = 'text'; input.inputMode = 'numeric'; input.autocomplete = 'one-time-code'; input.maxLength = 6; input.placeholder = '123456'; }
          else { input.type = 'password'; input.autocomplete = 'current-password'; input.maxLength = 256; }
          input.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') { ev.preventDefault(); go(); } });
          how.appendChild(input);
          if (hint) { var h = document.createElement('p'); h.className = 'rterm-confirm-hint'; h.textContent = hint; how.appendChild(h); }
          input.focus();
        } else ok.focus();
        ok.disabled = false;
      }, function (e) { how.textContent = ''; showErr(e.code); });
    }
    function go() {
      err.hidden = true;
      ok.disabled = true;
      var body = { record: rec ? rec.checked : false };
      var W = window.GCWebAuthn;
      var step = Promise.resolve();
      if (method === 'passkey') {
        if (!W || !W.supported()) { showErr('passkey_unsupported'); begin(); return; }
        step = W.authenticate(opts).then(function (pk) { body.passkey = pk; }, function (pe) { var x = new Error('cancel'); x.code = W.isCancel && W.isCancel(pe) ? 'passkey_cancelled' : 'reauth_failed'; throw x; });
      } else if (method === 'totp') body.code = input.value.replace(/\s+/g, '');
      else body.password = input.value;
      step.then(function () { return post('/confirm', body); }).then(function (j) {
        if (input) input.value = '';
        show('rterm-confirm', false);
        cfg.record = !!j.record;
        var badge = $('rterm-recbadge');
        if (badge) badge.style.display = j.record ? '' : 'none';
        connect();
      }, function (e) {
        if (input) input.value = '';
        showErr(e.code);
        // a used confirmation is gone: ask anew (a session already open: stop here)
        if (e.code !== 'session_open' && e.code !== 'forbidden') begin();
      });
    }
    ok.addEventListener('click', go);
    $('rterm-confirm-cancel').addEventListener('click', function () {
      stopped = true;
      try { window.close(); } catch (e) { /* not ours */ }
      location.href = '/portal';
    });
    show('rterm-confirm', true);
    begin();
  }

  if (cfg.confirm) {
    confirmFirst();
  } else if (cfg.record) {
    show('rterm-recnote', true);
    $('rterm-recnote-ok').focus();
    $('rterm-recnote-ok').addEventListener('click', function () { show('rterm-recnote', false); connect(); });
    $('rterm-recnote-back').addEventListener('click', function () { location.href = '/portal'; });
  } else {
    connect();
  }
})();
