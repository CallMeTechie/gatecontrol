'use strict';

// Pure rules of the card „Haus-Failover“ (public/js/gateway-house.js, docs/feature-house-failover.md): the tag of the
// card, one line per gateway, the checklist before switching on, the device list (guests hidden), a quick check of
// the router address, the fallback. No DOM — also loaded by node tests.
//
//   statusTag(v)               { tone, key }
//   memberLine(m)              { tone, key, params }
//   checklist(v)               [{ ok, key, params }]
//   deviceRows(v, showGuests)  devices to show (selected first; guests only when asked or selected)
//   deviceHint(d)              key | null
//   vipCheck(v, value)         key | null — format, network, DHCP range (the server checks "free")
//   drainLine(v)               { key, params } | null
//   bytes(n)                   "12 MB"
(function (root) {
  function v4(ip) {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || '').trim());
    if (!m) return null;
    const o = m.slice(1).map(Number);
    if (o.some((x) => x > 255)) return null;
    return o.reduce((a, x) => ((a << 8) + x) >>> 0, 0);
  }

  function statusTag(v) {
    const s = (v && v.settings) || {};
    if (s.stage === 'drain') return { tone: 'amber', key: 'ghf.tag.drain' };
    if (s.stage !== 'on') return { tone: 'grey', key: 'ghf.tag.off' };
    const st = v.status || {};
    if (st.split) return { tone: 'red', key: 'ghf.tag.split' };
    if (!st.holder) return { tone: 'red', key: 'ghf.tag.no_holder' };
    if (st.path === 'lte') return { tone: 'amber', key: 'ghf.tag.lte' };
    return { tone: 'green', key: 'ghf.tag.on' };
  }

  function memberLine(m) {
    const x = m || {};
    if (!x.online) return { tone: 'red', key: 'ghf.m.offline', params: {} };
    if (!x.capable) return { tone: 'grey', key: 'ghf.m.update', params: {} };
    if (x.state === 'unsupported') return { tone: 'red', key: 'ghf.m.unsupported', params: {} };
    if (x.state === 'error') return { tone: 'red', key: 'ghf.m.error', params: { problem: x.problem || '—' } };
    if (x.state !== 'active') return { tone: 'grey', key: 'ghf.m.waiting', params: {} };
    if (x.holds) return { tone: x.path === 'lte' ? 'amber' : 'green', key: x.path === 'lte' ? 'ghf.m.holds_lte' : 'ghf.m.holds', params: {} };
    if (x.role === 'fault') return { tone: 'red', key: 'ghf.m.fault', params: {} };
    if (x.role === 'backup') return { tone: 'blue', key: 'ghf.m.ready', params: {} };
    return { tone: 'grey', key: 'ghf.m.starting', params: {} };
  }

  /** What is still missing before „Einschalten“ — in the order of the guide. */
  function checklist(v) {
    const r = (v && v.ready) || { problems: [] };
    const p = new Set(r.problems || []);
    const n = v && v.net;
    const memberIssue = (r.members || []).find((c) => !c.ok);
    return [
      { ok: !!(n && n.dhcpOn), key: n && n.dhcpOn ? 'ghf.check.dhcp_ok' : 'ghf.check.dhcp', params: { name: (n && n.primary && n.primary.name) || '—' } },
      { ok: !p.has('members_required') && !p.has('member_not_ready'), key: memberIssue ? 'ghf.check.member_bad' : (p.has('members_required') ? 'ghf.check.members' : 'ghf.check.members_ok'),
        params: { name: memberIssue ? memberIssue.name || '—' : '', reason: memberIssue ? 'ghf.why.' + memberIssue.reasons[0] : '' } },
      { ok: !['vip_required', 'vip_outside', 'vip_in_range', 'vip_taken'].some((c) => p.has(c)), key: p.has('vip_required') ? 'ghf.check.vip' : (['vip_outside', 'vip_in_range', 'vip_taken'].find((c) => p.has(c)) ? 'ghf.err.' + ['vip_outside', 'vip_in_range', 'vip_taken'].find((c) => p.has(c)) : 'ghf.check.vip_ok'), params: {} },
      { ok: !p.has('devices_required'), key: p.has('devices_required') ? 'ghf.check.devices' : 'ghf.check.devices_ok', params: { n: ((v && v.settings && v.settings.devices) || []).length } },
      { ok: !p.has('dns_filter_needed'), key: p.has('dns_filter_needed') ? 'ghf.check.dns' : 'ghf.check.dns_ok', params: {} },
    ];
  }

  function deviceRows(v, showGuests) {
    return ((v && v.devices) || []).filter((d) => d.selected || showGuests || !d.guest);
  }

  function deviceHint(d) {
    const x = d || {};
    if (x.guest) return 'ghf.dev.hint.guest';
    if (x.hint === 'stream') return 'ghf.dev.hint.stream';
    if (x.randomMac) return 'ghf.dev.hint.random';
    if (x.suggested && !x.selected) return 'ghf.dev.hint.suggested';
    if (x.selected) return 'ghf.dev.hint.ipv4';
    return null;
  }

  function vipCheck(v, value) {
    const s = String(value || '').trim();
    if (!s) return 'ghf.err.vip_required';
    const ip = v4(s);
    if (ip === null) return 'ghf.err.vip_format';
    const n = v && v.net;
    if (!n || !n.subnet) return null;
    const m = /^(.+)\/(\d+)$/.exec(n.subnet);
    const base = m ? v4(m[1]) : null;
    const prefix = m ? Number(m[2]) : 0;
    if (base === null) return null;
    const mask = prefix ? (~(0xffffffff >>> prefix)) >>> 0 : 0;
    if (((ip & mask) >>> 0) !== base) return 'ghf.err.vip_outside';
    const host = (ip & ~mask) >>> 0;
    if (host === 0 || host === ((~mask) >>> 0)) return 'ghf.err.vip_outside';
    const a = n.range && v4(n.range.start);
    const b = n.range && v4(n.range.end);
    if (a !== null && b !== null && ip >= a && ip <= b) return 'ghf.err.vip_in_range';
    if (s === n.router) return 'ghf.err.vip_taken';
    return null;
  }

  function drainLine(v) {
    const d = v && v.drain;
    if (!d) return null;
    return { key: 'ghf.drain.progress', params: { n: d.renewed, m: d.total, until: d.until } };
  }

  function bytes(n) {
    const x = Math.max(0, Number(n) || 0) / (1024 * 1024);
    if (x >= 1024) return (Math.round(x / 102.4) / 10) + ' GB';
    return (x < 10 ? Math.round(x * 10) / 10 : Math.round(x)) + ' MB';
  }

  const api = { statusTag, memberLine, checklist, deviceRows, deviceHint, vipCheck, drainLine, bytes };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.GCGatewayHouseKit = api;
})(typeof window !== 'undefined' ? window : globalThis);
