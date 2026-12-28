'use strict';

// Einstellungen › KI-Assistent, the cards of stage 3 (contract
// docs/feature-ki-assistent-beobachten.md): what he may do by himself, where the
// AI may help with it, quiet hours, his own budget, limits, weekly report and
// orders. A part of settings-assistant.js, which loads, draws and saves it; the
// cards stay hidden on a server that does not know it. Switches act at once, the
// numbers and times are fields of the save bar.
// DOM is built with GCDialog.el / textContent only — never innerHTML.
(function () {
  const UI = window.GCAssistantUI;
  const K = window.GCAssistantKit;
  if (!UI || !document.getElementById('as-w-areas')) return;
  const { t, el, clear, call, tell, store, lang } = UI;
  const $ = (id) => document.getElementById(id);
  const euro = (c) => K.euro(c, lang);
  function toast(msg, type) { if (window.showToast) window.showToast(msg, type || 'success'); }

  let data = null; // GET /watch/settings, null on a server without observations
  let host = null; // what settings-assistant.js offers: fillRows, savePlans
  let busy = false;

  async function put(patch) {
    if (busy) return;
    busy = true;
    const r = await call('PUT', '/watch/settings', patch);
    busy = false;
    if (r.ok) { data = r; tell({ k: 'cfg' }); document.dispatchEvent(new CustomEvent('gc:assistant', { detail: { watch: true } })); } else toast(r.error, 'error');
    render(); // also after a failure the page shows what holds
  }
  async function reload() { if (!data) return; const r = await call('GET', '/watch/settings'); if (r.ok) { data = r; render(); } }

  const row = (label, hint, ctl, more) => el('li', { class: 'stx-row' + (more && more.length ? ' as-w-more' : '') }, [el('span', { class: 'stx-nm' }, [el('b', { text: label }), hint ? el('small', { text: hint }) : null]), ctl].concat(more || []));
  function toggle(id, on, label, patch, off) {
    const sw = el('button', { type: 'button', class: 'pgx-sw', role: 'switch', id, 'aria-checked': on ? 'true' : 'false', 'aria-label': label, disabled: !!off }, el('span', { 'aria-hidden': 'true' }));
    sw.addEventListener('click', () => { sw.setAttribute('aria-checked', on ? 'false' : 'true'); put(patch(!on)); });
    return sw;
  }
  /** A hint with what helps: acts [[id, text, run]]. */
  const note = (text, acts) => el('div', { class: 'as-w-hint', role: 'note' }, [el('span', { text })].concat((acts || []).map(([id, label, run]) => {
    const b = el('button', { type: 'button', class: 'pgx-btn', id, text: label });
    b.addEventListener('click', async () => { if (b.disabled) return; b.disabled = true; await run(); b.disabled = false; });
    return b;
  })));

  const OFFER = { resource_disk_threshold: ['assistant.ui.set.offer_disk', 'assistant.ui.set.offer_disk_do'], backup_reminder_days: ['assistant.ui.set.offer_backup', 'assistant.ui.set.offer_backup_do'] };
  /** Checks of GateControl itself that nobody has set yet: offered where the backups and disks are watched. */
  function offers() {
    return (data.offers || []).filter((o) => Object.prototype.hasOwnProperty.call(OFFER, o.field)).map((o) => {
      const save = (value) => async () => {
        const r = await window.api.put('/api/v1/settings/alerts', { [o.field]: value }).catch(() => null);
        if (r && r.ok) await reload(); else toast((r && r.error) || t('assistant.ui.err_generic'), 'error');
      };
      return note(t(OFFER[o.field][0]), [['as-w-offer-' + o.field, t(OFFER[o.field][1], { n: o.suggested }), save(o.suggested)], ['as-w-offno-' + o.field, t('assistant.ui.set.offer_off'), save(0)]]);
    });
  }
  function areaRow(a) {
    const seg = el('div', { class: 'st-seg as-s-seg', role: 'group', 'aria-label': a.label }, K.WATCH_MODES.filter((m) => (a.modes || []).includes(m)).map((m) => el('button', {
      type: 'button', class: 'st-seg-btn', id: 'as-w-' + a.id + '-' + m, 'data-mode': m, 'aria-pressed': a.mode === m ? 'true' : 'false', text: t('assistant.ui.set.mode_' + m), on: { click: () => { if (a.mode !== m) put({ areas: { [a.id]: m } }); } },
    })));
    const miss = K.missingAsk(a);
    const more = miss.areas.map((x) => note(t(miss.all ? 'assistant.ui.set.no_plan' : 'assistant.ui.set.some_plans', { area: x.label }), [['as-w-ask-' + a.id + '-' + x.id, t('assistant.ui.set.to_ask'), () => host.savePlans({ areas: { [x.id]: 'ask' } })]]));
    return row(a.label, a.hint, seg, more.concat(a.id === 'backups' && a.mode !== 'off' ? offers() : []));
  }
  function limitTyped() { const c = K.centsOf($('as-w-budget').value); return c === null ? data.settings.budgetCents : c; }
  function renderBudget() {
    if (!data) return;
    const b = data.budget || {};
    const limit = limitTyped();
    const pct = K.percent(b.usedCents, limit);
    $('as-w-budget-hint').textContent = t('assistant.ui.set.wbudget_hint', { limit: euro(store.data.settings.limitCents), rest: euro(b.restCents) });
    $('as-w-used').textContent = euro(b.usedCents);
    $('as-w-of').textContent = t('assistant.ui.set.used_of', { limit: euro(limit) });
    $('as-w-bar').style.width = pct.toFixed(1) + '%';
    $('as-w-bar').classList.toggle('st-bar-warn', pct >= 80);
    const full = $('as-w-full');
    full.hidden = b.level !== 'full';
    full.textContent = t('assistant.ui.set.wbudget_full');
  }
  function render() {
    document.querySelectorAll('[data-as-watch]').forEach((n) => { n.hidden = !data; });
    if (!data) return;
    const s = data.settings;
    $('as-w-stopped').hidden = !data.stopped;
    host.fillRows($('as-w-areas'), (data.areas || []).map(areaRow));
    host.fillRows($('as-w-ai'), (data.ai || []).map((x) => row(x.label, x.hint, toggle('as-w-ai-' + x.id, x.on, x.label, (on) => ({ ai: { [x.id]: on } })), x.on && x.blocked === 'read_area_off' ? [note(t('assistant.ui.set.ai_blocked'))] : [])));
    host.fillRows($('as-w-extra'), [
      row(t('assistant.ui.set.w_orders'), t('assistant.ui.set.w_orders_hint'), toggle('as-w-orders', s.orders, t('assistant.ui.set.w_orders'), (on) => ({ orders: on }))),
      row(t('assistant.ui.set.w_report'), t('assistant.ui.set.w_report_hint'), toggle('as-w-report', s.report, t('assistant.ui.set.w_report'), (on) => ({ report: on }))),
    ]);
    const muted = data.mutedRules || [];
    $('as-w-mutedbox').hidden = !muted.length;
    host.fillRows($('as-w-muted'), muted.map((m) => {
      const b = el('button', { type: 'button', class: 'pgx-btn', id: 'as-w-unmute-' + m.rule, text: t('assistant.ui.watch.unmute'), 'aria-label': t('assistant.ui.watch.unmute') + ': ' + m.label });
      b.addEventListener('click', async () => { if (b.disabled) return; b.disabled = true; const r = await call('POST', '/watch/unmute-rule', { rule: m.rule }); if (r.ok) data = r; else toast(r.error, 'error'); render(); });
      return row(m.label, null, b);
    }));
    const day = data.today || {};
    $('as-w-notices-hint').textContent = t('assistant.ui.set.w_notices_hint', { n: day.notices || 0 });
    $('as-w-explained').textContent = t('assistant.ui.set.w_explained', { n: day.explained || 0, max: day.explainMax || 0 });
    renderBudget();
  }

  const FIELDS = ['as-w-from', 'as-w-to', 'as-w-budget', 'as-w-open', 'as-w-notices'];
  const QUIET = FIELDS.slice(0, 2);
  window.GCAssistantWatchSettings = {
    render, reload, renderBudget,
    on: () => !!data,
    /** `st`: GET /assistant — only a server that says it watches is asked. */
    async load(st, offered) {
      host = offered;
      const r = st.ok && st.watch ? await call('GET', '/watch/settings') : null;
      data = r && r.ok ? r : null;
      if (r && !r.ok) toast(r.error, 'error');
      if (!data) return;
      [['as-w-open', 'maxOpen', 1], ['as-w-notices', 'maxNotices', 1], ['as-w-budget', 'budgetCents', 100]].forEach(([id, k, by]) => {
        const l = (data.limits || {})[k];
        if (l) { $(id).setAttribute('min', String(l.min / by)); $(id).setAttribute('max', String(l.max / by)); }
      });
    },
    values() {
      const s = data ? data.settings : null;
      const money = (c) => (c % 100 ? (c / 100).toFixed(2).replace('.', lang === 'en' ? '.' : ',') : String(c / 100));
      return s ? { 'as-w-from': s.quiet.from, 'as-w-to': s.quiet.to, 'as-w-budget': money(s.budgetCents), 'as-w-open': String(s.maxOpen), 'as-w-notices': String(s.maxNotices) }
        : { 'as-w-from': '', 'as-w-to': '', 'as-w-budget': '', 'as-w-open': '', 'as-w-notices': '' };
    },
    validate(v, dirty) {
      const bad = {};
      if (dirty.includes('as-w-budget') && K.centsOf(v['as-w-budget']) === null) bad['as-w-budget'] = t('assistant.ui.set.limit_invalid');
      if (dirty.some((f) => QUIET.includes(f))) QUIET.forEach((f) => { if (!/^\d{2}:\d{2}$/.test(v[f] || '')) bad[f] = t('assistant.ui.set.time_invalid'); });
      return bad;
    },
    group: {
      fields: FIELDS,
      map: { 'quiet.from': 'as-w-from', 'quiet.to': 'as-w-to', quiet: 'as-w-from', budgetCents: 'as-w-budget', maxOpen: 'as-w-open', maxNotices: 'as-w-notices' },
      async save(v, dirty) {
        const has = (f) => !dirty || dirty.includes(f);
        const patch = {};
        if (QUIET.some(has)) patch.quiet = { from: v['as-w-from'], to: v['as-w-to'] };
        if (has('as-w-budget')) patch.budgetCents = K.centsOf(v['as-w-budget']);
        if (has('as-w-open')) patch.maxOpen = Number(v['as-w-open']);
        if (has('as-w-notices')) patch.maxNotices = Number(v['as-w-notices']);
        const r = await call('PUT', '/watch/settings', patch);
        if (r.ok) { data = r; render(); tell({ k: 'cfg' }); return r; }
        return r.field ? Object.assign({}, r, { fields: { [r.field]: r.error } }) : r;
      },
    },
  };
}());
