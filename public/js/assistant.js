'use strict';

// The AI assistant's sidebar on every admin page (templates/aurora/partials/
// assistant.njk, contract docs/feature-ki-assistent.md).
//
// The portal loads a new document per page, so nothing here owns a run: the
// server does. After every load the sidebar takes up where it was — open or
// closed and its width from the storage of the browser (assistant-boot.js,
// before the first paint), the conversation from the server
// (that script already asks for it), a running run from its last event on.
// Per tab (sessionStorage): open/closed, which conversation is shown, the
// question being typed, the scroll position. Never a text of a conversation.
//
// Answers are data (blocks, spans): every text becomes a text node, there are
// no links and no pictures in them; buttons only lead to the fixed list of
// portal pages (GCAssistantKit.targetHref).
//
// A run is drawn from its state and its steps, both looked up in tables — a
// later kind of trigger, step or state adds a row there. A plan the run laid out
// (`planId`) stands below its answer: assistant-plan.js draws it and keeps it up
// to date; approving it is a click on its button, never a text typed here.
//
// What the assistant noticed by itself (docs/feature-ki-assistent-beobachten.md,
// assistant-watch.js) stands on the start view; one of them opened (`about`)
// takes the place of the conversation, and a question asked there begins a new
// one about it. The sidebar never opens by itself: only the number at the
// button changes. An order of a run (`orderId`) stands below its answer.
(function () {
  const UI = window.GCAssistantUI;
  const K = window.GCAssistantKit;
  const B = window.GCAssistantBoot;
  const P = window.GCAssistantPlans;
  const W = window.GCAssistantWatch;
  const S = window.GCAssistantSetup;
  const panel = document.getElementById('as-panel');
  if (!UI || !B || !panel) return;
  const { t, tn, el, clear, call, tell, onTell, store, lang } = UI;
  const $ = (id) => document.getElementById(id);
  const html = document.documentElement;
  const log = $('as-log');
  const input = $('as-q');
  const form = $('as-form');
  const pop = $('as-pop');
  const pill = $('as-pill');
  const opener = $('as-open');
  const entry = $('nav-assistant');
  const grip = $('as-grip');
  const NS = 'http://www.w3.org/2000/svg';
  const SHOW_LAST = 20; // runs drawn at once, earlier ones on demand

  // ── What a tab remembers ──
  const user = panel.dataset.user;
  const tab = {
    get(k) { try { return sessionStorage.getItem('gc-as-' + k); } catch (_) { return null; } },
    set(k, v) { try { if (v == null || v === '') sessionStorage.removeItem('gc-as-' + k); else sessionStorage.setItem('gc-as-' + k, v); } catch (_) { /* private mode */ } },
  };
  function browserSet(k, v) { try { localStorage.setItem('gc-as-' + k, v); } catch (_) { /* private mode */ } }
  const mine = (k) => k + ':' + user;

  // full: covers the page (phone), over: lies above it, dock: the page moves aside (same widths as app.css)
  const mqFull = window.matchMedia('(max-width:760px)');
  const mqDock = window.matchMedia('(min-width:1200px)');
  const isOpen = () => html.classList.contains('as-open');

  let gone = false;      // switched off or a server without the assistant
  let state = null;      // GET /assistant
  let conv = null;       // { id, title, runs } on show, null = start
  let ctx = K.contextOf(location.pathname, location.hash);
  let suggested = null;  // GET /suggestions of ctx
  let es = null;         // live events of the running run
  let esRun = null;
  let pollTimer = null;
  let asking = false;
  let showAll = false;
  let loaded = false;
  let picker = null;
  let notice = null;     // { text, action } above the question field
  let noticed = null;    // open observations of the start view: { list, all }
  let about = null;      // id of the observation on show instead of a conversation
  let openObs = /^\d+$/.test(panel.dataset.obs || '') ? Number(panel.dataset.obs) : null; // null: nothing is watched

  function icon(d) {
    const svg = document.createElementNS(NS, 'svg');
    [['viewBox', '0 0 24 24'], ['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '2.2'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round'], ['aria-hidden', 'true']]
      .forEach((a) => svg.setAttribute(a[0], a[1]));
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
    return svg;
  }
  function say(text) { $('as-live').textContent = text; }
  function btn(text, onClick, cls) { return el('button', { type: 'button', class: cls || 'as-btn', text, on: { click: onClick } }); }
  function clock(iso) {
    const d = new Date(iso);
    if (!iso || Number.isNaN(d.getTime())) return '';
    const day = new Date();
    try {
      const time = d.toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' });
      return d.toDateString() === day.toDateString() ? t('assistant.ui.today', { time }) : d.toLocaleString(lang, { dateStyle: 'short', timeStyle: 'short' });
    } catch (_) { return ''; }
  }
  const euro = (c) => K.euro(c, lang);

  // ══ Open, close, width ════════════════════════════════════════════════
  let animTimer = null;
  function animate() {
    html.classList.add('as-anim');
    clearTimeout(animTimer);
    animTimer = setTimeout(() => {
      html.classList.remove('as-anim');
      window.dispatchEvent(new Event('resize')); // charts, maps and plugin frames measure the page again
    }, 320);
  }
  /** Where the focus goes on opening. With a finger not into the field: that opens the keyboard over half of the screen before anybody has read a word. */
  function focusIn() { (window.matchMedia('(pointer: coarse)').matches ? $('as-close') : input).focus({ preventScroll: true }); }
  function setOpen(on, o) {
    const opt = o || {};
    if (gone || on === isOpen()) { if (on && opt.focus) focusIn(); return; }
    animate();
    html.classList.toggle('as-open', on);
    B.apply();
    tab.set('open', on ? '1' : '0');
    browserSet('open', on ? '1' : '0');
    sync();
    if (on) {
      mark(null);
      if (loaded) resync(); else { stopLive(); load(); }
      if (opt.focus) setTimeout(focusIn, mqFull.matches ? 60 : 30);
    } else {
      closePick();
      rememberScroll();
      if (opt.focus) { const b = grip.offsetParent !== null || getComputedStyle(grip).display !== 'none' ? grip : opener; if (b) b.focus({ preventScroll: true }); }
    }
  }
  /** Attributes that follow from open/closed and the width of the window. */
  function sync() {
    const on = isOpen() && !gone;
    names();
    [opener, grip].forEach((b) => { if (b) b.setAttribute('aria-expanded', on ? 'true' : 'false'); });
    const full = on && mqFull.matches;
    if (full) { panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-modal', 'true'); } else { panel.removeAttribute('role'); panel.removeAttribute('aria-modal'); }
    document.querySelectorAll('.app > .topbar, .app > .sidebar, .app > .main, .app > .app-brand, body > .bottom-nav').forEach((n) => { n.inert = full; });
    $('as-size').setAttribute('aria-valuenow', String(Math.round(panel.offsetWidth)));
  }
  /** A navigation folded to its icons names its entries on pointing. */
  function names() {
    const rail = html.classList.contains('as-rail');
    document.querySelectorAll('.sidebar .nav-item').forEach((a) => {
      if (rail && !a.title) { a.title = a.textContent.replace(/\s+/g, ' ').trim(); a.dataset.asT = ''; } else if (!rail && 'asT' in a.dataset) { a.removeAttribute('title'); delete a.dataset.asT; }
    });
  }
  /** The mark at the button while the sidebar is closed: a question is running, an answer waits. */
  function mark(what) {
    [opener, grip].forEach((b) => { if (b) { if (what) b.setAttribute('data-mark', what); else b.removeAttribute('data-mark'); } });
    tab.set('waiting', what === 'done' ? '1' : null);
    count();
  }
  /** The number at the button: open observations. The button says it, and what the mark means. */
  function count(n) {
    if (n !== undefined) openObs = n;
    [$('as-open-n'), $('as-grip-n')].forEach((b) => { if (b) { b.textContent = openObs ? String(openObs) : ''; b.hidden = !openObs; } });
    const what = opener && opener.getAttribute('data-mark');
    if (opener) opener.setAttribute('aria-label', [t('assistant.ui.title'), openObs ? tn('assistant.ui.watch.count', openObs) : '', what ? t(what === 'run' ? 'assistant.ui.mark_run' : 'assistant.ui.mark_done') : ''].filter(Boolean).join(', '));
  }
  function hideAll() {
    gone = true;
    stopLive();
    html.classList.remove('as-open');
    B.apply();
    panel.hidden = true;
    grip.hidden = true;
    [opener, entry].forEach((b) => { if (b) b.hidden = true; });
    sync();
  }
  function showAgain() {
    if (!gone && !panel.hidden) return;
    gone = false;
    panel.hidden = false;
    grip.hidden = false;
    [opener, entry].forEach((b) => { if (b) b.hidden = false; });
    sync();
  }

  // Width: the bar at the left edge, by pointer or arrow keys
  (function () {
    const bar = $('as-size');
    let live = false;
    function set(w) {
      browserSet('w', String(B.layout(window.innerWidth, w).width));
      bar.setAttribute('aria-valuenow', String(B.apply().width));
    }
    const settled = () => window.dispatchEvent(new Event('resize'));
    bar.addEventListener('pointerdown', (e) => {
      if (e.button) return;
      live = true;
      bar.setPointerCapture(e.pointerId);
      html.classList.add('as-sizing');
      e.preventDefault();
    });
    bar.addEventListener('pointermove', (e) => { if (live) set(window.innerWidth - e.clientX); });
    const end = () => { if (!live) return; live = false; html.classList.remove('as-sizing'); settled(); };
    bar.addEventListener('pointerup', end);
    bar.addEventListener('pointercancel', end);
    bar.addEventListener('dblclick', () => { set(0); settled(); });
    bar.addEventListener('keydown', (e) => {
      const step = { ArrowLeft: 20, ArrowRight: -20 }[e.key];
      if (step) { e.preventDefault(); set(panel.offsetWidth + step); settled(); } else if (e.key === 'Home') { e.preventDefault(); set(0); settled(); }
    });
  }());

  // ══ State: who answers, what it costs, may it answer ══════════════════
  /** „Claude · <Modell> · Effort mittel“; a model that carries the provider's name says it once. */
  function effortText(e) { return e === 'none' ? UI.effortName(e) : t('assistant.ui.effort_is', { level: UI.effortName(e).toLowerCase() }); }
  function whoText(provider, model, effort) {
    const name = K.providerName(provider);
    const own = String(model || '').toLowerCase().startsWith(name.toLowerCase());
    return [own ? null : name, model, effort ? effortText(effort) : null].filter(Boolean).join(' · ');
  }
  function pillText() {
    if (!state || !state.provider) return t('assistant.ui.pill_none');
    return whoText(state.provider, state.modelName || state.model || t('assistant.ui.pill_no_model'), state.effort);
  }
  function renderState() {
    if (!state) return;
    const text = pillText();
    const a = (state.budget && state.budget.assistant) || {};
    const cost = t('assistant.ui.cost', { used: euro(a.usedCents), limit: euro(a.limitCents) });
    $('as-pill-t').textContent = text;
    pill.setAttribute('aria-label', t('assistant.ui.pill_label', { who: text }));
    $('as-cost').textContent = cost;
    $('as-cost').dataset.level = a.level || 'ok';
    tab.set(mine('pill'), JSON.stringify([text, cost, a.level || 'ok']));
    if (state.plans && P) P.badge(state.plans.open);
    count(K.watching(state) ? state.watch.open || 0 : null);
    controls();
  }
  (function () { // the last text at once, the current one a moment later: no jump of the line on every page
    try { const p = JSON.parse(tab.get(mine('pill')) || 'null'); if (p) { $('as-pill-t').textContent = p[0]; $('as-cost').textContent = p[1]; $('as-cost').dataset.level = p[2]; } } catch (_) { /* first time */ }
  }());
  function runningRun() { return conv ? conv.runs.find(K.isRunning) || null : null; }
  function controls() {
    const run = runningRun();
    const busy = asking || !!run;
    const can = !!(state && state.ready);
    $('as-send').hidden = busy;
    $('as-stop').hidden = !busy;
    $('as-stop').disabled = !run || !run.id || run.canceling === true;
    $('as-send').disabled = !can || !input.value.trim();
    $('as-new').disabled = busy;
    input.disabled = !!state && !can && !busy;
    input.placeholder = t(about ? 'assistant.ui.watch.ask' : (conv && conv.runs.length ? 'assistant.ui.ask_more' : 'assistant.ui.ask'));
  }
  function applyState(r) {
    if (r.status === 404 || (r.ok && r.enabled === false)) { hideAll(); return false; }
    if (!r.ok) { state = state || null; return r.status !== 401; }
    state = r;
    renderState();
    return true;
  }
  async function refreshState() { applyState(await call('GET', '')); await loadNoticed(); renderStart(); renderCards(); }

  // ══ Drawing ═══════════════════════════════════════════════════════════
  function spans(list, run) {
    return (Array.isArray(list) ? list : []).map((s) => {
      if (s && Number.isInteger(s.source)) return sourceRef(s.source, run);
      const text = s && typeof s.text === 'string' ? s.text : '';
      return s && s.bold ? el('b', { text }) : document.createTextNode(text);
    });
  }
  const BLOCKS = {
    p: (b, run) => el('p', {}, spans(b.spans, run)),
    h: (b, run) => el('h3', { class: 'as-h' }, spans(b.spans, run)),
    ul: (b, run) => el('ul', {}, (b.items || []).map((i) => el('li', {}, spans(i, run)))),
    ol: (b, run) => el('ol', {}, (b.items || []).map((i) => el('li', {}, spans(i, run)))),
    note: (b, run) => el('div', { class: 'as-note' }, [b.title ? el('b', { text: String(b.title) + ' ' }) : null].concat(spans(b.spans, run))),
  };
  function sourceOf(n, run) { return (((run.answer || run.findings) && (run.answer || run.findings).sources) || []).find((s) => s.n === n) || null; }
  function sourceRef(n, run) {
    const s = sourceOf(n, run);
    if (!s) return document.createTextNode('');
    const b = btn(String(n), () => openSource(s, run), 'as-ref');
    b.setAttribute('aria-label', t('assistant.ui.source_n', { n, title: s.title || '' }));
    b.title = s.title || '';
    return b;
  }
  function openSource(s, run) {
    if (s.kind === 'handbook' && s.handbook) { handbookDialog({ book: s.handbook.book, section: s.handbook.section }); return; }
    const node = log.querySelector('[data-run="' + CSS.escape(run.id) + '"] [data-source="' + s.n + '"]');
    if (node) { node.scrollIntoView({ block: 'nearest' }); node.focus({ preventScroll: true }); }
  }
  /** A button of an answer: a link to a portal page of the fixed list, or nothing. */
  function targetLink(target, cls, text) {
    const href = K.targetHref(target);
    if (!href) return null;
    return el('a', { class: cls, href, 'data-target': target.id, text: text || String(target.label || ''), on: { click: () => { if (mqFull.matches) setOpen(false); } } });
  }
  function sourceItem(s, run) {
    const when = s.kind === 'tool' && s.at ? ' (' + t('assistant.ui.as_of', { when: clock(s.at) }) + ')' : '';
    const title = String(s.title || '');
    const link = s.kind === 'handbook' ? btn(title, () => openSource(s, run), 'asp-link') : (targetLink(s.target, 'asp-link', title) || document.createTextNode(title));
    return el('li', { 'data-source': String(s.n), tabindex: '-1' }, [el('span', { class: 'as-srcn', 'aria-hidden': 'true', text: String(s.n) }), el('span', {}, [link, when])]);
  }

  // states of a step → mark and spoken word; an unknown state gets the neutral mark
  const STEP = {
    running: { d: 'M12 7v5l3 2', word: 'assistant.ui.step_running' },
    ok: { d: 'm6 12.5 4 4 8-9', word: 'assistant.ui.step_ok' },
    failed: { d: 'M12 7v6M12 16.5v.5', word: 'assistant.ui.step_failed' },
    refused: { d: 'M7 12h10', word: 'assistant.ui.step_refused' },
  };
  function stepItem(s) {
    const k = STEP[s.state] || { d: 'M12 12h.01', word: null };
    return el('li', { 'data-state': s.state }, [icon(k.d), el('span', {}, [String(s.label || ''), s.state === 'ok' || !k.word ? null : el('small', { text: ' ' + t(k.word) })])]);
  }
  function stepsHead(run) {
    if (K.isRunning(run)) return t('assistant.ui.looking');
    const n = K.lookupsOf(run);
    if (run.changes) return tn('assistant.ui.looked', n); // nothing of stage 1, but never a wrong "nothing changed"
    return n ? tn('assistant.ui.looked_only', n) : t('assistant.ui.looked_none');
  }
  const folded = {}; // run id → open/closed as the person left it
  function stepsNode(run, last) {
    const steps = run.steps || [];
    const live = K.isRunning(run);
    if (!steps.length) return live ? el('p', { class: 'as-steps as-steps-0' }, [el('span', { class: 'as-spin', 'aria-hidden': 'true' }), el('b', { text: stepsHead(run) })]) : null;
    const d = el('details', { class: 'as-steps' }, [
      el('summary', {}, [live ? el('span', { class: 'as-spin', 'aria-hidden': 'true' }) : null, el('b', { text: stepsHead(run) })]),
      el('ol', {}, steps.map(stepItem)),
    ]);
    d.open = run.id in folded ? folded[run.id] : (live || last);
    d.querySelector('summary').addEventListener('click', () => { folded[run.id] = !d.open; });
    return d;
  }

  function modelLabel(run) {
    const name = state && state.provider === run.provider && state.model === run.model && state.modelName ? state.modelName : run.model;
    return whoText(run.provider, name, run.effort);
  }
  function answerNodes(run, a = run.answer || {}) {
    const out = (a.blocks || []).map((b) => (b && BLOCKS[b.type] ? BLOCKS[b.type](b, run) : null)).filter(Boolean);
    if (a.truncated) out.push(el('p', { class: 'as-mu', text: t('assistant.ui.truncated') }));
    const targets = (a.targets || []).slice(0, 3).map((x, i) => targetLink(x, i ? 'as-btn' : 'as-btn as-pri')).filter(Boolean);
    if (targets.length) out.push(el('div', { class: 'as-acts' }, targets));
    if ((a.sources || []).length) {
      out.push(el('div', { class: 'as-src' }, [el('b', { text: t('assistant.ui.sources') }), el('ul', {}, a.sources.map((s) => sourceItem(s, run)))]));
    }
    return out;
  }
  // what helps against an error (`error.action`): label and what the button does
  const HELP = {
    retry: { text: 'assistant.ui.again', run: (run) => retry(run) },
    limit: { text: 'assistant.ui.change_limit', href: '/settings/ki-assistent' },
    provider: { text: 'assistant.ui.setup_provider', href: '/settings/ki' },
    model: { text: 'assistant.ui.choose_model', run: () => openPick() },
  };
  function helpButton(action, run) {
    const h = HELP[action];
    if (!h) return null;
    return h.href ? el('a', { class: 'as-btn as-pri', href: h.href, text: t(h.text), on: { click: () => { if (mqFull.matches) setOpen(false); } } }) : btn(t(h.text), () => h.run(run), 'as-btn as-pri');
  }
  function errorNode(run) {
    const e = run.error || {};
    const n = K.lookupsOf(run);
    const acts = [];
    if (!run.retriedBy) {
      const help = helpButton(e.action, run);
      if (help) acts.push(help);
      if (e.retryable && e.action !== 'retry') acts.push(btn(t('assistant.ui.again'), () => retry(run)));
    }
    return el('div', { class: 'as-card', 'data-tone': run.state === 'canceled' ? 'info' : 'warn', 'data-error': e.code || '' }, [
      el('p', { text: e.message || t('assistant.ui.err_generic') }),
      run.state === 'failed' && !run.retriedBy && !run.changes ? el('p', { class: 'as-mu', text: n ? tn('assistant.ui.kept_looked', n) : t('assistant.ui.kept') }) : null,
      acts.length ? el('div', { class: 'as-acts' }, acts) : null,
    ]);
  }
  /** What a question without an answer found all the same: text in between and the sources, folded away below the message. */
  function findingsNode(run) {
    const f = run.findings;
    if (!f || !((f.blocks || []).length || (f.sources || []).length)) return null;
    return el('details', { class: 'as-part', 'data-findings': '' }, [el('summary', { text: t('assistant.ui.found') }), el('div', { class: 'as-a' }, answerNodes(run, f))]);
  }
  function runNode(run, last) {
    if (run.unreadable) return el('article', { class: 'as-run', 'data-run': run.id || '', 'data-state': run.state }, [el('p', { class: 'as-card', 'data-tone': 'info', text: t('assistant.ui.unreadable') })]);
    const live = K.isRunning(run);
    const ended = !live;
    const foot = ended && run.id ? el('div', { class: 'as-rfoot' }, [
      btn(t('assistant.ui.sent'), () => sentDialog(run), 'asp-link'),
      run.answer && run.answer.text ? btn(t('assistant.ui.copy'), (e) => copy(run.answer.text, e.currentTarget), 'asp-link') : null,
      el('span', { class: 'as-mu', text: t(run.answer ? 'assistant.ui.by' : 'assistant.ui.asked', { who: modelLabel(run), cost: euro(run.costCents) }) + (run.estimated ? ' ' + t('assistant.ui.estimated') : '') }),
    ]) : null;
    return el('article', { class: 'as-run', 'data-run': run.id || '', 'data-state': run.state }, [
      el('div', { class: 'as-q', text: run.question || '' }),
      stepsNode(run, last),
      run.answer ? el('div', { class: 'as-a' }, answerNodes(run)) : null,
      ended && !run.answer ? errorNode(run) : null,
      ended && !run.answer ? findingsNode(run) : null,
      setupHost(run),
      planHost(run),
      setupRest(run),
      orderHost(run),
      foot,
    ]);
  }

  // ── The plan of a run ──
  /** Draws in the log with the place kept: at the end stays at the end, a plan that waits begins at its question. */
  function around(draw) {
    const near = log.scrollHeight - log.scrollTop - log.clientHeight < 90;
    draw();
    if (near) toLast();
  }
  /** „Anders, bitte …“ is simply the next question of this conversation. */
  function other(p, go) {
    if (!go) return !!conv && !!conv.id && !!state && state.ready;
    input.focus({ preventScroll: true });
    return true;
  }
  function planHost(run) {
    if (!P || !run.planId || K.isRunning(run)) return null;
    const host = el('div', { class: 'as-plans' });
    P.mount(host, run.planId, run.setup && S ? { chain: true, around, edit: (p, go) => (go ? S.change(run.id) : S.editable(run.id)) } : { chain: true, around, other });
    P.need(run.planId);
    return host;
  }

  /** The card of a run for a new server; its plan stands below it as every other. */
  function setupHost(run) {
    if (!S || !run.setup || K.isRunning(run)) return null;
    const host = el('div', { class: 'as-plans' });
    S.mount(host, run.id, { around, onPlan: (s, planId) => {
      const r = conv && conv.runs.find((x) => x.id === run.id);
      if (!r) return;
      Object.assign(r, { planId, setup: { state: s.state } });
      renderRun(r);
      const c = log.querySelector('[data-plan="' + CSS.escape(planId) + '"]');
      if (c) { c.focus({ preventScroll: true }); c.scrollIntoView({ block: 'nearest' }); }
    } });
    S.need(run.id);
    return host;
  }
  /** What is left to do once its plan is done. */
  function setupRest(run) {
    if (!S || !run.setup || K.isRunning(run)) return null;
    const host = el('div', { class: 'as-plans' });
    S.mount(host, run.id, { around, rest: true });
    return host;
  }

  // ── What he noticed by himself, orders ──
  const SHOW_NOTICED = 5;
  const watched = () => !!W && K.watching(state);
  /** The open observations for the start view; none are asked for while nothing is watched. */
  async function loadNoticed() {
    if (!watched() || !state.watch.open) { noticed = watched() ? { list: [], all: 0 } : null; return; }
    const r = await get('/watch/observations?state=open&limit=' + SHOW_NOTICED);
    if (r.ok) noticed = { list: r.observations || [], all: (r.counts && r.counts.open) || 0 };
  }
  function noticedNodes() {
    if (!watched() || !noticed) return [];
    const w = state.watch;
    const verlauf = el('a', { class: 'asp-link', href: '/approvals?tab=observations', text: noticed.all > noticed.list.length ? tn('assistant.ui.watch.all', noticed.all) : t('assistant.ui.watch.history') });
    return [w.stopped ? el('p', { class: 'as-card', 'data-tone': 'warn', text: t('assistant.ui.watch.stopped') }) : (w.flood ? W.floodNode(w.flood) : null),
      el('h3', { class: 'as-hello', text: t(noticed.list.length ? 'assistant.ui.watch.title' : 'assistant.ui.watch.none') }),
      noticed.list.length ? el('div', { class: 'as-sug', id: 'as-noticed' }, noticed.list.map((o) => W.obsButton(o, () => { W.observations.put(o); showObs(o.id); }))) : null,
      el('p', { class: 'as-mu' }, [verlauf])];
  }
  /** One observation in the place of the conversation; null: back to the start view. */
  function showObs(id) {
    if (asking || runningRun()) return;
    about = id;
    notice = null;
    tab.set(mine('about'), id);
    tab.set(mine('conv'), 'new');
    tab.set('scroll', null);
    setConv(null);
    render();
    log.scrollTop = 0;
    const to = id ? log.querySelector('[data-card]') : log.querySelector('[data-go-obs], a, button');
    if (to) to.focus({ preventScroll: true });
    if (!id) refreshState();
  }
  function aboutNode() {
    const host = el('div', {});
    W.observations.mount(host, about, {});
    W.observations.need(about);
    return el('div', { class: 'as-about', id: 'as-about' }, [btn('‹ ' + t('assistant.ui.watch.back'), () => showObs(null), 'asp-link'), host]);
  }
  /** „Sag mir Bescheid, wenn …“: the beginning of the sentence, the rest is typed. */
  function beginOrder() {
    if (about) showObs(null);
    input.value = t('assistant.ui.order.begin') + ' ';
    keepDraft();
    grow();
    controls();
    input.focus({ preventScroll: true });
    input.setSelectionRange(input.value.length, input.value.length);
  }
  function orderHost(run) {
    if (!W || !run.orderId || K.isRunning(run)) return null;
    const host = el('div', { class: 'as-plans' });
    W.orders.mount(host, run.orderId, { draft: true, around, change: () => input.focus({ preventScroll: true }) });
    W.orders.need(run.orderId);
    return host;
  }
  let obsTimer = null;
  document.addEventListener('gc:assistant_observation', () => {
    if (gone || openObs === null) return;
    clearTimeout(obsTimer);
    obsTimer = setTimeout(async () => {
      if (isOpen()) { refreshState(); return; }
      const r = await get('/watch/observations?state=open&limit=1');
      if (r.ok && r.counts) count(r.counts.open);
    }, 400);
  });

  // cards for "cannot answer right now" (GET /assistant `reason`)
  const REASON = {
    budget: { title: 'assistant.ui.budget_title', action: 'limit', handbook: true },
    no_provider: { title: 'assistant.ui.no_provider_title', action: 'provider', handbook: true },
    no_model: { title: 'assistant.ui.no_model_title', action: 'model' },
    model_gone: { title: 'assistant.ui.model_gone_title', action: 'model' },
    ai_off: { title: 'assistant.ui.ai_off_title', action: null, handbook: true },
  };
  function reasonText(code) {
    if (code === 'budget') return t('assistant.ui.budget_text', { limit: euro(state.budget && state.budget.assistant && state.budget.assistant.limitCents) });
    if (code === 'no_provider') return t('assistant.ui.no_provider_text');
    if (code === 'no_model') return t('assistant.ui.no_model_text');
    if (code === 'model_gone') return t('assistant.ui.model_gone_text');
    if (code === 'ai_off') return t('assistant.ui.ai_off_text');
    return t('assistant.ui.err_generic');
  }
  function renderCards() {
    const old = $('as-cards');
    if (old) old.remove();
    const cards = [];
    if (notice) {
      const acts = (notice.actions || []).filter(Boolean);
      cards.push(el('div', { class: 'as-card', 'data-tone': 'warn', role: 'alert', 'data-notice': notice.code || '' }, [el('p', { text: notice.text }), acts.length ? el('div', { class: 'as-acts' }, acts) : null]));
    }
    if (state && !state.ready && !runningRun()) {
      const r = REASON[state.reason] || { title: null, action: null };
      cards.push(el('div', { class: 'as-card', 'data-tone': 'warn', 'data-reason': state.reason || '' }, [
        r.title ? el('b', { text: t(r.title) }) : null,
        el('p', { text: reasonText(state.reason) }),
        el('div', { class: 'as-acts' }, [helpButton(r.action), r.handbook ? btn(t('assistant.ui.open_handbook'), () => handbookDialog({})) : null]),
      ]));
    }
    if (cards.length) log.appendChild(el('div', { id: 'as-cards', class: 'as-cards' }, cards));
  }

  function startNode() {
    const qs = (suggested && suggested.questions) || [];
    const plans = P && state && state.plans;
    const change = !!plans && plans.enabled && !plans.stopped; // may he propose anything?
    const order = watched() && !!state.watch.orders && state.watch.orders.enabled && !state.watch.stopped;
    return el('div', { class: 'as-start', id: 'as-start' }, noticedNodes().concat([
      el('h3', { class: 'as-hello', text: t(change ? 'assistant.ui.start_title_plans' : 'assistant.ui.start_title') }),
      el('p', { class: 'as-mu', text: t(change ? 'assistant.ui.start_text_plans' : 'assistant.ui.start_text') }),
      plans && plans.stopped && !(watched() && state.watch.stopped) ? el('p', { class: 'as-card', 'data-tone': 'warn', text: t('assistant.ui.watch.stopped') }) : null,
      state && state.ready ? el('div', { class: 'as-sug' }, qs.map((q) => btn(q.text, () => ask(q.text), 'as-sugb')).concat(order ? [btn(t('assistant.ui.order.begin') + ' …', beginOrder, 'as-sugb')] : [])) : null,
      el('div', { class: 'as-links' }, [plans ? el('a', { class: 'asp-link', href: '/approvals', text: plans.open ? t('assistant.ui.approvals_n', { n: plans.open }) : t('assistant.ui.approvals') }) : null,
        btn(t('assistant.ui.history'), historyDialog, 'asp-link'), btn(t('assistant.ui.open_handbook'), () => handbookDialog({}), 'asp-link')]),
    ]));
  }
  /** The start screen follows the state (example questions only when it can answer) and the page. */
  function renderStart() {
    const s = $('as-start');
    if (!s) return;
    const a = document.activeElement;
    const key = s.contains(a) ? a.dataset.goObs || a.textContent : null; // what had the focus keeps it
    const next = startNode();
    s.replaceWith(next);
    const same = key && Array.from(next.querySelectorAll('button, a')).find((n) => (n.dataset.goObs || n.textContent) === key);
    if (same) same.focus({ preventScroll: true });
  }
  function render() {
    clear(log);
    const runs = conv ? conv.runs : [];
    if (about && W) log.appendChild(aboutNode());
    else if (!runs.length) { log.appendChild(startNode()); } else {
      const from = showAll ? 0 : Math.max(0, runs.length - SHOW_LAST);
      if (from) log.appendChild(btn(tn('assistant.ui.earlier', from), () => { const h = log.scrollHeight; showAll = true; render(); log.scrollTop = log.scrollHeight - h; }, 'as-btn as-earlier'));
      runs.slice(from).forEach((r, i, a) => log.appendChild(runNode(r, i === a.length - 1)));
    }
    renderCards();
    controls();
    settle();
  }
  function settle() { if (P) P.settle(); if (S) S.settle(); if (W) { W.observations.settle(); W.orders.settle(); } }
  /** Draws one run again in its place; keeps the focus and, near the end, the end in view. */
  function renderRun(run) {
    const list = conv.runs;
    const last = list[list.length - 1] === run;
    const old = log.querySelector('[data-run="' + CSS.escape(run.id || '') + '"]');
    if (!old) { render(); toEnd(); return; }
    const near = log.scrollHeight - log.scrollTop - log.clientHeight < 90;
    const hadFocus = old.contains(document.activeElement);
    const node = runNode(run, last);
    old.replaceWith(node);
    if (hadFocus) { const s = node.querySelector('summary') || log; s.focus({ preventScroll: true }); }
    renderCards();
    controls();
    settle();
    if (near) toLast();
  }
  /** To the end of the last run; a long answer or a plan to be read starts at its question. */
  function toLast() {
    const runs = conv ? conv.runs : [];
    const run = runs[runs.length - 1];
    const node = Array.from(log.querySelectorAll('.as-run')).pop();
    const read = run && node && !K.isRunning(run) && node.offsetHeight > log.clientHeight - 24 && !node.querySelector('.apl:not([data-state="open"])');
    if (read) log.scrollTop = node.offsetTop - log.offsetTop - 12; else toEnd();
  }
  function toEnd() { log.scrollTop = log.scrollHeight; }
  function rememberScroll() { tab.set('scroll', conv && log.scrollHeight - log.scrollTop - log.clientHeight > 40 ? conv.id + ' ' + Math.round(log.scrollTop) : null); }
  function restoreScroll() {
    if (!conv || !conv.runs.length) { log.scrollTop = 0; return; } // the start view begins at its top
    const m = /^(\S+) (\d+)$/.exec(tab.get('scroll') || '');
    if (m && conv && m[1] === conv.id) log.scrollTop = Number(m[2]); else toEnd();
  }

  // ══ Loading and taking up ═════════════════════════════════════════════
  function setConv(c, keepFold) {
    conv = c ? { id: c.id, title: c.title, runs: Array.isArray(c.runs) ? c.runs.slice() : [] } : null;
    if (!keepFold) showAll = false;
    if (conv) tab.set(mine('conv'), conv.id);
  }
  function upsert(run) {
    if (!run || !run.id) return null;
    if (!conv || conv.id !== run.conversationId) setConv({ id: run.conversationId, runs: conv && !conv.id ? conv.runs : [] });
    const i = conv.runs.findIndex((r) => r.id === run.id);
    if (i >= 0) conv.runs[i] = K.newerRun(conv.runs[i], run); else conv.runs.push(run);
    return conv.runs[i >= 0 ? i : conv.runs.length - 1];
  }
  const get = (path) => call('GET', path);

  /** First opening on this page: the state and the conversation (asked for in the page's head already), then the page's questions. */
  async function load() {
    loaded = true;
    log.setAttribute('aria-busy', 'true');
    const pre = B.early || {};
    B.early = null;
    const kept = tab.get(mine('conv'));
    const sug = loadContext();
    const [st, c] = await Promise.all([pre.state || get(''), pre.conv !== undefined ? pre.conv : loadConv(kept)]);
    if (!applyState(st)) { if (!gone) sessionEnded(); return; }
    let r = c;
    if (r && !r.ok && r.status === 404 && kept && kept !== 'new') { tab.set(mine('conv'), null); r = await get('/current'); }
    about = watched() ? tab.get(mine('about')) : null; // an observation was on show on the page before
    if (state && !about) tab.set(mine('about'), null); // switched off meanwhile: it does not come back later
    if (r && r.ok && !about) setConv(r.conversation);
    await takeUpQuestion();
    if (conv === null) await Promise.all([sug, loadNoticed()]); // no empty start screen that fills up a moment later
    log.removeAttribute('aria-busy');
    if (st.status === 0 || (r && r.status === 0)) notice = { code: 'network', text: t('assistant.ui.err_network'), actions: [btn(t('assistant.ui.retry'), () => { notice = null; load(); })] };
    render();
    if (about) log.scrollTop = 0; else restoreScroll();
    follow();
  }
  function loadConv(kept) {
    if (kept === 'new') return Promise.resolve(null);
    return get(kept ? '/conversations/' + encodeURIComponent(kept) : '/current');
  }
  /**
   * The page was left while a question was on its way: the server may have it
   * (then its run is the current conversation) or not (then it comes back
   * into the field).
   */
  async function takeUpQuestion() {
    const q = tab.get(mine('asking'));
    if (!q) return;
    for (let i = 0; i < 3; i += 1) {
      const r = await get('/current'); // eslint-disable-line no-await-in-loop
      const runs = r.ok && r.conversation ? r.conversation.runs || [] : [];
      const last = runs[runs.length - 1];
      if (last && K.sameQuestion(q, last.question) && Date.now() - Date.parse(last.createdAt) < 120000) { leaveObs(); setConv(r.conversation); tab.set(mine('asking'), null); return; }
      await new Promise((ok) => { setTimeout(ok, 400); }); // eslint-disable-line no-await-in-loop
    }
    tab.set(mine('asking'), null);
    if (!input.value) { input.value = q; keepDraft(); grow(); }
  }
  /** The sidebar was opened again, the tab came back, another tab did something. */
  async function resync() {
    if (gone || !loaded || asking) return;
    const id = conv && conv.id;
    const kept = tab.get(mine('conv'));
    const [st, c] = await Promise.all([get(''), id ? get('/conversations/' + encodeURIComponent(id)) : (kept === 'new' ? null : get('/current'))]);
    if (asking) return;
    if (!applyState(st)) { if (!gone) sessionEnded(); return; }
    if (!id) await loadNoticed();
    if (asking) return;
    if (about && !watched()) { leaveObs(); render(); }
    if (about) { controls(); return; } // the observation keeps itself up to date
    if (c && c.ok && c.conversation) {
      const before = conv;
      const same = before && before.id === c.conversation.id;
      const next = c.conversation;
      if (same) next.runs = (next.runs || []).map((r) => K.newerRun(before.runs.find((x) => x.id === r.id), r));
      if (!same || JSON.stringify(next.runs) !== JSON.stringify(before.runs)) { const top = log.scrollTop; setConv(next, same); render(); if (same) log.scrollTop = top; else toEnd(); } else { renderStart(); renderCards(); }
    } else if (c && c.status === 404) { tab.set(mine('conv'), 'new'); setConv(null); render(); } else { renderStart(); renderCards(); }
    controls();
    follow();
    if (!suggested) { await loadContext(); renderStart(); }
  }
  function sessionEnded() {
    stopLive();
    log.removeAttribute('aria-busy');
    notice = { code: 'session', text: t('assistant.ui.err_session'), actions: [el('a', { class: 'as-btn as-pri', href: '/login', text: t('assistant.ui.login') })] };
    if (state) state = Object.assign({}, state, { ready: true });
    renderCards();
    controls();
  }

  // ── The open page: label and example questions ──
  async function loadContext() {
    const want = ctx;
    const r = await get('/suggestions?page=' + encodeURIComponent(want.page) + (want.id ? '&id=' + want.id : ''));
    if (want !== ctx) return;
    if (!r.ok) { if (r.status === 400) ctx = { page: 'other' }; return; }
    suggested = r;
    if (r.context && r.context.label) $('as-ctx-l').textContent = r.context.label;
  }
  let ctxTimer = null;
  function pageChanged() {
    const now = K.contextOf(location.pathname, location.hash);
    if (K.sameContext(now, ctx)) return;
    ctx = now;
    if (!isOpen() || gone) { suggested = null; loaded = loaded && !!conv; return; }
    clearTimeout(ctxTimer);
    ctxTimer = setTimeout(async () => {
      await loadContext();
      renderStart();
    }, 250);
  }
  window.addEventListener('hashchange', pageChanged);
  window.addEventListener('popstate', pageChanged);
  // the settings change their address without an event (settings.js: pushState / replaceState)
  const crumb = document.querySelector('.page-crumb');
  if (crumb) new MutationObserver(() => setTimeout(pageChanged, 0)).observe(crumb, { childList: true, characterData: true, subtree: true });

  // ══ Live progress ═════════════════════════════════════════════════════
  function stopLive() {
    if (es) es.close();
    es = null;
    esRun = null;
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  /** Listens to the running run of the conversation on show. */
  function follow() {
    const run = runningRun();
    if (!run || !run.id) { stopLive(); return; }
    if (es && esRun === run.id) return;
    stopLive();
    if (document.hidden) return; // taken up when the tab comes back
    listen(run.id, run.lastSeq, (type, data) => {
      const r = conv && conv.runs.find((x) => x.id === run.id);
      if (!r) return;
      const next = K.applyEvent(r, type, data);
      if (next === r) return;
      upsert(next);
      renderRun(conv.runs.find((x) => x.id === run.id));
      if (type === 'step' && data.step && data.step.state === 'running') say(t('assistant.ui.say_step', { label: data.step.label || '' }));
      if (type === 'end') ended(next);
    }, (r) => { upsert(r); renderRun(conv.runs.find((x) => x.id === r.id)); if (!K.isRunning(r)) ended(r); else follow(); });
  }
  function ended(run) {
    stopLive();
    say(run.answer ? t('assistant.ui.say_answer', { text: run.answer.text || '' }) : ((run.error && run.error.message) || t('assistant.ui.err_generic')));
    if (!isOpen()) mark('done');
    refreshState();
  }
  function listen(id, after, onEvent, onState) {
    esRun = id;
    const src = new EventSource(K.BASE + '/runs/' + encodeURIComponent(id) + '/events?after=' + (Number(after) || 0));
    es = src;
    ['started', 'thinking', 'step', 'end'].forEach((type) => src.addEventListener(type, (e) => {
      if (es !== src) return;
      let d = null;
      try { d = JSON.parse(e.data); } catch (_) { return; }
      onEvent(type, d);
    }));
    src.onerror = () => {
      if (es !== src || src.readyState !== 2) return; // the browser connects again by itself, from the last event on
      stopLive();
      const ask = async (wait) => {
        const r = await get('/runs/' + encodeURIComponent(id));
        if (es) return;
        if (r.ok) { onState(r.run); return; }
        if (r.status === 401 || r.status === 403) { sessionEnded(); return; }
        if (r.status === 404) { resync(); return; }
        pollTimer = setTimeout(() => ask(Math.min(wait * 2, 15000)), wait);
      };
      pollTimer = setTimeout(() => ask(2000), 800);
    };
  }

  // ══ Asking ════════════════════════════════════════════════════════════
  function keepDraft() { tab.set(mine('draft'), input.value); }
  function leaveObs() { about = null; tab.set(mine('about'), null); }
  async function ask(text) {
    const question = String(text || '').trim();
    if (!question || asking || runningRun() || !state || !state.ready) return;
    asking = true;
    notice = null;
    closePick();
    const from = conv;
    const obs = about;
    about = null;
    tab.set(mine('asking'), question);
    // the question stands there at once; the server's run takes its place
    conv = { id: from ? from.id : null, title: from ? from.title : null, runs: (from ? from.runs : []).concat([{ id: '', question, state: 'running', steps: [], lastSeq: 0 }]) };
    if (input.value.trim() === question) { input.value = ''; keepDraft(); grow(); }
    render();
    toEnd();
    say(t('assistant.ui.looking'));
    const body = { question, context: ctx };
    if (from && from.id) body.conversationId = from.id; else if (obs) body.observationId = obs; // only the first question of a new conversation
    let r = await call('POST', '/runs', body);
    if (r.status === 0) { // the answer got lost, not necessarily the question
      const st = await get('');
      if (st.ok && st.activeRunId) r = await sameQuestion(st.activeRunId, question) || r;
    } else if (r.code === 'busy' && r.runId) r = await sameQuestion(r.runId, question) || r; // … and the browser sent it a second time
    asking = false;
    tab.set(mine('asking'), null);
    conv = from;
    if (r.ok && r.run) { leaveObs(); begun(r.run); return; }
    about = obs;
    if (!input.value) { input.value = question; keepDraft(); grow(); }
    await refused(r);
  }
  /** The running run when it is this very question, asked a moment ago. */
  async function sameQuestion(id, question) {
    const g = await get('/runs/' + encodeURIComponent(id));
    return g.ok && K.sameQuestion(question, g.run.question) && Date.now() - Date.parse(g.run.createdAt) < 120000 ? g : null;
  }
  function begun(run) {
    const c = conv && conv.id === run.conversationId ? conv : { id: run.conversationId, runs: [] };
    setConv(c, true);
    upsert(run);
    if (run.retryOf) conv.runs.forEach((x) => { if (x.id === run.retryOf) x.retriedBy = run.id; });
    render();
    toEnd();
    tell({ k: 'run', conv: run.conversationId, run: run.id });
    if (K.isRunning(run)) follow(); else ended(run);
  }
  /** The server did not take the question: say why and what helps. */
  async function refused(r) {
    if (r.status === 404 && conv && conv.id) { // the conversation was deleted elsewhere
      tab.set(mine('conv'), 'new');
      setConv(null);
    } else if (r.status === 404) { await refreshState(); if (gone) return; }
    if (r.status === 401 || (r.status === 403 && !r.code)) { render(); sessionEnded(); return; }
    if (r.code === 'disabled') { hideAll(); return; }
    const actions = [];
    const reason = REASON[r.code];
    if (reason) await refreshState(); // mostly a card with the fitting button …
    if (gone) return;
    if (r.code === 'busy' && r.runId) actions.push(btn(t('assistant.ui.show_running'), () => showRun(r.runId), 'as-btn as-pri'));
    if (r.code === 'effort_invalid') actions.push(helpButton('model'));
    if (reason && state && state.ready) actions.push(helpButton(reason.action)); // … but not for this one question alone (limit 0 and a paid model)
    if (!reason || (state && state.ready)) notice = { code: r.code || String(r.status), text: r.error || t('assistant.ui.err_generic'), actions };
    render();
    toEnd();
    input.focus({ preventScroll: true });
  }
  async function showRun(id) {
    const r = await get('/runs/' + encodeURIComponent(id));
    if (!r.ok) { resync(); return; }
    await showConversation(r.run.conversationId);
  }
  async function showConversation(id) {
    const r = await get('/conversations/' + encodeURIComponent(id));
    notice = null;
    leaveObs();
    if (r.ok) { setConv(r.conversation); tab.set('scroll', null); } else notice = { text: r.error };
    render();
    toEnd();
    follow();
  }
  async function retry(run) {
    if (asking || runningRun()) return;
    asking = true;
    notice = null;
    controls();
    const r = await call('POST', '/runs/' + encodeURIComponent(run.id) + '/retry', {});
    asking = false;
    if (r.ok && r.run) begun(r.run); else await refused(r);
  }
  async function cancel() {
    const run = runningRun();
    if (!run || !run.id) return;
    run.canceling = true;
    controls();
    const r = await call('POST', '/runs/' + encodeURIComponent(run.id) + '/cancel', {});
    delete run.canceling;
    if (r.ok && r.run) { upsert(r.run); renderRun(conv.runs.find((x) => x.id === run.id)); if (!K.isRunning(r.run)) ended(r.run); } else { notice = { text: r.error }; renderCards(); controls(); }
    input.focus({ preventScroll: true });
  }
  function startNew() {
    if (asking || runningRun()) return;
    notice = null;
    leaveObs();
    tab.set(mine('conv'), 'new');
    tab.set('scroll', null);
    setConv(null);
    if (!noticed) loadNoticed().then(renderStart);
    render();
    log.scrollTop = 0;
    input.focus({ preventScroll: true });
  }

  // ══ Provider, model, effort ═══════════════════════════════════════════
  function openPick() {
    if (!isOpen()) setOpen(true);
    pop.hidden = false;
    $('as-scrim').hidden = false;
    pop.style.bottom = mqFull.matches ? '' : (form.offsetHeight + 6) + 'px';
    pop.style.maxHeight = mqFull.matches ? '' : Math.max(180, panel.clientHeight - form.offsetHeight - 20) + 'px';
    pill.setAttribute('aria-expanded', 'true');
    if (!picker) { picker = UI.mount($('as-pick')); }
    const focus = () => { const b = pop.querySelector('[aria-pressed="true"], button, select'); if (b) b.focus({ preventScroll: true }); };
    store.load().then((r) => { if (!r.ok) { if (r.status === 404) hideAll(); return; } if (!pop.hidden && !pop.contains(document.activeElement)) focus(); });
  }
  function closePick(back) {
    if (pop.hidden) return;
    pop.hidden = true;
    $('as-scrim').hidden = true;
    pill.setAttribute('aria-expanded', 'false');
    if (back) pill.focus({ preventScroll: true });
  }
  let seen = null;
  store.on((s) => {
    if (!s.data) return;
    const x = s.data.settings;
    if (!x.enabled) { if (!gone) hideAll(); return; }
    showAgain();
    const key = JSON.stringify([x.provider, x.model, x.effort, x.limitCents]);
    if (seen !== key) { const first = seen === null; seen = key; if ((!first || !state) && isOpen()) refreshState(); }
  });

  // ══ Dialogs ═══════════════════════════════════════════════════════════
  const D = window.GCDialog;
  function dialog(title) {
    const d = D.dialog({ title, wide: true });
    d.box.classList.add('as-dlg');
    d.foot.appendChild(el('button', { type: 'button', class: 'btn btn-ghost gcd-ok', text: t('assistant.ui.done'), on: { click: () => d.close(null) } }));
    return d;
  }
  UI.copy = copy;
  function copy(text, b) {
    const done = () => { const was = b.textContent; b.textContent = t('assistant.ui.copied'); say(t('assistant.ui.copied')); setTimeout(() => { b.textContent = was; }, 1600); };
    const plain = () => {
      const ta = el('textarea', { class: 'so-copy-buf' });
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try { if (document.execCommand('copy')) done(); } catch (_) { /* not possible */ }
      ta.remove();
      b.focus({ preventScroll: true });
    };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, plain); else plain();
  }

  function whatDialog() {
    const d = dialog(t('assistant.ui.what_sent'));
    const list = (k) => el('ul', { class: 'as-dl' }, t(k).split('\n').map((x) => el('li', { text: x })));
    [el('p', { text: t('assistant.ui.what.intro') }), el('h3', { class: 'as-h', text: t('assistant.ui.what.replaced') }), list('assistant.ui.what.replaced_list'),
      el('h3', { class: 'as-h', text: t('assistant.ui.what.still') }), list('assistant.ui.what.still_list'), el('p', { class: 'as-note', 'data-not-replaced': '', text: UI.notReplaced() }),
      el('p', { class: 'as-mu', text: t('assistant.ui.what.end') })].forEach((n) => d.body.appendChild(n));
  }

  const ROLE = { instructions: 1, tools: 1, history_question: 1, history_answer: 1, question: 1, tool_call: 1, assistant: 1, tool_result: 1, earlier: 1, reminder: 1 };
  function toolName(id) { const k = 'assistant.tool.' + id; const s = t(k); return s === k ? String(id || '') : s; }
  function partTitle(p) {
    const s = ROLE[p.role] ? t('assistant.ui.role.' + p.role) : String(p.role || '');
    return p.tool ? s + ': ' + toolName(p.tool) : s;
  }
  async function sentDialog(run) {
    const d = dialog(t('assistant.ui.sent'));
    d.body.appendChild(el('p', { class: 'as-mu', text: t('assistant.ui.loading') }));
    const r = await get('/runs/' + encodeURIComponent(run.id) + '/sent');
    if (!d.overlay.isConnected) return;
    clear(d.body);
    if (!r.ok) { d.body.appendChild(el('p', { role: 'alert', text: r.error })); return; }
    const add = (n) => { if (n) d.body.appendChild(n); };
    add(el('p', {}, [t('assistant.ui.role.question') + ': ', el('b', { text: r.question || run.question || '' })]));
    const reqs = r.requests || [];
    if (!reqs.length) add(el('p', { class: 'as-card', 'data-tone': 'info', text: t('assistant.ui.sent_nothing') }));
    else {
      add(el('ul', { class: 'as-reqs' }, reqs.map((q) => el('li', {}, [
        el('b', { text: [q.providerName || K.providerName(q.provider), q.model, q.effort ? effortText(q.effort) : null].filter(Boolean).join(' · ') }),
        el('small', { text: [clock(q.at), q.via ? t('assistant.ui.via', { name: q.via }) : null, reqs.length > 1 && q.upTo ? t('assistant.ui.up_to', { n: q.upTo }) : null,
          q.outcome && q.outcome !== 'ok' ? t('assistant.ui.outcome_failed') : null, q.opaque ? t('assistant.ui.opaque') : null].filter(Boolean).join(' · ') }),
      ]))));
    }
    if (r.forwarding === 'openrouter') {
      add(el('p', { class: 'as-note', 'data-forwarding': '' }, [el('b', { text: t('assistant.ui.note') + ' ' }), t('assistant.sent.openrouter')]));
    }
    add(el('h3', { class: 'as-h', text: t('assistant.ui.replaced') }));
    if ((r.mapping || []).length) {
      add(el('div', { class: 'as-tw' }, [el('table', { class: 'as-map' }, [
        el('thead', {}, [el('tr', {}, [el('th', { scope: 'col', text: t('assistant.ui.at_you') }), el('th', { scope: 'col', text: t('assistant.ui.at_provider') })])]),
        el('tbody', {}, r.mapping.map((m) => el('tr', {}, [el('td', { text: String(m.original) }), el('td', {}, [el('code', { text: String(m.placeholder) })])]))),
      ])]));
    } else add(el('p', { class: 'as-mu', text: t('assistant.ui.replaced_none') }));
    add(el('p', { class: 'as-note', 'data-not-replaced': '', text: UI.notReplaced() }));
    if ((r.parts || []).length) {
      add(el('h3', { class: 'as-h', text: t('assistant.ui.wording') }));
      add(el('p', { class: 'as-mu', text: t('assistant.ui.wording_hint') }));
      r.parts.forEach((p) => {
        const x = el('details', { class: 'as-part', 'data-role': p.role }, [el('summary', { text: (reqs.length > 1 ? p.n + '. ' : '') + partTitle(p) }), el('pre', { text: String(p.text || '') })]);
        x.open = p.role === 'question' || p.role === 'tool_result';
        d.body.appendChild(x);
      });
    }
  }

  async function historyDialog() {
    const d = dialog(t('assistant.ui.history'));
    const list = el('ul', { class: 'as-hist' });
    const msg = el('p', { class: 'as-mu', role: 'status', text: t('assistant.ui.loading') });
    d.body.append(msg, list);
    const r = await get('/conversations?limit=50');
    if (!d.overlay.isConnected) return;
    if (!r.ok) { msg.textContent = r.error; return; }
    const rows = r.conversations || [];
    msg.textContent = rows.length ? '' : t('assistant.ui.history_empty');
    msg.hidden = !!rows.length;
    rows.forEach((c) => {
      const open = btn('', () => { d.close(null); if (!isOpen()) setOpen(true); loaded = true; showConversation(c.id); }, 'as-histb');
      open.append(el('b', { text: c.title || t('assistant.ui.untitled') }), el('small', { text: [clock(c.updatedAt), tn('assistant.ui.questions', c.runs || 0), c.running ? t('assistant.ui.running') : null].filter(Boolean).join(' · ') }));
      const del = el('button', { type: 'button', class: 'icon-btn', 'aria-label': t('assistant.ui.delete_conv', { title: c.title || '' }), title: t('assistant.ui.delete') }, [icon('M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3')]);
      const li = el('li', {}, [open, del]);
      del.addEventListener('click', async () => {
        const ok = await D.confirm({ title: t('assistant.ui.delete'), message: t('assistant.ui.delete_confirm'), okLabel: t('assistant.ui.delete'), danger: true });
        if (!ok) return;
        const x = await call('DELETE', '/conversations/' + encodeURIComponent(c.id));
        if (!x.ok && x.status !== 404) { msg.hidden = false; msg.textContent = x.error; return; }
        const next = li.nextElementSibling || li.previousElementSibling;
        li.remove();
        if (next) next.querySelector('button').focus(); else { msg.hidden = false; msg.textContent = t('assistant.ui.history_empty'); }
        forget(c.id);
        tell({ k: 'gone', conv: c.id });
      });
      list.appendChild(li);
    });
  }
  /** A conversation (null: all) was deleted: it leaves the sidebar too. */
  function forget(id) {
    const kept = tab.get(mine('conv'));
    if (id === null || kept === id) tab.set(mine('conv'), null);
    if (conv && (id === null || conv.id === id)) { stopLive(); tab.set(mine('conv'), 'new'); setConv(null); if (loaded) render(); }
  }

  // ── The handbook: search and read, also without a provider ──
  const HB_TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'strong', 'em', 'b', 'i', 'code', 'pre', 'blockquote', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'br', 'hr', 'del']);
  /** The server's handbook HTML → the known elements without any attribute; links become their text, pictures go. */
  function hbInto(from, into) {
    Array.from(from.childNodes).forEach((n) => {
      if (n.nodeType === 3) { into.appendChild(document.createTextNode(n.nodeValue)); return; }
      if (n.nodeType !== 1 || ['SCRIPT', 'STYLE', 'TEMPLATE'].includes(n.tagName)) return;
      const tag = n.tagName.toLowerCase();
      hbInto(n, HB_TAGS.has(tag) ? into.appendChild(document.createElement(tag)) : into);
    });
  }
  function handbookDialog(o) {
    const d = dialog(t('assistant.ui.handbook'));
    const q = el('input', { type: 'search', class: 'form-input zn-input as-hbq', placeholder: t('assistant.ui.handbook_search'), 'aria-label': t('assistant.ui.handbook_search'), autocomplete: 'off' });
    const view = el('div', { class: 'as-hb', 'aria-live': 'polite' });
    d.body.append(q, view);
    let turn = 0;
    const lg = lang === 'en' ? 'en' : 'de';
    const row = (title, sub, open) => { const b = btn('', open, 'as-histb'); b.append(el('b', { text: title }), sub ? el('small', { text: sub }) : ''); return el('li', {}, [b]); };
    function fail(r) { clear(view); view.appendChild(el('p', { role: 'alert', text: r.error })); }
    async function read(book, section) {
      const me = ++turn;
      const r = await get('/handbook/section?book=' + encodeURIComponent(book) + '&section=' + encodeURIComponent(section) + '&lang=' + lg);
      if (me !== turn) return;
      if (!r.ok) { fail(r); return; }
      const s = r.section;
      const art = el('article', { class: 'pgx-hb-doc as-hbdoc', tabindex: '-1' });
      hbInto(new DOMParser().parseFromString(String(s.html || ''), 'text/html').body, art);
      // a command as the handbook has it, to copy: the model never writes one
      art.querySelectorAll('pre, :not(pre) > code').forEach((c) => {
        const cmd = c.textContent.replace(/\n+$/, '');
        if (c.tagName === 'PRE' ? cmd : /\S\s+\S/.test(cmd) && cmd.length > 20) c.after(' ', btn(t('assistant.ui.copy'), (e) => copy(cmd, e.currentTarget), 'asp-link'));
      });
      const step = (x, key) => (x ? btn(t(key), () => read(book, typeof x === 'object' ? x.id : x)) : null);
      clear(view);
      view.append(btn('‹ ' + t('assistant.ui.handbook_all'), () => { q.value = ''; books(); }, 'asp-link'), el('p', { class: 'as-mu', text: s.chapter || '' }), art,
        el('div', { class: 'as-acts' }, [step(s.prev, 'assistant.ui.prev'), step(s.next, 'assistant.ui.next')]));
      d.body.scrollTop = 0;
      art.focus({ preventScroll: true });
    }
    async function books() {
      const me = ++turn;
      const r = await get('/handbook?lang=' + lg);
      if (me !== turn) return;
      if (!r.ok) { fail(r); return; }
      clear(view);
      (r.books || []).forEach((b) => {
        view.appendChild(el('h3', { class: 'as-h', text: b.title }));
        (b.chapters || []).forEach((c) => view.appendChild(el('details', { class: 'as-part' }, [el('summary', { text: c.title }),
          el('ul', { class: 'as-hist' }, (c.sections || []).map((s) => row(s.title, '', () => read(b.id, s.id))))])));
      });
    }
    async function search() {
      const text = q.value.trim();
      if (!text) { books(); return; }
      const me = ++turn;
      const r = await get('/handbook/search?limit=20&lang=' + lg + '&q=' + encodeURIComponent(text));
      if (me !== turn) return;
      if (!r.ok) { fail(r); return; }
      clear(view);
      const rows = r.results || [];
      view.appendChild(rows.length ? el('ul', { class: 'as-hist' }, rows.map((x) => row(x.title, [x.chapter, x.excerpt].filter(Boolean).join(': '), () => read(x.book, x.section)))) : el('p', { class: 'as-mu', text: t('assistant.ui.handbook_none') }));
    }
    let timer = null;
    q.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(search, 250); });
    if (o.book && o.section) read(o.book, o.section); else { books(); q.focus(); }
  }

  // ══ Wiring ════════════════════════════════════════════════════════════
  function grow() { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 140) + 'px'; }
  if (opener) opener.addEventListener('click', () => setOpen(!isOpen(), { focus: true }));
  // the entry in the menu of the phone: the menu closes itself (app.js) and takes the focus back first
  if (entry) entry.addEventListener('click', () => setTimeout(() => setOpen(true, { focus: true }), 0));
  // on the phone the sidebar covers the page: a way to another page closes it, or nobody would see that page
  panel.addEventListener('click', (e) => {
    const a = e.target.closest('a[href]');
    if (a && mqFull.matches && !e.defaultPrevented && !a.target && !e.ctrlKey && !e.metaKey && !e.shiftKey) setOpen(false);
  });
  grip.addEventListener('click', () => setOpen(true, { focus: true }));
  $('as-close').addEventListener('click', () => setOpen(false, { focus: true }));
  $('as-new').addEventListener('click', startNew);
  $('as-stop').addEventListener('click', cancel);
  $('as-what').addEventListener('click', whatDialog);
  $('as-scrim').addEventListener('click', () => closePick(true));
  pill.addEventListener('click', () => { if (pop.hidden) openPick(); else closePick(true); });
  form.addEventListener('submit', (e) => { e.preventDefault(); ask(input.value); });
  input.addEventListener('input', () => { grow(); keepDraft(); controls(); });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); ask(input.value); } });
  document.addEventListener('pointerdown', (e) => { if (!pop.hidden && !pop.contains(e.target) && !pill.contains(e.target)) closePick(); });
  panel.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      // here first, not at the page behind (app.js closes dialogs and the menu on Escape)
      if (!pop.hidden) { e.preventDefault(); e.stopPropagation(); closePick(true); } else if (!mqDock.matches) { e.preventDefault(); e.stopPropagation(); setOpen(false, { focus: true }); }
      return;
    }
    if (e.key === 'Tab' && !pop.hidden && pop.contains(e.target)) { // the sheet keeps the focus while it is open
      const f = Array.from(pop.querySelectorAll('button, select, input, a[href]')).filter((n) => !n.disabled && n.offsetParent !== null);
      const last = f[f.length - 1];
      if (f.length && e.shiftKey && e.target === f[0]) { e.preventDefault(); last.focus(); } else if (f.length && !e.shiftKey && e.target === last) { e.preventDefault(); f[0].focus(); }
    }
  });
  [mqFull, mqDock].forEach((m) => m.addEventListener('change', () => { closePick(); sync(); }));
  window.addEventListener('resize', () => { if (isOpen()) { B.apply(); names(); } });

  onTell((m) => {
    if (gone && m.k !== 'cfg') return;
    if (m.k === 'cfg' && isOpen()) refreshState();
    else if (m.k === 'off') hideAll();
    else if (m.k === 'gone') forget(m.conv);
    else if (m.k === 'run' && loaded && !about && (conv ? conv.id === m.conv : tab.get(mine('conv')) !== 'new')) resync();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { if (es) stopLive(); } else if (isOpen()) resync(); else follow();
  });
  window.addEventListener('pagehide', rememberScroll);
  window.addEventListener('pageshow', (e) => { if (e.persisted) { stopLive(); if (isOpen()) resync(); } });

  document.addEventListener('gc:assistant', (e) => { // the settings page
    const d = e.detail || {};
    if (d.off) hideAll(); else if (d.watch) { if (isOpen()) refreshState(); else get('').then(applyState); } else if (d.gone !== undefined) forget(d.gone); else if (d.history) historyDialog();
    else if (d.order) { // „Auftrag erteilen“ on the page „Freigaben“
      loaded = true;
      startNew();
      setOpen(true);
      setTimeout(beginOrder, 60); // not before the sidebar is there: a hidden field takes no focus
    } else if (d.conv) { // „Anders, bitte …“ on the page „Freigaben“
      loaded = true;
      setOpen(true);
      get('').then(applyState);
      showConversation(d.conv).then(() => input.focus({ preventScroll: true }));
    }
  });

  input.value = tab.get(mine('draft')) || '';
  if (input.value) grow();
  sync();
  if (panel.hidden) { gone = true; return; }
  if (isOpen()) load();
  else if (panel.dataset.run) {
    // closed while a question is running: only listen for its end, to show the mark at the button
    mark('run');
    const id = panel.dataset.run;
    listen(id, 0, (type) => { if (type === 'end') { stopLive(); if (!isOpen()) mark('done'); } }, (r) => { if (!isOpen()) mark(K.isRunning(r) ? 'run' : 'done'); });
  } else if (tab.get('waiting')) mark('done');
}());
