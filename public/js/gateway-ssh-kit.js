'use strict';

// Pure helpers of „Fernwartung per SSH“ (docs/feature-gateway-ssh.md — no DOM), shared by public/js/gateway-ssh.js
// (card in the tab „Funktionen“ and the dialog „Terminal öffnen“), public/js/settings-gateway-ssh.js (card
// „GateControl-SSH-Schlüssel“), public/js/gateway-ssh-choice.js (Pi assistant) and tests/gateway_ssh_kit.test.js.
//
//   updateNote(view)       { titleKey, textKey, params } — why a gateway in mode 'update' cannot do it yet
//   cardState(view)        { kind, tone, key } — what the card says first: off | not_allowed | no_key | update |
//                          pending | active | error | manual | manual_off | unreadable
//   facts(view)            [{ key, value | valueKey, params, mono }] the rows of the card (never an address)
//   confirmMethod(m)       'passkey' | 'totp' | 'password' | 'none' — what the confirmation dialog asks for (none: an
//                          account that has nothing to confirm with yet)
//   usageTone(state)       tone of a gateway / agent / device in the list of the key card
//   usageSummary(view)     „Wird verwendet von“ and the renewal's progress (counts, total, done, open, groups)
//   errorKey(code)         i18n key of an API error code (unknown → generic)
//   userOk(name)           a plausible account name for Docker/Synology
//   durationText(s)        "12 Min." / "1 Std. 5 Min." (keys + params)
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.GCGatewaySshKit = api;
})(typeof self !== 'undefined' ? self : this, function () {

  const USER_RE = /^[a-z_][a-z0-9_.-]{0,31}\$?$/i;
  const ERRORS = ['invalid', 'not_found', 'forbidden', 'not_allowed', 'no_key', 'no_rotation', 'rotation_running', 'unreadable', 'not_capable', 'image_outdated',
    'user_required', 'switched_off', 'key_unreadable', 'no_address', 'session_open', 'limit', 'reauth_failed', 'reauth_expired', 'reauth_locked', 'reauth_waiting', 'reauth_no_method', 'reauth_unavailable', 'reauth_held',
    'rate_limited', 'not_manual', 'auth_failed', 'password_auth_off', 'host_key_unpinned', 'host_key_mismatch', 'host_key_rejected', 'unreachable',
    'timeout', 'write_failed', 'key_test_failed', 'network', 'passkey_cancelled', 'passkey_unsupported'];
  const USAGE_TONE = { confirmed: 'green', waiting: 'amber', old: 'amber', offline: 'grey', manual: 'blue', update: 'grey', line_present: 'red',
    // version 11: lines of devices and agents (core_key_lines)
    missing: 'red', error: 'red', pending: 'blue' };

  function isImage(v) { return !!(v && v.update && v.update.reason === 'image'); }
  function isHost(v) { return !!(v && v.update && v.update.reason === 'host'); }

  // The note of a gateway that cannot do it yet: a too old gateway version (a gateway update brings it), a Pi with the
  // host updater (its host parts come with the next update) or a Pi without it whose image misses the host parts
  // (retrofit once or flash a new image — no update alone brings them).
  function updateNote(v) {
    const u = (v && v.update) || {};
    const min = typeof u.minVersion === 'string' ? u.minVersion : '';
    if (isHost(v)) return { titleKey: 'gwp.ssh.update_host_t', textKey: 'gwp.ssh.update_host_d', params: { min } };
    if (isImage(v)) {
      return u.imageVersion
        ? { titleKey: 'gwp.ssh.update_image_t', textKey: 'gwp.ssh.update_image_d', params: { min, image: u.imageVersion } }
        : { titleKey: 'gwp.ssh.update_image_t', textKey: 'gwp.ssh.update_image_d_unknown', params: { min } };
    }
    return { titleKey: 'gwp.ssh.update_t', textKey: 'gwp.ssh.update_d', params: { min } };
  }

  function cardState(v) {
    if (!v) return { kind: 'loading', tone: 'grey', key: 'gwp.ssh.state.loading' };
    if (v.mode === 'update') return { kind: 'update', tone: 'grey', key: isImage(v) ? 'gwp.ssh.state.update_image' : (isHost(v) ? 'gwp.ssh.state.update_host' : 'gwp.ssh.state.update') };
    if (!v.allowed) return { kind: 'not_allowed', tone: 'grey', key: 'gwp.ssh.state.not_allowed' };
    if (!v.key) return { kind: 'no_key', tone: 'grey', key: 'gwp.ssh.state.no_key' };
    if (!v.key.readable) return { kind: 'unreadable', tone: 'red', key: 'gwp.ssh.state.unreadable' };
    if (v.mode === 'manual') return v.enabled ? { kind: 'manual', tone: 'blue', key: 'gwp.ssh.state.manual' } : { kind: 'manual_off', tone: 'grey', key: 'gwp.ssh.state.off' };
    if (!v.enabled) return { kind: 'off', tone: 'grey', key: 'gwp.ssh.state.off' };
    const r = v.reported;
    if (r && r.state === 'error') return { kind: 'error', tone: 'red', key: 'gwp.ssh.state.error' };
    if (r && r.state === 'active') return { kind: 'active', tone: 'green', key: 'gwp.ssh.state.active' };
    return { kind: 'pending', tone: 'amber', key: 'gwp.ssh.state.pending' };
  }

  function durationText(s) {
    const n = Number(s);
    if (!Number.isFinite(n) || n < 0) return null;
    const min = Math.max(1, Math.round(n / 60));
    if (min < 60) return { key: 'gwp.ssh.dur.min', params: { min } };
    return { key: 'gwp.ssh.dur.h_min', params: { h: Math.floor(min / 60), min: min % 60 } };
  }

  function facts(v) {
    const out = [];
    if (!v || !v.key) return out;
    const st = cardState(v);
    const r = v.reported;
    if (v.mode === 'auto') {
      let status;
      if (!v.enabled) status = { valueKey: 'gwp.ssh.fact.status_off' };
      else if (r && r.state === 'error') status = { valueKey: 'gwp.ssh.err_gw.' + (r.error || 'script_failed') };
      else if (st.kind === 'active') status = { valueKey: 'gwp.ssh.fact.status_on' };
      else status = { valueKey: v.online ? 'gwp.ssh.fact.status_pending' : 'gwp.ssh.fact.status_offline' };
      out.push({ key: 'gwp.ssh.fact.status', ...status });
    }
    out.push({ key: 'gwp.ssh.fact.key', valueKey: 'gwp.ssh.fact.key_value', params: { fp: v.key.fingerprint }, mono: true });
    if (r && r.applied && r.applied.length && v.key.rotating) {
      out.push({ key: 'gwp.ssh.fact.rotation', valueKey: r.applied.includes('next') ? 'gwp.ssh.fact.rotation_new' : 'gwp.ssh.fact.rotation_old' });
    }
    if (v.hostKey) out.push({ key: 'gwp.ssh.fact.host_key', valueKey: 'gwp.ssh.fact.host_key_' + (v.hostKey.source === 'gateway' ? 'gateway' : 'trust'), params: { fp: v.hostKey.fingerprint }, mono: true });
    else out.push({ key: 'gwp.ssh.fact.host_key', valueKey: v.mode === 'auto' ? 'gwp.ssh.fact.host_key_waiting' : 'gwp.ssh.fact.host_key_first' });
    let access = 'gwp.ssh.fact.access_tunnel';
    if (r && r.listen === 'all') access = 'gwp.ssh.fact.access_tunnel_lan';
    out.push({ key: 'gwp.ssh.fact.access', valueKey: access, params: { user: v.user || '—' } });
    const ls = v.lastSession;
    if (ls) {
      const d = durationText(ls.durationSeconds);
      out.push({ key: 'gwp.ssh.fact.last', valueKey: ls.active ? 'gwp.ssh.fact.last_active' : 'gwp.ssh.fact.last_value', params: { at: ls.startedAt, user: ls.user || '—' }, duration: d, recordingId: ls.recordingId || null });
    }
    return out;
  }

  function confirmMethod(m) {
    if (m && m.passkey) return 'passkey';
    if (m && m.totp) return 'totp';
    if (m && m.none) return 'none';
    return 'password';
  }

  function usageTone(state) { return USAGE_TONE[state] || 'grey'; }

  /**
   * „Wird verwendet von“ and the renewal's progress from GET /api/v1/gateway-ssh (version 11):
   * { counts: { gateways, agents, devices }, total, done, open, groups: [{ kind, items }] } — items without the
   * entries that do not count (an Update nötig, Zeile noch vorhanden, Test offen count as not done but not open).
   */
  function usageSummary(v) {
    const u = (v && v.usage) || { gateways: [], agents: [], devices: [], counts: { gateways: 0, agents: 0, devices: 0 } };
    const pending = (v && Array.isArray(v.pending)) ? v.pending : [];
    const counted = (x) => x.state !== 'line_present' && x.state !== 'pending' && x.state !== 'update' && !(x.kind === 'gateway' && x.mode === 'manual' && !x.lineId);
    const all = [...(u.gateways || []), ...(u.agents || []), ...(u.devices || [])].filter(counted);
    const total = all.length;
    const open = pending.length;
    return {
      counts: u.counts || { gateways: 0, agents: 0, devices: 0 }, total, open, done: Math.max(0, total - open),
      groups: [{ kind: 'gateways', items: u.gateways || [] }, { kind: 'agents', items: u.agents || [] }, { kind: 'devices', items: u.devices || [] }].filter((g) => g.items.length),
    };
  }

  function errorKey(code) { return 'gwp.ssh.err.' + (ERRORS.indexOf(code) >= 0 ? code : 'generic'); }

  function userOk(name) { return typeof name === 'string' && USER_RE.test(name.trim()); }

  return { cardState, updateNote, facts, confirmMethod, usageTone, usageSummary, errorKey, userOk, durationText, ERRORS, USAGE_TONE };
});
