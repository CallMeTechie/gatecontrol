'use strict';

// Gateway detail › tab "WLAN-Wächter" (Hausalarm, docs/feature-wlan-guard.md): the state of the guard,
// the radio sensor (stage 2 — "kein Sensor" until a gateway of the home network reports one), the outage
// watcher with its watched devices and "Alarm ab", and the event log. gateway-edge.js builds the tab bar
// and hands the tab to this module. Data: the admin API /api/v1/gateways/:id/wlan (session + CSRF,
// routes/api/gatewayWlan.js).
//
//   window.GCGatewayWlan.mount(box, g, tab, ctx)  → fills `box` with the tab 'wlan'
//   window.GCGatewayWlan.badge(node, id)          → the badge of the tab
//   window.GCGatewayWlan.prefetch(g) / unmount()
//
// Pure rules live in gateway-wlan-kit.js. Nothing here uses innerHTML.
(function () {
  const E = window.GCGatewayEdge;
  const K = window.GCGatewayWlanKit;
  const D = window.GCDialog;
  if (!E || !E.ui || !K || !D) return;
  const U = E.ui;
  const h = D.el;
  const t = U.t;
  const API = '/api/v1/gateways/';

  function url(id, rest) { return API + encodeURIComponent(String(id)) + (rest || ''); }
  function has(key) { return t(key) !== key; }
  function errText(e) {
    const code = e && e.code;
    if (code && has('gwl.err.' + code)) return t('gwl.err.' + code);
    return U.errText(e);
  }
  function tp(p) {
    // parameters of the kit: durations and times become text
    const out = {};
    Object.keys(p || {}).forEach((k) => {
      const v = p[k];
      if (v && typeof v === 'object' && v.key) out[k] = t(v.key, v.params);
      else if (k === 'at' || k === 'since') out[k] = U.fmtTime(v, false);
      else out[k] = v == null ? '—' : v;
    });
    return out;
  }

  // ─── Data cache ───────────────────────────────────────────────────────
  const cache = {};   // gateway id → { data, err, at, inflight, log: { filter, items, more, err } }
  let cur = null;     // { box, g, tab }
  let timer = null;

  function entry(id) { const k = String(id); if (!cache[k]) cache[k] = { data: null, err: null, at: 0, inflight: null, log: { filter: 'all', items: null, more: false, err: null } }; return cache[k]; }
  function load(id, force) {
    const e = entry(id);
    if (e.inflight) return e.inflight;
    if (!force && e.data && Date.now() - e.at < 8000) return Promise.resolve(e.data);
    e.inflight = U.api('GET', url(id, '/wlan')).then((j) => {
      e.data = j.wlan; e.err = null; e.at = Date.now(); e.inflight = null;
      return e.data;
    }, (err) => { e.err = err; e.inflight = null; throw err; });
    return e.inflight;
  }
  function loadLog(id, more) {
    const e = entry(id);
    const lg = e.log;
    const last = more && lg.items && lg.items.length ? lg.items[lg.items.length - 1].id : null;
    return U.api('GET', url(id, '/wlan/events?filter=' + encodeURIComponent(lg.filter) + (last ? '&before=' + last : ''))).then((j) => {
      lg.items = more && lg.items ? lg.items.concat(j.events || []) : (j.events || []);
      lg.more = !!j.more; lg.err = null;
    }, (err) => { lg.err = err; });
  }
  function redraw() {
    if (!cur || !cur.box.isConnected) return;
    const fk = cur.box.contains(document.activeElement) ? U.focusKey() : null;
    draw();
    U.restoreFocus(cur.box, fk);
  }
  function badges(id) { if (E.fillBadges) E.fillBadges(document, id); }
  function reload(id) {
    return Promise.all([load(id, true), loadLog(id, false)]).then(() => { redraw(); badges(id); }, () => redraw());
  }
  // every 15 s while the tab is open: the guard checks at that pace
  function schedule() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!cur) return;
    timer = setTimeout(() => {
      timer = null;
      if (!cur || !cur.box.isConnected) return;
      reload(cur.g.peer_id).finally(schedule);
    }, 15000);
  }

  function put(id, patch, okMsg) {
    return U.api('PUT', url(id, '/wlan'), patch).then((j) => {
      entry(id).data = j.wlan; entry(id).at = Date.now();
      if (okMsg) U.toast(okMsg);
      redraw(); badges(id);
      if (window.GCGatewayNet && window.GCGatewayNet.reloadFeatures) window.GCGatewayNet.reloadFeatures(id).then(() => badges(id), () => {});
    });
  }
  function fail(e) { D.alert({ message: errText(e), danger: true }); redraw(); }
  function actBtn(label, fk, cls, run) {
    const b = h('button', { type: 'button', class: 'btn ' + (cls || 'btn-ghost btn-sm'), 'data-fk': fk, text: label });
    b.addEventListener('click', () => { b.disabled = true; Promise.resolve().then(run).catch(fail).finally(() => { b.disabled = false; }); });
    return b;
  }
  function seg(label, fkBase, choices, current, onPick, disabled) {
    const box = h('div', { class: 'gwe-seg', role: 'group', 'aria-label': label });
    choices.forEach((c) => {
      const b = h('button', { type: 'button', class: 'gwe-seg-b', 'aria-pressed': c.value === current ? 'true' : 'false', 'data-fk': fkBase + c.value, text: c.label });
      b.disabled = !!disabled;
      b.addEventListener('click', () => { if (c.value === current) return; box.querySelectorAll('button').forEach((x) => { x.disabled = true; }); onPick(c.value); });
      box.appendChild(b);
    });
    return box;
  }
  function section(key, title, right, children) {
    const c = U.card(title, right, { id: 'gwl-' + key, cls: 'gwl-card' });
    c.card.setAttribute('data-wlan', key);
    children.filter(Boolean).forEach((n) => c.body.appendChild(n));
    return c.card;
  }

  // ═══ Zustand ═══════════════════════════════════════════════════════════
  function stateCard(g, d) {
    const st = d.state || {};
    const lt = K.levelTag(st.level);
    const nodes = [];
    const inc = st.incident || st.sensorIncident;
    if (inc) {
      const facts = h('dl', { class: 'gwl-facts' }, (inc.facts || []).map((f) => [h('dt', { text: f.label }), h('dd', { text: f.value })]).flat());
      const ack = inc.ackedAt
        ? h('span', { class: 'gwe-d', 'data-wlan-acked': '' }, t('gwl.state.acked', { who: inc.ackedBy || '—', at: U.fmtTime(inc.ackedAt) }))
        : actBtn(t('gwl.state.ack'), 'gwl-ack', 'btn-ghost btn-sm', () => U.api('POST', url(g.peer_id, '/wlan/ack'), { kind: st.incident ? 'attack' : 'sensor' })
          .then((j) => { entry(g.peer_id).data = j.wlan; redraw(); }));
      nodes.push(U.note(inc.level === 'high' ? 'crit' : 'warn', [
        h('strong', { text: inc.title }), ' · ', t('gwl.state.since', { at: U.fmtTime(inc.startedAt) }),
        inc.clearPending ? h('span', { class: 'gwe-d' }, ' · ' + t('gwl.state.clear_pending')) : null,
        h('p', { class: 'gwe-d', text: inc.body }), facts, h('div', { class: 'gwe-actions' }, [ack]),
      ]));
    }
    const watched = st.watched || 0;
    const down = st.down == null ? null : st.down;
    const rows = [
      [t('gwl.state.watch'), !d.settings.enabled ? t('gwl.state.off') : down == null ? t('gwl.state.waiting')
        : t('gwl.state.reachable', { n: Math.max(0, watched - down), total: watched })],
      [t('gwl.state.sensor'), d.sensor && d.sensor.present ? t('gwl.state.sensor_present') : t('gwl.state.no_sensor')],
      [t('gwl.state.router'), st.router && st.router.up === true ? t('gwl.state.router_up') : st.router && st.router.up === false ? t('gwl.state.router_down') : '—'],
      [t('gwl.state.last'), st.lastCheckAt ? U.fmtTime(st.lastCheckAt, true) : '—'],
    ];
    nodes.push(h('dl', { class: 'gwl-kv' }, rows.map((r) => [h('dt', { text: r[0] }), h('dd', { text: r[1] })]).flat()));
    if (st.lastError) nodes.push(U.note('warn', [t('gwl.state.error', { msg: st.lastError })]));
    const rc = d.recipients || {};
    nodes.push(h('p', { class: 'gwe-d', 'data-wlan-recipients': String(rc.people || 0) }, [
      t(rc.enabled ? 'gwl.state.recipients' : 'gwl.state.recipients_off', { n: rc.people || 0 }), ' · ',
      h('a', { class: 'gwn-link', href: '/notifications#rules/wlan_attack', text: t('gwl.state.rule') }),
    ]));
    return section('state', t('gwl.state.title'), U.tag(lt.tone, t(lt.key), true), nodes);
  }

  // ═══ Funk-Sensor (stage 2) ════════════════════════════════════════════
  function sensorCard(g, d) {
    const s = d.sensor || {};
    const nodes = [h('p', { class: 'gwe-d', text: t('gwl.sensor.lead') })];
    if (!s.present) nodes.push(U.note('info', [h('strong', { text: t('gwl.sensor.none') }), ' ', t('gwl.sensor.none_text')]));
    else nodes.push(h('p', { class: 'gwe-d', text: t('gwl.sensor.later') }));
    return section('sensor', t('gwl.sensor.title'), U.tag(s.present ? 'green' : 'grey', t(s.present ? 'gwl.sensor.ready' : 'gwl.sensor.none_tag')), nodes);
  }

  // ═══ Ausfall-Wächter ══════════════════════════════════════════════════
  function watchCard(g, d) {
    const id = g.peer_id;
    const s = d.settings;
    const nodes = [h('p', { class: 'gwe-d' }, [t('gwl.watch.lead', { s: (d.limits && d.limits.intervalSec) || 15 }), ' ', U.guide('feat.wlan')])];
    // "Ausfall-Wächter läuft auf": one gateway of the home network
    const home = Array.isArray(d.home) ? d.home : [];
    if (home.length > 1) {
      const choices = home.map((x) => ({ value: String(x.id), label: x.name + (x.platform === 'synology' ? ' · ' + t('gwl.watch.nas') : '') }));
      const curId = d.watcherId == null ? '' : String(d.watcherId);
      nodes.push(h('div', { class: 'gwl-row' }, [h('span', { class: 'gwe-d', text: t('gwl.watch.runs_on') }),
        seg(t('gwl.watch.runs_on'), 'gwl-on-', choices, curId, (v) => {
          U.api('PUT', url(v, '/wlan'), { enabled: true }).then(() => { U.toast(t('gwl.watch.moved')); return reload(id); }).catch(fail);
        })]));
      nodes.push(h('p', { class: 'gwe-d gwe-muted', text: t('gwl.watch.nas_hint') }));
    }
    const sw = U.switchBtn(s.enabled, t('gwl.watch.switch'), 'gwl-sw', () => {
      sw.disabled = true;
      put(id, { enabled: !s.enabled }, t(s.enabled ? 'gwl.watch.off_done' : 'gwl.watch.on_done')).catch(fail);
    }, !d.supported && !s.enabled);
    // devices: the watched ones first, then the network watch's others
    const max = (d.limits && d.limits.maxDevices) || 16;
    const list = h('ul', { class: 'gwl-devs', 'data-wlan-devices': String(s.devices.length) });
    (d.devices || []).forEach((dev, i) => {
      const label = dev.name || dev.vendor || dev.mac;
      const cb = h('input', { type: 'checkbox', id: 'gwl-dev-' + i, 'data-fk': 'gwl-dev-' + dev.mac, checked: !!dev.watched });
      if (!dev.watched && s.devices.length >= max) cb.disabled = true;
      cb.addEventListener('change', () => {
        cb.disabled = true;
        put(id, { devices: K.withDevice(s.devices, dev.mac, cb.checked) }, null).catch(fail);
      });
      const tg = K.deviceTag(dev);
      const meta = [dev.mac, dev.ip, dev.randomMac ? t('gwl.dev.random') : null].filter(Boolean).join(' · ');
      const tol = dev.watched ? h('select', { class: 'form-select gwl-tol', 'data-fk': 'gwl-tol-' + dev.mac, 'aria-label': t('gwl.dev.tolerance_for', { name: label }) },
        K.TOLERANCES.map((x) => h('option', { value: x, text: t('gwl.tol.' + x) }))) : null;
      if (tol) {
        tol.value = dev.tolerance || 'auto';
        tol.addEventListener('change', () => { tol.disabled = true; put(id, { devices: K.withDevice(s.devices, dev.mac, true, tol.value) }, null).catch(fail); });
      }
      list.appendChild(h('li', { class: 'gwl-dev', 'data-wlan-dev': dev.mac }, [
        cb, h('label', { for: 'gwl-dev-' + i, class: 'gwl-dev-t' }, [h('strong', { text: label }), h('span', { class: 'gwe-d gwe-muted', text: meta })]),
        tg ? U.tag(tg.tone, t(tg.key, tp(tg.params))) : null, tol,
      ]));
    });
    if (!(d.devices || []).length) nodes.push(U.note('info', [t('gwl.watch.no_devices')]));
    else nodes.push(list);
    if (d.sensorGateway) {
      nodes.push(h('p', { class: 'gwe-d', 'data-wlan-sensor-gw': '' }, t('gwl.watch.sensor_gw', { name: d.sensorGateway.name, state: t('gwl.devstate.' + (d.sensorGateway.state || 'unknown')) })));
    }
    nodes.push(h('p', { class: 'gwe-d gwe-muted', text: t('gwl.watch.router') }));
    const n = s.devices.length;
    const choices = K.minDownChoices(n).map((v) => ({ value: String(v), label: v === 'all' ? t('gwl.watch.min_all') : t('gwl.watch.min_n', { n: v }) }));
    nodes.push(h('div', { class: 'gwl-row' }, [h('span', { class: 'gwe-d', text: t('gwl.watch.min') }),
      seg(t('gwl.watch.min'), 'gwl-min-', choices, String(s.minDown), (v) => put(id, { minDown: v === 'all' ? 'all' : Number(v) }, null).catch(fail), !n)]));
    nodes.push(h('p', { class: 'gwe-d gwe-muted', text: t('gwl.watch.single', { days: (d.limits && d.limits.learnDays) || 7 }) }));
    return section('watch', t('gwl.watch.title'), sw, nodes);
  }

  // ═══ Ereignisprotokoll ════════════════════════════════════════════════
  function logCard(g, d) {
    const id = g.peer_id;
    const lg = entry(id).log;
    const filters = K.FILTERS.map((f) => ({ value: f, label: t('gwl.log.f.' + f) }));
    const head = seg(t('gwl.log.filter'), 'gwl-log-', filters, lg.filter, (v) => { lg.filter = v; lg.items = null; loadLog(id, false).then(redraw); });
    const nodes = [h('p', { class: 'gwe-d gwe-muted', text: t('gwl.log.lead', { days: (d.limits && d.limits.retentionDays) || 90 }) })];
    if (lg.err) nodes.push(U.note('crit', [errText(lg.err)]));
    else if (!lg.items) nodes.push(h('p', { class: 'gwe-loading', role: 'status', text: t('gwe.loading') }));
    else if (!lg.items.length) nodes.push(h('p', { class: 'gwe-d', text: t('gwl.log.empty') }));
    else {
      const table = h('table', { class: 'gwl-log' }, [
        h('thead', null, h('tr', null, ['time', 'kind', 'level', 'details'].map((c) => h('th', { scope: 'col', text: t('gwl.log.col.' + c) })))),
        h('tbody', null, lg.items.map((e) => {
          const l = K.eventLine(e);
          return h('tr', { 'data-wlan-event': e.kind }, [
            h('td', { text: U.fmtTime(e.at, true) }), h('td', { text: t(l.kindKey) }), h('td', null, U.tag(l.levelTone, t(l.levelKey))),
            h('td', { class: 'gwe-d', text: l.parts.map((p) => t(p.key, tp(p.params))).join(' · ') }),
          ]);
        })),
      ]);
      nodes.push(h('div', { class: 'gwl-log-wrap' }, table));
      if (lg.more) nodes.push(actBtn(t('gwl.log.more'), 'gwl-log-more', 'btn-ghost btn-sm', () => loadLog(id, true).then(redraw)));
    }
    return section('log', t('gwl.log.title'), head, nodes);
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
    const nodes = [];
    if (!d.supported) nodes.push(U.bigNote('warn', 'up', t('gwl.old.title', { min: d.minGateway }), t('gwl.old.text', { version: d.gateway.version || '—' }), [U.whatsNew(cur.g)]));
    nodes.push(h('p', { class: 'gwe-d gwl-lead', text: t('gwl.lead') }));
    nodes.push(h('div', { class: 'gwl-grid' }, [stateCard(cur.g, d), sensorCard(cur.g, d)]));
    nodes.push(watchCard(cur.g, d));
    nodes.push(U.note('info', [h('strong', { text: t('gwl.limits.title') }), ' ', t('gwl.limits.text'), ' ', U.guide('feat.wlan')]));
    nodes.push(logCard(cur.g, d));
    cur.box.replaceChildren(...nodes);
  }

  // ─── Badge ────────────────────────────────────────────────────────────
  function badge(node, id) {
    node.replaceChildren();
    node.className = 'gwe-tab-badge';
    const b = K.badge(entry(id).data);
    if (!b) return;
    node.className = 'gwe-tab-badge tag tag-' + b.tone;
    node.textContent = t(b.key);
  }

  // ─── Public ───────────────────────────────────────────────────────────
  function mount(box, g, tab, ctx) {
    cur = { box, g, tab, ctx: ctx || {} };
    box.classList.add('gwe-panel', 'gwl-panel');
    draw();
    Promise.all([load(g.peer_id, false), loadLog(g.peer_id, false)]).then(() => { redraw(); badges(g.peer_id); schedule(); }, () => redraw());
  }
  function prefetch(g) { load(g.peer_id, false).then(() => badges(g.peer_id), () => {}); }
  function unmount() { cur = null; if (timer) { clearTimeout(timer); timer = null; } }

  window.GCGatewayWlan = { mount, unmount, prefetch, badge, _cache: cache };
})();
