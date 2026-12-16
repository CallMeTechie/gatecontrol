'use strict';

// Pure helpers of the gateway tab "Funk" (phase 3c, step 2 — no DOM), shared by
// public/js/gateway-radio.js and tests/gateway_radio_kit.test.js.
//
//   zigbeeTone(state)          tag colour of a Zigbee state
//   zigbeeText(radio)          { key, params } of the status tag ("läuft · 14 Geräte")
//   bleTone(state)
//   valueParts(values)         [{ key, value, unit }] of a sensor's values, in a fixed order
//   sensorTags(values)         [{ tone, key, params }] — "Feuchte hoch", "Batterie 82 %", …
//   secondsLeft(iso, now)      seconds of the pairing window still open (0 when closed)
//   sinceMinutes(iso, now)
//   badge(d)                   { tone, key, params } of the tab badge, or null (d = the features overview)
//   rowSticks(sticks)          the names for "Gefunden: …" of the row "Funk"
//   smarthomeLink(kind, mac)   the deep link "In Smart Home benennen"
//   deeplinkStep(d)            #gw/<id>/radio/smarthome (status page in the home network): what the tab does —
//                              'install' | 'z2m' | 'already' | 'not_running' | 'confirm' (d = the tab's data)
//   stackFor(stick)            'deconz' | 'zigbee2mqtt' | 'thread' | null — what fits a stick best
//   stickHint(stick, stack)    { key } of "Dieser Stick passt zu zigbee2mqtt" … or null
//   smallBoard(gateway)        Pi 3 / Zero (≤ 1 GB): hint before zigbee2mqtt / Thread (never a ban)
//   threadTone(state) / keyTone(keyState) / matterReady(thread) / validKey(text)
//   STICK_CHOICES              the choices per stick: auto (default) | zigbee | thread | none
//   stickHintKeys(row, stack)  the i18n keys of the hints of a row of "Funksticks" (stickPlan of the server)
//   fwState(d)                 what the Zigbee card says about the firmware of the radio module and which buttons it shows
//   fwSteps(job)               the steps of a firmware job [{ step, state: done | run | wait | fail }]
//   fwErrorKeys(job)           { text, hint } i18n keys of a failed firmware job
//   fwAgo(iso, now)            { key, n } of "geprüft vor …" (minutes, hours, days) or null
//   fwDuration(s)              "1:48"
//   tlHits(touchlink)          the hits of a Touchlink search to offer (never lamps of this gateway), strongest first
//   tlName(hit) / tlShortIeee(ieee) / tlDone(touchlink, ieee, since)
//   alexaState(d)              „Für Amazon Alexa freigeben“: null (gateway without radio-alexa) or
//                              { on, disabled, note: i18n key, tone, pair (button „Alexa koppeln“), port }
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.GCGatewayRadioKit = api;
})(typeof self !== 'undefined' ? self : this, function () {

  const SMARTHOME = 'gatecontrol-smarthome';
  const MAC_RE = /^([0-9A-Fa-f]{2}:){5,7}[0-9A-Fa-f]{2}$/;

  function zigbeeTone(state) {
    if (state === 'running') return 'green';
    if (state === 'updating' || state === 'starting' || state === 'key_needed' || state === 'service_missing' || state === 'stick_missing') return 'amber';
    if (state === 'error') return 'red';
    return 'grey';
  }
  function zigbeeText(z) {
    const s = z && z.state;
    if (s === 'running') return Number.isInteger(z.devices) ? { key: z.devices === 1 ? 'gwr.zb.running_one' : 'gwr.zb.running_n', params: { n: z.devices } } : { key: 'gwr.zb.running', params: {} };
    return { key: 'gwr.zb.state.' + (s || 'off'), params: {} };
  }
  function bleTone(state) {
    if (state === 'running') return 'green';
    if (state === 'starting') return 'amber';
    if (state === 'error') return 'red';
    return 'grey';
  }

  const ORDER = [
    ['temperature', '°C', 1], ['humidity', '%', 0], ['pressure', 'hPa', 0], ['co2', 'ppm', 0], ['illuminance', 'lx', 0],
    ['moisture', '%', 0], ['pm25', 'µg/m³', 0], ['uv', 'UV', 1], ['power', 'W', 1],
  ];
  const FLAGS = ['window', 'door', 'opening', 'motion', 'occupancy', 'presence', 'moisture_wet', 'smoke', 'vibration', 'tamper'];

  /** The values of a sensor for one line: numbers first (fixed order), then flags that are set. */
  function valueParts(values) {
    const v = values && typeof values === 'object' ? values : {};
    const out = [];
    ORDER.forEach(([k, unit, digits]) => { if (typeof v[k] === 'number' && isFinite(v[k])) out.push({ key: k, value: v[k], unit, digits }); });
    FLAGS.forEach((k) => { if (typeof v[k] === 'boolean') out.push({ key: k, flag: v[k] }); });
    return out;
  }

  /** The small tags next to a sensor (warnings first). */
  function sensorTags(values) {
    const v = values && typeof values === 'object' ? values : {};
    const out = [];
    if (typeof v.humidity === 'number' && v.humidity >= 70) out.push({ tone: 'amber', key: 'gwr.ble.humid_high', params: {} });
    if (v.battery_low === true || (typeof v.battery === 'number' && v.battery < 15)) out.push({ tone: 'red', key: 'gwr.ble.battery_low', params: {} });
    else if (typeof v.battery === 'number') out.push({ tone: 'grey', key: 'gwr.ble.battery', params: { n: Math.round(v.battery) } });
    if (v.smoke === true || v.moisture_wet === true) out.push({ tone: 'red', key: v.smoke ? 'gwr.ble.smoke' : 'gwr.ble.wet', params: {} });
    return out;
  }

  function secondsLeft(iso, now) {
    const t = Date.parse(iso || '');
    if (!isFinite(t)) return 0;
    return Math.max(0, Math.round((t - (now == null ? Date.now() : now)) / 1000));
  }
  function sinceMinutes(iso, now) {
    const t = Date.parse(iso || '');
    if (!isFinite(t)) return null;
    return Math.max(0, Math.floor(((now == null ? Date.now() : now) - t) / 60000));
  }

  /** Tab badge from the features overview (d.radio): a problem, new sensors, else what runs. */
  function badge(d) {
    const r = d && d.radio;
    if (!r || !r.enabled || !r.state) return null;
    const s = r.state;
    if (s.zigbee === 'error' || s.ble === 'error' || s.zigbee === 'key_needed' || s.threadState === 'error') return { tone: 'red', key: 'gwr.tabs.problem', params: {} };
    if (r.sensors && r.sensors.fresh > 0 && r.ble) return { tone: 'amber', key: 'gwr.tabs.new', params: { n: r.sensors.fresh } };
    const n = (s.zigbee === 'running' && Number.isInteger(s.devices) ? s.devices : 0) + (r.ble && r.sensors ? r.sensors.accepted : 0);
    if (n > 0) return { tone: 'grey', key: 'gwr.tabs.count', params: { n } };
    return null;
  }

  /** "ConBee II (USB)", "RaspBee II (GPIO)", "Bluetooth (eingebaut)" … as { model, bus } for the row text. */
  function rowSticks(sticks) {
    return (Array.isArray(sticks) ? sticks : []).filter((s) => s && typeof s === 'object').map((s) => ({ model: s.model || null, bus: s.bus, kind: s.kind }));
  }

  /** /plugins/gatecontrol-smarthome?focus=<kind>:<mac> (docs/plugins.md "Radio sensors") or null. */
  function smarthomeLink(kind, mac) {
    if ((kind !== 'zigbee' && kind !== 'ble') || !MAC_RE.test(String(mac || ''))) return null;
    return '/plugins/' + SMARTHOME + '?focus=' + encodeURIComponent(kind + ':' + String(mac).toLowerCase());
  }

  /** What fits a stick: deCONZ for dresden elektronik, zigbee2mqtt for other Zigbee sticks, Thread for RCP-only ones. */
  function stackFor(s) {
    if (!s || typeof s !== 'object' || s.kind === 'bluetooth') return null;
    if (s.deconz) return 'deconz';
    if (s.z2m) return 'zigbee2mqtt';
    if (s.thread || s.kind === 'thread') return 'thread';
    return null;
  }

  /** The hint next to a stick for the chosen Zigbee stack (null when it fits). */
  function stickHint(s, stack) {
    const fit = stackFor(s);
    if (!fit) return null;
    if (fit === 'thread') return { key: 'gwr.stick.hint.thread_only' };
    if (stack === 'deconz' && !s.deconz) return { key: s.z2m ? 'gwr.stick.hint.use_z2m' : 'gwr.stick.hint.unsupported' };
    if (stack === 'zigbee2mqtt' && !s.z2m) return { key: 'gwr.stick.hint.unsupported' };
    return null;
  }

  /** A small board (≤ 1 GB, Pi 3 / Zero): zigbee2mqtt and the border router still run, but memory gets tight. */
  function smallBoard(g) {
    const mem = g && Number(g.memTotal);
    if (Number.isFinite(mem) && mem > 0 && mem <= 1.1 * 1024 ** 3) return true;
    return /raspberry pi (3|zero)/i.test(String((g && g.model) || ''));
  }

  function threadTone(state) {
    if (state === 'running') return 'green';
    if (state === 'starting' || state === 'stick_busy' || state === 'stick_missing' || state === 'no_network' || state === 'detached' || state === 'service_missing' || state === 'no_lan') return 'amber';
    if (state === 'error') return 'red';
    return 'grey';
  }
  function keyTone(k) { return k === 'ok' ? 'green' : (k === 'wrong_key' ? 'red' : (k === 'no_key' || k === 'unsupported' ? 'amber' : 'grey')); }
  /** Ready for Matter over Thread: the network runs and the host forwards IPv6 into the LAN. */
  function matterReady(th) { return !!(th && th.state === 'running' && th.forwarding === true); }
  /** 32 hex digits, with or without colons/spaces (BTHome key, Xiaomi bindkey). */
  function validKey(v) { return /^[0-9a-f]{32}$/.test(String(v || '').toLowerCase().replace(/[\s:-]/g, '')); }

  const STICK_CHOICES = ['auto', 'zigbee', 'thread', 'none'];
  const STICK_HINTS = ['missing', 'second', 'radio_off', 'fit', 'no_adapter', 'firmware', 'port'];
  /** Hints of a stick set by hand (hints, never bans): 'fit' says which service it does not fit. */
  function stickHintKeys(row, stack) {
    const out = [];
    for (const h of (row && Array.isArray(row.hints) ? row.hints : [])) {
      if (!STICK_HINTS.includes(h)) continue;
      let key = 'gwr.stick.hint.' + h;
      if (h === 'fit') key = row.choice === 'thread' ? 'gwr.stick.hint.fit_thread' : (stack === 'zigbee2mqtt' ? 'gwr.stick.hint.fit_zigbee' : 'gwr.stick.hint.fit_deconz');
      if (!out.includes(key)) out.push(key);
    }
    return out;
  }

  // ─── Firmware of the radio module and Touchlink (gateway capabilities radio-firmware, radio-touchlink) ───
  const FW_STEPS = ['backup', 'download', 'stop', 'flash', 'start', 'check'];
  const FW_ERRORS = ['backup_failed', 'download_failed', 'checksum_mismatch', 'interrupted', 'service_stopped', 'timeout', 'flash_failed',
    'version_mismatch', 'network_changed', 'module_not_responding'];
  const FW_HINTS = ['retry_later', 'old_firmware_running', 'restore_backup', 'power_cycle_then_retry'];
  const FW_REASONS = ['not_running', 'key_needed', 'service_outdated', 'no_flasher', 'unknown_module', 'not_deconz'];
  const TL_ERRORS = ['busy', 'timeout', 'z2m_error', 'reset_failed', 'pair_failed'];

  /**
   * The firmware part of the Zigbee card (d = GET …/radio):
   *   { mode, firmware, job, update, touchlink, old, reason }
   *   mode     'update' (newer firmware offered) | 'current' (the newest checked one runs) | 'running' (a job runs)
   *            | 'info' (only the version, e.g. zigbee2mqtt) | null (nothing known)
   *   update   show "Firmware aktualisieren …" (deCONZ stick, capability radio-firmware, an update or a running job)
   *   touchlink show "Lampe zurücksetzen (Touchlink) …" (capability radio-touchlink, Zigbee runs)
   *   old      the gateway is older than both functions: the hint "ab Gateway …"
   *   reason   why an offered update cannot start now (service_outdated, no_flasher, …) or null
   */
  function fwState(d) {
    const s = (d && d.settings) || {};
    const z2m = (s.stack || 'deconz') === 'zigbee2mqtt';
    const r = (d && d.radio) || {};
    const z = z2m ? (r.zigbee2mqtt || {}) : (r.zigbee || {});
    const f = r.zigbee && r.zigbee.firmwareUpdate ? r.zigbee.firmwareUpdate : null;
    const job = f && f.job ? f.job : null;
    const running = !!(job && job.state === 'running');
    let mode = null;
    if (running) mode = 'running';
    else if (f && !z2m && f.available && f.latest) mode = 'update';
    else if (f && !z2m && f.installed && f.latest) mode = 'current';
    else if (f && f.installed) mode = 'info';
    const deconzStick = !z2m && (r.sticks || []).some((x) => x && x.deconz);
    const on = z.state === 'running' || z.state === 'updating';
    return {
      mode,
      firmware: f,
      job,
      update: !!(d && d.firmwareSupported && !z2m && (mode === 'update' || running)),
      touchlink: !!(d && d.touchlinkSupported && z.state === 'running' && !running),
      old: !!(d && d.supported && !d.firmwareSupported && !d.touchlinkSupported && on && (z2m || deconzStick)),
      reason: f && !running && FW_REASONS.includes(f.reason) && f.reason !== 'not_deconz' ? f.reason : null,
    };
  }

  /** The steps of a job for the dialog "Firmware wird geschrieben": done before the current one, the current one runs. */
  function fwSteps(job) {
    const at = job && FW_STEPS.indexOf(job.step);
    return FW_STEPS.map((step, i) => {
      let state = 'wait';
      if (!job) return { step, state };
      if (job.state === 'done') state = 'done';
      else if (at < 0) state = 'wait';
      else if (i < at) state = 'done';
      else if (i === at) state = job.state === 'failed' ? 'fail' : 'run';
      return { step, state, progress: i === at && step === 'flash' && Number.isInteger(job.progress) ? job.progress : null };
    });
  }

  /** The texts of a failed job: what happened and what to do (the gateway's hint). */
  function fwErrorKeys(job) {
    const e = (job && job.error) || {};
    return {
      text: 'gwr.fw.err.' + (FW_ERRORS.includes(e.code) ? e.code : 'other'),
      hint: 'gwr.fw.hint.' + (FW_HINTS.includes(e.hint) ? e.hint : 'retry_later'),
    };
  }

  /** "geprüft vor 5 Min." / "vor 2 h" / "vor 3 Tagen" */
  function fwAgo(iso, now) {
    const m = sinceMinutes(iso, now);
    if (m == null) return null;
    if (m < 60) return { key: 'gwr.fw.ago_min', n: Math.max(1, m) };
    if (m < 48 * 60) return { key: 'gwr.fw.ago_h', n: Math.floor(m / 60) };
    return { key: 'gwr.fw.ago_d', n: Math.floor(m / 1440) };
  }
  function fwDuration(s) {
    if (s == null || s === '') return '—';
    const n = Number(s);
    if (!Number.isFinite(n) || n < 0) return '—';
    return Math.floor(n / 60) + ':' + String(Math.round(n) % 60).padStart(2, '0');
  }

  const IEEE_RE = /^([0-9a-f]{2}:){7}[0-9a-f]{2}$/;
  const SIGNAL_RANK = { strong: 0, medium: 1, weak: 2 };
  /** Lamps to offer: valid address, never one of this gateway (`own`), strongest signal first. */
  function tlHits(tl) {
    const list = (tl && Array.isArray(tl.results) ? tl.results : []).filter((x) => x && !x.own && IEEE_RE.test(String(x.ieee || '')));
    return list.map((x, i) => ({ x, i })).sort((a, b) => {
      const ra = a.x.signal in SIGNAL_RANK ? SIGNAL_RANK[a.x.signal] : 3;
      const rb = b.x.signal in SIGNAL_RANK ? SIGNAL_RANK[b.x.signal] : 3;
      if (ra !== rb) return ra - rb;
      if (Number.isFinite(a.x.rssi) && Number.isFinite(b.x.rssi) && a.x.rssi !== b.x.rssi) return b.x.rssi - a.x.rssi;
      return a.i - b.i;
    }).map((y) => y.x);
  }
  /** "Philips · LCA001", else the name, else null (the dialog says "Lampe"). */
  function tlName(hit) {
    if (!hit) return null;
    const parts = [hit.manufacturer, hit.model].filter(Boolean);
    if (parts.length) return parts.join(' · ');
    return hit.name || null;
  }
  /** "00:17:88:01:…:4f" */
  function tlShortIeee(ieee) {
    const p = String(ieee || '').split(':');
    return p.length === 8 ? p.slice(0, 4).join(':') + ':…:' + p[7] : String(ieee || '');
  }
  /**
   * Has the gateway finished `action` for `ieee` since `since` (ISO of the last result before the click)?
   * → null (still running) | { ok, error }
   */
  function tlDone(tl, action, ieee, since) {
    const l = tl && tl.last;
    if (!tl || tl.state !== 'idle' || !l || l.action !== action || l.ieee !== ieee) return null;
    if (since && l.at && Date.parse(l.at) <= Date.parse(since)) return null;
    return { ok: l.ok === true, error: TL_ERRORS.includes(l.error) ? l.error : (l.ok ? null : 'other') };
  }

  // „Für Amazon Alexa freigeben“ (gateway capability radio-alexa): why it does not run (gateway telemetry zigbee.alexa.reason)
  const ALEXA_REASONS = ['stack', 'zigbee_off', 'service_outdated', 'not_running'];
  /**
   * The line „Für Amazon Alexa freigeben“ of the Zigbee card (d = the tab's data): hidden without the capability,
   * greyed with zigbee2mqtt, the note by the gateway's state (switching, active with „Alexa koppeln“, why not).
   */
  function alexaState(d) {
    if (!d || !d.alexaSupported) return null;
    const z2m = ((d.settings && d.settings.stack) || 'deconz') === 'zigbee2mqtt';
    const set = !!(d.settings && d.settings.alexa);
    const a = (d.radio && d.radio.zigbee && d.radio.zigbee.alexa) || null;
    const port = d.deconzPort === 80 ? 80 : 8090;
    const out = { on: set && !z2m, disabled: z2m || !d.supported, note: null, tone: 'info', pair: false, port };
    if (z2m) { out.note = 'gwr.alexa.z2m'; return out; }
    if (!set) return out;
    const st = a ? a.state : null;
    if (st === 'active' || (!a && port === 80)) { out.note = 'gwr.alexa.active'; out.tone = 'ok'; out.pair = true; return out; }
    if (st === 'unavailable') {
      out.note = 'gwr.alexa.reason.' + (ALEXA_REASONS.includes(a.reason) ? a.reason : 'not_running');
      out.tone = a.reason === 'service_outdated' ? 'warn' : 'info';
      return out;
    }
    out.note = 'gwr.alexa.switching';
    return out;
  }

  /** „Im Smart Home einbinden“ from the gateway's status page: only 'confirm' leads to the question (never straight to the action). */
  function deeplinkStep(d) {
    const sh = (d && d.smarthome) || {};
    if (!sh.installed) return 'install';
    if (((d.settings && d.settings.stack) || 'deconz') === 'zigbee2mqtt') return 'z2m';
    if (sh.assigned) return 'already';
    const z = (d.radio && d.radio.zigbee) || {};
    return z.state === 'running' ? 'confirm' : 'not_running';
  }

  return { zigbeeTone, zigbeeText, bleTone, valueParts, sensorTags, secondsLeft, sinceMinutes, badge, rowSticks, smarthomeLink, stackFor, stickHint, smallBoard, threadTone, keyTone, matterReady, validKey,
    stickHintKeys, deeplinkStep, STICK_CHOICES, SMARTHOME,
    fwState, fwSteps, fwErrorKeys, fwAgo, fwDuration, tlHits, tlName, tlShortIeee, tlDone, FW_STEPS, FW_ERRORS, FW_HINTS, FW_REASONS, TL_ERRORS,
    alexaState, ALEXA_REASONS };
});
