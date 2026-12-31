'use strict';

// „Fernwartung per SSH“ on the gateway page (tab „Funktionen“, docs/feature-gateway-ssh.md): the switch of this
// gateway, its state (from the heartbeat: sshd, the applied key, the pinned host key), the last session, „Terminal
// öffnen“ with a fresh confirmation (passkey, else the 2FA code, else the password) and — Docker/Synology — the line
// to copy or „Einmalig mit Passwort einrichten …“. Never an address, never a private key.
//
//   window.GCGatewaySsh.card(g)       → the card (loads GET /api/v1/gateways/:id/ssh)
//   window.GCGatewaySsh.refresh(id)   → reload and redraw
//
// Pure rules: gateway-ssh-kit.js. DOM with GCDialog.el / textContent only — never innerHTML.
(function () {
  const E = window.GCGatewayEdge;
  const K = window.GCGatewaySshKit;
  const D = window.GCDialog;
  if (!E || !E.ui || !K || !D) return;
  const U = E.ui;
  const h = D.el;
  const t = U.t;
  const API = '/api/v1/gateways/';
  const nodes = new Map(); // peerId → { node, g }
  const cache = new Map(); // peerId → { data, err }

  function url(id, rest) { return API + encodeURIComponent(String(id)) + '/ssh' + (rest || ''); }
  function errText(e) {
    const k = K.errorKey(e && e.code);
    const s = t(k);
    return s === k ? U.errText(e) : s;
  }

  function load(id) {
    return U.api('GET', url(id)).then((j) => { cache.set(String(id), { data: j.ssh, err: null, at: Date.now() }); return j.ssh; },
      (err) => { cache.set(String(id), { data: (cache.get(String(id)) || {}).data || null, err }); throw err; });
  }
  function refresh(id) {
    return load(id).then(() => redraw(id), () => redraw(id));
  }
  function redraw(id) {
    const n = nodes.get(String(id));
    if (n && n.node.isConnected) fill(n.node, n.g);
  }

  function card(g) {
    const node = h('section', { class: 'gw gwe-card gwssh-card', 'aria-labelledby': 'gwssh-h-' + g.peer_id, 'data-gwssh': String(g.peer_id) });
    nodes.set(String(g.peer_id), { node, g });
    fill(node, g);
    // the features tab is drawn anew often: ask again only after 15 s
    const c = cache.get(String(g.peer_id));
    if (!c || !c.at || Date.now() - c.at > 15000) load(g.peer_id).then(() => redraw(g.peer_id), () => redraw(g.peer_id));
    return node;
  }

  function factRow(f) {
    let value = f.valueKey ? t(f.valueKey, Object.assign({}, f.params || {}, f.params && f.params.at ? { at: U.fmtTime(f.params.at) } : {})) : String(f.value || '—');
    if (f.duration) value += ', ' + t(f.duration.key, f.duration.params);
    const dd = h('dd', { class: f.mono ? 'gwe-mono' : null, text: value });
    return [h('dt', { text: t(f.key) }), dd];
  }

  function fill(node, g) {
    const id = g.peer_id;
    const e = cache.get(String(id)) || {};
    const v = e.data;
    const st = K.cardState(v);
    const head = h('div', { class: 'top gwe-top' }, [
      h('h3', { id: 'gwssh-h-' + id, text: t('gwp.ssh.title') }),
      v && v.mode === 'manual' ? U.tag('blue', t('gwp.ssh.mode.manual_' + (v.platform === 'synology' ? 'synology' : 'docker'))) : null,
      v && v.mode === 'auto' && v.platform === 'proxmox' ? U.tag('grey', 'Proxmox') : null,
      v ? U.tag(st.tone, t(st.key), true) : null,
    ]);
    const body = h('div', { class: 'body gwe-body' });
    node.replaceChildren(head, body);
    if (!v) {
      body.appendChild(e.err ? U.note('warn', [t('gwe.load_failed'), ' ', errText(e.err)]) : h('p', { class: 'gwe-loading', role: 'status', text: t('gwe.loading') }));
      return;
    }
    if (e.err) body.appendChild(U.note('warn', [errText(e.err)]));
    if (st.kind === 'update') {
      const n = K.updateNote(v);
      body.appendChild(U.note('info', [h('strong', { text: t(n.titleKey) }), ' ', t(n.textKey, n.params)]));
      // a Pi: the retrofit command (no host updater yet) or why the last attempt of the host updater failed
      if (U.hostParts && v.update && v.update.hostParts) U.hostParts(v.update.hostParts).forEach((x) => body.appendChild(x));
      return;
    }
    if (st.kind === 'not_allowed' || st.kind === 'no_key' || st.kind === 'unreadable') {
      body.appendChild(U.note(st.kind === 'unreadable' ? 'warn' : 'info', [t('gwp.ssh.' + st.kind + '_d'), ' ',
        h('a', { href: '/settings/fernwartung', 'data-fk': 'gwssh-settings', text: t('gwp.ssh.to_settings') })]));
      if (v.linePresent) body.appendChild(U.note('warn', [t('gwp.ssh.line_present')]));
      return;
    }
    if (v.mode === 'manual') { manualBody(body, g, v); return; }

    // the switch
    const sw = U.switchBtn(v.enabled, t('gwp.ssh.switch'), 'gwssh-switch', () => toggle(g, sw, !v.enabled));
    body.appendChild(h('div', { class: 'gwssh-row' }, [h('div', { class: 'gwssh-row-t' }, [h('strong', { text: t('gwp.ssh.switch') }), h('p', { class: 'gwe-d', text: t('gwp.ssh.switch_d') })]), sw]));
    if (v.reported && v.reported.state === 'error') body.appendChild(U.note('warn', [h('strong', { text: t('gwp.ssh.state.error') }), ' ', t('gwp.ssh.err_gw.' + (v.reported.error || 'script_failed'))]));
    if (v.enabled && !v.online) body.appendChild(U.note('info', [t('gwp.ssh.offline_d')]));
    if (v.linePresent) body.appendChild(U.note('warn', [t('gwp.ssh.line_present')]));
    body.appendChild(factList(v));
    body.appendChild(actions(g, v));
    body.appendChild(h('p', { class: 'gwe-d gwe-muted', text: t('gwp.ssh.off_hint') }));
  }

  function factList(v) {
    const dl = h('dl', { class: 'gwssh-facts' });
    K.facts(v).forEach((f) => {
      const [dt, dd] = factRow(f);
      if (f.recordingId) {
        dd.append(' · ', h('button', { type: 'button', class: 'gwe-link', 'data-fk': 'gwssh-rec', text: t('gwp.ssh.recording'), on: { click: () => play(v.peerId, f.recordingId) } }));
      }
      dl.append(dt, dd);
    });
    return dl;
  }

  function actions(g, v) {
    const open = h('button', { type: 'button', class: 'btn btn-primary', 'data-fk': 'gwssh-open', disabled: !v.canOpen, on: { click: () => openTerminal(g, v) } }, [U.icon('key', 16), t('gwp.ssh.open')]);
    // the files alone, without a terminal (docs/feature-ssh-files.md); beside the terminal they have a button there
    const files = v.files ? h('button', { type: 'button', class: 'btn btn-ghost', 'data-fk': 'gwssh-files', disabled: !v.canOpen, on: { click: () => openTerminal(g, v, true) } }, [U.icon('folder', 16), t('gwp.ssh.files')]) : null;
    const log = h('a', { class: 'btn btn-ghost', href: '/logs#events?range=30d&q=gateway_ssh', 'data-fk': 'gwssh-log', text: t('gwp.ssh.log') });
    return h('div', { class: 'gwe-actions gwssh-actions' }, [open, files, log]);
  }

  function toggle(g, sw, next) {
    sw.disabled = true;
    sw.setAttribute('aria-checked', next ? 'true' : 'false');
    U.api('PUT', url(g.peer_id), { enabled: next }).then((j) => {
      cache.set(String(g.peer_id), { data: j.ssh, err: null, at: Date.now() });
      U.toast(t(next ? 'gwp.ssh.on_done' : 'gwp.ssh.off_done'));
      redraw(g.peer_id);
    }, (e) => {
      sw.disabled = false;
      sw.setAttribute('aria-checked', next ? 'false' : 'true');
      D.alert({ message: errText(e), danger: true });
    });
  }

  // ─── Docker / Synology ────────────────────────────────────────────────
  function manualBody(body, g, v) {
    body.appendChild(h('p', { class: 'gwe-d', text: t('gwp.ssh.manual_d') }));
    const userIn = h('input', { type: 'text', id: 'gwssh-user-' + g.peer_id, class: 'form-input gwssh-user', maxLength: 32, autocomplete: 'off', spellcheck: 'false', value: v.user || '', placeholder: t('gwp.ssh.manual_user_ph') });
    const err = U.errorBox();
    const save = h('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'data-fk': 'gwssh-user-save', text: t('common.save') });
    save.addEventListener('click', () => {
      const name = userIn.value.trim();
      if (!K.userOk(name)) { U.showErr(err, t('gwp.ssh.err.user_required')); return; }
      save.disabled = true;
      U.api('PUT', url(g.peer_id), { user: name, enabled: true }).then((j) => { cache.set(String(g.peer_id), { data: j.ssh, err: null, at: Date.now() }); U.toast(t('gwp.ssh.on_done')); redraw(g.peer_id); },
        (e) => { save.disabled = false; U.showErr(err, errText(e)); });
    });
    body.appendChild(h('div', { class: 'gwssh-userrow' }, [h('label', { class: 'form-label', for: 'gwssh-user-' + g.peer_id, text: t('gwp.ssh.manual_user') }), userIn, save]));
    body.appendChild(err);
    if (v.line) {
      body.appendChild(h('p', { class: 'gwe-d', text: t('gwp.ssh.manual_line') }));
      body.appendChild(h('pre', { class: 'gwssh-line gwe-mono', text: v.line }));
    }
    const copy = U.copyBtn(() => v.line || '', t('gwp.ssh.manual_copy'));
    copy.textContent = t('gwp.ssh.manual_copy');
    const once = h('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'data-fk': 'gwssh-install', text: t('gwp.ssh.manual_once'), on: { click: () => installDialog(g, v) } });
    body.appendChild(h('div', { class: 'gwe-actions' }, [copy, once]));
    body.appendChild(h('p', { class: 'gwe-d gwe-muted', text: t('gwp.ssh.manual_once_d') }));
    if (v.enabled) {
      const off = U.switchBtn(true, t('gwp.ssh.switch'), 'gwssh-switch', () => toggle(g, off, false));
      body.appendChild(h('div', { class: 'gwssh-row' }, [h('div', { class: 'gwssh-row-t' }, [h('strong', { text: t('gwp.ssh.switch') })]), off]));
      body.appendChild(factList(v));
      body.appendChild(actions(g, v));
    }
  }

  function installDialog(g, v) {
    const dlg = U.openDialog({ title: t('gwp.ssh.install_title'), returnFk: 'gwssh-install' });
    const user = h('input', { type: 'text', id: 'gwssh-in-user', class: 'form-input', maxLength: 32, autocomplete: 'off', spellcheck: 'false', value: v.user || '' });
    const pw = h('input', { type: 'password', id: 'gwssh-in-pw', class: 'form-input', maxLength: 1024, autocomplete: 'off' });
    const hk = h('div', { class: 'gwssh-hk', hidden: true });
    const err = U.errorBox();
    let confirm = null;
    dlg.body.append(
      h('p', { class: 'gwe-d', text: t('gwp.ssh.install_d') }),
      h('label', { class: 'form-label', for: 'gwssh-in-user', text: t('gwp.ssh.manual_user') }), user,
      h('label', { class: 'form-label', for: 'gwssh-in-pw', text: t('gwp.ssh.install_pw') }), pw,
      h('p', { class: 'gwe-d gwe-muted', text: t('gwp.ssh.install_pw_d') }), hk, err);
    const ok = h('button', { type: 'button', class: 'btn btn-primary', 'data-fk': 'gwssh-in-ok', text: t('gwp.ssh.install_ok') });
    dlg.foot.append(h('button', { type: 'button', class: 'btn btn-ghost', text: t('common.cancel'), on: { click: () => dlg.close(null) } }), ok);
    const go = () => {
      U.showErr(err, '');
      if (!K.userOk(user.value)) { U.showErr(err, t('gwp.ssh.err.user_required')); return; }
      ok.disabled = true;
      U.api('POST', url(g.peer_id, '/install'), { username: user.value.trim(), password: pw.value, confirm }).then((j) => {
        pw.value = '';
        cache.set(String(g.peer_id), { data: j.ssh, err: null, at: Date.now() });
        dlg.close(true);
        U.toast(t('gwp.ssh.install_done'));
        redraw(g.peer_id);
      }, (e) => {
        ok.disabled = false;
        if (e.code === 'host_key_unpinned' && e.body && e.body.hostKey) {
          confirm = e.body.hostKey.fingerprint;
          hk.hidden = false;
          hk.replaceChildren(h('p', { class: 'gwe-d', text: t('gwp.ssh.install_hk') }), h('code', { class: 'gwe-mono', text: e.body.hostKey.fingerprint }));
          ok.textContent = t('gwp.ssh.install_hk_ok');
          return;
        }
        U.showErr(err, errText(e));
      });
    };
    ok.addEventListener('click', go);
    user.focus();
  }

  // ─── „Terminal öffnen“ ────────────────────────────────────────────────
  function openTerminal(g, v, files) {
    const dlg = U.openDialog({ title: t(files ? 'gwp.ssh.dlg_files_title' : 'gwp.ssh.dlg_title', { name: g.name || v.name }), returnFk: files ? 'gwssh-files' : 'gwssh-open', cls: 'gwssh-dlg' });
    const err = U.errorBox();
    const list = h('ul', { class: 'gwssh-checks' });
    const li = (tone, text) => h('li', { class: 'gwssh-check gwssh-check-' + tone }, [U.icon(tone === 'ok' ? 'check' : (tone === 'warn' ? 'warn' : 'info'), 16), h('span', { text })]);
    list.append(v.hostKey ? li('ok', t('gwp.ssh.dlg_hk_ok')) : li('warn', t('gwp.ssh.dlg_hk_first')), li('info', t(files ? 'gwp.ssh.dlg_files_logged' : 'gwp.ssh.dlg_logged')));
    const rec = h('input', { type: 'checkbox', id: 'gwssh-rec', checked: !!(v.recording && v.recording.available), disabled: !(v.recording && v.recording.available) });
    const recRow = v.recording && v.recording.available
      ? h('label', { class: 'gwe-check gwssh-recrow', for: 'gwssh-rec' }, [rec, ' ', t('gwp.ssh.dlg_rec')])
      : h('p', { class: 'gwe-d gwssh-norec', text: t('gwp.ssh.dlg_norec') });
    const how = h('div', { class: 'gwssh-how' }, [h('p', { class: 'gwe-loading', role: 'status', text: t('gwe.loading') })]);
    dlg.body.append(...[list, files ? null : recRow, how, err].filter(Boolean));
    const ok = h('button', { type: 'button', class: 'btn btn-primary', 'data-fk': 'gwssh-dlg-ok', disabled: true, text: t('gwp.ssh.dlg_ok') });
    dlg.foot.append(h('button', { type: 'button', class: 'btn btn-ghost', text: t('common.cancel'), on: { click: () => dlg.close(null) } }), ok);
    let opts = null;
    let method = 'password';
    let input = null;
    const when = (iso) => new Date(iso).toLocaleString(document.documentElement.lang || undefined, { dateStyle: 'short', timeStyle: 'short' });
    const start = () => U.api('POST', url(g.peer_id, '/reauth'), {}).then((j) => {
      method = K.confirmMethod(j.methods);
      opts = j.passkeyOptions || null;
      // a factor set up less than a day ago does not count yet (services/reauth.js)
      const waiting = j.methods && j.methods.waiting
        ? h('p', { class: 'gwe-d gwe-muted', text: t('gwp.ssh.dlg_waiting', { time: when(j.methods.waiting) }) }) : null;
      if (method === 'none') {
        const held = !!j.methods.held;
        how.replaceChildren(...[held ? h('p', { class: 'gwe-d gwe-muted', text: t('gwp.ssh.dlg_held', { time: when(j.methods.waiting) }) }) : waiting].filter(Boolean));
        U.showErr(err, t(K.errorKey(held ? 'reauth_held' : 'reauth_no_method')));
        return;
      }
      if (method === 'passkey') {
        how.replaceChildren(h('p', { class: 'gwe-d', text: t('gwp.ssh.dlg_passkey') }));
        input = null;
      } else {
        const id = 'gwssh-dlg-in';
        input = h('input', method === 'totp'
          ? { type: 'text', id, class: 'form-input gwssh-code', inputmode: 'numeric', autocomplete: 'one-time-code', maxLength: 6, placeholder: '123456' }
          : { type: 'password', id, class: 'form-input', autocomplete: 'current-password', maxLength: 256 });
        how.replaceChildren(...[h('label', { class: 'form-label', for: id, text: t(method === 'totp' ? 'gwp.ssh.dlg_totp' : 'gwp.ssh.dlg_password') }), input,
          waiting || (method === 'password' ? h('p', { class: 'gwe-d gwe-muted', text: t('gwp.ssh.dlg_password_hint') }) : null)].filter(Boolean));
        input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); go(); } });
        input.focus();
      }
      ok.disabled = false;
      if (method === 'passkey') ok.focus();
    }, (e) => { how.replaceChildren(); U.showErr(err, errText(e)); });
    const go = async () => {
      U.showErr(err, '');
      ok.disabled = true;
      const body = files ? { files: true } : { record: rec.checked };
      try {
        if (method === 'passkey') {
          const W = window.GCWebAuthn;
          if (!W || !W.supported()) { const x = new Error('unsupported'); x.code = 'passkey_unsupported'; throw x; }
          try { body.passkey = await W.authenticate(opts); } catch (pe) { const x = new Error('cancel'); x.code = W.isCancel && W.isCancel(pe) ? 'passkey_cancelled' : 'reauth_failed'; throw x; }
        } else if (method === 'totp') body.code = input.value.replace(/\s+/g, '');
        else body.password = input.value;
        const j = await U.api('POST', url(g.peer_id, '/session'), body);
        if (input) input.value = '';
        dlg.close(true);
        // the ticket is bound to this browser session: the terminal page of the core, same tab
        location.assign(j.url);
      } catch (e) {
        if (input) input.value = '';
        U.showErr(err, errText(e));
        // a used confirmation is gone: ask anew
        ok.disabled = true;
        start();
      }
    };
    ok.addEventListener('click', go);
    start();
  }

  function play(peerId, rid) {
    U.api('POST', url(peerId, '/recordings/' + encodeURIComponent(rid) + '/play'), {}).then((j) => { const w = window.open(j.url, '_blank'); if (w) w.opener = null; else location.assign(j.url); },
      (e) => D.alert({ message: errText(e), danger: true }));
  }

  window.GCGatewaySsh = { card, refresh, _cache: cache };
})();
