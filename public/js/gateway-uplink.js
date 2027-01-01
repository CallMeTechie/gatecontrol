'use strict';

// Gateway detail › tab "Notleitung & DHCP" (docs/feature-uplink-failover.md): the backup line of this gateway
// over any LTE/5G router in the home network — state ("Notleitung bereit" / "über LTE"), the backup router, the
// last test, the data volume, what this gateway can do (self-test, gateway-platform.js), the greyed card of
// the later DHCP / house failover, the settings with short help, the overview of all gateways and the
// event log. gateway-edge.js builds the tab bar and hands the tab to this module. Data: the admin API
// /api/v1/gateways/:id/uplink (session + CSRF, routes/api/gatewayUplink.js).
//
// Addresses (backup router, own second address) appear in the settings fields only — never in the
// state, the lists or the log.
//
//   window.GCGatewayUplink.mount(box, g, tab, ctx)  → fills `box` with the tab 'lte'
//   window.GCGatewayUplink.badge(node, id)          → the badge of the tab
//   window.GCGatewayUplink.prefetch(g) / unmount()
//
// Pure rules live in gateway-uplink-kit.js. Nothing here uses innerHTML.
(function () {
  const E = window.GCGatewayEdge;
  const K = window.GCGatewayUplinkKit;
  const D = window.GCDialog;
  if (!E || !E.ui || !K || !D) return;
  const U = E.ui;
  const h = D.el;
  const t = U.t;
  const API = '/api/v1/gateways/';
  const LANG = U.LANG;

  function url(id, rest) { return API + encodeURIComponent(String(id)) + (rest || ''); }
  function has(key) { return t(key) !== key; }
  function errText(e) {
    const code = e && e.code;
    if (code && has('gwu.err.' + code)) return t('gwu.err.' + code);
    return U.errText(e);
  }
  function clock(ms) { return ms ? U.fmtTime(new Date(ms).toISOString(), false) : '—'; }
  /** parameters of the kit: nested keys become text, times and byte counts are formatted */
  function tp(p) {
    const out = {};
    Object.keys(p || {}).forEach((k) => {
      const v = p[k];
      if (v && typeof v === 'object' && v.key) out[k] = t(v.key, tp(v.params));
      else if (k === 'at') out[k] = clock(v);
      else if (k === 'bytes' || k === 'limit') out[k] = K.fmtBytes(v, LANG);
      else out[k] = v == null ? '—' : v;
    });
    return out;
  }
  function line(parts) { return parts.map((p) => t(p.key, tp(p.params))).join(' · '); }

  // ─── Data cache ───────────────────────────────────────────────────────
  const cache = {};
  let cur = null;
  let timer = null;

  function entry(id) { const k = String(id); if (!cache[k]) cache[k] = { data: null, err: null, at: 0, inflight: null, log: { items: null, more: false, err: null }, form: null }; return cache[k]; }
  function load(id, force) {
    const e = entry(id);
    if (e.inflight) return e.inflight;
    if (!force && e.data && Date.now() - e.at < 8000) return Promise.resolve(e.data);
    e.inflight = U.api('GET', url(id, '/uplink')).then((j) => {
      e.data = j.uplink; e.err = null; e.at = Date.now(); e.inflight = null;
      return e.data;
    }, (err) => { e.err = err; e.inflight = null; throw err; });
    return e.inflight;
  }
  function loadLog(id, more) {
    const lg = entry(id).log;
    const last = more && lg.items && lg.items.length ? lg.items[lg.items.length - 1].id : null;
    return U.api('GET', url(id, '/uplink/events' + (last ? '?before=' + last : ''))).then((j) => {
      lg.items = more && lg.items ? lg.items.concat(j.events || []) : (j.events || []);
      lg.more = !!j.more; lg.err = null;
    }, (err) => { lg.err = err; });
  }
  function redraw() {
    if (!cur || !cur.box.isConnected) return;
    // typing in the settings: the next poll does not take the field away. A checkbox or radio does not hold the
    // redraw back – its state lives in the cards' caches and the focus comes back (data-fk); otherwise a tick would
    // only show its effect (e.g. an enabled button) with some later redraw
    const a = document.activeElement;
    if (cur.box.contains(a) && /^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName) && !(a.tagName === 'INPUT' && /^(checkbox|radio)$/i.test(a.type))) return;
    const fk = cur.box.contains(document.activeElement) ? U.focusKey() : null;
    draw();
    U.restoreFocus(cur.box, fk);
  }
  function badges(id) { if (E.fillBadges) E.fillBadges(document, id); }
  // „Was dieses Gateway kann“ and the overview of all gateways (gateway-platform.js)
  const P = window.GCGatewayPlatform || null;
  // „Adressvergabe (DHCP)“ (gateway-dhcp.js): the card „DHCP“ with the assistant
  const DH = window.GCGatewayDhcp || null;
  // „Haus-Failover“ (gateway-house.js): the card with router address, roles, devices and status
  const HF = window.GCGatewayHouse || null;
  // „Aus der Sicherung“ (gateway-from-backup.js): what a restore put down for a person to decide
  const FB = window.GCGatewayFromBackup || null;
  function reloadPlatform(id) {
    if (FB) FB.load(id, true).then(redraw, () => {});
    if (!P) return Promise.resolve();
    return Promise.all([P.load(id, true), P.loadOverview(true), DH ? DH.load(id, true) : null, HF ? HF.load(id, true) : null]).catch(() => {});
  }
  function reload(id) {
    return Promise.all([load(id, true), loadLog(id, false), reloadPlatform(id)]).then(() => { redraw(); badges(id); }, () => redraw());
  }
  // every 10 s while the tab is open: the gateway checks at that pace
  function schedule() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!cur) return;
    timer = setTimeout(() => {
      timer = null;
      if (!cur || !cur.box.isConnected) return;
      reload(cur.g.peer_id).finally(schedule);
    }, 10000);
  }
  function fail(e) { D.alert({ message: errText(e), danger: true }); redraw(); }
  function actBtn(label, fk, cls, run) {
    const b = h('button', { type: 'button', class: 'btn ' + (cls || 'btn-ghost btn-sm'), 'data-fk': fk, text: label });
    b.addEventListener('click', () => { b.disabled = true; Promise.resolve().then(run).catch(fail).finally(() => { b.disabled = false; }); });
    return b;
  }
  function put(id, patch, okMsg) {
    return U.api('PUT', url(id, '/uplink'), patch).then((j) => {
      const e = entry(id);
      e.data = j.uplink; e.at = Date.now(); e.form = null;
      if (okMsg) U.toast(okMsg);
      const a = document.activeElement;
      if (a && cur && cur.box.contains(a)) a.blur();
      redraw(); badges(id);
      return loadLog(id, false).then(redraw);
    });
  }
  function section(key, title, right, children) {
    const c = U.card(title, right, { id: 'gwu-' + key, cls: 'gwu-card' });
    c.card.setAttribute('data-uplink', key);
    children.filter(Boolean).forEach((n) => c.body.appendChild(n));
    return c.card;
  }
  function kv(rows) {
    return h('dl', { class: 'gwl-kv gwu-kv' }, rows.filter(Boolean).map((r) => [h('dt', { text: r[0] }), h('dd', null, r[1])]).flat());
  }

  // ═══ Hero: Festnetz weg – Notleitung aktiv ═════════════════════════════
  function hero(d) {
    const b = d.badge || {};
    if (b.state !== 'backup') return null;
    const s = d.status || {};
    const home = d.home || {};
    const lost = (d.line && d.line.lostAt) || s.lostAt;
    const since = (d.line && d.line.since) || s.since;
    const parts = [t('gwu.hero.lost', { at: clock(lost) }), t('gwu.hero.since', { at: clock(since) })];
    if (home.onBackup > 1) parts.push(t('gwu.hero.home', { n: home.onBackup }));
    const path = h('div', { class: 'gwu-path', 'aria-label': t('gwu.hero.path') }, [
      h('span', { class: 'gwu-node', text: t('gwu.hero.node_gateway') }), h('span', { class: 'gwu-arrow', 'aria-hidden': 'true', text: '→' }),
      h('span', { class: 'gwu-node gwu-node-off', text: t('gwu.hero.node_home') }), h('span', { class: 'gwu-arrow', 'aria-hidden': 'true', text: '·' }),
      h('span', { class: 'gwu-node gwu-node-on', text: t('gwu.hero.node_backup') }), h('span', { class: 'gwu-arrow', 'aria-hidden': 'true', text: '→' }),
      h('span', { class: 'gwu-node', text: t('gwu.hero.node_server') }),
    ]);
    const notes = [h('strong', { class: 'gwu-hero-t', text: t('gwu.hero.title') }), h('p', { class: 'gwe-d', text: parts.join(' · ') })];
    if (s.cause || (d.line && d.line.cause)) notes.push(h('p', { class: 'gwe-d', text: t('gwu.cause.' + ((d.line && d.line.cause) || s.cause)) }));
    if (s.unstable) notes.push(h('p', { class: 'gwe-d', text: t('gwu.hero.unstable') }));
    if (s.exhausted) notes.push(h('p', { class: 'gwe-d', text: t('gwu.hero.exhausted') }));
    notes.push(path);
    const n = U.note('warn', notes);
    n.classList.add('gwu-hero');
    n.setAttribute('data-uplink-hero', '');
    return n;
  }

  // ═══ Card "Notleitung" ════════════════════════════════════════════════
  function stateCard(g, d) {
    const st = K.stateRow(d);
    const s = d.status || {};
    const on = !!(d.settings && d.settings.enabled);
    const canSwitch = on || (d.capable && d.settings && d.settings.router);
    const sw = U.switchBtn(on, t('gwu.state.switch'), 'gwu-switch', () => {
      const next = !on;
      sw.disabled = true;
      put(g.peer_id, { enabled: next }, t(next ? 'gwu.state.on_done' : 'gwu.state.off_done')).catch(fail);
    }, !canSwitch);
    const nodes = [h('div', { class: 'gwu-sw' }, [h('span', { text: t('gwu.state.switch') }), sw])];
    if (!on && !canSwitch) nodes.push(h('p', { class: 'gwe-d gwe-muted', 'data-uplink-needs': '', text: t(d.capable ? 'gwu.state.needs_router' : 'gwu.state.needs_capability') }));
    const vol = K.volume(s, LANG);
    const meter = vol.pct == null ? null : h('div', { class: 'gwu-meter' + (vol.warn ? ' gwu-meter-warn' : ''), role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(vol.pct), 'aria-label': t('gwu.state.volume') },
      h('span', { style: 'width:' + vol.pct + '%' }));
    const tr = K.testRow(s);
    nodes.push(kv([
      [t('gwu.state.state'), U.tag(st.tone, t(st.key), st.tone !== 'grey')],
      on ? [t('gwu.state.router'), t(K.routerRow(s).key)] : null,
      on ? [t('gwu.state.adapter'), h('span', { class: 'gwe-muted', text: t('gwu.state.adapter_none') })] : null,
      on ? [t('gwu.state.last_test'), t(tr.key, tp(tr.params))] : null,
      on && s.backup && s.backup.nextTestAt && (d.badge || {}).state !== 'backup' ? [t('gwu.state.next_test'), clock(s.backup.nextTestAt)] : null,
      on ? [t('gwu.state.volume'), h('span', null, [t(vol.key, vol.params), meter])] : null,
      on && s.bytes ? [t('gwu.state.today'), K.fmtBytes(s.bytes.today, LANG)] : null,
    ]));
    if (on && s.problem) nodes.push(U.note('warn', [t(has('gwu.problem.' + s.problem) ? 'gwu.problem.' + s.problem : 'gwu.problem.other')]));
    if (on) {
      const test = actBtn(t('gwu.state.test_now'), 'gwu-test', 'btn-primary btn-sm', () => U.api('POST', url(g.peer_id, '/uplink/test')).then((j) => {
        entry(g.peer_id).data = j.uplink;
        U.toast(t('gwu.state.test_sent'));
        redraw();
      }));
      nodes.push(h('div', { class: 'gwe-actions' }, [test]));
    }
    return section('state', t('gwu.state.title'), null, nodes);
  }

  // ═══ Card "Was dieses Gateway kann" ═══════════════════════════════════
  function capCard(g, d) {
    const rows = K.capRows(d).map((r) => h('li', { 'data-uplink-cap': r.key }, [
      h('span', { class: r.ok === true ? 'gwu-y' : (r.ok === false ? 'gwu-n' : 'gwu-q'), 'aria-hidden': 'true', text: r.ok === true ? '✓' : (r.ok === false ? '–' : '·') }),
      h('span', { text: t(r.key, tp(r.params)) }),
    ]));
    const nodes = [h('ul', { class: 'gwu-caps' }, rows)];
    if (!d.supported) nodes.push(h('div', { class: 'gwe-actions' }, [U.whatsNew(g)]));
    return section('caps', t('gwu.cap.title'), null, nodes);
  }

  // ═══ Card "Einstellungen" ═════════════════════════════════════════════
  function field(id, label, input, help) {
    return h('div', { class: 'gwu-field' }, [h('label', { for: id, text: label }), input, help ? h('p', { class: 'form-hint', id: id + '-help', text: help }) : null]);
  }
  function settingsCard(g, d) {
    const id = g.peer_id;
    const e = entry(id);
    const s = d.settings || {};
    const f = e.form || { router: s.router || '', prefix: s.prefix || 24, address: s.addressAuto ? '' : (s.address || ''), testIntervalMin: s.testIntervalMin || 30, limitMb: s.limitMb == null ? 500 : s.limitMb };
    e.form = f;
    const input = (key, type, attrs) => {
      const n = h('input', { type, id: 'gwu-f-' + key, class: 'input', 'data-fk': 'gwu-f-' + key, 'aria-describedby': 'gwu-f-' + key + '-help', value: String(f[key] == null ? '' : f[key]), ...(attrs || {}) });
      n.addEventListener('input', () => { f[key] = type === 'number' ? (n.value === '' ? '' : Number(n.value)) : n.value; });
      return n;
    };
    const router = input('router', 'text', { inputmode: 'decimal', autocomplete: 'off', spellcheck: 'false', placeholder: t('gwu.form.router_ph') });
    const prefix = input('prefix', 'number', { min: '16', max: '30', step: '1' });
    const address = input('address', 'text', { inputmode: 'decimal', autocomplete: 'off', spellcheck: 'false', placeholder: s.addressAuto && s.address ? t('gwu.form.address_auto_is', { ip: s.address }) : t('gwu.form.address_ph') });
    const interval = input('testIntervalMin', 'number', { min: '5', max: '1440', step: '5' });
    const limit = input('limitMb', 'number', { min: '0', max: '1000000', step: '50' });
    const msg = h('p', { class: 'gwu-form-msg', role: 'alert', hidden: true });
    const save = actBtn(t('gwu.form.save'), 'gwu-save', 'btn-primary btn-sm', () => {
      const bad = K.checkForm(f);
      if (bad) { msg.hidden = false; msg.textContent = t(bad.key); const n = document.getElementById('gwu-f-' + bad.field); if (n) n.focus(); return Promise.resolve(); }
      msg.hidden = true;
      const used = K.usedUp(d, f.limitMb);
      const go = () => put(id, { router: String(f.router).trim(), prefix: Number(f.prefix), address: String(f.address || '').trim(), testIntervalMin: Number(f.testIntervalMin), limitMb: Number(f.limitMb) }, t('gwu.form.saved'));
      if (used === null) return go();
      return D.confirm({ title: t('gwu.form.used_up_title'), message: t(used.now ? 'gwu.form.used_up' : 'gwu.form.used_up_later', { used: K.fmtBytes(used.used, LANG), limit: f.limitMb + ' MB' }), okLabel: t('gwu.form.save'), danger: true }).then((yes) => (yes ? go() : null));
    });
    const reset = h('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'data-fk': 'gwu-reset', text: t('gwu.form.reset') });
    reset.addEventListener('click', () => { e.form = null; draw(); });
    const nodes = [
      h('p', { class: 'gwe-d', text: t('gwu.form.lead') }),
      h('div', { class: 'gwu-form' }, [
        field('gwu-f-router', t('gwu.form.router'), router, t('gwu.form.router_help')),
        field('gwu-f-prefix', t('gwu.form.prefix'), prefix, t('gwu.form.prefix_help')),
        field('gwu-f-address', t('gwu.form.address'), address, t('gwu.form.address_help')),
        field('gwu-f-testIntervalMin', t('gwu.form.interval'), interval, t('gwu.form.interval_help')),
        field('gwu-f-limitMb', t('gwu.form.limit'), limit, t('gwu.form.limit_help')),
      ]),
      msg,
      h('div', { class: 'gwe-actions' }, [save, reset, U.guide('feat.uplink')]),
    ];
    return section('settings', t('gwu.form.title'), null, nodes);
  }

  // ═══ Card "Heimnetz" (2+ gateways) ═══════════════════════════════════
  function homeCard(g, d) {
    const list = (d.home && d.home.gateways) || [];
    if (list.length < 2) return null;
    const rows = list.map((x) => h('li', { class: 'gwu-home-row', 'data-uplink-home': String(x.id) }, [
      h('span', { class: 'gwu-home-n', text: x.name || '—' }),
      !x.enabled ? U.tag('grey', t('gwu.home.off')) : (x.active === 'backup' ? U.tag('amber', t('gwp.card.uplink_backup'), true) : U.tag('green', t('gwu.home.normal'))),
    ]));
    return section('home', t('gwu.home.title'), null, [h('p', { class: 'gwe-d gwe-muted', text: t('gwu.home.lead') }), h('ul', { class: 'gwu-home' }, rows)]);
  }

  // ═══ Ereignisprotokoll ═════════════════════════════════════════════════
  function logCard(g, d) {
    const id = g.peer_id;
    const lg = entry(id).log;
    const nodes = [h('p', { class: 'gwe-d gwe-muted', text: t('gwu.log.lead', { days: (d.limits && d.limits.retentionDays) || 90 }) })];
    if (lg.err) nodes.push(U.note('crit', [errText(lg.err)]));
    else if (!lg.items) nodes.push(h('p', { class: 'gwe-loading', role: 'status', text: t('gwe.loading') }));
    else if (!lg.items.length) nodes.push(h('p', { class: 'gwe-d', text: t('gwu.log.empty') }));
    else {
      const table = h('table', { class: 'gwl-log gwu-log' }, [
        h('thead', null, h('tr', null, ['time', 'kind', 'details'].map((c) => h('th', { scope: 'col', text: t('gwu.log.col.' + c) })))),
        h('tbody', null, lg.items.map((ev) => {
          const l = K.eventLine(ev);
          return h('tr', { 'data-uplink-event': ev.kind }, [
            h('td', { text: U.fmtTime(ev.at, true) }), h('td', null, U.tag(l.tone, t(l.kindKey), true)),
            h('td', { class: 'gwe-d', text: line(l.parts) }),
          ]);
        })),
      ]);
      nodes.push(h('div', { class: 'gwl-log-wrap' }, table));
      if (lg.more) nodes.push(actBtn(t('gwu.log.more'), 'gwu-log-more', 'btn-ghost btn-sm', () => loadLog(id, true).then(redraw)));
    }
    return section('log', t('gwu.log.title'), null, nodes);
  }

  // ─── Drawing ──────────────────────────────────────────────────────────
  function draw() {
    const e = entry(cur.g.peer_id);
    if (!e.data) {
      if (e.err) {
        const retry = h('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: t('gwe.retry'), 'data-fk': 'retry', on: { click: () => reload(cur.g.peer_id) } });
        cur.box.replaceChildren(h('div', { class: 'gw gwe-card' }, h('div', { class: 'body gwe-body' }, [U.note('crit', [h('strong', { text: t('gwe.load_failed') }), ' ', errText(e.err)]), h('div', null, retry)])));
      } else cur.box.replaceChildren(h('p', { class: 'gwe-loading', role: 'status', text: t('gwe.loading') }));
      return;
    }
    const d = e.data;
    const nodes = DH ? [DH.twiceNote(cur.g), DH.takeNote(cur.g)].filter(Boolean) : [];
    if (!d.supported) nodes.push(U.bigNote('warn', 'up', t('gwu.old.title', { min: d.minGateway }), t('gwu.old.text', { version: (d.gateway && d.gateway.version) || '—' }), [U.whatsNew(cur.g)]));
    nodes.push(h('p', { class: 'gwe-d gwu-lead' }, [t('gwu.lead'), ' ', U.guide('feat.uplink')]));
    const hr = hero(d);
    if (hr) nodes.push(hr);
    nodes.push(h('div', { class: 'gwl-grid gwu-grid' }, [stateCard(cur.g, d), P ? P.capCard(cur.g) : capCard(cur.g, d)]));
    const fb = FB ? FB.card(cur.g) : null;
    if (fb) nodes.push(fb);
    // DHCP (step 3): one gateway hands out the addresses — the card with the assistant; the house failover and
    // DHCP high availability stay a later version (named in the card)
    if (DH) nodes.push(DH.card(cur.g));
    // „Haus-Failover“ (step 5): the card is active now; without the script the greyed one of step 2
    if (HF) nodes.push(HF.card(cur.g));
    else if (P) nodes.push(P.houseCard(cur.g));
    nodes.push(settingsCard(cur.g, d));
    const home = homeCard(cur.g, d);
    if (home) nodes.push(home);
    if (P) nodes.push(P.overviewCard(cur.g));
    nodes.push(U.note('info', [h('strong', { text: t('gwu.limits.title') }), ' ', t('gwu.limits.text'), ' ', U.guide('feat.uplink')]));
    nodes.push(logCard(cur.g, d));
    cur.box.replaceChildren(...nodes);
  }

  // ─── Badge ────────────────────────────────────────────────────────────
  function badge(node, id) {
    node.replaceChildren();
    node.className = 'gwe-tab-badge';
    const b = K.tabBadge(entry(id).data);
    if (!b) return;
    node.className = 'gwe-tab-badge tag tag-' + b.tone;
    node.textContent = t(b.key);
  }

  // ─── Public ───────────────────────────────────────────────────────────
  function mount(box, g, tab, ctx) {
    const same = cur && String(cur.g.peer_id) === String(g.peer_id);
    cur = { box, g, tab, ctx: ctx || {} };
    if (!same) entry(g.peer_id).form = null;
    box.classList.add('gwe-panel', 'gwu-panel');
    if (P) P.onChange(redraw);
    if (DH) DH.onChange(redraw);
    if (HF) HF.onChange(redraw);
    if (FB) { FB.onChange(redraw, () => reload(g.peer_id)); FB.load(g.peer_id, true).then(redraw, () => {}); }
    draw();
    Promise.all([load(g.peer_id, false), loadLog(g.peer_id, false)]).then(() => { redraw(); badges(g.peer_id); schedule(); }, () => redraw());
  }
  function prefetch(g) { load(g.peer_id, false).then(() => badges(g.peer_id), () => {}); }
  function unmount() { cur = null; if (timer) { clearTimeout(timer); timer = null; } }

  window.GCGatewayUplink = { mount, unmount, prefetch, badge, _cache: cache };
})();
