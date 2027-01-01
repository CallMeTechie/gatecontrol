'use strict';

// Pure helpers of the gateway tab "Notleitung" (docs/feature-uplink-failover.md — no DOM), shared by
// public/js/gateway-uplink.js, public/js/gateways.js (badge, strip) and tests/gateway_uplink_kit.test.js.
//
//   listBadge(u)             { tone, key, hint, dot } of the badge in the gateway list and the head — u = g.uplink
//                            (null while switched off → null)
//   tabBadge(view)           { tone, key } of the tab badge or null
//   stateRow(view)           { key, tone } "Notleitung bereit" / "über LTE" / "gestört" / "noch nicht getestet" / …
//   routerRow(status)        { key } the backup router: antwortet / antwortet nicht / unbekannt
//   testRow(status)          { key, params } "14:30 · ok · 410 ms" (times stay ISO/ms for the caller to format)
//   volume(status)           { used, limit, pct, warn, key, params } "12 MB von 500 MB"
//   fmtBytes(n, lang)        "12 MB" / "1,4 GB"
//   capRows(view)            [{ ok, key, params }] "Was dieses Gateway kann"
//   reasonKey(reason)        i18n key of a self-test reason
//   eventLine(e)             { kindKey, tone, parts: [{ key, params }] } of a log row
//   strips(gateways)         [{ home, lostAt, since, n, names }] home networks on the backup line (gateway list)
//   checkForm(f)             null | { field, key } — the settings form before PUT (the server checks again)
//   isIpv4(s), sameNet(a, b, prefix)
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.GCGatewayUplinkKit = api;
})(typeof self !== 'undefined' ? self : this, function () {

  const REASONS = ['no_ip_tool', 'no_permission', 'no_policy_routing', 'no_lan', 'no_tunnel', 'not_tested'];

  function isIpv4(s) {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(s == null ? '' : s).trim());
    return !!m && m.slice(1).every((x) => Number(x) <= 255);
  }
  function toInt(ip) { return String(ip).trim().split('.').reduce((a, o) => ((a << 8) + Number(o)) >>> 0, 0); }
  function sameNet(a, b, prefix) {
    if (!isIpv4(a) || !isIpv4(b)) return false;
    const mask = prefix <= 0 ? 0 : (~(0xffffffff >>> prefix)) >>> 0;
    return ((toInt(a) & mask) >>> 0) === ((toInt(b) & mask) >>> 0);
  }

  function fmtBytes(n, lang) {
    const v = Math.max(0, Number(n) || 0);
    const MB = 1024 * 1024;
    let s;
    if (v >= 1024 * MB) s = (Math.round((v / (1024 * MB)) * 10) / 10) + ' GB';
    else if (v >= 10 * MB) s = Math.round(v / MB) + ' MB';
    else s = (Math.round((v / MB) * 10) / 10) + ' MB';
    return lang === 'en' ? s : s.replace('.', ',');
  }

  function listBadge(u) {
    if (!u || typeof u !== 'object') return null;
    switch (u.state) {
      case 'backup': return { tone: 'amber', key: 'gwp.card.uplink_backup', hint: u.exhausted ? 'gwp.card.uplink_backup_exhausted_hint' : 'gwp.card.uplink_backup_hint', dot: true };
      case 'ready': return { tone: 'green', key: 'gwp.card.uplink_ready', hint: 'gwp.card.uplink_ready_hint', dot: false };
      case 'down': return { tone: 'red', key: 'gwp.card.uplink_down', hint: 'gwp.card.uplink_down_hint', dot: true };
      case 'unsupported': return { tone: 'amber', key: 'gwp.card.uplink_unsupported', hint: 'gwp.card.uplink_unsupported_hint', dot: false };
      default: return { tone: 'grey', key: 'gwp.card.uplink_unknown', hint: 'gwp.card.uplink_unknown_hint', dot: false };
    }
  }

  function tabBadge(view) {
    if (!view || !view.settings || !view.settings.enabled) return null;
    const b = listBadge(view.badge);
    if (!b) return null;
    const keys = { 'gwp.card.uplink_backup': 'gwu.tab.backup', 'gwp.card.uplink_ready': 'gwu.tab.ready', 'gwp.card.uplink_down': 'gwu.tab.down', 'gwp.card.uplink_unsupported': 'gwu.tab.unsupported', 'gwp.card.uplink_unknown': 'gwu.tab.unknown' };
    return { tone: b.tone, key: keys[b.key] || 'gwu.tab.unknown' };
  }

  function stateRow(view) {
    const v = view || {};
    if (!v.settings || !v.settings.enabled) return { key: 'gwu.state.off', tone: 'grey' };
    const b = v.badge || {};
    const s = v.status || {};
    if (b.state === 'backup') return { key: s.unstable ? 'gwu.state.backup_unstable' : (s.exhausted ? 'gwu.state.backup_exhausted' : 'gwu.state.backup'), tone: 'amber' };
    if (b.state === 'ready') return { key: 'gwu.state.ready', tone: 'green' };
    if (b.state === 'down') return { key: 'gwu.state.down', tone: 'red' };
    if (b.state === 'unsupported') return { key: 'gwu.state.unsupported', tone: 'amber' };
    return { key: 'gwu.state.unknown', tone: 'grey' };
  }

  function routerRow(status) {
    const b = status && status.backup ? status.backup : {};
    if (b.lastTestAt == null) return { key: 'gwu.router.unknown' };
    if (b.lastTestOk === true) return { key: 'gwu.router.answers' };
    if (b.reason === 'router') return { key: 'gwu.router.silent' };
    return { key: 'gwu.router.answers_server_not' };
  }

  function testRow(status) {
    const b = status && status.backup ? status.backup : {};
    if (b.lastTestAt == null) return { key: 'gwu.test.never', params: {} };
    if (b.lastTestOk) return { key: 'gwu.test.ok', params: { at: b.lastTestAt, ms: b.lastTestMs == null ? '—' : b.lastTestMs } };
    return { key: 'gwu.test.failed', params: { at: b.lastTestAt, reason: { key: 'gwu.reason_backup.' + (b.reason || 'error') } } };
  }

  function volume(status, lang) {
    const s = status || {};
    const used = (s.bytes && s.bytes.month) || 0;
    const limit = s.limitBytes || 0;
    if (!limit) return { used, limit: 0, pct: null, warn: false, key: 'gwu.volume.no_limit', params: { used: fmtBytes(used, lang) } };
    const pct = Math.min(100, Math.round((used / limit) * 100));
    return { used, limit, pct, warn: pct >= 80, key: 'gwu.volume.of', params: { used: fmtBytes(used, lang), limit: fmtBytes(limit, lang) } };
  }

  function reasonKey(reason) { return 'gwu.reason.' + (REASONS.indexOf(reason) >= 0 ? reason : 'unknown'); }

  function capRows(view) {
    const v = view || {};
    const p = v.platform;
    const rows = [];
    if (v.capable) rows.push({ ok: true, key: 'gwu.cap.uplink', params: {} });
    else if (!v.supported) rows.push({ ok: false, key: 'gwu.cap.uplink_old', params: { min: v.minGateway || '—' } });
    else rows.push({ ok: false, key: 'gwu.cap.uplink_no', params: { reason: { key: reasonKey(p && p.reason) } } });
    if (v.capable && p && p.counter) rows.push({ ok: p.counter === 'iptables', key: p.counter === 'iptables' ? 'gwu.cap.counter_full' : 'gwu.cap.counter_tunnel', params: {} });
    rows.push({ ok: null, key: 'gwu.cap.later', params: {} });
    return rows;
  }

  const EVENT_KINDS = ['failover', 'restored', 'both_down', 'backup_down', 'backup_up', 'unstable', 'volume', 'test', 'house_role', 'house_path', 'house_volume'];
  function eventLine(e) {
    const x = e || {};
    const d = x.data || {};
    const kind = EVENT_KINDS.indexOf(x.kind) >= 0 ? x.kind : 'other';
    const tone = { failover: 'amber', restored: 'green', both_down: 'red', backup_down: 'red', backup_up: 'green', unstable: 'amber', volume: d.level === 'exhausted' ? 'red' : 'amber', test: d.ok ? 'green' : 'red',
      house_role: d.role === 'master' ? 'green' : (d.role === 'fault' ? 'red' : 'blue'), house_path: d.path === 'lte' ? 'amber' : 'green', house_volume: d.level === 'exhausted' ? 'red' : 'amber' }[kind] || 'grey';
    const parts = [];
    if (kind === 'failover') parts.push({ key: 'gwu.cause.' + (['router', 'isp'].indexOf(d.cause) >= 0 ? d.cause : 'unknown'), params: {} });
    if (kind === 'restored') {
      if (Number.isFinite(d.durationMs)) parts.push({ key: 'gwu.log.duration', params: { min: Math.max(1, Math.round(d.durationMs / 60000)) } });
      parts.push({ key: 'gwu.log.used', params: { bytes: d.bytes || 0 } });
      if (d.unstable) parts.push({ key: 'gwu.log.was_unstable', params: {} });
    }
    if (kind === 'backup_down') parts.push({ key: 'gwu.reason_backup.' + (d.reason || 'error'), params: {} });
    if (kind === 'unstable') parts.push({ key: 'gwu.log.switches', params: { n: d.switches || 0 } });
    if (kind === 'volume') parts.push({ key: d.level === 'exhausted' ? 'gwu.log.volume_exhausted' : 'gwu.log.volume_warn', params: { bytes: d.bytes || 0, limit: d.limitBytes || 0 } });
    if (kind === 'test') {
      parts.push({ key: d.ok ? 'gwu.log.test_ok' : 'gwu.log.test_failed', params: { ms: d.ms == null ? '—' : d.ms } });
      if (!d.ok && d.reason) parts.push({ key: 'gwu.reason_backup.' + d.reason, params: {} });
      if (d.active) parts.push({ key: 'gwu.log.test_active', params: {} });
    }
    // Haus-Failover (step 5): the role of the router address, the way of the selected devices, their data pot
    if (kind === 'house_role') parts.push({ key: 'gwu.log.house_role.' + (['master', 'backup', 'fault', 'off'].indexOf(d.role) >= 0 ? d.role : 'backup'), params: {} });
    // step 6 (load balancing): which of the two router addresses
    if (kind === 'house_role' && (d.vip === 'A' || d.vip === 'B')) parts.push({ key: 'gwu.log.house_vip', params: { vip: d.vip } });
    if (kind === 'house_path') parts.push({ key: d.path === 'lte' ? 'gwu.log.house_path_lte' : 'gwu.log.house_path_lan', params: {} });
    if (kind === 'house_volume') parts.push({ key: d.level === 'exhausted' ? 'gwu.log.house_volume_exhausted' : 'gwu.log.house_volume_warn', params: { bytes: d.bytes || 0, limit: d.limitBytes || 0, period: d.period === 'day' ? 'day' : 'month' } });
    return { kindKey: 'gwu.log.kind.' + kind, tone, parts };
  }

  /** Home networks whose gateways use the backup line now: one strip each in the gateway list. */
  function strips(gateways) {
    const byHome = {};
    (gateways || []).forEach((g) => {
      const u = g && g.uplink;
      if (!u || u.state !== 'backup') return;
      const k = String(u.home || g.peer_id);
      const s = byHome[k] || (byHome[k] = { home: k, lostAt: null, since: null, n: 0, names: [] });
      s.n += 1;
      s.names.push(g.name);
      if (u.lostAt && (s.lostAt == null || u.lostAt < s.lostAt)) s.lostAt = u.lostAt;
      if (u.since && (s.since == null || u.since < s.since)) s.since = u.since;
    });
    return Object.keys(byHome).sort().map((k) => byHome[k]);
  }

  function checkForm(f) {
    const x = f || {};
    if (!isIpv4(x.router)) return { field: 'router', key: 'gwu.form.err_router' };
    const prefix = Number(x.prefix);
    if (!Number.isInteger(prefix) || prefix < 16 || prefix > 30) return { field: 'prefix', key: 'gwu.form.err_prefix' };
    const a = String(x.address == null ? '' : x.address).trim();
    if (a) {
      if (!isIpv4(a)) return { field: 'address', key: 'gwu.form.err_address' };
      if (a === String(x.router).trim() || !sameNet(a, x.router, prefix)) return { field: 'address', key: 'gwu.form.err_address_net' };
    }
    const iv = Number(x.testIntervalMin);
    if (!Number.isInteger(iv) || iv < 5 || iv > 1440) return { field: 'testIntervalMin', key: 'gwu.form.err_interval' };
    const lim = Number(x.limitMb);
    if (!Number.isInteger(lim) || lim < 0 || lim > 1000000) return { field: 'limitMb', key: 'gwu.form.err_limit' };
    return null;
  }

  /** Is this limit (MB) used up this month already, and the one before was not? now: on the backup line, so the tunnel pauses at once → { used, now } | null */
  function usedUp(view, limitMb) {
    const v = view || {};
    const s = v.status || {};
    const used = (s.bytes && s.bytes.month) || 0;
    const over = (mb) => mb > 0 && used >= mb * 1024 * 1024;
    const on = s.active === 'backup' || (v.line && v.line.active === 'backup');
    return over(Number(limitMb)) && !over(Number((v.settings || {}).limitMb)) ? { used, now: !!on } : null;
  }

  return { usedUp, REASONS, EVENT_KINDS, isIpv4, sameNet, fmtBytes, listBadge, tabBadge, stateRow, routerRow, testRow, volume, reasonKey, capRows, eventLine, strips, checkForm };
});
