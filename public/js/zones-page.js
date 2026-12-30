'use strict';

// Domains & Routen — zones page (zones.njk). Lists zones (base domains) as
// collapsible cards with one row per host ("Port außen → Ziel im LAN" per
// entry). Editing happens in the dialogs: "Host bearbeiten" / "Neuer Host"
// (host-dialogs.js), "Domain-Einstellungen" (domain-modal.js) and the entry
// editor (entry-editor.js). Data: GET /api/v1/zones, re-fetched after every
// mutation and on gc:routes / gc:monitor / gc:reconnected / gc:tls.
(function () {
  const V = window.GCZonesView;
  const UI = window.GCZonesUI;
  const DM = window.GCDomainModal;
  const HD = window.GCHostDialogs;
  const TG = window.GCTlsUI || null;   // TLS guard markers (tls-ui.js), optional
  const root = document.getElementById('zn-zones');
  if (!V || !UI || !root) return;
  const { t, el, icon } = UI;
  const $ = (id) => document.getElementById(id);

  const LS_COLLAPSED = 'gc_zones_collapsed_v1';
  const MANY_HOSTS = 12;       // zones above this show the first PREVIEW_HOSTS + "n more"
  const PREVIEW_HOSTS = 10;

  const state = {
    data: null,                // what the page shows: `loaded` minus pending deletes
    loaded: null,              // last GET /zones
    lastSync: null,
    error: null,
    errorToasted: false,
    stale: false,
    // Filters live in the URL hash (#q=…&type=…&risk=…&gw=…), release B §9.
    f: V.filtersFromHash(window.location.hash),
    collapsed: readCollapsed(),
    showAll: new Set(),
    sel: new Set(),            // selected entry ids (bulk actions); survives reloads
    bulkBusy: false,
    flash: null,               // host id to highlight once (after "Neuer Host")
  };

  function emptyFilters() { return { q: '', type: null, access: null, state: null, risk: null, gatewayKey: null }; }

  // Mirror the filters into the hash without adding history entries.
  function writeHash() {
    const h = V.filtersToHash(state.f);
    const cur = window.location.hash.replace(/^#/, '');
    if (h === cur) return;
    try { history.replaceState(null, '', window.location.pathname + window.location.search + (h ? '#' + h : '')); } catch (_) { /* ignore */ }
  }

  function readCollapsed() {
    try { return new Set(JSON.parse(UI.lsGet(LS_COLLAPSED, '[]'))); } catch (_) { return new Set(); }
  }
  function saveCollapsed() { UI.lsSet(LS_COLLAPSED, JSON.stringify(Array.from(state.collapsed))); }

  // "1 Domain" / "4 Domains": optional '<key>_one' variant for count 1.
  function tn(key, n) {
    const one = window.GC.t && window.GC.t[key + '_one'];
    return n === 1 && one ? one.split('{{count}}').join('1') : t(key, { count: n });
  }

  // ─── Loading ───────────────────────────────────────────────────────────
  let inflight = null;
  let rerun = false;
  function load() {
    if (inflight) { rerun = true; return inflight; }
    inflight = (async () => {
      try {
        do {
          rerun = false;
          const res = await UI.call(api.get('/api/v1/zones'));
          state.loaded = {
            zones: res.zones || [],
            unassigned: res.unassigned || [],
            gateways: res.gateways || [],
            pools: res.pools || [],
            peers: res.peers || null,
            // the zone of the device names and whether its wildcard is in use (new-host dialog)
            vpn_zone: res.vpn_zone || null,
          };
          state.lastSync = new Date();
        } while (rerun);
        state.data = V.withoutRemoved(state.loaded, removing);
        pruneSelection();
        state.error = null;
        state.errorToasted = false;
        show();
      } catch (err) {
        state.error = err;
        if (!state.data) render();
        else {
          if (!state.errorToasted) { state.errorToasted = true; UI.toastError(err); }
          // No fresh data: what a finished delete had hidden is unknown again.
          if (state.data !== V.withoutRemoved(state.loaded, removing)) { try { show(); } catch (_) { /* the error above stands */ } }
        }
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  // The loaded data minus what is being deleted right now, drawn on the page
  // and in the open dialogs.
  function show() {
    if (!state.loaded) return;
    state.data = V.withoutRemoved(state.loaded, removing);
    render();
    if (DM) DM.refresh();
    if (HD) HD.refresh();
  }

  // A DELETE answers only after the server synced Caddy (the row is gone
  // before that), and an answer can get lost on the way. So what is being
  // deleted leaves the page at once: removing({ hosts, entries }) hides the
  // ids and returns the function that ends it — the caller reloads afterwards,
  // which brings the row back if the server kept it.
  const removing = { hosts: new Set(), entries: new Set() };
  function markRemoving(ids) {
    const hosts = ((ids && ids.hosts) || []).filter((id) => !removing.hosts.has(id));
    const entries = ((ids && ids.entries) || []).filter((id) => !removing.entries.has(id));
    hosts.forEach((id) => removing.hosts.add(id));
    entries.forEach((id) => removing.entries.add(id));
    show();
    return () => {
      hosts.forEach((id) => removing.hosts.delete(id));
      entries.forEach((id) => removing.entries.delete(id));
    };
  }

  let debounceTimer = null;
  function scheduleLoad() {
    if (document.hidden) { state.stale = true; return; }
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(load, 300);
  }

  // ─── Rendering ─────────────────────────────────────────────────────────
  // Page re-renders wait while a popup menu is open (it would lose its anchor).
  let renderPending = false;
  UI.onMenuClosed(() => { if (renderPending) setTimeout(render, 0); });

  // Nearest scrolling ancestor (<main> in the Aurora shell).
  function scroller() {
    for (let n = root.parentElement; n && n !== document.body; n = n.parentElement) {
      const oy = getComputedStyle(n).overflowY;
      if ((oy === 'auto' || oy === 'scroll') && n.scrollHeight > n.clientHeight) return n;
    }
    return document.scrollingElement || document.documentElement;
  }

  function render() {
    if (UI.menuOpen() && root.querySelector('.rt-more[aria-expanded="true"], .sh-shield[aria-expanded="true"]')) { renderPending = true; return; }
    renderPending = false;
    const sc = scroller();
    const top = sc.scrollTop;
    // Keep keyboard focus on the same control across the rebuild.
    const act = document.activeElement;
    const focusKey = act && root.contains(act) && act.dataset ? act.dataset.rtFocus : null;
    if (!state.data) {
      root.replaceChildren(state.error
        ? el('div', { class: 'zn-empty zn-error rt-empty-page', role: 'alert' }, [icon('alert', 16), UI.errMsg(state.error),
          el('button', { type: 'button', class: 'btn btn-secondary rt-btn', text: t('zones.retry'), on: { click: () => load() } })])
        : el('div', { class: 'zn-empty rt-empty-page', text: t('common.loading') }));
      return;
    }
    const all = V.pageZones(state.data);
    renderSummary(all);
    renderGatewayFilter(all);
    renderToolbarState();
    const active = V.isFilterActive(state.f);
    const zones = V.filterZones(all, state.f);

    const nodes = [];
    if (!all.length) {
      nodes.push(el('div', { class: 'rt-empty-card' }, [
        el('span', { class: 'rt-empty-icon', 'aria-hidden': 'true' }, [icon('globe', 22)]),
        el('div', { class: 'rt-empty-title', text: t('zones.empty_title') }),
        el('div', { class: 'rt-empty-text', text: t('zones.empty_text') }),
        el('button', { type: 'button', class: 'btn btn-primary rt-btn', on: { click: openAddDomain } }, [icon('plus', 16), t('zones.add_domain')]),
      ]));
    } else if (!zones.length) {
      nodes.push(el('div', { class: 'rt-empty-page' }, [t('zones.no_match'), ' ',
        el('button', { type: 'button', class: 'rt-link-btn', text: t('zones.reset_filters'), on: { click: resetFilters } })]));
    } else {
      const fullByKey = new Map(all.map((z) => [V.zoneKey(z), z]));
      zones.forEach((z) => nodes.push(renderZone(z, fullByKey.get(V.zoneKey(z)) || z, active)));
    }
    root.replaceChildren(...nodes);
    updateCollapseAll(zones, active);
    renderBulkBar(zones);
    sc.scrollTop = top;
    if (focusKey) {
      const n = root.querySelector('[data-rt-focus="' + focusKey + '"]');
      if (n) n.focus();
    }
    if (state.flash != null) {
      const row = root.querySelector('.rt-host[data-host-id="' + state.flash + '"]');
      state.flash = null;
      if (row) {
        row.scrollIntoView({ block: 'nearest' });
        row.classList.add('rt-flash');
        setTimeout(() => row.classList.remove('rt-flash'), 1800);
      }
    }
  }

  // "2 Domains · 7 Hosts · 9 Weiterleitungen · 1 deaktiviert" (the KPIs).
  function renderSummary(all) {
    const s = V.summarize(all);
    const entries = all.reduce((n, z) => n + V.countEntries(z).entries, 0);
    const parts = [tn('zones.sum_domains', s.domains), tn('zones.sum_hosts', s.hosts), tn('zones.sum_entries', entries)];
    if (s.disabled) parts.push(tn('zones.sum_disabled', s.disabled));
    const sum = $('zn-summary');
    if (sum) sum.textContent = parts.join(' · ');
  }

  function renderToolbarState() {
    const f = state.f;
    const type = $('zn-type');
    if (type) {
      type.querySelectorAll('[data-type]').forEach((b) => {
        const on = (b.dataset.type || null) === (f.type || null);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    }
    const st = $('zn-status');
    if (st) st.value = V.statusValue(f);
    const risk = $('zn-risk');
    if (risk) risk.value = f.risk || '';
  }

  function renderGatewayFilter(all) {
    const sel = $('zn-gateway-filter');
    if (!sel) return;
    const choices = V.gatewayChoices(all);
    if (state.f.gatewayKey && !choices.some((c) => c.key === state.f.gatewayKey)) state.f.gatewayKey = null;
    const opts = [el('option', { value: '', text: t('zones.gateway_filter_all') })];
    choices.forEach((c) => {
      const label = c.kind === 'pool' ? t('zones.gateway_pool', { name: c.name }) : c.name;
      opts.push(el('option', { value: c.key, text: label }));
    });
    sel.replaceChildren(...opts);
    sel.value = state.f.gatewayKey || '';
    const wrap = sel.closest('.rt-selectbox') || sel;
    wrap.hidden = choices.length < 2 && !state.f.gatewayKey;
  }

  function updateCollapseAll(zones, active) {
    const btn = $('zn-collapse-all');
    if (!btn) return;
    const keys = zones.map(V.zoneKey);
    btn.hidden = !keys.length || active;
    const allCollapsed = keys.length > 0 && keys.every((k) => state.collapsed.has(k));
    const label = allCollapsed ? t('zones.expand_all') : t('zones.collapse_all');
    btn.setAttribute('aria-label', label);
    btn.title = label;
    const lbl = btn.querySelector('.zn-collapse-lbl');
    if (lbl) lbl.textContent = label;
    btn.dataset.allCollapsed = allCollapsed ? '1' : '';
  }

  function zoneMeta(zone) {
    const c = V.countEntries(zone);
    const parts = [tn('zones.meta_hosts', c.hosts), tn('zones.meta_entries', c.entries)];
    if (c.disabled) parts.push(tn('zones.meta_disabled', c.disabled));
    if (!zone.unassigned) parts.push(t(zone.default_external_enabled ? 'zones.meta_default_ext' : 'zones.meta_default_int'));
    return parts.join(' · ');
  }

  // zone: filtered copy (rows); full: unfiltered zone (health, counts).
  function renderZone(zone, full, filterActive) {
    const key = V.zoneKey(zone);
    const collapsed = !filterActive && state.collapsed.has(key);
    const g = zone.gateway || {};
    const name = zone.unassigned ? t('zones.unassigned') : zone.domain;
    const titleId = 'rt-zt-' + key.replace(/[^a-z0-9]/gi, '');
    const bodyId = 'rt-zb-' + key.replace(/[^a-z0-9]/gi, '');

    const zoneEntries = [];
    zone.hosts.forEach((h) => zoneEntries.push(...V.selectableEntries(h, state.f)));
    const toggle = el('button', {
      type: 'button', class: 'rt-zone-toggle', 'aria-expanded': collapsed ? 'false' : 'true', 'aria-controls': bodyId,
      'aria-label': t(collapsed ? 'zones.expand_zone' : 'zones.collapse_zone', { domain: name }),
      disabled: filterActive, dataset: { rtFocus: 'zt-' + key },
      on: { click: () => toggleZone(key, filterActive) },
    }, [icon('down', 16)]);

    const actions = zone.unassigned ? null : el('div', { class: 'rt-zone-actions' }, [
      el('button', { type: 'button', class: 'btn rt-btn rt-btn-teal rt-btn-sm rt-add-host', dataset: { rtFocus: 'za-' + key }, on: { click: () => openNewHost(zone.domain_id) } }, [icon('plus', 15), t('zones.add_host')]),
      el('button', { type: 'button', class: 'btn btn-secondary rt-btn rt-btn-sm zn-edit-domain', dataset: { rtFocus: 'zs-' + key }, on: { click: () => openDomain(zone.domain_id) } }, [icon('sliders', 15), t('zones.domain_settings')]),
    ]);
    const head = el('div', { class: 'rt-zone-head' }, [
      selectBox(zoneEntries, t('zones.select_zone', { domain: name }), 'sh-sel-zone'),
      toggle,
      el('div', { class: 'rt-zone-info' }, [
        el('div', { class: 'rt-zone-line' }, [
          el('h2', { class: 'rt-zone-title zn-domain', id: titleId, text: name }),
          zone.unassigned ? null : ((TG && TG.dnsTag(zone, { onChanged: load })) || UI.verificationTag(zone)),
          zone.unassigned ? null : el('span', { class: 'rt-gw-pill zn-gw-pill' + (g.online === false ? ' off' : ''), title: g.online === false ? t('zones.gateway_offline_hint') : null }, [
            icon(UI.gatewayIconName(g.kind), 13), UI.targetText(g),
          ]),
        ]),
        el('div', { class: 'rt-zone-meta' }, [UI.healthDot(full.health || V.worstHealth(full.hosts.map(V.hostHealth))), el('span', { text: zoneMeta(full) })]),
      ]),
      actions,
    ]);

    const card = el('section', { class: 'rt-zone zn-zone' + (collapsed ? ' rt-collapsed' : ''), 'aria-labelledby': titleId, dataset: { zoneKey: key } }, [head]);
    if (collapsed) return card;

    const bodyNodes = [];
    if (zone.hosts.length) {
      bodyNodes.push(el('div', { class: 'rt-cols', 'aria-hidden': 'true' }, [
        el('span', { class: 'rt-col-sel' }),
        el('span', { class: 'rt-col-host', text: t('zones.col_host') }),
        el('span', { class: 'rt-col-lines', text: t('zones.col_lines') }),
        el('span', { class: 'rt-col-access', text: t('zones.col_access') }),
        el('span', { class: 'rt-col-status', text: t('zones.col_status') }),
        el('span', { class: 'rt-col-actions' }),
      ]));
    }
    let hosts = zone.hosts;
    let hidden = 0;
    if (!filterActive && hosts.length > MANY_HOSTS && !state.showAll.has(key)) {
      hidden = hosts.length - PREVIEW_HOSTS;
      hosts = hosts.slice(0, PREVIEW_HOSTS);
    }
    const list = el('ul', { class: 'rt-hosts' }, hosts.map((h) => renderHostRow(h, zone)));
    if (hosts.length) bodyNodes.push(list);
    if (hidden) {
      bodyNodes.push(el('button', { type: 'button', class: 'rt-more-hosts zn-more', on: { click: () => { state.showAll.add(key); render(); } } }, [
        t('zones.more_hosts', { count: hidden }),
      ]));
    }
    if (!zone.hosts.length) {
      bodyNodes.push(el('div', { class: 'rt-zone-empty' }, [
        el('span', { text: t('zones.zone_empty') }),
        zone.unassigned ? null : el('button', { type: 'button', class: 'btn btn-primary rt-btn rt-btn-sm', on: { click: () => openNewHost(zone.domain_id) } }, [icon('plus', 15), t('zones.zone_empty_add')]),
      ]));
    } else if (!zone.unassigned) {
      bodyNodes.push(el('button', { type: 'button', class: 'rt-add-host-row', on: { click: () => openNewHost(zone.domain_id) } }, [
        icon('plus', 15), t('zones.add_host_in', { domain: zone.domain }),
      ]));
    }
    card.appendChild(el('div', { class: 'rt-zone-body', id: bodyId }, bodyNodes));
    return card;
  }

  // Host aliases (secopt-ui.js, security options §A): '+ www' after the name.
  function aliasNote(host) {
    const SO = window.GCSecOptUI;
    const text = SO ? SO.aliasSummary(host) : '';
    if (!text) return null;
    return el('span', { class: 'so-alias-more rt-alias-more', title: SO.hostAliases(host).fqdns.join(', '), text });
  }

  function noteText(n) {
    if (n.id === 'port_label') return n.value;
    if (n.id === 'waf') return t(n.value === 'block' ? 'waf.chip_block' : 'waf.chip_detect');
    if (n.id === 'backend_https') return 'Backend HTTPS';
    if (n.id === 'tls_sni') return 'TLS-SNI';
    if (n.id === 'hsts') return 'HSTS';
    return t('zones.note_' + n.id);
  }

  function entryLineEl(e) {
    const line = V.entryLine(e);
    const name = line.notes.find((n) => n.id === 'name');
    const notes = line.notes.filter((n) => n.id !== 'name');
    const chip = UI.typeChip(line.type, e.enabled ? '' : 'off');
    if (TG && !V.isL4(e)) TG.decorateChip(chip, e);
    return el('div', { class: 'rt-line' + (e.enabled ? '' : ' off'), dataset: { entryId: String(e.id) } }, [
      chip,
      el('span', { class: 'rt-from', text: line.from }),
      el('span', { class: 'rt-arrow', 'aria-hidden': 'true' }, [icon('arrow', 14)]),
      el('span', { class: 'rt-to', text: line.to }),
      name ? el('span', { class: 'rt-line-name od-name', text: name.value }) : null,
      notes.map((n) => el('span', { class: 'rt-note' + (n.id === 'rdp' ? ' rt-note-purple' : n.id === 'udp_gateway' || n.id === 'closing' ? ' rt-note-amber' : n.id === 'con10er' ? ' rt-note-teal rt-note-con10er' : ''), text: noteText(n), title: n.id === 'closing' ? t('zones.note_closing_hint') : n.id === 'udp_gateway' ? t('zones.note_udp_gateway_hint') : n.id === 'con10er' ? t('zones.note_con10er_hint') : null })),
      e.enabled ? null : el('span', { class: 'rt-note rt-note-off', text: t('zones.note_off') }),
      // Body limit / mTLS tags (secopt-ui.js) and the certificate problem tag
      // (tls-ui.js, opens the certificate detail).
      window.GCSecOptUI ? window.GCSecOptUI.entryTags(e) : null,
      TG ? TG.entryTag(e, { onChanged: () => load() }) : null,
    ]);
  }

  function renderHostRow(host, zone) {
    const on = V.hostEnabled(host);
    const health = V.hostHealth(host);
    const apex = V.isApex(host);
    const tlsText = TG ? TG.hostProblemText(host) : null;
    const label = V.hostLabel(host);
    const sfx = zone.unassigned ? '' : (apex ? ' ' + zone.domain : '.' + zone.domain);
    const desc = [];
    if (host.description) desc.push(host.description);
    if (host.template && host.template !== 'rdp' && host.template !== 'con10er') desc.push(t('host.template_badge', { name: t('template.' + host.template) }));
    const lines = V.visibleEntries(host, state.f);
    const selected = V.selectableEntries(host, state.f);
    const fqdn = host.fqdn || label;

    const shields = (host.entries || []).filter((e) => !V.isL4(e) && !e.rdp_owned)
      .map((e) => UI.shieldEl(e, { onPick: (k) => fixProtection(e, host, zone, k) })).filter(Boolean);

    // A card of a route CON10ER owns (no host): only its protection is edited here.
    const managedLead = host.id == null && host.managed_by ? (host.entries || []).find((e) => e.managed_by) : null;
    const edit = host.id != null
      ? el('button', { type: 'button', class: 'btn btn-secondary rt-btn rt-btn-sm rt-edit-host', dataset: { rtFocus: 'he-' + host.id }, 'aria-label': t('zones.edit_host_named', { host: fqdn }), on: { click: () => openHost(host.id) } }, [icon('pencil', 14), el('span', { class: 'rt-edit-text', text: t('zones.edit') })])
      : managedLead
        ? el('button', { type: 'button', class: 'btn btn-secondary rt-btn rt-btn-sm rt-edit-protection', title: t('zones.note_con10er_hint'), on: { click: () => { if (HD) HD.openOptions(managedLead, host, zone, { section: 'security' }); } } }, [icon('sliders', 14), el('span', { class: 'rt-edit-text', text: t('entry.con10er_protect') })])
        : el('a', { href: '/rdp', class: 'btn btn-secondary rt-btn rt-btn-sm', title: t('entry.rdp_hint') }, [icon('rdp', 14), t('entry.rdp_link')]);
    const more = host.id != null ? el('button', {
      type: 'button', class: 'rt-more zn-ibtn', 'aria-label': t('zones.more_actions', { host: fqdn }), title: t('zones.more_actions', { host: fqdn }),
      'aria-haspopup': 'menu', 'aria-expanded': 'false', dataset: { rtFocus: 'hm-' + host.id },
      on: { click: (e) => { e.stopPropagation(); UI.openMenu(e.currentTarget, hostMenuItems(host, zone)); } },
    }, [icon('more', 16)]) : null;

    return el('li', {
      class: 'rt-host zn-host' + (on ? '' : ' off') + (selected.length && selected.every((e) => state.sel.has(e.id)) ? ' sh-selected' : ''),
      dataset: { hostId: String(host.id) },
    }, [
      selectBox(selected, t('zones.select_host', { host: fqdn }), 'sh-sel-host'),
      el('div', { class: 'rt-host-name' }, [
        el('div', { class: 'rt-host-title' }, [
          host.template === 'printer' ? icon('printer', 13) : null,
          el('span', { class: 'rt-host-label zn-name', text: label }),
          sfx ? el('span', { class: 'rt-host-sfx', text: sfx }) : null,
          aliasNote(host),
        ]),
        desc.length || host.gateway_override ? el('div', { class: 'rt-host-desc' }, [
          desc.join(' · '),
          host.gateway_override ? el('span', { class: 'rt-tag rt-tag-amber rt-tag-xs', title: t('host.override_hint'), text: t('host.override_tag') }) : null,
        ]) : null,
      ]),
      el('div', { class: 'rt-lines' }, lines.length ? lines.map(entryLineEl) : [el('span', { class: 'rt-muted', text: '—' })]),
      el('div', { class: 'rt-host-access' }, [UI.accessTag(V.hostAccess(host)), shields]),
      el('div', { class: 'rt-host-status' + (tlsText ? ' tg-host-problem' : '') }, [
        UI.healthDot(tlsText && health === 'ok' ? 'degraded' : health),
        el('span', { class: 'rt-status-text', text: tlsText || UI.hostStatusText(host, zone) }),
      ]),
      el('div', { class: 'rt-host-actions' }, [edit, more]),
    ]);
  }

  function hostMenuItems(host, zone) {
    const fqdn = host.fqdn || V.hostLabel(host);
    const httpEntry = (host.entries || []).find((e) => !V.isL4(e) && e.enabled);
    const on = V.hostEnabled(host);
    const SO = window.GCSecOptUI;
    const alias = SO && !zone.unassigned ? SO.aliasMenuItem(host, zone, { onChanged: () => load() }) : null;
    return [
      { icon: 'pencil', label: t('zones.edit_host'), onClick: () => openHost(host.id) },
      httpEntry && host.fqdn ? { icon: 'ext', label: t('host.open'), onClick: () => window.open('https://' + host.fqdn, '_blank', 'noopener') } : null,
      alias,
      { icon: 'power', label: on ? t('host.disable') : t('host.enable'), onClick: () => toggleHost(host, !on) },
      '-',
      { icon: 'trash', label: t('host.delete'), danger: true, onClick: () => { if (HD) HD.deleteHost(host, zone); } },
    ];
  }

  async function toggleHost(host, enabled) {
    try {
      await UI.call(api.put('/api/v1/hosts/' + host.id + '/toggle', { enabled }));
      UI.toastOk(t(enabled ? 'host.enabled_ok' : 'host.disabled_ok', { host: host.fqdn || V.hostLabel(host) }));
    } catch (err) { UI.toastError(err); }
    // Also after an error: a lost answer says nothing about what the server did.
    await load();
  }

  // Shield popup item → the place where that protection is configured.
  const PROTECTION_TARGET = {
    auth: { section: 'auth' },
    mtls: { section: 'auth', focus: 'edit-mtls-block' },
    ip_filter: { section: 'access', focus: 'edit-ip-filter-block' },
    waf: { section: 'security', focus: 'edit-waf-block' },
    hsts: { section: 'security', focus: 'edit-hsts-block' },
    rate_limit: { section: 'security', focus: 'edit-rate-limit-block' },
  };
  function fixProtection(e, host, zone, key) {
    if (HD) HD.openOptions(e, host, zone, PROTECTION_TARGET[key] || { section: 'security' });
  }

  function toggleZone(key, filterActive) {
    if (filterActive) return;
    if (state.collapsed.has(key)) state.collapsed.delete(key); else state.collapsed.add(key);
    saveCollapsed();
    render();
  }

  function openDomain(domainId, hostId) {
    if (hostId != null && HD) { HD.openHost(hostId); return; }
    if (DM) DM.open(domainId);
  }
  function openHost(hostId) { if (HD) HD.openHost(hostId); }
  function openNewHost(domainId) { if (HD) HD.openNewHost(domainId); }

  function resetFilters() {
    state.f = emptyFilters();
    const s = $('zn-search');
    if (s) s.value = '';
    writeHash();
    render();
  }

  // ─── Bulk selection (release B §2/§9) ──────────────────────────────────
  // state.sel holds entry ids. A row checkbox stands for the host's
  // selectable entries (with an entry-level filter: the matching ones), the
  // zone checkbox for all rows of the zone; both are tri-state.
  function selectBox(entries, label, cls) {
    const ids = entries.map((e) => e.id);
    const n = ids.filter((id) => state.sel.has(id)).length;
    const cb = el('input', { type: 'checkbox', class: 'sh-sel-cb', checked: ids.length > 0 && n === ids.length, disabled: !ids.length, 'aria-label': label });
    cb.indeterminate = n > 0 && n < ids.length;
    cb.addEventListener('click', (e) => e.stopPropagation());
    cb.addEventListener('change', () => {
      const all = ids.length > 0 && ids.every((id) => state.sel.has(id));
      ids.forEach((id) => { if (all) state.sel.delete(id); else state.sel.add(id); });
      render();
      // keep keyboard users on the same checkbox after the rebuild
      const again = window.CSS && CSS.escape ? root.querySelector('.sh-sel-cb[aria-label="' + CSS.escape(label) + '"]') : null;
      if (again) again.focus();
    });
    return el('label', { class: 'sh-sel rt-sel ' + (cls || ''), title: label, on: { click: (e) => e.stopPropagation() } }, [cb]);
  }

  // Drop ids that vanished or became RDP-owned after a reload (gc:routes).
  function pruneSelection() {
    if (!state.sel.size || !state.data) return;
    const idx = V.entryIndex(V.pageZones(state.data));
    Array.from(state.sel).forEach((id) => {
      const hit = idx.get(id);
      if (!hit || hit.entry.rdp_owned) state.sel.delete(id);
    });
  }

  function selectedEntries() {
    const idx = V.entryIndex(V.pageZones(state.data));
    return Array.from(state.sel).map((id) => idx.get(id)).filter(Boolean).map((x) => x.entry);
  }

  function visibleSelectable(zones) {
    const out = [];
    zones.forEach((z) => z.hosts.forEach((h) => out.push(...V.selectableEntries(h, state.f))));
    return out;
  }

  const BULK_ACTIONS = [
    { id: 'waf', label: 'bulk.waf_on', icon: 'shield' },
    { id: 'hsts', label: 'bulk.hsts_on', icon: 'shield' },
    { id: 'monitoring', label: 'bulk.monitoring_on', icon: 'refresh' },
    { id: 'enable', label: 'bulk.enable', icon: 'check' },
    { id: 'disable', label: 'bulk.disable', icon: 'x' },
  ];

  function renderBulkBar(zones) {
    const bar = $('zn-bulkbar');
    if (!bar) return;
    const n = state.sel.size;
    bar.hidden = n === 0;
    document.body.classList.toggle('sh-bulk-open', n > 0);
    if (!n) return;
    const vis = visibleSelectable(zones);
    const visSel = vis.filter((e) => state.sel.has(e.id)).length;
    const hidden = n - visSel;
    const count = $('zn-bulk-count');
    if (count) count.textContent = t('bulk.selected', { count: n }) + (hidden > 0 ? ' · ' + t('bulk.hidden', { count: hidden }) : '');
    const sel = selectedEntries();
    const box = $('zn-bulk-actions');
    const btns = [];
    if (vis.length > visSel) {
      btns.push(el('button', { type: 'button', class: 'btn btn-ghost zn-btn-sm sh-bulk-all', text: t('bulk.select_visible', { count: vis.length }),
        on: { click: () => { vis.forEach((e) => state.sel.add(e.id)); render(); } } }));
    }
    BULK_ACTIONS.forEach((a) => {
      const plan = V.bulkPlan(sel, a.id, {});
      const lockedWaf = a.id === 'waf' && window.GC.features && window.GC.features.waf === false;
      const off = state.bulkBusy || !plan.ids.length || lockedWaf;
      btns.push(el('button', {
        type: 'button', class: 'btn ' + (a.id === 'disable' ? 'btn-ghost' : 'btn-secondary') + ' zn-btn-sm sh-bulk-btn', disabled: off,
        dataset: { bulk: a.id }, title: lockedWaf ? t('waf.err.license') : (!plan.ids.length ? t('bulk.none_applicable') : null),
        on: { click: () => runBulk(a.id) },
      }, [icon(a.icon, 12), t(a.label)]));
    });
    btns.push(el('button', { type: 'button', class: 'zn-ibtn sh-bulk-clear', title: t('bulk.clear'), 'aria-label': t('bulk.clear'),
      on: { click: () => { state.sel.clear(); render(); } } }, [icon('x', 13)]));
    if (box) box.replaceChildren(...btns);
  }

  function bulkErrorText(f) {
    const KEYS = {
      HSTS_REQUIRES_HTTPS: 'hsts.err.requires_https', HSTS_MAX_AGE_INVALID: 'hsts.err.max_age_invalid',
      HSTS_PRELOAD_REQUIREMENTS: 'hsts.err.preload_requirements', WAF_REQUIRES_HTTP: 'waf.err.requires_http',
      WAF_MODE_INVALID: 'waf.err.mode_invalid', WAF_PARANOIA_INVALID: 'waf.err.paranoia_invalid', NOT_FOUND: 'bulk.err_not_found',
    };
    const k = f && KEYS[f.code];
    return k && window.GC.t[k] ? t(k) : ((f && f.error) || t('zones.error_generic'));
  }

  function entryLabel(id) {
    const hit = V.entryIndex(V.pageZones(state.data)).get(id);
    if (!hit) return '#' + id;
    const c = V.entryChip(hit.entry, { hsts: false, waf: false });
    const host = hit.host.fqdn || V.hostLabel(hit.host) || hit.entry.domain || ('#' + id);
    return host + ' · ' + c.proto + ' ' + (c.out || '') + (c.in ? ' → ' + c.in : '');
  }

  // Confirmation (+ WAF mode/level) → Promise<{ mode, paranoia } | null>
  function bulkDialog(action, plan) {
    const d = UI.dialog({ title: t('bulk.title_' + action) });
    d.overlay.classList.add('sh-bulk-dialog');
    d.overlay.dataset.bulk = action;
    const pick = { mode: 'detect', paranoia: 1 };
    d.body.appendChild(el('p', { class: 'zn-dialog-msg', text: t('bulk.msg_' + action) }));
    if (action === 'waf') {
      const mode = el('select', { class: 'form-select zn-select sh-bulk-mode', 'aria-label': t('waf.mode_label') }, [
        el('option', { value: 'detect', text: t('waf.mode_detect') }), el('option', { value: 'block', text: t('waf.mode_block') })]);
      const level = el('select', { class: 'form-select zn-select sh-bulk-level', 'aria-label': t('waf.paranoia_label') },
        [1, 2, 3, 4].map((n) => el('option', { value: String(n), text: t('waf.paranoia_' + n) })));
      const hint = el('p', { class: 'form-hint sh-bulk-hint', text: t('waf.recommendation') });
      mode.addEventListener('change', () => { pick.mode = mode.value; hint.hidden = mode.value !== 'block'; });
      level.addEventListener('change', () => { pick.paranoia = parseInt(level.value, 10) || 1; });
      hint.hidden = true;
      d.body.appendChild(el('div', { class: 'sh-bulk-fields' }, [
        el('label', { class: 'zn-f' }, [el('span', { class: 'zn-f-label', text: t('waf.mode_label') }), mode]),
        el('label', { class: 'zn-f' }, [el('span', { class: 'zn-f-label', text: t('waf.paranoia_label') }), level]),
      ]));
      d.body.appendChild(hint);
    }
    d.body.appendChild(el('p', { class: 'zn-dialog-detail sh-bulk-affected', text: t('bulk.affected', { n: plan.ids.length }) }));
    if (plan.skipped) d.body.appendChild(el('p', { class: 'zn-dialog-detail sh-bulk-skipped', text: t('bulk.skipped', { count: plan.skipped }) }));
    const ok = el('button', { type: 'button', class: 'btn ' + (action === 'disable' ? 'btn-danger' : 'btn-primary'), text: t('bulk.ok'), on: { click: () => d.close(pick) } });
    d.foot.appendChild(el('button', { type: 'button', class: 'btn btn-ghost', text: t('common.cancel'), on: { click: () => d.close(null) } }));
    d.foot.appendChild(ok);
    ok.focus();
    return d.promise.then((r) => (r && typeof r === 'object' ? r : null));
  }

  function showBulkFailures(failed) {
    const d = UI.dialog({ title: t('bulk.err_title') });
    d.overlay.classList.add('sh-bulk-error');
    d.body.appendChild(el('p', { class: 'zn-dialog-msg', text: t('bulk.err_intro') }));
    d.body.appendChild(el('ul', { class: 'sh-bulk-fail-list' }, failed.map((f) => el('li', { dataset: { entryId: String(f.id) } }, [
      el('span', { class: 'sh-bulk-fail-entry zn-mono', text: entryLabel(f.id) }),
      el('span', { class: 'sh-bulk-fail-why', text: bulkErrorText(f) }),
    ]))));
    const close = el('button', { type: 'button', class: 'btn btn-secondary', text: t('common.close'), on: { click: () => d.close(null) } });
    d.foot.appendChild(close);
    close.focus();
  }

  async function runBulk(action) {
    if (state.bulkBusy) return;
    const plan = V.bulkPlan(selectedEntries(), action, {});
    if (!plan || !plan.ids.length) { UI.toastError(t('bulk.none_applicable')); return; }
    if (plan.tooMany) { UI.toastError(t('bulk.too_many', { max: V.BULK_MAX })); return; }
    const pick = await bulkDialog(action, plan);
    if (!pick) return;
    const set = V.bulkPlan(selectedEntries(), action, pick).set;
    state.bulkBusy = true;
    render();
    try {
      const res = await UI.call(api.post('/api/v1/routes/bulk', { ids: plan.ids, set }));
      const changed = typeof res.changed === 'number' ? res.changed : plan.ids.length;
      if (changed) UI.toastOk(t('bulk.done', { changed, n: plan.ids.length }));
      else UI.toastOk(t('bulk.done_none'));
      state.sel.clear();
    } catch (err) {
      const data = (err && err.data) || {};
      if (data.code === 'BULK_INVALID' && Array.isArray(data.failed) && data.failed.length) showBulkFailures(data.failed);
      else if (data.code === 'CADDY_SYNC_FAILED') UI.toastError(t('bulk.err_caddy'));
      else if (data.feature && !data.limit) UI.toastError(t('bulk.err_license') + (data.error ? ' (' + data.error + ')' : ''));
      else UI.toastError(err);
    } finally {
      state.bulkBusy = false;
    }
    await load();
    render();
  }

  // ─── "Domain hinzufügen" ───────────────────────────────────────────────
  function openAddDomain() {
    let submit;
    const d = UI.dialog({ title: t('zones.add_domain'), onEnter: () => submit.click() });
    const input = el('input', { type: 'text', class: 'form-input zn-input zn-mono', placeholder: 'example.com', 'aria-label': t('zones.domain_name'), maxLength: 253, autocomplete: 'off', spellcheck: 'false' });
    const status = el('div', { class: 'zn-domain-status', 'aria-live': 'polite' });
    d.body.appendChild(el('label', { class: 'form-label', text: t('zones.domain_name') }));
    d.body.appendChild(input);
    d.body.appendChild(el('span', { class: 'form-hint', text: t('zones.add_domain_hint') }));
    d.body.appendChild(status);
    let added = null;

    function showStatus(row) {
      const verified = row.status === 'verified';
      status.replaceChildren(el('div', { class: 'zn-domain-result' }, [
        UI.verificationTag({ verification: row.status || 'pending' }),
        el('span', { class: 'zn-mono', text: row.domain }),
      ]));
      if (!verified) {
        status.appendChild(el('p', { class: 'zn-dialog-detail', text: row.status === 'failed' ? t('zones.domain_failed_hint') : t('zones.domain_pending_hint') }));
        if (row.resolved_ip) status.appendChild(el('p', { class: 'zn-dialog-detail zn-mono', text: t('zones.domain_resolves_to', { ip: row.resolved_ip }) }));
      }
    }

    submit = el('button', { type: 'button', class: 'btn btn-primary', text: t('zones.add_domain_submit') });
    submit.addEventListener('click', async () => {
      if (added) { // second click = re-check DNS
        UI.busy(submit, true);
        try {
          const res = await UI.call(api.post('/api/settings/domains/' + added.id + '/verify', {}));
          added = res.data || added;
          showStatus(added);
          if (added.status === 'verified') { UI.toastOk(t('zones.domain_added_verified', { domain: added.domain })); d.close(true); }
          load();
        } catch (err) { UI.toastError(err); } finally { UI.busy(submit, false); }
        return;
      }
      const domain = input.value.trim().toLowerCase().replace(/\.+$/, '');
      if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) {
        status.replaceChildren(el('div', { class: 'zn-field-error', role: 'alert', text: t('zones.domain_invalid') }));
        input.focus();
        return;
      }
      UI.busy(submit, true);
      try {
        const res = await UI.call(api.post('/api/settings/domains', { domain }));
        const row = res.data || { domain, status: 'pending' };
        load();
        if (row.status === 'verified') {
          UI.toastOk(t('zones.domain_added_verified', { domain: row.domain || domain }));
          d.close(true);
          return;
        }
        added = row;
        input.disabled = true;
        showStatus(row);
        UI.busy(submit, false);
        submit.textContent = t('zones.reverify');
        cancel.textContent = t('common.close');
        return;
      } catch (err) {
        status.replaceChildren(el('div', { class: 'zn-field-error', role: 'alert', text: UI.errMsg(err) }));
      }
      UI.busy(submit, false);
    });
    const cancel = el('button', { type: 'button', class: 'btn btn-ghost', text: t('common.cancel'), on: { click: () => d.close(null) } });
    d.foot.appendChild(cancel);
    d.foot.appendChild(submit);
    input.focus();
  }

  // ─── Toolbar wiring ────────────────────────────────────────────────────
  function initToolbar() {
    const search = $('zn-search');
    let qTimer = null;
    if (search) {
      search.value = state.f.q || '';
      search.addEventListener('input', () => {
        clearTimeout(qTimer);
        qTimer = setTimeout(() => { state.f.q = search.value; writeHash(); render(); }, 150);
      });
    }
    const type = $('zn-type');
    if (type) {
      type.addEventListener('click', (e) => {
        const b = e.target.closest('[data-type]');
        if (!b) return;
        state.f.type = b.dataset.type || null;
        writeHash();
        render();
      });
    }
    const status = $('zn-status');
    if (status) status.addEventListener('change', () => { state.f = V.applyStatus(state.f, status.value); writeHash(); render(); });
    const risk = $('zn-risk');
    if (risk) risk.addEventListener('change', () => { state.f.risk = risk.value || null; writeHash(); render(); });
    const gw = $('zn-gateway-filter');
    if (gw) gw.addEventListener('change', () => { state.f.gatewayKey = gw.value || null; writeHash(); render(); });
    // Back/forward or a link like /routes#risk=nowaf (quick search) while on the page.
    window.addEventListener('hashchange', () => {
      state.f = V.filtersFromHash(window.location.hash);
      if (search) search.value = state.f.q || '';
      render();
    });

    const ca = $('zn-collapse-all');
    if (ca) {
      ca.addEventListener('click', () => {
        const keys = V.filterZones(V.pageZones(state.data), state.f).map(V.zoneKey);
        const expand = ca.dataset.allCollapsed === '1';
        keys.forEach((k) => { if (expand) state.collapsed.delete(k); else state.collapsed.add(k); });
        saveCollapsed();
        render();
      });
    }
    const add = $('zn-add-domain');
    if (add) add.addEventListener('click', openAddDomain);
    const nh = $('zn-new-host');
    if (nh) nh.addEventListener('click', () => {
      const z = (state.data && state.data.zones) || [];
      if (!z.length) { openAddDomain(); return; }
      openNewHost(z[0].domain_id);
    });
  }

  // ─── Init ──────────────────────────────────────────────────────────────
  if (DM) DM.bind({ getData: () => state.data, reload: load, removing: markRemoving, lastSync: () => state.lastSync });
  initToolbar();
  render();
  load().then(() => {
    // Deep links: /routes?domain=<id>[&host=<id>] (certificates, security,
    // quick search), /routes?action=add (quick search) and
    // /routes?action=new-host (dashboard "Neuer Host" — same as the button).
    try {
      const q = new URLSearchParams(window.location.search);
      const domainId = q.get('domain');
      const hostId = q.get('host');
      if (q.get('action') === 'add') {
        openAddDomain();
        history.replaceState(null, '', window.location.pathname + window.location.hash);
      } else if (q.get('action') === 'new-host') {
        const z = (state.data && state.data.zones) || [];
        if (z.length) openNewHost(z[0].domain_id); else openAddDomain();
        history.replaceState(null, '', window.location.pathname + window.location.hash);
      } else if (state.data && ((domainId != null && domainId !== '') || (hostId != null && hostId !== ''))) {
        openDomain(domainId ? Number(domainId) : null, hostId != null && hostId !== '' ? Number(hostId) : undefined);
        history.replaceState(null, '', window.location.pathname + window.location.hash);
      }
    } catch (_) { /* ignore */ }
  });

  ['gc:routes', 'gc:monitor', 'gc:reconnected', 'gc:tls'].forEach((ev) => document.addEventListener(ev, scheduleLoad));
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.stale) { state.stale = false; scheduleLoad(); }
  });

  window.GCZonesPage = {
    reload: load, openDomain, openHost, openNewHost, openAddDomain, getData: () => state.data,
    flashHost: (id) => { state.flash = id; render(); },
    // Bulk selection, for scripts/tests: ids of the selected entries.
    selection: () => Array.from(state.sel),
  };
})();
