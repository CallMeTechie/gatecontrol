'use strict';

// Einstellungen › KI-Assistent (templates/aurora/partials/settings-assistant.njk,
// contract docs/feature-ki-assistent.md). A section of the settings page with
// its own script like settings-ai.js: settings.js calls load() when it is
// shown; the limit, the days and the questions per hour are fields of the save
// bar, everything else acts at once. The choice of provider, model and effort
// is the sidebar's component (assistant-pick.js) — same data, same look.
// DOM is built with GCDialog.el / textContent only — never innerHTML.
(function () {
  const UI = window.GCAssistantUI;
  const K = window.GCAssistantKit;
  if (!UI || !document.getElementById('as-s')) return;
  const { t, tn, el, clear, call, tell, store, lang } = UI;
  const $ = (id) => document.getElementById(id);
  const euro = (c) => K.euro(c, lang);
  function toast(msg, type) { if (window.showToast) window.showToast(msg, type || 'success'); }

  /** A row with a switch that saves at once and goes back when the server says no. */
  function switchRow(id, on, label, hint, patch, extra) {
    const o = extra || {};
    const sw = el('button', { type: 'button', class: 'pgx-sw', role: 'switch', id, 'aria-checked': on ? 'true' : 'false', 'aria-label': label, disabled: !!o.locked }, el('span', { 'aria-hidden': 'true' }));
    sw.addEventListener('click', async () => {
      const next = sw.getAttribute('aria-checked') !== 'true';
      sw.setAttribute('aria-checked', next ? 'true' : 'false');
      const r = await store.save(patch(next));
      if (!r.ok) { sw.setAttribute('aria-checked', next ? 'false' : 'true'); toast(r.error, 'error'); return; }
      if (o.after) o.after(next);
    });
    return el('li', { class: 'stx-row' }, [
      el('span', { class: 'stx-nm' }, [el('b', { text: label }), hint ? el('small', { text: hint }) : null]),
      o.locked ? el('span', { class: 'pgx-pill', 'data-tone': 'good', text: t('assistant.ui.set.always_on') }) : sw,
    ]);
  }
  /** Rows are drawn again after every save: the switch that was used keeps the focus. */
  function fillRows(box, rows) {
    const id = box.contains(document.activeElement) ? document.activeElement.id : null;
    clear(box);
    rows.forEach((r) => box.appendChild(r));
    if (id && $(id)) $(id).focus({ preventScroll: true });
  }

  function limitTyped() { const f = $('as-limit'); const c = f ? K.centsOf(f.value) : null; return c === null ? store.data.settings.limitCents : c; }
  function kv(label, value, strong) { return el('div', { class: 'pgx-kv' }, [el('span', { text: label }), el(strong ? 'b' : 'span', { class: 'pgx-mono', text: value })]); }
  /** The month: what the assistant used, both pots and their sum — with the limit as it is typed right now. */
  function renderBudget() {
    const b = store.data.budget || {};
    const a = b.assistant || {};
    const p = b.plugins || {};
    const limit = limitTyped();
    $('as-s-used').textContent = euro(a.usedCents);
    $('as-s-of').textContent = t('assistant.ui.set.used_of', { limit: euro(limit) });
    const pct = K.percent(a.usedCents, limit);
    $('as-s-bar').style.width = pct.toFixed(1) + '%';
    $('as-s-bar').classList.toggle('st-bar-warn', pct >= 80);
    const box = $('as-s-pots');
    clear(box);
    box.append(kv(t('assistant.ui.set.pot_assistant'), euro(limit)), kv(t('assistant.ui.set.pot_plugins'), euro(p.limitCents)), kv(t('assistant.ui.set.pot_sum'), euro(limit + (Number(p.limitCents) || 0)), true));
    $('as-s-note').textContent = (a.estimated ? t('assistant.ui.set.estimated') + ' ' : '') + t('assistant.ui.set.notice');
  }

  let off = null; // reason why the page cannot be used
  function render() {
    const d = store.data;
    if (!d || !$('as-s')) return;
    const s = d.settings;
    const box = $('as-s-off');
    off = d.aiEnabled === false ? t('assistant.ui.ai_off_text') : null;
    box.hidden = !off;
    box.textContent = off || '';
    fillRows($('as-s-enabled'), [switchRow('as-s-on', s.enabled, t('assistant.ui.set.enabled'), t('assistant.ui.set.enabled_hint'), (on) => ({ enabled: on }), {
      after: (on) => { if (!on) { tell({ k: 'off' }); document.dispatchEvent(new CustomEvent('gc:assistant', { detail: { off: true } })); } },
    })]);
    fillRows($('as-s-strict'), s.provider === 'openrouter'
      ? [switchRow('as-s-strict-on', s.openrouterStrict, t('assistant.ui.set.strict'), t('assistant.ui.set.strict_hint'), (on) => ({ openrouterStrict: on }))] : []);
    fillRows($('as-s-areas'), (d.areas || []).map((a) => switchRow('as-area-' + a.id, a.on, a.label, a.hint, (on) => ({ areas: { [a.id]: on } }), { locked: a.locked })));
    fillRows($('as-s-names'), [switchRow('as-s-dev', s.replaceDeviceNames, t('assistant.ui.set.names'), t('assistant.ui.set.names_hint'), (on) => ({ replaceDeviceNames: on }))]);
    $('as-s-not').textContent = UI.notReplaced();
    const never = $('as-s-never');
    clear(never);
    (d.never || []).forEach((n) => never.appendChild(el('li', { class: 'pgx-pill', text: n.label })));
    renderBudget();
  }

  let wired = false;
  function wire() {
    if (wired) return;
    wired = true;
    UI.mount($('as-s-pick'));
    store.on(render);
    $('as-s-list').addEventListener('click', () => document.dispatchEvent(new CustomEvent('gc:assistant', { detail: { history: true } })));
    $('as-s-clear').addEventListener('click', async () => {
      const ok = await window.GCDialog.confirm({ title: t('assistant.ui.set.clear'), message: t('assistant.ui.set.clear_confirm'), okLabel: t('assistant.ui.set.clear'), danger: true });
      if (!ok) return;
      const r = await call('DELETE', '/conversations');
      if (!r.ok) { toast(r.error, 'error'); return; }
      toast(tn('assistant.ui.set.cleared', Number(r.deleted) || 0));
      tell({ k: 'gone', conv: null });
      document.dispatchEvent(new CustomEvent('gc:assistant', { detail: { gone: null } }));
    });
  }
  function values() {
    const s = store.data.settings;
    const n = s.limitCents / 100;
    return { 'as-limit': Number.isInteger(n) ? String(n) : n.toFixed(2).replace('.', lang === 'en' ? '.' : ','), 'as-days': String(s.historyDays), 'as-perhour': String(s.perHour) };
  }

  window.GCSettingsExt = window.GCSettingsExt || {};
  window.GCSettingsExt['ki-assistent'] = {
    fills: true,
    async load() {
      const r = await store.load();
      if (!r.ok) { // a server without the assistant, or no answer
        $('as-s').hidden = true;
        $('as-s-off').hidden = false;
        $('as-s-off').textContent = r.status === 404 ? t('assistant.ui.set.missing') : r.error;
        return null;
      }
      $('as-s').hidden = false;
      wire();
      const l = r.limits || {};
      [['as-limit', l.limitCents, 100], ['as-days', l.historyDays, 1], ['as-perhour', l.perHour, 1]].forEach(([id, x, by]) => {
        if (x) { $(id).setAttribute('min', String(x.min / by)); $(id).setAttribute('max', String(x.max / by)); }
      });
      // the fields are filled after this returns; the sum follows them
      setTimeout(render, 0);
      return values();
    },
    onChange(e) { if (e.target && e.target.id === 'as-limit') renderBudget(); },
    onDiscard() { renderBudget(); },
    validate(v, dirty) { return dirty.includes('as-limit') && K.centsOf(v['as-limit']) === null ? { 'as-limit': t('assistant.ui.set.limit_invalid') } : {}; },
    groups: [{
      fields: ['as-limit', 'as-days', 'as-perhour'],
      map: { limitCents: 'as-limit', historyDays: 'as-days', perHour: 'as-perhour' },
      async save(v) {
        const r = await store.save({ limitCents: K.centsOf(v['as-limit']), historyDays: Number(v['as-days']), perHour: Number(v['as-perhour']) });
        return !r.ok && r.field ? Object.assign({}, r, { fields: { [r.field]: r.error } }) : r;
      },
    }],
  };
}());
