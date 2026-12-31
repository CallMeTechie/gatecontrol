'use strict';

// A device goes to another person: what it may reach by access lists does not go along (services/deviceGrants.js). One dialog
// for the pages „Peers / Clients“ and „Benutzer“. → window.GCDeviceOwner.ask(look, person)
//   look    { losing: [{ name, addresses, unknown? }], accesses: [{ user }], own, household: [name], anew, device?: { name, shared } } or null: not found out
//   → null: stop | { keep_unknown?, device?, end_accesses? } for the request
(function () {
  const D = window.GCDialog;
  const T = (k, p) => D.t(k, p);

  /** ok, and maybe a second way and a tick → null | { way: 1 | 2, ticked } */
  function choose(o) {
    const d = D.dialog({ title: o.title });
    o.texts.filter(Boolean).forEach((x) => d.body.appendChild(D.el('p', { class: 'zn-dialog-msg gcd-msg', text: x })));
    if (o.detail) d.body.appendChild(D.el('p', { class: 'zn-dialog-detail gcd-detail', text: o.detail }));
    let tick = null;
    if (o.tick) {
      tick = D.el('input', { type: 'checkbox', class: 'gcd-tick' });
      tick.checked = true;
      d.body.appendChild(D.el('label', { class: 'gcd-tick-row' }, [tick, D.el('span', { text: o.tick })]));
    }
    const close = (way) => () => d.close({ way: way, ticked: !!tick && tick.checked });
    d.foot.appendChild(D.el('button', { type: 'button', class: 'btn btn-ghost gcd-cancel', text: T('common.cancel'), on: { click: () => d.close(null) } }));
    if (o.second) d.foot.appendChild(D.el('button', { type: 'button', class: 'btn btn-ghost gcd-second', text: o.second, on: { click: close(2) } }));
    const ok = D.el('button', { type: 'button', class: 'btn btn-danger gcd-ok', text: o.ok, on: { click: close(1) } });
    d.foot.appendChild(ok);
    ok.focus();
    return d.promise;
  }

  async function ask(look, person) {
    if (!look) return (await D.confirm({ danger: true, title: T('devown.title'), message: T('devown.not_known'), okLabel: T('devown.ok') })) ? {} : null;
    const losing = look.losing || [];
    const others = [...new Set((look.accesses || []).map((x) => x.user || T('devown.nobody')))].join(', ');
    const detail = losing.map((x) => x.name + ': ' + x.addresses.join(', ')).join(' · ');
    const own = look.own ? T('devown.own', { person: person }) : '';
    if (look.device && look.device.shared) {
      const r = await choose({ title: T('devown.shared_title', { name: look.device.name }), texts: [T('devown.shared', { person: person }), own, detail ? T('devown.shared_loses') : ''], detail: detail, ok: T('devown.shared_ok'), second: T('devown.shared_only') });
      return r ? { device: r.way === 1 } : null;
    }
    // everybody at home goes on using them: also said when nothing is lost
    const home = look.device ? [] : look.household || [];
    const homeText = () => {
      const p = { names: home.map((n) => '„' + n + '“').join(', '), person: person };
      const said = home.length > 1 ? T(own ? 'devown.household_many_own' : 'devown.household_many', p) : T(own ? 'devown.household_own' : 'devown.household', p);
      return said + ' ' + T('devown.household_way');
    };
    if (!losing.length && !home.length && (look.device || !others)) return {};
    const unknown = losing.some((x) => x.unknown);
    const r = await choose({ title: T('devown.title'), texts: [others && !look.device ? T('devown.stays', { names: others }) : '', home.length ? homeText() : (others && !look.device ? own : ''), losing.length ? T(unknown ? 'devown.unknown' : 'devown.loses') : ''],
      detail: detail, tick: others && !look.device ? T('devown.end', { names: others }) + (look.anew ? ' ' + T('devown.anew') : '') : '', ok: T(unknown ? 'devown.unknown_drop' : 'devown.ok'), second: unknown ? T('devown.unknown_keep') : '' });
    if (!r) return null;
    return { ...(unknown ? { keep_unknown: r.way === 2 } : {}), ...(r.ticked ? { end_accesses: true } : {}) };
  }

  window.GCDeviceOwner = { ask: ask };
})();
