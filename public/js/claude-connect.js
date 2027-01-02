'use strict';

// „Claude verbinden?“ (/settings/mcp/connect/<ticket>, docs/feature-mcp-cloud.md „Anmeldung“): Claude in the cloud asks to be
// let in. Who asks, where it goes back to, what it may look up, and the passkey of the person. Everything comes from
// /api/v1/mcp/cloud/connect and stands here as text only. The server decides what is asked and where the browser goes on.
(function () {
  const box = document.getElementById('clc');
  const D = window.GCDialog;
  if (!box || !D || !box.dataset.connect) return;
  const el = D.el;
  const body = document.getElementById('clc-body');
  const path = `/api/v1/mcp/cloud/connect/${box.dataset.connect}`;
  let L = {};
  try { L = JSON.parse(document.getElementById('clc-i18n').textContent) || {}; } catch (_) { L = {}; }
  const T = (k, p) => Object.keys(p || {}).reduce((s, x) => s.split(`{{${x}}}`).join(String(p[x])), L[k] || k);
  const bold = (text) => text.split(/\*\*(.+?)\*\*/).map((t, i) => (i % 2 ? el('b', { text: t }) : t));
  const IC = { cloud: ['M7 18a4.500 4.500 0 0 1-.5-9 6 6 0 0 1 11.500 1.500A3.800 3.800 0 0 1 17.500 18z'], info: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M12 11v5M12 8h.01'], warn: ['M12 4 2.5 20h19L12 4z', 'M12 10v4M12 17h.01'], lock: ['M6 11h12v9H6z', 'M9 11V8a3 3 0 0 1 6 0v3'] };
  function icon(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const s = document.createElementNS(ns, 'svg');
    [['viewBox', '0 0 24 24'], ['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '2'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round'], ['aria-hidden', 'true']].forEach((a) => s.setAttribute(a[0], a[1]));
    IC[name].forEach((d) => { const p = document.createElementNS(ns, 'path'); p.setAttribute('d', d); s.append(p); });
    return s;
  }
  const card = (...kids) => el('section', { class: 'clc-card' }, kids);
  const note = (key, name, kind = '') => el('div', { class: `clc-note ${kind}`.trim() }, [icon(name), el('span', {}, bold(T(key)))]);
  const button = (key, fn, cls, name) => el('button', { type: 'button', class: `btn ${cls}`, on: { click: fn } }, [name ? icon(name) : null, T(key)]);

  async function call(method, rest = '', data) {
    let res;
    let j = null;
    try {
      res = await fetch(path + rest, { method, headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-CSRF-Token': window.GC.csrfToken }, body: data === undefined ? undefined : JSON.stringify(data) });
      j = await res.json();
    } catch (_) { j = null; }
    if (j && j.ok) return j;
    if (res && res.status === 401) window.location.assign(`/login?returnTo=${encodeURIComponent(window.location.pathname)}`);
    const e = new Error((j && j.error) || T('mcp.ui.err'));
    e.code = j && j.code;
    throw e;
  }
  /** Back to Claude, nowhere else. */
  function goOn(r) {
    if (!/^https:\/\/claude\.ai\//.test(String(r.redirect))) throw new Error(T('mcp.ui.err'));
    window.location.assign(r.redirect);
  }
  async function once(fn) {
    const all = [...body.querySelectorAll('button, input')];
    all.forEach((b) => { b.disabled = true; });
    try { if (await fn()) return; } catch (e) { if (e.code === 'not_found') { over(); return; } await D.alert({ danger: true, message: e.message }); }
    all.forEach((b) => { b.disabled = false; });
  }
  function over() {
    body.replaceChildren(card(el('h3', { class: 'clc-title', text: T('mcp.cloud.over') }), el('p', { class: 'clc-muted', text: T('mcp.cloud.over_sub') }), el('div', {}, [el('a', { class: 'btn', href: '/settings/mcp', text: T('mcp.ui.to_claude') })])));
  }

  async function agree(what) {
    const W = window.GCWebAuthn;
    if (!W || !W.supported()) throw new Error(T('mcp.cloud.no_passkey_here'));
    const b = await call('POST', '/confirm', what);
    let passkey;
    try { passkey = await W.authenticate(b.passkeyOptions); } catch (e) { if (W.isCancel(e)) return false; throw new Error(D.t('confirm.err.failed')); }
    goOn(await call('POST', '/agree', { ...what, confirmation: { passkey } }));
    return true;
  }

  function draw(ask) {
    const on = new Set(['state']);
    const rows = ask.sections.map((s) => {
      const sw = el('input', { type: 'checkbox', role: 'switch', class: 'clc-switch', id: `clc-see-${s}`, 'aria-describedby': `clc-sub-${s}`, on: { change: (e) => { if (e.target.checked) on.add(s); else on.delete(s); } } });
      sw.checked = on.has(s);
      return el('div', { class: 'clc-row' }, [el('div', { class: 'clc-text' }, [el('label', { for: `clc-see-${s}` }, [el('b', { text: T(`mcp.cloud.sees.${s}`) })]), el('p', { class: 'clc-muted', id: `clc-sub-${s}`, text: T(`mcp.cloud.sees.${s}.sub`) })]), sw]);
    });
    const changes = el('input', { type: 'checkbox', role: 'switch', class: 'clc-switch', id: 'clc-changes', 'aria-describedby': 'clc-sub-changes' });
    const facts = [['from', ask.client], ['back', ask.back], ['as', ask.person], ['lasts', T('mcp.cloud.days', { n: ask.days })], ['passkey', ask.passkey || '–']];
    body.replaceChildren(...[
      el('div', { class: 'clc-what' }, [el('span', { class: 'clc-ic small', 'aria-hidden': 'true' }, [icon('cloud')]), el('h3', { text: T('mcp.cloud.wants') })]),
      ask.overVpn ? el('div', { class: 'clc-note warn' }, [icon('warn'), el('span', { text: ask.overVpn.text })]) : null,
      card(el('dl', { class: 'clc-facts' }, facts.map(([k, v]) => el('div', {}, [el('dt', { text: T(`mcp.cloud.fact.${k}`) }), el('dd', { text: v })])))),
      card(el('h3', { class: 'clc-title', text: T('mcp.cloud.may_see') }), ...rows),
      card(el('h3', { class: 'clc-title', text: T('mcp.cloud.may_change') }), el('div', { class: 'clc-row' }, [el('div', { class: 'clc-text' }, [el('label', { for: 'clc-changes' }, [el('b', { text: T('mcp.cloud.propose') })]), el('p', { class: 'clc-muted', id: 'clc-sub-changes', text: T('mcp.cloud.propose.sub', { passkey: ask.passkey || '–' }) })]), changes])),
      note('mcp.cloud.goes_to', 'warn', 'warn'),
      note('mcp.cloud.never', 'info'),
      note('mcp.cloud.not_you', 'warn', 'warn'),
      el('div', { class: 'clc-askbuttons' }, [ask.overVpn ? null : button('mcp.cloud.agree', () => once(() => agree({ sees: ask.sections.filter((s) => on.has(s)), changes: changes.checked })), 'btn-primary', 'lock'), button('mcp.ui.reject', () => once(async () => { goOn(await call('POST', '/refuse', {})); return true; }), 'clc-red')]),
    ].filter(Boolean));
    const left = Date.parse(ask.expiresAt) - Date.now();
    setTimeout(over, Math.max(1000, Math.min(left, 11 * 60000)));
  }

  (async () => {
    try { draw((await call('GET')).ask); } catch (e) { if (e.code === 'not_found') over(); else body.replaceChildren(card(el('p', { role: 'alert', text: e.message }))); }
    body.removeAttribute('aria-busy');
  })();
}());
