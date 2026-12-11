'use strict';

// Card „Haus-Failover“ in the tab „Notleitung & DHCP“ (step 5, docs/feature-house-failover.md): selected devices get a
// floating router address of the gateways that normally passes their traffic to the home router and over the backup
// router (LTE) when the landline is gone. Checklist, router address with a check, roles of the gateways (main and
// reserve, only gateways with routing + vip + backup line), the device choice from the network watch (guests hidden),
// the data pot of the devices, the status (who holds the address, landline or LTE), „Haus-Failover ausschalten“.
// Step 6: the section „Lastverteilung (zwei Router-Adressen)“ — the switch (only offered with two capable gateways
// online), address B with the same check, the fixed distribution of the devices (proposal, per device), the status per
// address, „Lastverteilung aus“ with the lease hint and its progress.
//
//   window.GCGatewayHouse.card(g)            → the card (gateway-uplink.js mounts it)
//   window.GCGatewayHouse.load(id, force) / refresh(id) / onChange(fn)
//
// Pure rules: gateway-house-kit.js. Nothing here uses innerHTML.
(function () {
  const E = window.GCGatewayEdge;
  const K = window.GCGatewayHouseKit;
  const D = window.GCDialog;
  if (!E || !E.ui || !K || !D) return;
  const U = E.ui;
  const h = D.el;
  const t = U.t;
  const API = '/api/v1/gateways/';

  function has(key) { return t(key) !== key; }
  function url(id, rest) { return API + encodeURIComponent(String(id)) + (rest || ''); }
  function errText(e) {
    const code = e && e.code;
    if (code && has('ghf.err.' + code)) return t('ghf.err.' + code);
    return U.errText(e);
  }
  function clock(iso) { return iso ? U.fmtTime(iso, false) : '—'; }
  function para(key, params, cls) { return h('p', { class: cls || 'gwe-d', text: t(key, params) }); }

  // ─── Data ─────────────────────────────────────────────────────────────
  const cache = {};
  const listeners = [];
  function changed() { listeners.forEach((fn) => { try { fn(); } catch (_) { /* gone */ } }); }
  function entry(id) { const k = String(id); if (!cache[k]) cache[k] = { data: null, err: null, at: 0, inflight: null, form: null, open: false, guests: false, lb: null }; return cache[k]; }
  function load(id, force) {
    const e = entry(id);
    if (e.inflight) return e.inflight;
    if (!force && e.data && Date.now() - e.at < 8000) return Promise.resolve(e.data);
    e.inflight = U.api('GET', url(id, '/house')).then((j) => {
      e.data = j.house; e.err = null; e.at = Date.now(); e.inflight = null;
      return e.data;
    }, (err) => { e.err = err; e.inflight = null; throw err; });
    return e.inflight;
  }
  function onChange(fn) { if (listeners.indexOf(fn) < 0) listeners.push(fn); }
  function act(id, method, path, body, okKey) {
    return U.api(method, url(id, path), body).then((j) => {
      const e = entry(id);
      e.data = j.house; e.at = Date.now();
      if (okKey) U.toast(t(okKey));
      changed();
      return true;
    }, (err) => { D.alert({ message: errText(err), danger: true }); changed(); return false; });
  }
  function btn(label, fk, cls, run, disabled) {
    const b = h('button', { type: 'button', class: 'btn ' + (cls || 'btn-ghost btn-sm'), 'data-fk': fk, text: label, disabled: !!disabled });
    b.addEventListener('click', () => { b.disabled = true; Promise.resolve().then(run).finally(() => { b.disabled = false; }); });
    return b;
  }
  function kv(rows) {
    return h('dl', { class: 'gwl-kv gwu-kv' }, rows.filter(Boolean).map((r) => [h('dt', { text: r[0] }), h('dd', null, r[1])]).flat());
  }
  function field(fid, label, input, help) {
    return h('div', { class: 'gwu-field' }, [h('label', { for: fid, text: label }), input, help ? h('p', { class: 'form-hint', id: fid + '-help', text: help }) : null]);
  }
  function details(summary, children, open, attrs) {
    return h('details', { class: 'gdh-det', open: !!open, ...(attrs || {}) }, [h('summary', { text: summary }), ...children]);
  }

  // ─── Status ───────────────────────────────────────────────────────────
  function statusBlock(v) {
    const s = v.settings;
    const st = v.status || {};
    const nodes = [];
    const path = st.path === 'lte' ? (st.pathSince ? t('ghf.kv.path_lte', { since: clock(st.pathSince) }) : t('ghf.tag.lte')) : (st.path === 'lan' ? t('ghf.kv.path_lan') : '—');
    const gwLink = (x) => (x ? h('a', { href: '#gw/' + encodeURIComponent(String(x.id)) + '/lte', text: x.name || '—' }) : t('ghf.kv.nobody'));
    const lb = st.lb && s.lb && s.lb !== 'off';
    nodes.push(kv([
      [t(lb ? 'ghf.lb.kv.a' : 'ghf.kv.vip'), h('span', { 'data-house-vip': '', text: s.vip || '—' })],
      [t(lb ? 'ghf.lb.kv.holder_a' : 'ghf.kv.holder'), h('span', { 'data-house-holder': st.holder ? String(st.holder.id) : '' }, [gwLink(st.holder)])],
      lb ? [t('ghf.lb.kv.b'), h('span', { 'data-house-vip-b': '', text: s.vipB || '—' })] : null,
      lb ? [t('ghf.lb.kv.holder_b'), h('span', { 'data-house-holder-b': st.holderB ? String(st.holderB.id) : '' }, [gwLink(st.holderB)])] : null,
      [t('ghf.kv.path'), h('span', { 'data-house-path': st.path || '' }, [U.tag(st.path === 'lte' ? 'amber' : (st.path === 'lan' ? 'green' : 'grey'), path)])],
      [t('ghf.kv.devices'), h('span', { text: String(s.devices.length) })],
      [t('ghf.kv.volume'), h('span', { text: t('ghf.kv.volume_v', { today: K.bytes(st.bytes && st.bytes.today), month: K.bytes(st.bytes && st.bytes.month), limit: s.limitMb ? K.bytes(s.limitMb * 1024 * 1024) : t('ghf.kv.no_limit') }) })],
    ]));
    if (st.split) nodes.push(U.note('crit', [h('strong', { text: t('ghf.split.title') + ' ' }), t('ghf.split.text')]));
    else if (st.allOffline) nodes.push(U.note('crit', [h('strong', { text: t('ghf.offline.title') + ' ' }), t('ghf.offline.text')]));
    else if (!st.holder && s.stage === 'on') nodes.push(U.note('warn', [t('ghf.no_holder')]));
    if (lb && st.splitB) nodes.push(U.note('crit', [h('strong', { text: t('ghf.lb.split.title') + ' ' }), t('ghf.split.text')]));
    else if (lb && s.lb === 'on' && !st.holderB && !st.allOffline) nodes.push(U.note('warn', [t('ghf.lb.no_b')]));
    else if (lb && st.holder && st.holderB && st.holder.id === st.holderB.id) nodes.push(U.note('info', [t('ghf.lb.one', { name: st.holder.name || '—' })]));
    if (st.exhausted || st.blocked) nodes.push(U.note('warn', [h('strong', { text: t('ghf.exhausted.title') + ' ' }), t(lb ? 'ghf.lb.exhausted' : 'ghf.exhausted.text')]));
    const rows = (st.members || []).map((m) => {
      const ln = (lb && K.lbMemberLine(m)) || K.memberLine(m);
      return h('tr', { 'data-house-member': String(m.id), 'data-house-role': m.holds ? 'master' : (m.role || ''), 'data-house-holds-b': m.holdsB ? '1' : '0' }, [
        h('td', null, [m.id === v.me ? h('strong', { text: m.name || '—' }) : h('a', { href: '#gw/' + encodeURIComponent(String(m.id)) + '/lte', text: m.name || '—' })]),
        h('td', null, U.tag(m.main ? 'green' : 'blue', t(m.main ? 'ghf.role.main' : 'ghf.role.reserve'))),
        h('td', { text: lb ? m.priority + ' / ' + m.priorityB : String(m.priority) }),
        h('td', null, U.tag(ln.tone, t(ln.key, ln.params))),
        h('td', { class: 'gwe-muted', text: !m.online && m.lastSeen ? t('ghf.m.last_seen', { at: clock(m.lastSeen) }) : (m.hints || []).map((x) => (has('ghf.hint.' + x) ? t('ghf.hint.' + x) : x)).concat(lb && m.problemB ? [t('ghf.lb.problem_b', { problem: m.problemB })] : []).join(' · ') || '—' }),
      ]);
    });
    nodes.push(h('div', { class: 'gwl-log-wrap' }, h('table', { class: 'gwl-log gdh-table' }, [
      h('thead', null, h('tr', null, ['ghf.col.gateway', 'ghf.col.role', 'ghf.col.prio', 'ghf.col.state', 'ghf.col.facts'].map((k) => h('th', { scope: 'col', text: t(k) })))),
      h('tbody', null, rows),
    ])));
    nodes.push(lb ? para('ghf.lb.preempt', { s: (v.lb && v.lb.preemptS) || 60 }, 'gwe-d gwe-muted') : para('ghf.nopreempt', null, 'gwe-d gwe-muted'));
    return h('div', { class: 'ghf-status', 'data-house-status': '' }, nodes);
  }

  // ─── Settings ─────────────────────────────────────────────────────────
  function formOf(e, v) {
    if (e.form) return e.form;
    const s = v.settings;
    const main = s.members[0] || ((v.candidates || []).find((c) => c.ok) || {}).id || null;
    e.form = {
      vip: s.vip || '', main, reserves: s.members.slice(1), devices: s.devices.map((d) => d.mac),
      allowGuests: s.allowGuests, limitMb: s.limitMb, dayLimitMb: s.dayLimitMb, rateKbit: s.rateKbit,
    };
    return e.form;
  }

  function settingsForm(g, v) {
    const id = g.peer_id;
    const e = entry(id);
    const f = formOf(e, v);
    const cands = v.candidates || [];
    const reason = (c) => (c.reasons || []).map((r) => t('ghf.why.' + r)).join(' · ');
    // router address with a quick check; "frei" checks the server
    const vipIn = h('input', { type: 'text', id: 'ghf-vip', class: 'input', 'data-fk': 'ghf-vip', value: f.vip, inputmode: 'decimal', autocomplete: 'off', spellcheck: 'false', placeholder: v.vip && v.vip.suggestion ? v.vip.suggestion : '' });
    const vipMsg = h('p', { class: 'gwu-form-msg', role: 'status', 'data-house-vip-msg': '', hidden: true });
    const showVip = () => {
      const k = f.vip ? K.vipCheck(v, f.vip) : null;
      const server = f.vip && f.vip === v.settings.vip && v.vip && v.vip.problems && v.vip.problems[0] ? 'ghf.err.' + v.vip.problems[0] : null;
      const key = k || server;
      vipMsg.hidden = !key;
      vipMsg.textContent = key ? t(key) : '';
    };
    vipIn.addEventListener('input', () => { f.vip = vipIn.value.trim(); showVip(); });
    showVip();
    const take = v.vip && v.vip.suggestion ? btn(t('ghf.vip.take', { ip: v.vip.suggestion }), 'ghf-vip-take', 'btn-ghost btn-sm', () => { f.vip = v.vip.suggestion; vipIn.value = f.vip; showVip(); }) : null;
    // roles: the main gateway and reserves — only gateways with routing + vip + backup line
    const mainSel = h('select', { id: 'ghf-main', class: 'input', 'data-fk': 'ghf-main' }, [
      h('option', { value: '', text: t('ghf.roles.pick') }),
      ...cands.map((c) => h('option', { value: String(c.id), selected: String(f.main) === String(c.id), disabled: !c.ok, text: c.ok ? c.name || '#' + c.id : (c.name || '#' + c.id) + ' – ' + reason(c) })),
    ]);
    mainSel.addEventListener('change', () => { f.main = mainSel.value ? Number(mainSel.value) : null; f.reserves = f.reserves.filter((x) => x !== f.main); changed(); });
    const reserves = h('ul', { class: 'ghf-list' }, cands.filter((c) => c.id !== f.main).map((c) => {
      const box = h('input', { type: 'checkbox', id: 'ghf-r-' + c.id, 'data-fk': 'ghf-r-' + c.id, 'data-house-reserve': String(c.id), checked: f.reserves.includes(c.id), disabled: !c.ok && !f.reserves.includes(c.id) });
      box.addEventListener('change', () => { f.reserves = box.checked ? f.reserves.concat(c.id) : f.reserves.filter((x) => x !== c.id); });
      return h('li', { 'data-house-cand': String(c.id), 'data-ok': c.ok ? '1' : '0' }, [box, ' ', h('label', { for: 'ghf-r-' + c.id, text: c.name || '#' + c.id }), c.ok ? null : h('span', { class: 'gwe-muted', text: ' – ' + reason(c) })]);
    }));
    // devices from the network watch; guests hidden unless asked
    const guests = h('input', { type: 'checkbox', id: 'ghf-guests', 'data-fk': 'ghf-guests', checked: !!e.guests });
    guests.addEventListener('change', () => { e.guests = guests.checked; changed(); });
    const list = K.deviceRows(v, e.guests);
    const devRows = list.map((d) => {
      const box = h('input', { type: 'checkbox', 'aria-label': t('ghf.dev.pick', { name: d.name || d.mac }), 'data-fk': 'ghf-pick-' + d.mac, 'data-house-pick': d.mac, checked: f.devices.includes(d.mac), disabled: d.guest && !f.allowGuests && !f.devices.includes(d.mac) });
      box.addEventListener('change', () => { f.devices = box.checked ? f.devices.concat(d.mac) : f.devices.filter((x) => x !== d.mac); });
      const hint = K.deviceHint(d);
      return h('tr', { 'data-house-device': d.mac, 'data-selected': d.selected ? '1' : '0' }, [
        h('td', null, box),
        h('td', { text: d.name || '—' }),
        h('td', { class: 'gdh-mono', text: d.ip || '—' }),
        h('td', null, [hint ? U.tag(hint === 'ghf.dev.hint.stream' || hint === 'ghf.dev.hint.guest' ? 'amber' : (hint === 'ghf.dev.hint.suggested' ? 'green' : 'grey'), t(hint)) : null, d.reserved ? null : U.tag('grey', t('ghf.dev.no_reservation'))]),
        h('td', { text: d.bytesToday == null ? '—' : K.bytes(d.bytesToday) }),
      ]);
    });
    const allowG = h('input', { type: 'checkbox', id: 'ghf-allow-guests', 'data-fk': 'ghf-allow-guests', checked: !!f.allowGuests });
    allowG.addEventListener('change', () => { f.allowGuests = allowG.checked; changed(); });
    const num = (key, min, max) => {
      const n = h('input', { type: 'number', id: 'ghf-' + key, class: 'input', 'data-fk': 'ghf-' + key, value: String(f[key]), min: String(min), max: String(max), step: '1' });
      n.addEventListener('input', () => { f[key] = n.value; });
      return n;
    };
    const msg = h('p', { class: 'gwu-form-msg', role: 'alert', hidden: true });
    const save = btn(t('ghf.save'), 'ghf-save', 'btn-primary btn-sm', () => {
      const k = f.vip ? K.vipCheck(v, f.vip) : null;
      if (k) { msg.hidden = false; msg.textContent = t(k); return Promise.resolve(); }
      const ints = ['limitMb', 'dayLimitMb', 'rateKbit'].map((x) => Number(f[x]));
      if (ints.some((x) => !Number.isInteger(x) || x < 0)) { msg.hidden = false; msg.textContent = t('ghf.err.limits'); return Promise.resolve(); }
      msg.hidden = true;
      const body = { vip: f.vip, members: [f.main, ...f.reserves].filter((x) => x != null), devices: f.devices, allowGuests: !!f.allowGuests, limitMb: ints[0], dayLimitMb: ints[1], rateKbit: ints[2] };
      return act(id, 'PUT', '/house', body, 'ghf.saved').then((ok) => { if (ok) { e.form = null; changed(); } });
    });
    return h('div', { class: 'ghf-form', 'data-house-form': '' }, [
      h('h4', { class: 'gdh-h4', text: t('ghf.vip.title') }),
      v.net ? para('ghf.vip.lead', { subnet: v.net.subnet, start: (v.net.range && v.net.range.start) || '—', end: (v.net.range && v.net.range.end) || '—' }, 'gwe-d gwe-muted') : null,
      h('div', { class: 'gwu-form' }, [field('ghf-vip', t('ghf.vip.label'), vipIn, t('ghf.vip.help'))]),
      vipMsg,
      take ? h('div', { class: 'gwe-actions' }, [take]) : null,
      h('h4', { class: 'gdh-h4', text: t('ghf.roles.title') }),
      para('ghf.roles.lead', null, 'gwe-d gwe-muted'),
      h('div', { class: 'gwu-form' }, [field('ghf-main', t('ghf.roles.main'), mainSel, t('ghf.roles.main_help'))]),
      reserves.childNodes.length ? h('div', { class: 'ghf-reserves' }, [h('p', { class: 'gwe-d', text: t('ghf.roles.reserves') }), reserves]) : para('ghf.roles.single', null, 'gwe-d gwe-muted'),
      h('h4', { class: 'gdh-h4', text: t('ghf.dev.title') }),
      para('ghf.dev.lead', null, 'gwe-d gwe-muted'),
      h('div', { class: 'ghf-opts' }, [h('label', { class: 'ghf-check' }, [guests, ' ', t('ghf.dev.show_guests')]), e.guests ? h('label', { class: 'ghf-check' }, [allowG, ' ', t('ghf.dev.allow_guests')]) : null]),
      h('div', { class: 'gwl-log-wrap' }, h('table', { class: 'gwl-log gdh-table ghf-devices' }, [
        h('thead', null, h('tr', null, ['ghf.dev.col.pick', 'ghf.dev.col.name', 'ghf.dev.col.ip', 'ghf.dev.col.hint', 'ghf.dev.col.today'].map((k) => h('th', { scope: 'col', text: t(k) })))),
        h('tbody', null, devRows.length ? devRows : h('tr', null, h('td', { colspan: '5', text: t('ghf.dev.empty') }))),
      ])),
      para('ghf.dev.fits', null, 'gwe-d gwe-muted'),
      details(t('ghf.limits.title'), [
        para('ghf.limits.lead', null, 'gwe-d gwe-muted'),
        h('div', { class: 'gwu-form' }, [
          field('ghf-limitMb', t('ghf.limits.month'), num('limitMb', 0, 1000000), t('ghf.limits.month_help')),
          field('ghf-dayLimitMb', t('ghf.limits.day'), num('dayLimitMb', 0, 1000000), t('ghf.limits.day_help')),
          field('ghf-rateKbit', t('ghf.limits.rate'), num('rateKbit', 0, 1000000), t('ghf.limits.rate_help')),
        ]),
      ]),
      msg,
      h('div', { class: 'gwe-actions' }, [save, U.guide('feat.house')]),
    ]);
  }

  // ─── Switch on / off ──────────────────────────────────────────────────
  function enableBlock(g, v) {
    const id = g.peer_id;
    const rows = K.checklist(v);
    const ok = v.ready && v.ready.ok;
    return h('div', { class: 'ghf-ready', 'data-house-ready': ok ? '1' : '0' }, [
      h('h4', { class: 'gdh-h4', text: t('ghf.check.title') }),
      h('ul', { class: 'gpc-list' }, rows.map((r) => h('li', { class: 'gpc-row', 'data-status': r.ok ? 'ok' : 'no' }, [
        h('span', { class: 'gpc-ic gpc-ic-' + (r.ok ? 'ok' : 'no'), 'aria-hidden': 'true', text: r.ok ? '✓' : '–' }),
        h('span', { text: ' ' + t(r.key, { ...r.params, reason: r.params.reason ? t(r.params.reason) : '' }) }),
      ]))),
      h('div', { class: 'gwe-actions' }, [
        btn(t('ghf.enable'), 'ghf-enable', 'btn-primary btn-sm', () => D.confirm({ title: t('ghf.enable_title'), message: t('ghf.enable_confirm'), okLabel: t('ghf.enable') }).then((yes) => (yes ? act(id, 'POST', '/house/enable', undefined, 'ghf.enabled').then((done) => { if (done) { entry(id).open = false; changed(); } }) : null)), !ok),
        U.guide('feat.house'),
      ]),
    ]);
  }

  function disableButton(g, v) {
    const id = g.peer_id;
    return btn(t('ghf.disable'), 'ghf-disable', 'btn-danger btn-sm', () => {
      const dlg = D.dialog({ title: t('ghf.disable_title'), wide: true });
      dlg.box.classList.add('ghf-back-dlg');
      [para('ghf.disable.lead'), h('ol', { class: 'gdh-ol' }, ['ghf.disable.s1', 'ghf.disable.s2', 'ghf.disable.s3'].map((k) => h('li', { text: t(k, { h: Math.round(((v.net && v.net.leaseKnownH) || 72) / 2) }) })))].forEach((n) => dlg.body.appendChild(n));
      dlg.foot.appendChild(h('button', { type: 'button', class: 'btn btn-ghost', text: t('common.cancel'), on: { click: () => dlg.close(false) } }));
      const ok = h('button', { type: 'button', class: 'btn btn-danger', 'data-fk': 'ghf-disable-ok', text: t('ghf.disable_ok'), on: { click: () => dlg.close(true) } });
      dlg.foot.appendChild(ok);
      ok.focus();
      return dlg.promise.then((yes) => (yes === true ? act(id, 'POST', '/house/disable', {}, 'ghf.disabled') : null));
    });
  }

  // ─── Load balancing (step 6) ──────────────────────────────────────────
  function lbOffDialog(id, v) {
    const dlg = D.dialog({ title: t('ghf.lb.off_title'), wide: true });
    dlg.box.classList.add('ghf-lb-off-dlg');
    [para('ghf.lb.off.lead'), h('ol', { class: 'gdh-ol' }, ['ghf.lb.off.s1', 'ghf.lb.off.s2', 'ghf.lb.off.s3'].map((k) => h('li', { text: t(k, { h: Math.round(((v.net && v.net.leaseKnownH) || 72) / 2) }) })))].forEach((n) => dlg.body.appendChild(n));
    dlg.foot.appendChild(h('button', { type: 'button', class: 'btn btn-ghost', text: t('common.cancel'), on: { click: () => dlg.close(false) } }));
    const ok = h('button', { type: 'button', class: 'btn btn-danger', 'data-fk': 'ghf-lb-off-ok', text: t('ghf.lb.off_ok'), on: { click: () => dlg.close(true) } });
    dlg.foot.appendChild(ok);
    ok.focus();
    return dlg.promise.then((yes) => (yes === true ? act(id, 'POST', '/house/lb/disable', {}, 'ghf.lb.disabled') : false));
  }

  function lbBlock(g, v) {
    const id = g.peer_id;
    const e = entry(id);
    const s = v.settings;
    const lb = v.lb || {};
    const on = s.lb === 'on';
    const drain = s.lb === 'drain';
    // the form survives every redraw (heartbeats, other cards): address B and the unsaved choice per device
    const f = e.lb || (e.lb = { vipB: s.vipB || '', assign: {} });
    const nodes = [h('h4', { class: 'gdh-h4', text: t('ghf.lb.title') }), para('ghf.lb.lead', null, 'gwe-d gwe-muted')];
    const wrap = () => h('div', { class: 'ghf-lb', 'data-house-lb': s.lb || 'off', 'data-house-lb-offered': lb.offered ? '1' : '0' }, nodes);
    if (!lb.offered && !on && !drain) {
      nodes.push(U.note('info', [t('ghf.lb.not_offered', { n: (lb.capable || []).length })]));
      return wrap();
    }
    // the switch — on asks first; off opens the fallback dialog; a cancelled one jumps back
    const sw = h('input', { type: 'checkbox', role: 'switch', id: 'ghf-lb', class: 'ghf-switch', 'data-fk': 'ghf-lb', 'data-house-lb-switch': '', checked: on || drain, disabled: drain || (!on && !(lb.ready && lb.ready.ok)) });
    sw.addEventListener('change', () => {
      const run = sw.checked
        ? D.confirm({ title: t('ghf.lb.on_title'), message: t('ghf.lb.on_confirm', { s: lb.preemptS || 60 }), okLabel: t('ghf.lb.on_ok') }).then((yes) => (yes ? act(id, 'POST', '/house/lb/enable', undefined, 'ghf.lb.enabled') : false))
        : lbOffDialog(id, v);
      run.then((done) => { if (!done) { sw.checked = !sw.checked; changed(); } });
    });
    nodes.push(h('div', { class: 'ghf-opts' }, [h('label', { class: 'ghf-check ghf-lb-switch', for: 'ghf-lb' }, [sw, ' ', h('strong', { text: t('ghf.lb.switch') })]), lb.ready && !lb.ready.ok && !on && !drain ? h('span', { class: 'gwe-muted', text: ' ' + t('ghf.lb.switch_wait') }) : null]));
    // which gateway normally holds which address (crossed priorities)
    if ((lb.roles || []).length === 2) nodes.push(para('ghf.lb.roles', { a: lb.roles[0].name || '—', b: lb.roles[1].name || '—' }, 'gwe-d'));
    // fallback running
    if (drain) {
      const dl = K.lbDrainLine(v);
      if (dl) nodes.push(U.note('info', [h('strong', { text: t('ghf.lb.drain.title') + ' ' }), t(dl.key, { ...dl.params, until: clock(dl.params.until) })]));
      nodes.push(h('div', { class: 'gwe-actions' }, [btn(t('ghf.lb.finish'), 'ghf-lb-finish', 'btn-ghost btn-sm', () => D.confirm({ title: t('ghf.lb.finish_title'), message: t('ghf.lb.finish_confirm'), danger: true, okLabel: t('ghf.lb.finish') }).then((yes) => (yes ? act(id, 'POST', '/house/lb/disable', { now: true }, 'ghf.lb.finished') : null)))]));
      return wrap();
    }
    // address B: the same quick check as A (and never A); the server checks "free"
    const vipIn = h('input', { type: 'text', id: 'ghf-vip-b', class: 'input', 'data-fk': 'ghf-vip-b', value: f.vipB, inputmode: 'decimal', autocomplete: 'off', spellcheck: 'false', placeholder: lb.vip && lb.vip.suggestion ? lb.vip.suggestion : '' });
    const vipMsg = h('p', { class: 'gwu-form-msg', role: 'status', 'data-house-vip-b-msg': '', hidden: true });
    const showVip = () => {
      const k = f.vipB ? K.vipBCheck(v, f.vipB) : null;
      const server = f.vipB && f.vipB === s.vipB && lb.vip && lb.vip.problems && lb.vip.problems[0] ? 'ghf.err.' + lb.vip.problems[0] : null;
      const key = k || server;
      vipMsg.hidden = !key;
      vipMsg.textContent = key ? t(key) : '';
    };
    vipIn.addEventListener('input', () => { f.vipB = vipIn.value.trim(); showVip(); });
    showVip();
    const take = lb.vip && lb.vip.suggestion && !on ? btn(t('ghf.vip.take', { ip: lb.vip.suggestion }), 'ghf-vip-b-take', 'btn-ghost btn-sm', () => { f.vipB = lb.vip.suggestion; vipIn.value = f.vipB; showVip(); }) : null;
    const saveB = btn(t('ghf.lb.vip_save'), 'ghf-vip-b-save', 'btn-ghost btn-sm', () => {
      const k = K.vipBCheck(v, f.vipB);
      if (k) { vipMsg.hidden = false; vipMsg.textContent = t(k); return Promise.resolve(); }
      return act(id, 'PUT', '/house', { vipB: f.vipB }, 'ghf.saved').then((ok) => { if (ok) { e.lb = null; changed(); } });
    });
    nodes.push(h('div', { class: 'gwu-form' }, [field('ghf-vip-b', t('ghf.lb.vip_label'), vipIn, t('ghf.lb.vip_help'))]), vipMsg, h('div', { class: 'gwe-actions' }, [take, saveB].filter(Boolean)));
    // the checklist before switching on
    if (!on) {
      nodes.push(h('ul', { class: 'gpc-list', 'data-house-lb-ready': lb.ready && lb.ready.ok ? '1' : '0' }, K.lbChecklist(v).map((r) => h('li', { class: 'gpc-row', 'data-status': r.ok ? 'ok' : 'no' }, [
        h('span', { class: 'gpc-ic gpc-ic-' + (r.ok ? 'ok' : 'no'), 'aria-hidden': 'true', text: r.ok ? '✓' : '–' }),
        h('span', { text: ' ' + t(r.key, r.params) }),
      ]))));
    }
    // the fixed distribution: per device A or B; the proposal alternates
    const rows = K.lbRows(v, f.assign);
    const count = K.lbCount(rows);
    const lines = rows.map((r) => {
      const sel = h('select', { class: 'input input-sm', 'data-fk': 'ghf-lb-via-' + r.mac, 'data-house-via': r.mac, 'aria-label': t('ghf.lb.via_for', { name: r.name || r.mac }) }, ['A', 'B'].map((x) => h('option', { value: x, selected: r.via === x, text: t('ghf.lb.via.' + x) })));
      sel.addEventListener('change', () => { f.assign[r.mac] = sel.value; changed(); });
      const gwOf = (lb.roles || []).find((x) => x.vip === r.via);
      return h('tr', { 'data-house-lb-device': r.mac, 'data-via': r.via }, [
        h('td', { text: r.name || '—' }),
        h('td', null, sel),
        h('td', { class: 'gdh-mono', text: r.ip || '—' }),
        h('td', { class: 'gwe-muted', text: gwOf ? gwOf.name || '—' : '—' }),
        h('td', null, r.changed ? U.tag('amber', t('ghf.lb.unsaved')) : null),
      ]);
    });
    nodes.push(h('h4', { class: 'gdh-h4', text: t('ghf.lb.dist.title') }));
    nodes.push(para('ghf.lb.dist.lead', null, 'gwe-d gwe-muted'));
    nodes.push(h('div', { class: 'gwl-log-wrap' }, h('table', { class: 'gwl-log gdh-table ghf-lb-devices' }, [
      h('thead', null, h('tr', null, ['ghf.lb.col.device', 'ghf.lb.col.via', 'ghf.lb.col.ip', 'ghf.lb.col.normal', 'ghf.lb.col.note'].map((k) => h('th', { scope: 'col', text: t(k) })))),
      h('tbody', null, lines.length ? lines : h('tr', null, h('td', { colspan: '5', text: t('ghf.dev.empty') }))),
    ])));
    nodes.push(h('p', { class: 'gwe-d', 'data-house-lb-count': count.A + '/' + count.B, text: t('ghf.lb.count', { a: count.A, b: count.B }) }));
    const dirty = rows.some((r) => r.changed);
    nodes.push(h('div', { class: 'gwe-actions' }, [
      btn(t('ghf.lb.dist.save'), 'ghf-lb-dist-save', 'btn-primary btn-sm', () => act(id, 'PUT', '/house', { assign: f.assign }, 'ghf.saved').then((ok) => { if (ok) { e.lb = null; changed(); } }), !dirty),
      btn(t('ghf.lb.dist.auto'), 'ghf-lb-dist-auto', 'btn-ghost btn-sm', () => act(id, 'PUT', '/house', { assign: 'auto' }, 'ghf.saved').then((ok) => { if (ok) { e.lb = null; changed(); } }), !rows.length),
    ]));
    nodes.push(para('ghf.lb.lease', null, 'gwe-d gwe-muted'));
    nodes.push(para('ghf.lb.not_faster', null, 'gwe-d gwe-muted'));
    return wrap();
  }

  // ═══ The card ═══════════════════════════════════════════════════════════
  function card(g) {
    const id = g.peer_id;
    const e = entry(id);
    const v = e.data;
    const sec = (children, right) => {
      const c = U.card(t('ghf.title'), right, { id: 'ghf-card', cls: 'gwu-card ghf-card' });
      c.card.setAttribute('data-house', v && v.settings ? v.settings.stage : '');
      children.filter(Boolean).forEach((n) => c.body.appendChild(n));
      return c.card;
    };
    if (!v) {
      if (!e.inflight && !e.err) load(id, false).then(changed, changed);
      return sec([e.err ? U.note('crit', [errText(e.err)]) : h('p', { class: 'gwe-loading', role: 'status', text: t('gwe.loading') })]);
    }
    const tag = K.statusTag(v);
    const lbTag = K.lbTag(v);
    const s = v.settings;
    const nodes = [h('p', { class: 'gwe-d' }, [t('ghf.lead'), ' ', U.guide('feat.house')])];
    if (!v.capable) {
      nodes.push(U.note('info', [t(v.supported ? 'ghf.not_reported' : 'ghf.needs_update', { min: v.minGateway || '—' })]));
      if (!v.supported) nodes.push(h('div', { class: 'gwe-actions' }, [U.whatsNew(g)]));
    }
    if (v.owner && v.owner.id !== id && s.stage !== 'off') nodes.push(para('ghf.owner', { name: v.owner.name || '—' }, 'gwe-d gwe-muted'));
    if (s.stage === 'off' && v.homeSize < 2) nodes.push(U.note('warn', [h('strong', { text: t('ghf.single.title') + ' ' }), t('ghf.single.text')]));
    if (s.stage !== 'off') nodes.push(statusBlock(v));
    if (s.stage === 'drain') {
      const dl = K.drainLine(v);
      nodes.push(U.note('info', [h('strong', { text: t('ghf.drain.title') + ' ' }), t(dl.key, { ...dl.params, until: clock(dl.params.until) })]));
      nodes.push(h('div', { class: 'gwe-actions' }, [btn(t('ghf.finish'), 'ghf-finish', 'btn-ghost btn-sm', () => D.confirm({ title: t('ghf.finish_title'), message: t('ghf.finish_confirm'), danger: true, okLabel: t('ghf.finish') }).then((yes) => (yes ? act(id, 'POST', '/house/disable', { now: true }, 'ghf.finished') : null)))]));
    }
    if (s.stage === 'off') {
      if (!e.open && !s.vip && !s.members.length) {
        nodes.push(h('div', { class: 'gwe-actions' }, [btn(t('ghf.setup'), 'ghf-setup', 'btn-primary btn-sm', () => { e.open = true; changed(); }, !v.capable), U.guide('feat.house')]));
      } else {
        nodes.push(settingsForm(g, v));
        nodes.push(enableBlock(g, v));
      }
    } else if (s.stage === 'on') {
      nodes.push(lbBlock(g, v));
      nodes.push(details(t('ghf.change'), [settingsForm(g, v)], e.open, { 'data-house-change': '' }));
      nodes.push(h('div', { class: 'gwe-actions ghf-back' }, [disableButton(g, v), U.guide('feat.house')]));
    }
    nodes.push(h('p', { class: 'gwe-d gwe-muted', text: t('ghf.lease_hint') }));
    nodes.push(h('p', { class: 'gwe-d gwe-muted', text: t('ghf.ipv6') }));
    return sec(nodes, h('span', { class: 'ghf-tags' }, [U.tag(tag.tone, t(tag.key)), lbTag ? ' ' : null, lbTag ? h('span', { 'data-house-lb-tag': lbTag.key }, [U.tag(lbTag.tone, t(lbTag.key))]) : null]));
  }

  function refresh(id) { return load(id, true).then(changed, changed); }

  window.GCGatewayHouse = { card, load, refresh, onChange, _cache: cache };
})();
