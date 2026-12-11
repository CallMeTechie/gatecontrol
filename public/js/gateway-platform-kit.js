'use strict';

// Pure helpers of „Was dieses Gateway kann“ (docs/feature-platform-check.md — no DOM), shared by
// public/js/gateway-platform.js (tab „Notleitung & DHCP“) and tests/gateway_platform_kit.test.js.
//
//   rows(view)                 [{ id, status, tone, icon, titleKey, okKey, reasonKey, reasonParams, fixKeys, hints }]
//                              one row per building block (failoverUplink, routing, vip, dhcp, address, dhcpHa);
//                              dhcpHa also has `details` [{ key, params }]: hook, partner, clock
//   laterRows(view)            [{ key, noteKey }] building blocks of a later version (greyed) — none since step 4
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
  // dhcpHa: partner of the DHCP failover (step 4)
  const CHECKS = ['failoverUplink', 'routing', 'vip', 'dhcp', 'address', 'dhcpHa'];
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
    if (id === 'dhcpHa') return e.partner === 'ok' ? 'gpc.ok.dhcpHa_partner' : 'gpc.ok.dhcpHa';
    return null;
  }

  /** dhcpHa: the three questions of the self-test — hook there? partner reachable? clock in sync? */
  function haDetails(e) {
    if (!e || e.status === 'unknown') return [];
    const out = [{ key: e.hook ? 'gpc.ha.hook_ok' : 'gpc.ha.hook_no', params: {} }];
    out.push({ key: 'gpc.ha.partner_' + (['none', 'ok', 'unreachable', 'tls', 'unknown'].indexOf(e.partner) >= 0 ? e.partner : 'none'), params: {} });
    const skew = e.clockSkewS == null ? null : Math.abs(e.clockSkewS);
    if (e.clock === 'ok') out.push({ key: e.clockSource === 'partner' ? 'gpc.ha.clock_ok_partner' : 'gpc.ha.clock_ok', params: { s: skew == null ? '—' : String(skew).replace('.', ',') } });
    else if (e.clock === 'skew') out.push({ key: skew == null ? 'gpc.ha.clock_skew_cert' : 'gpc.ha.clock_skew', params: { s: skew == null ? '—' : String(Math.round(skew)) } });
    else out.push({ key: 'gpc.ha.clock_unknown', params: {} });
    return out;
  }

  function rows(view) {
    const v = view || {};
    const platform = v.gateway && v.gateway.platform;
    const checks = v.checks || {};
    return CHECKS.map((id) => {
      const e = checks[id] || { status: 'unknown', reason: null, hints: [] };
      let status = TONE[e.status] ? e.status : 'unknown';
      // dhcpHa: a busy port is the sync port 8647/TCP, not 67
      let reason = id === 'dhcpHa' && e.reason === 'port_busy' ? 'ha_port_busy' : e.reason;
      const reasonParams = {};
      // the new blocks need a gateway with the self-test; step 1 (failoverUplink) reports on its own
      if (id !== 'failoverUplink' && !v.capable) {
        status = 'unknown';
        reason = v.supported ? 'not_reported' : 'update';
        reasonParams.min = v.minGateway || '—';
      } else if (id === 'dhcpHa' && !v.haCapable) {
        // the failover block came with a later gateway release
        status = 'unknown';
        reason = 'update';
        reasonParams.min = v.minGatewayHa || '—';
      }
      const row = {
        id, status, tone: TONE[status], icon: ICON[status], titleKey: 'gpc.check.' + id,
        okKey: status === 'ok' ? okKey(id, e) : null,
        reasonKey: status === 'ok' || !reason ? null : 'gpc.reason.' + reason,
        reasonParams,
        fixKeys: status === 'no' || status === 'untestable' ? fixKeys(reason, platform) : (reason === 'update' ? ['gpc.fix.update'] : []),
        hints: status === 'unknown' ? [] : hintKeys(e.hints, platform),
        noteKey: null,
        details: id === 'dhcpHa' && status !== 'unknown' ? haDetails(e) : [],
      };
      // one gateway alone: the failover needs a second one
      if (id === 'dhcpHa' && status === 'ok' && v.home && v.home.size < 2) row.noteKey = 'gpc.note.ha_single';
      // one gateway alone: the floating address needs a second one (as in the approved mockup)
      if (id === 'vip' && status === 'ok' && v.home && v.home.size < 2) row.noteKey = 'gpc.note.vip_single';
      return row;
    });
  }

  function laterRows() {
    // step 4: the DHCP failover is a real building block now (dhcpHa) — nothing left for later here
    return [];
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

  return { CHECKS, TONE, ICON, PLATFORMS, rows, laterRows, haDetails, serversRow, runLine, overviewHomes, cell, fixKeys };
});
