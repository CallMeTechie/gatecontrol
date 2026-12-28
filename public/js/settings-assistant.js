'use strict';

// Einstellungen › KI-Assistent (templates/aurora/partials/settings-assistant.njk,
// contract docs/feature-ki-assistent.md). A section of the settings page with
// its own script like settings-ai.js: settings.js calls load() when it is
// shown; the limit, the days and the questions per hour are fields of the save
// bar, everything else acts at once. The choice of provider, model and effort
// is the sidebar's component (assistant-pick.js) — same data, same look.
// The cards of the observations are settings-assistant-watch.js.
// DOM is built with GCDialog.el / textContent only — never innerHTML.
(function () {
  const UI = window.GCAssistantUI;
  const K = window.GCAssistantKit;
  const W = window.GCAssistantWatchSettings;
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

  // ── Plans (docs/feature-ki-assistent-plaene.md): what he may propose, limits, emergency stop ──
  let plans = null; // GET /plans/settings, null on a server without plans
  let calledOff = 0; // by the emergency stop pressed here
  const MODES = ['off', 'ask']; // a further mode of the server is not offered here
  /** PUT of the changed fields; also after a failure the page shows what holds. */
  async function savePlans(patch) {
    const r = await call('PUT', '/plans/settings', patch);
    if (r.ok) { plans = r; tell({ k: 'cfg' }); } else toast(r.error, 'error');
    renderPlans();
    if (r.ok && W) W.reload(); // whether a suggestion can become a plan depends on it
    return r;
  }
  function modeRow(a) {
    const seg = el('div', { class: 'st-seg as-s-seg', role: 'group', 'aria-label': a.label }, MODES.map((m) => el('button', {
      type: 'button', class: 'st-seg-btn', id: 'as-plan-' + a.id + '-' + m, 'data-mode': m, 'aria-pressed': a.mode === m ? 'true' : 'false', disabled: !(a.modes || []).includes(m),
      text: t('assistant.ui.set.mode_' + m), on: { click: () => { if (a.mode !== m) savePlans({ areas: { [a.id]: m } }); } },
    })));
    return el('li', { class: 'stx-row' }, [el('span', { class: 'stx-nm' }, [el('b', { text: a.label }), a.hint ? el('small', { text: a.hint }) : null]), seg]);
  }
  const allTo = (mode) => savePlans({ areas: Object.fromEntries(plans.areas.map((a) => [a.id, mode])) });
  const watched = () => !!W && W.on(); // then the emergency stop holds for everything
  async function stopAll() {
    const r = await call('POST', '/plans/stop-all', {});
    calledOff = r.ok ? Number(r.calledOff) || 0 : 0;
    await afterStop(r);
  }
  /** Allowing changes again always asks who it is. */
  async function resume() {
    const r = await window.GCAssistantPlans.identify({
      text: t(watched() ? 'assistant.ui.set.resume_text_all' : 'assistant.ui.set.resume_text'), ok: t(watched() ? 'assistant.ui.set.resume_all' : 'assistant.ui.set.resume'),
      begin: () => call('POST', '/plans/resume/confirm', {}), run: (confirmation) => call('POST', '/plans/resume', { confirmation }),
    });
    if (r) await afterStop(r);
  }
  async function afterStop(r) {
    if (!r.ok) toast(r.error, 'error');
    const s = await call('GET', '/plans/settings');
    if (s.ok) plans = s;
    renderPlans();
    if (W) await W.reload();
    tell({ k: 'cfg' });
    const b = $('as-s-stop').querySelector('button');
    if (b) b.focus({ preventScroll: true });
  }
  function onceButton(cls, id, text, run) {
    const b = el('button', { type: 'button', class: 'pgx-btn' + cls, id, text });
    b.addEventListener('click', async () => { if (b.disabled) return; b.disabled = true; await run(); b.disabled = false; });
    return b;
  }
  /** The emergency stop is on and a channel change still stands for the night: it could not be called off. */
  function leftNode(list) {
    return el('div', { class: 'apl-note', 'data-tone': 'crit', role: 'alert', id: 'as-s-planned' }, [
      el('b', { text: t('assistant.ui.set.not_called_off') }),
      el('ul', { class: 'as-s-left' }, list.map((p) => el('li', {}, [
        el('bdi', { class: 'apl-v', text: String(p.gateway || '') }), ' ' + t('assistant.ui.set.left_channel', { to: p.to, when: window.GCAssistantPlans.when(p.at) }) + ' ',
        p.planId ? el('a', { class: 'asp-link', href: '/approvals?plan=' + encodeURIComponent(p.planId), text: t('assistant.ui.set.left_plan') }) : null,
      ]))),
      el('p', { text: t('assistant.ui.set.left_help') }),
    ]);
  }
  /** … and one is on its way to the gateway this very moment: nobody can hold it any more. */
  function sendingNode(list) {
    return el('div', { class: 'apl-note', 'data-tone': 'crit', role: 'alert', id: 'as-s-sending' }, [
      el('b', { text: t('assistant.ui.set.sending') }),
      el('ul', { class: 'as-s-left' }, list.map((p) => el('li', {}, [
        el('bdi', { class: 'apl-v', text: String(p.gateway || '') }), ' ' + t('assistant.ui.set.sending_channel', { to: p.to }) + ' ',
        p.planId ? el('a', { class: 'asp-link', href: '/approvals?plan=' + encodeURIComponent(p.planId), text: t('assistant.ui.set.left_plan') }) : null,
      ]))),
    ]);
  }
  let sendTimer = null; // the note goes once the change is through
  async function refreshPlans() { const r = await call('GET', '/plans/settings'); if (r.ok) { plans = r; renderPlans(); if (W) W.reload(); } }
  function renderPlans() {
    document.querySelectorAll('[data-as-plans]').forEach((n) => { n.hidden = !plans; });
    if (!plans) return;
    $('st-status-ki-assistent').textContent = t(watched() ? 'assistant.ui.set.desc_watch' : 'assistant.ui.set.desc_plans');
    fillRows($('as-s-plans'), (plans.areas || []).map(modeRow));
    fillRows($('as-s-plan-notify'), [notifyRow()]);
    const locked = $('as-s-locked');
    clear(locked);
    (plans.locked || []).forEach((l) => locked.appendChild(el('li', { class: 'pgx-pill', text: l.label })));
    const day = plans.today || {};
    $('as-plan-day-hint').textContent = t('assistant.ui.set.per_day_hint', { used: day.used || 0, limit: day.limit || 0 });
    const box = $('as-s-stop');
    clear(box);
    clearTimeout(sendTimer);
    if (plans.stopped) {
      const now = Array.isArray(plans.sending) ? plans.sending : [];
      if (now.length) { box.append(sendingNode(now)); sendTimer = setTimeout(refreshPlans, 5000); }
      const left = Array.isArray(plans.planned) ? plans.planned : [];
      if (left.length) box.append(leftNode(left));
      box.append(el('div', { class: 'apl-note', 'data-tone': 'crit' }, [el('b', { text: t(watched() ? 'assistant.ui.set.stopped_all' : 'assistant.ui.set.stopped') }), el('p', { text: t(watched() ? 'assistant.ui.set.stopped_all_text' : 'assistant.ui.set.stopped_text') }),
        calledOff ? el('p', { text: tn('assistant.ui.set.called_off', calledOff) }) : null,
        plans.stopped.by ? el('p', { class: 'apl-sm', text: t('assistant.ui.set.stopped_by', { name: plans.stopped.by, when: window.GCAssistantPlans.when(plans.stopped.at) }) }) : null]),
      onceButton('', 'as-s-resume', t(watched() ? 'assistant.ui.set.resume_all' : 'assistant.ui.set.resume'), resume));
    } else box.append(el('p', { class: 'pgx-hint', text: t(watched() ? 'assistant.ui.set.stop_text_all' : 'assistant.ui.set.stop_text') }), onceButton(' pgx-btn-crit', 'as-s-stop-all', t(watched() ? 'assistant.ui.set.stop_everything' : 'assistant.ui.set.stop_all'), stopAll));
  }
  function notifyRow() {
    const on = !!plans.settings.notify;
    const sw = el('button', { type: 'button', class: 'pgx-sw', role: 'switch', id: 'as-s-plan-push', 'aria-checked': on ? 'true' : 'false', 'aria-label': t('assistant.ui.set.notify') }, el('span', { 'aria-hidden': 'true' }));
    sw.addEventListener('click', () => { sw.setAttribute('aria-checked', on ? 'false' : 'true'); savePlans({ notify: !on }); });
    return el('li', { class: 'stx-row' }, [el('span', { class: 'stx-nm' }, [el('b', { text: t('assistant.ui.set.notify') }), el('small', { text: t('assistant.ui.set.notify_hint') })]), sw]);
  }
  /** Reads them; only a server that says it knows plans is asked. */
  async function loadPlans() {
    const st = await call('GET', '');
    const r = st.ok && st.plans ? await call('GET', '/plans/settings') : null;
    plans = r && r.ok ? r : null;
    if (W) await W.load(st, { fillRows, savePlans });
    if (r && !r.ok) toast(r.error, 'error');
    if (!plans) return;
    const l = plans.limits || {};
    if (l.perDay) { $('as-plan-day').min = String(l.perDay.min); $('as-plan-day').max = String(l.perDay.max); }
    const sel = $('as-plan-hours');
    clear(sel);
    (l.validHours || [plans.settings.validHours]).forEach((h) => sel.appendChild(el('option', { value: String(h), text: tn('assistant.ui.set.hours', h) })));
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
    if (W) W.render();
  }

  let wired = false;
  function wire() {
    if (wired) return;
    wired = true;
    UI.mount($('as-s-pick'));
    store.on(render);
    $('as-s-plans-ask').addEventListener('click', () => allTo('ask'));
    $('as-s-plans-off').addEventListener('click', () => allTo('off'));
    UI.onTell((m) => { if (m.k === 'cfg' && plans) refreshPlans(); });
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
    return Object.assign({ 'as-limit': Number.isInteger(n) ? String(n) : n.toFixed(2).replace('.', lang === 'en' ? '.' : ','), 'as-days': String(s.historyDays), 'as-perhour': String(s.perHour),
      'as-plan-day': plans ? String(plans.settings.perDay) : '', 'as-plan-hours': plans ? String(plans.settings.validHours) : '' }, W ? W.values() : {});
  }

  /** A refusal that names a field stands at that field. */
  const byField = (r) => (!r.ok && r.field ? Object.assign({}, r, { fields: { [r.field]: r.error } }) : r);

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
      await loadPlans();
      const l = r.limits || {};
      [['as-limit', l.limitCents, 100], ['as-days', l.historyDays, 1], ['as-perhour', l.perHour, 1]].forEach(([id, x, by]) => {
        if (x) { $(id).setAttribute('min', String(x.min / by)); $(id).setAttribute('max', String(x.max / by)); }
      });
      // the fields are filled after this returns; the sum follows them
      setTimeout(() => { render(); renderPlans(); }, 0);
      return values();
    },
    onChange(e) { if (e.target && e.target.id === 'as-limit') renderBudget(); if (W && e.target && e.target.id === 'as-w-budget') W.renderBudget(); },
    onDiscard() { renderBudget(); if (W) W.renderBudget(); },
    validate(v, dirty) { return Object.assign(dirty.includes('as-limit') && K.centsOf(v['as-limit']) === null ? { 'as-limit': t('assistant.ui.set.limit_invalid') } : {}, W ? W.validate(v, dirty) : {}); },
    groups: [{
      fields: ['as-limit', 'as-days', 'as-perhour'],
      map: { limitCents: 'as-limit', historyDays: 'as-days', perHour: 'as-perhour' },
      async save(v) {
        const r = await store.save({ limitCents: K.centsOf(v['as-limit']), historyDays: Number(v['as-days']), perHour: Number(v['as-perhour']) });
        return byField(r);
      },
    }, {
      fields: ['as-plan-day', 'as-plan-hours'],
      map: { perDay: 'as-plan-day', validHours: 'as-plan-hours' },
      async save(v) {
        const r = await call('PUT', '/plans/settings', { perDay: Number(v['as-plan-day']), validHours: Number(v['as-plan-hours']) });
        if (r.ok) { plans = r; renderPlans(); tell({ k: 'cfg' }); }
        return byField(r);
      },
    }].concat(W ? [W.group] : []),
  };
}());
