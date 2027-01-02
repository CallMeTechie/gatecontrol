'use strict';

// Access for Claude Code on one computer (/settings/mcp/computers/<id>, templates/aurora/pages/claude-code.njk, docs/feature-mcp.md
// „Oberfläche“): connect, what Claude may do, the log, stop everything. And one request (/settings/mcp/requests/<id>): what is going to
// change, confirm or refuse, what became of it. Everything comes from /api/v1/mcp and stands here
// as text only. Also access for a while (/settings/mcp/access/<n>/start, …/changes): switching it on, and what it left. And Claude in the cloud (/settings/mcp/cloud). The server decides what needs „Bist du es?“ (confirm_required), this page only asks then.
(function () {
  const box = document.getElementById('clc');
  const D = window.GCDialog;
  if (!box || !D || !(box.dataset.peerId || box.dataset.request || box.dataset.access || box.dataset.cloud)) return;
  const el = D.el;
  const body = document.getElementById('clc-body');
  const peerId = Number(box.dataset.peerId);
  const computer = box.dataset.peerName;
  const AGENT = 'https://github.com/CallMeTechie/gatecontrol-linux-agent/releases/latest';
  const COMMAND = 'claude mcp add --scope user gatecontrol -- gatecontrol-agent mcp';
  const ACCOUNT_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
  let L = {};
  try { L = JSON.parse(document.getElementById('clc-i18n').textContent) || {}; } catch (_) { L = {}; }
  const T = (k, p) => Object.keys(p || {}).reduce((s, x) => s.split(`{{${x}}}`).join(String(p[x])), L[k] || k);
  const lang = document.documentElement.lang || undefined;
  const when = (iso, zone) => new Date(iso).toLocaleString(lang, { dateStyle: 'medium', timeStyle: 'short', ...(zone ? { timeZone: zone } : {}) });
  const say = (text) => { document.getElementById('clc-live').textContent = text; };
  function ago(iso) {
    const min = Math.round((Date.now() - Date.parse(iso)) / 60000);
    if (min < 1) return T('mcp.ui.now');
    const f = new Intl.RelativeTimeFormat(lang, { numeric: 'always' });
    if (min < 60) return f.format(-min, 'minute');
    return min < 1440 ? f.format(-Math.round(min / 60), 'hour') : f.format(-Math.round(min / 1440), 'day');
  }

  function icon(...paths) {
    const ns = 'http://www.w3.org/2000/svg';
    const s = document.createElementNS(ns, 'svg');
    [['viewBox', '0 0 24 24'], ['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '2'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round'], ['aria-hidden', 'true']].forEach((a) => s.setAttribute(a[0], a[1]));
    paths.forEach((d) => { const p = document.createElementNS(ns, 'path'); p.setAttribute('d', d); s.append(p); });
    return s;
  }
  const IC = { cloud: ['M7 18a4.500 4.500 0 0 1-.5-9 6 6 0 0 1 11.500 1.500A3.800 3.800 0 0 1 17.500 18z'], save: ['M5 4h11l3 3v13H5z', 'M8 4v5h7V4', 'M8 20v-6h8v6'], log: ['M4 6h16M4 12h16M4 18h10'], back: ['M19 12H5M11 6l-6 6 6 6'], info: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M12 11v5M12 8h.01'], stop: ['M7 7h10v10H7z'], copy: ['M9 9h11v11H9z', 'M5 15H4V4h11v1'], wait: ['M20 11a8 8 0 1 0-2 6', 'M20 5v6h-6'], ok: ['m5 12 5 5 9-10'], warn: ['M12 4 2.5 20h19L12 4z', 'M12 10v4M12 17h.01'], lock: ['M6 11h12v9H6z', 'M9 11V8a3 3 0 0 1 6 0v3'], web: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18'], device: ['M4 5h16v11H4z', 'M9 20h6M12 16v4'], clock: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M12 7v5l3 2'],
    activity: ['M2 12s3.600-7 10-7 10 7 10 7-3.600 7-10 7S2 12 2 12z', 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z'], home: ['m4 11 8-7 8 7', 'M6 10v10h12V10'], traffic: ['M7 20V10M12 20V4M17 20v-7'], notices: ['M18 9a6 6 0 1 0-12 0c0 6-2 7-2 7h16s-2-1-2-7', 'M10 20h4'], plugins: ['M6 3h9l4 4v14H6z', 'M9 12h7M9 16h7'], ai: ['M12 3v4M12 17v4M3 12h4M17 12h4', 'M12 9l3 3-3 3-3-3z'] };
  const button = (label, ic, fn, cls = '') => el('button', { type: 'button', class: `btn ${cls}`.trim(), on: { click: fn } }, [ic ? icon(...IC[ic]) : null, label]);
  const link = (label, href, cls = 'btn btn-primary') => el('a', { class: cls, href, text: label });
  const card = (...kids) => el('section', { class: 'clc-card' }, kids);
  const two = (title, sub, ...right) => el('div', { class: 'clc-row' }, [el('div', { class: 'clc-text' }, [title, sub ? el('p', { class: 'clc-muted', text: sub }) : null]), ...right]);
  const h = (text, dot) => el('h3', { class: 'clc-title' }, [dot ? el('span', { class: `clc-dot ${dot}`, 'aria-hidden': 'true' }) : null, text]);
  const note = (text, kind = '', ...kids) => el('div', { class: `clc-note ${kind}`.trim(), role: kind ? 'alert' : null }, [icon(...IC.info), el('span', { text }), ...kids]);

  // ─── Requests ───

  async function call(method, path, data, ms = null) {
    let res;
    let j = null;
    try {
      res = await fetch(path.startsWith('/api/') ? path : `/api/v1/mcp${path}`, { method, ...(ms ? { signal: AbortSignal.timeout(ms) } : {}), headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-CSRF-Token': window.GC.csrfToken }, body: data === undefined ? undefined : JSON.stringify(data) });
      j = await res.json();
    } catch (_) { j = null; }
    if (j && j.ok) return j;
    if (res && res.status === 401) window.location.assign(box.dataset.request ? `/login?returnTo=${encodeURIComponent(window.location.pathname)}` : '/login'); // and back to this page
    const e = new Error((j && j.error) || T('mcp.ui.err'));
    e.code = j && j.code;
    e.more = j || {};
    e.silent = !j; // no answer from GateControl at all
    throw e;
  }
  /** Sends it; wants the server to know who it is, it asks with passkey or code and sends exactly the same again. */
  async function confirmed(method, path, confirmPath, data, text) {
    try { return await call(method, path, data); } catch (e) { if (e.code !== 'confirm_required') throw e; }
    return window.GCConfirm.run({
      text,
      begin: async () => { const r = await call('POST', confirmPath, data); return { methods: { passkey: r.methods.passkey, totp: r.methods.totp }, passkeyOptions: r.passkeyOptions }; },
      finish: (confirmation) => call(method, path, { ...data, confirmation }),
    });
  }
  const failed = (e) => D.alert({ danger: true, message: e.message });

  /** With the passkey at once: pressing the button is the decision, no second dialog. Everything else through the shared one. → null: not done */
  async function decide(factor, begin, finish, text) {
    const W = window.GCWebAuthn;
    if (factor && factor.method === 'passkey' && W && W.supported()) {
      const b = await begin();
      if (b.methods.passkey && b.passkeyOptions && (!b.passkeyOptions.rpId || b.passkeyOptions.rpId === window.location.hostname)) {
        let passkey;
        try { passkey = await W.authenticate(b.passkeyOptions); } catch (e) { if (W.isCancel(e)) return null; throw new Error(D.t('confirm.err.failed')); }
        return finish({ passkey });
      }
    }
    return window.GCConfirm.run({ text, begin: async () => { const b = await begin(); return { methods: { passkey: b.methods.passkey, totp: b.methods.totp }, passkeyOptions: b.passkeyOptions }; }, finish });
  }
  /** One press at a time; what goes wrong is said. */
  async function once(fn) {
    const all = [...body.querySelectorAll('button')].filter((b) => !b.disabled);
    all.forEach((b) => { b.disabled = true; });
    try { return await fn(); } catch (x) { await failed(x); return null; } finally { all.forEach((b) => { b.disabled = false; }); }
  }

  // ─── For a while ───

  const HOURS = 120 * 60; // from here on in hours
  const left = (s) => (s >= HOURS ? T('mcp.ui.hours', { n: Math.round(s / 3600) }) : Math.ceil(s / 60) <= 1 ? T('mcp.ui.minute') : T('mcp.ui.minutes', { n: Math.ceil(s / 60) }));
  /** „15:02“, with the day when it is another one */
  function timeOf(ms) {
    const d = new Date(ms);
    const time = d.toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' });
    return d.toDateString() === new Date().toDateString() ? T('mcp.ui.at', { time }) : T('mcp.ui.at_day', { time, day: d.toLocaleDateString(lang, { weekday: 'long' }) });
  }
  const bold = (text) => text.split(/\*\*(.+?)\*\*/).map((t, i) => (i % 2 ? el('b', { text: t }) : t));
  /** „Wie lange?“; choice: { minutes }, kept while the page draws itself anew. far: may it be longer than an hour? */
  function howLong(choice, key, far = true) {
    const end = el('p', { class: 'clc-muted' });
    const tell = () => end.replaceChildren(...bold(T(key, { time: timeOf(Date.now() + choice.minutes * 60000) })));
    const all = [15, 60, 480, 1440].map((m) => el('button', { type: 'button', 'aria-pressed': m === choice.minutes ? 'true' : 'false', text: T(`mcp.ui.long.${m}`), on: { click: (e) => { choice.minutes = m; all.forEach((b) => b.setAttribute('aria-pressed', b === e.currentTarget ? 'true' : 'false')); tell(); } } }));
    if (!far) all.slice(2).forEach((b) => { b.disabled = true; });
    tell();
    return card(h(T('mcp.ui.how_long')), el('div', { class: 'clc-seg wide', role: 'group', 'aria-label': T('mcp.ui.how_long') }, all), end, far ? null : el('p', { class: 'clc-muted', text: T('mcp.ui.no_device') }));
  }
  const factsOf = (rows) => el('section', { class: 'clc-card' }, [el('dl', { class: 'clc-facts' }, rows.map(([a, b]) => el('div', {}, [el('dt', { text: a }), el('dd', { text: b })])))]);
  const what = (ic, title) => el('div', { class: 'clc-what' }, [el('span', { class: 'clc-ic small', 'aria-hidden': 'true' }, [icon(...ic)]), el('h3', { text: title })]);
  const kindOf = (kind) => IC[kind === 'requests' ? 'web' : kind] || IC.info;

  /** A sentence of GateControl: { key, params }; `word` in it is one of ours as well. */
  const phrase = (x) => (x ? (x.params && x.params.word ? L[x.params.word] || '' : T(x.key, x.params)) : '');

  // ─── One request ───

  const LIVE = ['approved', 'running'];
  const iconOf = (fn) => el('span', { class: 'clc-ic small', 'aria-hidden': 'true' }, [icon(...(/^(?:routes|network)\./.test(fn) ? IC.web : /^backups\./.test(fn) ? IC.save : IC.device))]);

  /** A name Claude gave a device in the last days never stands alone. */
  function valueOf(p) {
    const old = p.was ? el('span', { class: 'clc-was', text: T('mcp.ui.renamed_by_claude', { was: p.was, when: new Date(p.since).toLocaleDateString(lang, { day: 'numeric', month: 'long' }) }) }) : null;
    return [p.rest ? `${p.value}, ${p.rest}` : p.value, old].filter(Boolean);
  }
  /** Days of the week (1 is Monday) and lists of our words, in the language of the page: „Mo–Fr, So“, „Werbung, Glücksspiel“ */
  function spelled(p) {
    const day = (d) => new Date(Date.UTC(2024, 0, Number(d))).toLocaleDateString(lang, { weekday: 'short', timeZone: 'UTC' }); // 1 January 2024 was a Monday
    const runs = [];
    (p.days ? p.days.split(',').map(Number) : []).forEach((d) => { const r = runs[runs.length - 1]; if (r && r[1] === d - 1) r[1] = d; else runs.push([d, d]); });
    return { ...p, ...(p.days ? { days: runs.map(([a, b]) => (a === b ? day(a) : `${day(a)}${b === a + 1 ? ', ' : '–'}${day(b)}`)).join(', ') } : {}), ...(p.what ? { what: p.what.split(',').map((x) => T(`mcp.word.what_${x}`)).join(', ') } : {}) };
  }
  /** A sentence of GateControl with its first words in bold: **…** */
  const rich = (x) => phrase(x).split(/\*\*(.+?)\*\*/).map((t, i) => (i % 2 ? el('b', { text: t }) : t));
  const linesOf = (lines) => lines.map((l) => el('div', {}, [el('dt', { text: T(l.key) }), el('dd', { class: l.kind === 'warn' ? 'clc-red' : null, }, l.params.word ? [T(l.params.word, { ...spelled(l.params), ...(l.params.at ? { when: when(l.params.at, l.params.zone) } : {}) })] : valueOf(l.params))]));
  function stepCard(s, many, warn = true) {
    const rows = linesOf(s.texts.lines);
    return [
      el('div', { class: 'clc-what' }, [iconOf(s.function), el('h3', { text: phrase(s.texts.title) })]),
      el('section', { class: 'clc-card' }, [el('dl', { class: 'clc-facts' }, rows), many && s.state !== 'waiting' ? el('p', { class: 'clc-muted', text: T(`mcp.ui.did_step.${s.state}`) }) : null]),
      ...(warn ? s.texts.warnings : []).map((x) => el('div', { class: 'clc-note warn' }, [icon(...IC.warn), el('span', {}, rich(x))])),
    ];
  }

  function request(id) {
    let r = null;
    let factor = null;
    let timer = null;
    const get = async (ms) => { r = (await call('GET', `/requests/${id}`, undefined, ms)).request; if (r.trial && r.trial.until) clock = { at: performance.now(), left: r.trial.secondsLeft }; };
    const later = (fn, ms) => { clearTimeout(timer); timer = setTimeout(fn, ms); };

    const choice = { minutes: 60 };
    const approve = () => {
      const data = { digest: r.digest, ...(r.forAWhile ? { minutes: choice.minutes } : {}) };
      return decide(factor, () => call('POST', `/requests/${id}/confirm`, data), (confirmation) => call('POST', `/requests/${id}/approve`, { ...data, confirmation }), T(r.forAWhile ? 'mcp.ui.look_confirm' : 'mcp.ui.ask_confirm'));
    };
    /** Something personal: what Claude would see, and how long. */
    function personal() {
      const t = r.steps[0].texts;
      const no = button(T('mcp.ui.reject'), null, (e) => press(e, () => call('POST', `/requests/${id}/reject`, {})), 'clc-red');
      const yes = r.can.approve && factor && factor.ready ? button(T(factor.method === 'passkey' ? 'mcp.ui.allow_passkey' : 'mcp.ui.allow_code'), 'lock', (e) => press(e, approve), 'btn-primary') : null;
      return [what(kindOf(r.forAWhile.kind), L[t.lines[0].params.word]), factsOf(t.lines.slice(1).map((l) => [T(l.key), L[l.params.word]])), ...t.warnings.map((x) => note(phrase(x))),
        r.reason ? reasonCard() : null, yes ? howLong(choice, 'mcp.ui.ends_early') : r.can.approve ? factorNote(factor) : note(T(`mcp.ui.why.${r.whyNot}`, { computer: (r.access && r.access.computer) || '' })),
        el('div', { class: 'clc-askbuttons' }, [yes, no]), el('p', { class: 'clc-muted center', text: T('mcp.ui.only_kind') })];
    }
    const reasonCard = () => el('section', { class: 'clc-card' }, [el('p', { class: 'clc-muted', text: T('mcp.ui.reason') }), el('p', { class: 'clc-reason', text: `„${r.reason}“` })]);
    async function press(e, fn) {
      const all = body.querySelectorAll('button');
      all.forEach((b) => { b.disabled = true; });
      try { await fn(); } catch (x) { await failed(x); }
      all.forEach((b) => { b.disabled = false; });
      await show();
    }
    const home = () => (r.access && r.access.cloud ? '/settings/mcp/cloud' : r.access && r.access.peerId ? `/settings/mcp/computers/${r.access.peerId}` : '/settings/mcp');
    const logOf = () => (r.access && (r.access.peerId || r.access.cloud) ? `${home()}#log-${r.access.id}` : home());

    /** What became of it, and what can still be done. */
    function ended() {
      const good = r.state === 'done';
      const done = r.steps.filter((s) => s.state === 'done').length;
      const part = !good && !LIVE.includes(r.state) && done ? T('mcp.ui.part', { n: done, of: r.steps.length }) : null;
      const text = part ? T('mcp.ui.end.part') : r.state === 'rejected' && r.byPerson ? T('mcp.ui.end.left') : T(`mcp.ui.end.${r.state}`);
      const more = r.decision && r.decision.by && ['rejected', 'done'].includes(r.state) ? T(good ? 'mcp.ui.confirmed_by' : 'mcp.ui.rejected_by', { name: r.decision.by, when: when(r.decision.at) }) : null;
      const why = r.steps.map((s) => L[`mcp.ui.reason.${s.code}`]).find(Boolean) || null;
      return [card(two(h(text, good ? 'green' : LIVE.includes(r.state) ? 'amber' : r.state === 'needs_attention' ? 'red' : 'grey'), [part, part && r.state !== 'needs_attention' ? T('mcp.ui.part_why') : null, why, more, r.undone ? T('mcp.ui.undone') : null].filter(Boolean).join(' · '))),
        ...r.steps.filter((x) => x.facts).map((x) => el('section', { class: 'clc-card' }, [h(T('mcp.ui.result')), el('dl', { class: 'clc-facts' }, linesOf(x.facts))])),
        r.forAWhile && r.forAWhile.until ? card(two(el('b', { text: phrase(r.steps[0].texts.sum) }), T('mcp.ui.until', { time: timeOf(Date.parse(r.forAWhile.until)) }), button(T('mcp.ui.end_it'), null, (e) => press(e, () => call('DELETE', `/accesses/${r.access.id}/personal/${r.forAWhile.kind}`)), 'clc-red'))) : null,
        LIVE.includes(r.state) ? null : el('div', { class: 'clc-askbuttons' }, [r.undo ? button(T('mcp.ui.undo'), 'back', (e) => press(e, () => undo(id))) : null, link(T('mcp.ui.to_log'), logOf(), 'btn')])];
    }
    function open() {
      const minutes = Math.max(1, Math.ceil((Date.parse(r.expiresAt) - Date.now()) / 60000));
      const left = T(minutes === 1 ? 'mcp.ui.left_one' : 'mcp.ui.left', { n: minutes });
      const no = button(T(r.byPerson ? 'mcp.ui.cancel' : 'mcp.ui.reject'), null, (e) => press(e, () => call('POST', `/requests/${id}/reject`, {})), r.byPerson ? '' : 'clc-red');
      const now = (r.notes || []).map((x) => el('div', { class: 'clc-note warn' }, [icon(...IC.warn), el('span', { text: T(`mcp.warn.${x.word || x}`, x.params) })]));
      if (!r.can.approve) return [...now, note(T(`mcp.ui.why.${r.whyNot}`, { computer: (r.access && r.access.computer) || '' })), el('div', { class: 'clc-askbuttons' }, [no]), el('p', { class: 'clc-muted center', text: left })];
      const yes = factor && factor.ready ? button(T(factor.method === 'passkey' ? 'mcp.ui.with_passkey' : 'mcp.ui.with_code'), 'lock', (e) => press(e, approve), 'btn-primary') : null;
      const login = yes && r.behindSignIn ? button(T('mcp.ui.behind_sign_in'), null, (e) => press(e, async () => { const x = await call('POST', `/requests/${id}/behind-sign-in`, {}); window.location.replace(`/settings/mcp/requests/${x.request.id}`); })) : null;
      return [...now, r.braked ? note(T('mcp.ui.braked')) : null, yes ? null : factorNote(factor), yes && r.access && r.access.cloud && !r.byPerson ? el('p', { class: 'clc-muted center', text: T('mcp.cloud.ask.key', { passkey: r.access.passkey || '–' }) }) : null, el('div', { class: 'clc-askbuttons' }, [yes, login, no]), el('p', { class: 'clc-muted center', text: left })];
    }

    // ─── On trial ───

    const TRIAL_S = 180;
    let clock = null; // { at, left }: what was left when the server said it, by a clock that does not jump
    let drawn = null;
    let beat = null;
    const running = () => !!(r && r.trial && (r.trial.until || r.trial.waits));
    const secondsLeft = () => (clock ? Math.max(0, Math.ceil(clock.left - (performance.now() - clock.at) / 1000)) : 0);
    const clockTime = (iso) => new Date(iso).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' });
    /** The ring with the time that is left; one of its own for every state, it goes on without the server. */
    function ring(off) {
      const ns = 'http://www.w3.org/2000/svg';
      const s = document.createElementNS(ns, 'svg');
      s.setAttribute('viewBox', '0 0 120 120');
      s.setAttribute('aria-hidden', 'true');
      for (const on of [false, true]) {
        const c = document.createElementNS(ns, 'circle');
        [['cx', '60'], ['cy', '60'], ['r', '52'], ['pathLength', '100']].forEach((a) => c.setAttribute(a[0], a[1]));
        if (on) c.setAttribute('class', 'on');
        s.append(c);
      }
      const time = el('b', { role: 'timer', 'aria-live': 'off' });
      const tick = () => { const n = secondsLeft(); time.textContent = `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`; s.lastChild.setAttribute('stroke-dasharray', `${Math.min(100, (n / TRIAL_S) * 100)} 100`); };
      clearInterval(beat);
      beat = setInterval(tick, 250);
      tick();
      return { kids: [s, time], cls: `clc-card clc-clock${off ? ' off' : ''}` };
    }
    /** Which of its pictures. The request may take a moment longer than the trial: what has become of it counts already. */
    function picture(offline) {
      const t = r.trial;
      if (['kept', 'changed', 'replaced', 'returned'].includes(t.state)) return t.state;
      if (offline) return 'offline';
      if (t.stuck) return 'stuck';
      if (t.state !== 'trial' || t.whyNot === 'over') return 'back';
      if (t.waits) return 'main_line';
      return t.can.keep ? 'works' : (['not_in_vpn', 'not_fetched', 'no_app', 'not_affected', 'same_computer', 'over_vpn', 'gateway_waits', 'gateway_offline'].includes(t.whyNot) ? t.whyNot : 'not_yours');
    }
    const CLOCK = ['works', 'not_in_vpn', 'not_fetched', 'no_app', 'not_affected', 'same_computer', 'over_vpn', 'gateway_waits', 'gateway_offline', 'not_yours', 'offline'];
    /** Words of this place, else the ones for every trial. */
    const ours = (key) => (L[`${key}.${r.trial.place}`] ? `${key}.${r.trial.place}` : key);
    function drawTrial(offline = false) {
      const t = r.trial;
      const which = picture(offline);
      const key = [which, t.can.keep, t.can.return, t.stuck, t.onBackupLine, JSON.stringify(t.gateways || null)].join();
      if (key === drawn) return;
      drawn = key;
      const until = t.until ? clockTime(t.until) : '';
      const steps = r.steps.flatMap((s) => stepCard(s, false, false));
      document.getElementById('clc-asktitle').textContent = T('mcp.ui.trial.title');
      const said = phrase({ key: t.code === 'line_kept' ? 'mcp.ui.trial.how.line_kept' : ours(`mcp.ui.trial.${which}.text`), params: { when: until, gateway: (t.gateways || []).filter((g) => !g.has).map((g) => g.name).join(', '), name: (r.decision && r.decision.by) || '–' } });
      const text = said.split(/\*\*(.+?)\*\*/).map((x, i) => (i % 2 ? el('b', { text: x }) : x));
      const face = CLOCK.includes(which) ? ring(offline) : null;
      if (!face) clearInterval(beat);
      const words = el('div', {}, [el('h3', { text: T(`mcp.ui.trial.${which}`) }), el('p', {}, text)]);
      const keep = button(T('mcp.ui.trial.keep'), 'ok', (e) => press(e, async () => { drawn = null; await call('POST', `/api/v1/net-trial/${t.id}/keep`, {}); }), 'btn-primary');
      keep.disabled = !['works', 'main_line'].includes(which) || !t.can.keep;
      const back = button(T(t.onBackupLine ? 'mcp.ui.trial.return_anyway' : 'mcp.ui.trial.return'), null, (e) => press(e, async () => { drawn = null; await call('POST', `/api/v1/net-trial/${t.id}/return`, t.onBackupLine ? { anyway: true } : {}); }), 'clc-red');
      const mine_ = !['not_yours', 'same_computer', 'over_vpn'].includes(which);
      const focused = body.contains(document.activeElement);
      body.replaceChildren(...[
        face ? el('section', { class: face.cls }, [...face.kids, words]) : el('section', { class: 'clc-card' }, [words]),
        !offline && t.onBackupLine && t.can.return ? el('div', { class: 'clc-note warn' }, [icon(...IC.warn), el('span', {}, rich({ key: 'mcp.ui.trial.on_backup_line', params: {} }))]) : null,
        offline || (!face && which !== 'main_line') ? null : el('div', { class: 'clc-askbuttons' }, [mine_ ? keep : null, t.can.return ? back : null]),
        offline ? el('div', { class: 'clc-note warn' }, [icon(...IC.warn), el('span', { text: T('mcp.ui.trial.offline.note') })]) : null,
        ...steps,
        which === 'works' ? el('div', { class: 'clc-note' }, [icon(...IC.info), el('span', { text: T(ours('mcp.ui.trial.works.note')) })]) : null,
      ].filter(Boolean));
      say(words.querySelector('h3').textContent);
      if (focused) (body.querySelector('button:not(:disabled)') || document.getElementById('clc-x')).focus();
    }
    /** It is over and did not stay. */
    function trialOver() {
      const t = r.trial;
      const how = ['person', 'line_kept'].includes(t.code) ? t.code : t.state;
      document.getElementById('clc-asktitle').textContent = T('mcp.ui.trial.title');
      return [
        card(two(h(T(['changed', 'replaced'].includes(t.state) ? `mcp.ui.trial.over.${t.state}` : 'mcp.ui.trial.over'), 'grey'), [T(`mcp.ui.trial.how.${how}`), t.endedAt ? T('mcp.ui.trial.at', { when: clockTime(t.endedAt) }) : null].filter(Boolean).join(' · '))),
        ...r.steps.flatMap((s) => stepCard(s, false, false)),
        t.state === 'returned' ? el('div', { class: 'clc-note' }, [icon(...IC.info), el('span', { text: T(`mcp.ui.trial.hint.${t.place}`) })]) : null,
        // it goes back there as soon as it is heard of again
        t.state === 'returned' && (t.gateways || []).some((g) => !g.has) ? el('div', { class: 'clc-note warn' }, [icon(...IC.warn), el('span', { text: T('mcp.ui.trial.gateway_not_back', { gateway: t.gateways.filter((g) => !g.has).map((g) => g.name).join(', ') }) })]) : null,
        el('div', { class: 'clc-askbuttons' }, [link(T('mcp.ui.to_log'), logOf(), 'btn')]),
      ].filter(Boolean);
    }

    async function show() {
      clearTimeout(timer);
      const trying = running();
      try { const [, s] = await Promise.all([get(trying ? 5000 : null), trying ? { factor } : call('GET', '')]); factor = s.factor; } catch (e) {
        // it may be cut off by this very change: the time goes on, and so does this page
        if (trying && e.silent) { drawTrial(true); later(show, 2000); return; }
        clearInterval(beat);
        body.removeAttribute('aria-busy');
        body.replaceChildren(card(el('p', { role: 'alert', text: e.message }), el('div', {}, [e.code === 'not_found' ? link(T('mcp.ui.to_claude'), '/settings/mcp') : button(T('mcp.ui.retry'), null, show)])));
        return;
      }
      const focused = body.contains(document.activeElement);
      body.removeAttribute('aria-busy');
      document.getElementById('clc-x').href = home();
      const at = document.getElementById('clc-time');
      at.dateTime = r.createdAt;
      at.textContent = new Date(r.createdAt).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' });
      if (r.trial && LIVE.includes(r.state)) { drawTrial(); later(show, 2000); return; }
      clearInterval(beat);
      drawn = null;
      if (r.trial && ['returned', 'changed', 'replaced'].includes(r.trial.state)) { body.replaceChildren(...trialOver()); say(body.querySelector('.clc-title').textContent); if (focused) document.getElementById('clc-x').focus(); return; }
      if (r.forAWhile && r.state === 'open') {
        document.getElementById('clc-asktitle').textContent = phrase(r.steps[0].texts.title);
        const on = focused ? [...body.querySelectorAll('button')].indexOf(document.activeElement) : -1;
        body.replaceChildren(...personal().filter(Boolean));
        if (focused) (body.querySelectorAll('button')[on] || document.getElementById('clc-x')).focus();
        later(show, Math.max(1000, Math.min(20000, Date.parse(r.expiresAt) - Date.now() + 500)));
        return;
      }
      const title = r.byPerson ? T('mcp.ui.ask_undo') : r.undoOf ? T('mcp.ui.ask_undo_claude') : T(r.state === 'open' ? 'mcp.ui.ask' : 'mcp.ui.asked');
      document.getElementById('clc-asktitle').textContent = title;
      const many = r.steps.length > 1;
      const isOpen = r.state === 'open';
      const end = isOpen ? open() : ended();
      const cloud = r.access && r.access.cloud && !r.byPerson;
      body.replaceChildren(...[
        cloud && isOpen ? el('div', { class: 'clc-note warn' }, [icon(...IC.cloud), el('span', {}, bold(T('mcp.cloud.ask.from')))]) : null,
        ...(isOpen ? [] : [end[0]]),
        many ? el('p', { class: 'clc-muted', text: T('mcp.ui.steps', { n: r.steps.length }) }) : null,
        ...r.first.flatMap((n) => stepCard(r.steps.find((s) => s.n === n), many)),
        r.reason ? reasonCard() : null,
        ...(isOpen ? end : end.slice(1)),
        r.access && !r.byPerson ? el('p', { class: 'clc-muted center', text: cloud ? T('mcp.cloud.ask.by', { name: r.access.person || '–' }) : T('mcp.ui.asked_from', { account: r.access.account, computer: r.access.computer || '–' }) }) : null,
      ].filter(Boolean));
      if (!isOpen) say(body.querySelector('.clc-title').textContent);
      if (focused) (body.querySelector('button') || document.getElementById('clc-x')).focus();
      // time runs, somebody else may decide, a step takes a while
      if (isOpen) later(show, Math.max(1000, Math.min(20000, Date.parse(r.expiresAt) - Date.now() + 500)));
      else if (LIVE.includes(r.state)) later(show, 1000);
    }
    show();
  }
  /** Taking back is a request of its own: its page shows where it leads and asks. */
  async function undo(id) {
    const r = await call('POST', `/requests/${id}/undo`, {});
    window.location.assign(`/settings/mcp/requests/${r.request.id}`);
  }

  // ─── The page ───

  let state = null;
  async function load() {
    const ran = state ? mine().filter((a) => a.full).map((a) => a.id) : [];
    try { const [s, c, q] = await Promise.all([call('GET', ''), call('GET', `/computers/${peerId}`), call('GET', '/requests?state=open&limit=50')]); state = { ...s, at: performance.now(), computer: c.computer, open: q.requests.filter((r) => (r.state === 'open' || (r.trial && (r.trial.until || r.trial.waits))) && !r.byPerson && r.access && r.access.peerId === peerId) }; head(); } catch (e) { state = null; body.replaceChildren(card(el('p', { role: 'alert', text: e.message }), el('div', {}, [button(T('mcp.ui.retry'), null, load)]))); }
    body.removeAttribute('aria-busy');
    if (!state) return;
    // it has just ended: what is left of it
    const over = mine().find((a) => ran.includes(a.id) && !a.full);
    if (over) { window.location.assign(`/settings/mcp/access/${over.id}/changes`); return; }
    draw();
    goOn();
  }
  /** While something runs for a while the time goes on, and its end is looked up. */
  let beat = null;
  function goOn() {
    clearTimeout(beat);
    const all = mine().flatMap((a) => [a.full, ...a.personal]).filter(Boolean);
    const waits = state.computer.agent && !state.computer.ready && !state.computer.old;
    if (!all.length && !waits) return;
    const first = Math.min(...all.map((g) => g.secondsLeft), ...(waits ? [10] : []));
    beat = setTimeout(() => { if (document.querySelector('.gcd-dialog') || window.location.hash) goOn(); else load(); }, Math.max(1000, Math.min(30000, first * 1000 + 300)));
  }
  function head() {
    const c = state.computer;
    document.getElementById('clc-state').replaceChildren(el('span', { class: `clc-dot ${c.online ? 'green' : 'grey'}`, 'aria-hidden': 'true' }), [T(c.online ? 'mcp.ui.online' : 'mcp.ui.offline'), c.agent ? T('mcp.ui.agent', { v: c.agent }) : null].filter(Boolean).join(' · '));
  }
  const mine = () => state.accesses.filter((a) => a.peerId === peerId);

  function draw() {
    if (window.location.hash.startsWith('#log-')) {
      const a = mine().find((x) => `#log-${x.id}` === window.location.hash);
      if (a) { drawLog(a); return; }
    }
    const all = mine();
    const out = [];
    if (!state.licensed) { const hint = el('div', { class: 'clc-card' }); hint.append(window.GCLicenseHint ? window.GCLicenseHint.render('api_tokens', { title: T('mcp.ui.license') }) : el('p', { text: T('mcp.ui.license') })); out.push(hint); }
    if (state.stopped) out.push(stopped());
    state.open.forEach((r) => out.push(card(two(h(T(r.state === 'open' ? 'mcp.ui.ask' : 'mcp.ui.trial.title'), 'amber'), r.steps.map((s) => phrase(s.texts.title)).join(', '), link(T('mcp.ui.look'), `/settings/mcp/requests/${r.id}`)))));
    if (!all.length) { if (state.licensed) out.push(first()); } else {
      all.forEach((a) => out.push(...accessCards(a, all.length > 1)));
      if (!state.computer.ready) out.push(agentOld());
      else if (state.licensed && state.factor.ready) out.push(el('div', {}, [button(T('mcp.ui.another'), null, () => connect())]));
      else if (state.licensed) out.push(factorNote());
    }
    if (all.length && !state.stopped) out.push(card(two(h(T('mcp.ui.stop')), T('mcp.ui.stop_sub'), button(T('mcp.ui.stop_do'), 'stop', stop, 'clc-red'))));
    body.replaceChildren(...out);
  }

  /** Nothing to confirm with: straight to setting one up. */
  function factorNote(f = state.factor) {
    if (f.none || (!f.young.length && !f.ready)) {
      return card(h(T(f.none ? 'mcp.ui.factor_none' : 'mcp.ui.factor_blocked')), el('p', { class: 'clc-muted', text: T(f.none ? 'mcp.ui.factor_none_sub' : 'mcp.ui.factor_blocked_sub') }),
        el('div', { class: 'clc-buttons' }, [link(T('mcp.ui.factor_passkey'), '/profile#passkeys'), link(T('mcp.ui.factor_totp'), '/profile#two-factor', 'btn')]));
    }
    return note(T('mcp.ui.factor_young', { when: when(f.young.map((y) => y.from).sort()[0]) }));
  }

  function first() {
    if (!state.computer.agent) return card(h(T('mcp.ui.agent_none')), el('p', { class: 'clc-muted', text: T('mcp.ui.none') }));
    if (!state.computer.ready) return agentOld();
    if (!state.factor.ready) return factorNote();
    return card(h(T('mcp.ui.first')), el('p', { class: 'clc-muted', text: T('mcp.ui.first_sub', { computer }) }), state.computer.onServer === 'yes' ? onServer() : null, el('div', {}, [button(T('mcp.ui.connect'), null, () => connect(), 'btn-primary')]));
  }

  /** GateControl runs on this computer as well: what that means, before anybody connects it and as long as it is connected. */
  const onServer = () => el('div', { class: 'clc-note warn', 'data-on-server': '' }, [icon(...IC.warn), el('span', { text: T('mcp.ui.on_server') })]);

  /** Copies text; where the clipboard is closed the text is selected instead. */
  function copyButton(text, code) {
    const copy = button(T('mcp.ui.copy'), 'copy', async () => {
      try { await navigator.clipboard.writeText(text); copy.lastChild.textContent = T('mcp.ui.copied'); } catch (_) { const r = document.createRange(); r.selectNodeContents(code); const s = window.getSelection(); s.removeAllRanges(); s.addRange(r); }
    });
    return copy;
  }

  /** Its agent does not know Claude Code: said at once, instead of waiting for a call that cannot come. */
  function agentOld() {
    // new enough, it has only not said so yet
    if (state.computer.agent && !state.computer.old) return card(h(T('mcp.ui.agent_waits')), el('p', { class: 'clc-muted', role: 'status', text: T('mcp.ui.agent_waits_sub', { computer, v: state.computer.agent }) }));
    const line = state.computer.update;
    if (line) {
      const code = el('code', { text: line });
      return card(h(T('mcp.ui.agent_old')), el('p', { class: 'clc-muted', text: T('mcp.ui.agent_old_line', { computer, v: state.computer.agent || '–' }) }), el('div', { class: 'clc-code' }, [code, copyButton(line, code)]),
        el('p', { class: 'clc-muted', text: T('mcp.ui.agent_old_more') }), el('div', { class: 'clc-buttons' }, [button(T('mcp.ui.again'), null, load)]));
    }
    return card(h(T('mcp.ui.agent_old')), el('p', { class: 'clc-muted', text: T('mcp.ui.agent_old_sub', { computer, v: state.computer.agent || '–' }) }), el('div', { class: 'clc-buttons' }, [el('a', { class: 'btn', href: AGENT, target: '_blank', rel: 'noopener noreferrer', text: T('mcp.ui.agent_get') }), button(T('mcp.ui.again'), null, load)]));
  }

  function stopped(then = load) {
    return card(two(h(T('mcp.ui.stopped'), 'red'), state.stopped.by ? T('mcp.ui.stopped_by', { name: state.stopped.by, when: when(state.stopped.at) }) : null, state.factor.ready ? button(T('mcp.ui.resume'), null, async () => {
      try { if (await confirmed('POST', '/resume', '/resume/confirm', {}, T('mcp.ui.resume_text'))) then(); } catch (e) { failed(e); }
    }, 'btn-primary') : null));
  }
  async function stop() {
    try { await call('POST', '/stop', {}); say(T('mcp.ui.stopped')); load(); } catch (e) { failed(e); }
  }

  function accessCards(a, many) {
    const own = !!(a.owner && a.owner.self);
    const works = a.enabled && !a.problem;
    const title = !a.enabled ? T('mcp.ui.is_off') : a.problem === 'stopped' ? T('mcp.ui.is_stopped') : a.problem ? T('mcp.ui.is_blocked') : a.lastUsedAt ? T('mcp.ui.is_on') : T('mcp.ui.is_waiting');
    const sub = [T('mcp.ui.place', { account: a.account, computer }), own || !a.owner ? null : T('mcp.ui.of', { name: a.owner.name }), a.lastUsedAt ? T('mcp.ui.last', { ago: ago(a.lastUsedAt) }) : null].filter(Boolean).join(' · ');
    // switching off may everybody, on only the person it belongs to
    // while everything is stopped no switch: „on“ beside „stopped“ would say two things
    const sw = !state.stopped && (own || a.enabled) ? el('input', { type: 'checkbox', role: 'switch', class: 'clc-switch', checked: a.enabled, 'aria-label': T('mcp.ui.switch', { account: a.account }), on: { change: (e) => change(a, { enabled: e.target.checked }) } }) : null;
    if (sw) sw.checked = a.enabled;
    const out = [card(two(h(title, works ? (a.lastUsedAt ? 'green' : 'amber') : 'grey'), sub,
      works && !a.lastUsedAt && own && state.computer.ready ? button(T('mcp.ui.command'), null, () => connect(a)) : null,
      button(T('mcp.ui.log'), 'log', () => { window.location.hash = `log-${a.id}`; }, 'clc-tolog'), sw),
    a.enabled && a.problem && a.problem !== 'stopped' ? el('p', { class: 'clc-muted', text: T(`mcp.ui.problem.${a.problem}`) }) : null)];
    if (a.onServer) out.push(onServer());
    if (works) out.push(...forAWhile(a));
    const areas = state.areas.filter((x) => x.usable.length);
    if (a.enabled) {
      out.push(card(h(many ? T('mcp.ui.may_of', { account: a.account }) : T('mcp.ui.may')), ...areas.flatMap((x) => [two(el('b', { text: L[`mcp.area.${x.id}`] }), L[`mcp.area.${x.id}.sub`],
        el('div', { class: 'clc-seg', role: 'group', 'aria-label': L[`mcp.area.${x.id}`] }, x.usable.map((m) => el('button', { type: 'button', 'aria-pressed': a.areas[x.id] === m ? 'true' : 'false', text: T(`mcp.ui.mode.${m}`), on: { click: () => { if (a.areas[x.id] !== m) change(a, { areas: { [x.id]: m } }); } } })))),
      x.id === 'vpn_own' && a.areas.vpn_own !== 'off' ? domainRow(a, own) : null])));
      a.renewed.forEach((x) => out.push(note([T('mcp.ui.renewed', { area: L[`mcp.area.${x}`] }), T('mcp.ui.renewed_new', { what: a.added[x].map((f) => L[`mcp.fn.${f}`]).filter(Boolean).join(', ') })].join(' '))));
      if (a.braked) out.push(note(T('mcp.ui.braked')));
      out.push(note(T(areas.some((x) => x.id !== 'read' && a.areas[x.id] !== 'off') ? 'mcp.ui.asks_for' : 'mcp.ui.only_looks')));
      if (works && own && !a.full) out.push(card(two(h(T('mcp.ui.time')), T('mcp.ui.time_sub'), link(T('mcp.ui.time_start'), `/settings/mcp/access/${a.id}/start`, 'btn'))));
    }
    if (!a.enabled) out[0].append(el('div', {}, [button(T('mcp.ui.remove'), null, () => remove(a), 'clc-red')]));
    return out;
  }
  /** What runs for a while: personal things, each with its end, and working without a question. */
  function forAWhile(a) {
    const out = [];
    const rest = (g) => Math.max(0, g.secondsLeft - (performance.now() - state.at) / 1000);
    if (a.full) out.push(...running(a, a.full, rest(a.full)), el('div', { class: 'clc-askbuttons' }, [el('a', { class: 'btn', href: `/settings/mcp/access/${a.id}/changes` }, [icon(...IC.log), T('mcp.ui.changes')])]));
    if (a.personal.length) {
      out.push(card(h(T('mcp.ui.sees_now'), 'amber'), ...a.personal.map((g) => two(el('b', { text: L[`mcp.word.personal.${g.kind}`] }), T('mcp.ui.left_until', { left: left(rest(g)), time: timeOf(Date.parse(g.endsAt)) }),
        button(T('mcp.ui.end_it'), null, async () => { await once(() => call('DELETE', `/accesses/${a.id}/personal/${g.kind}`)); load(); }, 'clc-red')))));
    }
    return out;
  }
  /** The ring with the time that is left. */
  function running(a, g, s) {
    const ns = 'http://www.w3.org/2000/svg';
    const ring = document.createElementNS(ns, 'svg');
    ring.setAttribute('viewBox', '0 0 120 120');
    ring.setAttribute('aria-hidden', 'true');
    for (const on of [false, true]) {
      const c = document.createElementNS(ns, 'circle');
      [['cx', '60'], ['cy', '60'], ['r', '52'], ['pathLength', '100']].forEach((x) => c.setAttribute(x[0], x[1]));
      if (on) { c.setAttribute('class', 'on'); c.setAttribute('stroke-dasharray', `${Math.min(100, (s / (g.minutes * 60)) * 100)} 100`); }
      ring.append(c);
    }
    const short = s >= HOURS ? T('mcp.ui.short_h', { n: Math.round(s / 3600) }) : T('mcp.ui.short_m', { n: Math.max(1, Math.ceil(s / 60)) });
    const text = T(g.changes === 1 ? 'mcp.ui.full_sub_one' : 'mcp.ui.full_sub', { time: timeOf(Date.parse(g.endsAt)), n: g.changes });
    return [el('section', { class: 'clc-card clc-clock words' }, [ring, el('b', { text: short }), el('div', {}, [el('h3', { text: T('mcp.ui.full_on') }), el('p', {}, bold(text))])])];
  }
  /** The domain below which it makes addresses without asking. */
  function domainRow(a, own) {
    const text = !a.webDomain ? T('mcp.ui.domain_none') : `${T(a.areas.vpn_own === 'alone' ? 'mcp.ui.domain_is' : 'mcp.ui.domain_ask', { domain: a.webDomain })} ${T('mcp.ui.domain_public')}`;
    return two(el('b', { text: T('mcp.ui.domain') }), text, own ? button(T(a.webDomain ? 'mcp.ui.domain_change' : 'mcp.ui.domain_set'), null, () => domainDialog(a)) : null);
  }
  function domainDialog(a) {
    let go = () => {};
    const d = D.dialog({ title: T('mcp.ui.domain'), onEnter: () => go() });
    d.overlay.classList.add('clc-dialog');
    const input = el('input', { type: 'text', id: 'clc-domain', class: 'form-input', maxLength: 253, autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', inputmode: 'url', placeholder: 'werkstatt.example.com', 'aria-describedby': 'clc-derr' });
    input.value = a.webDomain || '';
    const err = el('p', { class: 'clc-err', id: 'clc-derr', role: 'alert' });
    d.body.append(el('label', { class: 'clc-muted', for: 'clc-domain', text: T('mcp.ui.domain_label') }), input, err, note(T('mcp.ui.domain_hint')));
    input.addEventListener('input', () => { err.textContent = ''; });
    const ok = button(T('mcp.ui.save'), null, () => go(), 'btn-primary');
    d.foot.append(button(T('mcp.ui.cancel'), null, () => d.close(null), 'btn-ghost'), ok);
    input.focus();
    go = async () => {
      const domain = input.value.trim().replace(/^\*\./, '');
      err.textContent = '';
      ok.disabled = true;
      try { if (await confirmed('PUT', `/accesses/${a.id}`, `/accesses/${a.id}/confirm`, { webDomain: domain || null }, T('mcp.ui.domain_confirm', { account: a.account, computer, domain }))) { d.close(null); say(T('mcp.ui.saved')); load(); return; } } catch (e) { err.textContent = e.message; input.focus(); }
      ok.disabled = false;
    };
  }
  async function change(a, data) {
    try { if (await confirmed('PUT', `/accesses/${a.id}`, `/accesses/${a.id}/confirm`, data, T('mcp.ui.confirm_change', { account: a.account, computer }))) say(T('mcp.ui.saved')); } catch (e) { await failed(e); }
    load();
  }
  async function remove(a) {
    const d = D.dialog({ title: T('mcp.ui.remove') });
    d.overlay.classList.add('clc-dialog');
    d.body.append(el('p', { text: T('mcp.ui.remove_text', { account: a.account, computer }) }));
    const close = el('input', { type: 'checkbox', id: 'clc-closeall' });
    if (a.addresses.length) {
      d.body.append(el('p', { text: T('mcp.ui.remove_stay') }), el('ul', { class: 'clc-stay' }, a.addresses.map((x) => el('li', {}, [el('b', { text: x.address }), x.endsAt ? el('span', { class: 'clc-muted', text: T('mcp.ui.remove_until', { when: when(x.endsAt) }) }) : null]))),
        el('label', { class: 'clc-check', for: 'clc-closeall' }, [close, el('span', { text: T('mcp.ui.remove_close') })]));
    }
    const ok = button(T('mcp.ui.remove_do'), null, () => d.close(true), 'btn-danger');
    d.foot.append(button(T('mcp.ui.cancel'), null, () => d.close(false), 'btn-ghost'), ok);
    ok.focus();
    if (await d.promise !== true) return;
    try {
      const r = await call('DELETE', `/accesses/${a.id}${close.checked ? '?addresses=close' : ''}`);
      if (r.left.length) say(T('mcp.ui.remove_left', { names: r.left.join(', ') }));
    } catch (e) { await failed(e); }
    load();
  }

  // ─── Connecting ───

  const step = (n, title, ...kids) => el('li', { class: 'clc-step' }, [el('span', { class: 'clc-n', 'aria-hidden': 'true', text: String(n) }), el('div', {}, [el('b', { text: title }), ...kids])]);

  /** a: an access that waits for its first use; without one it is made first. */
  async function connect(a) {
    let submit = () => {};
    const d = D.dialog({ title: T('mcp.ui.connect'), wide: true, onEnter: () => submit() });
    d.overlay.classList.add('clc-dialog');
    let open = true;
    d.promise.then(() => { open = false; load(); });
    const list = el('ol', { class: 'clc-steps' });
    d.body.append(list);

    function rest(access) {
      submit = () => {};
      d.body.querySelectorAll('.clc-asks').forEach((n) => { n.hidden = true; });
      const code = el('code', { text: COMMAND });
      const copy = copyButton(COMMAND, code);
      const waits = el('div', { class: 'clc-note', role: 'status' }, [icon(...IC.wait), el('span', { text: T('mcp.ui.waits') })]);
      list.replaceChildren(
        step(1, T('mcp.ui.step1'), el('p', { class: 'clc-field', text: T('mcp.ui.place', { account: access.account, computer }) })),
        step(2, T('mcp.ui.step2', { account: access.account }), el('div', { class: 'clc-code' }, [code, copy]), el('p', { class: 'clc-muted', text: T('mcp.ui.step2_sub') })),
        step(3, T('mcp.ui.step3'), el('p', { class: 'clc-muted', text: T('mcp.ui.step3_sub') })),
      );
      d.body.append(waits);
      d.foot.replaceChildren(button(T('mcp.ui.close'), null, () => d.close(null)));
      copy.focus();
      let n = 0;
      const look = async () => {
        if (!open) return;
        n += 1;
        let used = false;
        try { used = (await call('GET', '')).accesses.some((x) => x.id === access.id && x.lastUsedAt); } catch (_) { used = false; }
        if (used) { waits.classList.add('ok'); waits.replaceChildren(icon(...IC.ok), el('span', { text: T('mcp.ui.is_on') })); return; }
        setTimeout(look, n < 24 ? 5000 : 30000);
      };
      setTimeout(look, 3000);
    }
    if (a) { rest(a); return; }

    const input = el('input', { type: 'text', id: 'clc-account', class: 'form-input', maxLength: 32, autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', 'aria-describedby': 'clc-err' });
    const err = el('p', { class: 'clc-err', id: 'clc-err', role: 'alert' });
    const ok = button(T('mcp.ui.next'), null, () => submit(), 'btn-primary');
    list.append(step(1, T('mcp.ui.step1'), el('label', { class: 'clc-muted', for: 'clc-account', text: T('mcp.ui.step1_sub', { computer }) }), input, err, note(T('mcp.ui.sees'))));
    // GateControl may not be able to see it (services/mcp/onServer.js): the person says so then
    const asks = state.computer.onServer === 'ask';
    let here = null; // the answer: true, false, null as long as there is none
    const warns = onServer();
    warns.hidden = state.computer.onServer !== 'yes';
    const answers = [true, false].map((v) => el('button', { type: 'button', 'aria-pressed': 'false', text: T(v ? 'mcp.ui.yes' : 'mcp.ui.no'), on: { click: () => {
      here = v;
      answers.forEach((b, i) => b.setAttribute('aria-pressed', (i === 0) === v ? 'true' : 'false'));
      warns.hidden = !v;
      err.textContent = '';
    } } }));
    if (asks) list.before(el('div', { class: 'clc-asks', id: 'clc-on-server' }, [el('b', { id: 'clc-on-server-q', text: T('mcp.ui.on_server_ask') }), el('div', { class: 'clc-seg', role: 'group', 'aria-labelledby': 'clc-on-server-q' }, answers)]));
    list.before(warns);
    d.foot.append(button(T('mcp.ui.cancel'), null, () => d.close(null), 'btn-ghost'), ok);
    input.addEventListener('input', () => { err.textContent = ''; });
    input.focus();
    submit = async () => {
      const account = input.value.trim();
      err.textContent = '';
      if (account === 'root') { err.textContent = T('mcp.ui.no_root'); input.focus(); return; }
      if (!ACCOUNT_RE.test(account)) { err.textContent = T('mcp.ui.no_account'); input.focus(); return; }
      if (asks && here === null) { err.textContent = T('mcp.ui.on_server_choose'); answers[0].scrollIntoView({ block: 'nearest' }); return; } // not the focus: a framed answer looks like a chosen one
      ok.disabled = true;
      // what the page does not show yet is off: it does not start to count one day without anybody having seen it
      const areas = Object.fromEntries(state.areas.map((x) => [x.id, x.usable.includes(x.default) ? x.default : 'off']));
      try {
        const r = await confirmed('POST', '/accesses', '/accesses/confirm', { peerId, account, areas, ...(asks ? { onServer: here } : {}) }, T('mcp.ui.confirm_new', { account, computer }));
        if (r) { rest(r.access); return; }
      } catch (e) { err.textContent = e.message; }
      ok.disabled = false;
    };
  }

  // ─── Access for a while: on, and what it left ───

  async function timePage(id, which) {
    const choice = { minutes: 60 };
    let lacks = null; // what the backup does not hold, until it is confirmed
    const title = document.getElementById('clc-asktitle');
    const at = document.getElementById('clc-time');
    let timer = null;
    const home = (x) => (x && x.peerId ? `/settings/mcp/computers/${x.peerId}` : '/settings/mcp');
    const shown = (...kids) => { body.removeAttribute('aria-busy'); body.replaceChildren(...kids.filter(Boolean)); };
    const wrong = (e) => shown(card(el('p', { role: 'alert', text: e.message }), el('div', {}, [e.code === 'not_found' ? link(T('mcp.ui.to_claude'), '/settings/mcp') : button(T('mcp.ui.retry'), null, show)])));

    function start(a) {
      const facts = factsOf([['without', 'without_what'], ['vpn', 'vpn_what'], ['still', 'still_what'], ['off', 'off_what']].map((x) => x.map((k) => T(`mcp.ui.time.${k}`))));
      const cancel = link(T('mcp.ui.cancel'), home(a), 'btn');
      const own = !!(a.owner && a.owner.self);
      const block = !own ? note(T('mcp.ui.why.not_yours', { computer: a.computer || '' })) : a.problem ? note(T(`mcp.ui.problem.${a.problem}`)) : !a.enabled ? note(T('mcp.ui.is_off')) : !state.factor.ready ? factorNote() : null;
      const data = () => ({ minutes: choice.minutes, ...(lacks ? { without: lacks.without } : {}) });
      const go = button(T(lacks ? 'mcp.ui.backup_anyway' : state.factor.method === 'passkey' ? 'mcp.ui.start_passkey' : 'mcp.ui.start_code'), 'lock', async () => {
        const before = go.lastChild.textContent;
        const r = await once(async () => {
          try {
            return await decide(state.factor, () => call('POST', `/accesses/${id}/full/confirm`, data()), (confirmation) => { if (!lacks) { go.lastChild.textContent = T('mcp.ui.saving'); say(T('mcp.ui.saving')); } return call('POST', `/accesses/${id}/full`, { ...data(), confirmation }); }, T('mcp.ui.time_confirm'));
          } catch (e) {
            if (e.code !== 'backup_incomplete') { lacks = null; throw e; }
            lacks = { without: e.more.without, missing: e.more.missing || [] };
            start(a);
            say(T('mcp.ui.backup_lacks'));
            return null;
          }
        });
        go.lastChild.textContent = before;
        if (r) window.location.assign(home(a));
      }, 'btn-primary');
      if (lacks) {
        shown(what(IC.clock, T('mcp.ui.time_title')), card(h(T('mcp.ui.backup_lacks'), 'amber'), el('p', { class: 'clc-muted', text: T('mcp.ui.backup_lacks_text') }), el('ul', { class: 'clc-stay' }, lacks.missing.map((m) => el('li', {}, [el('b', { text: m.name }), el('span', { class: 'clc-muted', text: [...new Set(m.parts.map((p) => T(`mcp.ui.part.${p}`)))].join(', ') })])))),
          el('div', { class: 'clc-askbuttons' }, [go, cancel]));
        return;
      }
      shown(what(IC.clock, T('mcp.ui.time_title')), facts, el('div', { class: 'clc-note warn' }, [icon(...IC.warn), el('span', { text: T('mcp.ui.time_after') })]),
        block || howLong(choice, 'mcp.ui.ends_backup', state.reachable), el('div', { class: 'clc-askbuttons' }, [block ? null : go, cancel]));
    }

    /** The same thing done several times stands there once. */
    function groups(entries) {
      const out = new Map();
      entries.forEach((x) => {
        const key = x.did.length === 1 ? `${x.did[0].did.key} ${x.undo}` : x.id;
        if (!out.has(key)) out.set(key, []);
        out.get(key).push(x);
      });
      return [...out.values()];
    }
    function back(list, all) {
      return button(T(all ? 'mcp.ui.undo_all' : 'mcp.ui.undo'), 'back', async () => {
        if (list.length === 1 && !all) { await once(() => undo(list[0].id)); return; }
        const data = { requests: list.map((x) => x.id) };
        await once(() => decide(state.factor, () => call('POST', `/accesses/${id}/full/undo/confirm`, data), (confirmation) => call('POST', `/accesses/${id}/full/undo`, { ...data, confirmation }), T('mcp.ui.undo_confirm', { n: list.length })));
        show();
      });
    }
    function changes(r) {
      const f = r.full;
      const live = f && !f.endedAt;
      title.textContent = T(live || !f ? 'mcp.ui.time' : 'mcp.ui.time_over');
      if (f && f.endedAt) { at.dateTime = f.endedAt; at.textContent = new Date(f.endedAt).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' }); }
      if (!f) { shown(card(el('p', { class: 'clc-muted', text: T('mcp.ui.time_none') })), el('div', { class: 'clc-askbuttons' }, [link(T('mcp.ui.to_claude'), home(r.access), 'btn')])); return; }
      const stays = r.entries.filter((x) => x.done && !x.undone);
      const can = stays.filter((x) => x.undo);
      const n = T(f.changes === 1 ? 'mcp.ui.n_change' : 'mcp.ui.n_changes', { n: f.changes });
      const rows = groups(stays).map((l) => {
        const one = l[0];
        const title_ = one.did.length > 1 ? T('mcp.ui.steps', { n: one.did.length }) : l.length > 1 ? T('mcp.ui.times', { n: l.length, what: phrase(one.did[0].did) }) : phrase(one.did[0].did);
        const sums = l.flatMap((x) => x.did.filter((d) => d.done).map((d) => phrase(d.sum))).filter(Boolean);
        const sub = sums.slice(0, 6).join(', ') + (sums.length > 6 ? T('mcp.ui.and_more', { n: sums.length - 6 }) : '');
        return two(el('b', { text: title_ }), sub, r.busy ? null : one.undo ? back(l, false) : el('span', { class: 'clc-muted', text: one.final ? T('mcp.ui.final') : '' }));
      });
      shown(live ? running(r.access, f, f.secondsLeft)[0] : card(two(h(T('mcp.ui.asks_again'), 'green'), `${T(`mcp.ui.over.${f.reason === 'time' ? 'time' : f.reason === 'person' ? 'person' : ['restart', 'backup', 'stopped', 'brake'].includes(f.reason) ? f.reason : 'other'}`, { time: timeOf(Date.parse(f.endedAt)) })} · ${n}`)),
        r.busy ? el('div', { class: 'clc-note', role: 'status' }, [icon(...IC.wait), el('span', { text: T('mcp.ui.going_back') })]) : null,
        rows.length ? card(h(T(live ? 'mcp.ui.so_far' : 'mcp.ui.stays')), ...rows) : card(el('p', { class: 'clc-muted', text: T('mcp.ui.nothing_stays') })),
        el('div', { class: 'clc-askbuttons' }, [can.length > 1 && !r.busy ? back(can, true) : null, r.access.peerId ? link(T('mcp.ui.to_log'), `${home(r.access)}#log-${id}`, 'btn') : null]));
      timer = setTimeout(show, r.busy ? 1500 : live ? Math.max(1000, Math.min(30000, f.secondsLeft * 1000 + 300)) : 120000);
    }

    let last = null;
    async function show() {
      clearTimeout(timer);
      try {
        const [s, r] = await Promise.all([call('GET', ''), call('GET', `/accesses/${id}/full`)]);
        state = { ...s, at: performance.now() };
        document.getElementById('clc-x').href = home(r.access);
        if (which === 'start') {
          const a = s.accesses.find((x) => x.id === id);
          if (!a || a.full) { window.location.replace(a ? home(a) : '/settings/mcp'); return; }
          start(a);
          return;
        }
        // drawn anew only when something is different: whoever is about to press a button finds it again
        const now = JSON.stringify([r.entries, r.busy, r.full && r.full.endedAt, r.full && Math.ceil(r.full.secondsLeft / 60)]);
        if (now === last) { timer = setTimeout(show, 30000); return; }
        last = now;
        const focused = body.contains(document.activeElement);
        changes(r);
        if (focused) (body.querySelector('button, a') || document.getElementById('clc-x')).focus();
      } catch (e) { wrong(e); }
    }
    document.addEventListener('gc:claude-time', () => { if (which !== 'start') show(); });
    show();
  }

  // ─── The log ───

  let only = 'all';
  const ENDED = ['failed', 'changed', 'canceled'];
  const CHIP = { done: 'ok', needs_attention: 'bad', failed: 'bad', changed: 'bad' };
  /** Who allowed it, or why nothing came of it. */
  function chipOf(x) {
    if (x.state === 'done') return el('span', { class: `clc-chip ${x.via === 'portal' ? 'ok' : ''}`.trim(), text: x.via === 'portal' ? T(x.mine ? 'mcp.ui.by_you' : 'mcp.ui.by_name', { name: x.by || '–' }) : T('mcp.ui.mode.alone') });
    return el('span', { class: `clc-chip ${CHIP[x.state] || ''}`.trim(), text: T(x.done && ENDED.includes(x.state) ? 'mcp.ui.chip.part' : `mcp.ui.chip.${x.state}`) });
  }
  function asked(x, time) {
    const one = x.did.length === 1;
    const did = one ? phrase(x.did[0].did) : T('mcp.ui.steps', { n: x.did.length });
    const list = one ? null : el('ul', {}, x.did.map((d) => el('li', { text: [phrase(d.did), phrase(d.sum)].filter(Boolean).join(': ') + (d.done || x.state === 'open' ? '' : ` (${T('mcp.ui.not_done')})`) })));
    let right = null;
    if (x.state === 'open') right = link(T('mcp.ui.look'), `/settings/mcp/requests/${x.id}`, 'btn');
    else if (x.undone) right = el('span', { class: 'clc-muted', text: T('mcp.ui.undone') });
    else if (x.undo) right = button(T('mcp.ui.undo'), 'back', async (e) => { e.currentTarget.disabled = true; const b = e.currentTarget; try { await undo(x.id); } catch (err) { await failed(err); b.disabled = false; draw(); } });
    else if (x.final) right = el('span', { class: 'clc-muted', text: T('mcp.ui.final') });
    return el('li', { class: 'clc-asked' }, [el('time', { datetime: x.at, text: time }),
      el('div', { class: 'clc-text' }, [el('b', { text: x.back ? T('mcp.ui.back_of', { what: did }) : did }), one && x.did[0].sum ? el('p', { class: 'clc-muted', text: phrase(x.did[0].sum) }) : null, list, !one && x.done && x.done < x.did.length ? el('p', { class: 'clc-muted', text: T('mcp.ui.part', { n: x.done, of: x.did.length }) }) : null, x.state !== 'open' ? el('a', { class: 'clc-more', href: `/settings/mcp/requests/${x.id}`, text: T('mcp.ui.details') }) : null]),
      chipOf(x), right ? el('div', { class: 'clc-act' }, [right]) : null]);
  }

  async function drawLog(a, back = load) {
    const list = el('ul', { class: 'clc-log' });
    const kinds = el('div', { class: 'clc-kinds', role: 'group', 'aria-label': T('mcp.ui.log_title') });
    body.replaceChildren(el('div', { class: 'clc-logtop' }, [h(T('mcp.ui.log_title')), button(T('mcp.ui.back'), 'back', () => { window.history.replaceState(null, '', window.location.pathname); back(); })]), kinds, el('section', { class: 'clc-card' }, [list]));
    let r;
    try { r = await call('GET', `/accesses/${a.id}/log`); } catch (e) { list.append(el('li', { role: 'alert', text: e.message })); return; }
    const show = () => {
      const entries = r.entries.filter((x) => only === 'all' || (only === 'read' ? x.kind === 'read' : x.kind === 'request'));
      kinds.replaceChildren(...['all', 'changes', 'read'].map((k) => el('button', { type: 'button', 'aria-pressed': String(only === k), text: T(`mcp.ui.kind.${k}`), on: { click: () => { only = k; show(); kinds.querySelector('[aria-pressed="true"]').focus(); } } })));
      list.replaceChildren();
      if (!entries.length) list.append(el('li', {}, [el('p', { class: 'clc-muted', text: T('mcp.ui.log_empty') })]));
      let day = '';
      entries.forEach((x) => {
        const d = new Date(x.at);
        const today = d.toLocaleDateString(lang, { weekday: 'long', day: 'numeric', month: 'long' });
        if (today !== day) { day = today; list.append(el('li', { class: 'clc-day', text: today })); }
        const time = d.toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' });
        if (x.kind === 'request') { list.append(asked(x, time)); return; }
        const reads = x.kind === 'read';
        const sub = reads ? T(x.reads === 1 ? 'mcp.ui.log_read_one' : 'mcp.ui.log_read_many', { n: x.reads, areas: x.areas })
          : x.grant ? [x.grant === 'full' ? T('mcp.ui.time') : L[`mcp.word.personal.${x.grant}`], x.minutes ? T(`mcp.ui.long.${x.minutes}`) : null, x.reason ? T(`mcp.ui.ended_by.${['time', 'person', 'restart', 'backup', 'stopped', 'brake'].includes(x.reason) ? x.reason : 'other'}`) : null, x.by ? T('mcp.ui.log_by', { name: x.by }) : null].filter(Boolean).join(' · ')
          : [x.what || null, x.by ? T('mcp.ui.log_by', { name: x.by }) : null, x.looks ? `${L['mcp.area.read']}: ${T(`mcp.ui.mode.${x.looks}`)}` : null].filter(Boolean).join(' · ');
        list.append(el('li', {}, [
          el('time', { datetime: x.at, text: reads ? T('mcp.ui.from', { time }) : time }),
          el('div', { class: 'clc-text' }, [el('b', { text: T(`mcp.ui.log.${x.kind}`) }), sub ? el('p', { class: 'clc-muted', text: sub }) : null,
            reads ? el('details', {}, [el('summary', { text: T('mcp.ui.log_what') }), el('ul', {}, x.functions.map((f) => el('li', { text: f.n > 1 ? `${f.title} (${f.n})` : f.title })))]) : null,
            x.grant === 'full' && x.latest ? el('a', { class: 'clc-more', href: `/settings/mcp/access/${a.id}/changes`, text: T('mcp.ui.changes') }) : null]),
          reads ? el('span', { class: 'clc-chip', text: T('mcp.ui.mode.alone') }) : null,
        ]));
      });
    };
    show();
    if (r.entries.some((x) => x.undo)) body.append(note(T('mcp.ui.undo_note')));
  }
  // ─── Claude in the cloud (/settings/mcp/cloud, docs/feature-mcp-cloud.md „Eingang“) ───

  async function cloudPage() {
    let c = null;
    let next = null;
    const P = (k, p) => T(`mcp.cloud.page.${k}`, p);
    const day = (iso) => new Date(iso).toLocaleDateString(lang, { day: 'numeric', month: 'long' });
    const fresh = (x) => { c = { ...x, at: performance.now() }; show(); };
    async function look() {
      try { const [s, x] = await Promise.all([call('GET', ''), call('GET', '/cloud')]); state = s; fresh(x); } catch (e) { body.replaceChildren(card(el('p', { role: 'alert', text: e.message }), el('div', {}, [button(T('mcp.ui.retry'), null, look)]))); }
      body.removeAttribute('aria-busy');
    }
    const own = () => c.accesses.find((a) => a.owner && a.owner.self) || null;
    const works = (a) => a.enabled && !a.problem;
    const ready = () => c.passkeys.filter((p) => p.from === null);

    /** Nothing to confirm with yet: the page leads there instead of ending in an error. */
    function keyless() {
      if (!c.passkeys.length) return card(h(P('no_passkey')), el('p', { class: 'clc-muted', text: P('no_passkey_sub') }), el('div', {}, [link(T('mcp.ui.factor_passkey'), '/profile#passkeys')]));
      return note(P('young', { when: when(c.passkeys.map((p) => p.from).sort()[0]) }));
    }

    /** The name (only while it is off) and the passkey; then with that passkey at once. */
    function openDialog() {
      let submit = () => {};
      let over = false;
      const verb = c.on ? 'do_connect' : 'do_turn_on';
      const d = D.dialog({ title: P(c.on ? 'connect' : 'turn_on_title'), wide: true, onEnter: () => submit() });
      d.overlay.classList.add('clc-dialog');
      d.promise.then(() => { over = true; });
      const keys = ready();
      let chosen = keys.find((p) => !p.synced) || keys[0];
      const list = el('ol', { class: 'clc-steps' });
      const err = el('p', { class: 'clc-err', role: 'alert' });
      const synced = el('p', { class: 'clc-muted', text: P('synced') });
      synced.hidden = !chosen.synced;
      const ok = button(P(verb), 'lock', () => submit(), 'btn-primary');
      let good = c.on;
      ok.disabled = !good;
      const input = el('input', { type: 'text', id: 'clc-cloudname', class: 'form-input', maxLength: 253, autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', inputmode: 'url', 'aria-describedby': 'clc-cloudsays' });
      const says = el('p', { class: 'clc-muted', id: 'clc-cloudsays', role: 'status' });
      let asks = 0;
      const unsure = () => { asks += 1; good = false; ok.disabled = true; return asks; };
      async function checkName() {
        const n = unsure();
        says.className = 'clc-muted';
        says.textContent = P('checking');
        let r;
        try { r = (await call('POST', '/cloud/name', { domain: input.value })).name; } catch (e) { r = { ok: false, text: e.message }; }
        if (over || n !== asks) return;
        good = r.ok;
        ok.disabled = !good;
        says.className = r.ok ? 'clc-good' : 'clc-err';
        says.textContent = r.text;
      }
      if (!c.on) {
        input.value = c.domain || '';
        let wait = null;
        input.addEventListener('input', () => { unsure(); says.textContent = ''; clearTimeout(wait); if (input.value.trim()) wait = setTimeout(checkName, 900); });
        list.append(step(1, P('name'), el('label', { class: 'clc-muted', for: 'clc-cloudname', text: P('name_sub') }), input, says, el('div', {}, [button(P('check'), null, checkName)])));
      }
      list.append(step(c.on ? 1 : 2, P('passkey'), el('p', { class: 'clc-muted', id: 'clc-keyhint', text: P('passkey_sub') }),
        el('div', { role: 'radiogroup', 'aria-describedby': 'clc-keyhint', 'aria-label': P('passkey') }, keys.map((p) => {
          const r = el('input', { type: 'radio', name: 'clc-key', value: String(p.id), on: { change: () => { chosen = p; synced.hidden = !p.synced; } } });
          r.checked = p === chosen;
          return el('label', { class: 'clc-check' }, [r, el('span', { text: p.name })]);
        })), synced));
      d.body.append(list, err);
      d.foot.append(button(T('mcp.ui.cancel'), null, () => d.close(null), 'btn-ghost'), ok);
      if (c.on) ok.focus(); else { input.focus(); if (input.value) checkName(); }
      submit = async () => {
        if (ok.disabled) return;
        err.textContent = '';
        ok.disabled = true;
        const data = { passkey: chosen.id, ...(c.on ? {} : { domain: input.value }) };
        try {
          const r = await decide({ method: 'passkey' }, () => call('POST', '/cloud/open/confirm', data), (confirmation) => { ok.lastChild.textContent = P('working'); return call('POST', '/cloud/open', { ...data, confirmation }); }, P('confirm'));
          if (r) { d.close(true); say(P('waits')); fresh(r); return; }
        } catch (e) { err.textContent = e.message; }
        ok.lastChild.textContent = P(verb);
        ok.disabled = !good;
      };
    }

    /** The address, and what to do with it in Claude. */
    function waiting() {
      const code = el('code', { text: c.waiting.address });
      const copy = button(T('mcp.ui.copy'), 'copy', async () => {
        try { await navigator.clipboard.writeText(c.waiting.address); copy.lastChild.textContent = T('mcp.ui.copied'); } catch (_) { const r = document.createRange(); r.selectNodeContents(code); const s = window.getSelection(); s.removeAllRanges(); s.addRange(r); }
      });
      const cancel = button(T('mcp.ui.cancel'), null, async () => { const r = await once(() => call('DELETE', '/cloud/open')); if (r) fresh(r); });
      const top = two(h(P('waits'), 'amber'), P('waits_sub', { left: left(c.waiting.secondsLeft) }), cancel);
      top.querySelector('p').dataset.left = '';
      return card(top, el('ol', { class: 'clc-steps' }, [
        step(1, P('step1'), el('div', { class: 'clc-code' }, [code, copy]), el('p', { class: 'clc-muted', text: P('step1_sub') })),
        step(2, P('step2'), el('p', { class: 'clc-muted', text: P('step2_sub') }), el('div', {}, [el('a', { class: 'btn', href: 'https://claude.ai/customize/connectors', target: '_blank', rel: 'noopener noreferrer', text: P('to_claude') })])),
        step(3, P('step3'), el('p', { class: 'clc-muted', text: P('step3_sub') })),
      ]));
    }

    function person(a) {
      const self = !!(a.owner && a.owner.self);
      const name = a.owner ? (self ? P('you', { name: a.owner.name }) : a.owner.name) : '–';
      const sub = works(a) ? [a.lastUsedAt ? T('mcp.ui.last', { ago: ago(a.lastUsedAt) }) : null, P('until', { day: day(a.expiresAt) }), a.passkey ? P('with', { name: a.passkey }) : null].filter(Boolean).join(' · ') : P(`is.${a.problem || 'off'}`);
      const again = self && !c.elsewhere && !c.stopped && !c.waiting && c.licensed && ready().length && (!works(a) || Date.parse(a.expiresAt) - Date.now() < 7 * 86400000);
      return two(h(name, works(a) ? 'green' : 'grey'), sub, again ? button(P(works(a) ? 'longer' : 'again'), null, openDialog, 'btn-primary') : null,
        button(T('mcp.ui.log'), 'log', () => { window.location.hash = `log-${a.id}`; }, 'clc-tolog'), button(P('end'), null, () => end(a), 'clc-red'));
    }
    async function sure(title, text, yes) {
      const d = D.dialog({ title });
      d.overlay.classList.add('clc-dialog');
      d.body.append(el('p', { text }));
      const ok = button(yes, null, () => d.close(true), 'btn-danger');
      d.foot.append(button(T('mcp.ui.cancel'), null, () => d.close(false), 'btn-ghost'), ok);
      ok.focus();
      return await d.promise === true;
    }
    async function end(a) {
      if (!await sure(P('end_title'), P('end_text', { name: a.owner ? a.owner.name : '–' }), P('end'))) return;
      await once(() => call('DELETE', `/accesses/${a.id}`));
      look();
    }
    async function turnOff() {
      if (!await sure(P('off_title'), P('off_text'), P('off_do'))) return;
      const r = await once(() => call('DELETE', '/cloud'));
      if (r) { say(P('off')); fresh(r); }
    }

    /** What she lets it see: less at once, more with the passkey. */
    function sections(a) {
      const set = async (s, on) => {
        const sees = c.sections.filter((x) => (x === s ? on : a.sees.includes(x)));
        try { if (await confirmed('PUT', `/accesses/${a.id}`, `/accesses/${a.id}/confirm`, { sees }, P('confirm_sees', { section: T(`mcp.cloud.sees.${s}`) }))) say(T('mcp.ui.saved')); } catch (e) { await failed(e); }
        look();
      };
      return card(h(P('may_see')), ...c.sections.map((s) => two(el('b', { text: T(`mcp.cloud.sees.${s}`) }), T(`mcp.cloud.sees.${s}.sub`),
        el('div', { class: 'clc-seg', role: 'group', 'aria-label': T(`mcp.cloud.sees.${s}`) }, [true, false].map((v) => el('button', { type: 'button', 'aria-pressed': String(a.sees.includes(s) === v), text: v ? P('allowed') : T('mcp.ui.mode.off'), on: { click: () => { if (a.sees.includes(s) !== v) set(s, v); } } }))))));
    }

    /** What it may propose, only where it may look as well. Each change is asked, whatever stands here. */
    function changes(a) {
      const set = async (x, m) => { try { if (await confirmed('PUT', `/accesses/${a.id}`, `/accesses/${a.id}/confirm`, { areas: { [x]: m } }, P('confirm_changes', { area: T(`mcp.cloud.area.${x}`) }))) say(T('mcp.ui.saved')); } catch (e) { await failed(e); } look(); };
      return card(h(P('may_change')), ...['web', 'outward', 'devices', 'home'].map((x) => {
        const shut = !a.sees.includes(c.needs[x]) ? P('needs', { section: T(`mcp.cloud.sees.${c.needs[x]}`) }) : x === 'outward' && a.areas.web === 'off' ? P('needs_web', { area: T('mcp.cloud.area.web') }) : null;
        return two(el('b', { text: T(`mcp.cloud.area.${x}`) }), shut || T(`mcp.cloud.area.${x}.sub`),
          el('div', { class: 'clc-seg', role: 'group', 'aria-label': T(`mcp.cloud.area.${x}`) }, ['ask', 'off'].map((m) => { const b = el('button', { type: 'button', 'aria-pressed': String(a.areas[x] === m), text: T(`mcp.ui.mode.${m}`), on: { click: () => { if (a.areas[x] !== m) set(x, m); } } }); b.disabled = !!shut && m === 'ask'; return b; })));
      }));
    }

    function show() {
      clearTimeout(next);
      if (window.location.hash.startsWith('#log-')) {
        const a = c.accesses.find((x) => `#log-${x.id}` === window.location.hash);
        if (a) { drawLog(a, look); return; }
      }
      const a = own();
      const n = c.accesses.filter(works).length;
      const out = [];
      if (!c.licensed) { const hint = el('div', { class: 'clc-card' }); hint.append(window.GCLicenseHint ? window.GCLicenseHint.render('api_tokens', { title: T('mcp.ui.license') }) : el('p', { text: T('mcp.ui.license') })); out.push(hint); }
      if (state.stopped) out.push(stopped(look));
      const can = c.licensed && !c.stopped;
      const go = can && ready().length && !c.waiting && !a && !c.elsewhere ? button(P(c.on ? 'connect' : 'turn_on'), null, openDialog, 'btn-primary') : null;
      out.push(card(two(h(P(c.on ? 'on' : 'off'), c.on ? 'green' : 'grey'), c.on ? P(!n ? 'on_none' : n === 1 ? 'on_one' : 'on_many', { n }) : P('off_sub'), go, c.on ? button(P('off_do'), null, turnOff, 'clc-red') : null),
        a || c.waiting ? null : el('dl', { class: 'clc-facts' }, ['look', 'change', 'never', 'to'].map((k) => el('div', {}, [el('dt', { text: P(`about.${k}`) }), el('dd', { text: P(`about.${k}_what`) })])))));
      if (can && !c.waiting && !ready().length) out.push(keyless());
      else if (can && c.elsewhere) out.push(note(c.overVpn ? c.overVpn.text : P('elsewhere')));
      if (c.waiting) out.push(waiting());
      if (c.accesses.length) out.push(card(h(P('people')), ...c.accesses.map(person)));
      if (a && works(a)) out.push(sections(a), changes(a), note(P('each', { passkey: a.passkey || '–' })), note(T('mcp.cloud.never')));
      if (c.accesses.length && !state.stopped) out.push(card(two(h(T('mcp.ui.stop')), T('mcp.ui.stop_sub'), button(T('mcp.ui.stop_do'), 'stop', async () => { await once(() => call('POST', '/stop', {})); look(); }, 'clc-red'))));
      body.replaceChildren(...out);
      if (c.waiting) next = setTimeout(watch, 5000);
    }
    /** While it waits: drawn anew only when something became of it, so that nobody loses the place on the page. */
    async function watch() {
      let x = null;
      try { x = await call('GET', '/cloud'); } catch (_) { x = null; }
      const same = (y) => JSON.stringify([!!y.waiting, y.accesses.map((a) => [a.id, a.enabled, a.expiresAt])]);
      if (!c.waiting || window.location.hash || document.querySelector('.gcd-dialog')) return;
      if (x && same(x) !== same(c)) { say(P(x.accesses.some((a) => a.owner && a.owner.self && works(a)) ? 'connected' : 'waits_over')); fresh(x); return; }
      const sub = body.querySelector('[data-left]');
      if (x && sub) sub.textContent = P('waits_sub', { left: left(x.waiting.secondsLeft) });
      next = setTimeout(watch, 5000);
    }
    window.addEventListener('hashchange', () => { if (c) show(); });
    look();
  }

  if (!box.dataset.cloud) window.addEventListener('hashchange', () => { if (state) draw(); });

  document.addEventListener('gc:claude-time', () => { if (state && !box.dataset.access && !box.dataset.cloud && !document.querySelector('.gcd-dialog') && !window.location.hash) load(); });
  if (box.dataset.cloud) cloudPage();
  else if (box.dataset.access) timePage(Number(box.dataset.access), box.dataset.what);
  else if (box.dataset.request) request(box.dataset.request); else load();
}());
