'use strict';

// „Rechner verbinden“ (templates/aurora/pages/linux-pair.njk, docs/feature-linux-pairing.md). What the computer says is shown as
// text only and as what it is: a claim of the computer. The confirmation „Bist du es?“ comes with window.api (account-confirm.js).
(function () {
  const $ = (id) => document.getElementById(id);
  if (!$('lp')) return;
  let L = {};
  try { L = JSON.parse($('lp-i18n').textContent) || {}; } catch { L = {}; }
  const T = (k, p) => Object.keys(p || {}).reduce((s, x) => s.split(`{{${x}}}`).join(String(p[x])), L[k] || k);

  let request = null;
  let code = '';

  function show(id) {
    ['lp-ask', 'lp-show', 'lp-end'].forEach((x) => { $(x).hidden = x !== id; });
    const h = $(id).querySelector('.lp-title');
    if (h) h.focus({ preventScroll: true });
    window.scrollTo({ top: 0 });
  }
  function err(id, text) { $(id).textContent = text || ''; $(id).hidden = !text; }
  const words = (r) => {
    if (r && r.error === 'locked') return T('lp.err.locked', { n: Math.max(1, Math.ceil((r.retryAfter || 60) / 60)) });
    if (r && ['invalid_code', 'rate_limited', 'limit_reached'].includes(r.error)) return T(`lp.err.${r.error}`);
    return (r && r.code && r.error) || T('lp.err.failed'); // „Bist du es?“ brings its own words
  };
  async function post(what, body) {
    try { return await window.api.post(`/api/v1/linux-pairing/${what}`, body); } catch (e) { return { ok: false, error: '', message: e && e.message }; }
  }

  const row = (k, v) => { const a = document.createElement('dt'); const b = document.createElement('dd'); a.textContent = k; b.textContent = v; return [a, b]; };

  function draw() {
    const r = request;
    $('lp-shown').textContent = `${code.slice(0, 4)}-${code.slice(4)}`;
    $('lp-list').replaceChildren(
      ...row(T('lp.f.name'), r.name),
      ...(r.system ? row(T('lp.f.system'), r.system) : []),
      ...row(T('lp.f.terminal'), T(r.newAccount ? 'lp.account.new' : r.admin ? 'lp.account.admin' : 'lp.account.plain', { name: r.account })),
      ...row(T('lp.f.desktop'), T(r.desktop ? 'lp.desktop.on' : 'lp.desktop.off')),
    );
    const min = Math.floor((Date.now() - r.startedAt) / 60000);
    $('lp-ours').replaceChildren(...row(T('lp.f.network'), T(`lp.network.${r.network}`)), ...(r.address ? row(T('lp.f.address'), r.address) : []),
      ...row(T('lp.f.started'), min < 1 ? T('lp.started.now') : min === 1 ? T('lp.started.one') : T('lp.started.min', { n: min })), ...row(T('lp.f.owner'), T('lp.owner')));
    $('lp-foreign').hidden = r.network === 'same';
    $('lp-foreign').classList.toggle('is-unknown', r.network === 'unknown');
    $('lp-foreign').textContent = r.network === 'other' ? T('lp.foreign') : r.network === 'unknown' ? T('lp.unknown') : '';
    $('lp-open').checked = r.canOpen;
    $('lp-open').disabled = !r.canOpen;
    openWords();
    err('lp-err2');
    show('lp-show');
  }
  function openWords() { $('lp-open-sub').textContent = T(request && !request.canOpen ? 'lp.open.none' : $('lp-open').checked ? 'lp.open.on' : 'lp.open.off'); }
  $('lp-open').addEventListener('change', openWords);

  $('lp-ask').addEventListener('submit', async (e) => {
    e.preventDefault();
    err('lp-err');
    code = $('lp-code').value.toUpperCase().replace(/[\s–-]/g, '');
    if (code.length !== 8) { err('lp-err', T('lp.err.length')); $('lp-code').focus(); return; }
    $('lp-next').disabled = true;
    const r = await post('look', { code });
    $('lp-next').disabled = false;
    if (!r || !r.ok) { err('lp-err', words(r)); $('lp-code').focus(); return; }
    request = r.request;
    draw();
  });

  function end(kind, p) {
    $('lp-end-title').textContent = T(`lp.end.${kind}.title`, p);
    $('lp-end-text').textContent = T(`lp.end.${kind}.text`, p);
    $('lp-go').hidden = kind !== 'yes';
    request = null;
    code = '';
    $('lp-code').value = '';
    show('lp-end');
  }
  async function decide(what, body) {
    const buttons = [$('lp-yes'), $('lp-no')];
    err('lp-err2');
    buttons.forEach((b) => { b.disabled = true; });
    const r = await post(`${encodeURIComponent(request.id)}/${what}`, { code, ...body });
    buttons.forEach((b) => { b.disabled = false; });
    if (r && r.ok) return r;
    if (r && r.code === 'REAUTH_REQUIRED') return null; // „Bist du es?“ was closed: nothing happened
    err('lp-err2', words(r));
    return null;
  }
  $('lp-yes').addEventListener('click', async () => {
    const name = request.name;
    if (await decide('approve', { open: $('lp-open').checked })) end('yes', { name });
  });
  $('lp-no').addEventListener('click', async () => {
    const name = request.name;
    if (await decide('decline', {})) end('no', { name });
  });
  $('lp-more').addEventListener('click', () => { err('lp-err'); show('lp-ask'); $('lp-code').focus(); });
}());
