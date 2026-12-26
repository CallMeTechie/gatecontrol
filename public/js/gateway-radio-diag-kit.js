'use strict';

// Pure helpers of the "Zigbee-Diagnose" in the gateway tab "Funk" (no DOM), shared by
// public/js/gateway-radio-diag.js and tests/gateway_radio_diag.test.js.
//
//   grade(score) / gradeTone(grade)    'good' | 'fair' | 'poor' and its tag colour
//   counts(diag)                       { bad, warn, info, reachable, total, flaps, restarts, room } of the head
//   finding(f)                         { code, keys: { title, text, advice }, params, tone, actions[] } — known codes, else generic
//   deviceTone(state) / lqiTone(lqi)   tag colours ('good' ≥ 130, 'fair' 60–129, 'weak' < 60)
//   sortDevices(list) / filterDevices(list, { room, kind }) / roomsOf(diag)
//   historyDays(history, now)          the 7-day history as 7 rows of 24 hours: 'up' | 'down' | 'none'
//   zigbeeMHz(ch) / wifiMHz(ch) / overlaps(zch, wifi)
//   channelBars(diag, plan)            the 16 Zigbee channels: { ch, allowed, current, best, wifi (overlapped), score }
//   jobView(job)                       which part of the dialog: 'plan' | 'scheduled' | 'progress' | 'check' | 'failed'
//   jobSteps(job)                      [{ step, state: done | run | wait | fail }]
//   netmapLayout(netmap)               nodes with x/y and links with their tone (zigbee2mqtt)
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.GCGatewayRadioDiagKit = api;
})(typeof self !== 'undefined' ? self : this, function () {

  // codes the tab knows (gateway docs/radio.md "Diagnose", the server adds no_router_room and server_chain and turns
  // router_nightly into router_weak_daily when other routers of the room were reachable)
  const CODES = ['router_nightly', 'router_flaky_daily', 'router_weak_daily', 'flaps', 'device_gone', 'battery_low', 'battery_flaps', 'wifi_overlap', 'usb3', 'undervoltage', 'restarts',
    'rf_disconnected', 'pi_location', 'backup_restored', 'channel_missing', 'no_router_room', 'server_chain'];
  // what a finding offers to do: device = "Gerät ansehen", repair = "Anleitung neu koppeln", chain = "Kette öffnen",
  // channel = "Kanal wechseln …"
  const ACTIONS = {
    router_nightly: ['device'], router_flaky_daily: ['device'], router_weak_daily: ['device'], flaps: ['device', 'repair'], device_gone: ['device', 'repair'], battery_low: ['device'], battery_flaps: ['device'],
    wifi_overlap: ['channel'], no_router_room: ['device', 'repair'], server_chain: ['chain'], channel_missing: ['device', 'repair'],
  };
  // the params each text uses — a missing one shows as "–", never as {{name}}
  const PARAMS = {
    router_nightly: ['from', 'to', 'days'], router_flaky_daily: ['from', 'to', 'days', 'minutes'], router_weak_daily: ['from', 'to', 'days', 'room'], flaps: ['count'], device_gone: ['hours'], battery_low: ['battery'], battery_flaps: ['battery', 'count'],
    wifi_overlap: ['wifi', 'zigbee', 'best'], usb3: ['name'], undervoltage: ['count'], restarts: ['count'], rf_disconnected: ['minutes'],
    backup_restored: ['from', 'at'], channel_missing: ['channel'], no_router_room: ['room'], server_chain: ['chain'],
  };
  const SEV = ['bad', 'warn', 'info'];
  // a path inside the Smart Home plugin (services/zigbeeDiag.js hintPath): a page with a focus, a bare focus or a hash
  const PATH_RE = /^(?=.)(?:#[A-Za-z0-9/_:.-]{0,120}|(?:\/[a-z0-9][a-z0-9_-]{0,39})?(?:\?focus=[a-z]{2,12}:[A-Za-z0-9:._-]{1,64})?)$/;
  const STEPS = ['backup', 'announce', 'switch', 'verify'];

  function grade(score) {
    if (!Number.isInteger(score)) return null;
    return score >= 75 ? 'good' : (score >= 50 ? 'fair' : 'poor');
  }
  function gradeTone(g) { return g === 'good' ? 'green' : (g === 'fair' ? 'amber' : (g === 'poor' ? 'red' : 'grey')); }
  function sevTone(s) { return s === 'bad' ? 'red' : (s === 'warn' ? 'amber' : 'blue'); }
  function deviceTone(state) { return state === 'bad' ? 'red' : (state === 'warn' ? 'amber' : 'green'); }
  function lqiTone(lqi) {
    if (!Number.isInteger(lqi)) return null;
    return lqi >= 130 ? 'good' : (lqi >= 60 ? 'fair' : 'weak');
  }

  /** The figures of the head: findings by severity, devices reachable, drop-outs, restarts, the room hit hardest. */
  function counts(diag) {
    const d = diag || {};
    const fs = Array.isArray(d.findings) ? d.findings : [];
    const devs = (Array.isArray(d.devices) ? d.devices : []).filter((x) => x.kind !== 'coordinator');
    const out = { bad: 0, warn: 0, info: 0, reachable: devs.filter((x) => x.reachable !== false).length, total: devs.length, flaps: 0, restarts: null, room: null };
    for (const f of fs) if (SEV.includes(f.severity)) out[f.severity] += 1;
    for (const x of devs) out.flaps += Number.isInteger(x.flaps24h) ? x.flaps24h : 0;
    if (d.restarts && Number.isInteger(d.restarts.count7d)) out.restarts = d.restarts.count7d;
    // the room with the most devices in trouble (bad counts twice)
    const score = new Map();
    for (const x of devs) {
      if (!x.room || x.state === 'ok') continue;
      score.set(x.room, (score.get(x.room) || 0) + (x.state === 'bad' ? 2 : 1));
    }
    let best = 0;
    for (const [room, n] of score) if (n > best) { best = n; out.room = room; }
    return out;
  }

  /** A finding → its texts (i18n keys gwr.diag.f.<code>.title / .text / .advice), its tone and actions. */
  function finding(f) {
    const x = f || {};
    const known = CODES.includes(x.code);
    const base = 'gwr.diag.f.' + (known ? x.code : 'other');
    return {
      code: x.code,
      known,
      keys: { title: base + '.title', text: base + '.text', advice: base + '.advice' },
      params: Object.assign({ code: x.code || '' }, ...(PARAMS[x.code] || []).map((k) => ({ [k]: '–' })), x.params || {}),
      tone: sevTone(x.severity),
      // a chain only with a hash inside the Smart Home page (never a link elsewhere)
      path: typeof x.path === 'string' && PATH_RE.test(x.path) ? x.path : null,
      actions: (ACTIONS[x.code] || []).filter((a) => a !== 'device' || (Array.isArray(x.devices) && x.devices.length > 0)).filter((a) => a !== 'chain' || (typeof x.path === 'string' && PATH_RE.test(x.path))),
    };
  }

  const STATE_RANK = { bad: 0, warn: 1, ok: 2 };
  function sortDevices(list) {
    return (Array.isArray(list) ? list.slice() : []).filter((x) => x.kind !== 'coordinator')
      .sort((a, b) => (STATE_RANK[a.state] - STATE_RANK[b.state]) || String(a.name || a.mac).localeCompare(String(b.name || b.mac)));
  }
  function filterDevices(list, f) {
    const o = f || {};
    return (list || []).filter((x) => (!o.room || (o.room === '-' ? !x.room : x.room === o.room)) && (!o.kind || x.kind === o.kind));
  }
  /** Devices by room (rooms in alphabetical order, devices without a room last as room null). */
  function roomsOf(diag) {
    const map = new Map();
    // rooms the server found without a permanent router (finding no_router_room: a router gone every night does not count)
    const noRouter = new Set(((diag && diag.findings) || []).filter((f) => f.code === 'no_router_room' && f.params && f.params.room).map((f) => f.params.room));
    for (const x of sortDevices(diag && diag.devices)) {
      const k = x.room || null;
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(x);
    }
    const keys = [...map.keys()].filter((k) => k !== null).sort((a, b) => a.localeCompare(b));
    if (map.has(null)) keys.push(null);
    return keys.map((k) => {
      const devs = map.get(k).slice().sort((a, b) => String(a.name || a.mac).localeCompare(String(b.name || b.mac)));
      return { room: k, devices: devs, router: !noRouter.has(k) && devs.some((x) => x.kind === 'router' && x.power !== 'battery') };
    });
  }

  /**
   * The 7-day history (168 characters, oldest hour first: '1' reachable, '0' not reachable in that hour, '-' no data)
   * → 7 rows of 24 cells, oldest day first; a shorter text fills the newest hours.
   */
  function historyDays(history) {
    const s = typeof history === 'string' && /^[01-]{1,168}$/.test(history) ? history : '';
    const full = '-'.repeat(168 - s.length) + s;
    const rows = [];
    for (let d = 0; d < 7; d += 1) {
      const row = [];
      for (let hh = 0; hh < 24; hh += 1) {
        const c = full[d * 24 + hh];
        row.push(c === '1' ? 'up' : (c === '0' ? 'down' : 'none'));
      }
      rows.push(row);
    }
    return rows;
  }

  function zigbeeMHz(ch) { return 2405 + 5 * (ch - 11); }
  function wifiMHz(ch) { return ch === 14 ? 2484 : 2407 + 5 * ch; }
  /** Does a Wi-Fi network (ch, width) overlap the Zigbee channel zch (2 MHz wide)? */
  function overlaps(zch, w) {
    if (!w || !Number.isInteger(w.ch)) return false;
    const half = (w.width === 40 ? 40 : 20) / 2 + 1;
    return Math.abs(zigbeeMHz(zch) - wifiMHz(w.ch)) < half;
  }

  /** The 16 Zigbee channels with what the view shows: allowed (deCONZ: 11, 15, 20, 25), current, best, under Wi-Fi. */
  function channelBars(diag, plan) {
    const d = diag || {};
    const c = d.channel || {};
    const p = plan || {};
    const allowed = Array.isArray(c.allowed) && c.allowed.length ? c.allowed : [11, 15, 20, 25];
    const current = Number.isInteger(p.current) ? p.current : c.current;
    const best = Number.isInteger(p.best) ? p.best : c.best;
    const wifi = d.wifi && Array.isArray(d.wifi.perChannel) ? d.wifi.perChannel : [];
    const scores = new Map((p.scores || []).map((s) => [s.ch, s]));
    const out = [];
    for (let ch = 11; ch <= 26; ch += 1) {
      const strong = wifi.filter((w) => overlaps(ch, w)).reduce((m, w) => (Number.isInteger(w.strongest) && (m === null || w.strongest > m) ? w.strongest : m), null);
      const s = scores.get(ch);
      out.push({ ch, allowed: allowed.includes(ch), current: ch === current, best: ch === best && ch !== current, wifi: strong, score: s ? s.score : null, why: s ? s.why : [] });
    }
    return out;
  }

  function jobView(job) {
    if (!job) return 'plan';
    if (job.state === 'scheduled') return 'scheduled';
    if (job.state === 'running') return 'progress';
    if (job.state === 'failed') return 'failed';
    return 'check';
  }
  function jobSteps(job) {
    const j = job || {};
    const at = STEPS.indexOf(j.step);
    return STEPS.map((step, i) => {
      let state = 'wait';
      if (j.state === 'checking' || j.state === 'done') state = 'done';
      else if (j.state === 'failed') state = i < at ? 'done' : (i === at ? 'fail' : 'wait');
      else if (at >= 0) state = i < at ? 'done' : (i === at ? 'run' : 'wait');
      else if (i === 0 && j.state === 'running') state = 'run';
      return { step, state };
    });
  }

  /**
   * zigbee2mqtt network map → positions in a 600 × 400 box: the coordinator in the middle, routers on a ring,
   * end devices around their parent (outer ring without one). Links between routers/coordinator coloured by LQI,
   * an end device dashed to its parent.
   */
  function netmapLayout(n) {
    const nodes = (n && Array.isArray(n.nodes) ? n.nodes : []).slice(0, 256);
    const links = n && Array.isArray(n.links) ? n.links : [];
    const W = 600; const H = 400; const cx = W / 2; const cy = H / 2;
    const pos = new Map();
    const coord = nodes.find((x) => x.kind === 'coordinator');
    if (coord) pos.set(coord.ieee, { x: cx, y: cy });
    const routers = nodes.filter((x) => x.kind === 'router');
    routers.forEach((r, i) => {
      // a quarter turn off the vertical: two routers never sit in one line with the coordinator and its label
      const a = (2 * Math.PI * i) / Math.max(routers.length, 1) - Math.PI / 4;
      pos.set(r.ieee, { x: Math.round(cx + 120 * Math.cos(a)), y: Math.round(cy + 110 * Math.sin(a)) });
    });
    const parentOf = new Map();
    for (const l of links) {
      const s = nodes.find((x) => x.ieee === l.source);
      const t = nodes.find((x) => x.ieee === l.target);
      if (!s || !t) continue;
      if (s.kind === 'end' && t.kind !== 'end' && !parentOf.has(s.ieee)) parentOf.set(s.ieee, { p: t.ieee, lqi: l.lqi });
      if (t.kind === 'end' && s.kind !== 'end' && !parentOf.has(t.ieee)) parentOf.set(t.ieee, { p: s.ieee, lqi: l.lqi });
    }
    const ends = nodes.filter((x) => x.kind === 'end');
    const byParent = new Map();
    ends.forEach((e) => { const k = parentOf.has(e.ieee) ? parentOf.get(e.ieee).p : ''; if (!byParent.has(k)) byParent.set(k, []); byParent.get(k).push(e); });
    for (const [p, list] of byParent) {
      const base = pos.get(p);
      list.forEach((e, i) => {
        if (base && p) {
          const out = Math.atan2(base.y - cy, base.x - cx) || 0;
          const a = out + (i - (list.length - 1) / 2) * 0.55;
          pos.set(e.ieee, { x: Math.round(Math.min(W - 30, Math.max(30, base.x + 62 * Math.cos(a)))), y: Math.round(Math.min(H - 24, Math.max(18, base.y + 62 * Math.sin(a)))) });
        } else {
          const a = (2 * Math.PI * i) / Math.max(list.length, 1);
          pos.set(e.ieee, { x: Math.round(cx + 260 * Math.cos(a) * 0.95), y: Math.round(cy + 175 * Math.sin(a)) });
        }
      });
    }
    const outLinks = [];
    const seen = new Set();
    for (const l of links) {
      const a = pos.get(l.source); const b = pos.get(l.target);
      if (!a || !b) continue;
      const s = nodes.find((x) => x.ieee === l.source); const t = nodes.find((x) => x.ieee === l.target);
      const endLink = s.kind === 'end' || t.kind === 'end';
      if (endLink) {
        const e = s.kind === 'end' ? s : t;
        const other = e === s ? t : s;
        if (!parentOf.has(e.ieee) || parentOf.get(e.ieee).p !== other.ieee) continue;
      }
      const key = [l.source, l.target].sort().join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      outLinks.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, lqi: l.lqi, tone: lqiTone(l.lqi) || 'none', dashed: endLink, mid: { x: Math.round((a.x + b.x) / 2), y: Math.round((a.y + b.y) / 2) } });
    }
    return { width: W, height: H, nodes: nodes.map((x) => Object.assign({}, x, pos.get(x.ieee) || { x: cx, y: cy })), links: outLinks };
  }

  return { grade, gradeTone, sevTone, deviceTone, lqiTone, counts, finding, sortDevices, filterDevices, roomsOf, historyDays, zigbeeMHz, wifiMHz, overlaps, channelBars,
    jobView, jobSteps, netmapLayout, CODES, ACTIONS, STEPS };
});
