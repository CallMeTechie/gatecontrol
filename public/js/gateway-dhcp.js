'use strict';

// Card „DHCP“ in the tab „Notleitung & DHCP“ (docs/feature-home-dhcp.md): the address assignment of the home
// network by one gateway (step 3) and, since step 4, the „Ausfallschutz“ with a standby and a backup — the role in the home network, the state (Kea,
// foreign DHCP server, leases), the guided switch-over (7 steps), settings (range, exceptions, lease times,
// DNS), reservations from the network watch (guests included), the active leases, the event log and the
// fallback "Adressvergabe zurück an den Heimrouter". Data: /api/v1/gateways/:id/dhcp (session + CSRF).
//
//   window.GCGatewayDhcp.card(g)      → the card (gateway-uplink.js mounts it)
//   window.GCGatewayDhcp.load(id, force) / refresh(id) / onChange(fn)
//
// Pure rules: gateway-dhcp-kit.js. Nothing here uses innerHTML.
(function () {
  const E = window.GCGatewayEdge;
  const K = window.GCGatewayDhcpKit;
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
    if (code && has('gdh.err.' + code)) return t('gdh.err.' + code);
    return U.errText(e);
  }
  function clock(iso) { return iso ? U.fmtTime(iso, false) : '—'; }
  function tk(x) { return t(x.key, x.params); }

  // ─── Data ─────────────────────────────────────────────────────────────
  const cache = {};
  const listeners = [];
  function changed() { listeners.forEach((fn) => { try { fn(); } catch (_) { /* gone */ } }); }
  function entry(id) { const k = String(id); if (!cache[k]) cache[k] = { data: null, err: null, at: 0, inflight: null, form: null, res: null, sugg: null, log: null, routerOff: false }; return cache[k]; }
  function load(id, force) {
    const e = entry(id);
    if (e.inflight) return e.inflight;
    if (!force && e.data && Date.now() - e.at < 8000) return Promise.resolve(e.data);
    e.inflight = Promise.all([U.api('GET', url(id, '/dhcp')), U.api('GET', url(id, '/dhcp/events?limit=20')).catch(() => null)]).then(([j, lg]) => {
      e.data = j.dhcp; e.err = null; e.at = Date.now(); e.inflight = null;
      if (lg) e.log = lg.events || [];
      return e.data;
    }, (err) => { e.err = err; e.inflight = null; throw err; });
    return e.inflight;
  }
  function onChange(fn) { if (listeners.indexOf(fn) < 0) listeners.push(fn); }
  function act(id, method, path, body, okKey) {
    return U.api(method, url(id, path), body).then((j) => {
      const e = entry(id);
      e.data = j.dhcp; e.at = Date.now();
      if (okKey) U.toast(t(okKey));
      return load(id, true).then(changed, changed);
    }, (err) => { D.alert({ message: errText(err), danger: true }); changed(); });
  }
  function btn(label, fk, cls, run, disabled) {
    const b = h('button', { type: 'button', class: 'btn ' + (cls || 'btn-ghost btn-sm'), 'data-fk': fk, text: label, disabled: !!disabled });
    b.addEventListener('click', () => { b.disabled = true; Promise.resolve().then(run).finally(() => { b.disabled = false; }); });
    return b;
  }
  function kv(rows) {
    return h('dl', { class: 'gwl-kv gwu-kv' }, rows.filter(Boolean).map((r) => [h('dt', { text: r[0] }), h('dd', null, r[1])]).flat());
  }
  function details(summary, children, open) {
    return h('details', { class: 'gdh-det', open: !!open }, [h('summary', { text: summary }), ...children]);
  }
  function para(key, params, cls) { return h('p', { class: cls || 'gwe-d', text: t(key, params) }); }
  function list(keys) { return h('ol', { class: 'gdh-ol' }, keys.filter(has).map((k) => h('li', { text: t(k) }))); }
  function lines(prefix, n) { const out = []; for (let i = 1; i <= n; i++) out.push(prefix + i); return out; }

  // ─── Guides ───────────────────────────────────────────────────────────
  function staticGuide(d, open) {
    const order = K.guideOrder(d.gateway && d.gateway.platform);
    return h('div', { class: 'gdh-guide', 'data-dhcp-guide': 'static' }, [
      para('gdh.static.lead'),
      ...order.map((p, i) => details(t('gdh.static.' + p + '.title'), [list(lines('gdh.static.' + p + '.s', 6))], open && i === 0)),
      U.note('info', [h('strong', { text: t('gdh.static.outside_title') + ' ' }), t('gdh.static.outside', { range: d.settings.rangeStart ? d.settings.rangeStart + ' – ' + d.settings.rangeEnd : t('gdh.static.range_later') })]),
    ]);
  }
  function routerGuide(mode) {
    // mode: 'off' (switch the home router's DHCP off) | 'on' (switch it back on)
    return h('div', { class: 'gdh-guide', 'data-dhcp-guide': 'router-' + mode }, [
      para('gdh.router.' + mode + '.lead'),
      details(t('gdh.router.general'), [list(lines('gdh.router.' + mode + '.g', 6))], true),
      details(t('gdh.router.speedport'), [list(lines('gdh.router.' + mode + '.sp', 6))]),
      details(t('gdh.router.fritzbox'), [list(lines('gdh.router.' + mode + '.fb', 6))]),
      para('gdh.router.no_addresses', null, 'gwe-d gwe-muted'),
    ]);
  }

  // ─── Assistant ────────────────────────────────────────────────────────
  function stepBody(g, d, step) {
    const id = g.peer_id;
    const e = entry(id);
    const s = d.settings;
    const status = d.status || {};
    if (step.id === 'address') {
      const rows = K.readinessRows(d).map((r) => h('li', { 'data-dhcp-ready': r.id, 'data-ok': r.ok ? '1' : '0' }, [
        h('span', { class: r.ok ? 'gwu-y' : 'gwu-n', 'aria-hidden': 'true', text: r.ok ? '✓' : '–' }),
        h('span', null, [t(r.key, r.params), r.fixKey ? h('span', { class: 'gpc-hint', text: ' ' + t(r.fixKey) }) : null]),
      ]));
      const addrBad = d.readiness && d.readiness.address !== 'static';
      return [
        para('gdh.s1.lead'),
        h('ul', { class: 'gwu-caps' }, rows),
        addrBad ? staticGuide(d, true) : null,
        d.readiness && d.readiness.service !== 'ready' ? U.note('warn', [t('gdh.s1.service')]) : null,
        h('div', { class: 'gwe-actions' }, [btn(t('gdh.s1.recheck'), 'gdh-recheck', 'btn-ghost btn-sm', () => U.api('POST', url(id, '/platform-check/run')).then(() => U.toast(t('gdh.s1.recheck_sent')), (err) => D.alert({ message: errText(err), danger: true }))), U.guide('feat.dhcp')]),
      ];
    }
    if (step.id === 'range') return [para('gdh.s2.lead'), settingsForm(g, d, true)];
    if (step.id === 'reservations') return [para('gdh.s3.lead'), U.note('info', [t('gdh.s3.router_hint')]), reservationsBlock(g, d, true)];
    if (step.id === 'prepare') {
      const st = K.stateLine(d);
      return [
        para('gdh.s4.lead'),
        s.stage === 'off' ? h('div', { class: 'gwe-actions' }, [btn(t('gdh.s4.button'), 'gdh-prepare', 'btn-primary btn-sm', () => act(id, 'POST', '/dhcp/prepare', undefined, 'gdh.s4.sent'), !(d.readiness && d.readiness.ready))]) : h('p', { class: 'gwe-d', 'data-dhcp-state': status.state || '', text: tk(st) }),
        s.stage === 'prepare' && status.state === 'prepared' && !(status.foreign && status.foreign.seen) ? U.note('warn', [t('gdh.s4.unseen')]) : null,
      ];
    }
    if (step.id === 'router') {
      const cb = h('input', { type: 'checkbox', id: 'gdh-router-off', 'data-fk': 'gdh-router-off', checked: !!e.routerOff });
      const start = btn(t('gdh.s5.button'), 'gdh-start', 'btn-primary btn-sm', () => act(id, 'POST', '/dhcp/start', undefined, 'gdh.s5.sent'), s.stage !== 'prepare' || !e.routerOff);
      // the tick is kept in the cache (survives every redraw) and enables the button right away – not only with the
      // next redraw, which can be held back or come late
      cb.addEventListener('change', () => { e.routerOff = cb.checked; start.disabled = s.stage !== 'prepare' || !e.routerOff; changed(); });
      return [
        para('gdh.s5.lead'),
        routerGuide('off'),
        h('label', { class: 'gdh-check', for: 'gdh-router-off' }, [cb, ' ', t('gdh.s5.confirm')]),
        h('div', { class: 'gwe-actions' }, [start]),
      ];
    }
    if (step.id === 'start') return [para('gdh.s6.lead'), h('p', { class: 'gwe-d', 'data-dhcp-state': status.state || '', text: tk(K.stateLine(d)) })];
    if (step.id === 'check') {
      const n = status.leases ? status.leases.sinceStart : 0;
      return [para('gdh.s7.lead'), h('p', { class: 'gwe-d', text: t(n ? 'gdh.s7.ok' : 'gdh.s7.none', { n }) }), para('gdh.s7.tip', null, 'gwe-d gwe-muted')];
    }
    return [];
  }

  function wizard(g, d) {
    const steps = K.steps(d);
    const cur = K.current(d);
    const items = steps.map((st) => h('li', { class: 'gdh-step gdh-step-' + st.state, 'data-dhcp-step': st.id, 'data-state': st.state }, [
      h('div', { class: 'gdh-step-h' }, [
        h('span', { class: 'gdh-step-n', 'aria-hidden': 'true', text: st.state === 'done' ? '✓' : String(st.n) }),
        h('span', { class: 'gdh-step-t', text: t(st.key) }),
        st.state === 'current' ? U.tag('blue', t('gdh.step.now')) : null,
      ]),
      st.state === 'current' ? h('div', { class: 'gdh-step-b' }, stepBody(g, d, st)) : null,
    ]));
    return h('div', { class: 'gdh-wizard', 'data-dhcp-wizard': String(cur) }, [
      h('h4', { class: 'gdh-h4', text: t(cur > steps.length ? 'gdh.wizard.done' : 'gdh.wizard.title') }),
      h('ol', { class: 'gdh-steps' }, items),
    ]);
  }

  // ─── Settings ─────────────────────────────────────────────────────────
  function field(fid, label, input, help) {
    return h('div', { class: 'gwu-field' }, [h('label', { for: fid, text: label }), input, help ? h('p', { class: 'form-hint', id: fid + '-help', text: help }) : null]);
  }
  function settingsForm(g, d, wizardMode) {
    const id = g.peer_id;
    const e = entry(id);
    const s = d.settings;
    const f = e.form || { rangeStart: s.rangeStart, rangeEnd: s.rangeEnd, excludes: K.fmtExcludes(s.excludes), leaseKnownH: s.leaseKnownH, leaseNewH: s.leaseNewH, dns: s.dns, dnsServers: (s.dnsServers || []).join(', ') };
    e.form = f;
    const input = (key, type, attrs) => {
      const n = h('input', { type, id: 'gdh-f-' + key, class: 'input', 'data-fk': 'gdh-f-' + key, value: String(f[key] == null ? '' : f[key]), ...(attrs || {}) });
      n.addEventListener('input', () => { f[key] = n.value; });
      return n;
    };
    const ip = { inputmode: 'decimal', autocomplete: 'off', spellcheck: 'false' };
    const dns = h('select', { id: 'gdh-f-dns', class: 'input', 'data-fk': 'gdh-f-dns' }, ['auto', 'router', 'custom'].map((m) => h('option', { value: m, text: t('gdh.form.dns_' + m), selected: f.dns === m })));
    dns.addEventListener('change', () => { f.dns = dns.value; changed(); });
    const msg = h('p', { class: 'gwu-form-msg', role: 'alert', hidden: true });
    const save = btn(t('gdh.form.save'), 'gdh-save', 'btn-primary btn-sm', () => {
      const ex = K.parseExcludes(f.excludes);
      const servers = String(f.dnsServers || '').split(/[\s,;]+/).filter(Boolean);
      if (!K.isV4(f.rangeStart) || !K.isV4(f.rangeEnd)) { msg.hidden = false; msg.textContent = t('gdh.form.bad_range'); return Promise.resolve(); }
      if (!ex) { msg.hidden = false; msg.textContent = t('gdh.form.bad_excludes'); return Promise.resolve(); }
      if (f.dns === 'custom' && (!servers.length || servers.length > 2 || !servers.every(K.isV4))) { msg.hidden = false; msg.textContent = t('gdh.form.bad_dns'); return Promise.resolve(); }
      msg.hidden = true;
      const body = { rangeStart: f.rangeStart.trim(), rangeEnd: f.rangeEnd.trim(), excludes: ex, leaseKnownH: Number(f.leaseKnownH), leaseNewH: Number(f.leaseNewH), dns: f.dns };
      if (f.dns === 'custom') body.dnsServers = servers;
      return act(id, 'PUT', '/dhcp', body, 'gdh.form.saved').then(() => { e.form = null; changed(); });
    });
    const suggest = wizardMode ? btn(t('gdh.form.suggest'), 'gdh-suggest', 'btn-ghost btn-sm', () => U.api('GET', url(id, '/dhcp/suggest')).then((j) => {
      const r = j.suggest && j.suggest.range;
      if (r) { f.rangeStart = r.start; f.rangeEnd = r.end; changed(); }
    }, (err) => D.alert({ message: errText(err), danger: true }))) : null;
    const net = d.net || d.netNow;
    return h('div', { class: 'gdh-form', 'data-dhcp-form': '' }, [
      net ? para('gdh.form.net', { subnet: net.subnet, self: net.self, router: net.router }, 'gwe-d gwe-muted') : U.note('warn', [t('gdh.form.no_net')]),
      h('div', { class: 'gwu-form' }, [
        field('gdh-f-rangeStart', t('gdh.form.range_start'), input('rangeStart', 'text', { ...ip, placeholder: t('gdh.form.ip_ph') })),
        field('gdh-f-rangeEnd', t('gdh.form.range_end'), input('rangeEnd', 'text', { ...ip, placeholder: t('gdh.form.ip_ph') }), t('gdh.form.range_help')),
        field('gdh-f-excludes', t('gdh.form.excludes'), input('excludes', 'text', { ...ip, placeholder: t('gdh.form.excludes_ph') }), t('gdh.form.excludes_help')),
        field('gdh-f-leaseKnownH', t('gdh.form.lease_known'), input('leaseKnownH', 'number', { min: '1', max: '720', step: '1' }), t('gdh.form.lease_known_help')),
        field('gdh-f-leaseNewH', t('gdh.form.lease_new'), input('leaseNewH', 'number', { min: '1', max: '720', step: '1' }), t('gdh.form.lease_new_help')),
        field('gdh-f-dns', t('gdh.form.dns'), dns, t(d.dnsFilter ? 'gdh.form.dns_help_filter' : 'gdh.form.dns_help_nofilter')),
        f.dns === 'custom' ? field('gdh-f-dnsServers', t('gdh.form.dns_servers'), input('dnsServers', 'text', ip), t('gdh.form.dns_servers_help')) : null,
      ]),
      d.pools && d.pools.size ? para('gdh.form.pool_size', { n: d.pools.size }, 'gwe-d gwe-muted') : null,
      (d.problems || []).length ? U.note('warn', (d.problems || []).map((p) => h('div', { text: has('gdh.err.' + p.code) ? t('gdh.err.' + p.code) : p.code }))) : null,
      msg,
      h('div', { class: 'gwe-actions' }, [save, suggest]),
    ]);
  }

  // ─── Reservations ─────────────────────────────────────────────────────
  function reservationsBlock(g, d, wizardMode) {
    const id = g.peer_id;
    const e = entry(id);
    const cur = e.res || (d.settings.reservations || []).map((r) => ({ ...r, on: true }));
    e.res = cur;
    const rows = cur.map((r) => {
      const cb = h('input', { type: 'checkbox', checked: r.on !== false, 'aria-label': t('gdh.res.keep', { name: r.name || r.mac }) });
      cb.addEventListener('change', () => { r.on = cb.checked; });
      return h('tr', { 'data-dhcp-res': r.mac }, [
        h('td', null, cb), h('td', { text: r.name || '—' }), h('td', { text: r.ip }), h('td', { class: 'gdh-mono', text: r.mac }),
        h('td', null, [r.guest ? U.tag('blue', t('gdh.res.guest')) : null, r.randomMac ? U.tag('amber', t('gdh.res.random')) : null, r.online ? U.tag('green', t('gdh.res.online')) : null]),
      ]);
    });
    const table = h('div', { class: 'gwl-log-wrap' }, h('table', { class: 'gwl-log gdh-table' }, [
      h('thead', null, h('tr', null, ['gdh.res.col.keep', 'gdh.res.col.name', 'gdh.res.col.ip', 'gdh.res.col.mac', 'gdh.res.col.tags'].map((k) => h('th', { scope: 'col', text: t(k) })))),
      h('tbody', null, rows.length ? rows : h('tr', null, h('td', { colspan: '5', text: t('gdh.res.empty') }))),
    ]));
    const fromWatch = btn(t('gdh.res.from_watch'), 'gdh-res-watch', 'btn-ghost btn-sm', () => U.api('GET', url(id, '/dhcp/suggest')).then((j) => {
      const have = new Set(cur.map((r) => r.mac));
      const ips = new Set(cur.map((r) => r.ip));
      ((j.suggest && j.suggest.reservations) || []).forEach((x) => {
        if (have.has(x.mac) || ips.has(x.ip)) return;
        cur.push({ mac: x.mac, ip: x.ip, name: x.name, guest: x.guest, randomMac: x.randomMac, online: x.online, on: !!x.suggested });
      });
      changed();
    }, (err) => D.alert({ message: errText(err), danger: true })));
    const mac = h('input', { type: 'text', class: 'input', id: 'gdh-add-mac', placeholder: t('gdh.res.mac_ph'), autocomplete: 'off', spellcheck: 'false' });
    const ip = h('input', { type: 'text', class: 'input', id: 'gdh-add-ip', placeholder: t('gdh.form.ip_ph'), inputmode: 'decimal', autocomplete: 'off', spellcheck: 'false' });
    const name = h('input', { type: 'text', class: 'input', id: 'gdh-add-name', placeholder: t('gdh.res.name_ph'), maxlength: '60' });
    const add = btn(t('gdh.res.add'), 'gdh-res-add', 'btn-ghost btn-sm', () => {
      const m = String(mac.value || '').trim().toLowerCase().replace(/-/g, ':');
      if (!/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(m) || !K.isV4(ip.value)) { D.alert({ message: t('gdh.res.bad'), danger: true }); return; }
      cur.push({ mac: m, ip: ip.value.trim(), name: name.value.trim() || null, on: true });
      changed();
    });
    const save = btn(t(wizardMode ? 'gdh.res.save_checked' : 'gdh.res.save'), 'gdh-res-save', 'btn-primary btn-sm', () => {
      const keep = cur.filter((r) => r.on !== false).map((r) => ({ mac: r.mac, ip: r.ip, name: r.name || undefined, guest: !!r.guest }));
      const body = { reservations: keep };
      if (wizardMode) body.reservationsChecked = true;
      const go = () => act(id, 'PUT', '/dhcp', body, 'gdh.res.saved').then(() => { e.res = null; changed(); });
      const used = K.usedByOthers(d, keep);
      if (!used.length) return go();
      return D.confirm({ title: t('gdh.res.used_title'), message: t('gdh.res.used', { list: used.map((x) => t('gdh.res.used_row', x)).join(', ') }), okLabel: t('gdh.res.save') }).then((yes) => (yes ? go() : null));
    });
    return h('div', { class: 'gdh-res', 'data-dhcp-reservations': '' }, [
      para('gdh.res.lead', null, 'gwe-d gwe-muted'),
      table,
      h('div', { class: 'gdh-add' }, [mac, ip, name, add]),
      h('div', { class: 'gwe-actions' }, [save, fromWatch]),
    ]);
  }

  // ─── Step 4: Ausfallschutz ────────────────────────────────────────────
  function weakNode(d) {
    const s = d.settings;
    const w = K.weakNote(d);
    const hv = d.ha || {};
    const text = t('gdh.weak.text', { known: tk(K.hours(s.leaseKnownH)), fresh: tk(K.hours(s.leaseNewH)) });
    if (w === 'protected') return U.note('info', [h('strong', { text: t('gdh.ha.protected_title') + ' ' }), t('gdh.ha.protected_text')]);
    if (w === 'one_left') return U.note('warn', [h('strong', { text: t('gdh.ha.one_left_title') + ' ' }), t('gdh.ha.one_left_text') + ' ' + text]);
    if (w === 'member') return U.note('info', [t('gdh.ha.member_' + hv.role, { name: hv.primaryName || '—' })]);
    return U.note('warn', [h('strong', { text: t('gdh.weak.title') + ' ' }), text]);
  }

  function haForm(g, d, onDone) {
    const id = g.peer_id;
    const hv = d.ha || {};
    const sel = (role) => {
      const opts = K.haOptions(d, role);
      const n = h('select', { id: 'gdh-ha-' + role, class: 'input', 'data-fk': 'gdh-ha-' + role }, [
        h('option', { value: '', text: t('gdh.ha.none') }),
        ...opts.map((o) => h('option', { value: String(o.id), selected: o.selected, disabled: !o.ok, text: o.ok ? o.name : o.name + ' – ' + t(o.reasonKey) })),
      ]);
      return n;
    };
    const sb = sel('standby');
    const bk = sel('backup');
    const reasons = (hv.candidates || []).filter((c) => !c.ok).map((c) => h('li', { 'data-dhcp-ha-cand': String(c.id) }, [h('strong', { text: (c.name || '#' + c.id) + ': ' }), (c.reasons || []).map((r) => t('gdh.ha.why.' + r)).join(' · ')]));
    const save = btn(t('gdh.ha.save'), 'gdh-ha-save', 'btn-primary btn-sm', () => {
      if (!sb.value && bk.value) { D.alert({ message: t('gdh.err.ha_backup_needs_standby'), danger: true }); return Promise.resolve(); }
      return act(id, 'PUT', '/dhcp/ha', { standby: sb.value ? Number(sb.value) : null, backup: bk.value ? Number(bk.value) : null }, 'gdh.ha.saved').then(onDone);
    });
    return h('div', { class: 'gdh-ha-form', 'data-dhcp-ha-form': '' }, [
      h('div', { class: 'gwu-form' }, [
        field('gdh-ha-standby', t('gdh.ha.role_standby'), sb, t('gdh.ha.role_standby_help')),
        field('gdh-ha-backup', t('gdh.ha.role_backup'), bk, t('gdh.ha.role_backup_help')),
      ]),
      reasons.length ? details(t('gdh.ha.why_title'), [h('ul', { class: 'gdh-log' }, reasons)]) : null,
      para('gdh.ha.ports', { port: hv.port || 8647 }, 'gwe-d gwe-muted'),
      h('div', { class: 'gwe-actions' }, [save, U.guide('feat.dhcp')]),
    ]);
  }

  function haSection(g, d) {
    const id = g.peer_id;
    const e = entry(id);
    const hv = d.ha || {};
    const s = d.settings;
    if (hv.role && hv.role !== 'primary') {
      // this gateway is a partner: show its part, the settings live on the primary
      const me = (hv.members || []).find((m) => m.id === id) || {};
      const ln = K.haMemberLine(me);
      return h('div', { class: 'gdh-ha', 'data-dhcp-ha': hv.role }, [
        h('h4', { class: 'gdh-h4', text: t('gdh.ha.title') }),
        kv([
          [t('gdh.ha.kv.role'), U.tag('blue', t('gdh.ha.role.' + hv.role))],
          [t('gdh.ha.kv.state'), h('span', { 'data-dhcp-ha-state': me.state || '', text: t(ln.key, ln.params) })],
          [t('gdh.ha.kv.primary'), h('a', { href: '#gw/' + encodeURIComponent(String(hv.primaryId)) + '/lte', text: hv.primaryName || '—' })],
        ]),
      ]);
    }
    if (s.stage !== 'on' || !hv.homeSize || hv.homeSize < 2) {
      return hv.homeSize >= 2 && s.stage !== 'off' ? h('div', { class: 'gdh-ha', 'data-dhcp-ha': 'later' }, [h('h4', { class: 'gdh-h4', text: t('gdh.ha.title') }), para('gdh.ha.after_on', null, 'gwe-d gwe-muted')]) : null;
    }
    const nodes = [h('h4', { class: 'gdh-h4', text: t('gdh.ha.title') }), para('gdh.ha.lead', null, 'gwe-d gwe-muted')];
    const pr = hv.primaryReady || {};
    if (!pr.capable || !pr.platform) {
      nodes.push(U.note('info', [t(!pr.capable ? 'gdh.ha.primary_update' : 'gdh.ha.primary_platform', { min: hv.minGateway || '—', reason: pr.platformReason || '—' })]));
      return h('div', { class: 'gdh-ha', 'data-dhcp-ha': 'unavailable' }, nodes);
    }
    if (!hv.configured) {
      nodes.push(para('gdh.ha.how', null, 'gwe-d'));
      nodes.push(e.haOpen ? haForm(g, d, () => { e.haOpen = false; changed(); }) : h('div', { class: 'gwe-actions' }, [btn(t('gdh.ha.setup'), 'gdh-ha-setup', 'btn-primary btn-sm', () => { e.haOpen = true; changed(); }), U.guide('feat.dhcp')]));
      return h('div', { class: 'gdh-ha', 'data-dhcp-ha': 'off' }, nodes);
    }
    K.haNotices(d).forEach((n) => nodes.push(U.note(n.tone, [t(n.key, { ...n.params, at: n.params.at ? clock(n.params.at) : '—' })])));
    const rows = (hv.members || []).map((m) => {
      const ln = K.haMemberLine(m);
      const facts = [];
      if (!m.online) facts.push(t('gdh.ha.f.last_seen', { at: m.lastSeen ? clock(m.lastSeen) : '—' }));
      else if (m.role !== 'backup' && m.beat) facts.push(t(m.beat.ok ? 'gdh.ha.f.channel_ok' : (m.beat.error === 'tls' ? 'gdh.ha.f.channel_tls' : 'gdh.ha.f.channel_no')));
      if (m.online && m.role !== 'backup' && m.beat && m.beat.skewS != null) facts.push(t('gdh.ha.f.skew', { s: K.skew(m.beat.skewS) }));
      if (m.leases) facts.push(t('gdh.ha.f.leases', { n: m.leases.n }));
      if (m.role === 'standby') facts.push(t('gdh.ha.f.takes_over'));
      if (m.role === 'backup') facts.push(t('gdh.ha.f.no_jump'));
      return h('tr', { 'data-dhcp-ha-member': m.role, 'data-state': m.state || '' }, [
        h('td', null, [m.id === id ? h('strong', { text: m.name || '—' }) : h('a', { href: '#gw/' + encodeURIComponent(String(m.id)) + '/lte', text: m.name || '—' })]),
        h('td', null, U.tag(m.role === 'primary' ? 'green' : (m.role === 'standby' ? 'blue' : 'grey'), t('gdh.ha.role.' + m.role))),
        h('td', null, [U.tag(ln.tone, t(ln.key, ln.params))]),
        h('td', { class: 'gwe-muted', text: facts.join(' · ') || '—' }),
      ]);
    });
    nodes.push(h('div', { class: 'gwl-log-wrap' }, h('table', { class: 'gwl-log gdh-table gdh-ha-table' }, [
      h('thead', null, h('tr', null, ['gdh.ha.col.gateway', 'gdh.ha.col.role', 'gdh.ha.col.state', 'gdh.ha.col.facts'].map((k) => h('th', { scope: 'col', text: t(k) })))),
      h('tbody', null, rows),
    ])));
    const sy = K.haSyncLine(d);
    nodes.push(kv([
      [t('gdh.ha.kv.mode'), h('span', { text: t('gdh.ha.mode') })],
      [t('gdh.ha.kv.sync'), h('span', { 'data-dhcp-ha-sync': (d.ha.sync && d.ha.sync.state) || '' }, [U.tag(sy.tone, t(sy.key, { ...sy.params, at: sy.params.at ? clock(sy.params.at) : '—' }))])],
      [t('gdh.ha.kv.serving'), h('span', { text: hv.serving ? hv.serving.name + ' (' + t('gdh.ha.role.' + hv.serving.role) + ')' : '—' })],
    ]));
    // backup: never on its own — the button, only when primary and standby are both gone for 2 minutes
    const b = hv.backup || {};
    if (b.why !== 'no_backup') {
      const go = btn(t('gdh.ha.backup.button'), 'gdh-ha-backup', b.canActivate ? 'btn-danger btn-sm' : 'btn-ghost btn-sm', () => D.confirm({ title: t('gdh.ha.backup.title'), message: t('gdh.ha.backup.confirm'), danger: true, okLabel: t('gdh.ha.backup.ok') }).then((yes) => (yes ? act(id, 'POST', '/dhcp/ha/activate-backup', undefined, 'gdh.ha.backup.sent') : null)), !b.canActivate);
      nodes.push(h('div', { class: 'gdh-ha-backup' }, [go, para('gdh.ha.backup.why_' + (b.why || 'ok'), { s: b.waitS || '—' }, 'gwe-d gwe-muted')]));
    }
    nodes.push(e.haOpen ? haForm(g, d, () => { e.haOpen = false; changed(); }) : h('div', { class: 'gwe-actions' }, [
      btn(t('gdh.ha.change'), 'gdh-ha-change', 'btn-ghost btn-sm', () => { e.haOpen = true; changed(); }),
      btn(t('gdh.ha.off'), 'gdh-ha-off', 'btn-ghost btn-sm', () => D.confirm({ title: t('gdh.ha.off_title'), message: t('gdh.ha.off_confirm'), okLabel: t('gdh.ha.off') }).then((yes) => (yes ? act(id, 'PUT', '/dhcp/ha', { standby: null, backup: null }, 'gdh.ha.saved') : null))),
      U.guide('feat.dhcp'),
    ]));
    return h('div', { class: 'gdh-ha', 'data-dhcp-ha': 'on' }, nodes);
  }

  // ─── Leases, log, fallback ────────────────────────────────────────────
  function leasesBlock(d) {
    const l = (d.leases && d.leases.list) || [];
    const rows = l.map((x) => h('tr', { 'data-dhcp-lease': x.ip }, [
      h('td', { text: x.ip }), h('td', { text: x.name || x.hostname || '—' }), h('td', { class: 'gdh-mono', text: x.mac }),
      h('td', null, [x.reserved ? U.tag('green', t('gdh.lease.reserved')) : null, x.guest ? U.tag('blue', t('gdh.res.guest')) : null, x.new ? U.tag('grey', t('gdh.lease.new')) : null]),
      h('td', { text: clock(x.expires) }),
    ]));
    return h('div', { class: 'gdh-leases' }, [
      h('h4', { class: 'gdh-h4', text: t('gdh.lease.title', { n: l.length }) }),
      d.leases && d.leases.at ? para('gdh.lease.at', { at: clock(d.leases.at) }, 'gwe-d gwe-muted') : null,
      h('div', { class: 'gwl-log-wrap' }, h('table', { class: 'gwl-log gdh-table' }, [
        h('thead', null, h('tr', null, ['gdh.lease.col.ip', 'gdh.lease.col.name', 'gdh.lease.col.mac', 'gdh.lease.col.tags', 'gdh.lease.col.until'].map((k) => h('th', { scope: 'col', text: t(k) })))),
        h('tbody', null, rows.length ? rows : h('tr', null, h('td', { colspan: '5', text: t('gdh.lease.empty') }))),
      ])),
    ]);
  }
  function logBlock(e) {
    const items = (e.log || []).slice(0, 20);
    if (!items.length) return null;
    return details(t('gdh.log.title'), [h('ul', { class: 'gdh-log' }, items.map((x) => h('li', { 'data-dhcp-event': x.kind }, [
      h('span', { class: 'gwe-muted', text: clock(x.at) + ' · ' }), has('gdh.log.' + x.kind) ? t('gdh.log.' + x.kind) : x.kind,
    ])))]);
  }
  function fallback(g, d) {
    const id = g.peer_id;
    return btn(t('gdh.back.button'), 'gdh-back', 'btn-danger btn-sm', () => {
      const dlg = D.dialog({ title: t('gdh.back.title'), wide: true });
      dlg.box.classList.add('gdh-back-dlg');
      [para('gdh.back.lead'), list(lines('gdh.back.s', 5)), routerGuide('on')].forEach((n) => dlg.body.appendChild(n));
      dlg.foot.appendChild(h('button', { type: 'button', class: 'btn btn-ghost', text: t('common.cancel'), on: { click: () => dlg.close(false) } }));
      const ok = h('button', { type: 'button', class: 'btn btn-danger', 'data-fk': 'gdh-back-ok', text: t('gdh.back.confirm'), on: { click: () => dlg.close(true) } });
      dlg.foot.appendChild(ok);
      ok.focus();
      return dlg.promise.then((yes) => (yes === true ? act(id, 'POST', '/dhcp/stop', undefined, 'gdh.back.sent') : null));
    });
  }

  function haRoleOf(d, gid) {
    const m = ((d.ha && d.ha.members) || []).find((x) => x.id === gid);
    return m && m.role !== 'primary' ? m.role : null;
  }

  // ─── Two gateways hand out addresses ──────────────────────────────────
  /** At the top of the tab, null when only one does it. */
  function twiceNote(g) {
    const d = entry(g.peer_id).data;
    const others = (d && d.twice) || [];
    if (!others.length) return null;
    const many = others.length > 1;
    const p = { me: g.name || '—', other: others.map((x) => x.name || '—').join(', '), n: others.length + 1 };
    const off = btn(t('gdh.twice.here'), 'gdh-twice-off', 'btn-primary', () => D.confirm({ title: t('gdh.twice.ask', p), message: K.twiceLines(d, p.me).map((x) => t(x.key, x.params)), danger: true, okLabel: t('gdh.twice.ok') })
      .then((yes) => (yes ? act(g.peer_id, 'POST', '/dhcp/stop', undefined, d.online === false ? 'gdh.twice.sent_later' : 'gdh.twice.sent') : null)));
    // one that is deactivated goes on, but has no page to switch it off
    const out = others.filter((x) => x.enabled === false).map((x) => ' ' + t('gdh.twice.disabled', { name: x.name || '—' })).join('');
    const note = U.bigNote('warn', 'warn', t(many ? 'gdh.twice.title_more' : 'gdh.twice.title', p), t(many ? 'gdh.twice.text_more' : 'gdh.twice.text', p) + out,
      [off, ...others.filter((x) => x.enabled !== false).map((x) => h('a', { class: 'btn btn-ghost', href: '#gw/' + encodeURIComponent(String(x.id)) + '/lte', text: t('gdh.twice.to', { name: x.name || '—' }) }))]);
    note.setAttribute('data-dhcp-twice', String(others.length));
    return note;
  }

  // ─── The first gateway is offline, its partner hands out the addresses ──
  function takeNote(g) {
    const e = entry(g.peer_id);
    const s = e.data && e.data.ha && e.data.ha.takeOver;
    if (!s || !s.can) return null;
    const first = (e.data.ha.members || []).find((m) => m.role === 'primary');
    const since = (first && first.lastSeen) || '-';
    if (e.takeWaits === since) return null; // „Warten“ for this time it is offline
    const p = { old: g.name || '—', name: s.name || '—' };
    const moves = t(s.reservations > 1 ? 'gdh.take.moves' : s.reservations ? 'gdh.take.moves_one' : 'gdh.take.moves_none', { n: s.reservations });
    const note = U.bigNote('warn', 'warn', t('gdh.take.title', p), t('gdh.take.text', { ...p, moves }), [
      btn(t('gdh.take.button', p), 'gdh-take', 'btn-primary', () => U.api('POST', url(g.peer_id, '/dhcp/ha/take-over'), {}).then(() => { U.toast(t('gdh.take.sent', p)); return refresh(g.peer_id); }, (err) => { D.alert({ message: errText(err), danger: true }); return refresh(g.peer_id); })),
      btn(t('gdh.take.wait'), 'gdh-take-wait', 'btn-ghost', () => { e.takeWaits = since; changed(); })]);
    note.setAttribute('data-dhcp-take', String(s.id));
    return note;
  }

  // ═══ The card ═══════════════════════════════════════════════════════════
  function card(g) {
    const id = g.peer_id;
    const e = entry(id);
    const d = e.data;
    const sec = (children, right) => {
      const c = U.card(t('gdh.title'), right, { id: 'gdh-card', cls: 'gwu-card gdh-card' });
      c.card.setAttribute('data-dhcp', '');
      children.filter(Boolean).forEach((n) => c.body.appendChild(n));
      return c.card;
    };
    if (!d) {
      if (!e.inflight && !e.err) load(id, false).then(changed, changed);
      return sec([e.err ? U.note('crit', [errText(e.err)]) : h('p', { class: 'gwe-loading', role: 'status', text: t('gwe.loading') })]);
    }
    const tag = K.statusTag(d);
    const s = d.settings;
    const status = d.status || {};
    const nodes = [para('gdh.lead')];
    if (!d.capable) {
      nodes.push(U.note('info', [t(d.supported ? 'gdh.not_reported' : 'gdh.needs_update', { min: d.minGateway || '—' })]));
      if (!d.supported) nodes.push(h('div', { class: 'gwe-actions' }, [U.whatsNew(g)]));
      nodes.push(U.note('warn', [h('strong', { text: t('gdh.weak.title') + ' ' }), t('gdh.weak.text', { known: tk(K.hours(s.leaseKnownH)), fresh: tk(K.hours(s.leaseNewH)) })]));
      return sec(nodes, U.tag(tag.tone, t(tag.key)));
    }
    // the weak point of step 3 — always visible; with the failover running on two gateways it is defused, with
    // only one of them left the warning is back (step 4)
    nodes.push(weakNode(d));
    // role in the home network: exactly one gateway
    const home = (d.home && d.home.gateways) || [];
    if (home.length > 1) {
      nodes.push(h('div', { class: 'gdh-role', 'data-dhcp-role': '' }, [
        para('gdh.role.lead', null, 'gwe-d gwe-muted'),
        h('ul', { class: 'gwu-home' }, home.map((x) => h('li', { class: 'gwu-home-row', 'data-dhcp-home': String(x.id) }, [
          x.me ? h('strong', { class: 'gwu-home-n', text: x.name || '—' }) : h('a', { class: 'gwu-home-n', href: '#gw/' + encodeURIComponent(String(x.id)) + '/lte', text: x.name || '—' }),
          x.stage !== 'off' ? U.tag('green', t('gdh.role.has')) : (haRoleOf(d, x.id) ? U.tag('blue', t('gdh.ha.role.' + haRoleOf(d, x.id))) : (x.capable ? U.tag('grey', t('gdh.role.can')) : U.tag('grey', t('gdh.role.cannot')))),
        ]))),
      ]));
    }
    if (s.stage !== 'off') {
      const st = K.stateLine(d);
      const dnsText = (d.dnsShown || []).join(', ') || '—';
      nodes.push(kv([
        [t('gdh.kv.state'), h('span', { 'data-dhcp-state': status.state || '', text: tk(st) })],
        [t('gdh.kv.foreign'), h('span', { text: status.foreign ? t(status.foreign.seen ? (status.foreign.servers && status.foreign.servers.some((x) => x.router) ? 'gdh.foreign.router' : 'gdh.foreign.other') : 'gdh.foreign.none', { ip: (status.foreign.servers && status.foreign.servers[0] && status.foreign.servers[0].ip) || '—' }) : '—' })],
        [t('gdh.kv.leases'), h('span', { text: status.leases ? t('gdh.kv.leases_v', { n: status.leases.active, m: status.leases.sinceStart }) : '—' })],
        [t('gdh.kv.range'), h('span', { text: s.rangeStart ? s.rangeStart + ' – ' + s.rangeEnd + (s.excludes.length ? ' (' + t('gdh.kv.minus', { x: K.fmtExcludes(s.excludes) }) + ')' : '') : '—' })],
        [t('gdh.kv.router'), h('span', { text: d.net ? d.net.router : '—' })],
        [t('gdh.kv.dns'), h('span', { text: dnsText + ' · ' + t(s.dns === 'auto' ? (d.dnsFilter ? 'gdh.kv.dns_filter' : 'gdh.kv.dns_router') : 'gdh.form.dns_' + s.dns) })],
        [t('gdh.kv.lease'), h('span', { text: t('gdh.kv.lease_v', { known: tk(K.hours(s.leaseKnownH)), fresh: tk(K.hours(s.leaseNewH)) }) })],
        [t('gdh.kv.reservations'), h('span', { text: String((s.reservations || []).length) })],
        status.kea && status.kea.version ? [t('gdh.kv.kea'), h('span', { text: status.kea.version })] : null,
      ]));
      if (status.foreign && status.foreign.alarm) nodes.push(U.note('crit', [h('strong', { text: t('gdh.foreign_alarm.title') + ' ' }), t('gdh.foreign_alarm.text')]));
      if (status.address && status.address.ok === false) nodes.push(U.note('crit', [h('strong', { text: t('gdh.nostatic.title') + ' ' }), t('gdh.nostatic.text')]));
    } else if (d.readiness && d.readiness.role && !(d.ha && d.ha.role)) {
      nodes.push(U.note('info', [t('gdh.role.other', { name: d.readiness.role.name || '—' })]));
    }
    nodes.push(haSection(g, d));
    // the guided switch-over until the gateway hands out addresses and devices got one
    if (K.current(d) <= K.STEPS.length && !(d.readiness && d.readiness.role && s.stage === 'off')) {
      if (s.stage === 'off' && !e.open) {
        nodes.push(h('div', { class: 'gwe-actions' }, [btn(t('gdh.setup'), 'gdh-setup', 'btn-primary btn-sm', () => { e.open = true; changed(); }), U.guide('feat.dhcp')]));
      } else nodes.push(wizard(g, d));
    }
    if (s.stage === 'on' && K.current(d) > K.STEPS.length - 1) {
      nodes.push(details(t('gdh.settings.title'), [settingsForm(g, d, false)]));
      nodes.push(details(t('gdh.res.title', { n: (s.reservations || []).length }), [reservationsBlock(g, d, false)]));
    }
    if (s.stage !== 'off') {
      nodes.push(leasesBlock(d));
      nodes.push(logBlock(e));
      nodes.push(h('div', { class: 'gwe-actions gdh-back' }, [fallback(g, d), U.guide('feat.dhcp')]));
    }
    nodes.push(h('p', { class: 'gwe-d gwe-muted', text: t('gdh.ipv6') }));
    nodes.push(h('p', { class: 'gwe-d gwe-muted gdh-later', text: t('gdh.later_ha') }));
    return sec(nodes, U.tag(tag.tone, t(tag.key)));
  }

  /** Fresh data and a redraw of the tab (after a change elsewhere). */
  function refresh(id) { return load(id, true).then(changed, changed); }

  window.GCGatewayDhcp = { card, twiceNote, takeNote, load, refresh, onChange, _cache: cache };
})();
