'use strict';

// The AI assistant: what the sidebar (assistant.js) and the settings page
// (settings-assistant.js) share — texts, requests, the settings with their
// model lists, and the choice "Anbieter, Modell, Effort", which is the same
// component in both places. A change in one place (or in another tab) redraws
// the other. Contract: docs/feature-ki-assistent.md.
// DOM is built with GCDialog.el / textContent only — never innerHTML.
(function () {
  const K = window.GCAssistantKit;
  if (!K || !window.GCDialog) return;
  const el = window.GCDialog.el;
  const lang = (window.GC && window.GC.language) || undefined;

  let strings = {};
  try { strings = JSON.parse((document.getElementById('as-i18n') || {}).textContent || '{}'); } catch (_) { strings = {}; }
  function t(key, params) {
    let s = strings[key];
    if (s == null) s = window.GC && window.GC.t && window.GC.t[key] != null ? window.GC.t[key] : key;
    Object.keys(params || {}).forEach((k) => { s = String(s).split('{{' + k + '}}').join(String(params[k])); });
    return String(s);
  }
  /** A text the server side owns (assistant.sent.*), else the interface's own. */
  function serverText(key, own) { const s = t(key); return s === key ? t(own) : s; }
  /** What still goes out — above all names of people without an account. Stands wherever replacing is explained. */
  const notReplaced = () => serverText('assistant.sent.not_replaced', 'assistant.ui.not_replaced') + ' ' + t('assistant.ui.names_help');
  const tn = (key, n, params) => t(key + (n === 1 ? '_one' : '_other'), Object.assign({ n }, params || {}));
  function clear(node) { while (node && node.firstChild) node.removeChild(node.firstChild); }

  /** A request to the assistant's API. Never throws: { status, ok, code, error, …body }; status 0 = no answer. */
  async function call(method, path, body) {
    let res;
    try {
      const headers = { Accept: 'application/json' };
      if (method !== 'GET') { headers['X-CSRF-Token'] = window.GC.csrfToken; if (body !== undefined) headers['Content-Type'] = 'application/json'; }
      res = await fetch(K.BASE + path, { method, headers, credentials: 'same-origin', body: body === undefined ? undefined : JSON.stringify(body) });
    } catch (_) { return { status: 0, ok: false, code: 'network', error: t('assistant.ui.err_network') }; }
    let data = null;
    try { data = await res.json(); } catch (_) { data = null; }
    if (data && data.csrfToken) window.GC.csrfToken = data.csrfToken;
    if (!data || typeof data !== 'object') data = { ok: false };
    if (!res.ok) { data.ok = false; if (!data.error) data.error = t(res.status === 401 || res.status === 403 ? 'assistant.ui.err_session' : 'assistant.ui.err_generic'); }
    return Object.assign({}, data, { status: res.status });
  }

  // ── Between tabs: only what happened, never a text of a conversation ──
  const channel = window.BroadcastChannel ? new BroadcastChannel('gc-assistant') : null;
  const listeners = [];
  function tell(msg) { if (channel) { try { channel.postMessage(msg); } catch (_) { /* closed */ } } }
  function onTell(fn) { listeners.push(fn); }
  if (channel) channel.onmessage = (e) => { const m = e.data; if (m && typeof m.k === 'string') listeners.forEach((fn) => fn(m)); };

  // ── The settings and the model lists ──
  const subs = [];
  const store = {
    data: null, // GET /settings
    models: {}, // provider → { loading } | { ok, models, … } | { ok: false, code, error }
    on(fn) { subs.push(fn); },
    emit() { subs.forEach((fn) => fn(store)); },
    async load() {
      const r = await call('GET', '/settings');
      if (r.ok) store.data = r;
      store.emit();
      return r;
    },
    /** PUT of the changed fields; the answer is the new state. The other tabs hear of it. */
    async save(patch) {
      const r = await call('PUT', '/settings', patch);
      if (r.ok) { store.data = r; store.emit(); tell({ k: 'cfg' }); }
      return r;
    },
    async loadModels(id, refresh) {
      if (!id || (store.models[id] && store.models[id].loading)) return;
      store.models[id] = { loading: true };
      store.emit();
      const r = await call('GET', '/providers/' + encodeURIComponent(id) + '/models' + (refresh ? '?refresh=1' : ''));
      store.models[id] = r;
      store.emit();
    },
    modelOf(id, modelId) {
      const m = store.models[id];
      return (m && m.models || []).find((x) => x.id === modelId) || null;
    },
  };
  onTell((m) => { if (m.k === 'cfg' && store.data) store.load(); });

  const effortName = (e) => t('assistant.ui.effort.' + e);

  // ── The component ──
  let seq = 0;
  /** Draws the choice into `host` and keeps it up to date. */
  function mount(host) {
    const uid = 'asp' + (++seq);
    let query = '';
    let error = '';
    let hint = null; // provider without a key that was clicked
    let saving = false;

    async function put(patch, focus) {
      saving = true;
      error = '';
      const r = await store.save(patch);
      saving = false;
      if (!r.ok) { error = r.error; draw(focus); }
    }

    function providerButtons(s) {
      const group = el('div', { class: 'asp-prov', role: 'group', 'aria-labelledby': uid + '-p' });
      K.PROVIDERS.forEach((p) => {
        const state = ((store.data.providers || []).find((x) => x.id === p.id) || {}).state || 'no_key';
        const sub = state === 'ok' ? (p.by || t('assistant.ui.pick.many')) : t('assistant.ui.pick.state_' + (state === 'off' ? 'off' : 'no_key'));
        const b = el('button', { type: 'button', class: 'asp-p', 'data-provider': p.id, 'data-state': state, 'aria-pressed': s.provider === p.id ? 'true' : 'false' },
          [el('b', { text: p.name }), el('small', { text: sub })]);
        b.addEventListener('click', () => {
          if (saving) return;
          if (state !== 'ok') { hint = p.id; draw('[data-provider="' + p.id + '"]'); return; }
          hint = null;
          if (s.provider === p.id) { draw('[data-provider="' + p.id + '"]'); return; }
          query = '';
          put({ provider: p.id }, '[data-provider="' + p.id + '"]');
        });
        group.appendChild(b);
      });
      return group;
    }

    function fillSelect(sel, s, list) {
      clear(sel);
      const groups = K.groupModels(list.models, { byMaker: s.provider === 'openrouter', query, selected: s.model });
      const known = (list.models || []).some((m) => m.id === s.model);
      if (!s.model) sel.appendChild(el('option', { value: '', text: t('assistant.ui.pick.choose') }));
      else if (!known) sel.appendChild(el('option', { value: s.model, text: t('assistant.ui.pick.gone', { model: s.model }) }));
      groups.forEach((g) => {
        const into = g.maker ? sel.appendChild(el('optgroup', { label: g.maker })) : sel;
        g.models.forEach((m) => into.appendChild(el('option', { value: m.id, text: (m.name || m.id) + (m.deprecated ? ' ' + t('assistant.ui.pick.deprecated') : '') })));
      });
      sel.value = s.model || '';
    }

    function modelPart(s) {
      const part = el('div', { class: 'asp-part' });
      const list = store.models[s.provider];
      const sel = el('select', { class: 'asp-sel', id: uid + '-m' });
      const label = el('label', { class: 'asp-lb', for: uid + '-m', text: t('assistant.ui.pick.model') });
      part.appendChild(label);
      if (!list || list.loading) {
        sel.disabled = true;
        sel.appendChild(el('option', { value: '', text: t('assistant.ui.pick.loading') }));
        part.appendChild(sel);
        return part;
      }
      if (!list.ok) {
        const again = el('button', { type: 'button', class: 'asp-link', 'data-again': '', text: t('assistant.ui.retry') });
        again.addEventListener('click', () => store.loadModels(s.provider, true));
        part.appendChild(el('p', { class: 'asp-err', role: 'alert' }, [list.error + ' ', again]));
        return part;
      }
      if (s.provider === 'openrouter') {
        const count = el('span', { class: 'st-sr', 'aria-live': 'polite' });
        const box = el('input', { type: 'search', class: 'asp-search', placeholder: t('assistant.ui.pick.search'), 'aria-label': t('assistant.ui.pick.search'), autocomplete: 'off', spellcheck: 'false', value: query });
        const none = el('p', { class: 'asp-mu', text: t('assistant.ui.pick.none') });
        none.hidden = true;
        box.addEventListener('input', () => {
          query = box.value;
          fillSelect(sel, s, list);
          const n = K.countMatches(list.models, query);
          none.hidden = n > 0;
          count.textContent = tn('assistant.ui.pick.found', n);
        });
        part.append(box, count, none);
      }
      fillSelect(sel, s, list);
      sel.addEventListener('change', () => { if (sel.value && sel.value !== s.model) put({ provider: s.provider, model: sel.value }, 'select'); });
      part.appendChild(sel);
      const m = store.modelOf(s.provider, s.model);
      if (m && m.price && !(m.price.input == null)) {
        part.appendChild(el('p', { class: 'asp-mu', text: t(m.price.estimated ? 'assistant.ui.pick.price_estimated' : 'assistant.ui.pick.price', { input: money(m.price.input), output: money(m.price.output) }) }));
      } else if (s.model && !m) part.appendChild(el('p', { class: 'asp-err', text: t('assistant.ui.pick.gone_hint') }));
      return part;
    }
    function money(v) { try { return new Intl.NumberFormat(lang, { style: 'currency', currency: 'USD', currencyDisplay: 'narrowSymbol' }).format(Number(v) || 0); } catch (_) { return '$' + v; } }

    function effortPart(s) {
      const m = store.modelOf(s.provider, s.model);
      if (!m) return null;
      const i = K.effortIndex(m, s.effort);
      if (i < 0) return el('p', { class: 'asp-mu', 'data-no-effort': '', text: t('assistant.ui.pick.no_effort') });
      const names = m.efforts.map(effortName);
      const value = el('span', { class: 'asp-val', text: names[i] });
      const r = el('input', { type: 'range', class: 'asp-range', id: uid + '-e', min: '0', max: String(m.efforts.length - 1), step: '1', 'aria-valuetext': names[i] });
      r.value = String(i);
      r.addEventListener('input', () => { value.textContent = names[+r.value]; r.setAttribute('aria-valuetext', names[+r.value]); });
      r.addEventListener('change', () => { const e = m.efforts[+r.value]; if (e !== s.effort) put({ provider: s.provider, effort: e }, 'input[type=range]'); });
      return el('div', { class: 'asp-part' }, [
        el('label', { class: 'asp-lb', for: uid + '-e' }, [el('span', { text: t('assistant.ui.pick.effort') }), value]),
        r,
        el('div', { class: 'asp-tk', 'aria-hidden': 'true' }, [el('span', { text: t('assistant.ui.pick.faster') }), el('span', { text: t('assistant.ui.pick.deeper') })]),
      ]);
    }

    function draw(focus) {
      const active = document.activeElement;
      const keep = focus || (host.contains(active) ? selectorOf(active) : null);
      const pos = active && active.type === 'search' && host.contains(active) ? active.selectionStart : null;
      clear(host);
      if (!store.data) { host.appendChild(el('p', { class: 'asp-mu', text: t('assistant.ui.loading') })); return; }
      const s = store.data.settings;
      host.appendChild(el('div', { class: 'asp-part' }, [el('span', { class: 'asp-lb', id: uid + '-p', text: t('assistant.ui.pick.provider') }), providerButtons(s)]));
      if (hint) {
        host.appendChild(el('p', { class: 'asp-note', role: 'status' }, [t('assistant.ui.pick.key_hint', { name: K.providerName(hint) }) + ' ',
          el('a', { href: '/settings/ki', text: t('assistant.ui.setup_provider') })]));
      }
      if (s.provider) {
        const st = (store.data.providers || []).find((x) => x.id === s.provider);
        if (st && st.state === 'ok') {
          if (!store.models[s.provider]) { store.loadModels(s.provider); return; } // draws again
          host.appendChild(modelPart(s));
          const e = effortPart(s);
          if (e) host.appendChild(e);
        } else if (!hint) {
          host.appendChild(el('p', { class: 'asp-note' }, [t('assistant.ui.pick.key_hint', { name: K.providerName(s.provider) }) + ' ', el('a', { href: '/settings/ki', text: t('assistant.ui.setup_provider') })]));
        }
      } else host.appendChild(el('p', { class: 'asp-mu', text: t('assistant.ui.pick.first') }));
      if (error) host.appendChild(el('p', { class: 'asp-err', role: 'alert', text: error }));
      if (s.provider === 'openrouter') host.appendChild(el('p', { class: 'asp-note' }, [el('b', { text: t('assistant.ui.note') + ' ' }), t('assistant.ui.openrouter_note')]));
      if (keep) {
        const n = host.querySelector(keep);
        if (n && n !== document.activeElement) { n.focus({ preventScroll: true }); if (pos != null && n.setSelectionRange) n.setSelectionRange(pos, pos); }
      }
    }
    function selectorOf(n) {
      if (n.dataset && n.dataset.provider) return '[data-provider="' + n.dataset.provider + '"]';
      if (n.type === 'range') return 'input[type=range]';
      if (n.type === 'search') return 'input[type=search]';
      return n.tagName === 'SELECT' ? 'select' : null;
    }

    store.on(() => draw());
    draw();
    return { draw };
  }

  window.GCAssistantUI = { t, tn, serverText, notReplaced, el, clear, call, tell, onTell, store, mount, effortName, lang };
}());
