'use strict';

// „Was dieses Gateway kann“ (docs/feature-platform-check.md) in the tab „Notleitung & DHCP“: the self-test of
// the gateway per building block (Ersatzleitung, Weiterleiten mit NAT, schwebende Router-Adresse, DHCP) with
// reason and remedy, the careful hint "who hands out addresses today", the button "Erneut prüfen", the greyed
// card of the later version and the overview over all gateways (the basis of the later roles). Shows only —
// no settings for DHCP, the floating address or routing in this step. Never an address.
//
//   window.GCGatewayPlatform.capCard(g)              → the card (or a loading card); data from load()
//   window.GCGatewayPlatform.houseCard(g)            → the greyed card "DHCP und Haus-Failover"
//   window.GCGatewayPlatform.overviewCard(g)         → all gateways, grouped by home network
//   window.GCGatewayPlatform.load(id, force) / loadOverview(force) / onChange(fn)
//
// gateway-uplink.js mounts these cards. Pure rules: gateway-platform-kit.js. Nothing here uses innerHTML.
(function () {
  const E = window.GCGatewayEdge;
  const K = window.GCGatewayPlatformKit;
  const D = window.GCDialog;
  if (!E || !E.ui || !K || !D) return;
  const U = E.ui;
  const h = D.el;
  const t = U.t;
  const API = '/api/v1/gateways/';

  function has(key) { return t(key) !== key; }
  function first(keys, params) { for (const k of keys || []) if (has(k)) return t(k, params); return null; }
  function errText(e) {
    const code = e && e.code;
    if (code && has('gpc.err.' + code)) return t('gpc.err.' + code);
    return U.errText(e);
  }
  function clock(ms) { return ms ? U.fmtTime(new Date(ms).toISOString(), false) : '—'; }
  function tp(p) {
    const out = {};
    Object.keys(p || {}).forEach((k) => {
      const v = p[k];
      if (v && typeof v === 'object' && v.key) out[k] = t(v.key, tp(v.params));
      else if (k === 'at') out[k] = clock(v);
      else out[k] = v == null ? '—' : v;
    });
    return out;
  }

  // ─── Data ─────────────────────────────────────────────────────────────
  const cache = {};
  const ov = { data: null, err: null, at: 0, inflight: null };
  const listeners = [];
  function changed() { listeners.forEach((fn) => { try { fn(); } catch (_) { /* the tab is gone */ } }); }
  function entry(id) { const k = String(id); if (!cache[k]) cache[k] = { data: null, err: null, at: 0, inflight: null }; return cache[k]; }
  function load(id, force) {
    const e = entry(id);
    if (e.inflight) return e.inflight;
    if (!force && e.data && Date.now() - e.at < 8000) return Promise.resolve(e.data);
    e.inflight = U.api('GET', API + encodeURIComponent(String(id)) + '/platform-check').then((j) => {
      e.data = j.platform; e.err = null; e.at = Date.now(); e.inflight = null;
      return e.data;
    }, (err) => { e.err = err; e.inflight = null; throw err; });
    return e.inflight;
  }
  function loadOverview(force) {
    if (ov.inflight) return ov.inflight;
    if (!force && ov.data && Date.now() - ov.at < 8000) return Promise.resolve(ov.data);
    ov.inflight = U.api('GET', API + 'platform-check').then((j) => {
      ov.data = j.overview; ov.err = null; ov.at = Date.now(); ov.inflight = null;
      return ov.data;
    }, (err) => { ov.err = err; ov.inflight = null; throw err; });
    return ov.inflight;
  }
  function onChange(fn) { if (listeners.indexOf(fn) < 0) listeners.push(fn); }
  function offChange(fn) { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); }

  function section(key, title, right, children, cls) {
    const c = U.card(title, right, { id: 'gpc-' + key, cls: 'gwu-card gpc-card' + (cls ? ' ' + cls : '') });
    c.card.setAttribute('data-platform', key);
    children.filter(Boolean).forEach((n) => c.body.appendChild(n));
    return c.card;
  }

  // ═══ Card "Was dieses Gateway kann" ═══════════════════════════════════
  function rowNode(r) {
    const lines = [];
    if (r.okKey) lines.push(h('p', { class: 'gpc-d', text: t(r.okKey) }));
    (r.details || []).forEach((x) => lines.push(h('p', { class: 'gpc-d gpc-detail', 'data-platform-detail': x.key.split('.').pop(), text: t(x.key, x.params) })));
    if (r.reasonKey) lines.push(h('p', { class: 'gpc-d gpc-why', text: has(r.reasonKey) ? t(r.reasonKey, r.reasonParams) : t('gpc.reason.other') }));
    const fix = first(r.fixKeys, r.reasonParams);
    if (fix) lines.push(h('p', { class: 'gpc-d gpc-fix' }, [h('strong', { text: t('gpc.fix_label') + ' ' }), fix]));
    r.hints.forEach((keys) => { const s = first(keys); if (s) lines.push(h('p', { class: 'gpc-d gpc-hint', text: s })); });
    if (r.noteKey) lines.push(h('p', { class: 'gpc-d gpc-hint', text: t(r.noteKey) }));
    return h('li', { class: 'gpc-row', 'data-platform-check': r.id, 'data-status': r.status }, [
      h('span', { class: 'gpc-ic gpc-ic-' + r.status, 'aria-hidden': 'true', text: r.icon }),
      h('div', { class: 'gpc-main' }, [
        h('div', { class: 'gpc-head' }, [h('span', { class: 'gpc-t', text: t(r.titleKey) }), U.tag(r.tone, t('gpc.status.' + r.status))]),
        ...lines,
      ]),
    ]);
  }

  function serversNode(d) {
    const s = K.serversRow(d);
    const items = s.items.map((x) => h('li', { 'data-dhcp-server': x.router ? 'router' : 'other' }, [
      U.tag(x.router ? 'green' : 'amber', t(x.router ? 'gpc.servers.item_router' : 'gpc.servers.item_other')),
      x.vendor ? h('span', { class: 'gpc-d', text: ' ' + x.vendor }) : null,
    ]));
    const hints = ((d.dhcpServers && d.dhcpServers.hints) || []).map((hn) => first(['gpc.hint.' + hn])).filter(Boolean).map((x) => h('p', { class: 'gpc-d gpc-hint', text: x }));
    return h('div', { class: 'gpc-servers', 'data-platform-servers': s.key.split('.').pop() }, [
      h('div', { class: 'gpc-head' }, [h('span', { class: 'gpc-t', text: t('gpc.servers.title') }), U.tag(s.tone, t('gpc.servers.tag_' + s.tone))]),
      h('p', { class: 'gpc-d', text: t(s.key, tp(s.params)) }),
      items.length > 1 ? h('ul', { class: 'gpc-srv' }, items) : null,
      ...hints,
      d.capable && d.dhcpServers && d.dhcpServers.status === 'ok' ? h('p', { class: 'gpc-d gpc-muted', text: t('gpc.servers.method') }) : null,
    ]);
  }

  function capCard(g) {
    const id = g.peer_id;
    const e = entry(id);
    const d = e.data;
    if (!d) {
      if (!e.inflight && !e.err) load(id, false).then(changed, changed);
      const body = e.err ? U.note('crit', [errText(e.err)]) : h('p', { class: 'gwe-loading', role: 'status', text: t('gwe.loading') });
      return section('caps', t('gpc.title'), null, [body]);
    }
    const rows = K.rows(d).map(rowNode);
    const later = K.laterRows(d).map((r) => h('li', { class: 'gpc-row gpc-later', 'data-platform-later': r.key }, [
      h('span', { class: 'gpc-ic gpc-ic-unknown', 'aria-hidden': 'true', text: '·' }),
      h('div', { class: 'gpc-main' }, [
        h('div', { class: 'gpc-head' }, [h('span', { class: 'gpc-t', text: t(r.key) }), U.tag('grey', t('gpc.later.tag'))]),
        h('p', { class: 'gpc-d', text: t(r.noteKey) }),
      ]),
    ]));
    const run = K.runLine(d);
    const runText = h('p', { class: 'gpc-d gpc-run', role: 'status', 'data-platform-run': run.key.split('.').pop(), text: t(run.key, tp(run.params)) });
    const btn = h('button', { type: 'button', class: 'btn btn-primary btn-sm', 'data-fk': 'gpc-run', text: t('gpc.run.button'), disabled: !d.capable || !!(d.run && (d.run.running || d.run.pending)) });
    btn.addEventListener('click', () => {
      btn.disabled = true;
      U.api('POST', API + encodeURIComponent(String(id)) + '/platform-check/run').then((j) => {
        e.data = j.platform; e.at = Date.now();
        U.toast(t('gpc.run.sent'));
        changed();
      }, (err) => { D.alert({ message: errText(err), danger: true }); btn.disabled = false; });
    });
    const nodes = [
      h('p', { class: 'gwe-d gwe-muted', text: t('gpc.lead') }),
      h('ul', { class: 'gpc-list' }, rows.concat(later)),
      serversNode(d),
      runText,
      d.run && d.run.skipped && d.run.skipped.length ? h('p', { class: 'gpc-d gpc-hint', text: t('gpc.run.skipped', { list: d.run.skipped.join(', ') }) }) : null,
      h('p', { class: 'gpc-d gpc-muted', text: t('gpc.run.safe') }),
      h('div', { class: 'gwe-actions' }, [btn, U.guide('feat.platform')]),
    ];
    if (!d.capable) nodes.push(h('p', { class: 'gpc-d gpc-hint', 'data-platform-update': '', text: t('gpc.run.needs_update', { min: d.minGateway || '—' }) }), h('div', { class: 'gwe-actions' }, [U.whatsNew(g)]));
    return section('caps', t('gpc.title'), null, nodes);
  }

  // ═══ Card "DHCP und Haus-Failover" (later version, greyed) ═════════════
  function houseCard(g) {
    const d = entry(g.peer_id).data;
    const single = !(d && d.home && d.home.size >= 2);
    return section('house', t('gpc.house.title'), U.tag('grey', t('gpc.later.tag')), [
      h('p', { class: 'gwe-d', text: t('gpc.house.text') }),
      single ? h('p', { class: 'gwe-d gwe-muted', text: t('gpc.house.single') }) : null,
      h('div', { class: 'gwe-actions' }, [
        h('button', { type: 'button', class: 'btn btn-ghost btn-sm', disabled: true, 'aria-disabled': 'true', title: t('gpc.later.tag'), text: t('gpc.house.setup') }),
      ]),
    ], 'gpc-off');
  }

  // ═══ Card "Alle Gateways: was sie können" ═════════════════════════════
  function overviewCard(g) {
    if (!ov.data) {
      if (!ov.inflight && !ov.err) loadOverview(false).then(changed, changed);
      return section('all', t('gpc.all.title'), null, [ov.err ? U.note('crit', [errText(ov.err)]) : h('p', { class: 'gwe-loading', role: 'status', text: t('gwe.loading') })]);
    }
    const cols = K.CHECKS;
    const homes = K.overviewHomes(ov.data, g.peer_id);
    const nodes = [h('p', { class: 'gwe-d gwe-muted', text: t('gpc.all.lead') })];
    if (!homes.length) nodes.push(h('p', { class: 'gwe-d', text: t('gpc.all.empty') }));
    homes.forEach((home) => {
      const title = home.current ? t('gpc.all.this_home') : t('gpc.all.home', { name: (home.gateways[0] && home.gateways[0].name) || '—' });
      const table = h('table', { class: 'gwl-log gpc-table' }, [
        h('caption', { class: 'gpc-cap', text: title }),
        h('thead', null, h('tr', null, [h('th', { scope: 'col', text: t('gpc.all.col.gateway') })]
          .concat(cols.map((c) => h('th', { scope: 'col', text: t('gpc.all.col.' + c) })))
          .concat([h('th', { scope: 'col', text: t('gpc.all.col.dhcpServers') }), h('th', { scope: 'col', text: t('gpc.all.col.checked') })]))),
        h('tbody', null, home.gateways.map((gw) => h('tr', { 'data-platform-gw': String(gw.id), class: String(gw.id) === String(g.peer_id) ? 'gpc-self' : null }, [
          h('th', { scope: 'row' }, [
            h('a', { href: '#gw/' + encodeURIComponent(String(gw.id)) + '/lte', text: gw.name || '—' }),
            !gw.online ? h('span', { class: 'gpc-d gwe-muted', text: ' · ' + t('gpc.all.offline') }) : null,
          ]),
          ...cols.map((c) => {
            const x = K.cell(gw, c);
            return h('td', { 'data-status': x.key.split('.').pop(), title: x.reasonKey && has(x.reasonKey) ? t(x.reasonKey, { min: ov.data.minGateway || '—' }) : t(x.key) }, [
              h('span', { class: 'gpc-ic gpc-ic-' + (x.tone === 'green' ? 'ok' : x.tone === 'red' ? 'no' : x.tone === 'amber' ? 'untestable' : 'unknown'), 'aria-hidden': 'true', text: x.icon }),
              h('span', { class: 'gpc-cell-t', text: ' ' + t(x.key) }),
            ]);
          }),
          h('td', { text: !gw.capable || !gw.dhcpServers || gw.dhcpServers.status !== 'ok' ? '—' : t(gw.dhcpServers.foreign ? 'gpc.all.foreign_yes' : 'gpc.all.foreign_no') }),
          h('td', { text: gw.checkedAt ? clock(gw.checkedAt) : '—' }),
        ]))),
      ]);
      nodes.push(h('div', { class: 'gwl-log-wrap gpc-wrap', 'data-platform-home': String(home.home) }, table));
    });
    nodes.push(h('p', { class: 'gpc-d gwe-muted', text: t('gpc.all.legend') }));
    return section('all', t('gpc.all.title'), null, nodes);
  }

  window.GCGatewayPlatform = { capCard, houseCard, overviewCard, load, loadOverview, onChange, offChange, _cache: cache, _ov: ov };
})();
