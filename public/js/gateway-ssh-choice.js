'use strict';

// Pi-Assistent, Schritt 2 › Erweitert › „SSH-Schlüssel für Fernwartung“ (templates/aurora/partials/gateway-ssh-choice.njk,
// docs/feature-gateway-ssh.md) — kept apart from gateway-wizard.js:
//
//   * „Kein SSH“ (default): nothing; the textarea #gwz-ssh stays empty, so settings.txt carries no key.
//   * „Eigenen Schlüssel einfügen“: #gwz-ssh as before (only in the set-up file, checked by gateway-kit.js); typing a
//     key there chooses this option, choosing another option empties it.
//   * „GateControl-Schlüssel verwenden“: only switches the gateway on at the server once the assistant created it
//     (event gc:gateway-wizard) — PUT /api/v1/gateways/:id/ssh { enabled: true }. The Pi gets the line after it first
//     connected, with its config pull; nothing goes onto the SD card. Greyed while the remote maintenance is not
//     allowed in the settings; „Jetzt erzeugen“ only the very first time (POST /api/v1/gateway-ssh/key).
(function () {
  const box = document.getElementById('gwz-sshc');
  if (!box) return;
  const $ = (id) => document.getElementById(id);
  let I = {};
  try { I = JSON.parse((document.getElementById('gwiz-i18n') || {}).textContent || '{}') || {}; } catch (e) { I = {}; }
  const T = (k, p) => { let s = (window.GC && window.GC.t && window.GC.t[k]) || I[k] || k; Object.keys(p || {}).forEach((x) => { s = s.split('{{' + x + '}}').join(String(p[x])); }); return s; };
  // a code without a text of its own (a refused or ended sign-in) gets the general one
  const why = (e) => { const k = 'gwp.ssh.err.' + (e.code || 'generic'); const x = T(k); return x === k ? T('gwp.ssh.err.generic') : x; };
  const csrf = () => (window.GC && window.GC.csrfToken) || '';
  let status = null;
  const applied = new Set();

  function api(method, url, body) {
    const o = { method, credentials: 'same-origin', headers: { Accept: 'application/json' } };
    if (method !== 'GET') o.headers['X-CSRF-Token'] = csrf();
    if (body !== undefined) { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(body); }
    return fetch(url, o).then((r) => r.json().catch(() => ({})).then((j) => { if (!r.ok || j.ok === false) { const e = new Error(j.error || 'failed'); e.code = j.code; throw e; } return j; }));
  }
  function choice() { const r = box.querySelector('input[name="gwz-sshc"]:checked'); return r ? r.value : 'none'; }
  function err(msg) { const n = $('gwz-sshc-err'); n.textContent = msg || ''; n.hidden = !msg; }

  function render() {
    const s = status;
    const gc = $('gwz-sshc-gc');
    const usable = !!(s && s.enabled);
    gc.disabled = !usable;
    $('gwz-sshc-gc-row').classList.toggle('gwz-sshc-dis', !usable);
    $('gwz-sshc-off').hidden = !s || usable;
    $('gwz-sshc-new').hidden = !(usable && !s.key && choice() === 'gatecontrol');
    const k = $('gwz-sshc-key');
    k.hidden = !(usable && s.key);
    if (s && s.key) k.textContent = T('gwp.ssh.wiz.key_fp', { fp: s.key.fingerprint });
    if (!usable && choice() === 'gatecontrol') $('gwz-sshc-none').checked = true;
    $('gwz-sshc-ownkey').classList.toggle('gwz-sshc-muted', choice() !== 'own');
  }

  function load() {
    return api('GET', '/api/v1/gateway-ssh').then((j) => { status = j.ssh; render(); }, () => { status = { enabled: false, key: null }; render(); });
  }

  // „Kein SSH“ / GateControl-Schlüssel chosen: no own key in settings.txt
  box.addEventListener('change', (ev) => {
    err('');
    if (ev.target && ev.target.name === 'gwz-sshc' && ev.target.value !== 'own') $('gwz-ssh').value = '';
    render();
  });
  $('gwz-sshc-generate').addEventListener('click', () => {
    const b = $('gwz-sshc-generate');
    b.disabled = true;
    api('POST', '/api/v1/gateway-ssh/key', {}).then((j) => { status = j.ssh; b.disabled = false; render(); }, (e) => { b.disabled = false; err(why(e)); });
  });
  // an own key typed into the textarea (also when the assistant opens again with one): that choice
  $('gwz-ssh').addEventListener('input', () => { if ($('gwz-ssh').value.trim()) { $('gwz-sshc-own').checked = true; render(); } });

  // the assistant created the gateway: switch the remote maintenance on for it (once)
  document.addEventListener('gc:gateway-wizard', (ev) => {
    const id = ev && ev.detail && ev.detail.peerId;
    if (!id || applied.has(String(id)) || choice() !== 'gatecontrol' || !(status && status.enabled && status.key)) return;
    applied.add(String(id));
    api('PUT', '/api/v1/gateways/' + encodeURIComponent(String(id)) + '/ssh', { enabled: true }).catch((e) => {
      applied.delete(String(id));
      err(T('gwp.ssh.wiz.apply_failed') + ' ' + why(e));
    });
  });

  // load lazily, the first time the advanced part opens (admins only reach this page)
  const adv = document.getElementById('gwz-advanced');
  // an own key already in the textarea (the assistant was opened again): show it as that choice
  const sync = () => { if ($('gwz-ssh').value.trim() && choice() !== 'own') $('gwz-sshc-own').checked = true; render(); };
  if (adv) adv.addEventListener('toggle', () => { if (!adv.open) return; sync(); if (!status) load(); });
  else load();
  render();
  window.GCGatewaySshChoice = { choice, reload: load };
})();
