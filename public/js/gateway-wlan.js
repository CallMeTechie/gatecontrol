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

  // the settings live on the gateway the outage watcher runs on (this one by default)
  function put(id, patch, okMsg) {
    const d0 = entry(id).data;
    const target = d0 && d0.settingsGatewayId ? d0.settingsGatewayId : id;
    return U.api('PUT', url(target, '/wlan'), patch).then(() => load(id, true)).then(() => {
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
  // "Kanal 6 · 2,4 GHz · 1 BSSID · bereit" — a count, never the addresses
  function sensorRow(s) {
    const x = s || { state: 'none' };
    const parts = [];
    if (x.state === 'ready' && x.channel) parts.push(t('gwl.sensor.net_channel', { ch: x.channel }));
    if (x.state === 'ready' && x.bands) parts.push(t(x.bands === '2.4+5' ? 'gwl.sensor.bands_both' : (x.bands === '5' ? 'gwl.sensor.band_5' : 'gwl.sensor.bands_24')));
    if (x.state === 'ready') parts.push(t('gwl.state.bssids', { n: x.bssids || 0 }));
    parts.push(t('gwl.sensor.state.' + x.state));
    if (x.state === 'ready') parts.push(t(x.scanning ? 'gwl.sensor.scanning' : 'gwl.sensor.watchdog'));
    return parts.join(' · ');
  }
  function deauthRow(s) {
    const lv = (s.settings && s.settings.sensitivity) || s.sensitivity || 'medium';
    const th = (s.thresholds && s.thresholds[lv]) || s.threshold || { frames: 20 };
    return t('gwl.state.deauth_hour', { n: s.deauthHour, state: t(s.flooding ? 'gwl.state.deauth_flood' : 'gwl.state.deauth_normal'),
      level: t('gwl.sensor.sens.' + lv), frames: th.frames });
  }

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
    const runsOn = d.watcherId && d.watcherId !== g.peer_id ? (d.home || []).find((x) => x.id === d.watcherId) : null;
    const where = runsOn ? t('gwl.state.runs_on_other', { name: runsOn.name }) : t('gwl.state.runs_here');
    const rows = [
      [t('gwl.state.watch'), !d.settings.enabled ? t('gwl.state.off') : (down == null ? t('gwl.state.waiting')
        : t('gwl.state.reachable', { n: Math.max(0, watched - down), total: watched })) + ' · ' + where + ' · ' + t('gwl.state.every', { s: (d.limits && d.limits.intervalSec) || 15 })],
      [t('gwl.state.sensor'), sensorRow(d.sensor)],
      d.sensor && d.sensor.state === 'ready' && d.sensor.deauthHour != null ? [t('gwl.state.deauth'), deauthRow(d.sensor)] : null,
      [t('gwl.state.router'), st.router && st.router.up === true ? t('gwl.state.router_up') : st.router && st.router.up === false ? t('gwl.state.router_down') : '—'],
      [t('gwl.state.last'), st.lastCheckAt ? U.fmtTime(st.lastCheckAt, true) : '—'],
    ];
    nodes.push(h('dl', { class: 'gwl-kv' }, rows.filter(Boolean).map((r) => [h('dt', { text: r[0] }), h('dd', { text: r[1] })]).flat()));
    if (st.lastError) nodes.push(U.note('warn', [t('gwl.state.error', { msg: st.lastError })]));
    const rc = d.recipients || {};
    nodes.push(h('p', { class: 'gwe-d', 'data-wlan-recipients': String(rc.people || 0) }, [
      t(rc.enabled ? 'gwl.state.recipients' : 'gwl.state.recipients_off', { n: rc.people || 0 }), ' · ',
      h('a', { class: 'gwn-link', href: '/notifications#rules/wlan_attack', text: t('gwl.state.rule') }),
    ]));
    return section('state', t('gwl.state.title'), U.tag(lt.tone, t(lt.key), true), nodes);
  }

  // ═══ Funk-Sensor (stage 2) — variants: kein Stick, Stick ungeeignet, aus, ausgefallen, bereit ═══════
  // The settings live on the gateway with the stick (sensor.gatewayId); networks by name and band only.
  function putSensor(g, s, patch, okMsg) {
    const target = s.gatewayId || g.peer_id;
    return U.api('PUT', url(target, '/wlan'), { sensor: patch }).then(() => load(g.peer_id, true)).then(() => {
      if (okMsg) U.toast(okMsg);
      redraw(); badges(g.peer_id);
    });
  }
  function line(parts) { return parts.map((p) => t(p.key, tp(p.params))).join(' · '); }
  function sensorCard(g, d) {
    const s = d.sensor || { state: 'none' };
    const st = ['none', 'unsuitable', 'off', 'down', 'ready'].indexOf(s.state) >= 0 ? s.state : 'none';
    const tone = { none: 'grey', unsuitable: 'amber', off: 'grey', down: 'red', ready: 'green' }[st];
    const cfg = s.settings || null;
    const nodes = [h('p', { class: 'gwe-d', text: t('gwl.sensor.lead') })];
    const stick = K.sensorStick({ ...s, state: st });
    const stickNode = s.chip ? h('div', { class: 'gwl-stick', 'data-wlan-stick': '' }, [
      h('strong', { text: line(stick.lead) }),
      stick.meta.length ? h('span', { class: 'gwe-d gwe-muted', text: line(stick.meta) }) : null,
    ]) : null;
    if (st === 'none') {
      nodes.push(U.note('info', [h('strong', { text: t('gwl.sensor.none') }), ' ', t('gwl.sensor.none_text')]));
      nodes.push(h('p', { class: 'gwe-d' }, [t('gwl.sensor.recommend'), ' ', U.guide('feat.wlan')]));
    } else if (st === 'unsuitable') {
      if (stickNode) nodes.push(stickNode);
      nodes.push(U.note('warn', [t('gwl.sensor.unsuitable_text'), ' ', U.guide('feat.wlan')]));
    } else if (st === 'down') {
      if (s.chip) nodes.push(h('p', { class: 'gwe-d', 'data-wlan-stick': '' }, [h('strong', { text: [t('gwl.sensor.stick'), s.chip].join(' · ') }), ' · ', t('gwl.sensor.not_answering'),
        s.lastSeen ? ' · ' + t('gwl.sensor.last_seen', { at: U.fmtTime(s.lastSeen) }) : '', s.restarts ? ' · ' + t('gwl.sensor.restarts', { n: s.restarts }) : '']));
      nodes.push(U.note('crit', [t('gwl.sensor.down_text'), s.reason && has('gwl.sensor.reason.' + s.reason) ? ' ' + t('gwl.sensor.reason.' + s.reason) : '']));
      nodes.push(h('div', { class: 'gwe-actions' }, [
        actBtn(t('gwl.sensor.restart'), 'gwl-sensor-restart', 'btn-ghost btn-sm', () => putSensor(g, s, { restart: true }, t('gwl.sensor.restart_done'))),
        h('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'data-fk': 'gwl-to-log', text: t('gwl.sensor.to_log'), on: { click: () => {
          const log = cur && cur.box.querySelector('[data-wlan="log"]');
          if (log) log.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } } }),
      ]));
    } else {
      if (stickNode) nodes.push(stickNode);
      if (st === 'off') nodes.push(U.note('info', [t('gwl.sensor.off_text')]));
      if (!s.onThis && s.gatewayName) nodes.push(h('p', { class: 'gwe-d gwe-muted', text: t('gwl.sensor.on_other', { name: s.gatewayName }) }));
    }
    if (cfg && (st === 'ready' || st === 'off' || st === 'down')) nodes.push(...sensorSettings(g, s, cfg));
    const sw = cfg && st !== 'none' && st !== 'unsuitable'
      ? U.switchBtn(cfg.enabled, t('gwl.sensor.switch'), 'gwl-sensor-sw', () => {
        sw.disabled = true;
        putSensor(g, s, { enabled: !cfg.enabled }, t(cfg.enabled ? 'gwl.sensor.off_done' : 'gwl.sensor.on_done')).catch(fail);
      })
      : null;
    const right = h('div', { class: 'gwl-head-r' }, [U.tag(tone, t('gwl.sensor.state.' + st), true), sw]);
    return section('sensor', t('gwl.sensor.title'), right, nodes);
  }

  // networks (by name and band), channel, sensitivity — as in the mock-up, never an address
  function sensorSettings(g, s, cfg) {
    const out = [];
    const nets = Array.isArray(s.networks) ? s.networks : [];
    out.push(h('h4', { class: 'gwl-h4', text: t('gwl.sensor.nets') }));
    if (nets.length) {
      const list = h('ul', { class: 'gwl-devs', 'data-wlan-nets': String(nets.length) });
      nets.forEach((n, i) => {
        const l = K.networkLine(n);
        const cb = h('input', { type: 'checkbox', id: 'gwl-net-' + i, 'data-fk': 'gwl-net-' + i, checked: !!n.selected });
        cb.addEventListener('change', () => {
          cb.disabled = true;
          const keys = K.withNetwork(nets, n.key, cb.checked);
          putSensor(g, s, { networks: keys.length ? keys : 'auto' }, null).catch(fail);
        });
        list.appendChild(h('li', { class: 'gwl-dev', 'data-wlan-net': '' }, [
          cb, h('label', { for: 'gwl-net-' + i, class: 'gwl-dev-t' }, [h('strong', { text: line([l.name, l.meta[0]]) }), h('span', { class: 'gwe-d gwe-muted', text: line(l.meta.slice(1)) })]),
          U.tag(n.devices ? 'green' : 'grey', t(l.devices.key, tp(l.devices.params))),
        ]));
      });
      out.push(list);
      if (cfg.auto) out.push(h('p', { class: 'gwe-d gwe-muted', text: t('gwl.sensor.nets_auto') }));
    } else {
      out.push(h('p', { class: 'gwe-d', text: t('gwl.sensor.nets_none') }));
    }
    const scanBtn = actBtn(s.scanning ? t('gwl.sensor.scanning') : t('gwl.sensor.scan'), 'gwl-sensor-scan', 'btn-ghost btn-sm',
      () => putSensor(g, s, { scan: true }, t('gwl.sensor.scan_started')));
    if (s.scanning || !cfg.enabled) scanBtn.disabled = true;
    out.push(h('p', { class: 'gwe-d gwe-muted' }, [s.scannedAt ? t('gwl.sensor.nets_found', { at: U.fmtTime(s.scannedAt) }) : t('gwl.sensor.nets_foreign'), ' ', scanBtn]));
    const chs = K.channelChoices(s).map((c) => ({ value: c.value, label: t(c.key, tp(c.params)) }));
    out.push(h('div', { class: 'gwl-row' }, [h('span', { class: 'gwe-d', text: t('gwl.sensor.channel') }),
      seg(t('gwl.sensor.channel'), 'gwl-ch-', chs, cfg.channel === 'follow' ? 'follow' : String(cfg.channel),
        (v) => putSensor(g, s, { channel: v === 'follow' ? 'follow' : Number(v) }, null).catch(fail))]));
    out.push(h('p', { class: 'gwe-d gwe-muted', text: t('gwl.sensor.ch_hint') }));
    const sens = K.SENSITIVITIES.map((v) => ({ value: v, label: t('gwl.sensor.sens.' + v) }));
    out.push(h('div', { class: 'gwl-row' }, [h('span', { class: 'gwe-d', text: t('gwl.sensor.sens') }),
      seg(t('gwl.sensor.sens'), 'gwl-sens-', sens, cfg.sensitivity, (v) => putSensor(g, s, { sensitivity: v }, null).catch(fail))]));
    const st = K.sensitivityText(cfg.sensitivity, s.thresholds);
    out.push(h('p', { class: 'gwe-d gwe-muted', 'data-wlan-threshold': cfg.sensitivity, text: t(st.key, tp(st.params)) }));
    return out;
  }

  // ═══ Ausfall-Wächter ══════════════════════════════════════════════════
  function watchCard(g, d) {
    const id = g.peer_id;
    const s = d.settings;
    const nodes = [h('p', { class: 'gwe-d' }, [t('gwl.watch.lead', { s: (d.limits && d.limits.intervalSec) || 15 }), ' ', U.guide('feat.wlan')])];
    // "Ausfall-Wächter läuft auf": one gateway of the home network
    const home = Array.isArray(d.home) ? d.home : [];
    if (home.length > 1) {
      const selfSensor = home.some((x) => x.self && x.sensor);
      const choices = home.map((x) => ({ value: String(x.id), label: x.name + (x.platform === 'synology' ? ' (' + t('gwl.watch.nas') + ')' : '')
        + ' · ' + (x.self ? t('gwl.watch.this') : t(selfSensor ? 'gwl.watch.checks_this' : 'gwl.watch.other')) }));
      // by default on this gateway itself
      const curId = d.watcherId == null ? String(id) : String(d.watcherId);
      nodes.push(h('div', { class: 'gwl-row' }, [h('span', { class: 'gwe-d', text: t('gwl.watch.runs_on') }),
        seg(t('gwl.watch.runs_on'), 'gwl-on-', choices, curId, (v) => {
          // the watched devices move along
          U.api('PUT', url(v, '/wlan'), { enabled: true, devices: s.devices, minDown: s.minDown }).then(() => { U.toast(t('gwl.watch.moved')); return reload(id); }).catch(fail);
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
      const label = dev.name || dev.vendor || t('gwl.dev.unnamed');
      const cb = h('input', { type: 'checkbox', id: 'gwl-dev-' + i, 'data-fk': 'gwl-dev-' + dev.mac, checked: !!dev.watched });
      if (!dev.watched && s.devices.length >= max) cb.disabled = true;
      cb.addEventListener('change', () => {
        cb.disabled = true;
        put(id, { devices: K.withDevice(s.devices, dev.mac, cb.checked) }, null).catch(fail);
      });
      const tg = K.deviceTag(dev);
      // "Ring · aa:bb:cc:00:00:11 · Lernphase Tag 1 von 7": the MAC address to match the device with the
      // manufacturer's app (never an IP address); a private (random) one can change
      const ml = K.metaLine(dev, (d.limits && d.limits.learnDays) || 7);
      const meta = h('span', { class: 'gwe-d gwe-muted gwl-dev-m' });
      ml.forEach((p, j) => {
        if (j) meta.appendChild(document.createTextNode(' · '));
        if (p.mac) meta.append(h('code', { class: 'gwe-mono gwl-mac', 'data-wlan-mac': p.mac, text: p.mac }), ' ', U.copyBtn(() => p.mac, t('gwl.dev.copy_mac', { name: label })));
        else meta.appendChild(document.createTextNode(p.text != null ? p.text : t(p.key, p.params)));
      });
      const rn = dev.renamable ? actBtn(t('gwl.dev.rename'), 'gwl-rn-' + dev.mac, 'btn-ghost btn-sm', () => renameDialog(g, dev)) : null;
      if (rn) rn.setAttribute('aria-label', t('gwl.dev.rename_for', { name: label }));
      const tol = dev.watched ? h('select', { class: 'form-select gwl-tol', 'data-fk': 'gwl-tol-' + dev.mac, 'aria-label': t('gwl.dev.tolerance_for', { name: label }) },
        K.TOLERANCES.map((x) => h('option', { value: x, text: t('gwl.tol.' + x) }))) : null;
      if (tol) {
        tol.value = dev.tolerance || 'auto';
        tol.addEventListener('change', () => { tol.disabled = true; put(id, { devices: K.withDevice(s.devices, dev.mac, true, tol.value) }, null).catch(fail); });
      }
      list.appendChild(h('li', { class: 'gwl-dev', 'data-wlan-dev': dev.mac }, [
        cb, h('span', { class: 'gwl-dev-t' }, [h('label', { for: 'gwl-dev-' + i }, [h('strong', { text: label })]), ml.length ? meta : null]),
        tg ? U.tag(tg.tone, t(tg.key, tp(tg.params))) : null,
        // a guest of the network watch ("Gast (Besuch)"): marked, not proposed — ticking it stays possible
        dev.guest ? h('span', { class: 'tag tag-blue', 'data-wlan-guest': dev.mac, text: t('gwl.dev.guest') }) : null, tol, rn,
      ]));
    });
    if (!(d.devices || []).length) nodes.push(U.note('info', [t('gwl.watch.no_devices')]));
    else nodes.push(h('p', { class: 'gwe-d gwe-muted', 'data-wlan-match': '', text: t('gwl.watch.match_hint') }), list);
    if (d.sensorGateway) {
      nodes.push(h('p', { class: 'gwe-d', 'data-wlan-sensor-gw': '' }, t('gwl.watch.sensor_gw', { name: d.sensorGateway.name, state: t('gwl.devstate.' + (d.sensorGateway.state || 'unknown')) })));
    }
    nodes.push(h('div', { class: 'gwl-dev gwl-router' }, [h('span', { class: 'gwl-dev-t' }, [h('strong', { text: t('gwl.watch.router_name') }),
      h('span', { class: 'gwe-d gwe-muted', text: t('gwl.watch.router') })]), U.tag('grey', t('gwl.watch.router_always'))]));
    const n = s.devices.length;
    const choices = K.minDownChoices(n).map((v) => ({ value: String(v), label: v === 'all' ? t('gwl.watch.min_all') : t('gwl.watch.min_n', { n: v }) }));
    nodes.push(h('div', { class: 'gwl-row' }, [h('span', { class: 'gwe-d', text: t('gwl.watch.min') }),
      seg(t('gwl.watch.min'), 'gwl-min-', choices, String(s.minDown), (v) => put(id, { minDown: v === 'all' ? 'all' : Number(v) }, null).catch(fail), !n)]));
    nodes.push(h('p', { class: 'gwe-d gwe-muted', text: t('gwl.watch.single', { days: (d.limits && d.limits.learnDays) || 7 }) }));
    return section('watch', t('gwl.watch.title'), sw, nodes);
  }

  // "Umbenennen": the name of the network watch (on every gateway of the home network), empty = the host name
  function renameDialog(g, dev) {
    const id = g.peer_id;
    const dlg = U.openDialog({ title: t('gwl.dev.rename_title'), returnFk: 'gwl-rn-' + dev.mac });
    const inp = h('input', { type: 'text', id: 'gwl-rn-name', class: 'form-input', maxLength: 80, autocomplete: 'off', value: dev.named ? (dev.name || '') : '', placeholder: dev.hostname || dev.vendor || '' });
    const err = U.errorBox();
    dlg.body.append(
      h('p', { class: 'gwe-d' }, [t('gwl.dev.rename_mac') + ' ', h('code', { class: 'gwe-mono', text: dev.mac }),
        dev.hostname ? ' · ' + t('gwl.dev.rename_host', { host: dev.hostname }) : null]),
      h('label', { class: 'form-label', for: 'gwl-rn-name', text: t('gwl.dev.rename_label') }), inp,
      h('p', { class: 'gwe-d gwe-muted', text: t('gwl.dev.rename_hint') }), err);
    const ok = h('button', { type: 'button', class: 'btn btn-primary', 'data-fk': 'gwl-rn-ok', text: t('common.save') });
    dlg.foot.append(h('button', { type: 'button', class: 'btn btn-ghost', text: t('common.cancel'), on: { click: () => dlg.close(null) } }), ok);
    ok.addEventListener('click', () => {
      ok.disabled = true;
      U.showErr(err, '');
      const name = inp.value.trim() || null;
      U.api('PUT', url(id, '/wlan/devices/' + encodeURIComponent(dev.mac) + '/name'), { name }).then((j) => {
        const e = entry(id);
        if (j && j.wlan) { e.data = j.wlan; e.at = Date.now(); }
        dlg.close(true);
        U.toast(name ? t('gwl.dev.renamed', { name }) : t('gwl.dev.rename_reset'));
        redraw();
      }).catch((e) => { ok.disabled = false; U.showErr(err, errText(e)); });
    });
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') ok.click(); });
    inp.focus();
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

  // ─── The row in "Heimnetz im Blick" (tab "Funktionen") ─────────────────
  function featureRow(id, d, changed) {
    const w = d.wlan;
    if (!w) return null;
    const old = !w.supported;
    const target = w.runsOn ? w.runsOn.id : id;
    const sw = U.switchBtn(!!w.enabled, t('gwl.row.title'), 'gwn-f-wlan', () => {
      const next = sw.getAttribute('aria-checked') !== 'true';
      sw.disabled = true;
      sw.setAttribute('aria-checked', next ? 'true' : 'false');
      U.api('PUT', url(target, '/wlan'), { enabled: next })
        .then(() => { U.toast(t(next ? 'gwl.watch.on_done' : 'gwl.watch.off_done')); delete cache[String(id)]; return changed(id); })
        .catch((e) => { sw.disabled = false; sw.setAttribute('aria-checked', next ? 'false' : 'true'); D.alert({ message: errText(e), danger: true }); });
    }, old && !w.enabled);
    const extra = [];
    if (old) extra.push(h('span', { class: 'gwn-hint', 'data-wlan-old': '' }, [U.icon('info', 14), t('gwl.row.old', { min: w.minGateway, version: (d.support && d.support.version) || '—' })]));
    else {
      const parts = [t('gwl.row.sensor', { state: w.sensor && w.sensor.chip ? w.sensor.chip + ' · ' + t('gwl.sensor.state.' + w.sensor.state) : t('gwl.sensor.state.' + ((w.sensor && w.sensor.state) || 'none')) })];
      if (w.enabled) parts.push(t('gwl.row.watched', { n: w.watched || 0 }));
      if (w.runsOn) parts.push(t('gwl.row.runs_on', { name: w.runsOn.name || '—' }));
      extra.push(h('span', { class: 'gwe-d', 'data-wlan-row': '' }, parts.join(' · ')));
    }
    extra.push(h('a', { href: '#gw/' + encodeURIComponent(String(id)) + '/wlan', class: 'gwn-link', text: t('gwl.row.to_tab') }));
    return h('div', { class: 'gwn-fr', 'data-feature': 'wlan' }, [
      h('div', { class: 'gwn-fr-t' }, [h('strong', { text: t('gwl.row.title') }), h('span', { class: 'gwe-d' }, [t('gwl.row.text'), ' ', U.guide('feat.wlan')]), ...extra]),
      sw,
    ]);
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

  window.GCGatewayWlan = { mount, unmount, prefetch, badge, featureRow, _cache: cache };
})();
