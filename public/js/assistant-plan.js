'use strict';

// Plans of the AI assistant (contract docs/feature-ki-assistent-plaene.md): the
// card with steps, buttons and progress — the same component in the sidebar
// (assistant.js) and on the page „Freigaben“ (assistant-approvals.js). The
// server owns a plan and carries it out; here it is only shown and decided.
//
// Rules this file keeps:
//   - Texts of a plan are text nodes. Real values (names, addresses) stand in
//     an element of their own (<bdi class="apl-v">), so that a device name never
//     looks like a sentence of the plan and cannot turn the text around.
//   - A decision is a real click on its button (event.isTrusted) and sends the
//     checksum of exactly the plan the card shows. Buttons of a plan that has
//     just appeared or changed wait a moment (ARM_MS), counted for the card on
//     show, not for the plan: a known plan opened again waits as well. So the
//     second click of a double click never lands on them.
//   - One request per plan at a time.
//   - The command for the step at the computer comes in one answer and stays in the memory of this page: it is in
//     no plan and no storage, and gone once it is used, over or the page is left.
(function () {
  const UI = window.GCAssistantUI;
  const K = window.GCAssistantKit;
  const D = window.GCDialog;
  if (!UI) return;
  const { t, tn, el, clear, call, lang } = UI;
  const ARM_MS = 600;

  // id → { id, plan, missing, busy, note, parts, other, unfolded, armed }
  const known = new Map();
  const mounts = new Set(); // { host, id, opts, ids, sig, seen, armed }
  function entry(id) {
    if (!known.has(id)) known.set(id, { id, plan: null, missing: false, busy: null, note: null, parts: false, other: false, unfolded: new Set(), armed: 0, command: null, curl: false });
    return known.get(id);
  }
  const get = (id) => (known.has(id) ? known.get(id).plan : null);
  const plansOf = () => Array.from(known.values()).map((u) => u.plan).filter(Boolean);
  function live() { mounts.forEach((m) => { if (!m.host.isConnected && m.seen) mounts.delete(m); }); return Array.from(mounts); }
  const shown = (id) => live().some((m) => m.ids.includes(id));

  function when(iso) {
    const d = new Date(iso);
    if (!iso || Number.isNaN(d.getTime())) return '';
    try {
      const time = d.toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' });
      const day = (n) => { const x = new Date(); x.setDate(x.getDate() + n); return x.toDateString(); };
      if (d.toDateString() === day(0)) return t('assistant.ui.today', { time });
      if (d.toDateString() === day(1)) return t('assistant.ui.plan.tomorrow', { time });
      return d.toLocaleString(lang, { dateStyle: 'short', timeStyle: 'short' });
    } catch (_) { return ''; }
  }
  const some = (x) => K.pieces(x).length > 0;
  /** `calm`: a bare count („3-mal“) is no name and stands in the sentence as it is. */
  function rich(x, calm) { return K.pieces(x).map((p) => (p.value && !(calm && /^\d{1,6}$/.test(p.text)) ? el('bdi', { class: 'apl-v', text: p.text }) : document.createTextNode(p.text))); }
  const plain = (x) => K.pieces(x).map((p) => p.text).join('');
  const own = (key, params) => ({ text: t(key, params) }); // a sentence of the page in the form of the plan's texts
  function say(text) { const n = document.getElementById('apv-live') || document.getElementById('as-live'); if (n && text) n.textContent = text; }

  // ══ State ═════════════════════════════════════════════════════════════
  /** Takes a state of a plan; an older one than the shown one changes nothing. */
  function put(plan) {
    if (!plan || !plan.id) return;
    const u = entry(plan.id);
    const old = u.plan;
    const next = K.newerPlan(old, plan);
    u.missing = false;
    if (next !== old) {
      u.plan = next;
      if (u.command && (next.state !== 'waiting_human' || !(next.steps || []).some((s) => s.human && s.human.phase === 'code'))) u.command = null;
      if (old && old.digest !== next.digest) { u.parts = false; u.note = { tone: 'warn', code: 'digest', text: t('assistant.ui.plan.changed') }; }
      if (old && old.state !== next.state) { u.parts = false; u.other = false; }
      if (old && shown(plan.id)) announce(old, next);
      if (!old || old.state !== next.state) expiry(u);
    }
    redraw();
    follow();
    if (next !== old) changed.forEach((fn) => fn(next, old));
  }
  const changed = [];
  /** fn(plan, before) after a plan on this page has another state. */
  const onChange = (fn) => { changed.push(fn); };
  function announce(a, b) {
    if (a.state !== b.state && b.state === 'waiting_human') { say(t('assistant.ui.plan.say_human')); return; }
    if (a.state !== b.state && b.state !== 'running') {
      const r = b.result || {};
      say([plain(r.title) || stateWord(b), plain(r.text)].filter(Boolean).join(' '));
      return;
    }
    const s = (b.steps || []).filter((x) => { const y = (a.steps || []).find((z) => z.n === x.n); return y && y.state !== x.state; }).pop();
    if (s) say(t('assistant.ui.plan.say_step', { n: s.n, title: plain(s.title), state: stepWord(s, b) }));
  }
  /** An open plan is read again when its time is up. */
  function expiry(u) {
    clearTimeout(u.timer);
    const p = u.plan;
    if (!p || p.state !== 'open') return;
    const ms = Date.parse(p.expiresAt) - Date.now();
    if (ms > 0 && ms < 2147000000) u.timer = setTimeout(() => { if (shown(u.id)) refresh(u.id); }, ms + 1500);
  }

  async function refresh(id) {
    const r = await call('GET', '/plans/' + encodeURIComponent(id));
    if (r.ok && r.plan) put(r.plan);
    else if (r.status === 404) { entry(id).missing = true; redraw(); }
    return r;
  }
  /** Reads a plan that is not known yet, and those laid out again from it. */
  async function need(id) {
    const u = entry(id);
    if (!u.plan && !u.missing && !u.asked) { u.asked = true; await refresh(id); u.asked = false; }
    const last = K.chainOf(id, get).pop();
    if (last !== id && !get(last) && !entry(last).missing) await need(last);
  }

  // ══ Live ══════════════════════════════════════════════════════════════
  let es = null;
  let esId = null;
  let poll = null;
  function stop() { if (es) es.close(); es = null; esId = null; clearTimeout(poll); poll = null; }
  /** Listens to the plan that is being carried out, as long as it is on show. */
  function follow() {
    // one that runs first, else one that waits for the person's step
    const mine = plansOf().filter((x) => shown(x.id));
    const p = mine.find((x) => x.state === 'running') || mine.find((x) => x.state === 'waiting_human');
    if (!p || document.hidden) { stop(); return; }
    if (esId === p.id) return;
    stop();
    esId = p.id;
    const src = new EventSource(K.BASE + '/plans/' + encodeURIComponent(p.id) + '/events?after=' + (Number(p.lastSeq) || 0));
    es = src;
    ['created', 'approved', 'step', 'human', 'resume', 'stop', 'undo', 'ended'].forEach((type) => src.addEventListener(type, (e) => {
      if (es !== src) return;
      let d = null;
      try { d = JSON.parse(e.data); } catch (_) { return; }
      if (d && d.plan) put(d.plan);
    }));
    src.onerror = () => {
      if (es !== src || src.readyState !== 2) return; // the browser connects again by itself
      const id = esId;
      es = null;
      const ask = async (wait) => {
        await refresh(id);
        if (esId === id && !es) poll = setTimeout(() => ask(Math.min(wait * 2, 15000)), wait);
      };
      poll = setTimeout(() => ask(2000), 800);
    };
  }
  /** What waits may have been decided elsewhere, and whether it can be approved depends on the other plans. */
  function look() { plansOf().filter((p) => K.isPlanLive(p) && p.id !== esId && shown(p.id)).forEach((p) => refresh(p.id)); }
  let lookTimer = null;
  function lookSoon() { clearTimeout(lookTimer); lookTimer = setTimeout(() => { look(); count(); }, 250); }
  document.addEventListener('gc:assistant_plan', lookSoon);
  document.addEventListener('gc:reconnected', () => { if (live().length) look(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); else { look(); follow(); } });

  // ── The number at „Freigaben“ in the menu ──
  function badge(n) {
    const b = document.getElementById('nav-approvals-badge');
    if (!b || !Number.isInteger(n)) return;
    b.textContent = String(n);
    b.hidden = n < 1;
  }
  async function count() {
    if (!document.getElementById('nav-approvals-badge')) return;
    const r = await call('GET', '/plans?state=open&limit=1');
    if (r.ok && r.counts) badge(r.counts.open);
  }

  // ══ „Bist du es?“ ═════════════════════════════════════════════════════
  // nothing to try again now: too many tries, or nothing that counts (yet) — the server says why and from when on
  const STUCK = { confirm_locked: 1, confirm_unavailable: 1 };
  const AGAIN = { confirm_failed: 1, confirm_expired: 1, confirm_required: 1 };
  /**
   * The fresh confirmation (contract „Erneute Bestätigung“): passkey, else the code of the 2FA app, else the
   * password. o: text, ok (label), begin() → the server's answer with `methods`, run(confirmation) → its answer.
   * → the answer that ended it, null when the person cancelled. A used confirmation is gone: it begins anew.
   */
  function identify(o) {
    let submit = () => {};
    const d = D.dialog({ title: t('assistant.ui.confirm.title'), onEnter: () => submit() });
    d.box.classList.add('as-dlg', 'apl-confirm');
    const how = el('div', { class: 'apl-how' }, [el('p', { class: 'as-mu', role: 'status', text: t('assistant.ui.loading') })]);
    const err = el('p', { class: 'zn-field-error', role: 'alert', hidden: true });
    const ok = el('button', { type: 'button', class: 'btn btn-primary gcd-ok', disabled: true, text: o.ok });
    d.body.append(el('p', { text: o.text }), how, err);
    d.foot.append(el('button', { type: 'button', class: 'btn btn-ghost gcd-cancel', text: t('common.cancel'), on: { click: () => d.close(null) } }), ok);
    let method = null;
    let options = null;
    let input = null;
    let sending = false;
    const fail = (text) => { err.textContent = text; err.hidden = !text; };
    async function begin() {
      ok.disabled = true;
      const r = await o.begin();
      if (!d.overlay.isConnected) return;
      if (!r.ok) { if (STUCK[r.code] || r.status === 0) { clear(how); fail(r.error); } else d.close(r); return; }
      method = K.confirmMethod(r.methods);
      options = r.passkeyOptions || null;
      clear(how);
      input = null;
      // a passkey or 2FA set up less than a day ago does not count here yet
      const waiting = r.methods && r.methods.waiting ? el('p', { class: 'as-mu', 'data-waiting': '', text: t('assistant.ui.confirm.waiting', { when: when(r.methods.waiting) }) }) : null;
      if (method === 'passkey') how.append(el('p', { class: 'as-mu', text: t('assistant.ui.confirm.passkey') }));
      else {
        input = el('input', method === 'totp'
          ? { type: 'text', id: 'apl-ci', class: 'form-input zn-input', inputmode: 'numeric', autocomplete: 'one-time-code', maxLength: 10 }
          : { type: 'password', id: 'apl-ci', class: 'form-input zn-input', autocomplete: 'current-password', maxLength: 256 });
        how.append(el('label', { class: 'form-label', for: 'apl-ci', text: t(method === 'totp' ? 'assistant.ui.confirm.totp' : 'assistant.ui.confirm.password') }), input);
      }
      if (waiting) how.append(waiting);
      ok.disabled = false;
      (input || ok).focus();
    }
    submit = async () => {
      if (sending || ok.disabled) return;
      if (input && !input.value.trim()) { input.focus(); return; }
      sending = true;
      ok.disabled = true;
      fail('');
      let proof = null;
      if (method === 'passkey') {
        const W = window.GCWebAuthn;
        try {
          if (!W || !W.supported()) throw new Error('unsupported');
          proof = { passkey: await W.authenticate(options) };
        } catch (e) { fail(t(W && W.supported() ? (W.isCancel(e) ? 'assistant.ui.confirm.canceled' : 'assistant.ui.confirm.failed') : 'assistant.ui.confirm.unsupported')); }
      } else proof = method === 'totp' ? { code: input.value.replace(/\s+/g, '') } : { password: input.value };
      if (input) input.value = '';
      if (!d.overlay.isConnected) return; // cancelled meanwhile: nothing is sent
      if (proof) {
        const r = await o.run(proof);
        if (STUCK[r.code]) { sending = false; clear(how); fail(r.error); return; }
        if (!AGAIN[r.code]) { d.close(r); return; }
        fail(r.error);
      }
      sending = false;
      await begin();
    };
    ok.addEventListener('click', (e) => { if (e.isTrusted) submit(); });
    begin();
    return d.promise;
  }

  // ══ Deciding ══════════════════════════════════════════════════════════
  const link = (text, href) => el('a', { class: 'as-btn', href, text });
  const planHref = (id) => '/approvals?plan=' + encodeURIComponent(id);
  const toSettings = () => link(t('assistant.ui.plan.open_settings'), '/settings/ki-assistent');
  // refusals with a way out; every other one is the server's sentence alone
  const WAY = {
    other_running: (r) => (r.planId ? link(t('assistant.ui.plan.show_running'), planHref(r.planId)) : null),
    stopped: toSettings, area_off: toSettings, daily_limit: toSettings,
  };
  /** Does this decision need „Bist du es?“ in this login? */
  const mustConfirm = (p, what) => (p.confirm ? !!p.confirm[what] : !!p.needsConfirm);
  /** … although the plan was asked for in this very login: something new is set up. */
  const always = (p) => !!p.confirm && p.confirm.approve && !p.confirm.undo;
  /** The request itself; approving and undoing from another login only after „Bist du es?“. null = cancelled there. */
  async function request(u, what, body) {
    const post = (path, b) => call('POST', '/plans/' + encodeURIComponent(u.id) + '/' + path, b);
    const asks = what === 'approve' || what === 'undo' || what === 'human';
    if (!asks || !mustConfirm(u.plan, what)) {
      const r = await post(what, body);
      if (!asks || r.code !== 'confirm_required') return r;
    }
    const n = u.plan.steps.length;
    return identify({
      text: what === 'human' ? t((u.plan.steps || []).some((s) => s.human && ['android', 'iphone'].includes(s.human.ask)) ? 'assistant.ui.confirm.human_phone' : 'assistant.ui.confirm.human') : what === 'undo' ? t('assistant.ui.confirm.undo') : (body.upTo < n ? t('assistant.ui.confirm.part', { n: body.upTo, all: n }) : tn('assistant.ui.confirm.plan', n)) + (what === 'approve' ? opens(u.plan, body.upTo) || (always(u.plan) ? ' ' + t('assistant.ui.plan.confirm_always') : '') : ''),
      ok: t(what === 'human' ? 'assistant.ui.confirm.ok_human' : what === 'undo' ? 'assistant.ui.confirm.ok_undo' : 'assistant.ui.confirm.ok_plan'),
      begin: () => post('confirm', { digest: body.digest, for: what, upTo: body.upTo }),
      run: (confirmation) => post(what, Object.assign({}, body, { confirmation })),
    });
  }
  /** Which addresses can be reached from the internet after this approval. */
  const opens = (p, upTo) => (p.steps || []).filter((s) => s.publishes && s.n <= upTo && s.state === 'waiting').map((s) => ' ' + t('assistant.ui.confirm.publish', { domain: s.publishes })).join('');
  /** The command is what the person came for: in the middle, not above the edge. The code of a phone is higher than the window: there it is what is needed first. */
  function showCommand(id) {
    const at = '[data-plan="' + CSS.escape(id) + '"] .apl-cmd';
    const c = live().map((m) => m.host.querySelector(at + ' [data-first]') || m.host.querySelector(at)).find(Boolean);
    if (c) c.scrollIntoView({ block: 'center' });
  }
  async function send(u, what, body, opts) {
    if (u.busy) return;
    u.busy = what;
    u.note = null;
    redraw();
    const before = u.plan;
    let r = await request(u, what, body);
    if (what === 'renew' && r && r.code === 'would_replace') { // another plan of the same conversation is waiting
      const ok = await D.confirm({ title: t('assistant.ui.plan.replace_title'), message: t('assistant.ui.plan.replace_text'), okLabel: t('assistant.ui.plan.replace_ok') });
      r = ok ? await request(u, what, { replace: true }) : null;
    }
    u.busy = null;
    if (!r) { redraw(); return; }
    if (r.ok) {
      u.parts = false;
      if (r.command) u.command = r.command;
      if (r.plan) put(r.plan);
      if (what === 'recheck' && r.plan && r.plan.can && r.plan.can.recheck) u.note = { tone: '', code: 'rechecked', text: t('assistant.ui.plan.rechecked', { when: when(new Date().toISOString()) }) };
      redraw();
      if (r.command) showCommand(u.id);
      if (what === 'renew' && r.plan) {
        say(t('assistant.ui.plan.say_new'));
        await refresh(u.id); // it now names the new one
        if (opts && opts.onNew) opts.onNew(r.plan);
      }
      count();
      return;
    }
    if (r.status === 401 || (r.status === 403 && !r.code)) u.note = { tone: 'warn', code: 'session', text: t('assistant.ui.plan.err_session'), act: () => link(t('assistant.ui.login'), '/login') };
    else {
      const g = await refresh(u.id); // the card shows what holds now …
      const moved = g.ok && (u.plan.lastSeq || 0) > (before.lastSeq || 0) && (r.status === 0 || r.code === 'closed' || r.planId === u.id);
      // … and why it did not work — unless the answer got lost (the browser may then send it a second time) or somebody was faster: the card says who
      u.note = moved ? null : { tone: 'warn', code: r.code || String(r.status), text: r.code === 'digest' ? t('assistant.ui.plan.changed') : r.error, act: WAY[r.code] ? () => WAY[r.code](r) : null };
    }
    redraw();
    if (u.note) say(u.note.text);
  }

  // ══ Drawing ═══════════════════════════════════════════════════════════
  function stateWord(p) { const m = K.planMark(p); return m.key ? t('assistant.ui.plan.state.' + m.key) : String(p.state || ''); }
  function stepWord(s, p) { const m = K.stepMark(s, p); return m.key ? t('assistant.ui.plan.step.' + m.key) : String(s.state || ''); }
  const chip = (text, tone) => el('span', { class: 'apl-chip', 'data-tone': tone || '', text });
  const headline = (p) => tn('assistant.ui.plan.title', (p.steps || []).length);
  const MARK = { human: '!', ok: '✓', failed: '✕', attention: '!', rolled_back: '↺', undone: '↺', running: '…' };

  function button(u, key, text, cls, onClick) {
    const b = el('button', { type: 'button', class: 'as-btn' + (cls ? ' ' + cls : ''), 'data-k': key, text });
    b.addEventListener('click', (e) => { if (e.isTrusted && !u.busy && !b.disabled) onClick(e); });
    if (u.busy) b.disabled = true;
    return b;
  }
  /** A button that decides: not before this card has shown it for a moment (`armed` is set for the card being drawn). */
  function decide(u, key, text, cls, onClick) {
    const b = button(u, key, text, cls, onClick);
    const left = u.armed + ARM_MS - Date.now();
    if (left > 0 && !u.busy) { b.disabled = true; setTimeout(() => { b.disabled = false; }, left); } // busy later → drawn anew
    return b;
  }

  function warnNode(w) {
    // a value or a target the assistant picked (`assistant_value`, `target_not_named`) says so in its own words and gets a stripe (app.css)
    return el('li', { class: 'apl-warn', 'data-code': String(w.code || '') }, rich(w));
  }
  function detailNodes(s) {
    const vn = [['before', s.before, t('assistant.ui.plan.before')], ['after', s.after, t('assistant.ui.plan.after')]].filter((x) => some(x[1]))
      .map((x) => el('div', { class: 'apl-' + x[0] }, [el('dt', { text: x[2] }), el('dd', {}, rich(x[1]))]));
    return [
      vn.length ? el('dl', { class: 'apl-vn' }, vn) : null,
      some(s.note) ? el('p', { class: 'apl-sm' }, rich(s.note)) : null,
      (s.warnings || []).length ? el('ul', { class: 'apl-warns' }, s.warnings.map(warnNode)) : null,
    ].filter(Boolean);
  }
  function stepNode(u, s) {
    const p = u.plan;
    const m = K.stepMark(s, p);
    const risk = K.riskMark(s.risk);
    const open = K.stepOpen(p, s);
    let more = null;
    if (!open) {
      const nodes = detailNodes(s);
      if (nodes.length) {
        more = el('details', { class: 'apl-more' }, [el('summary', { 'data-k': 'more' + s.n, text: t('assistant.ui.plan.details') }), el('div', { class: 'apl-body' }, nodes)]);
        more.open = u.unfolded.has(s.n);
        more.addEventListener('toggle', () => { if (more.open) u.unfolded.add(s.n); else u.unfolded.delete(s.n); });
      }
    }
    return el('li', { class: 'apl-step', 'data-n': String(s.n), 'data-state': String(s.state || ''), 'data-quiet': m.key === 'skipped' }, [
      el('span', { class: 'apl-no', 'data-tone': m.tone, 'aria-hidden': 'true', text: MARK[s.state] || String(s.n) }),
      el('div', { class: 'apl-body' }, [
        el('b', { class: 'apl-t' }, [el('span', { class: 'st-sr', text: t('assistant.ui.plan.step_n', { n: s.n }) + ' ' })].concat(rich(s.title))),
        el('div', { class: 'apl-chips' }, [s.du && ['waiting', 'human'].includes(s.state) ? chip(t('assistant.ui.human.you'), 'warn') : null, risk ? chip(t('assistant.ui.plan.risk.' + risk.key), risk.tone) : null, open ? null : chip(stepWord(s, p), m.tone)]),
      ].concat(open ? detailNodes(s) : [
        ...(s.human ? humanNodes(u, s) : []),
        s.state === 'ok' && some(s.after) ? el('p', { class: 'apl-sm' }, rich(s.after)) : null,
        some(s.result) ? el('p', { class: 'apl-sm', 'data-result': '' }, rich(s.result)) : null,
        more,
      ])),
    ]);
  }

  // ── The person's step at the computer ──
  const LIVE_MARK = { done: '✓', run: '…' };
  /** What the command does, in plain words: known before anybody pastes it. */
  function whatNode(u) {
    const d = el('details', { class: 'apl-more' }, [el('summary', { 'data-k': 'what', text: t('assistant.ui.human.what') }), el('ul', { class: 'apl-what' }, ['load', 'enroll', 'account', 'install', 'net'].map((k) => el('li', { text: t('assistant.ui.human.what_' + k) })))]);
    d.open = u.unfolded.has('what');
    d.addEventListener('toggle', () => { if (d.open) u.unfolded.add('what'); else u.unfolded.delete('what'); });
    return d;
  }
  let clock = null;
  /** The minutes left tick on without drawing the card again. */
  function tick() {
    const list = Array.from(document.querySelectorAll('[data-until]'));
    if (!list.length) { clearInterval(clock); clock = null; return; }
    list.forEach((n) => { const left = K.countdown(n.dataset.until); n.textContent = left ? t('assistant.ui.human.left', { left }) : t('assistant.ui.human.over'); });
  }
  function commandNode(u) {
    const c = u.command;
    const line = u.curl ? c.curl : c.wget;
    const left = el('span', { class: 'apl-sm', 'data-until': c.expiresAt, text: t('assistant.ui.human.left', { left: K.countdown(c.expiresAt) || '0:00' }) });
    if (!clock) clock = setInterval(tick, 1000);
    return el('div', { class: 'apl-cmd' }, [
      el('b', { text: t('assistant.ui.human.paste') }),
      el('code', { tabindex: '0', 'data-k': 'command', text: line }),
      el('div', { class: 'as-acts' }, [button(u, 'copy', t('assistant.ui.copy'), 'as-pri', (e) => UI.copy(line, e.currentTarget)), left]),
      button(u, 'tool', t(u.curl ? 'assistant.ui.human.with_wget' : 'assistant.ui.human.with_curl'), 'asp-link', () => { u.curl = !u.curl; redraw(); }),
    ]);
  }
  /** Opens the app on this device. The code of somebody else would replace what is set up here: asked before, never by a mere tap. */
  async function openHere(c) {
    if (!c.owner.self && !(await D.confirm({ title: t('assistant.ui.human.phone_here_title'), message: t('assistant.ui.human.phone_here_text', { name: c.owner.name }), okLabel: t('assistant.ui.human.phone_here_ok'), danger: true }))) return;
    clickLink({ href: c.link });
  }
  /**
   * The code of a phone. The own one: on a phone the way without scanning comes first. Somebody else's: to scan, then to send;
   * opening it here stands below, for the case that it is their phone all the same.
   */
  function phoneNode(u) {
    const c = u.command;
    const app = c.kind === 'app';
    const self = c.owner.self;
    const sm = (text) => el('p', { class: 'apl-sm', text });
    const left = el('span', { class: 'apl-sm', 'data-until': c.expiresAt, text: t('assistant.ui.human.left', { left: K.countdown(c.expiresAt) || '0:00' }) });
    if (!clock) clock = setInterval(tick, 1000);
    const touch = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
    const first = touch ? 'as-pri' : '';
    const scan = [el('b', { text: t(app ? 'assistant.ui.human.phone_scan' : 'assistant.ui.human.iphone_scan') }), /^data:image\/png;base64,/.test(c.qr) ? el('img', { class: 'apl-qr', src: c.qr, width: '200', height: '200', alt: t('assistant.ui.human.phone_qr') }) : null];
    const acts = (...nodes) => el('div', { class: 'as-acts' }, nodes);
    const open = app && /^gatecontrol:\/\/enroll\?/.test(c.link) ? button(u, 'open', t('assistant.ui.human.phone_open'), self ? first : 'asp-link', () => openHere(c)) : null;
    const copy = app ? button(u, 'copylink', t('assistant.ui.human.phone_link'), self ? '' : first, (e) => UI.copy(c.link, e.currentTarget)) : null;
    const type = app ? [sm(t('assistant.ui.human.phone_code')), el('code', { tabindex: '0', 'data-k': 'command', text: c.code }), acts(button(u, 'copy', t('assistant.ui.copy'), '', (e) => UI.copy(c.code, e.currentTarget)))] : [];
    const file = app ? null : button(u, 'file', t('assistant.ui.human.iphone_file'), self ? first : 'asp-link', () => save(c.file));
    const hand = sm(t('assistant.ui.human.phone_hand'));
    let nodes;
    if (self) {
      const here = [el('p', { text: t('assistant.ui.human.phone_same') }), acts(app ? open : file), sm(t(app ? 'assistant.ui.human.phone_replaces' : 'assistant.ui.human.iphone_adds'))].concat(app ? [acts(copy)] : [], type);
      nodes = (touch ? here.concat(scan) : scan.concat(here)).concat(left);
    } else {
      nodes = scan.concat(app ? [sm(t('assistant.ui.human.phone_send', { name: c.owner.name })), acts(copy)] : [], type, left, hand,
        sm(t(app ? 'assistant.ui.human.phone_theirs' : 'assistant.ui.human.iphone_theirs', { name: c.owner.name })), app ? open : file, app ? [] : sm(t('assistant.ui.human.iphone_adds')));
    }
    // the QR code, or on the own phone the way without scanning (showCommand)
    const need = self && touch ? (open || file) : scan[1];
    if (need) need.dataset.first = '1';
    return el('div', { class: 'apl-cmd', 'data-code': c.kind, 'data-self': self ? '1' : '0' }, nodes);
  }
  /** Follows a link that stands nowhere in the page. */
  function clickLink(attrs) {
    const a = el('a', attrs);
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
  /** A file out of the memory of this page: it is stored nowhere on the server. */
  function save(file) {
    const url = URL.createObjectURL(new Blob([file.text], { type: 'application/octet-stream' }));
    clickLink({ href: url, download: file.name });
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
  function humanNodes(u, s) {
    const p = u.plan;
    const h = s.human;
    const kind = ['android', 'iphone'].includes(h.ask) ? h.ask : null;
    const can = !!(p.can && p.can.human);
    const ask = (key, text, cls) => decide(u, key, text, cls, () => send(u, 'human', { digest: p.digest }));
    const out = [];
    if (h.yours === false && !['redeemed', 'vpn'].includes(h.phase)) out.push(el('p', { 'data-other': '1', text: t(kind ? 'assistant.ui.human.phone_other' : 'assistant.ui.human.other', { name: (p.decision && p.decision.by) || '–' }) }));
    else if (h.phase === 'idle') out.push(el('p', { text: t(kind === 'iphone' ? 'assistant.ui.human.iphone_turn' : kind ? 'assistant.ui.human.phone_turn' : 'assistant.ui.human.turn') }), can ? el('div', { class: 'as-acts' }, [ask('human', t(kind ? 'assistant.ui.human.phone_show' : 'assistant.ui.human.show'), 'as-pri')]) : null, el('p', { class: 'apl-sm', text: t(kind === 'iphone' ? 'assistant.ui.human.iphone_then' : 'assistant.ui.human.then') }));
    else if (h.phase === 'expired') out.push(el('div', { class: 'apl-note', 'data-tone': 'warn' }, [el('b', { text: t('assistant.ui.human.expired') }), el('p', { text: t('assistant.ui.human.expired_text') })]), can ? el('div', { class: 'as-acts' }, [ask('human', t('assistant.ui.human.again'), 'as-pri')]) : null);
    else if (h.phase === 'code') {
      if (u.command && kind) out.push(phoneNode(u));
      else if (u.command) out.push(commandNode(u), whatNode(u));
      else out.push(el('p', { text: t(kind ? 'assistant.ui.human.phone_elsewhere' : 'assistant.ui.human.elsewhere') }), can ? el('div', { class: 'as-acts' }, [ask('human', t('assistant.ui.human.again'), '')]) : null);
    }
    if (h.phase !== 'idle') out.push(el('ol', { class: 'apl-live' }, (h.live || []).map((x) => el('li', { 'data-state': String(x.state) }, [el('i', { 'aria-hidden': 'true', text: LIVE_MARK[x.state] || '·' }), el('span', { text: String(x.text || '') })]))));
    if (h.hint) out.push(el('div', { class: 'apl-note', 'data-tone': 'warn', 'data-hint': h.hint.code }, [el('b', { text: h.hint.title || '' }), h.hint.text ? el('p', { text: h.hint.text }) : null, h.hint.code === 'conflict' && pageOf(s) ? el('div', { class: 'as-acts' }, [link(t('assistant.ui.plan.to_remote'), pageOf(s))]) : null]));
    return [el('div', { class: 'apl-human', 'data-phase': String(h.phase) }, out)];
  }
  /** The page of the plugin a step belongs to, by the name of its action. */
  const pageOf = (s) => K.pluginHref(s.page || '/plugins/' + String(s.action || '').split('.')[0]);

  const NOTE_TONE = { done: 'good', partly: 'good', undone: 'good', failed: 'crit', changed: 'crit', attention: 'crit', interrupted: 'warn' };
  const ENDED_TEXT = { rejected: 'assistant.ui.plan.nothing', expired: 'assistant.ui.plan.expired_text', replaced: 'assistant.ui.plan.replaced_text' };
  const decided = (p) => (p.decision ? t(p.decision.kind === 'rejected' ? 'assistant.ui.plan.rejected_by' : 'assistant.ui.plan.approved_by', { name: p.decision.by || '–', when: when(p.decision.at) }) : '');
  /** What approving up to step n is called. */
  function upToText(go, n) {
    if (go.from === 1) return n === 1 ? t('assistant.ui.plan.only_one') : t('assistant.ui.plan.only_to', { to: n });
    return n === go.from ? t('assistant.ui.plan.also_one', { n }) : t('assistant.ui.plan.also_to', { from: go.from, to: n });
  }

  /** How it ended: what holds now, who decided, what helps, where it goes on. */
  function endNodes(p, opts) {
    const r = p.result || {};
    const by = decided(p);
    const text = some(r.text) ? r.text : (!some(r.title) && ENDED_TEXT[p.state] ? own(ENDED_TEXT[p.state]) : null);
    const next = p.replacedBy || (opts.chain ? null : p.renewedAs);
    return [
      el('div', { class: 'apl-note', 'data-tone': K.unconfirmed(p) && NOTE_TONE[r.code] === 'good' ? '' : (NOTE_TONE[r.code] || ''), 'data-end': r.code || p.state }, [
        some(r.title) ? el('b', {}, rich(r.title)) : null,
        text ? el('p', {}, rich(text)) : null,
        by ? el('p', { class: 'apl-sm', text: by }) : null,
      ]),
      some(r.help) ? el('p', {}, [el('b', { text: t('assistant.ui.plan.helps') + ' ' })].concat(rich(r.help))) : null,
      next ? el('div', { class: 'as-acts' }, [link(t('assistant.ui.plan.show_new'), planHref(next))]) : null,
    ];
  }
  // a step that is done but not confirmed (`open`) → the page that helps
  const OPEN_AT = { host_port: ['assistant.ui.plan.port_change', '/routes'], host_dns: ['assistant.ui.plan.dns_entry', '/certificates'], host_dns_port: ['assistant.ui.plan.dns_entry', '/certificates'] };
  /** The address a step made, and what helps while something is not confirmed. */
  function openWays(u, p) {
    const steps = p.steps || [];
    const nodes = steps.map((s) => K.madeHref(s.link)).filter(Boolean).map((href) => el('a', { class: 'as-btn as-pri', href, target: '_blank', rel: 'noopener noreferrer', 'data-k': 'link', text: t('assistant.ui.plan.open_link', { host: new URL(href).hostname }) }));
    steps.forEach((s) => { const page = s.page && K.pluginHref(s.page); if (page) nodes.push(el('a', { class: 'as-btn', href: page, 'data-k': 'page', text: t('assistant.ui.plan.to_remote') })); });
    if (p.can && p.can.recheck) nodes.push(button(u, 'recheck', t('assistant.ui.plan.recheck'), 'as-pri', () => send(u, 'recheck', {})));
    steps.forEach((s) => { const w = s.open && Object.prototype.hasOwnProperty.call(OPEN_AT, s.open) ? OPEN_AT[s.open] : null; if (w) nodes.push(link(t(w[0]), w[1])); });
    return nodes.length ? [el('div', { class: 'as-acts' }, nodes)] : [];
  }
  /** Below the last step: what holds now and what can be done. */
  function foot(u, opts) {
    const p = u.plan;
    const can = p.can || {};
    const sm = (text) => el('p', { class: 'apl-sm', text });
    const out = [];
    if (u.note) out.push(el('div', { class: 'apl-note', 'data-tone': u.note.tone, 'data-note': u.note.code || '' }, [el('p', { text: u.note.text }), u.note.act ? el('div', { class: 'as-acts' }, [u.note.act()]) : null]));

    if (p.state === 'running') {
      if (can.stop || p.stopRequested) {
        const b = button(u, 'stop', t(p.stopRequested ? 'assistant.ui.plan.stopping' : 'assistant.ui.plan.stop'), '', () => send(u, 'stop', {}));
        if (p.stopRequested) b.disabled = true;
        out.push(el('div', { class: 'as-acts' }, [b]));
      }
      if (p.phase !== 'undo' && p.decision) out.push(sm(t('assistant.ui.plan.running_by', { name: p.decision.by || '–', when: when(p.decision.at) })));
      out.push(sm(t('assistant.ui.plan.runs_on')));
      return out;
    }
    if (p.state === 'waiting_human') {
      if (p.decision) out.push(sm(decided(p)));
      if (can.finish) out.push(el('div', { class: 'as-acts' }, [decide(u, 'finish', t('assistant.ui.human.finish'), '', () => send(u, 'finish', {}))]));
      out.push(sm(t('assistant.ui.human.until', { when: when(p.waitUntil) })));
      if (p.confirm && p.confirm.human && can.human) out.push(sm(t('assistant.ui.human.confirm_hint')));
      return out;
    }
    if (p.state !== 'open') out.push(...endNodes(p, opts));

    const go = K.approvals(p);
    if (go && p.tainted) out.push(el('p', { class: 'apl-warn', 'data-code': 'tainted', text: t('assistant.plan.tainted') }));
    if (u.other) {
      out.push(el('b', { text: t('assistant.ui.plan.other_title') }), sm(t('assistant.ui.plan.other_text')),
        el('div', { class: 'as-acts' }, [button(u, 'back', t('assistant.ui.plan.back'), '', () => { u.other = false; redraw(); })]));
      return out;
    }

    const acts = [];
    const digest = p.digest; // of the plan drawn here, whatever comes in later
    const approve = (key, n, cls) => decide(u, key, go.from === 1 && n === go.all ? t('assistant.ui.plan.go') : upToText(go, n), cls, () => send(u, 'approve', { digest, upTo: n }));
    if (go) {
      acts.push(approve('go', go.all, 'as-pri'));
      if (go.parts.length === 1) acts.push(approve('part', go.parts[0], ''));
      if (go.parts.length > 1) {
        const b = button(u, 'parts', t('assistant.ui.plan.parts'), '', () => { u.parts = !u.parts; redraw(); });
        b.setAttribute('aria-expanded', u.parts ? 'true' : 'false');
        acts.push(b);
      }
    }
    if (opts.edit && opts.edit(p)) acts.push(button(u, 'edit', t('assistant.ui.plan.edit'), '', () => opts.edit(p, true)));
    if (can.reject) acts.push(decide(u, 'reject', t('assistant.ui.plan.reject'), '', () => send(u, 'reject', {})));
    out.push(...openWays(u, p));
    if (can.undo) acts.push(decide(u, 'undo', t('assistant.ui.plan.undo'), '', () => send(u, 'undo', { digest })));
    if (can.renew) acts.push(decide(u, 'renew', t(p.state === 'failed' ? 'assistant.ui.plan.renew_failed' : 'assistant.ui.plan.renew'), '', () => send(u, 'renew', {}, opts)));
    if (opts.other && opts.other(p) && (p.state === 'open' || (p.state === 'rejected' && !p.renewedAs))) {
      acts.push(button(u, 'other', t('assistant.ui.plan.other'), '', () => { u.other = opts.stay !== false; redraw(); opts.other(p, true); }));
    }
    if (acts.length) out.push(el('div', { class: 'as-acts' }, acts));
    if (u.parts && go && go.parts.length > 1) out.push(el('div', { class: 'as-acts apl-parts', role: 'group', 'aria-label': t('assistant.ui.plan.parts') }, go.parts.map((n) => approve('part' + n, n, ''))));
    if (go && always(p)) out.push(sm(t('assistant.ui.plan.confirm_always')));
    else if ((go && mustConfirm(p, 'approve')) || (can.undo && mustConfirm(p, 'undo'))) out.push(sm(t('assistant.ui.plan.confirm_hint') + (p.trigger === 'watch' ? ' ' + t('assistant.ui.watch.confirm_hint') : '')));
    if (p.trigger === 'watch' && p.state === 'rejected' && byAssistant(p)) out.push(sm(t('assistant.ui.watch.reject_hint')));
    if (p.state === 'open') out.push(sm((go ? '' : t('assistant.ui.plan.not_now') + ' ') + t('assistant.ui.plan.valid', { when: when(p.expiresAt) })));
    else if (go) out.push(sm(t('assistant.ui.plan.rest_valid', { when: when(p.expiresAt) })));
    if (can.undo) out.push(sm(t('assistant.ui.plan.undo_hint')));
    return out;
  }

  // laid out by the assistant itself (docs/feature-ki-assistent-beobachten.md): nobody asked for it
  const byAssistant = (p) => !!(p.requestedBy && p.requestedBy.assistant);
  /** Why it was laid out, and the way to its observation (which may be gone by now) — not inside that observation. */
  function originNode(p, opts) {
    if (!p.origin || opts.inside) return null;
    return el('div', { class: 'apl-origin' }, [some(p.origin.text) ? el('p', {}, rich(p.origin.text)) : null,
      p.origin.observationId ? el('p', {}, [el('a', { class: 'asp-link', href: '/approvals?observation=' + encodeURIComponent(p.origin.observationId), text: t('assistant.ui.watch.to_observation') })]) : null]);
  }
  function askedBy(p) { return byAssistant(p) ? t('assistant.ui.watch.proposed_by', { when: when(p.createdAt) }) : t('assistant.ui.plan.asked_by', { name: (p.requestedBy && p.requestedBy.name) || '–', when: when(p.createdAt) }); }
  function metaText(p) {
    const r = K.riskMark(p.risk);
    return [r ? t('assistant.ui.plan.risk.' + r.key) : '', askedBy(p)].filter(Boolean).join(' · ');
  }
  function card(m, id) {
    const opts = m.opts;
    const u = entry(id);
    const p = u.plan;
    if (!p) return el('section', { class: 'apl', 'data-plan': id, tabindex: '-1' }, [el('p', { class: 'apl-foot apl-sm', text: t(u.missing ? 'assistant.ui.plan.missing' : 'assistant.ui.loading') })]);
    const shows = JSON.stringify([p.digest, p.state, p.can, u.other]);
    const was = m.armed.get(id);
    if (!was || was.shows !== shows) m.armed.set(id, { shows, at: Date.now() });
    u.armed = m.armed.get(id).at;
    return el('section', { class: 'apl', 'data-plan': id, 'data-state': String(p.state), 'aria-busy': u.busy ? 'true' : null, 'aria-label': headline(p) + ', ' + stateWord(p), tabindex: '-1' }, [
      el('div', { class: 'apl-head' }, [el('b', { text: headline(p) }), chip(stateWord(p), K.planMark(p).tone)]),
      opts.meta ? el('p', { class: 'apl-meta', text: metaText(p) }) : null,
      originNode(p, opts),
      el('ol', { class: 'apl-steps' }, (p.steps || []).map((s) => stepNode(u, s))),
      el('div', { class: 'apl-foot' }, foot(u, opts)),
    ]);
  }

  // ══ In the page ═══════════════════════════════════════════════════════
  function fill(m) {
    m.ids = m.opts.chain ? K.chainOf(m.id, get) : [m.id];
    // the same picture stays as it is: a click that has begun is not lost, a selected text stays selected
    const sig = JSON.stringify(m.ids.map((id) => { const u = entry(id); return [id, u.plan, u.missing, u.busy, u.note && u.note.text, u.parts, u.other, u.curl, u.command && u.command.wget, !!(m.opts.edit && u.plan && m.opts.edit(u.plan))]; }));
    if (sig === m.sig) return;
    m.sig = sig;
    const a = document.activeElement;
    const from = m.host.contains(a) ? a.closest('[data-plan]') : null;
    // what had the focus before the buttons were locked for a request gets it back afterwards
    if (from && a.dataset.k) m.focus = a.dataset.k;
    const draw = () => {
      clear(m.host);
      m.ids.forEach((id) => m.host.appendChild(card(m, id)));
      if (!from) return;
      const c = Array.from(m.host.querySelectorAll('[data-plan]')).find((n) => n.dataset.plan === from.dataset.plan);
      if (!c) return;
      const b = Array.from(c.querySelectorAll('[data-k]')).find((n) => n.dataset.k === m.focus && !n.disabled);
      (b || c).focus({ preventScroll: true });
      if (!m.ids.some((id) => entry(id).busy)) m.focus = null;
    };
    if (m.opts.around) m.opts.around(draw); else draw();
    m.seen = m.seen || m.host.isConnected;
  }
  function redraw() { live().forEach(fill); }

  /**
   * Shows a plan in `host` and keeps it up to date. opts: chain (also the plans laid out again from it),
   * meta (who asked, when), other(plan, go) („Anders, bitte …“: is it possible? / do it), stay (false: the
   * question is asked in the sidebar, the card stays as it is), onNew(plan), around(draw), inside (it stands in its
   * observation: that is not named again), edit(plan, go) („Angaben ändern“ of a card: is it possible? / do it).
   */
  function mount(host, id, opts) {
    const m = { host, id, opts: opts || {}, ids: [id], sig: null, seen: false, focus: null, armed: new Map() };
    mounts.add(m);
    fill(m);
  }
  /** After the hosts have come into the page. */
  function settle() { mounts.forEach((m) => { if (m.host.isConnected) m.seen = true; }); follow(); }

  window.GCAssistantPlans = { mount, settle, need, put, refresh, get, badge, when, askedBy, rich, stateWord, chip, identify, onChange, redraw };
}());
