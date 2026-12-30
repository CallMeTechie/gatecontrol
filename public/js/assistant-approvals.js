'use strict';

// The page „Freigaben“ (/approvals, templates/aurora/pages/approvals.njk,
// contract docs/feature-ki-assistent-plaene.md): the plans of all
// administrators — open, done, expired. ?plan=<id> shows one of them first (a
// notification leads there); the address only shows a plan, it never decides.
// The cards are those of the sidebar (assistant-plan.js).
//
// Nothing moves under a finger: a plan decided here stays where it is until the
// view is changed, a new one is added at the end.
//
// Beside the plans the page shows observations and orders where the server knows
// them (assistant-watch-page.js); without them it is exactly this.
(function () {
  const UI = window.GCAssistantUI;
  const K = window.GCAssistantKit;
  const P = window.GCAssistantPlans;
  const WP = window.GCAssistantWatchPage;
  const box = document.getElementById('apv');
  if (!UI || !P || !box) return;
  const { t, el, clear, call } = UI;
  const $ = (id) => document.getElementById(id);
  const list = $('apv-list');
  const GROUPS = ['open', 'done', 'expired'];
  const LIMIT = 50;

  let group = 'open';
  let counts = {};
  let plans = null; // state.plans of GET /assistant
  let turn = 0;

  const groupOf = (p) => (K.isPlanLive(p) ? 'open' : (p.state === 'expired' ? 'expired' : 'done'));

  function tabs() {
    GROUPS.forEach((g) => {
      const b = $('apv-t-' + g);
      b.setAttribute('aria-pressed', g === group ? 'true' : 'false');
      b.textContent = t('assistant.ui.approvals_tab.' + g) + (Number.isInteger(counts[g]) ? ' (' + counts[g] + ')' : '');
    });
    P.badge(counts.open);
    if (WP && Number.isInteger(counts.open)) WP.plansOpen(counts.open);
  }
  function hint(text, href, label) {
    const n = $('apv-hint');
    clear(n);
    n.hidden = !text;
    if (text) n.append(el('span', { text }), href ? el('a', { class: 'as-btn', href, text: label }) : '');
  }
  /** What holds for all plans: the emergency stop, everything switched off. */
  function general() {
    if (plans.stopped) hint(t('assistant.ui.approvals_stopped'), '/settings/ki-assistent', t('assistant.ui.plan.open_settings'));
    else if (!plans.enabled) hint(t('assistant.ui.approvals_off'), '/settings/ki-assistent', t('assistant.ui.plan.open_settings'));
    else hint('');
  }

  /** „Anders, bitte …“: only for the person whose conversation it is, there it is asked. */
  function other(p, go) {
    const panel = $('as-panel');
    if (!p.conversationId || !panel || panel.hidden) return false;
    if (go) document.dispatchEvent(new CustomEvent('gc:assistant', { detail: { conv: p.conversationId } }));
    return true;
  }
  const opts = { meta: true, other, stay: false, onNew: (p) => { show('open', p.id); } };

  function title(p) {
    const s = p.steps || [];
    const more = s.length - 1;
    return P.rich(s[0] && s[0].title).concat(more > 0 ? [document.createTextNode(' ' + t(more === 1 ? 'assistant.ui.approvals_more_one' : 'assistant.ui.approvals_more_other', { n: more }))] : []);
  }
  /** Open and expired plans stand there in full, decided ones as a line that opens. */
  function item(p, unfold) {
    const host = el('div', { class: 'apv-card' });
    if (groupOf(p) !== 'done') {
      P.mount(host, p.id, opts);
      return el('li', { 'data-item': p.id }, [host]);
    }
    const by = p.decision ? t(p.decision.kind === 'rejected' ? 'assistant.ui.plan.rejected_by' : 'assistant.ui.plan.approved_by', { name: p.decision.by || '–', when: P.when(p.decision.at) })
      : P.askedBy(p);
    const d = el('details', { class: 'apv-more' }, [
      el('summary', {}, [el('span', { class: 'apv-t' }, [el('b', {}, title(p)), el('small', { text: by })]), P.chip(P.stateWord(p), K.planMark(p).tone)]),
      host,
    ]);
    const fill = () => { if (d.open && !host.firstChild) { P.mount(host, p.id, opts); P.settle(); } };
    d.addEventListener('toggle', fill);
    if (unfold) { d.open = true; P.mount(host, p.id, opts); }
    return el('li', { 'data-item': p.id }, [d]);
  }
  const itemOf = (id) => Array.from(list.children).find((n) => n.dataset.item === id) || null;

  function failed(r) {
    clear(list);
    const session = r.status === 401 || (r.status === 403 && !r.code);
    list.append(el('li', { class: 'apv-empty', role: 'alert' }, [el('p', { text: session ? t('assistant.ui.plan.err_session') : r.error }),
      session ? el('a', { class: 'as-btn', href: '/login', text: t('assistant.ui.login') }) : el('button', { type: 'button', class: 'as-btn', text: t('assistant.ui.retry'), on: { click: () => load() } })]));
  }

  /** Shows a view; `first`: this plan on top, in view and with the focus. */
  async function show(g, first) {
    const me = ++turn;
    group = g;
    tabs();
    list.setAttribute('aria-busy', 'true');
    const r = await call('GET', '/plans?state=' + g + '&limit=' + LIMIT);
    if (me !== turn) return;
    list.removeAttribute('aria-busy');
    if (!r.ok) { failed(r); return; }
    counts = r.counts || {};
    tabs();
    const rows = r.plans || [];
    rows.forEach(P.put);
    let ids = rows.map((p) => p.id);
    if (first && P.get(first)) ids = [first].concat(ids.filter((id) => id !== first));
    clear(list);
    ids.forEach((id) => list.appendChild(item(P.get(id), id === first)));
    if (!ids.length) list.appendChild(el('li', { class: 'apv-empty' }, [el('p', { text: t('assistant.ui.approvals_empty.' + g) })]));
    if (counts[g] > rows.length) list.appendChild(el('li', { class: 'apv-end', text: t('assistant.ui.approvals_limit', { n: rows.length }) }));
    P.settle();
    const card = first && itemOf(first) && itemOf(first).querySelector('.apl');
    if (card) { window.scrollTo(0, 0); card.focus({ preventScroll: true }); }
  }

  /** Something changed elsewhere: the numbers, and a plan that is new is added at the end. */
  async function more() {
    const me = turn;
    const r = await call('GET', '/plans?state=open&limit=' + LIMIT);
    if (!r.ok || me !== turn || !plans) return;
    counts = r.counts || {};
    tabs();
    if (group !== 'open') return;
    const fresh = (r.plans || []).filter((p) => !itemOf(p.id));
    if (!fresh.length) return;
    const empty = list.querySelector('.apv-empty');
    if (empty) empty.remove();
    fresh.forEach((p) => { P.put(p); list.appendChild(item(p)); });
    P.settle();
    $('apv-live').textContent = t('assistant.ui.plan.say_new');
  }
  let timer = null;
  document.addEventListener('gc:assistant_plan', () => { clearTimeout(timer); timer = setTimeout(more, 400); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) more(); });
  /** The emergency stop or a switch, pressed elsewhere: what holds stands on the open page as well. */
  let ruleTimer = null;
  const rules = () => {
    clearTimeout(ruleTimer);
    ruleTimer = setTimeout(async () => { const st = await call('GET', ''); if (plans && st.ok && st.plans) { plans = st.plans; general(); } }, 300);
  };
  if (window.GCAssistantWatch) window.GCAssistantWatch.onRules(rules);
  document.addEventListener('gc:reconnected', rules);

  GROUPS.forEach((g) => $('apv-t-' + g).addEventListener('click', () => {
    if (location.search) history.replaceState(null, '', location.pathname);
    show(g);
  }));

  async function load() {
    const st = await call('GET', '');
    if (!st.ok && st.status !== 404) { failed(st); return; }
    if (!st.plans) { // a server without plans: nothing else is asked
      $('apv-tabs').hidden = true;
      clear(list);
      hint(t('assistant.ui.approvals_missing'));
      return;
    }
    plans = st.plans;
    general();
    let opened = false;
    const first = () => { if (!opened) { opened = true; show(group); } };
    if (WP && await WP.start(st, first)) return; // the address leads to the observations or orders: the plans when they are opened
    opened = true;
    // somebody pressed a view while the page was still loading: that one is there already, or on its way
    if (turn) return;
    const want = K.planParam(location.search);
    if (!want) { show('open'); return; }
    const r = await P.refresh(want);
    if (turn) return;
    if (!r.ok) { if (r.status === 404) hint(t('assistant.ui.plan.missing')); show('open'); return; }
    show(groupOf(P.get(want)), want);
  }
  load();
}());
