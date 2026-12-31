'use strict';

// Access for Claude Code on one computer (/peers/<id>/claude, templates/aurora/pages/claude-code.njk, docs/feature-mcp.md
// „Oberfläche“): connect, what Claude may do, the log, stop everything. Everything comes from /api/v1/mcp and stands here
// as text only. The server decides what needs „Bist du es?“ (confirm_required), this page only asks then.
(function () {
  const box = document.getElementById('clc');
  const D = window.GCDialog;
  if (!box || !D || !box.dataset.peerId) return;
  const el = D.el;
  const body = document.getElementById('clc-body');
  const peerId = Number(box.dataset.peerId);
  const computer = box.dataset.peerName;
  const COMMAND = 'claude mcp add --scope user gatecontrol -- gatecontrol-agent mcp';
  const ACCOUNT_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
  let L = {};
  try { L = JSON.parse(document.getElementById('clc-i18n').textContent) || {}; } catch (_) { L = {}; }
  const T = (k, p) => Object.keys(p || {}).reduce((s, x) => s.split(`{{${x}}}`).join(String(p[x])), L[k] || k);
  const lang = document.documentElement.lang || undefined;
  const when = (iso) => new Date(iso).toLocaleString(lang, { dateStyle: 'medium', timeStyle: 'short' });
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
  const IC = { log: ['M4 6h16M4 12h16M4 18h10'], back: ['M19 12H5M11 6l-6 6 6 6'], info: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M12 11v5M12 8h.01'], stop: ['M7 7h10v10H7z'], copy: ['M9 9h11v11H9z', 'M5 15H4V4h11v1'], wait: ['M20 11a8 8 0 1 0-2 6', 'M20 5v6h-6'], ok: ['m5 12 5 5 9-10'] };
  const button = (label, ic, fn, cls = '') => el('button', { type: 'button', class: `btn ${cls}`.trim(), on: { click: fn } }, [ic ? icon(...IC[ic]) : null, label]);
  const link = (label, href, cls = 'btn btn-primary') => el('a', { class: cls, href, text: label });
  const card = (...kids) => el('section', { class: 'clc-card' }, kids);
  const two = (title, sub, ...right) => el('div', { class: 'clc-row' }, [el('div', { class: 'clc-text' }, [title, sub ? el('p', { class: 'clc-muted', text: sub }) : null]), ...right]);
  const h = (text, dot) => el('h3', { class: 'clc-title' }, [dot ? el('span', { class: `clc-dot ${dot}`, 'aria-hidden': 'true' }) : null, text]);
  const note = (text, kind = '', ...kids) => el('div', { class: `clc-note ${kind}`.trim(), role: kind ? 'alert' : null }, [icon(...IC.info), el('span', { text }), ...kids]);

  // ─── Requests ───

  async function call(method, path, data) {
    let res;
    let j = null;
    try {
      res = await fetch(`/api/v1/mcp${path}`, { method, headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-CSRF-Token': window.GC.csrfToken }, body: data === undefined ? undefined : JSON.stringify(data) });
      j = await res.json();
    } catch (_) { j = null; }
    if (j && j.ok) return j;
    if (res && res.status === 401) window.location.assign('/login');
    const e = new Error((j && j.error) || T('mcp.ui.err'));
    e.code = j && j.code;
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

  // ─── The page ───

  let state = null;
  async function load() {
    try { const [s, c] = await Promise.all([call('GET', ''), call('GET', `/computers/${peerId}`)]); state = { ...s, computer: c.computer }; head(); } catch (e) { state = null; body.replaceChildren(card(el('p', { role: 'alert', text: e.message }), el('div', {}, [button(T('mcp.ui.retry'), null, load)]))); }
    body.removeAttribute('aria-busy');
    if (state) draw();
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
  function factorNote() {
    const f = state.factor;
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
    return card(h(T('mcp.ui.first')), el('p', { class: 'clc-muted', text: T('mcp.ui.first_sub', { computer }) }), el('div', {}, [button(T('mcp.ui.connect'), null, () => connect(), 'btn-primary')]));
  }

  /** Its agent does not know Claude Code: said at once, instead of waiting for a call that cannot come. */
  function agentOld() {
    return card(h(T('mcp.ui.agent_old')), el('p', { class: 'clc-muted', text: T('mcp.ui.agent_old_sub', { computer, v: state.computer.agent || '–' }) }), el('div', {}, [button(T('mcp.ui.again'), null, load)]));
  }

  function stopped() {
    return card(two(h(T('mcp.ui.stopped'), 'red'), state.stopped.by ? T('mcp.ui.stopped_by', { name: state.stopped.by, when: when(state.stopped.at) }) : null, state.factor.ready ? button(T('mcp.ui.resume'), null, async () => {
      try { if (await confirmed('POST', '/resume', '/resume/confirm', {}, T('mcp.ui.resume_text'))) load(); } catch (e) { failed(e); }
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
    const areas = state.areas.filter((x) => x.usable.length);
    if (a.enabled) {
      out.push(card(h(many ? T('mcp.ui.may_of', { account: a.account }) : T('mcp.ui.may')), ...areas.map((x) => two(el('b', { text: L[`mcp.area.${x.id}`] }), L[`mcp.area.${x.id}.sub`],
        el('div', { class: 'clc-seg', role: 'group', 'aria-label': L[`mcp.area.${x.id}`] }, x.usable.map((m) => el('button', { type: 'button', 'aria-pressed': a.areas[x.id] === m ? 'true' : 'false', text: T(`mcp.ui.mode.${m}`), on: { click: () => { if (a.areas[x.id] !== m) change(a, { areas: { [x.id]: m } }); } } })))))));
      out.push(note(T('mcp.ui.only_looks')));
    }
    if (!a.enabled) out[0].append(el('div', {}, [button(T('mcp.ui.remove'), null, () => remove(a), 'clc-red')]));
    return out;
  }
  async function change(a, data) {
    try { if (await confirmed('PUT', `/accesses/${a.id}`, `/accesses/${a.id}/confirm`, data, T('mcp.ui.confirm_change', { account: a.account, computer }))) say(T('mcp.ui.saved')); } catch (e) { await failed(e); }
    load();
  }
  async function remove(a) {
    if (!await D.confirm({ title: T('mcp.ui.remove'), message: T('mcp.ui.remove_text', { account: a.account, computer }), okLabel: T('mcp.ui.remove_do'), danger: true })) return;
    try { await call('DELETE', `/accesses/${a.id}`); } catch (e) { await failed(e); }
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
      const code = el('code', { text: COMMAND });
      const copy = button(T('mcp.ui.copy'), 'copy', async () => {
        try { await navigator.clipboard.writeText(COMMAND); copy.lastChild.textContent = T('mcp.ui.copied'); } catch (_) { const r = document.createRange(); r.selectNodeContents(code); const s = window.getSelection(); s.removeAllRanges(); s.addRange(r); }
      });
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
    d.foot.append(button(T('mcp.ui.cancel'), null, () => d.close(null), 'btn-ghost'), ok);
    input.addEventListener('input', () => { err.textContent = ''; });
    input.focus();
    submit = async () => {
      const account = input.value.trim();
      err.textContent = '';
      if (account === 'root') { err.textContent = T('mcp.ui.no_root'); input.focus(); return; }
      if (!ACCOUNT_RE.test(account)) { err.textContent = T('mcp.ui.no_account'); input.focus(); return; }
      ok.disabled = true;
      // what the page does not show yet is off: it does not start to count one day without anybody having seen it
      const areas = Object.fromEntries(state.areas.map((x) => [x.id, x.usable.includes(x.default) ? x.default : 'off']));
      try {
        const r = await confirmed('POST', '/accesses', '/accesses/confirm', { peerId, account, areas }, T('mcp.ui.confirm_new', { account, computer }));
        if (r) { rest(r.access); return; }
      } catch (e) { err.textContent = e.message; }
      ok.disabled = false;
    };
  }

  // ─── The log ───

  async function drawLog(a) {
    const list = el('ul', { class: 'clc-log' });
    body.replaceChildren(el('div', { class: 'clc-logtop' }, [h(T('mcp.ui.log_title')), button(T('mcp.ui.back'), 'back', () => { window.history.replaceState(null, '', window.location.pathname); draw(); })]), el('section', { class: 'clc-card' }, [list]));
    let r;
    try { r = await call('GET', `/accesses/${a.id}/log`); } catch (e) { list.append(el('li', { role: 'alert', text: e.message })); return; }
    if (!r.entries.length) list.append(el('li', {}, [el('p', { class: 'clc-muted', text: T('mcp.ui.log_empty') })]));
    let day = '';
    r.entries.forEach((x) => {
      const d = new Date(x.at);
      const today = d.toLocaleDateString(lang, { weekday: 'long', day: 'numeric', month: 'long' });
      if (today !== day) { day = today; list.append(el('li', { class: 'clc-day', text: today })); }
      const time = d.toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' });
      const reads = x.kind === 'read';
      const sub = reads ? T(x.reads === 1 ? 'mcp.ui.log_read_one' : 'mcp.ui.log_read_many', { n: x.reads, areas: x.areas })
        : [x.by ? T('mcp.ui.log_by', { name: x.by }) : null, x.looks ? `${L['mcp.area.read']}: ${T(`mcp.ui.mode.${x.looks}`)}` : null].filter(Boolean).join(' · ');
      list.append(el('li', {}, [
        el('time', { datetime: x.at, text: reads ? T('mcp.ui.from', { time }) : time }),
        el('div', { class: 'clc-text' }, [el('b', { text: T(`mcp.ui.log.${x.kind}`) }), sub ? el('p', { class: 'clc-muted', text: sub }) : null,
          reads ? el('details', {}, [el('summary', { text: T('mcp.ui.log_what') }), el('ul', {}, x.functions.map((f) => el('li', { text: f.n > 1 ? `${f.title} (${f.n})` : f.title })))]) : null]),
        reads ? el('span', { class: 'clc-chip', text: T('mcp.ui.mode.alone') }) : null,
      ]));
    });
  }
  window.addEventListener('hashchange', () => { if (state) draw(); });

  load();
}());
