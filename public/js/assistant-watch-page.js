'use strict';

// The page „Freigaben“ (/approvals), the parts of stage 3 (contract
// docs/feature-ki-assistent-beobachten.md): next to the plans
// (assistant-approvals.js) the observations with the weekly reports and the
// orders. ?tab=observations, ?tab=orders, ?observation=<id>, ?report=<week>
// lead here (notifications do); an address only shows, it never decides.
//
// Nothing of it on a server without observations, nor while everything is off
// and there is nothing to look at. Nothing moves under a finger: what was
// decided here stays where it is until the view is changed.
(function () {
  const UI = window.GCAssistantUI;
  const K = window.GCAssistantKit;
  const P = window.GCAssistantPlans;
  const W = window.GCAssistantWatch;
  if (!UI || !P || !W || !document.getElementById('apv-areas')) return;
  const { t, tn, el, clear, call, lang } = UI;
  const D = window.GCDialog;
  const $ = (id) => document.getElementById(id);
  const AREAS = ['plans', 'observations', 'orders'];
  const GROUPS = ['open', 'done', 'self', 'mute'];
  const LIMIT = 50;
  const SETTINGS = '/settings/ki-assistent';

  let on = false;       // this server knows it, and there is something
  let st = null;        // GET /assistant
  let area = 'plans';
  let group = 'open';
  let counts = {};
  let plansOpen = null;
  let orders = null;    // { orders, max }
  let reports = null;
  let report = null;    // the one on show
  let turn = 0;
  let onPlans = () => {};

  const label = (key, n) => t(key) + (Number.isInteger(n) ? ' (' + n + ')' : '');
  function tabs() {
    const n = { plans: plansOpen, observations: counts.open, orders: orders ? orders.orders.length : null };
    AREAS.forEach((a) => { const b = $('apv-a-' + a); b.setAttribute('aria-pressed', a === area ? 'true' : 'false'); b.textContent = label('assistant.ui.watch.area.' + a, n[a]); });
    GROUPS.forEach((g) => { const b = $('apv-o-' + g); b.setAttribute('aria-pressed', g === group ? 'true' : 'false'); b.textContent = label('assistant.ui.watch.tab.' + g, counts[g]); });
  }
  /** What holds for the view on show: emergency stop, switched off, still looking around. */
  function hint() {
    const n = $('apv-whint');
    const w = st.watch;
    let text = null;
    let act = true;
    if (area === 'plans' || report) text = null;
    else if (w.stopped) text = t('assistant.ui.watch.stopped');
    else if (st.enabled === false) text = t('assistant.ui.watch.off_all');
    else if (area === 'orders' && !(w.orders && w.orders.enabled)) text = t('assistant.ui.order.off');
    else if (area === 'observations' && !w.enabled) text = t('assistant.ui.watch.off');
    else if (area === 'observations' && w.warming) { text = t('assistant.ui.watch.warming'); act = false; }
    clear(n);
    n.hidden = !text;
    if (text) n.append(el('span', { text }), act ? el('a', { class: 'as-btn', href: SETTINGS, text: t('assistant.ui.plan.open_settings') }) : '');
    const f = $('apv-flood');
    clear(f);
    if (area === 'observations' && !report && w.flood) f.append(W.floodNode(w.flood));
  }
  /** „Auftrag erteilen“: only while the sentence would be taken. */
  function giveButton() { const panel = $('as-panel'); $('apv-dnew').hidden = !(st.ready && st.watch.orders && st.watch.orders.enabled && !st.watch.stopped && panel && !panel.hidden); }
  function view() {
    $('apv-plans').hidden = area !== 'plans';
    $('apv-obs').hidden = area !== 'observations' || !!report;
    $('apv-report').hidden = area !== 'observations' || !report;
    $('apv-orders').hidden = area !== 'orders';
    tabs();
    hint();
    giveButton();
  }
  function address(q) { history.replaceState(null, '', location.pathname + (q ? '?' + q : '')); }

  function failed(list, r, again) {
    clear(list);
    const session = r.status === 401 || (r.status === 403 && !r.code);
    list.append(el('li', { class: 'apv-empty', role: 'alert' }, [el('p', { text: session ? t('assistant.ui.watch.err_session') : r.error }),
      session ? el('a', { class: 'as-btn', href: '/login', text: t('assistant.ui.login') }) : el('button', { type: 'button', class: 'as-btn', text: t('assistant.ui.retry'), on: { click: again } })]));
  }
  const empty = (key) => el('li', { class: 'apv-empty' }, [el('p', { text: t(key) })]);
  const itemOf = (list, id) => Array.from(list.children).find((n) => n.dataset.item === id) || null;
  function item(kind, id, opts) {
    const host = el('div', {});
    kind.mount(host, id, opts);
    return el('li', { 'data-item': id }, [host]);
  }

  // ══ Observations ══════════════════════════════════════════════════════
  /** Shows a list; `first`: this observation on top, in full, with the focus. */
  async function showGroup(g, first) {
    const me = ++turn;
    const list = $('apv-olist');
    group = g;
    report = null;
    view();
    list.setAttribute('aria-busy', 'true');
    const r = await call('GET', '/watch/observations?state=' + g + '&limit=' + LIMIT);
    if (me !== turn) return;
    list.removeAttribute('aria-busy');
    if (!r.ok) { failed(list, r, () => showGroup(g, first)); return; }
    counts = r.counts || {};
    tabs();
    const rows = r.observations || [];
    rows.forEach(W.observations.put);
    let ids = rows.map((o) => o.id);
    if (first) ids = [first].concat(ids.filter((id) => id !== first));
    clear(list);
    ids.forEach((id) => list.appendChild(item(W.observations, id, { brief: id !== first })));
    if (!ids.length) list.appendChild(empty('assistant.ui.watch.empty.' + g));
    if (counts[g] > rows.length) list.appendChild(el('li', { class: 'apv-end', text: t('assistant.ui.watch.limit', { n: rows.length }) }));
    W.observations.settle();
    P.settle();
    const card = first && itemOf(list, first).querySelector('[data-card]');
    if (card) { window.scrollTo(0, 0); card.focus({ preventScroll: true }); }
    if (!reports) loadReports();
  }
  /** Something changed elsewhere: the numbers, and what is new is added at the end. */
  async function more() {
    const me = turn;
    const r = await call('GET', '/watch/observations?state=open&limit=' + LIMIT);
    if (!r.ok || me !== turn) return;
    counts = r.counts || {};
    tabs();
    const list = $('apv-olist');
    if (area !== 'observations' || report || group !== 'open') return;
    const fresh = (r.observations || []).filter((o) => !itemOf(list, o.id));
    if (!fresh.length) return;
    const none = list.querySelector('.apv-empty');
    if (none) none.remove();
    fresh.forEach((o) => { W.observations.put(o); list.appendChild(item(W.observations, o.id, { brief: true })); });
    W.observations.settle();
    $('apv-live').textContent = t('assistant.ui.watch.say_new');
  }

  // ══ Weekly reports ════════════════════════════════════════════════════
  const day = (iso, back) => { const d = new Date(Date.parse(iso) - (back || 0)); try { return d.toLocaleDateString(lang, { day: 'numeric', month: 'long' }); } catch (_) { return ''; } };
  const week = (r) => t('assistant.ui.report.week', { from: day(r.from), to: day(r.to, 1000) }); // it ends at midnight
  const num = (x) => { try { return Number(x).toLocaleString(lang); } catch (_) { return String(x); } };
  async function loadReports() {
    const r = await call('GET', '/watch/reports?limit=26');
    if (!r.ok) return;
    reports = r.reports || [];
    const box = $('apv-reports');
    clear(box);
    box.hidden = !reports.length;
    if (!reports.length) return;
    box.append(el('h2', { class: 'apv-h', text: t('assistant.ui.report.all') }), el('ul', { class: 'as-hist' }, reports.map((x) => {
      const b = el('button', { type: 'button', class: 'as-histb', 'data-report': x.id, on: { click: () => { address('report=' + encodeURIComponent(x.id)); showReport(x); } } });
      b.append(el('b', { text: week(x) }), el('small', {}, W.rich(x.title)));
      return el('li', {}, [b]);
    })));
  }
  const card = (title, nodes) => el('section', { class: 'awr-card' }, [el('h3', { text: title })].concat(nodes));
  const against = (now, before, key) => (before === null || before === undefined ? '' : t(key || 'assistant.ui.report.before', { n: num(before) }));
  function bars(list) {
    return list.map((g) => {
      const bar = el('span', { class: 'awr-bar', 'aria-hidden': 'true' }, [el('i')]);
      bar.firstChild.style.width = Math.min(100, Math.max(0, Number(g.percent) || 0)) + '%';
      const away = g.minutes ? tn('assistant.ui.report.away', g.minutes) : t('assistant.ui.report.always');
      return el('div', { class: 'awr-g' }, [el('div', { class: 'awr-row' }, [el('bdi', { text: String(g.name || '') }), el('span', { class: 'apl-sm', text: [num(g.percent) + ' %', away, against(g.minutes, g.minutesBefore)].filter(Boolean).join(' · ') })]), bar]);
    });
  }
  const rows = (list, text) => el('ul', { class: 'awr-list' }, list.map((x) => el('li', {}, [el('bdi', { class: 'apl-v', text: String(x.name || '') }), ' ' + text(x)])));
  function fine(r) {
    const out = [];
    if (r.backups) out.push(r.backups.all ? t('assistant.ui.report.backups', { n: num(r.backups.complete), all: num(r.backups.all) }) : t('assistant.ui.report.backups_none'));
    if (r.certificates && r.certificates.all) out.push(t('assistant.ui.report.certs', { n: num(r.certificates.valid), all: num(r.certificates.all) }));
    return out.map((text) => el('p', { text }));
  }
  function showReport(r) {
    turn += 1; // a list on its way does not come over it
    report = r;
    view();
    const n = r.numbers || {};
    const tile = (value, text) => el('div', { class: 'awr-tile' }, [el('b', { text: value }), el('span', { text })]);
    const states = fine(r);
    const box = $('apv-report');
    const back = el('button', { type: 'button', class: 'asp-link', id: 'awr-back', text: '‹ ' + t('assistant.ui.report.back'), on: { click: () => { address('tab=observations'); showGroup('open').then(() => $('apv-o-open').focus({ preventScroll: true })); } } });
    clear(box);
    box.append(el('p', {}, [back]), ...[
      el('section', { class: 'awr-card', id: 'awr-top', tabindex: '-1' }, [
        el('p', { class: 'apl-sm', text: week(r) }),
        el('div', { class: 'awd-line' }, [el('h2', { class: 'awo-t' }, W.rich(r.title)), P.chip(t(r.by === 'ai' ? 'assistant.ui.watch.by_ai' : 'assistant.ui.watch.by_rule'), '')]),
        el('p', {}, W.rich(r.say)),
        r.partial ? el('p', { class: 'apl-sm', 'data-partial': '', text: t('assistant.ui.report.partial') }) : null,
      ]),
      el('div', { class: 'awr-tiles' }, [tile(num(n.open || 0), t('assistant.ui.report.open')), tile(num(n.self || 0), t('assistant.ui.report.self')), tile(num(n.plansApproved || 0), t('assistant.ui.report.approved')), tile(K.euro(n.costCents, lang), t('assistant.ui.report.cost'))]),
      (r.todo || []).length ? card(t('assistant.ui.report.todo'), [el('ul', { class: 'awr-list' }, r.todo.map((x) => el('li', {}, [
        el('a', { class: 'asp-link', href: '/approvals?observation=' + encodeURIComponent(x.observationId) }, W.rich(x.title)), x.planId ? document.createTextNode(' · ' + t('assistant.ui.watch.with_plan')) : null])))]) : null,
      (r.gateways || []).length ? card(t('assistant.ui.report.gateways'), bars(r.gateways)) : null,
      (r.internet || []).length ? card(t('assistant.ui.report.internet'), [rows(r.internet, (x) => [tn('assistant.ui.report.outages', x.outages || 0), against(x.outages, x.outagesBefore)].filter(Boolean).join(' · '))]) : null,
      (r.zigbee || []).length ? card(t('assistant.ui.report.zigbee'), [rows(r.zigbee, (x) => [t('assistant.ui.report.score', { n: num(x.score) }), against(x.score, x.scoreBefore)].filter(Boolean).join(' · '))]) : null,
      states.length ? card(t('assistant.ui.report.state'), states) : null,
    ].filter(Boolean), el('div', { class: 'as-acts', id: 'awr-acts' }));
    acts(r, null);
    window.scrollTo(0, 0);
    $('awr-top').focus({ preventScroll: true });
  }
  /** Cancelling the report (and taking that back), deleting this one. */
  async function acts(r, known) {
    const box = $('awr-acts');
    const s = known || await call('GET', '/watch/settings');
    if (report !== r || $('awr-acts') !== box) return;
    const had = document.activeElement && box.contains(document.activeElement) ? document.activeElement.id : null;
    clear(box);
    if (s.ok && s.settings) {
      const is = !!s.settings.report;
      const b = el('button', { type: 'button', class: 'as-btn', id: 'awr-sub', text: t(is ? 'assistant.ui.report.cancel' : 'assistant.ui.report.again') });
      b.addEventListener('click', async (e) => { if (!e.isTrusted || b.disabled) return; b.disabled = true; const x = await call('PUT', '/watch/settings', { report: !is }); if (x.ok) acts(r, x); else { b.disabled = false; note(x); } });
      if (!is) box.append(el('p', { class: 'apl-sm', text: t('assistant.ui.report.canceled') }));
      box.append(b);
    }
    const del = el('button', { type: 'button', class: 'as-btn', id: 'awr-del', text: t('assistant.ui.report.delete') });
    del.addEventListener('click', async (e) => {
      if (!e.isTrusted || del.disabled) return;
      if (!await D.confirm({ title: t('assistant.ui.report.delete'), message: t('assistant.ui.report.delete_text'), okLabel: t('assistant.ui.report.delete'), danger: true })) return;
      del.disabled = true;
      const x = await call('DELETE', '/watch/reports/' + encodeURIComponent(r.id));
      if (!x.ok && x.status !== 404) { del.disabled = false; note(x); return; }
      reports = null;
      address('tab=observations');
      showGroup('open').then(() => $('apv-o-open').focus({ preventScroll: true }));
    });
    box.append(del);
    if (had && $(had)) $(had).focus({ preventScroll: true });
  }
  function note(r) { const box = $('awr-acts'); box.append(el('p', { class: 'apl-note', 'data-tone': 'warn', role: 'alert', text: r.error })); }

  // ══ Orders ════════════════════════════════════════════════════════════
  async function loadOrders() {
    const r = await call('GET', '/watch/orders');
    if (r.ok) { orders = { orders: r.orders || [], max: r.max }; orders.orders.forEach(W.orders.put); tabs(); }
    return r;
  }
  async function showOrders() {
    const me = ++turn;
    const list = $('apv-dlist');
    report = null;
    view();
    const r = await loadOrders();
    if (me !== turn) return;
    if (!r.ok) { failed(list, r, showOrders); return; }
    clear(list);
    orders.orders.forEach((o) => list.appendChild(item(W.orders, o.id)));
    if (!orders.orders.length) list.appendChild(empty('assistant.ui.order.empty'));
    W.orders.settle();
    $('apv-dmax').textContent = t('assistant.ui.order.max', { n: orders.max });
  }
  async function moreOrders() {
    const me = turn;
    const r = await loadOrders();
    if (!r.ok || me !== turn || area !== 'orders') return;
    const list = $('apv-dlist');
    const fresh = orders.orders.filter((o) => !itemOf(list, o.id));
    if (!fresh.length) return;
    const none = list.querySelector('.apv-empty');
    if (none) none.remove();
    fresh.forEach((o) => list.appendChild(item(W.orders, o.id)));
    W.orders.settle();
  }

  // ══ Wiring ════════════════════════════════════════════════════════════
  function go(a) {
    area = a;
    address(a === 'plans' ? '' : 'tab=' + a);
    if (a === 'plans') { turn += 1; report = null; view(); onPlans(); } else if (a === 'orders') showOrders(); else showGroup('open');
  }
  AREAS.forEach((a) => $('apv-a-' + a).addEventListener('click', () => go(a)));
  GROUPS.forEach((g) => $('apv-o-' + g).addEventListener('click', () => { address('tab=observations'); showGroup(g); }));
  $('apv-dnew').addEventListener('click', () => document.dispatchEvent(new CustomEvent('gc:assistant', { detail: { order: true } })));

  const later = (fn) => { let timer = null; return () => { if (!on) return; clearTimeout(timer); timer = setTimeout(fn, 400); }; };
  /** Flood, stop and warming up may have changed with it. */
  const again = async () => { const s = await call('GET', ''); if (s.ok && s.watch) { st = s; hint(); giveButton(); } more(); };
  document.addEventListener('gc:assistant_observation', later(again));
  document.addEventListener('gc:assistant_observation', (e) => { if (on && reports && e.detail && e.detail.state === 'report') loadReports(); });
  document.addEventListener('gc:assistant_order', later(moreOrders));
  W.onRules(later(again));
  document.addEventListener('gc:reconnected', later(again));
  document.addEventListener('visibilitychange', () => { if (on && !document.hidden) { again(); moreOrders(); } });

  /** → true when the address leads to the observations or the orders: then the plans are read when they are opened (`plans`). */
  async function start(state, plans) {
    if (!state.watch || (!K.watching(state) && !state.watch.hasData)) return false;
    on = true;
    st = state;
    onPlans = plans;
    counts = { open: st.watch.open };
    plansOpen = st.plans ? st.plans.open : null;
    $('apv-areas').hidden = false;
    $('apv-desc').textContent = t('assistant.ui.watch.page_desc');
    const want = K.watchParams(location.search);
    area = want.tab || 'plans';
    if (K.planParam(location.search)) area = 'plans';
    view();
    if (area === 'plans') { loadOrders(); return false; }
    if (area === 'orders') { showOrders(); return true; }
    loadOrders();
    if (want.report) {
      const r = await call('GET', '/watch/reports/' + encodeURIComponent(want.report));
      if (r.ok && r.report) { showReport(r.report); return true; }
      await showGroup('open');
      $('apv-olist').prepend(el('li', { class: 'apv-hint', role: 'status', text: r.status === 404 ? t('assistant.ui.report.missing') : r.error }));
      return true;
    }
    if (want.observation) {
      await W.observations.refresh(want.observation);
      const o = W.observations.get(want.observation);
      showGroup(o && GROUPS.includes(o.state) ? o.state : 'open', want.observation);
      return true;
    }
    showGroup('open');
    return true;
  }
  window.GCAssistantWatchPage = { start, plansOpen(n) { plansOpen = n; if (on) tabs(); } };
}());
