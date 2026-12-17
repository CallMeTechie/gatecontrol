'use strict';

// Gateway detail › tab "Funk" › "Zigbee-Diagnose" (the approved draft "Zigbee-Diagnose"; server
// services/zigbeeDiag.js, admin API /api/v1/gateways/:id/radio/zigbee/diag … and …/channel/…).
// The tab "Funk" is for administrators only; gateway-radio.js puts this section below the radio cards.
//
//   window.GCGatewayRadioDiag.section(g, d)   → the section (d = the tab's data, GET /radio), or null when Zigbee is off
//   window.GCGatewayRadioDiag.unmount()
//
// What it shows: the score with the findings and what to do, the room view (deCONZ — no lines, deCONZ does not tell who
// talks over whom) or the network map (zigbee2mqtt, lines by LQI), the device list with the 7-day history, the channels
// 11–26 with the Wi-Fi around, the sources of interference at the gateway, and the guided change of the channel
// (plan → progress → check). Pure rules live in gateway-radio-diag-kit.js. No HTML strings: every node comes from GCDialog.el.
(function () {
  const E = window.GCGatewayEdge;
  const K = window.GCGatewayRadioDiagKit;
  const RK = window.GCGatewayRadioKit;
  const D = window.GCDialog;
  if (!E || !E.ui || !K || !RK || !D) return;
  const U = E.ui;
  const h = D.el;
  const t = U.t;
  const API = '/api/v1/gateways/';
  const SVG = 'http://www.w3.org/2000/svg';
  const POLL_MS = 3000;
  const FRESH_MS = 2 * 60 * 1000;
  const SMARTHOME = '/plugins/gatecontrol-smarthome';
  const GW_RELEASES = 'https://github.com/CallMeTechie/gatecontrol-gateway/releases';

  function url(id, rest) { return API + encodeURIComponent(String(id)) + (rest || ''); }
  function has(key) { return t(key) !== key; }
  function errText(e) {
    const code = e && e.code;
    const reason = e && e.body && typeof e.body.reason === 'string' ? e.body.reason : null;
    if (code === 'no_wifi' && reason && has('gwr.diag.wifi_err.' + reason)) return t('gwr.diag.wifi_err.' + reason);
    if (code && has('gwr.diag.err.' + code)) return t('gwr.diag.err.' + code);
    if (code && has('gwr.err.' + code)) return t('gwr.err.' + code);
    if (code && code !== 'network' && e.message && !/^HTTP \d/.test(e.message)) return e.message;
    return U.errText(e);
  }
  function agoText(iso) {
    const a = RK.fwAgo(iso);
    return a ? t(a.key, { n: a.n }) : '—';
  }
  function svg(tag, attrs, kids) {
    const n = document.createElementNS(SVG, tag);
    Object.keys(attrs || {}).forEach((k) => { if (attrs[k] != null) n.setAttribute(k, String(attrs[k])); });
    (kids || []).forEach((c) => { if (c) n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return n;
  }
  function btn(label, fk, cls, run, attrs) {
    const b = h('button', Object.assign({ type: 'button', class: 'btn ' + (cls || 'btn-ghost btn-sm'), 'data-fk': fk, text: label }, attrs || {}));
    b.addEventListener('click', () => {
      b.disabled = true;
      Promise.resolve().then(run).catch((e) => D.alert({ message: errText(e), danger: true })).finally(() => { if (b.isConnected) b.disabled = false; });
    });
    return b;
  }
  function versionsLink(g) {
    const href = window.GCGatewayDocs && g ? window.GCGatewayDocs.versionsHref(g) : GW_RELEASES;
    const out = /^https:/.test(href) ? { target: '_blank', rel: 'noopener noreferrer' } : {};
    return h('a', Object.assign({ href, class: 'gwn-link', text: t('gwr.releases') }, out));
  }

  // ─── state per gateway ───────────────────────────────────────────────
  const cache = {}; // id → { diag, err, at, inflight, netmap, room, kind, open (mac), plan }
  let cur = null;   // { g, d, node }

  function entry(id) { const k = String(id); if (!cache[k]) cache[k] = { diag: null, err: null, at: 0, inflight: null, netmap: null, room: '', kind: '', open: null }; return cache[k]; }
  function load(id, refresh) {
    const e = entry(id);
    if (e.inflight) return e.inflight;
    e.inflight = U.api('POST', url(id, '/radio/zigbee/diag'), refresh ? { refresh: true } : {}).then((j) => {
      e.diag = j.diag; e.err = null; e.at = Date.now(); e.inflight = null;
      return e.diag;
    }, (err) => { e.err = err; e.inflight = null; throw err; });
    return e.inflight;
  }
  function redraw() {
    if (!cur || !cur.node || !cur.node.isConnected) return;
    const fk = cur.node.contains(document.activeElement) ? U.focusKey() : null;
    fill(cur.node, cur.g, cur.d);
    U.restoreFocus(cur.node, fk);
  }
  function jump(key) {
    const n = cur && cur.node && cur.node.querySelector('[data-diag-part="' + key + '"]');
    if (n) { n.scrollIntoView({ behavior: 'smooth', block: 'start' }); const f = n.querySelector('h4'); if (f) { f.setAttribute('tabindex', '-1'); f.focus({ preventScroll: true }); } }
  }
  function nameOf(diag, mac) {
    const x = (diag.devices || []).find((v) => v.mac === mac);
    return (x && x.name) || mac;
  }
  function deviceNames(diag, list) { return (list || []).map((m) => nameOf(diag, m)).join(', '); }
  function z2m(d) { return ((d.settings && d.settings.stack) || 'deconz') === 'zigbee2mqtt'; }

  // ─── the section ─────────────────────────────────────────────────────
  function section(g, d) {
    const z = (d.radio && d.radio.zigbee) || {};
    const zt = d.radio && d.radio.zigbee2mqtt;
    const on = z2m(d) ? !!(zt && zt.state !== 'off') : (z.state && z.state !== 'off');
    if (!d.supported || !on) return null;
    const node = h('section', { class: 'gw gwe-card gwr-card gwr-dg', 'data-radio': 'diag', 'aria-labelledby': 'gwr-dg-h' });
    cur = { g, d, node };
    fill(node, g, d);
    const info = d.diag || {};
    const e = entry(g.peer_id);
    if (info.supported && !e.inflight && (!e.diag || Date.now() - e.at > FRESH_MS) && !e.err) {
      load(g.peer_id, false).then(redraw, redraw);
    }
    return node;
  }

  function fill(node, g, d) {
    const info = d.diag || {};
    const e = entry(g.peer_id);
    const head = h('div', { class: 'gwr-head' }, [h('h3', { class: 'gwr-h', id: 'gwr-dg-h', text: t('gwr.diag.title') }),
      h('div', { class: 'gwr-head-r' }, info.supported && e.diag ? [
        h('span', { class: 'gwe-d', 'data-diag-at': '', text: t('gwr.diag.checked', { ago: agoText(e.diag.at) }) }),
        btn(t('gwr.diag.refresh'), 'gwr-dg-refresh', 'btn-ghost btn-sm', () => load(g.peer_id, true).then(() => { U.toast(t('gwr.diag.refreshed')); redraw(); }, (err) => { redraw(); throw err; })),
      ] : [])]);
    const kids = [head];
    if (!info.supported) {
      kids.push(U.note('info', [h('span', { 'data-diag-old': '', text: t('gwr.diag.old', { min: info.minGateway || '1.67.0', version: (d.gateway && d.gateway.version) || '—' }) }), ' ', versionsLink(g)]));
      node.replaceChildren(h('div', { class: 'body gwe-body gwr-body' }, kids));
      return;
    }
    if (!e.diag) {
      if (e.err) {
        kids.push(U.note('crit', [h('span', { 'data-diag-error': '', text: errText(e.err) }), ' ',
          btn(t('gwe.retry'), 'gwr-dg-retry', 'btn-ghost btn-sm', () => { e.err = null; return load(g.peer_id, false).then(redraw, redraw); })]));
      } else kids.push(h('p', { class: 'gwe-loading', role: 'status', text: t('gwr.diag.loading') }));
      node.replaceChildren(h('div', { class: 'body gwe-body gwr-body' }, kids));
      return;
    }
    const diag = e.diag;
    kids.push(h('p', { class: 'gwe-d', text: t(diag.stack === 'zigbee2mqtt' ? 'gwr.diag.lead_z2m' : 'gwr.diag.lead') }));
    if (diag.running === false) kids.push(U.note('warn', [h('span', { 'data-diag-not-running': '', text: t('gwr.diag.not_running') })]));
    kids.push(scoreBlock(g, d, diag));
    kids.push(findingsPart(g, d, diag));
    kids.push(diag.stack === 'zigbee2mqtt' ? netmapPart(g, d, diag) : roomsPart(g, d, diag));
    kids.push(devicesPart(g, d, diag));
    kids.push(channelPart(g, d, diag));
    kids.push(hostPart(g, d, diag));
    node.replaceChildren(h('div', { class: 'body gwe-body gwr-body' }, kids));
  }

  // ─── score ───────────────────────────────────────────────────────────
  function scoreBlock(g, d, diag) {
    const c = K.counts(diag);
    const gr = diag.grade || K.grade(diag.score);
    const parts = [];
    const sum = [];
    if (c.bad) sum.push(t(c.bad === 1 ? 'gwr.diag.sum_bad_one' : 'gwr.diag.sum_bad', { n: c.bad }));
    if (c.warn || c.info) sum.push(t((c.warn + c.info) === 1 ? 'gwr.diag.sum_hint_one' : 'gwr.diag.sum_hint', { n: c.warn + c.info }));
    if (!sum.length) sum.push(t('gwr.diag.sum_none'));
    let text = sum.join(', ') + '.';
    if (c.room) text += ' ' + t('gwr.diag.sum_room', { room: c.room });
    parts.push(h('div', { class: 'gwr-dg-score', 'data-diag-grade': gr || 'none' }, [
      h('span', { class: 'gwr-dg-num', 'data-diag-score': '', text: Number.isInteger(diag.score) ? String(diag.score) : '—' }),
      h('span', { class: 'gwr-dg-word' }, [U.tag(K.gradeTone(gr), t('gwr.diag.grade.' + (gr || 'none')), true)]),
    ]));
    const kpi = (key, value, label, attrs) => h('button', Object.assign({ type: 'button', class: 'gwr-dg-kpi', 'data-fk': 'gwr-dg-kpi-' + key, on: { click: () => jump(key) } }, attrs || {}),
      [h('strong', { text: value }), h('span', { text: label })]);
    const ch = diag.channel || {};
    const kpis = h('div', { class: 'gwr-dg-kpis' }, [
      kpi('devices', c.reachable + ' / ' + c.total, t('gwr.diag.kpi.reachable'), { 'data-diag-kpi': 'reachable' }),
      kpi('devices', String(c.flaps), t('gwr.diag.kpi.flaps'), { 'data-diag-kpi': 'flaps' }),
      kpi('channel', ch.current ? String(ch.current) : '—', ch.best && ch.best !== ch.current ? t('gwr.diag.kpi.channel_best', { n: ch.best }) : t('gwr.diag.kpi.channel'), { 'data-diag-kpi': 'channel' }),
      diag.stack === 'zigbee2mqtt' ? null : kpi('host', c.restarts == null ? '—' : String(c.restarts), t('gwr.diag.kpi.restarts'), { 'data-diag-kpi': 'restarts' }),
    ]);
    return h('div', { class: 'gwr-dg-top', 'data-diag-part': 'score' }, [h('div', { class: 'gwr-dg-top-l' }, [parts[0], h('p', { class: 'gwr-dg-sum', 'data-diag-summary': '', text })]), kpis]);
  }

  // ─── findings ────────────────────────────────────────────────────────
  function findingsPart(g, d, diag) {
    const list = h('ul', { class: 'gwr-dg-findings' });
    const fs = diag.findings || [];
    fs.forEach((f) => {
      const k = K.finding(f);
      const p = Object.assign({}, k.params, { devices: deviceNames(diag, f.devices) || '–', n: (f.devices || []).length });
      // times of the gateway (ISO) as a date in the page's language
      Object.keys(p).forEach((key) => { if (typeof p[key] === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(p[key])) p[key] = U.fmtDate(p[key]) || p[key]; });
      const acts = [];
      k.actions.forEach((a) => {
        if (a === 'device') acts.push(btn(t('gwr.diag.act.device'), 'gwr-dg-dev-' + f.id, 'btn-ghost btn-sm', () => showDevice(f.devices[0])));
        if (a === 'repair') acts.push(btn(t('gwr.diag.act.repair'), 'gwr-dg-rep-' + f.id, 'btn-ghost btn-sm', () => repairDialog(g, d, diag, f.devices[0])));
        if (a === 'chain' && k.path) acts.push(h('a', { class: 'btn btn-ghost btn-sm', href: SMARTHOME + k.path, 'data-diag-chain': '', text: t('gwr.diag.act.chain') }));
        if (a === 'channel' && diag.channelSupported && diag.stack !== 'zigbee2mqtt') acts.push(btn(t('gwr.diag.act.channel'), 'gwr-dg-chg-' + f.id, 'btn-ghost btn-sm', () => channelDialog(g, d)));
        if (a === 'channel' && !(diag.channelSupported && diag.stack !== 'zigbee2mqtt')) acts.push(btn(t('gwr.diag.act.channel_view'), 'gwr-dg-chv-' + f.id, 'btn-ghost btn-sm', () => jump('channel')));
      });
      list.appendChild(h('li', { class: 'gwr-dg-f', 'data-diag-finding': f.code, 'data-sev': f.severity }, [
        h('span', { class: 'gwr-dg-f-ic', 'aria-hidden': 'true' }, U.icon(f.severity === 'info' ? 'info' : 'warn', 16)),
        h('div', { class: 'gwr-dg-f-t' }, [
          h('strong', { text: t(k.keys.title, p) }),
          h('span', { class: 'gwe-d', text: t(k.keys.text, p) }),
          has(k.keys.advice) ? h('span', { class: 'gwr-dg-f-adv' }, [h('b', { text: t('gwr.diag.advice') + ' ' }), t(k.keys.advice, p)]) : null,
          acts.length ? h('div', { class: 'gwr-dg-f-a' }, acts) : null,
        ]),
        h('span', { class: 'gwr-dg-f-sev' }, U.tag(k.tone, t('gwr.diag.sev.' + f.severity))),
      ]));
    });
    const kids = [h('h4', { class: 'gwr-h4', text: t('gwr.diag.findings') })];
    if (fs.length) kids.push(list);
    else kids.push(h('p', { class: 'gwr-dg-fine', 'data-diag-fine': '' }, [U.icon('check', 16), ' ', t('gwr.diag.no_findings')]));
    return h('div', { class: 'gwr-dg-part', 'data-diag-part': 'findings' }, kids);
  }

  // ─── room view (deCONZ) ──────────────────────────────────────────────
  function roomsPart(g, d, diag) {
    const z = (d.radio && d.radio.zigbee) || {};
    const rooms = K.roomsOf(diag);
    const chip = (x) => h('li', { class: 'gwr-dg-chip', 'data-state': x.state, 'data-diag-chip': x.mac }, [
      h('span', { class: 'gwr-dg-dot', 'aria-hidden': 'true' }),
      h('button', { type: 'button', class: 'gwr-dg-chip-b', 'data-fk': 'gwr-dg-chip-' + x.mac, on: { click: () => showDevice(x.mac) },
        'aria-label': t('gwr.diag.chip_label', { name: x.name || x.mac, state: t('gwr.diag.state.' + x.state) }) },
      (x.name || x.mac) + (x.kind === 'router' ? ' · R' : '')),
    ]);
    const boxes = [h('div', { class: 'gwr-dg-room gwr-dg-room-gw' }, [
      h('strong', { text: t('gwr.diag.gateway_box') }),
      h('span', { class: 'gwe-d', text: [z.model, diag.channel && diag.channel.current ? t('gwr.zb.channel', { n: diag.channel.current }) : null].filter(Boolean).join(' · ') }),
    ])];
    rooms.forEach((r) => {
      boxes.push(h('div', { class: 'gwr-dg-room', 'data-diag-room': r.room || '-', 'data-router': r.router ? 'yes' : 'no' }, [
        h('strong', { text: r.room || t(diag.rooms ? 'gwr.diag.no_room' : 'gwr.diag.all_devices') }),
        h('ul', { class: 'gwr-dg-chips' }, r.devices.map(chip)),
      ]));
    });
    return h('div', { class: 'gwr-dg-part', 'data-diag-part': 'map' }, [
      h('div', { class: 'gwr-dg-ph' }, [h('h4', { class: 'gwr-h4', text: t('gwr.diag.rooms') }), U.tag('blue', 'deCONZ'),
        h('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'data-fk': 'gwr-dg-as-list', text: t('gwr.diag.as_list'), on: { click: () => jump('devices') } })]),
      h('div', { class: 'gwr-dg-rooms', 'data-diag-rooms': '' }, boxes),
      h('p', { class: 'gwr-dg-legend gwe-d' }, [leg(legendDot('ok'), t('gwr.diag.state.ok')), leg(legendDot('warn'), t('gwr.diag.state.warn')), leg(legendDot('bad'), t('gwr.diag.state.bad')), h('span', { text: t('gwr.diag.router_mark') })]),
      h('p', { class: 'gwe-d gwe-muted', text: t(diag.rooms ? 'gwr.diag.rooms_note' : 'gwr.diag.rooms_note_plain') }),
    ]);
  }
  function legendDot(state) { return h('span', { class: 'gwr-dg-dot', 'data-state': state, 'aria-hidden': 'true' }); }
  // one entry of a legend: the sign and its word stay together when the line wraps
  function leg(sign, text) { return h('span', { class: 'gwr-dg-leg' }, [sign, text]); }

  // ─── network map (zigbee2mqtt) ───────────────────────────────────────
  function netmapPart(g, d, diag) {
    const e = entry(g.peer_id);
    const box = h('div', { class: 'gwr-dg-mapbox', 'data-diag-netmap': '' });
    const status = h('p', { class: 'gwe-d', role: 'status', 'data-diag-netmap-status': '' });
    const draw = () => {
      const nm = e.netmap;
      box.replaceChildren();
      if (!nm || !nm.nodes || !nm.nodes.length) {
        status.textContent = nm && nm.state === 'running' ? t('gwr.diag.netmap_running') : (nm && nm.error && nm.error.code ? t('gwr.diag.netmap_err.' + nm.error.code) : t('gwr.diag.netmap_none'));
        return;
      }
      status.textContent = nm.state === 'running' ? t('gwr.diag.netmap_running') : t('gwr.diag.netmap_at', { ago: agoText(nm.at) })
        + (nm.error && nm.error.code ? ' · ' + t('gwr.diag.netmap_err.' + nm.error.code) : '');
      const L = K.netmapLayout(nm);
      const s = svg('svg', { viewBox: '0 0 ' + L.width + ' ' + L.height, class: 'gwr-dg-map', role: 'img', 'aria-label': t('gwr.diag.netmap_label', { n: L.nodes.length }) });
      L.links.forEach((l) => {
        s.appendChild(svg('line', { x1: l.x1, y1: l.y1, x2: l.x2, y2: l.y2, class: 'gwr-dg-link', 'data-tone': l.tone, 'stroke-dasharray': l.dashed ? '4 4' : null }));
        if (!l.dashed && Number.isInteger(l.lqi)) s.appendChild(svg('text', { x: l.mid.x, y: l.mid.y - 3, class: 'gwr-dg-lqi', 'text-anchor': 'middle' }, [String(l.lqi)]));
      });
      L.nodes.forEach((n) => {
        const label = n.kind === 'coordinator' ? t('gwr.diag.netmap_pi') : String(n.name || n.ieee).slice(0, 16);
        const dev = (diag.devices || []).find((x) => x.mac === n.ieee);
        const shape = n.kind === 'end'
          ? svg('rect', { x: n.x - 7, y: n.y - 7, width: 14, height: 14, rx: 3, class: 'gwr-dg-node', 'data-state': dev ? dev.state : 'ok' })
          : svg('circle', { cx: n.x, cy: n.y, r: n.kind === 'coordinator' ? 13 : 9, class: 'gwr-dg-node', 'data-kind': n.kind, 'data-state': dev ? dev.state : 'ok' });
        s.appendChild(svg('g', { 'data-diag-node': n.ieee }, [shape, svg('text', { x: n.x, y: n.y + (n.kind === 'coordinator' ? 26 : 21), class: 'gwr-dg-nl', 'text-anchor': 'middle' }, [label])]));
      });
      box.appendChild(s);
    };
    const shoot = btn(t('gwr.diag.netmap_take'), 'gwr-dg-netmap', 'btn-ghost btn-sm', () => U.api('POST', url(g.peer_id, '/radio/zigbee/netmap'), {}).then(() => {
      U.toast(t('gwr.diag.netmap_started'));
      e.netmap = Object.assign({}, e.netmap || { nodes: [], links: [] }, { state: 'running' });
      draw();
      return pollMap(g, e, draw, 0);
    }, (err) => {
      if (err && err.code === 'too_soon') throw Object.assign(new Error(t('gwr.diag.netmap_too_soon', { min: Math.max(1, Math.ceil(((err.body && err.body.retryAfter) || 60) / 60)) })), { code: 'too_soon_text' });
      throw err;
    }));
    if (!diag.netmapSupported) shoot.disabled = true;
    if (!e.netmap && diag.netmapSupported) U.api('GET', url(g.peer_id, '/radio/zigbee/netmap')).then((j) => { e.netmap = j.netmap; draw(); }, () => {});
    draw();
    return h('div', { class: 'gwr-dg-part', 'data-diag-part': 'map' }, [
      h('div', { class: 'gwr-dg-ph' }, [h('h4', { class: 'gwr-h4', text: t('gwr.diag.netmap') }), U.tag('blue', 'zigbee2mqtt'), shoot]),
      status, box,
      h('p', { class: 'gwr-dg-legend gwe-d' }, [leg(h('span', { class: 'gwr-dg-lk', 'data-tone': 'good' }), t('gwr.diag.lqi.good')), leg(h('span', { class: 'gwr-dg-lk', 'data-tone': 'fair' }), t('gwr.diag.lqi.fair')),
        leg(h('span', { class: 'gwr-dg-lk', 'data-tone': 'weak' }), t('gwr.diag.lqi.weak')), h('span', { text: t('gwr.diag.netmap_shapes') })]),
      h('p', { class: 'gwe-d gwe-muted', text: t(diag.netmapSupported ? 'gwr.diag.netmap_note' : 'gwr.diag.netmap_old') }),
    ]);
  }
  function pollMap(g, e, draw, n) {
    if (n > 40 || !cur || !cur.node.isConnected) return Promise.resolve();
    return new Promise((res) => setTimeout(res, POLL_MS)).then(() => U.api('GET', url(g.peer_id, '/radio/zigbee/netmap'))).then((j) => {
      e.netmap = j.netmap;
      draw();
      if (j.netmap && j.netmap.state === 'running') return pollMap(g, e, draw, n + 1);
      return null;
    }, () => pollMap(g, e, draw, n + 1));
  }

  // ─── device list with the 7-day history ──────────────────────────────
  function showDevice(mac) {
    if (!cur || !mac) return;
    const e = entry(cur.g.peer_id);
    e.open = mac; e.room = ''; e.kind = '';
    redraw();
    const row = cur.node.querySelector('[data-diag-device="' + mac + '"]');
    if (row) { row.scrollIntoView({ behavior: 'smooth', block: 'center' }); const b = row.querySelector('button'); if (b) b.focus({ preventScroll: true }); }
  }
  function lastSeenText(x) {
    if (x.reachable === false && x.kind === 'router') return t('gwr.diag.dev.unreachable_since', { time: U.fmtTime(x.lastSeen) });
    return x.lastSeen ? agoText(x.lastSeen) : '—';
  }
  function signalText(diag, x) {
    if (diag.stack === 'zigbee2mqtt') {
      const tone = K.lqiTone(x.lqi);
      return Number.isInteger(x.lqi) ? t('gwr.diag.dev.lqi', { n: x.lqi, word: t('gwr.diag.lqiw.' + tone) }) : '—';
    }
    if (!Number.isInteger(x.flaps24h)) return '—';
    return x.flaps24h === 0 ? t('gwr.diag.dev.no_flaps') : t(x.flaps24h === 1 ? 'gwr.diag.dev.flaps_one' : 'gwr.diag.dev.flaps', { n: x.flaps24h });
  }
  function historyGrid(x) {
    const rows = K.historyDays(x.history);
    const grid = h('div', { class: 'gwr-dg-hist', role: 'img', 'aria-label': t('gwr.diag.hist_label', { name: x.name || x.mac, down: rows.flat().filter((c) => c === 'down').length }) });
    rows.forEach((r, i) => {
      grid.appendChild(h('span', { class: 'gwr-dg-hist-d gwe-d', 'aria-hidden': 'true', text: i === 6 ? t('gwr.diag.hist_today') : t('gwr.diag.hist_ago', { n: 6 - i }) }));
      r.forEach((c) => grid.appendChild(h('span', { class: 'gwr-dg-hist-c', 'data-h': c, 'aria-hidden': 'true' })));
    });
    return h('div', { class: 'gwr-dg-histbox', 'data-diag-history': x.mac }, [grid,
      h('p', { class: 'gwr-dg-legend gwe-d' }, [leg(h('span', { class: 'gwr-dg-hist-c', 'data-h': 'up' }), t('gwr.diag.hist_up')), leg(h('span', { class: 'gwr-dg-hist-c', 'data-h': 'down' }), t('gwr.diag.hist_down')),
        leg(h('span', { class: 'gwr-dg-hist-c', 'data-h': 'none' }), t('gwr.diag.hist_none')), h('span', { text: t('gwr.diag.hist_hours') })]),
      x.history ? null : h('p', { class: 'gwe-d gwe-muted', text: t('gwr.diag.hist_missing') })]);
  }
  function devicesPart(g, d, diag) {
    const e = entry(g.peer_id);
    const all = K.sortDevices(diag.devices);
    const rooms = [...new Set(all.map((x) => x.room).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    const list = K.filterDevices(all, { room: e.room, kind: e.kind });
    const sel = (fk, label, value, opts, on) => {
      const s = h('select', { class: 'gwr-dg-sel', 'data-fk': fk, 'aria-label': label }, opts.map((o) => h('option', { value: o[0], text: o[1] })));
      s.value = value;
      s.addEventListener('change', () => { on(s.value); redraw(); });
      return s;
    };
    const filters = h('div', { class: 'gwr-dg-filters' }, [
      rooms.length ? sel('gwr-dg-room', t('gwr.diag.filter_room'), e.room, [['', t('gwr.diag.filter_all_rooms')]].concat(rooms.map((r) => [r, r])).concat([['-', t('gwr.diag.no_room')]]), (v) => { e.room = v; }) : null,
      sel('gwr-dg-kind', t('gwr.diag.filter_kind'), e.kind, [['', t('gwr.diag.filter_all_kinds')], ['router', t('gwr.diag.kind.router')], ['end', t('gwr.diag.kind.end')]], (v) => { e.kind = v; }),
    ]);
    const th = (k) => h('th', { scope: 'col', text: t('gwr.diag.col.' + k) });
    const body = h('tbody');
    list.forEach((x) => {
      const open = e.open === x.mac;
      const reason = (x.reasons || []).map((r) => (has('gwr.diag.reason.' + r) ? t('gwr.diag.reason.' + r) : null)).filter(Boolean)[0];
      const via = diag.stack === 'zigbee2mqtt' ? (x.parent ? nameOf(diag, x.parent) : '—') : null;
      body.appendChild(h('tr', { 'data-diag-device': x.mac, 'data-state': x.state, class: open ? 'is-open' : null }, [
        h('td', null, [h('button', { type: 'button', class: 'gwr-dg-devb', 'aria-expanded': open ? 'true' : 'false', 'data-fk': 'gwr-dg-d-' + x.mac,
          on: { click: () => { e.open = open ? null : x.mac; redraw(); } } }, [h('strong', { text: x.name || x.mac })]),
        x.room ? h('span', { class: 'gwe-d gwr-dg-room-s', text: x.room }) : null]),
        h('td', { text: t('gwr.diag.kind.' + x.kind) }),
        h('td', { text: signalText(diag, x) }),
        h('td', { text: lastSeenText(x) }),
        h('td', { text: Number.isInteger(x.battery) ? x.battery + ' %' : '–' }),
        h('td', via === null ? { text: '—', title: t('gwr.diag.dev.via_deconz') } : { text: via }),
        h('td', null, [U.tag(K.deviceTone(x.state), reason || t('gwr.diag.state.' + x.state))]),
      ]));
      if (open) body.appendChild(h('tr', { class: 'gwr-dg-histrow' }, h('td', { colspan: '7' }, historyGrid(x))));
    });
    const table = h('table', { class: 'gwr-dg-table' }, [h('thead', null, h('tr', null, ['device', 'kind', 'signal', 'seen', 'battery', 'via', 'state'].map(th))), body]);
    return h('div', { class: 'gwr-dg-part', 'data-diag-part': 'devices' }, [
      h('div', { class: 'gwr-dg-ph' }, [h('h4', { class: 'gwr-h4', text: t('gwr.diag.devices', { n: all.length }) }), filters]),
      list.length ? h('div', { class: 'gwr-dg-tablewrap' }, table) : h('p', { class: 'gwe-d', text: t('gwr.diag.no_devices') }),
      h('p', { class: 'gwe-d gwe-muted', text: t(diag.stack === 'zigbee2mqtt' ? 'gwr.diag.devices_note_z2m' : 'gwr.diag.devices_note') }),
    ]);
  }

  // ─── channels and Wi-Fi ──────────────────────────────────────────────
  const X0 = 30; const PX = 7; // x = X0 + (MHz − 2400) · PX
  function mx(mhz) { return X0 + (mhz - 2400) * PX; }
  function channelSvg(diag, plan) {
    const bars = K.channelBars(diag, plan);
    const s = svg('svg', { viewBox: '0 0 660 190', class: 'gwr-dg-chsvg', role: 'img', 'aria-label': t('gwr.diag.ch_label', { cur: (diag.channel && diag.channel.current) || '—', best: (diag.channel && diag.channel.best) || '—' }) });
    const wifi = diag.wifi && Array.isArray(diag.wifi.perChannel) ? diag.wifi.perChannel : [];
    wifi.forEach((w) => {
      const c = mx(K.wifiMHz(w.ch));
      const half = ((w.width === 40 ? 40 : 20) / 2) * PX;
      const sig = Number.isInteger(w.strongest) ? w.strongest : -85;
      const hgt = Math.round(15 + Math.max(0, Math.min(1, (sig + 90) / 60)) * 75);
      const base = 112;
      s.appendChild(svg('polygon', { points: [[c - half, base], [c - half + 10, base - hgt], [c + half - 10, base - hgt], [c + half, base]].map((p) => p.join(',')).join(' '), class: 'gwr-dg-wifi', 'data-diag-wifi': w.ch }));
      s.appendChild(svg('text', { x: c, y: base - hgt - 5, class: 'gwr-dg-wifi-t', 'text-anchor': 'middle' }, [t('gwr.diag.ch_wifi', { ch: w.ch, dbm: Number.isInteger(w.strongest) ? String(w.strongest).replace('-', '−') : '?' })]));
    });
    s.appendChild(svg('line', { x1: X0, y1: 114, x2: 630, y2: 114, class: 'gwr-dg-axis' }));
    bars.forEach((b) => {
      const x = mx(K.zigbeeMHz(b.ch));
      const state = b.current ? (b.wifi !== null ? 'current-bad' : 'current') : (b.best ? 'best' : (b.allowed ? (b.wifi !== null ? 'busy' : 'ok') : 'off'));
      s.appendChild(svg('rect', { x: x - 7, y: 120, width: 14, height: 34, rx: 2, class: 'gwr-dg-zb', 'data-state': state, 'data-ch': b.ch }));
      s.appendChild(svg('text', { x, y: 168, class: 'gwr-dg-zb-t', 'text-anchor': 'middle' }, [String(b.ch)]));
      if (b.current) s.appendChild(svg('text', { x, y: 184, class: 'gwr-dg-zb-m', 'text-anchor': 'middle' }, [t('gwr.diag.ch_now')]));
      else if (b.best) s.appendChild(svg('text', { x, y: 184, class: 'gwr-dg-zb-m is-best', 'text-anchor': 'middle' }, [t('gwr.diag.ch_best')]));
    });
    return s;
  }
  function channelPart(g, d, diag) {
    const ch = diag.channel || {};
    const w = diag.wifi;
    const wifiLine = w && w.at ? t('gwr.diag.wifi_at', { ago: agoText(w.at), source: t(w.source === 'usb' ? 'gwr.diag.wifi_usb' : 'gwr.diag.wifi_builtin') }) : t('gwr.diag.wifi_none');
    const acts = [btn(t('gwr.diag.wifi_rescan'), 'gwr-dg-wifi', 'btn-ghost btn-sm', () => U.api('POST', url(g.peer_id, '/radio/zigbee/diag/wifi'), { rescan: true }).then((j) => {
      diag.wifi = j.wifi; U.toast(t('gwr.diag.wifi_done')); redraw();
    }))];
    if (diag.channelSupported && diag.stack !== 'zigbee2mqtt') acts.push(btn(t('gwr.diag.act.channel'), 'gwr-dg-change', 'btn-primary btn-sm', () => channelDialog(g, d)));
    const kids = [h('div', { class: 'gwr-dg-ph' }, [h('h4', { class: 'gwr-h4', text: t('gwr.diag.channels') }), h('span', { class: 'gwe-d', 'data-diag-wifi-at': '', text: wifiLine })]),
      h('div', { class: 'gwr-dg-chbox' }, channelSvg(diag, null)),
      h('p', { class: 'gwr-dg-legend gwe-d' }, [leg(h('span', { class: 'gwr-dg-sw', 'data-state': 'current-bad' }), t('gwr.diag.ch_leg_now')), leg(h('span', { class: 'gwr-dg-sw', 'data-state': 'best' }), t('gwr.diag.ch_leg_best')),
        leg(h('span', { class: 'gwr-dg-sw', 'data-state': 'wifi' }), t('gwr.diag.ch_leg_wifi'))])];
    if (!w || !w.perChannel || !w.perChannel.length) {
      const why = diag.wifiError && has('gwr.diag.wifi_err.' + diag.wifiError) ? t('gwr.diag.wifi_err.' + diag.wifiError) : t('gwr.diag.wifi_unmeasurable');
      kids.push(U.note('info', [h('span', { 'data-diag-wifi-none': diag.wifiError || '', text: why })]));
    }
    if (diag.stack === 'zigbee2mqtt' && ch.best && ch.best !== ch.current) kids.push(U.note('info', [h('span', { 'data-diag-z2m-channel': '', text: t('gwr.diag.z2m_channel', { n: ch.best }) }), ' ', U.guide('feat.radio_diag')]));
    kids.push(h('div', { class: 'gwr-dg-acts' }, acts));
    kids.push(h('p', { class: 'gwe-d gwe-muted', text: t(diag.stack === 'zigbee2mqtt' ? 'gwr.diag.channels_note_z2m' : 'gwr.diag.channels_note') }));
    const job = diag.job;
    if (job && job.state === 'scheduled') kids.splice(1, 0, U.note('info', [h('span', { 'data-diag-planned': '', text: t('gwr.diag.planned', { to: job.to, time: U.fmtTime(job.at) }) })]));
    return h('div', { class: 'gwr-dg-part', 'data-diag-part': 'channel' }, kids);
  }

  // ─── sources of interference at the gateway ──────────────────────────
  function hostPart(g, d, diag) {
    const x = diag.host || {};
    const rows = [];
    const row = (key, ok, title, text) => rows.push(h('li', { class: 'gwr-dg-check', 'data-diag-check': key, 'data-ok': ok ? 'yes' : 'no' }, [
      h('span', { class: 'gwr-dg-check-ic', 'aria-hidden': 'true' }, U.icon(ok ? 'check' : 'warn', 16)),
      h('div', { class: 'gwr-dg-check-t' }, [h('strong', { text: title }), text ? h('span', { class: 'gwe-d', text }) : null]),
    ]));
    if (Array.isArray(x.usb3)) {
      if (x.usb3.length) row('usb3', false, t('gwr.diag.host.usb3'), t('gwr.diag.host.usb3_t', { names: x.usb3.map((u) => u.name || t('gwr.diag.host.usb_unknown')).join(', ') }));
      else row('usb3', true, t('gwr.diag.host.usb3_none'), null);
    }
    if (x.undervoltage) {
      if (x.undervoltage.now || x.undervoltage.count) row('undervoltage', false, t('gwr.diag.host.under'), t('gwr.diag.host.under_t', { n: x.undervoltage.count }));
      else row('undervoltage', true, t('gwr.diag.host.under_none'), null);
    }
    if (x.wifiUsed !== null && x.wifiUsed !== undefined) row('wifi', !x.wifiUsed, t(x.wifiUsed ? 'gwr.diag.host.wifi_used' : 'gwr.diag.host.wifi_unused'), x.wifiUsed ? t('gwr.diag.host.wifi_used_t') : null);
    const rs = diag.restarts;
    if (rs) {
      const reason = rs.lastReason ? t('gwr.diag.host.reason.' + rs.lastReason) : null;
      row('restarts', !rs.count7d, t('gwr.diag.host.restarts', { n: rs.count7d }),
        [rs.last ? t('gwr.diag.host.restarts_last', { time: U.fmtTime(rs.last) }) + (reason ? ' (' + reason + ')' : '') : null, rs.upSince ? t('gwr.diag.host.up_since', { time: U.fmtTime(rs.upSince) }) : null].filter(Boolean).join('. ') || null);
    }
    if (x.firmware) row('firmware', x.firmwareCurrent !== false, t('gwr.diag.host.firmware', { v: x.firmware }), x.firmwareCurrent === false ? t('gwr.diag.host.firmware_old') : (x.firmwareCurrent ? t('gwr.diag.host.firmware_ok') : null));
    if (x.rfConnected !== null && x.rfConnected !== undefined) row('rf', x.rfConnected, t(x.rfConnected ? 'gwr.diag.host.rf_ok' : 'gwr.diag.host.rf_lost'), x.rfSince ? t('gwr.diag.host.rf_since', { time: U.fmtTime(x.rfSince) }) : null);
    if (x.bluetooth) row('bluetooth', x.bluetooth !== 'active', t('gwr.diag.host.bt.' + x.bluetooth), null);
    if (x.backupRestored) row('backup', true, t('gwr.diag.host.backup', { from: U.fmtDate(x.backupRestored.from) || '—', at: U.fmtDate(x.backupRestored.at) || '—' }), t('gwr.diag.host.backup_t'));
    return h('div', { class: 'gwr-dg-part', 'data-diag-part': 'host' }, [h('h4', { class: 'gwr-h4', text: t('gwr.diag.host_title') }),
      rows.length ? h('ul', { class: 'gwr-dg-checks' }, rows) : h('p', { class: 'gwe-d', text: t('gwr.diag.host_none') }),
      h('p', { class: 'gwe-d gwe-muted', text: t('gwr.diag.host_note') })]);
  }

  // ─── "Neu koppeln …" ─────────────────────────────────────────────────
  function repairDialog(g, d, diag, mac) {
    const dlg = U.openDialog({ title: t('gwr.diag.repair.title', { name: mac ? nameOf(diag, mac) : t('gwr.diag.repair.device') }), cls: 'gwr-dg-dlg', returnFk: 'gwr-dg-refresh' });
    dlg.box.setAttribute('data-diag-repair', mac || '');
    const err = U.errorBox();
    const status = h('p', { class: 'gwe-d', role: 'status', 'data-diag-repair-status': '' });
    dlg.body.append(
      h('p', { class: 'gwe-d', text: t('gwr.diag.repair.first') }),
      h('ol', { class: 'gwr-tl-how' }, ['1', '2', '3'].map((n) => h('li', { text: t('gwr.diag.repair.step' + n) }))),
      h('p', { class: 'gwe-d', text: t('gwr.diag.repair.keeps') }), status, err);
    const go = h('button', { type: 'button', class: 'btn btn-primary', 'data-fk': 'gwr-dg-repair-go', 'data-diag-repair-go': '', text: t('gwr.diag.repair.open') });
    go.addEventListener('click', () => {
      go.disabled = true;
      U.showErr(err, '');
      U.api('POST', url(g.peer_id, '/radio/zigbee/pair'), {}).then(() => { status.textContent = t('gwr.diag.repair.opened'); U.toast(t('gwr.zb.pair_done')); },
        (e) => { U.showErr(err, errText(e)); go.disabled = false; });
    });
    dlg.foot.append(h('button', { type: 'button', class: 'btn btn-ghost', text: t('common.close'), on: { click: () => dlg.close(null) } }), go);
    return dlg.promise;
  }

  // ─── the guided change of the channel ────────────────────────────────
  function channelDialog(g, d) {
    const id = g.peer_id;
    const e = entry(id);
    const diag = e.diag || { devices: [], channel: {} };
    const dlg = U.openDialog({ title: t('gwr.diag.chg.title'), wide: true, cls: 'gwr-dg-dlg', returnFk: 'gwr-dg-change' });
    dlg.box.setAttribute('data-diag-channel-dialog', '');
    let open = true;
    let timer = null;
    dlg.promise.then(() => { open = false; if (timer) clearTimeout(timer); load(id, false).then(redraw, redraw); });
    const setView = (name, title) => {
      dlg.box.setAttribute('data-view', name);
      const ht = dlg.box.querySelector('.modal-title, h2, h3');
      if (ht && title) ht.textContent = title;
      dlg.body.replaceChildren();
      dlg.foot.replaceChildren();
    };
    const closeBtn = (label) => h('button', { type: 'button', class: 'btn btn-primary', 'data-fk': 'gwr-dg-chg-close', text: label || t('common.close'), on: { click: () => dlg.close(null) } });

    function locked(code, alarm) {
      setView('locked', t('gwr.diag.chg.locked_title'));
      const kids = [h('span', { 'data-diag-locked': code, text: t('gwr.diag.chg.lock.' + code) })];
      if (code === 'alarm_armed') {
        const al = alarm || d.alarm || {};
        kids.push(' ', h('a', { class: 'gwn-link', href: '#gw/' + encodeURIComponent(String(al.gatewayId || id)) + '/wlan', text: t('gwr.fw.alarm_link'), on: { click: () => dlg.close(null) } }));
      }
      dlg.body.append(U.note('warn', kids));
      dlg.foot.append(closeBtn());
    }

    function planView(p) {
      setView('plan', t('gwr.diag.chg.title'));
      const plan = p.plan || {};
      const cur = plan.current || diag.channel.current;
      const allowed = (diag.channel.allowed && diag.channel.allowed.length ? diag.channel.allowed : [11, 15, 20, 25]).filter((c) => c !== cur);
      let to = plan.best && plan.best !== cur && allowed.includes(plan.best) ? plan.best : allowed[0];
      const devs = (diag.devices || []).filter((x) => x.kind !== 'coordinator');
      const routers = devs.filter((x) => x.kind === 'router').length;
      const battery = devs.length - routers;
      const bars = K.channelBars(diag, plan);
      const why = (ch) => {
        const b = bars.find((x) => x.ch === ch);
        if (!b) return '';
        if (b.wifi !== null) return t('gwr.diag.chg.why_wifi', { dbm: String(b.wifi).replace('-', '−') });
        return t('gwr.diag.chg.why_free');
      };
      const toFact = h('dd', { 'data-diag-to': '' });
      const sel = h('select', { class: 'gwr-dg-sel', 'data-fk': 'gwr-dg-to', 'aria-label': t('gwr.diag.chg.f.new'), 'data-diag-to-select': '' }, allowed.map((c) => h('option', { value: String(c), text: String(c) + (c === plan.best ? ' · ' + t('gwr.diag.ch_best') : '') })));
      sel.value = String(to);
      const setTo = () => { to = Number(sel.value); toFact.textContent = to + ' · ' + why(to); };
      sel.addEventListener('change', setTo);
      setTo();
      const facts = h('dl', { class: 'gwr-facts' }, [
        h('div', { class: 'gwr-fact' }, [h('dt', { text: t('gwr.diag.chg.f.now') }), h('dd', { 'data-diag-from': '', text: (cur || '—') + (cur ? ' · ' + why(cur) : '') })]),
        h('div', { class: 'gwr-fact' }, [h('dt', { text: t('gwr.diag.chg.f.new') }), toFact]),
        h('div', { class: 'gwr-fact' }, [h('dt', { text: t('gwr.diag.chg.f.hit') }), h('dd', { text: t('gwr.diag.chg.hit', { routers, battery }) })]),
      ]);
      const radios = h('fieldset', { class: 'gwr-dg-when' }, [h('legend', { class: 'gwe-d', text: t('gwr.diag.chg.when') }),
        h('label', { class: 'gwr-ack' }, [h('input', { type: 'radio', name: 'gwr-dg-when', value: 'now', checked: true, 'data-diag-when': 'now' }), ' ', h('span', { text: t('gwr.diag.chg.now') })]),
        h('label', { class: 'gwr-ack' }, [h('input', { type: 'radio', name: 'gwr-dg-when', value: 'night', 'data-diag-when': 'night' }), ' ', h('span', { text: t('gwr.diag.chg.night') })])]);
      const backup = h('label', { class: 'gwr-ack' }, [h('input', { type: 'checkbox', checked: true, disabled: true, 'data-diag-backup': '' }), ' ', h('span', { text: t('gwr.diag.chg.backup') })]);
      const ck = h('input', { type: 'checkbox', id: 'gwr-dg-ack', 'data-diag-ack': '' });
      const wifiTip = (diag.findings || []).find((f) => f.code === 'wifi_overlap');
      const err = U.errorBox();
      dlg.body.append(facts, h('label', { class: 'gwr-ack' }, [h('span', { text: t('gwr.diag.chg.target') + ' ' }), sel]),
        U.note('warn', [h('span', { text: t('gwr.diag.chg.warn') })]), radios, backup,
        h('label', { class: 'gwr-ack', for: 'gwr-dg-ack' }, [ck, ' ', h('span', { text: t('gwr.diag.chg.ack') })]),
        h('p', { class: 'gwe-d gwr-dg-tip', 'data-diag-tip': '' }, [h('b', { text: t('gwr.diag.chg.tip') + ' ' }),
          wifiTip && wifiTip.params && wifiTip.params.wifi ? t('gwr.diag.chg.tip_wifi', { wifi: wifiTip.params.wifi, zb: cur || '' }) : t('gwr.diag.chg.tip_plain')]),
        err);
      const ok = h('button', { type: 'button', class: 'btn btn-primary', 'data-fk': 'gwr-dg-chg-ok', 'data-diag-plan-ok': '', text: t('gwr.diag.chg.plan'), disabled: true });
      ck.addEventListener('change', () => { ok.disabled = !ck.checked; });
      dlg.foot.append(h('button', { type: 'button', class: 'btn btn-ghost', text: t('common.cancel'), on: { click: () => dlg.close(null) } }), ok);
      ok.addEventListener('click', () => {
        if (!ck.checked) return;
        ok.disabled = true;
        U.showErr(err, '');
        const when = (dlg.body.querySelector('input[name="gwr-dg-when"]:checked') || {}).value === 'night' ? 'night' : 'now';
        U.api('POST', url(id, '/radio/zigbee/channel/change'), { channel: to, at: when, confirm: true }).then((j) => {
          diag.job = j.job;
          show(j.job);
        }, (x) => {
          if (x && (x.code === 'alarm_armed' || x.code === 'firmware_update' || x.code === 'not_running')) { locked(x.code, x.body && x.body.alarm); return; }
          U.showErr(err, errText(x));
          ok.disabled = !ck.checked;
        });
      });
    }

    function scheduledView(job) {
      setView('scheduled', t('gwr.diag.chg.scheduled_title'));
      dlg.body.append(U.note('info', [h('span', { 'data-diag-scheduled': '', text: t('gwr.diag.chg.scheduled', { to: job.to, time: U.fmtTime(job.at) }) })]),
        h('p', { class: 'gwe-d', text: t('gwr.diag.chg.scheduled_t') }));
      // the home alarm is armed now: if it still is at 03:00, the change is dropped (the server checks it again then)
      if (d.alarm && d.alarm.armed) dlg.body.append(U.note('warn', [h('span', { 'data-diag-scheduled-alarm': '', text: t('gwr.diag.chg.scheduled_alarm') })]));
      const cancel = h('button', { type: 'button', class: 'btn btn-ghost', 'data-fk': 'gwr-dg-chg-cancel', 'data-diag-cancel': '', text: t('gwr.diag.chg.cancel') });
      cancel.addEventListener('click', () => {
        cancel.disabled = true;
        U.api('POST', url(id, '/radio/zigbee/channel/cancel'), {}).then(() => { U.toast(t('gwr.diag.chg.cancelled')); diag.job = null; dlg.close(null); },
          (x) => { cancel.disabled = false; D.alert({ message: errText(x), danger: true }); });
      });
      dlg.foot.append(cancel, closeBtn());
    }

    let stepsBox = null;
    let backNote = null;
    function progressView(job) {
      if (dlg.box.getAttribute('data-view') !== 'progress') {
        setView('progress', t('gwr.diag.chg.progress_title'));
        stepsBox = h('ol', { class: 'gwr-steps', 'data-diag-steps': '' });
        backNote = h('p', { class: 'gwe-d', role: 'status', 'data-diag-back': '' });
        dlg.body.append(stepsBox, backNote, h('p', { class: 'gwe-d gwe-muted', text: t('gwr.diag.chg.progress_t') }));
        dlg.foot.append(closeBtn());
      }
      stepsBox.replaceChildren(...K.jobSteps(job).map((s, i) => h('li', { class: 'gwr-step', 'data-state': s.state, 'data-step': s.step }, [
        h('span', { class: 'gwr-step-ic', 'aria-hidden': 'true', text: s.state === 'done' ? '✓' : (s.state === 'fail' ? '!' : String(i + 1)) }),
        h('span', { class: 'gwr-step-t', text: t('gwr.diag.chg.step.' + s.step, { to: job.to || '' }) }),
      ])));
      const total = (diag.devices || []).filter((x) => x.kind !== 'coordinator').length;
      backNote.textContent = job.followed && job.followed.length ? t('gwr.diag.chg.back', { n: job.followed.length, total: total || job.followed.length + job.missing.length }) : '';
    }

    function checkView(job) {
      const missing = job.missing || [];
      setView('check', missing.length ? t(missing.length === 1 ? 'gwr.diag.chg.check_title_one' : 'gwr.diag.chg.check_title', { to: job.to, n: missing.length }) : t('gwr.diag.chg.check_ok_title', { to: job.to }));
      if (!missing.length) dlg.body.append(h('p', { class: 'gwr-fw-ok', 'data-diag-check-ok': '' }, [U.icon('check', 18), ' ', t('gwr.diag.chg.all_back')]));
      const ul = h('ul', { class: 'gwr-dg-missing' });
      missing.forEach((m) => {
        const x = (diag.devices || []).find((v) => v.mac === m) || { mac: m };
        const facts = [t('gwr.diag.chg.last_before')];
        if (Number.isInteger(x.battery)) facts.push(t('gwr.diag.chg.battery', { n: x.battery }));
        if (Number.isInteger(x.interval) && x.interval > 0) facts.push(t('gwr.diag.chg.interval', { n: Math.round(x.interval / 60) }));
        ul.appendChild(h('li', { class: 'gwr-li', 'data-diag-missing': m }, [
          h('div', { class: 'gwr-li-t' }, [h('strong', { text: x.name || m }), h('span', { class: 'gwe-d', text: facts.join(' · ') })]),
          h('div', { class: 'gwr-li-r' }, [btn(t('gwr.diag.act.repair'), 'gwr-dg-miss-' + m, 'btn-ghost btn-sm', () => repairDialog(g, d, diag, m))]),
        ]));
      });
      if (missing.length) dlg.body.append(ul, U.note('info', [h('span', { text: t('gwr.diag.chg.missing_t') })]));
      if (job.state === 'checking') dlg.body.append(h('p', { class: 'gwe-d gwe-muted', text: t('gwr.diag.chg.checking') }));
      const back = job.from ? h('button', { type: 'button', class: 'btn btn-ghost', 'data-fk': 'gwr-dg-chg-back', 'data-diag-back-to': String(job.from), text: t('gwr.diag.chg.back_to', { n: job.from }) }) : null;
      if (back) {
        back.addEventListener('click', () => {
          D.confirm({ title: t('gwr.diag.chg.back_to', { n: job.from }), message: t('gwr.diag.chg.back_confirm', { n: job.from }), okLabel: t('gwr.diag.chg.back_to', { n: job.from }) }).then((yes) => {
            if (!yes) return;
            back.disabled = true;
            U.api('POST', url(id, '/radio/zigbee/channel/change'), { channel: job.from, at: 'now', confirm: true }).then((j) => { diag.job = j.job; show(j.job); },
              (x) => {
                back.disabled = false;
                if (x && (x.code === 'alarm_armed' || x.code === 'firmware_update' || x.code === 'not_running')) { locked(x.code, x.body && x.body.alarm); return; }
                D.alert({ message: errText(x), danger: true });
              });
          });
        });
      }
      dlg.foot.append(...[back, closeBtn(t('gwr.diag.chg.finish'))].filter(Boolean));
    }

    function failedView(job) {
      setView('failed', t('gwr.diag.chg.failed_title'));
      const code = job.error && job.error.code;
      dlg.body.append(U.note('crit', [h('span', { 'data-diag-failed': code || 'error', text: has('gwr.diag.chg.err.' + code) ? t('gwr.diag.chg.err.' + code) : t('gwr.diag.chg.err.other') })]),
        h('p', { class: 'gwe-d', text: t('gwr.diag.chg.failed_t') }));
      dlg.foot.append(closeBtn());
    }

    function poll() {
      if (!open) return;
      U.api('POST', url(id, '/radio/zigbee/channel/status'), {}).then((j) => {
        if (!open) return;
        if (j.job) diag.job = j.job;
        if (j.job && j.job.state === 'running') { progressView(j.job); timer = setTimeout(poll, POLL_MS); return; }
        if (j.job) show(j.job);
      }, () => { if (open) timer = setTimeout(poll, POLL_MS * 2); });
    }

    function show(job) {
      const v = K.jobView(job);
      if (v === 'scheduled') scheduledView(job);
      else if (v === 'progress') { progressView(job); timer = setTimeout(poll, POLL_MS); }
      else if (v === 'failed') failedView(job);
      else if (v === 'check') checkView(job);
    }

    // first: what runs, else the plan (with the locks)
    setView('loading', t('gwr.diag.chg.title'));
    dlg.body.append(h('p', { class: 'gwe-loading', role: 'status', text: t('gwe.loading') }));
    U.api('POST', url(id, '/radio/zigbee/channel/status'), {}).then((s) => {
      if (!open) return null;
      const j = s.job;
      if (j && (j.state === 'scheduled' || j.state === 'running' || (j.state === 'checking' && (j.missing || []).length))) { show(j); return null; }
      return U.api('POST', url(id, '/radio/zigbee/channel/plan'), {}).then((p) => {
        if (!open) return;
        if (p.lock) { locked(p.lock, p.alarm); return; }
        planView(p);
      });
    }).catch((x) => {
      if (!open) return;
      setView('error', t('gwr.diag.chg.title'));
      dlg.body.append(U.note('crit', [h('span', { text: errText(x) })]));
      dlg.foot.append(closeBtn());
    });
    return dlg.promise;
  }

  function unmount() { cur = null; }

  window.GCGatewayRadioDiag = { section, unmount, channelDialog, _cache: cache };
})();
