'use strict';

// Pure helpers of the card „DHCP“ (Adressvergabe durch GateControl, docs/feature-home-dhcp.md — no DOM), shared
// by public/js/gateway-dhcp.js (tab „Notleitung & DHCP“) and tests/gateway_dhcp_kit.test.js.
//
//   steps(view)              the guided switch-over: 7 steps [{ n, id, state: 'done'|'current'|'todo', key }]
//   current(view)            the number of the current step (1 … 7), 8 = everything done
//   readinessRows(view)      step 1: [{ id, ok, key, fixKey }] (capable, platform, address, service, net, role)
//   statusTag(view)          { tone, key } the badge of the card / tab
//   stateLine(view)          { tone, key, params } what the DHCP of this gateway does right now
//   guideOrder(platform)     the platforms of the "fixed address" guide, this gateway's first
//   parseExcludes(text)      "198.51.100.150-198.51.100.159, 198.51.100.170" → [{ start, end }] | null (bad)
//   fmtExcludes(list)        the other way
//   pickSuggestions(list)    the reservations the assistant ticks: known devices and guests, no random MACs
//   — step 4 „Ausfallschutz“ —
//   weakNote(view)           which note about the weak point: 'protected' | 'one_left' | 'weak' | 'member'
//   haMemberLine(m)          { tone, key, params } what one partner does right now (answers, gets every lease, …)
//   haSyncLine(view)         { tone, key, params } the lease sync (ok, pending, taken over, disturbed)
//   haNotices(view)          [{ tone, key, params }] "Adressvergabe übernommen von …", "Abgleich gestört", …
//   haOptions(view, role)    [{ id, name, ok, reasonKey, selected }] the gateways a role can be given to
//   skew(s)                  "0,2 s" — clock difference for the view
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.GCGatewayDhcpKit = api;
})(typeof self !== 'undefined' ? self : this, function () {

  const STEPS = ['address', 'range', 'reservations', 'prepare', 'router', 'start', 'check'];
  const PLATFORMS = ['synology', 'rpi', 'linux', 'proxmox'];
  const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

  function isV4(s) {
    const m = IPV4.exec(String(s || '').trim());
    return !!m && m.slice(1).every((x) => Number(x) <= 255);
  }

  function st(view) { return (view && view.status) || {}; }
  function set(view) { return (view && view.settings) || {}; }

  function done(view) {
    const v = view || {};
    const s = set(v);
    const status = st(v);
    const stage = s.stage || 'off';
    const r = v.readiness || {};
    const rangeOk = !!(s.rangeStart && s.rangeEnd) && !(v.problems || []).some((p) => /^range_|_in_range$|^exclude_/.test(p.code));
    const prepared = stage !== 'off' && (status.state === 'prepared' || stage === 'on');
    const running = stage === 'on' && (status.state === 'running' || status.state === 'reconfigured');
    const leases = status.leases && status.leases.sinceStart > 0;
    return {
      address: stage !== 'off' || !!r.ready,
      range: rangeOk,
      reservations: !!s.reservationsChecked,
      prepare: prepared,
      router: stage === 'on',
      start: running,
      check: running && !!leases,
    };
  }

  function current(view) {
    const d = done(view);
    for (let i = 0; i < STEPS.length; i++) if (!d[STEPS[i]]) return i + 1;
    return STEPS.length + 1;
  }

  function steps(view) {
    const d = done(view);
    const cur = current(view);
    return STEPS.map((id, i) => ({ n: i + 1, id, key: 'gdh.step.' + id, state: d[id] && i + 1 < cur ? 'done' : (i + 1 === cur ? 'current' : (d[id] ? 'done' : 'todo')) }));
  }

  function readinessRows(view) {
    const r = (view && view.readiness) || {};
    const rows = [
      { id: 'capable', ok: !!r.capable, key: r.capable ? 'gdh.ready.capable_ok' : 'gdh.ready.capable_no', fixKey: r.capable ? null : 'gdh.ready.capable_fix' },
      { id: 'platform', ok: r.platform === 'ok', key: 'gdh.ready.platform_' + (['ok', 'no', 'untestable'].includes(r.platform) ? r.platform : 'unknown'), fixKey: r.platform === 'ok' ? null : 'gdh.ready.platform_fix' },
      { id: 'address', ok: r.address === 'static', key: 'gdh.ready.address_' + (['static', 'dhcp', 'dhcp_client'].includes(r.address) ? r.address : 'unknown'), fixKey: r.address === 'static' ? null : 'gdh.ready.address_fix' },
      { id: 'service', ok: r.service === 'ready', key: 'gdh.ready.service_' + (['ready', 'stale', 'no_volume'].includes(r.service) ? r.service : 'missing'), fixKey: r.service === 'ready' ? null : 'gdh.ready.service_fix' },
      { id: 'net', ok: !!r.net, key: r.net ? 'gdh.ready.net_ok' : 'gdh.ready.net_no', fixKey: null },
      { id: 'role', ok: !r.role, key: r.role ? 'gdh.ready.role_taken' : 'gdh.ready.role_free', params: r.role ? { name: r.role.name || '—' } : {}, fixKey: null },
    ];
    return rows;
  }

  function statusTag(view) {
    const s = set(view);
    const status = st(view);
    if (!view || !view.capable) return { tone: 'grey', key: 'gdh.tag.off' };
    if (s.stage === 'off' || !s.stage) return { tone: 'grey', key: 'gdh.tag.off' };
    if (s.stage === 'prepare') return { tone: 'blue', key: 'gdh.tag.prepare' };
    if (status.state === 'running') return status.foreign && status.foreign.alarm ? { tone: 'red', key: 'gdh.tag.foreign' } : { tone: 'green', key: 'gdh.tag.running' };
    if (status.state === 'waiting_foreign') return { tone: 'amber', key: 'gdh.tag.waiting' };
    if (status.state === 'blocked_foreign') return { tone: 'red', key: 'gdh.tag.foreign' };
    return { tone: 'red', key: 'gdh.tag.problem' };
  }

  function stateLine(view) {
    const s = set(view);
    const status = st(view);
    if (!s.stage || s.stage === 'off') return { tone: 'grey', key: 'gdh.state.off', params: {} };
    if (status.service && status.service !== 'ready') return { tone: 'red', key: 'gdh.state.service_' + status.service, params: {} };
    if (status.problem) return { tone: 'red', key: 'gdh.problem.' + status.problem, params: {} };
    const known = ['idle', 'invalid', 'no_lan', 'guard_unavailable', 'prepared', 'waiting_foreign', 'blocked_foreign', 'starting', 'running', 'failed', 'stopping'];
    const state = known.includes(status.state) ? status.state : 'unknown';
    const tone = { running: 'green', prepared: 'blue', waiting_foreign: 'amber', starting: 'blue', stopping: 'grey', idle: 'grey' }[state] || 'red';
    let key = 'gdh.state.' + state;
    if (state === 'prepared') key = status.foreign && status.foreign.seen ? 'gdh.state.prepared_seen' : 'gdh.state.prepared_unseen';
    if (state === 'running' && status.foreign && status.foreign.alarm) return { tone: 'red', key: 'gdh.state.running_foreign', params: {} };
    return { tone, key, params: { reason: status.reason || '—', detail: status.detail || '—' } };
  }

  function guideOrder(platform) {
    const p = PLATFORMS.indexOf(platform) >= 0 ? platform : null;
    return p ? [p].concat(PLATFORMS.filter((x) => x !== p)) : PLATFORMS.slice();
  }

  function parseExcludes(text) {
    const parts = String(text || '').split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
    const out = [];
    for (const p of parts) {
      const [a, b] = p.split(/[-–]/).map((x) => x && x.trim());
      if (!isV4(a) || (b && !isV4(b))) return null;
      out.push({ start: a, end: b || a });
    }
    return out.length > 16 ? null : out;
  }

  function fmtExcludes(list) {
    return (list || []).map((x) => (x.start === x.end ? x.start : x.start + '-' + x.end)).join(', ');
  }

  function pickSuggestions(list) {
    return (list || []).filter((x) => x && x.suggested);
  }

  function hours(h) {
    const n = Number(h) || 0;
    if (n >= 24 && n % 24 === 0) return { key: 'gdh.days', params: { n: n / 24 } };
    return { key: 'gdh.hours', params: { n } };
  }

  // ─── step 4: failover ───────────────────────────────────────────────
  function ha(view) { return (view && view.ha) || {}; }

  function weakNote(view) {
    const h = ha(view);
    if (h.role && h.role !== 'primary') return 'member';
    if (h.protected) return 'protected';
    if (h.configured) return 'one_left';
    return 'weak';
  }

  function skew(sec) {
    if (sec == null || !isFinite(sec)) return '—';
    const a = Math.abs(Number(sec));
    return (a < 10 ? a.toFixed(1) : String(Math.round(a))).replace('.', ',') + ' s';
  }

  const WHY = ['cert_unknown', 'peer_cert', 'no_hook', 'no_volume', 'server', 'service_update'];

  function haMemberLine(m) {
    const x = m || {};
    const role = x.role === 'standby' || x.role === 'backup' ? x.role : 'primary';
    if (!x.online) return { tone: 'red', key: 'gdh.ha.m.offline', params: {} };
    if (x.pending) return { tone: 'blue', key: 'gdh.ha.m.pending_' + (WHY.indexOf(x.why) >= 0 ? x.why : 'server'), params: {} };
    if (x.split) return { tone: 'red', key: 'gdh.ha.m.split', params: {} };
    if (x.trouble === 'terminated' || x.state === 'terminated') return { tone: 'red', key: 'gdh.ha.m.terminated', params: {} };
    switch (x.state) {
      case 'hot-standby': return role === 'primary' ? { tone: 'green', key: 'gdh.ha.m.answers', params: {} } : (role === 'standby' ? { tone: 'green', key: 'gdh.ha.m.standby', params: {} } : { tone: 'green', key: 'gdh.ha.m.backup', params: {} });
      case 'backup': return { tone: 'green', key: 'gdh.ha.m.backup', params: {} };
      case 'partner-down': return { tone: 'amber', key: 'gdh.ha.m.partner_down', params: {} };
      case 'syncing': return { tone: 'blue', key: 'gdh.ha.m.syncing', params: {} };
      case 'ready': return { tone: 'blue', key: 'gdh.ha.m.ready', params: {} };
      case 'waiting': return { tone: 'blue', key: 'gdh.ha.m.waiting', params: {} };
      default: return { tone: 'grey', key: 'gdh.ha.m.unknown', params: {} };
    }
  }

  function haSyncLine(view) {
    const h = ha(view);
    const sy = h.sync;
    if (!h.configured || !sy) return { tone: 'grey', key: 'gdh.ha.sync.off', params: {} };
    const params = { at: sy.at || null, age: sy.contactAgeS == null ? '—' : String(sy.contactAgeS), skew: skew(sy.skewS) };
    const tone = { ok: 'green', syncing: 'blue', pending: 'blue', partner_down: 'amber', broken: 'red', unknown: 'grey' }[sy.state] || 'grey';
    return { tone, key: 'gdh.ha.sync.' + (['ok', 'syncing', 'pending', 'partner_down', 'broken', 'unknown'].indexOf(sy.state) >= 0 ? sy.state : 'unknown'), params };
  }

  function haNotices(view) {
    const h = ha(view);
    const out = [];
    if (!h.configured) return out;
    const ms = h.members || [];
    const sb = ms.find((m) => m.role === 'standby');
    const pr = ms.find((m) => m.role === 'primary');
    if (sb && sb.state === 'partner-down') out.push({ tone: 'warn', key: 'gdh.ha.n.takeover', params: { name: sb.name || '—', partner: (pr && pr.name) || '—' } });
    else if (pr && pr.state === 'partner-down' && pr.active) out.push({ tone: 'warn', key: 'gdh.ha.n.alone', params: { name: pr.name || '—', partner: (sb && sb.name) || '—' } });
    const bad = ms.find((m) => m.trouble || m.split);
    if (bad) out.push({ tone: 'crit', key: 'gdh.ha.n.trouble_' + (bad.split ? 'split' : (['tls', 'clock', 'terminated'].indexOf(bad.trouble) >= 0 ? bad.trouble : 'other')), params: { name: bad.name || '—' } });
    if (h.backup && h.backup.canActivate) out.push({ tone: 'crit', key: 'gdh.ha.n.both_gone', params: {} });
    if (h.swappedAt) out.push({ tone: 'info', key: 'gdh.ha.n.swapped', params: { at: h.swappedAt } });
    return out;
  }

  function haOptions(view, role) {
    const h = ha(view);
    const cur = (h.members || []).find((m) => m.role === role);
    return (h.candidates || []).map((c) => ({
      id: c.id, name: c.name || ('#' + c.id), ok: !!c.ok || !!(cur && cur.id === c.id),
      reasonKey: c.ok ? null : 'gdh.ha.why.' + ((c.reasons || [])[0] || 'other'),
      selected: !!(cur && cur.id === c.id),
    }));
  }

  /** New reservations (keep) whose address another device has right now, by the leases → [{ ip, name }] */
  function usedByOthers(view, keep) {
    const had = new Set((((view || {}).settings || {}).reservations || []).map((r) => r.mac + ' ' + r.ip));
    const leases = (((view || {}).leases || {}).list) || [];
    return (keep || []).filter((r) => !had.has(r.mac + ' ' + r.ip)).map((r) => {
      const l = leases.find((x) => x.ip === r.ip && x.mac !== r.mac && !(Date.parse(x.expires) < Date.now()));
      return l ? { ip: r.ip, name: l.name || l.hostname || l.mac } : null;
    }).filter(Boolean);
  }

  /** What to know before this gateway stops, while others of the home hand out addresses too (view.twice) → [{ key, params }] */
  function twiceLines(view, me) {
    const others = view.twice || [];
    const other = others.map((x) => x.name || '—').join(', ');
    const out = [{ key: others.length > 1 ? 'gdh.twice.then_more' : 'gdh.twice.then', params: { other } }];
    const fixed = (view.settings.reservations || []).length;
    if (fixed) out.push({ key: fixed === 1 ? 'gdh.twice.fixed_one' : 'gdh.twice.fixed', params: { n: fixed, me, other } });
    const partners = ((view.ha || {}).members || []).filter((m) => m.role !== 'primary').map((m) => m.name || '—');
    if (partners.length) out.push({ key: 'gdh.twice.partners', params: { names: partners.join(', ') } });
    // somebody has to be left who does it
    if (others.every((x) => !x.online)) out.push({ key: 'gdh.twice.offline', params: { other } });
    else if (others.every((x) => !x.online || x.trouble)) out.push({ key: 'gdh.twice.trouble', params: { other } });
    // it hears of it when it is back
    if (view.online === false) out.push({ key: 'gdh.twice.me_offline', params: { me } });
    return out;
  }

  return { usedByOthers, twiceLines, STEPS, PLATFORMS, steps, current, done, readinessRows, statusTag, stateLine, guideOrder, parseExcludes, fmtExcludes, pickSuggestions, hours, isV4,
    weakNote, haMemberLine, haSyncLine, haNotices, haOptions, skew };
});
