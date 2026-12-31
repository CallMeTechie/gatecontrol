'use strict';

// A device goes to another person: what it may reach by access lists does not go along (services/deviceGrants.js). One dialog
// for the pages „Peers / Clients“ and „Benutzer“. → window.GCDeviceOwner.ask(look, person)
//   look    { losing: [{ name, addresses, unknown? }], device?: { name, shared } } or null: it could not be found out
//   → null: stop | { keep_unknown?, device? } for the request
(function () {
  const D = window.GCDialog;
  const T = (k, p) => D.t(k, p);

  function choose(title, message, detail, first, second) {
    const d = D.dialog({ title: title });
    d.body.appendChild(D.el('p', { class: 'zn-dialog-msg gcd-msg', text: message }));
    if (detail) d.body.appendChild(D.el('p', { class: 'zn-dialog-detail gcd-detail', text: detail }));
    d.foot.appendChild(D.el('button', { type: 'button', class: 'btn btn-ghost gcd-cancel', text: T('common.cancel'), on: { click: () => d.close(null) } }));
    d.foot.appendChild(D.el('button', { type: 'button', class: 'btn btn-ghost gcd-second', text: second, on: { click: () => d.close(2) } }));
    const ok = D.el('button', { type: 'button', class: 'btn btn-danger gcd-ok', text: first, on: { click: () => d.close(1) } });
    d.foot.appendChild(ok);
    ok.focus();
    return d.promise;
  }

  async function ask(look, person) {
    if (!look) return (await D.confirm({ danger: true, title: T('devown.title'), message: T('devown.not_known'), okLabel: T('devown.ok') })) ? {} : null;
    const losing = look.losing || [];
    const detail = losing.map((x) => x.name + ': ' + x.addresses.join(', ')).join(' · ');
    if (look.device && look.device.shared) {
      const r = await choose(T('devown.shared_title', { name: look.device.name }), T('devown.shared', { person: person }) + (detail ? ' ' + T('devown.shared_loses') : ''), detail, T('devown.shared_ok'), T('devown.shared_only'));
      return r ? { device: r === 1 } : null;
    }
    if (!losing.length) return {};
    if (losing.some((x) => x.unknown)) {
      const r = await choose(T('devown.title'), T('devown.unknown'), detail, T('devown.unknown_drop'), T('devown.unknown_keep'));
      return r ? { keep_unknown: r === 2 } : null;
    }
    return (await D.confirm({ danger: true, title: T('devown.title'), message: T('devown.loses'), detail: detail, okLabel: T('devown.ok') })) ? {} : null;
  }

  window.GCDeviceOwner = { ask: ask };
})();
