'use strict';

// „Bist du es?“ before a change of the sign-in (src/middleware/confirmIdentity.js): the server answers such a request
// with 403 REAUTH_REQUIRED, window.api (app.js) asks here and sends it once more with the token of the confirmation.
// The dialog is the shared one (gc-dialog.js); passkeys go through webauthn.js where the page loads it.
//   GCConfirm.ask({ method, path, level, text? })  → Promise<token | null> (null: cancelled) — for exactly this request;
//                                             level: from the answer REAUTH_REQUIRED
//   GCConfirm.run({ text, begin, finish })   the same dialog for a confirmation with requests of its own: begin() →
//                                             { methods, passkeyOptions? }, finish({ passkey } | { code }) → what it hands
//                                             back; both throw an Error with a text to show. null: cancelled
(function () {
  const D = window.GCDialog;
  if (!D) return;
  const t = D.t;
  const el = D.el;

  async function post(path, body) {
    const res = await fetch('/api/v1/profile/confirm/' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF-Token': window.GC.csrfToken },
      body: JSON.stringify(body || {}),
    });
    let j = null;
    try { j = await res.json(); } catch (_) { j = null; }
    if (!j || !j.ok) throw new Error((j && j.error) || t('confirm.err.failed'));
    return j.data;
  }

  const when = (iso) => new Date(iso).toLocaleString(document.documentElement.lang || undefined, { dateStyle: 'short', timeStyle: 'short' });

  // passkeys belong to one address of the server; under another name the browser would only refuse
  function passkeyPossible(rpId) {
    const W = window.GCWebAuthn;
    return !!(W && W.supported()) && (!rpId || rpId === window.location.hostname);
  }

  async function run(what) {
    const how = el('div', { class: 'gcc-how' });
    const more = el('div', { class: 'gcc-more' });
    const err = el('div', { class: 'zn-field-error gcd-error', role: 'alert' });
    err.hidden = true;
    let go = () => {};
    const d = D.dialog({ title: t('confirm.title'), onEnter: () => go() });
    const ok = el('button', { type: 'button', class: 'btn btn-primary gcd-ok', id: 'gcc-ok', text: t('confirm.ok'), on: { click: () => go() } });
    d.body.append(el('p', { class: 'zn-dialog-msg gcd-msg', text: what.text || t('confirm.text') }), how, err, more);
    d.foot.append(el('button', { type: 'button', class: 'btn btn-ghost gcd-cancel', text: t('common.cancel'), on: { click: () => d.close(null) } }), ok);
    ok.disabled = true;
    const showErr = (text) => { err.textContent = text || ''; err.hidden = !text; };

    let ticket = null;
    let method = null;
    let input = null;

    function draw() {
      const m = ticket.methods;
      const can = [m.passkey && passkeyPossible(ticket.passkeyOptions && ticket.passkeyOptions.rpId) ? 'passkey' : null, m.password ? 'password' : null, m.totp ? 'code' : null].filter(Boolean);
      if (!can.includes(method)) method = can[0] || null;
      how.textContent = '';
      more.textContent = '';
      input = null;
      ok.disabled = !method;
      if (!method) {
        const passkeyOnly = m.passkey && !m.totp && !m.password;
        showErr(m.held ? t('confirm.held', { time: when(m.waiting) }) : t(passkeyOnly ? 'confirm.passkey_elsewhere' : 'confirm.err.signin'));
        return;
      }
      if (method === 'passkey') how.append(el('p', { class: 'form-hint', text: t('confirm.passkey') }));
      else {
        input = el('input', method === 'code'
          ? { type: 'text', id: 'gcc-input', class: 'form-input zn-input', inputmode: 'numeric', autocomplete: 'one-time-code', maxLength: 6, placeholder: '123456' }
          : { type: 'password', id: 'gcc-input', class: 'form-input zn-input', autocomplete: 'current-password', maxLength: 1024 });
        how.append(el('label', { class: 'form-label', for: 'gcc-input', text: t('confirm.' + method) }), input);
      }
      if (m.waiting) how.append(el('span', { class: 'form-hint', text: t('confirm.waiting', { time: when(m.waiting) }) }));
      can.filter((k) => k !== method).forEach((k) => more.append(el('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'data-gcc': k, text: t('confirm.use_' + k), on: { click: () => { method = k; showErr(''); draw(); } } })));
      (input || ok).focus();
    }

    // a used confirmation is gone: every try begins anew
    async function begin() {
      ok.disabled = true;
      try { ticket = await (what.begin ? what.begin() : post('begin', { for: { method: what.method, path: what.path }, level: what.level })); draw(); } catch (e) { showErr(e.message); }
    }

    go = async () => {
      if (ok.disabled) return;
      showErr('');
      const body = what.finish ? {} : { id: ticket.id };
      ok.disabled = true;
      try {
        if (method === 'passkey') {
          try { body.passkey = await window.GCWebAuthn.authenticate(ticket.passkeyOptions); } catch (e) {
            throw new Error(window.GCWebAuthn.isCancel(e) ? t('confirm.passkey_cancelled') : t('confirm.err.failed'));
          }
        } else body[method] = method === 'code' ? input.value.replace(/\s+/g, '') : input.value;
        const r = await (what.finish ? what.finish(body) : post('finish', body));
        d.close(what.finish ? { result: r } : r.token);
      } catch (e) {
        await begin();
        showErr(e.message);
      }
    };

    begin();
    const r = await d.promise;
    if (what.finish) return r && r.result !== undefined ? r.result : null;
    return typeof r === 'string' ? r : null;
  }

  let open = null;
  function ask(what) {
    // one dialog at a time; the next request gets its own afterwards (a token is for one request)
    const next = (open || Promise.resolve()).then(() => run(what));
    open = next.catch(() => null);
    return next;
  }

  window.GCConfirm = { ask, run };
})();
