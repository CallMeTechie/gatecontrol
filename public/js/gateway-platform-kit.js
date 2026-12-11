'use strict';

// Pure helpers of „Was dieses Gateway kann“ (docs/feature-platform-check.md — no DOM), shared by
// public/js/gateway-platform.js (tab „Notleitung & DHCP“) and tests/gateway_platform_kit.test.js.
//
//   rows(view)                 [{ id, status, tone, icon, titleKey, okKey, reasonKey, reasonParams, fixKeys, hints }]
//                              one row per building block (failoverUplink, routing, vip, dhcp, address)
//   laterRows(view)            [{ key, noteKey }] building blocks of a later version (greyed)
//   serversRow(view)           { tone, key, params, items: [{ router, vendor }] } "who hands out addresses today"
//   runLine(view)              { key, params } "Zuletzt geprüft …" / "Prüfung läuft …" / "angefordert"
//   overviewHomes(ov, id)      the home networks of the overview, the one of gateway `id` first
//   cell(gw, check)            { tone, icon, key } one cell of the overview table
//   fixKeys(reason, platform)  i18n keys of the remedy, the platform-specific one first
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.GCGatewayPlatformKit = api;
})(typeof self !== 'undefined' ? self : this, function () {

  // address: fixed address in the home network (step 3, the condition of the DHCP role)
  const CHECKS = ['failoverUplink', 'routing', 'vip', 'dhcp', 'address'];
  const TONE = { ok: 'green', no: 'red', untestable: 'amber', unknown: 'grey' };
  const ICON = { ok: '✓', no: '–', untestable: '?', unknown: '·' };
  const PLATFORMS = ['rpi', 'synology', 'proxmox', 'linux'];

  function fixKeys(reason, platform) {
    if (!reason) return [];
    const out = [];
    if (PLATFORMS.indexOf(platform) >= 0) out.push('gpc.fix.' + reason + '.' + platform);
    out.push('gpc.fix.' + reason);
    return out;
  }

  function hintKeys(hints, platform) {
    return (hints || []).map((h) => {
      const keys = [];
      if (PLATFORMS.indexOf(platform) >= 0) keys.push('gpc.hint.' + h + '.' + platform);
      keys.push('gpc.hint.' + h);
      return keys;
    });
  }

  function okKey(id, e) {
    if (id === 'failoverUplink') return e.counter === 'wireguard' ? 'gpc.ok.failoverUplink_wireguard' : 'gpc.ok.failoverUplink';
    if (id === 'routing') return e.backend === 'legacy' ? 'gpc.ok.routing_legacy' : 'gpc.ok.routing_nft';
    if (id === 'vip') return e.multicast === false ? 'gpc.ok.vip_unicast' : 'gpc.ok.vip';
    if (id === 'dhcp') return e.port67 === 'own' ? 'gpc.ok.dhcp_own' : (e.kea ? 'gpc.ok.dhcp_kea' : 'gpc.ok.dhcp');
    if (id === 'address') return 'gpc.ok.address';
    return null;
  }

  function rows(view) {
    const v = view || {};
    const platform = v.gateway && v.gateway.platform;
    const checks = v.checks || {};
    return CHECKS.map((id) => {
      const e = checks[id] || { status: 'unknown', reason: null, hints: [] };
      let status = TONE[e.status] ? e.status : 'unknown';
      let reason = e.reason;
      const reasonParams = {};
      // the new blocks need a gateway with the self-test; step 1 (failoverUplink) reports on its own
      if (id !== 'failoverUplink' && !v.capable) {
        status = 'unknown';
        reason = v.supported ? 'not_reported' : 'update';
        reasonParams.min = v.minGateway || '—';
      }
      const row = {
        id, status, tone: TONE[status], icon: ICON[status], titleKey: 'gpc.check.' + id,
        okKey: status === 'ok' ? okKey(id, e) : null,
        reasonKey: status === 'ok' || !reason ? null : 'gpc.reason.' + reason,
        reasonParams,
        fixKeys: status === 'no' || status === 'untestable' ? fixKeys(reason, platform) : (reason === 'update' ? ['gpc.fix.update'] : []),
        hints: status === 'unknown' ? [] : hintKeys(e.hints, platform),
        noteKey: null,
      };
      // one gateway alone: the floating address needs a second one (as in the approved mockup)
      if (id === 'vip' && status === 'ok' && v.home && v.home.size < 2) row.noteKey = 'gpc.note.vip_single';
      return row;
    });
  }

  function laterRows(view) {
    const v = view || {};
    const single = !(v.home && v.home.size >= 2);
    return [{ key: 'gpc.later.dhcp_ha', noteKey: single ? 'gpc.later.needs_second' : 'gpc.later.version' }];
  }

  function serversRow(view) {
    const v = view || {};
    const s = v.dhcpServers || { status: 'unknown', servers: [], hints: [] };
    const items = (s.servers || []).map((x) => ({ router: !!x.router, vendor: x.vendor || null }));
    if (!v.capable || s.status === 'unknown') return { tone: 'grey', key: 'gpc.servers.unknown', params: {}, items: [] };
    if (s.status !== 'ok') return { tone: 'amber', key: 'gpc.servers.untestable', params: { reason: { key: 'gpc.reason.' + (s.reason || 'other') } }, items: [] };
    if (!items.length) return { tone: 'grey', key: 'gpc.servers.none', params: {}, items };
    if ((s.count || items.length) > 1) return { tone: 'red', key: 'gpc.servers.several', params: { n: s.count || items.length }, items };
    if (items[0].router) return { tone: 'green', key: 'gpc.servers.router', params: {}, items };
    return { tone: 'amber', key: items[0].vendor ? 'gpc.servers.other_vendor' : 'gpc.servers.other', params: { vendor: items[0].vendor || '' }, items };
  }

  function runLine(view) {
    const r = (view && view.run) || {};
    if (r.running) return { key: 'gpc.run.running', params: {} };
    if (r.pending) return { key: 'gpc.run.pending', params: {} };
    if (r.at == null) return { key: 'gpc.run.never', params: {} };
    return { key: 'gpc.run.at', params: { at: r.at, sec: r.durationMs == null ? '—' : Math.max(1, Math.round(r.durationMs / 1000)) } };
  }

  function overviewHomes(ov, id) {
    const homes = ((ov && ov.homes) || []).slice();
    const has = (h) => (h.gateways || []).some((g) => String(g.id) === String(id));
    homes.sort((a, b) => (has(b) ? 1 : 0) - (has(a) ? 1 : 0) || a.home - b.home);
    return homes.map((h) => ({ home: h.home, current: has(h), gateways: h.gateways || [] }));
  }

  function cell(gw, check) {
    const g = gw || {};
    if (check !== 'failoverUplink' && !g.capable) return { tone: 'grey', icon: '·', key: g.supported ? 'gpc.status.unknown' : 'gpc.all.update' };
    const e = (g.checks && g.checks[check]) || { status: 'unknown' };
    const st = TONE[e.status] ? e.status : 'unknown';
    return { tone: TONE[st], icon: ICON[st], key: 'gpc.status.' + st, reasonKey: e.reason ? 'gpc.reason.' + e.reason : null };
  }

  return { CHECKS, TONE, ICON, PLATFORMS, rows, laterRows, serversRow, runLine, overviewHomes, cell, fixKeys };
});
