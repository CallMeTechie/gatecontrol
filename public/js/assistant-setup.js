'use strict';

// The card „Neuen Server einrichten“ of the AI assistant (contract
// docs/feature-ki-assistent-einrichten.md): fields a person fills in, the look
// at the common ports, what is wrong and what helps — and, once its plan is
// done, the way on to the remote access. The plan itself is a card of
// assistant-plan.js below it.
//
//   - What is typed here goes to the server of GateControl and nowhere else;
//     nothing of it is kept in the browser.
//   - Names and addresses are text nodes in an element of their own.
//   - „Plan erstellen“ waits a moment after the card has come up, like every
//     button that decides (assistant-plan.js ARM_MS), and takes real clicks only.
(function () {
  const UI = window.GCAssistantUI;
  const K = window.GCAssistantKit;
  const P = window.GCAssistantPlans;
  if (!UI || !P) return;
  const { t, el, clear, call } = UI;
  const ARM_MS = 600;

  const cards = new Map(); // run id → { id, setup, form, edit, place, wrong, look, busy, missing, asked }
  const mounts = new Set();
  function entry(id) {
    if (!cards.has(id)) cards.set(id, { id, setup: null, form: null, edit: false, place: false, wrong: null, look: null, busy: null, missing: false, asked: false });
    return cards.get(id);
  }
  function live() { mounts.forEach((m) => { if (!m.host.isConnected && m.seen) mounts.delete(m); }); return Array.from(mounts); }
  const path = (id) => '/runs/' + encodeURIComponent(id) + '/setup';
  function say(text) { const n = document.getElementById('as-live'); if (n && text) n.textContent = text; }
  const value = (text) => el('bdi', { class: 'apl-v', text: String(text || '') });
  const sm = (text) => el('p', { class: 'apl-sm', text });

  /** The card for a web address that is there already: its name and where the code goes, nothing else. */
  const opening = (u) => u.setup.template === 'web_publish';

  /** The card for the phone of a person: nothing of a web address. */
  const phone = (u) => u.setup.template === 'phone';

  function take(u, setup) {
    u.setup = setup;
    if (!u.form || !u.edit) u.form = Object.assign({}, setup.values);
    if (!phone(u) && (!setup.values.domain || (!opening(u) && !setup.values.address))) u.place = true; // nothing known to show: fields at once
  }
  async function need(id) {
    const u = entry(id);
    if (u.asked) return;
    u.asked = true;
    const r = await call('GET', path(id));
    u.asked = false;
    if (r.ok && r.setup) take(u, r.setup); else if (r.status === 404) u.missing = true; else u.wrong = { error: r.error };
    redraw(id);
  }

  // ══ What the person does ══════════════════════════════════════════════
  async function submit(u) {
    if (u.busy) return;
    u.busy = 'plan';
    u.wrong = null;
    redraw(u.id);
    say(t('assistant.ui.setup.working'));
    const f = u.form;
    const r = await call('POST', path(u.id) + '/plan', { values: phone(u) ? { person: f.person || '', name: f.name || '', kind: f.kind || 'android', rights: f.rights || '' } : { domain: f.domain, address: f.address, port: f.port, access: f.access || 'vpn', email: opening(u) || f.access === 'login' ? f.email || '' : '', name: f.name || '', account: f.account || 'new', user: f.account === 'existing' ? f.user || '' : '', open: f.open === 'yes' ? 'yes' : '' } });
    u.busy = null;
    if (r.ok && r.setup) {
      u.edit = false;
      u.look = null;
      u.place = false;
      take(u, r.setup);
      redraw(u.id);
      say(t('assistant.ui.setup.say_plan'));
      live().filter((m) => m.id === u.id).forEach((m) => { if (m.opts.onPlan) m.opts.onPlan(r.setup, r.planId); });
      return;
    }
    u.wrong = r;
    if (r.field === 'domain' || r.field === 'address') u.place = true;
    if (['closed', 'stopped', 'area_off', 'not_found'].includes(r.code)) await need(u.id);
    redraw(u.id, r.field);
    say(r.error);
  }
  async function look(u) {
    if (u.busy) return;
    u.busy = 'ports';
    u.wrong = null;
    u.look = null;
    redraw(u.id);
    say(t('assistant.ui.setup.looking'));
    const r = await call('POST', path(u.id) + '/ports', { domain: u.form.domain, address: u.form.address });
    u.busy = null;
    if (r.ok) {
      u.look = r;
      redraw(u.id);
      say(lookText(r) + ' ' + (r.ports || []).join(', '));
      return;
    }
    u.wrong = r;
    if (r.field === 'domain' || r.field === 'address') u.place = true;
    redraw(u.id, r.field);
    say(r.error);
  }
  async function cancel(u) {
    if (u.busy) return;
    if (u.edit) { // the plan of before still stands
      Object.assign(u, { edit: false, wrong: null, look: null, place: false, form: Object.assign({}, u.setup.values) });
      redraw(u.id);
      return;
    }
    u.busy = 'cancel';
    redraw(u.id);
    const r = await call('POST', path(u.id) + '/cancel', {});
    u.busy = null;
    if (r.ok) take(u, r.setup); else u.wrong = r;
    redraw(u.id);
    say(r.ok ? t('assistant.ui.setup.canceled_text') : r.error);
  }
  const lookText = (r) => t(!r.asked ? 'assistant.ui.setup.found_unknown' : (r.ports.length ? 'assistant.ui.setup.found' : 'assistant.ui.setup.found_none'));

  // ══ Drawing ═══════════════════════════════════════════════════════════
  function button(u, key, text, cls, onClick) {
    const b = el('button', { type: 'button', class: cls || 'as-btn', 'data-k': key, text });
    b.addEventListener('click', (e) => { if (e.isTrusted && !b.disabled && !u.busy) onClick(e); });
    if (u.busy) b.disabled = true;
    return b;
  }
  function field(u, m, name, label, hint, more) {
    const id = 'asu-' + name + '-' + m.n;
    const wrong = u.wrong && u.wrong.field === name;
    const input = el('input', Object.assign({ type: 'text', id, class: 'form-input zn-input', 'data-k': name, autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', value: u.form[name] || '', 'aria-invalid': wrong ? 'true' : null, 'aria-describedby': [hint ? id + '-h' : '', wrong ? id + '-e' : ''].filter(Boolean).join(' ') || null }, more));
    input.value = u.form[name] || '';
    if (u.busy) input.disabled = true;
    input.addEventListener('input', () => { u.form[name] = input.value; });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.isTrusted && !e.isComposing) { e.preventDefault(); const go = m.host.querySelector('[data-k="submit"]'); if (go && !go.disabled) submit(u); } });
    return el('div', { class: 'asu-f' }, [el('label', { for: id, text: label }), input, hint ? el('span', { class: 'apl-sm', id: id + '-h', text: hint }) : null, wrong && u.wrong.code === 'field' ? el('p', { class: 'zn-field-error', id: id + '-e', role: 'alert', text: u.wrong.error }) : null]);
  }
  function placeNodes(u, m) {
    const s = u.setup;
    if (u.place) {
      return [field(u, m, 'domain', t('assistant.ui.setup.domain'), null, { inputmode: 'url', maxLength: 253, placeholder: 'app.example.com' }),
        opening(u) ? null : field(u, m, 'address', t('assistant.ui.setup.address_label'), null, { inputmode: 'decimal', maxLength: 15 })];
    }
    const row = (key, nodes) => el('div', {}, [el('dt', { text: t(key) }), el('dd', {}, nodes)]);
    return [el('dl', { class: 'apl-vn' }, [row('assistant.ui.setup.domain', [value(u.form.domain)]), opening(u) ? null : row('assistant.ui.setup.address', [value(u.form.address)]),
      s.place ? row('assistant.ui.setup.gateway', [value(s.place.gateway), ' ' + t('assistant.ui.setup.belongs') + ' ', value(s.place.zone)]) : null]),
    button(u, 'place', t(opening(u) ? 'assistant.ui.setup.edit_domain' : 'assistant.ui.setup.change'), 'asp-link asu-l', () => { u.place = true; redraw(u.id, 'domain'); })];
  }
  function portNodes(u, m) {
    const out = field(u, m, 'port', t('assistant.ui.setup.port'), t('assistant.ui.setup.port_hint'), { inputmode: 'numeric', maxLength: 5 });
    if (u.busy === 'ports') out.append(sm(t('assistant.ui.setup.looking')));
    else if (u.look) {
      out.append(sm(lookText(u.look)));
      if (u.look.ports.length) out.append(el('div', { class: 'as-acts' }, u.look.ports.map((p) => button(u, 'take' + p, t('assistant.ui.setup.take', { port: p }), '', () => { u.form.port = String(p); if (u.wrong && u.wrong.field === 'port') u.wrong = null; redraw(u.id, 'port'); }))));
    }
    out.append(button(u, 'look', t('assistant.ui.setup.look'), 'asp-link asu-l', () => look(u)));
    return out;
  }
  /** One of a few, each with what it means. then: what gets the focus after the choice. */
  function choices(u, m, name, legend, list, now, then) {
    const group = 'asu-' + name + '-' + m.n;
    return el('fieldset', { class: 'asu-f asu-set' }, [el('legend', { text: legend })].concat(list.map(([id, title, hint]) => {
      const input = el('input', { type: 'radio', name: group, id: group + id, value: id, 'data-k': name + '-' + id });
      input.checked = now === id;
      if (u.busy) input.disabled = true;
      input.addEventListener('change', () => then(id));
      return el('label', { class: 'asu-opt', for: group + id }, [input, el('span', {}, [el('b', { text: title }), el('span', { class: 'apl-sm', text: hint })])]);
    })));
  }
  const mailNode = (u, m) => field(u, m, 'email', t('assistant.ui.setup.email'), t('assistant.ui.setup.email_hint'), { type: 'email', inputmode: 'email', maxLength: 254 });
  /** Who may open it: from the internet only when a login can stand in front, else why not. */
  function accessNodes(u, m) {
    const s = u.setup;
    const f = u.form;
    const can = (s.access || []).some((x) => x.id === 'login');
    if (!can) f.access = 'vpn';
    const vpn = ['vpn', t('assistant.ui.setup.access_vpn'), t('assistant.ui.setup.access_vpn_hint')];
    if (!can) return [el('div', { class: 'asu-f' }, [el('b', { text: t('assistant.ui.setup.access') }), el('p', { class: 'asu-one' }, [el('b', { text: vpn[1] }), el('span', { class: 'apl-sm', text: vpn[2] })]), s.loginOff ? el('p', { class: 'apl-sm', 'data-login-off': s.loginOff.code, text: s.loginOff.text }) : null])];
    return [choices(u, m, 'access', t('assistant.ui.setup.access'), [vpn, ['login', t('assistant.ui.setup.access_login'), t('assistant.ui.setup.access_login_hint')]], f.access || 'vpn', (id) => {
      f.access = id;
      if (u.wrong && ['email', 'access'].includes(u.wrong.field)) u.wrong = null;
      redraw(u.id, id === 'login' ? 'email' : 'access-vpn');
    }), f.access === 'login' ? mailNode(u, m) : null];
  }
  /** The account the remote access uses at the computer: only when it is a step of the plan. */
  function accountNodes(u, m) {
    const f = u.form;
    const name = 'asu-acc-' + m.n;
    const open = el('input', { type: 'checkbox', id: name + 'open', 'data-k': 'open' });
    open.checked = f.open === 'yes';
    if (u.busy) open.disabled = true;
    open.addEventListener('change', () => { f.open = open.checked ? 'yes' : ''; });
    return [choices(u, m, 'account', t('assistant.ui.setup.account'), [['new', t('assistant.ui.setup.account_new'), t('assistant.ui.setup.account_new_hint')], ['existing', t('assistant.ui.setup.account_old'), t('assistant.ui.setup.account_old_hint')]], f.account || 'new', (id) => { f.account = id; if (u.wrong && u.wrong.field === 'user') u.wrong = null; redraw(u.id, id === 'existing' ? 'user' : 'account-new'); }),
      f.account === 'existing' ? field(u, m, 'user', t('assistant.ui.setup.user'), null, { maxLength: 32 }) : null,
      el('label', { class: 'asu-opt', for: name + 'open' }, [open, el('span', {}, [el('b', { text: t('assistant.ui.setup.open') }), el('span', { class: 'apl-sm', text: t('assistant.ui.setup.open_hint') })])])];
  }
  const childOf = (u) => { const p = (u.setup.people || []).find((x) => x.id === u.form.person); return !!p && p.child; };
  /** Whose phone it is, its name, which one, and what it may: the choices of „Gerät hinzufügen“. */
  function phoneNodes(u, m) {
    const f = u.form;
    const id = 'asu-person-' + m.n;
    const wrong = u.wrong && u.wrong.field === 'person' && u.wrong.code === 'field';
    const sel = el('select', { id, class: 'form-select zn-select', 'data-k': 'person', 'aria-invalid': wrong ? 'true' : null, 'aria-describedby': id + '-h' + (wrong ? ' ' + id + '-e' : '') },
      [el('option', { value: '', text: t('assistant.ui.setup.person_choose') })].concat((u.setup.people || []).map((p) => el('option', { value: p.id, text: p.child ? t('assistant.ui.setup.person_child', { name: p.name }) : p.name }))));
    sel.value = f.person || '';
    if (u.busy) sel.disabled = true;
    sel.addEventListener('change', () => { f.person = sel.value; f.rights = ''; if (u.wrong && u.wrong.field === 'person') u.wrong = null; redraw(u.id, 'person'); });
    const rights = f.rights || (childOf(u) ? 'vpn' : 'app');
    return [el('div', { class: 'asu-f' }, [el('label', { for: id, text: t('assistant.ui.setup.person') }), sel, el('span', { class: 'apl-sm', id: id + '-h', text: t('assistant.ui.setup.person_hint') }), wrong ? el('p', { class: 'zn-field-error', id: id + '-e', role: 'alert', text: u.wrong.error }) : null]),
      field(u, m, 'name', t('assistant.ui.setup.phone_name'), t('assistant.ui.setup.phone_name_hint'), { maxLength: 60, autocapitalize: 'sentences' }),
      choices(u, m, 'kind', t('assistant.ui.setup.kind'), [['android', t('assistant.ui.setup.kind_android'), t('assistant.ui.setup.kind_android_hint')], ['iphone', t('assistant.ui.setup.kind_iphone'), t('assistant.ui.setup.kind_iphone_hint')]], f.kind || 'android', (k) => { f.kind = k; redraw(u.id, 'kind-' + k); }),
      f.kind === 'iphone' ? null : choices(u, m, 'rights', t('assistant.ui.setup.rights'), [['app', t('assistant.ui.setup.rights_app'), t('assistant.ui.setup.rights_app_hint')], ['vpn', t('assistant.ui.setup.rights_vpn'), t('assistant.ui.setup.rights_vpn_hint')]], rights, (k) => { f.rights = k; redraw(u.id, 'rights-' + k); })];
  }
  const link = (key, href) => el('a', { class: 'as-btn', href, text: t(key) });
  const edit = (u, key, name) => button(u, 'fix', t(key), '', () => { u.place = true; redraw(u.id, name); });
  // what helps against a refusal: the way out next to the sentence
  const WAY = {
    phone_person: () => [link('assistant.ui.setup.to_users', '/users')],
    phone_limit: () => [link('assistant.ui.setup.to_peers', '/peers')],
    host_domain_missing: () => [link('assistant.ui.setup.add_domain', '/routes')],
    host_net: (u) => [edit(u, 'assistant.ui.setup.edit_address', 'address'), link('assistant.ui.setup.to_domains', '/routes')],
    host_own: (u) => [edit(u, 'assistant.ui.setup.edit_address', 'address')],
    host_exists: (u) => [edit(u, 'assistant.ui.setup.edit_domain', 'domain'), link('assistant.ui.setup.to_domains', '/routes')],
    host_name_own: (u) => [edit(u, 'assistant.ui.setup.edit_domain', 'domain')],
    host_zone_no_gateway: () => [link('assistant.ui.setup.to_domains', '/routes')],
    host_zone_peer: () => [link('assistant.ui.setup.to_domains', '/routes')],
    host_unverified: () => [link('assistant.ui.setup.to_domains', '/routes')],
    host_limit: () => [link('assistant.ui.setup.to_domains', '/routes')],
    publish_none: (u) => [edit(u, 'assistant.ui.setup.edit_domain', 'domain'), link('assistant.ui.setup.to_domains', '/routes')],
    ...Object.fromEntries(['publish_dns', 'publish_acl', 'publish_basic', 'publish_share', 'publish_kind', 'publish_off', 'publish_plain', 'route_two', 'already'].map((k) => [k, () => [link('assistant.ui.setup.to_domains', '/routes')]])),
  };
  function wrongNode(u) {
    const w = u.wrong;
    if (!w || w.code === 'field') return null;
    const way = w.reason && Object.prototype.hasOwnProperty.call(WAY, w.reason) ? WAY[w.reason](u) : [];
    return el('div', { class: 'apl-note', 'data-tone': 'crit', role: 'alert', 'data-wrong': w.reason || w.code || '' }, [
      el('b', {}, w.message ? P.rich(w.message) : [String(w.error || t('assistant.ui.err_generic'))]),
      w.holds ? el('p', {}, [el('b', { text: t('assistant.ui.setup.holds') + ' ' }), w.holds]) : null,
      w.helps ? el('p', {}, [el('b', { text: t('assistant.ui.plan.helps') + ' ' }), w.helps]) : null,
      way.length ? el('div', { class: 'as-acts' }, way) : null,
    ]);
  }
  function submitButton(u, m) {
    const b = button(u, 'submit', t(u.busy === 'plan' ? 'assistant.ui.setup.working' : 'assistant.ui.setup.submit'), 'as-btn as-pri', () => submit(u));
    if (!u.setup.can.submit) b.disabled = true;
    const left = m.armed + ARM_MS - Date.now();
    if (left > 0 && !b.disabled) { b.disabled = true; setTimeout(() => { b.disabled = false; }, left); }
    return b;
  }
  function formNode(u, m) {
    const s = u.setup;
    const f = u.form;
    const title = t(phone(u) ? 'assistant.ui.setup.title_phone' : opening(u) ? 'assistant.ui.setup.title_publish' : 'assistant.ui.setup.title');
    if (!m.armed) m.armed = Date.now(); // from the moment it can be seen, however long the server took
    return el('section', { class: 'apl asu', 'data-setup': u.id, 'data-state': u.edit ? 'edit' : 'open', 'aria-busy': u.busy ? 'true' : null, 'aria-label': title, tabindex: '-1' }, [
      el('div', { class: 'apl-head' }, [el('b', { text: title }), P.chip(t(u.edit ? 'assistant.ui.setup.state_edit' : 'assistant.ui.setup.state_open'), 'warn')]),
      el('div', { class: 'apl-foot asu-b' }, [
        s.blocked ? el('p', { class: 'apl-warn', 'data-code': s.blocked.code, text: s.blocked.text }) : null,
        ...(phone(u) ? phoneNodes(u, m) : placeNodes(u, m)),
        ...(phone(u) ? [] : opening(u) ? [s.existing && s.existing.keeps && f.domain === s.values.domain ? el('p', { class: 'apl-sm', 'data-keeps': '1', text: t('assistant.ui.setup.keeps') }) : mailNode(u, m), s.loginOff ? el('p', { class: 'apl-note', 'data-login-off': s.loginOff.code, text: s.loginOff.text }) : null]
          : [portNodes(u, m), ...accessNodes(u, m)]),
        s.remote && s.remote.state === 'ready' ? field(u, m, 'name', t('assistant.ui.setup.name'), t('assistant.ui.setup.name_hint'), { maxLength: 60 }) : null,
        ...(s.remote && s.remote.state === 'step' ? [field(u, m, 'name', t('assistant.ui.setup.name_step'), null, { maxLength: 60 })].concat(accountNodes(u, m)) : []),
        s.remote ? el('p', { class: ['ready', 'step'].includes(s.remote.state) ? 'apl-sm' : 'apl-note', 'data-remote': s.remote.state, text: s.remote.text + (['ready', 'step'].includes(s.remote.state) ? '' : ' ' + t('assistant.ui.setup.remote_anyway')) }) : null,
        wrongNode(u),
        el('div', { class: 'as-acts' }, [submitButton(u, m), button(u, 'cancel', t('common.cancel'), '', () => cancel(u))]),
        sm(t('assistant.ui.setup.foot')),
      ]),
    ]);
  }
  /** What is left once the web address stands: the remote access, on its own page. */
  function remoteNode(u) {
    const s = u.setup;
    const p = s.planId && P.get(s.planId);
    // it was a step of this plan, or could be one of the next
    if (!s.remote || s.remote.state === 'step' || !p || (p.steps || []).some((x) => x.du) || p.state === 'running' || !(p.steps || []).some((x) => ['host_create', 'host_create_login'].includes(x.action) && x.state === 'ok')) return null;
    const ready = s.remote.state === 'ready';
    const href = K.pluginHref(s.remote.href) || (s.remote.state === 'area_off' ? '/settings/ki-assistent' : null);
    const name = s.values.name;
    const copy = name ? button(u, 'copy', t('assistant.ui.copy'), '', (e) => UI.copy(name, e.currentTarget)) : null;
    return el('section', { class: 'apl asu', 'data-remote': s.remote.state, 'aria-label': t('assistant.ui.setup.remote_title') }, [
      el('div', { class: 'apl-head' }, [el('b', { text: t('assistant.ui.setup.remote_title') })]),
      el('div', { class: 'apl-foot' }, [
        el('p', { text: ready ? t('assistant.ui.setup.remote_how') : s.remote.text }),
        ready && name ? el('div', { class: 'as-acts' }, [el('span', {}, [t('assistant.ui.setup.remote_name') + ' ', value(name)]), copy]) : null,
        href ? el('div', { class: 'as-acts' }, [el('a', { class: 'as-btn' + (ready ? ' as-pri' : ''), href, 'data-k': 'remote', text: t(ready ? 'assistant.ui.setup.remote_go' : (s.remote.state === 'area_off' ? 'assistant.ui.plan.open_settings' : 'assistant.ui.setup.remote_fix')) })]) : null,
      ]),
    ]);
  }
  function node(u, m) {
    if (m.opts.rest) return u.setup && u.setup.state === 'planned' && !u.edit ? remoteNode(u) : null;
    if (u.missing) return sm(t('assistant.ui.setup.missing'));
    if (!u.setup) return u.wrong ? wrongNode(u) : sm(t('assistant.ui.loading'));
    if (u.setup.state === 'canceled') return el('p', { class: 'apl-note', 'data-setup': u.id, 'data-state': 'canceled', tabindex: '-1', text: t('assistant.ui.setup.canceled_text') });
    return u.setup.state === 'open' || u.edit ? formNode(u, m) : null;
  }

  // ══ In the page ═══════════════════════════════════════════════════════
  let count = 0;
  function fill(m, focus) {
    const u = entry(m.id);
    const a = document.activeElement;
    const had = m.host.contains(a);
    // the button that had the focus is locked while it works: it gets the focus back
    if (had && a.dataset.k) m.focus = a.dataset.k;
    const draw = () => {
      clear(m.host);
      const n = node(u, m);
      if (n) m.host.appendChild(n);
      m.host.hidden = !n;
      if (!had && !focus) return;
      const want = Array.from(m.host.querySelectorAll('[data-k]')).find((x) => x.dataset.k === (focus || m.focus) && !x.disabled);
      const to = want || m.host.querySelector('[data-setup]');
      if (to) to.focus({ preventScroll: !focus });
    };
    if (m.opts.around) m.opts.around(draw); else draw();
    m.seen = m.seen || m.host.isConnected;
  }
  function redraw(id, focus) { live().filter((m) => m.id === id).forEach((m) => fill(m, focus)); P.redraw(); }

  /** Shows the card of a run in `host`. opts: around(draw), onPlan(setup, planId) once it led to a plan, rest: what is left to do after the plan, for below it. */
  function mount(host, id, opts) {
    const m = { host, id, opts: opts || {}, n: ++count, armed: 0, seen: false, focus: null };
    mounts.add(m);
    fill(m);
  }
  function settle() { mounts.forEach((m) => { if (m.host.isConnected) m.seen = true; }); }
  /** „Angaben ändern“ at the plan: may it still be? / open the card again. */
  const editable = (id) => { const u = cards.get(id); return !!u && !!u.setup && u.setup.state === 'planned' && !!u.setup.can.submit && !u.edit; };
  function change(id) {
    const u = entry(id);
    if (!editable(id)) return;
    Object.assign(u, { edit: true, wrong: null, look: null });
    live().forEach((m) => { if (m.id === id) m.armed = Date.now(); });
    redraw(id, phone(u) ? 'person' : 'port');
  }

  // whether the card can still be changed, and what is left to do, hangs on its plan
  P.onChange((p, old) => {
    if (old && old.state === p.state && old.lastSeq === p.lastSeq) return;
    cards.forEach((u) => { if (u.setup && u.setup.planId && live().some((m) => m.id === u.id) && (u.setup.planId === p.id || p.renewedFrom === u.setup.planId) && !u.busy && !u.edit) need(u.id); });
  });

  window.GCAssistantSetup = { mount, settle, need, editable, change };
}());
