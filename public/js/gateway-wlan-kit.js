'use strict';

// Pure helpers of the gateway tab "WLAN-Wächter" (Hausalarm, docs/feature-wlan-guard.md — no DOM), shared
// by public/js/gateway-wlan.js and tests/gateway_wlan_kit.test.js.
//
//   levelTag(level)              { tone, key } of the state: quiet | medium | high
//   deviceTag(d)                 { tone, key, params } of a device row (erreichbar / weg seit / Lernphase …)
//   minDownChoices(n)            the choices of "Alarm ab": 2, 3 and "alle" — only what n devices allow
//   withDevice(devices, mac, on, tolerance?)   the list for PUT …/wlan { devices } after a tick / a choice
//   eventLine(e)                 { kindKey, levelTone, levelKey, parts: [{ key, params }] } of a log row
//   badge(view)                  { tone, key } of the tab badge or null
//   duration(ms)                 { key, params } "1 min 50 s"
//   FILTERS, TOLERANCES
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.GCGatewayWlanKit = api;
})(typeof self !== 'undefined' ? self : this, function () {

  const FILTERS = ['all', 'alarms', 'radio', 'outage'];
  const TOLERANCES = ['auto', 'normal', 'long'];

  function levelTag(level) {
    if (level === 'high') return { tone: 'red', key: 'gwl.level.high' };
    if (level === 'medium') return { tone: 'amber', key: 'gwl.level.medium' };
    return { tone: 'green', key: 'gwl.level.quiet' };
  }

  function duration(ms) {
    const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
    if (s < 60) return { key: 'gwl.dur.s', params: { s } };
    const m = Math.floor(s / 60);
    if (m < 60) return { key: 'gwl.dur.ms', params: { m, s: s % 60 } };
    return { key: 'gwl.dur.hm', params: { h: Math.floor(m / 60), m: m % 60 } };
  }

  /** The tag of a device row; a device that is not watched has none. */
  function deviceTag(d) {
    if (!d || !d.watched) return null;
    if (d.state === 'down') return { tone: 'red', key: 'gwl.dev.down', params: { since: d.since || null } };
    if (d.learning && d.dropouts > 0) return { tone: 'amber', key: d.dropouts === 1 ? 'gwl.dev.learning_one' : 'gwl.dev.learning_n', params: { n: d.dropouts } };
    if (d.state === 'up') return { tone: 'green', key: d.longTolerance ? 'gwl.dev.up_long' : 'gwl.dev.up', params: {} };
    if (d.learning) return { tone: 'grey', key: 'gwl.dev.learning', params: {} };
    return { tone: 'grey', key: 'gwl.dev.unknown', params: {} };
  }

  /** "Alarm ab": 2 and 3 devices while that many are watched, and "alle". */
  function minDownChoices(n) {
    const out = [];
    for (const v of [2, 3]) if (v < n) out.push(v);
    out.push('all');
    return out;
  }

  /** The watched devices after switching `mac` on/off or choosing its tolerance (order kept, new ones last). */
  function withDevice(devices, mac, on, tolerance) {
    const list = (Array.isArray(devices) ? devices : []).map((d) => ({ mac: d.mac, tolerance: d.tolerance || 'auto' }));
    const i = list.findIndex((d) => d.mac === mac);
    if (!on) { if (i >= 0) list.splice(i, 1); return list; }
    const tol = TOLERANCES.indexOf(tolerance) >= 0 ? tolerance : (i >= 0 ? list[i].tolerance : 'auto');
    if (i >= 0) list[i].tolerance = tol; else list.push({ mac, tolerance: tol });
    return list;
  }

  function names(list) {
    return (Array.isArray(list) ? list : []).map((x) => (x && x.name) || '').filter(Boolean);
  }

  const LEVEL_KEY = { high: 'gwl.lvl.high', medium: 'gwl.lvl.medium', info: 'gwl.lvl.info', ok: 'gwl.lvl.ok' };
  const LEVEL_TONE = { high: 'red', medium: 'amber', info: 'grey', ok: 'green' };

  /** One row of the event log. */
  function eventLine(e) {
    const d = (e && e.data) || {};
    const parts = [];
    let kindKey = 'gwl.kind.' + ((e && e.kind) || 'unknown');
    if (e.kind === 'alarm') {
      if (d.deauth && (d.ever || []).length) kindKey = 'gwl.kind.attack';
      else if (d.deauth) kindKey = 'gwl.kind.deauth';
      else kindKey = 'gwl.kind.outage';
      if (d.deauth) parts.push({ key: 'gwl.ev.frames', params: { n: d.deauth.frames || 0, b: d.deauth.broadcast || 0 } });
      if (d.watched) parts.push({ key: 'gwl.ev.of', params: { n: d.maxDown || (d.ever || []).length, total: d.watched } });
      const who = names(d.ever);
      if (who.length) parts.push({ key: 'gwl.ev.gone', params: { names: who.join(', ') } });
      if (d.routerDown === true) parts.push({ key: 'gwl.ev.router_down', params: {} });
      if (d.cause) parts.push({ key: 'gwl.cause.' + d.cause, params: {} });
      parts.push(e.end_at ? { key: 'gwl.ev.ended', params: {} } : { key: 'gwl.ev.running', params: {} });
    } else if (e.kind === 'clear') {
      parts.push({ key: 'gwl.ev.back_after', params: { dur: duration(d.duration_ms) } });
    } else if (e.kind === 'device') {
      parts.push(d.name ? { key: 'gwl.ev.device', params: { name: d.name } } : { key: 'gwl.ev.unnamed', params: {} });
      if (e.end_at) parts.push({ key: 'gwl.ev.for', params: { dur: duration(Date.parse(e.end_at) - Date.parse(e.at)) } });
      else parts.push({ key: 'gwl.ev.still_gone', params: {} });
      parts.push({ key: 'gwl.ev.no_push', params: {} });
    } else if (e.kind === 'sensor') {
      parts.push({ key: d.source === 'watchdog' ? 'gwl.ev.watchdog' : 'gwl.ev.unreachable', params: { name: d.sensorName || '—' } });
      if (e.end_at) parts.push({ key: 'gwl.ev.back_at', params: { at: e.end_at } });
    } else if (e.kind === 'deauth') {
      parts.push({ key: 'gwl.ev.frames', params: { n: d.frames || 0, b: d.broadcast || 0 } });
      if (d.spoofed) parts.push({ key: 'gwl.ev.spoofed', params: {} });
    } else if (e.kind === 'channel') {
      parts.push({ key: 'gwl.ev.channel', params: { from: d.from == null ? '—' : d.from, to: d.to == null ? '—' : d.to } });
    }
    return { kindKey, levelTone: LEVEL_TONE[e.level] || 'grey', levelKey: LEVEL_KEY[e.level] || 'gwl.lvl.info', parts };
  }

  /** Badge of the tab: alarm (red), the guard on (green "scharf"), nothing while off. */
  function badge(v) {
    if (!v || !v.settings) return null;
    const lvl = v.state && v.state.level;
    if (lvl === 'high' || lvl === 'medium') return { tone: lvl === 'high' ? 'red' : 'amber', key: 'gwl.badge.alarm' };
    if (v.settings.enabled) return { tone: 'green', key: 'gwl.badge.armed' };
    return null;
  }

  return { FILTERS, TOLERANCES, levelTag, deviceTag, minDownChoices, withDevice, eventLine, badge, duration };
});
