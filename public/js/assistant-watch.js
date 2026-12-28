'use strict';

// Observations and orders of the AI assistant (contract
// docs/feature-ki-assistent-beobachten.md): the card of one observation and the
// card of one order — the same components in the sidebar (assistant.js) and on
// the page „Freigaben“ (assistant-watch-page.js). The plan of an observation is
// the card of stage 2 (assistant-plan.js), with its rules.
//
// Rules this file keeps:
//   - Every text is a text node; real values stand in an element of their own.
//   - Whatever changes something is a real click on its button (event.isTrusted)
//     and sends the state of exactly what the card shows (`rev` of an
//     observation, `digest` of an order). Buttons that have just appeared wait a
//     moment (ARM_MS), counted for the card on show: one opened again waits as
//     well. So the second click of a double click never lands on them.
//   - One request per observation or order at a time.
(function () {
  const UI = window.GCAssistantUI;
  const K = window.GCAssistantKit;
  const P = window.GCAssistantPlans;
  const D = window.GCDialog;
  if (!UI || !P) return;
  const { t, tn, el, clear, call, lang, onTell } = UI;
  const ARM_MS = 600;
  const SETTINGS = '/settings/ki-assistent';
  const some = (x) => K.pieces(x).length > 0;
  const rich = (x) => P.rich(x, true);
  const euro = (c) => K.euro(c, lang);
  const link = (text, href, cls) => el('a', { class: cls || 'as-btn', href, text });
  const sm = (text) => el('p', { class: 'apl-sm', text });
  function say(text) { const n = document.getElementById('apv-live') || document.getElementById('as-live'); if (n && text) n.textContent = text; }

  // what the settings and the emergency stop change, here in another tab or anywhere else (the activity log is told to every page)
  const RULES = /^assistant_(?:plans_stopped|plans_resumed|plans_settings_changed|watch_settings_changed|settings_changed)$/;
  function onRules(fn) {
    onTell((m) => { if (m.k === 'cfg' || m.k === 'off') fn(); });
    document.addEventListener('gc:activity', (e) => { if (e.detail && RULES.test(String(e.detail.eventType || ''))) fn(); });
  }

  // refusals with a way out; every other one is the server's sentence alone
  const toSettings = () => link(t('assistant.ui.plan.open_settings'), SETTINGS);
  const toOrders = () => link(t('assistant.ui.order.all'), '/approvals?tab=orders');
  const WAY = {
    stopped: toSettings, disabled: toSettings, exists: toOrders, too_many: toOrders,
    plan_open: (r) => (r.planId ? link(t('assistant.ui.watch.plan_look'), '/approvals?plan=' + encodeURIComponent(r.planId)) : null),
  };

  /**
   * Things of one kind that the server owns: known by id, read again when it says so, drawn wherever they are
   * mounted. o: path (of the API), field (of its answers), event (of the page), draw(m, u), after(u).
   */
  function kind(o) {
    const known = new Map(); // id → { id, x, missing, busy, note, ui, armed, turn }
    const mounts = new Set(); // { host, id, opts, sig, seen, full, armed, … }
    const path = (id) => o.path + encodeURIComponent(id);
    function entry(id) {
      if (!known.has(id)) known.set(id, { id, x: null, missing: false, busy: null, note: null, ui: {}, armed: 0, turn: 0 });
      return known.get(id);
    }
    function live() { mounts.forEach((m) => { if (!m.host.isConnected && m.seen) mounts.delete(m); }); return Array.from(mounts); }
    const get = (id) => (known.has(id) ? known.get(id).x : null);

    function put(x) {
      if (!x || !x.id) return;
      const u = entry(x.id);
      if (u.x && u.x.state !== x.state) u.ui = {};
      u.x = x;
      u.missing = false;
      redraw();
      if (o.after) o.after(u);
    }
    /** What was asked for before a decision says nothing any more after it. */
    async function refresh(id) {
      const u = entry(id);
      const turn = u.turn;
      const r = await call('GET', path(id));
      if (turn !== u.turn) return r;
      if (r.ok && r[o.field]) put(r[o.field]);
      else if (r.status === 404) { u.missing = true; redraw(); }
      return r;
    }
    async function need(id) { const u = entry(id); if (!u.x && !u.missing && !u.asked) { u.asked = true; await refresh(id); u.asked = false; } }

    /** A decision. → the server's answer; why it did not work stands on the card. */
    async function send(u, what, method, sub, body) {
      if (u.busy || !u.x) return { ok: false };
      u.busy = what;
      u.note = null;
      u.turn += 1;
      redraw();
      const r = await call(method, path(u.id) + sub, body);
      u.turn += 1;
      u.busy = null;
      if (r.ok) { if (r[o.field]) put(r[o.field]); else redraw(); return r; }
      if (r.status === 401 || (r.status === 403 && !r.code)) u.note = { code: 'session', text: t('assistant.ui.watch.err_session'), act: () => link(t('assistant.ui.login'), '/login') };
      else {
        if (r[o.field]) put(r[o.field]); else await refresh(u.id); // the card shows what holds now …
        // … and why it did not work
        u.note = { code: r.code || String(r.status), text: r.code === 'changed' || r.code === 'digest' ? t('assistant.ui.watch.changed') : r.error, act: WAY[r.code] ? () => WAY[r.code](r) : null };
      }
      redraw();
      say(u.note.text);
      return r;
    }

    function fill(m) {
      const u = entry(m.id);
      const sig = JSON.stringify([u.x, u.missing, u.busy, u.note && u.note.text, u.ui, m.full]);
      if (sig === m.sig) return; // the same picture stays: a click that has begun is not lost
      m.sig = sig;
      const x = u.x || {};
      const shows = JSON.stringify([x.state, x.rev, x.digest, x.can, u.ui, m.full]);
      if (!m.armed || m.armed.shows !== shows) m.armed = { shows, at: Date.now() };
      u.armed = m.armed.at; // of the card drawn now
      const a = document.activeElement;
      const had = m.host.contains(a) && !(m.keep && m.keep.contains(a));
      if (had && a.dataset.k) m.focus = a.dataset.k;
      const draw = () => {
        o.draw(m, u);
        if (!had) return;
        const b = Array.from(m.host.querySelectorAll('[data-k]')).find((n) => n.dataset.k === m.focus && !n.disabled);
        const c = b || m.host.querySelector('[data-card]');
        if (c) c.focus({ preventScroll: true });
        if (!u.busy) m.focus = null;
      };
      if (m.opts.around) m.opts.around(draw); else draw();
      m.seen = m.seen || m.host.isConnected;
    }
    function redraw() { live().forEach(fill); }
    /** Shows one in `host` and keeps it up to date. */
    function mount(host, id, opts) {
      const m = { host, id, opts: opts || {}, sig: null, seen: false, focus: null, armed: null, full: !(opts && opts.brief) };
      mounts.add(m);
      fill(m);
    }
    /** After the hosts have come into the page. */
    function settle() { mounts.forEach((m) => { if (m.host.isConnected) m.seen = true; }); }

    function button(u, key, text, cls, onClick) {
      const b = el('button', { type: 'button', class: cls || 'as-btn', 'data-k': key, text });
      b.addEventListener('click', (e) => { if (e.isTrusted && !u.busy && !b.disabled) onClick(e); });
      if (u.busy) b.disabled = true;
      return b;
    }
    /** A button that decides: not before this card has shown it for a moment. */
    function decide(u, key, text, cls, onClick) {
      const b = button(u, key, text, cls, onClick);
      const left = u.armed + ARM_MS - Date.now();
      if (left > 0 && !u.busy) { b.disabled = true; setTimeout(() => { b.disabled = false; }, left); } // busy later → drawn anew
      return b;
    }
    const noteNode = (u) => (u.note ? el('div', { class: 'apl-note', 'data-tone': 'warn', 'data-note': u.note.code }, [el('p', { text: u.note.text }), u.note.act ? el('div', { class: 'as-acts' }, [u.note.act()]) : null]) : null);

    // ── Live: what is on show is read again when the server says that something changed ──
    let timer = null;
    function lookSoon() {
      clearTimeout(timer);
      timer = setTimeout(() => new Set(live().map((m) => m.id)).forEach((id) => { const u = entry(id); if (!u.busy && !u.ui.gone) refresh(id); }), 250);
    }
    document.addEventListener(o.event, lookSoon);
    document.addEventListener('gc:reconnected', lookSoon);
    onRules(lookSoon);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) lookSoon(); });
    return { entry, get, put, refresh, need, send, mount, settle, redraw, button, decide, noteNode, lookSoon };
  }

  // ══ Observations ══════════════════════════════════════════════════════
  function stateWord(o) { const m = K.obsMark(o); return m.key ? t('assistant.ui.watch.state.' + m.key) : String(o.state || ''); }
  const planLive = (o) => !!o.plan && (o.plan.state === 'open' || o.plan.state === 'running');
  function whenText(o) {
    if (o.state === 'mute') return o.mutedUntil ? t('assistant.ui.watch.muted_until', { when: P.when(o.mutedUntil) }) : t('assistant.ui.watch.muted_ever');
    if (o.state !== 'open') return P.when((o.end && o.end.at) || o.endedAt);
    return o.count > 1 ? t('assistant.ui.watch.last', { when: P.when(o.lastAt) }) : P.when(o.lastAt);
  }
  /** „Gateways · zuletzt heute 06:12 · 4 Meldungen gebündelt“ */
  function metaText(o, short) {
    return [(o.area && o.area.label) || '', whenText(o), short ? '' : tn('assistant.ui.watch.bundled', o.count || 1), !short && o.attached ? tn('assistant.ui.watch.attached', o.attached) : ''].filter(Boolean).join(' · ');
  }

  /** „Was wurde gesendet?“: one request without tools, its exact wording and what stood for which name. */
  async function sentDialog(id) {
    const d = D.dialog({ title: t('assistant.ui.watch.sent'), wide: true });
    d.box.classList.add('as-dlg');
    d.foot.appendChild(el('button', { type: 'button', class: 'btn btn-ghost gcd-ok', text: t('assistant.ui.done'), on: { click: () => d.close(null) } }));
    d.body.appendChild(el('p', { class: 'as-mu', role: 'status', text: t('assistant.ui.loading') }));
    const r = await call('GET', '/watch/observations/' + encodeURIComponent(id) + '/sent');
    if (!d.overlay.isConnected) return;
    clear(d.body);
    if (!r.ok) { d.body.appendChild(el('p', { role: 'alert', text: r.error })); return; }
    const part = (title, text, open) => { const x = el('details', { class: 'as-part' }, [el('summary', { text: title }), el('pre', { text: String(text || '') })]); x.open = open; return x; };
    d.body.append(
      el('ul', { class: 'as-reqs' }, [el('li', {}, [el('b', { text: [r.providerName, r.model].filter(Boolean).join(' · ') }),
        el('small', { text: [P.when(r.at), t('assistant.ui.watch.sent_one', { cost: euro(r.costCents) }) + (r.estimated ? ' ' + t('assistant.ui.estimated') : '')].filter(Boolean).join(' · ') })])]),
      el('p', { class: 'as-note', text: t('assistant.ui.watch.sent_names') }),
      part(t('assistant.ui.watch.sent_text'), r.text, true),
      part(t('assistant.ui.role.instructions'), r.instructions, false),
    );
    if ((r.mapping || []).length) {
      d.body.append(el('h3', { class: 'as-h', text: t('assistant.ui.replaced') }), el('div', { class: 'as-tw' }, [el('table', { class: 'as-map' }, [
        el('thead', {}, [el('tr', {}, [el('th', { scope: 'col', text: t('assistant.ui.at_you') }), el('th', { scope: 'col', text: t('assistant.ui.at_provider') })])]),
        el('tbody', {}, r.mapping.map((m) => el('tr', {}, [el('td', { text: String(m.original) }), el('td', {}, [el('code', { text: String(m.placeholder) })])]))),
      ])]));
    }
  }

  /** The budget of the watching is used up: how much, and what is left for one's own questions. */
  function budgetNode() {
    const line = el('p', { text: t('assistant.ui.watch.budget_text') });
    (async () => {
      const [w, st] = await Promise.all([call('GET', '/watch/settings'), call('GET', '')]);
      const a = st.ok && st.budget && st.budget.assistant;
      if (!w.ok || !w.budget || !a) return;
      line.textContent = t('assistant.ui.watch.budget_amounts', { used: euro(w.budget.usedCents), limit: euro(w.budget.limitCents), rest: euro(Math.max(0, a.limitCents - a.usedCents)) });
    })();
    return el('div', { class: 'apl-note', 'data-tone': 'warn', 'data-explain': 'budget' }, [el('b', { text: t('assistant.ui.watch.budget_title') }), line,
      el('div', { class: 'as-acts' }, [link(t('assistant.ui.watch.budget_change'), SETTINGS + '#as-c-wbudget')])]);
  }
  const BLOCKED = ['read_area_off', 'day_limit', 'not_ready', 'flood']; // `not_allowed`: wanted that way, so nothing is said
  /** Why the explanation of the AI is not there (yet). */
  function explainNodes(u, o) {
    const x = o.explanation || {};
    if (o.state !== 'open') return [];
    const note = (text) => el('div', { class: 'apl-note', 'data-explain': x.state }, [el('p', { text }),
      o.can && o.can.explain ? el('div', { class: 'as-acts' }, [OBS.decide(u, 'explain', t('assistant.ui.watch.explain_again'), 'as-btn', () => OBS.send(u, 'explain', 'POST', '/explain', {}))]) : null]);
    if (x.state === 'waiting') return [note(t('assistant.ui.watch.explain_waiting'))];
    if (x.state === 'retry') return [note(t('assistant.ui.watch.explain_retry', { when: P.when(x.nextAt) }))];
    if (x.state === 'failed') return [note(t('assistant.ui.watch.explain_failed'))];
    if (x.state === 'blocked' && x.reason === 'budget') return [budgetNode()];
    if (x.state === 'blocked' && BLOCKED.includes(x.reason)) return [el('p', { class: 'apl-sm', 'data-explain': x.reason, text: t('assistant.ui.watch.blocked.' + x.reason) })];
    return [];
  }
  function endNode(o) {
    if (!o.end || !some(o.end.text)) return null; // the text says who, the line at the top when
    return el('p', { class: 'apl-note', 'data-end': o.end.code || '', 'data-tone': o.end.code === 'plan' || o.end.code === 'solved' || o.end.code === 'person' ? 'good' : '' }, rich(o.end.text));
  }
  function muteMenu(u, rev, rule) {
    const mute = (scope) => () => OBS.send(u, 'mute', 'POST', '/mute', { rev, scope });
    return el('div', { class: 'awo-menu', role: 'group', 'aria-label': t('assistant.ui.watch.mute_title') }, [
      el('b', { text: t('assistant.ui.watch.mute_title') }),
      el('div', { class: 'as-acts' }, [
        OBS.decide(u, 'mute-this', t('assistant.ui.watch.mute_this'), 'as-btn', mute('this')),
        OBS.decide(u, 'mute-rule', t('assistant.ui.watch.mute_rule'), 'as-btn', mute('rule')),
        OBS.button(u, 'mute-back', t('assistant.ui.cancel'), 'asp-link', () => { u.ui = {}; OBS.redraw(); }),
      ]),
      rule === 'zigbee' ? sm(t('assistant.ui.watch.mute_zigbee')) : null, // one observation per gateway
      sm(t('assistant.ui.watch.mute_hint')),
    ]);
  }

  /** Above the plan: what it is, who says so, why. */
  function obsTop(m, u) {
    const o = u.x;
    const s = K.obsSay(o);
    const tone = K.obsMark(o).tone;
    const word = planLive(o) && o.state === 'open' && !m.full ? t('assistant.ui.watch.with_plan') : stateWord(o);
    const chips = [m.full && o.state === 'open' ? null : P.chip(word, tone), m.full || (s.ai && o.state === 'open') ? P.chip(t(s.ai ? 'assistant.ui.watch.by_ai' : 'assistant.ui.watch.by_rule'), '') : null, o.again ? P.chip(t('assistant.ui.watch.again'), 'warn') : null];
    let ev = null;
    if (m.full && (o.evidence || []).length) {
      ev = el('details', { class: 'awo-ev' }, [el('summary', { 'data-k': 'ev', text: t('assistant.ui.watch.evidence', { n: o.evidence.length }) }), el('ul', {}, o.evidence.map((e) => el('li', {}, rich(e))))]);
      ev.open = m.ev !== false;
      ev.addEventListener('toggle', () => { m.ev = ev.open; });
    }
    return [
      el('h3', { class: 'awo-t' }, rich(o.title)),
      sm(metaText(o)),
      el('div', { class: 'apl-chips' }, chips),
      m.full || o.state === 'open' ? el('p', { class: 'awo-say', 'data-by': s.ai ? 'ai' : 'rule' }, rich(s.text)) : null,
      ev,
      m.full && s.ai ? el('p', {}, [OBS.button(u, 'sent', t('assistant.ui.watch.sent'), 'asp-link', () => sentDialog(o.id))]) : null,
    ].concat(m.full ? explainNodes(u, o) : [], endNode(o));
  }
  /** Below the plan: why there is none, and what a person can do. */
  function obsFoot(m, u) {
    const o = u.x;
    const can = o.can || {};
    const rev = o.rev; // of what is drawn here, whatever comes in later
    const plan = planLive(o);
    const out = [OBS.noteNode(u)];
    const acts = [];
    if (m.full && !plan && o.state === 'open' && o.planNote && some(o.planNote.text)) {
      out.push(el('div', { class: 'apl-note', 'data-plan-note': o.planNote.code || '' }, [el('p', {}, rich(o.planNote.text)),
        o.planNote.code === 'area_off' ? el('div', { class: 'as-acts' }, [link(t('assistant.ui.plan.open_settings'), SETTINGS + '#as-c-plans')]) : null]));
    }
    if (!m.full) {
      acts.push(OBS.button(u, 'look', t(plan ? 'assistant.ui.watch.plan_look' : 'assistant.ui.watch.look'), 'as-btn' + (plan ? ' as-pri' : ''), () => {
        m.full = true;
        OBS.redraw();
        m.host.querySelector('[data-card]').focus({ preventScroll: true });
      }));
    }
    if (m.full && can.plan) acts.push(OBS.decide(u, 'plan', t('assistant.ui.watch.plan_ask'), 'as-btn as-pri', () => OBS.send(u, 'plan', 'POST', '/plan', { rev })));
    const href = m.full && o.go ? K.portalHref(o.go.href) : null;
    if (href) acts.push(link(String(o.go.label || ''), href, 'as-btn' + (!plan && !can.plan && o.state === 'open' ? ' as-pri' : '')));
    if (can.done) acts.push(OBS.decide(u, 'done', t('assistant.ui.watch.done'), 'as-btn', () => OBS.send(u, 'done', 'POST', '/done', { rev })));
    if (can.unmute) acts.push(OBS.decide(u, 'unmute', t('assistant.ui.watch.unmute'), 'as-btn', () => OBS.send(u, 'unmute', 'POST', '/unmute', {})));
    if (acts.length) out.push(el('div', { class: 'as-acts' }, acts));
    if (can.mute) out.push(u.ui.menu ? muteMenu(u, rev, o.rule) : el('p', {}, [OBS.button(u, 'mute', t('assistant.ui.watch.mute'), 'asp-link', () => { u.ui = { menu: true }; OBS.redraw(); })]));
    if (o.state === 'mute' && !m.opts.brief) out.push(sm(t('assistant.ui.watch.muted_where')));
    return out;
  }
  /** Top and foot are drawn anew; the plan in between stays the element it is, it keeps itself up to date. */
  function drawObs(m, u) {
    const o = u.x;
    if (!o || u.missing) {
      clear(m.host);
      m.parts = null;
      m.host.append(el('section', { class: 'awo', 'data-card': '', 'data-obs': u.id, 'data-state': u.missing ? 'missing' : 'loading', tabindex: '-1' }, [sm(t(u.missing ? 'assistant.ui.watch.missing' : 'assistant.ui.loading'))]));
      return;
    }
    if (!m.parts) {
      clear(m.host);
      m.parts = { card: el('section', { class: 'awo', 'data-card': '', 'data-obs': u.id, tabindex: '-1' }), top: el('div', { class: 'awo-in' }), foot: el('div', { class: 'awo-in' }), planId: null };
      m.keep = el('div', { class: 'as-plans' });
      m.parts.card.append(m.parts.top, m.keep, m.parts.foot);
      m.host.append(m.parts.card);
    }
    const { card, top, foot } = m.parts;
    card.dataset.state = String(o.state);
    card.setAttribute('aria-label', K.pieces(o.title).map((p) => p.text).join(''));
    card.setAttribute('aria-busy', u.busy ? 'true' : 'false');
    const put = (into, nodes) => { clear(into); nodes.forEach((n) => { if (n) into.appendChild(n); }); into.hidden = !into.firstChild; };
    put(top, obsTop(m, u));
    const id = m.full && o.plan ? o.plan.id : null;
    if (m.parts.planId !== id) {
      m.parts.planId = id;
      clear(m.keep);
      if (id) {
        const h = el('div', { class: 'as-plans' });
        m.keep.append(h);
        P.mount(h, id, { chain: true, meta: true, around: m.opts.around, inside: true });
        P.settle();
        P.need(id);
      }
    }
    m.keep.hidden = !id;
    put(foot, obsFoot(m, u));
  }
  const OBS = kind({
    path: '/watch/observations/', field: 'observation', event: 'gc:assistant_observation', draw: drawObs,
    after(u) { const p = u.x.plan && P.get(u.x.plan.id); if (p && p.state !== u.x.plan.state) P.refresh(p.id); },
  });
  document.addEventListener('gc:assistant_plan', OBS.lookSoon); // deciding on its plan changes the observation too

  /** An observation as a button of the sidebar's start view. */
  function obsButton(o, onClick) {
    return el('button', { type: 'button', class: 'awo-go', 'data-go-obs': o.id, on: { click: onClick } }, [el('b', {}, rich(o.title)), el('small', { text: metaText(o, true) }),
      P.chip(t(planLive(o) ? 'assistant.ui.watch.with_plan' : 'assistant.ui.watch.hint_only'), planLive(o) ? 'warn' : '')]);
  }
  /** Very many alerts at once (`flood` of the state). */
  function floodNode(f) {
    return el('div', { class: 'as-card', 'data-tone': 'warn', 'data-flood': '' }, [el('b', { text: t('assistant.ui.watch.flood_title') }), el('p', { text: t('assistant.ui.watch.flood_text', { n: f.count, when: P.when(f.since) }) }),
      el('div', { class: 'as-acts' }, [link(t('assistant.ui.watch.flood_look'), '/logs')])]);
  }

  // ══ Orders ════════════════════════════════════════════════════════════
  const byName = (o) => (o.createdBy && o.createdBy.name) || '–';
  function orderChip(o) {
    if (o.state === 'draft') return P.chip(t('assistant.ui.plan.state.open'), 'warn');
    if (o.state === 'active') return P.chip(t('assistant.ui.order.active'), 'good');
    return P.chip(o.state === 'paused' ? t('assistant.ui.order.paused') : String(o.state || ''), '');
  }
  const kv = (rows) => el('dl', { class: 'awd-kv' }, rows.map(([label, nodes, by]) => el('div', { 'data-by': by || null }, [el('dt', { text: String(label || '') }), el('dd', {}, nodes)])));
  /** Target and values one by one: what the person said, and what the assistant picked. */
  function valuesNode(o) {
    const picked = () => [document.createTextNode(' '), P.chip(t('assistant.ui.order.picked'), 'warn')];
    const by = (own) => (own ? 'assistant' : 'person');
    const target = (o.warnings || []).some((x) => x.code === 'target_not_named');
    const rows = (some(o.target) ? [[t('assistant.ui.order.target'), rich(o.target).concat(target ? picked() : []), by(target)]] : [])
      .concat((o.values || []).map((v) => [v.label, rich(v).concat(v.by === 'assistant' ? picked() : []), by(v.by === 'assistant')]));
    return rows.length ? el('div', { class: 'awd-vals' }, [el('b', { text: t('assistant.ui.order.values') }), kv(rows)]) : null;
  }
  /** The card in the conversation: how the sentence was understood. Nothing exists until its button is pressed. */
  function draftCard(m, u) {
    const o = u.x;
    const can = o.can || {};
    const digest = o.digest; // of the draft drawn here
    const foot = [ORD.noteNode(u)];
    if (u.ui.gone) foot.push(el('p', { class: 'apl-note', text: t('assistant.ui.order.dropped') }));
    else if (o.state !== 'draft') foot.push(el('div', { class: 'apl-note', 'data-tone': 'good' }, [el('b', { text: t('assistant.ui.order.created') }), el('p', { text: t('assistant.ui.order.where') }), el('div', { class: 'as-acts' }, [toOrders()])]));
    else {
      // what the assistant picked itself, in the server's words; louder when it had read texts of others before
      if ((o.warnings || []).length) foot.push(el('ul', { class: 'apl-warns' }, o.warnings.map((x) => el('li', { class: 'apl-warn', 'data-code': String(x.code || ''), 'data-field': String(x.field || '') }, rich(x)))));
      if (o.tainted && some(o.taintedText)) foot.push(el('p', { class: 'apl-warn', 'data-code': 'tainted' }, rich(o.taintedText)));
      foot.push(el('div', { class: 'as-acts' }, [
        can.confirm ? ORD.decide(u, 'confirm', t('assistant.ui.order.create'), 'as-btn as-pri', () => ORD.send(u, 'confirm', 'POST', '/confirm', { digest })) : null,
        ORD.button(u, 'change', t('assistant.ui.order.change'), 'as-btn', () => { u.ui = { change: true }; ORD.redraw(); if (m.opts.change) m.opts.change(); }),
        can.delete ? ORD.decide(u, 'drop', t('assistant.ui.order.drop'), 'as-btn', () => remove(u)) : null,
      ]));
      if (!can.confirm) foot.push(el('div', { class: 'apl-note', 'data-tone': 'warn', 'data-not-now': '' }, [el('p', { text: t('assistant.ui.order.not_now') }), el('div', { class: 'as-acts' }, [toSettings()])]));
      if (u.ui.change) foot.push(sm(t('assistant.ui.order.change_text')));
      foot.push(sm(o.expiresAt ? t('assistant.ui.order.nothing_until', { when: P.when(o.expiresAt) }) : t('assistant.ui.order.nothing')));
    }
    return el('section', { class: 'apl awd', 'data-card': '', 'data-order': u.id, 'data-state': u.ui.gone ? 'gone' : String(o.state), tabindex: '-1', 'aria-label': t('assistant.ui.order.new'), 'aria-busy': u.busy ? 'true' : null }, [
      el('div', { class: 'apl-head' }, [el('b', { text: t('assistant.ui.order.new') }), u.ui.gone ? null : orderChip(o)]),
      kv((o.card || []).map((r) => [r.label, rich(r)])),
      o.state === 'draft' && !u.ui.gone ? valuesNode(o) : null,
      el('div', { class: 'apl-foot' }, foot),
    ]);
  }
  /** Deleting an order, throwing a draft away. Gone already counts as done. */
  async function remove(u) {
    const r = await ORD.send(u, 'delete', 'DELETE', '');
    if (!r.ok && r.status !== 404) return;
    u.note = null;
    u.ui = { gone: true };
    ORD.redraw();
    say(t(u.x.state === 'draft' ? 'assistant.ui.order.dropped' : 'assistant.ui.order.deleted'));
    document.dispatchEvent(new CustomEvent('gc:assistant_order', { detail: { id: u.id, state: 'gone' } }));
  }
  /** An order of the list: what it does, since when; pausing, taking over, deleting. */
  function orderCard(m, u) {
    const o = u.x;
    const can = o.can || {};
    const frame = (nodes, state) => el('section', { class: 'awo', 'data-card': '', 'data-order': u.id, 'data-state': state, tabindex: '-1', 'aria-busy': u.busy ? 'true' : null }, [el('div', { class: 'awo-in' }, nodes)]);
    if (u.ui.gone) return frame([sm(t('assistant.ui.order.deleted'))], 'gone');
    const post = (what) => () => ORD.send(u, what, 'POST', '/' + what, {});
    const acts = u.ui.ask ? [
      ORD.decide(u, 'delete', t('assistant.ui.order.delete_sure'), 'as-btn awd-del', () => remove(u)),
      ORD.button(u, 'keep', t('assistant.ui.order.keep'), 'as-btn', () => { u.ui = {}; ORD.redraw(); }),
    ] : [
      can.take ? ORD.decide(u, 'take', t('assistant.ui.order.take'), 'as-btn as-pri', post('take')) : null,
      can.pause ? ORD.decide(u, 'pause', t('assistant.ui.order.pause'), 'as-btn', post('pause')) : null,
      can.resume ? ORD.decide(u, 'resume', t('assistant.ui.order.resume'), 'as-btn', post('resume')) : null,
      can.delete ? ORD.button(u, 'ask', t('assistant.ui.order.delete'), 'as-btn', () => { u.ui = { ask: true }; ORD.redraw(); }) : null,
    ];
    const why = o.state !== 'paused' ? null : (o.pause === 'creator' ? t('assistant.ui.order.pause_creator', { name: byName(o) }) : (o.pause === 'restored' ? t('assistant.ui.order.pause_restored') : null));
    return frame([
      el('div', { class: 'awd-line' }, [el('h3', { class: 'awo-t' }, rich(o.title)), orderChip(o)]),
      some(o.often) ? el('p', { class: 'apl-sm' }, rich(o.often)) : null,
      sm([o.cost === 'none' ? t('assistant.ui.order.free') : '', t('assistant.ui.order.by', { name: byName(o) }), o.lastFiredAt ? t('assistant.ui.order.fired', { when: P.when(o.lastFiredAt) }) : t('assistant.ui.order.fired_never')].filter(Boolean).join(' · ')),
      why ? el('p', { class: 'apl-note', 'data-pause': o.pause, text: why }) : null,
      o.problem && some(o.problem.text) ? el('p', { class: 'apl-note', 'data-tone': 'warn', 'data-problem': o.problem.code || '' }, rich(o.problem.text)) : null,
      ORD.noteNode(u),
      acts.some(Boolean) ? el('div', { class: 'as-acts' }, acts) : null,
    ], String(o.state));
  }
  function drawOrder(m, u) {
    clear(m.host);
    if (u.x && (!u.missing || u.ui.gone)) { m.host.append(m.opts.draft ? draftCard(m, u) : orderCard(m, u)); return; }
    m.host.append(el('section', { class: 'awo', 'data-card': '', 'data-order': u.id, 'data-state': u.missing ? 'missing' : 'loading', tabindex: '-1' }, [sm(t(!u.missing ? 'assistant.ui.loading' : (m.opts.draft ? 'assistant.ui.order.draft_missing' : 'assistant.ui.order.missing')))]));
  }
  const ORD = kind({ path: '/watch/orders/', field: 'order', event: 'gc:assistant_order', draw: drawOrder });

  window.GCAssistantWatch = { observations: OBS, orders: ORD, obsButton, floodNode, rich, onRules };
}());
