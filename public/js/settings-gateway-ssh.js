'use strict';

// Einstellungen › Sicherheit › Fernwartung per SSH (settings.njk section "fernwartung", docs/feature-gateway-ssh.md):
// the card „GateControl-SSH-Schlüssel“ — „SSH-Fernwartung für Gateways erlauben“ (off by default), „Jetzt erzeugen“,
// fingerprint and public line (copy), „Erneuern …“ / „Jetzt abschließen“, „Widerrufen …“, and which gateways use the
// key (confirmed, waiting, offline, still the old key, by hand). Every action is immediate (no save bar).
// API /api/v1/gateway-ssh (routes/api/gatewaySsh.js). The private key is never shown — there is nothing to show.
// DOM with GCDialog.el / textContent only — never innerHTML.
(function () {
  if (!document.getElementById('gssh-card')) return;
  const D = window.GCDialog;
  const K = window.GCGatewaySshKit;
  if (!D || !K) return;
  const el = D.el;
  const $ = (id) => document.getElementById(id);
  const API = '/api/v1/gateway-ssh';
  const lang = (window.GC && window.GC.language) || undefined;
  let view = null;

  function t(key, params) {
    const s = window.GC && window.GC.t && window.GC.t[key] != null ? window.GC.t[key] : key;
    return window.GCSettingsUI ? window.GCSettingsUI.fmt(s, params) : s;
  }
  function toast(msg, type) { if (window.showToast) window.showToast(msg, type || 'success'); }
  function when(iso) {
    if (!iso) return '—';
    try { return new Date(iso).toLocaleString(lang, { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }); } catch (_) { return iso; }
  }
  function errOf(e) {
    const code = e && ((e.data && e.data.code) || e.code);
    const k = 'st.gssh.err.' + (code || 'generic');
    const s = t(k);
    return s === k ? t('st.gssh.err.generic') : s;
  }
  function showErr(msg) { const n = $('gssh-err'); n.textContent = msg || ''; n.hidden = !msg; }
  function call(method, path, body) {
    const fn = method === 'GET' ? window.api.get : (method === 'PUT' ? window.api.put : window.api.post);
    return Promise.resolve(fn(API + (path || ''), body)).then((r) => {
      if (!r || r.ok === false) { const e = new Error('failed'); e.data = r; throw e; }
      return r;
    });
  }

  function copy(text, btn) {
    const done = () => { const old = btn.textContent; btn.textContent = t('st.gssh.copied'); setTimeout(() => { btn.textContent = old; }, 1600); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, () => {});
  }

  function row(label, value, mono) {
    return el('div', { class: 'gssh-fact' }, [el('span', { class: 'gssh-fact-l', text: label }), el('span', { class: 'gssh-fact-v' + (mono ? ' st-mono' : ''), text: value })]);
  }

  function render() {
    const v = view;
    const body = $('gssh-body');
    const sw = $('gssh-enabled');
    sw.setAttribute('aria-checked', v && v.enabled ? 'true' : 'false');
    const stTag = $('gssh-state');
    const nodes = [];
    if (!v) { body.replaceChildren(el('p', { class: 'st-empty', text: t('common.loading') })); return; }
    stTag.hidden = false;
    stTag.className = 'tag ' + (v.enabled && v.key ? 'tag-green' : 'tag-grey');
    stTag.textContent = t(v.enabled && v.key ? 'st.gssh.state_on' : 'st.gssh.state_off');
    if (!v.key) {
      nodes.push(el('div', { class: 'gssh-new' }, [
        el('p', { class: 'st-hint', text: t('st.gssh.none') }),
        el('button', { type: 'button', class: 'pgx-btn pgx-btn-pri', id: 'gssh-generate', text: t('st.gssh.generate'), on: { click: generate } }),
        el('p', { class: 'st-hint', text: t('st.gssh.generate_hint') }),
      ]));
      body.replaceChildren(...nodes);
      return;
    }
    const k = v.key;
    if (!k.readable) {
      nodes.push(el('div', { class: 'stx-box', 'data-tone': 'warn' }, [
        el('b', { text: t('st.gssh.unreadable_t') }), ' ', t('st.gssh.unreadable'), ' ',
        el('button', { type: 'button', class: 'pgx-btn pgx-btn-sm', id: 'gssh-regenerate', text: t('st.gssh.regenerate'), on: { click: generate } }),
      ]));
    }
    if (k.remind && !v.next) nodes.push(el('p', { class: 'stx-box', 'data-tone': 'info', text: t('st.gssh.remind', { days: k.ageDays }) }));
    const facts = el('div', { class: 'gssh-facts' }, [
      row(t('st.gssh.type'), 'ed25519'),
      row(t('st.gssh.fingerprint'), k.fingerprint, true),
      row(t('st.gssh.created'), t('st.gssh.created_value', { at: when(k.createdAt), by: k.createdBy || '—' })),
    ]);
    const pub = el('div', { class: 'gssh-pub' }, [
      el('span', { class: 'gssh-fact-l', text: t('st.gssh.public') }),
      el('code', { class: 'gssh-pubkey st-mono', id: 'gssh-pubkey', text: k.publicKey }),
    ]);
    const cp = el('button', { type: 'button', class: 'pgx-btn pgx-btn-sm', id: 'gssh-copy', text: t('st.gssh.copy') });
    cp.addEventListener('click', () => copy(k.publicKey, cp));
    pub.appendChild(cp);
    nodes.push(facts, pub, el('p', { class: 'st-hint gssh-private', text: t('st.gssh.private_note') }));
    if (v.next) {
      const waiting = (v.gateways || []).filter((g) => g.mode === 'auto' && g.state !== 'confirmed' && g.state !== 'line_present').length;
      nodes.push(el('div', { class: 'stx-box', 'data-tone': 'info' }, [
        el('b', { text: t('st.gssh.rotating_t') }), ' ', t('st.gssh.rotating', { fp: v.next.fingerprint, n: waiting }), ' ',
        el('button', { type: 'button', class: 'pgx-btn pgx-btn-sm', id: 'gssh-finish', text: t('st.gssh.finish'), on: { click: finish } }),
      ]));
    }
    const list = (v.gateways || []);
    const ul = el('ul', { class: 'stx-rows gssh-gws', 'aria-label': t('st.gssh.used_by', { n: list.length }) });
    list.forEach((g) => {
      ul.appendChild(el('li', { class: 'gssh-gw', 'data-gw': String(g.peerId) }, [
        el('a', { href: '/gateways#gw/' + encodeURIComponent(String(g.peerId)) + '/features', text: g.name }),
        el('span', { class: 'tag tag-' + K.usageTone(g.state), text: t('st.gssh.gw_' + g.state) }),
      ]));
    });
    nodes.push(el('p', { class: 'st-label gssh-used', text: t('st.gssh.used_by', { n: list.length }) }));
    if (list.length) nodes.push(ul); else nodes.push(el('p', { class: 'st-hint', text: t('st.gssh.used_none') }));
    nodes.push(el('div', { class: 'gssh-acts' }, [
      el('button', { type: 'button', class: 'pgx-btn', id: 'gssh-rotate', disabled: !!v.next || !k.readable, text: t('st.gssh.rotate'), on: { click: rotate } }),
      el('button', { type: 'button', class: 'pgx-btn pgx-btn-danger', id: 'gssh-revoke', text: t('st.gssh.revoke'), on: { click: revoke } }),
    ]));
    nodes.push(el('p', { class: 'st-hint', text: t('st.gssh.acts_hint') }));
    body.replaceChildren(...nodes);
  }

  function apply(r) { view = r.ssh; render(); return r; }
  function reload() { return call('GET').then(apply, (e) => { showErr(errOf(e)); }); }
  function act(p) { showErr(''); return p.then(apply).catch((e) => { showErr(errOf(e)); }); }

  function generate() { return act(call('POST', '/key', {})).then(() => toast(t('st.gssh.generated'))); }
  async function rotate() {
    const ok = await D.confirm({ title: t('st.gssh.rotate_title'), message: t('st.gssh.rotate_msg'), okLabel: t('st.gssh.rotate_ok') });
    if (ok) act(call('POST', '/key/rotate', {}));
  }
  async function finish() {
    const ok = await D.confirm({ title: t('st.gssh.finish_title'), message: t('st.gssh.finish_msg'), okLabel: t('st.gssh.finish_ok'), danger: true });
    if (ok) act(call('POST', '/key/rotate/finish', {}));
  }
  async function revoke() {
    const ok = await D.confirm({ title: t('st.gssh.revoke_title'), message: t('st.gssh.revoke_msg'), okLabel: t('st.gssh.revoke_ok'), danger: true });
    if (ok) act(call('POST', '/key/revoke', {})).then(() => toast(t('st.gssh.revoked')));
  }

  $('gssh-enabled').addEventListener('click', () => {
    const next = !(view && view.enabled);
    const sw = $('gssh-enabled');
    sw.disabled = true;
    act(call('PUT', '', { enabled: next })).then(() => { sw.disabled = false; });
  });

  window.GCSettingsExt = window.GCSettingsExt || {};
  window.GCSettingsExt.fernwartung = { load() { return reload(); } };
}());
