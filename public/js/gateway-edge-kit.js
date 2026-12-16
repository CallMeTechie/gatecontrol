'use strict';

// Pure helpers of the gateway tabs "Edge-Plugins" and "MQTT" (no DOM) —
// public/js/gateway-edge.js uses them in the browser, tests/gateway_edge_ui.test.js
// in node. The rules they mirror live on the server (src/services/edge/*):
// user names and topic filters as mqtt.js / manifest.js check them, the
// states of an edge assignment as index.js / state.js report them.
(function (root, factory) {
  const node = typeof module !== 'undefined' && module.exports;
  const api = factory(node ? require('./handbook') : root.GCHandbook);
  if (node) module.exports = api;
  else root.GCGatewayEdgeKit = api;
})(typeof self !== 'undefined' ? self : this, function (HB) {
  // 'net' / 'inet' (phase 3a): tabs "Netzwerk" and "Internet" (public/js/gateway-net.js)
  // 'dns' / 'cache' (phase 3b): tabs "DNS-Filter" and "Zwischenspeicher" (public/js/gateway-home.js)
  // 'features': tab "Funktionen" — the switches of the gateway (public/js/gateway-net.js)
  // 'radio' (phase 3c, step 2): tab "Funk" (public/js/gateway-radio.js)
  // 'wlan': tab "WLAN-Wächter" (Hausalarm, public/js/gateway-wlan.js)
  // 'lte': „Notleitung“ (gateway-uplink.js), after „Internet“ as in the approved mockup
  const TABS = ['overview', 'features', 'net', 'inet', 'lte', 'dns', 'cache', 'radio', 'wlan', 'edge', 'mqtt'];

  /**
   * #gw/<id>[/<tab>] → { id, tab } (tab 'overview' when absent or unknown); null for any other hash.
   * The id is the URL-encoded peer id as gateways.js writes it.
   */
  function parseHash(hash) {
    const m = /^#gw\/([^/]+)(?:\/([a-z]+))?$/.exec(String(hash || ''));
    if (!m) return null;
    let id;
    try { id = decodeURIComponent(m[1]); } catch (e) { return null; }
    return { id, tab: TABS.indexOf(m[2]) > 0 ? m[2] : 'overview' };
  }

  function hashFor(id, tab) {
    return '#gw/' + encodeURIComponent(String(id)) + (tab && tab !== 'overview' && TABS.indexOf(tab) > 0 ? '/' + tab : '');
  }

  // Why the edge channel is down (services/edge/reason.js) — the server reports state 'offline'
  // plus `reason`; a row shows the reason in place of the plain 'offline'.
  const REASONS = ['gateway_offline', 'edge_missing', 'edge_not_running', 'compose_outdated', 'edge_fence', 'edge_not_connected'];

  // State of one plugin's edge part on the gateway → tone + i18n key (gwe.state.<state>).
  // 'not_set_up': installed with an edge part, never switched on here.
  const STATE_TONE = {
    running: 'green', starting: 'blue', pending: 'blue', crashed: 'red', denied: 'red', stopped: 'grey',
    offline: 'grey', disabled: 'grey', update_pending: 'amber', unsigned: 'grey', plugin_off: 'grey',
    gateway_too_old: 'amber', edge_off: 'grey', not_set_up: 'grey', no_edge: 'grey',
    gateway_offline: 'grey', edge_missing: 'amber', edge_not_running: 'red', compose_outdated: 'amber', edge_fence: 'red', edge_not_connected: 'amber',
  };
  const STATES = Object.keys(STATE_TONE);

  // Where the user guide explains the next step (public/js/handbook.js): a missing edge service
  // means an old compose file — chapter 6 per platform; the Pi image only needs EDGE=on (chapter 4);
  // the Proxmox container runs without Docker and so without edge (chapter 3.5).
  const REASON_TOPICS = {
    gateway_offline: { other: 'edge.gateway_offline' },
    edge_missing: { rpi: 'edge.edge_missing', synology: 'update.synology', linux: 'update.linux', proxmox: 'gw.proxmox', other: 'update' },
    edge_not_running: { other: 'edge.edge_not_running' },
    compose_outdated: { rpi: 'edge.compose_outdated', synology: 'update.synology', linux: 'update.linux', other: 'edge.compose_outdated' },
    edge_fence: { other: 'edge.edge_fence' },
    edge_not_connected: { other: 'edge.edge_not_connected' },
  };

  /**
   * The help topic for a reason (null: none) — `platform` as the gateway assistant stores it (rpi, synology, …).
   * gateway-edge.js opens it in the handbook of the Gateways page.
   */
  function reasonTopic(reason, platform) {
    const d = Object.prototype.hasOwnProperty.call(REASON_TOPICS, reason) ? REASON_TOPICS[reason] : null;
    if (!d) return null;
    return (platform && d[platform]) || d.other;
  }

  /**
   * The same topic in the user guide outside the app (null: none) — `lang` the language of the interface ('de' | 'en').
   */
  function reasonDoc(reason, platform, lang) {
    const topic = reasonTopic(reason, platform);
    if (!topic || !HB) return null;
    return HB.url(topic, lang);
  }

  /** What a plugin row shows: { state, tone, key }. */
  function pluginState(p, settings) {
    const s = settings || {};
    const a = p && p.assignment;
    let state;
    if (a && a.state === 'offline' && REASONS.indexOf(a.reason) >= 0) state = a.reason;
    else if (a && a.state) state = a.state;
    else if (!s.edgeEnabled) state = 'edge_off';
    else if (p && !p.verified && !s.allowUnsignedEdge) state = 'unsigned';
    else state = 'not_set_up';
    if (!STATE_TONE[state]) state = 'stopped';
    return { state, tone: STATE_TONE[state], key: 'gwe.state.' + state };
  }

  /**
   * How the edge container is fenced off, from the gateway's hello → { key, tone, backend, composeOutdated }.
   * Gateway >= 1.23.0 reports isolation.mode: 'isolated' = no network at all (compose network_mode: none,
   * everything through the gateway socket — no fence needed); 'fence' = an older compose file with the
   * edge container in the host network, which needs the gateway's network fence — without it the way out
   * is the current compose file (composeOutdated). Older gateways only report the fence.
   */
  function boundaryState(hello) {
    if (!hello) return { key: 'gwe.edge.fence_unknown', tone: '', backend: null, composeOutdated: false };
    const iso = hello.isolation && typeof hello.isolation === 'object' ? hello.isolation : null;
    const fence = hello.fence && typeof hello.fence === 'object' ? hello.fence : null;
    if (iso && iso.mode === 'isolated') {
      return iso.active ? { key: 'gwe.edge.isolated', tone: 'ok', backend: null, composeOutdated: false }
        : { key: 'gwe.edge.isolation_off', tone: 'bad', backend: null, composeOutdated: false };
    }
    if (fence && fence.active) return { key: 'gwe.edge.fence_on', tone: 'ok', backend: fence.backend || 'nftables', composeOutdated: false };
    if (iso && iso.mode === 'fence') return { key: 'gwe.edge.compose_outdated', tone: 'bad', backend: null, composeOutdated: true };
    // no isolation report at all: the edge container runs software from before gateway 1.23.0 — update the
    // gateway first, then the current compose file (updateFirst)
    return { key: 'gwe.edge.fence_off', tone: 'bad', backend: null, composeOutdated: false, updateFirst: !iso };
  }

  /**
   * The control a plugin row offers:
   *   'review'  → button "Prüfen und einschalten" (capabilities dialog)
   *   'switch'  → on/off switch (switching on opens the capabilities dialog)
   *   'blocked' → a switch that cannot be used (unsigned and not allowed)
   */
  function pluginControl(p, settings) {
    const st = pluginState(p, settings).state;
    if (st === 'update_pending') return 'review';
    if (st === 'unsigned' && !(p.assignment && p.assignment.enabled)) return 'blocked';
    return 'switch';
  }

  /** Counts for the list head and the tab badge. */
  function summary(plugins, settings) {
    const out = { installed: 0, running: 0, attention: 0, enabled: 0 };
    (plugins || []).forEach((p) => {
      out.installed++;
      const st = pluginState(p, settings).state;
      if (st === 'running') out.running++;
      if (['update_pending', 'crashed', 'denied', 'gateway_too_old'].indexOf(st) >= 0) out.attention++;
      if (p.assignment && p.assignment.enabled) out.enabled++;
    });
    return out;
  }

  /**
   * Capabilities for the confirmation dialog: every capability of the
   * installed version, `mark` 'new' for those not approved yet (an update),
   * 'prior' for those approved before; no marks on a first approval.
   */
  function capabilityRows(p) {
    const caps = (p && p.edge && Array.isArray(p.edge.capabilities)) ? p.edge.capabilities : [];
    const a = p && p.assignment;
    const approved = a && a.approved && Array.isArray(a.approved.capabilities) ? a.approved.capabilities : [];
    const fresh = new Set((a && Array.isArray(a.newCapabilities) ? a.newCapabilities : []).map((c) => c.key));
    const marks = approved.length > 0;
    return caps.map((c) => ({
      key: c.key, text: c.text, warning: c.warning === true,
      mark: !marks ? null : (fresh.has(c.key) || approved.indexOf(c.key) < 0 ? 'new' : 'prior'),
    }));
  }

  /**
   * An edge part that reads or writes MQTT, is switched on, but the gateway's MQTT broker is off: it cannot get
   * its device messages — the edge card shows a hint with a button that switches the broker on (a hint, no ban).
   */
  function needsMqtt(p, settings) {
    const caps = (p && p.edge && Array.isArray(p.edge.capabilities)) ? p.edge.capabilities : [];
    const usesMqtt = caps.some((c) => c && typeof c.key === 'string' && (c.key === 'mqtt' || c.key.indexOf('mqtt:') === 0));
    return usesMqtt && !!(p.assignment && p.assignment.enabled) && !(settings && settings.mqttEnabled);
  }

  /** The keys the enable request confirms — exactly the list shown. */
  function capabilityKeys(p) { return capabilityRows(p).map((c) => c.key); }

  // Edge needs about 50 MB, each plugin 30–50 MB more (docs/plugins.md "Edge part").
  // A hint, never a ban: up to a quarter of the RAM counts as comfortable.
  const EDGE_BASE_MB = 50;
  const PER_PLUGIN_MB = 50;

  /** → null (RAM unknown) | { memMb, plugins, max, tight } */
  function memoryHint(memTotalBytes, plugins) {
    const total = Number(memTotalBytes);
    if (!Number.isFinite(total) || total <= 0) return null;
    const memMb = Math.round(total / (1024 * 1024));
    const budget = memMb / 4;
    const max = Math.max(0, Math.floor((budget - EDGE_BASE_MB) / PER_PLUGIN_MB));
    const n = Math.max(0, Number(plugins) || 0);
    return { memMb, plugins: n, max, tight: n > max };
  }

  /** "1 GB" / "512 MB" — RAM as people name it. */
  function ramLabel(memMb) {
    if (memMb >= 900) return Math.round(memMb / 1024 * 2) / 2 + ' GB';
    return memMb + ' MB';
  }

  // ─── MQTT ───────────────────────────────────────────────

  const ACCOUNTS_MAX = 256;
  const TOPICS_MAX = 16;
  const USER_RE = /^[a-z0-9][a-z0-9_.-]{1,47}$/;
  const RESERVED_USERS = ['gc-edge', 'gatecontrol', 'edge', 'admin', 'root'];
  const ACCESS = ['readwrite', 'read', 'write'];

  // Device templates of "Konto anlegen": the vendor topic the device puts its
  // own name under (server: vendorPrefix → <prefix>/<user>/#). Every account
  // also gets devices/<user>/#.
  const TEMPLATES = [
    { id: 'shelly', vendorPrefix: 'shellies' },
    { id: 'tasmota', vendorPrefix: 'tasmota' },
    { id: 'esphome', vendorPrefix: 'esphome' },
    { id: 'homeassistant', vendorPrefix: 'homeassistant' },
    { id: 'custom', vendorPrefix: null },
  ];
  function template(id) { return TEMPLATES.find((t) => t.id === id) || TEMPLATES[TEMPLATES.length - 1]; }

  /** null when fine, else the i18n key of the problem. */
  function usernameProblem(v) {
    const s = String(v == null ? '' : v);
    if (!s) return 'gwe.mqtt.new.user_required';
    if (!USER_RE.test(s)) return 'gwe.mqtt.new.user_invalid';
    if (RESERVED_USERS.indexOf(s) >= 0) return 'gwe.mqtt.new.user_reserved';
    return null;
  }

  /** A topic filter as the server allows it (manifest.topicFilterOk). */
  function topicOk(t) {
    if (typeof t !== 'string' || !t || t.length > 128 || /[\0-\x1f\x7f]/.test(t)) return false;
    if (t[0] === '$' || t[0] === '#' || t[0] === '+') return false;
    const levels = t.split('/');
    for (let i = 0; i < levels.length; i++) {
      const l = levels[i];
      if (!l) return false;
      if (l.indexOf('#') >= 0 && (l !== '#' || i !== levels.length - 1)) return false;
      if (l.indexOf('+') >= 0 && l !== '+') return false;
    }
    return true;
  }

  /** Topics the account will get (shown in the dialog before it is created). */
  function plannedTopics(templateId, username, extra) {
    const u = username || '…';
    const tp = template(templateId);
    const out = [];
    if (tp.vendorPrefix) out.push({ topic: tp.vendorPrefix + '/' + u + '/#', access: 'readwrite', source: 'template' });
    out.push({ topic: 'devices/' + u + '/#', access: 'readwrite', source: 'always' });
    (extra || []).forEach((x) => { if (!out.some((o) => o.topic === x.topic)) out.push({ topic: x.topic, access: x.access, source: 'extra' }); });
    return out;
  }

  /** The POST body of a new account. */
  function accountBody(templateId, username, label, extra) {
    const tp = template(templateId);
    const topics = [{ topic: 'devices/' + username + '/#', access: 'readwrite' }];
    (extra || []).forEach((x) => { if (!topics.some((o) => o.topic === x.topic)) topics.push({ topic: x.topic, access: ACCESS.indexOf(x.access) >= 0 ? x.access : 'readwrite' }); });
    const body = { username, label: label || '', topics };
    if (tp.vendorPrefix) body.vendorPrefix = tp.vendorPrefix;
    return body;
  }

  /** "Topic-Präfix" the device is set up with: the vendor topic of the account, else devices/<user>. */
  function topicPrefix(account) {
    const acl = (account && account.acl) || [];
    const user = account ? account.username : '';
    const own = acl.find((x) => x.topic !== 'devices/' + user + '/#' && /\/#$/.test(x.topic) && x.topic.slice(0, -2).split('/').pop() === user);
    const t = own ? own.topic : 'devices/' + user + '/#';
    return t.replace(/\/#$/, '');
  }

  // mDNS name of a gateway: one label + ".local" (what the gateway asks its LAN for, gatecontrol-gateway
  // src/health/mdnsName.js) — anything else a gateway reports is not shown
  const MDNS_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local$/;

  /**
   * The gateway's mDNS name ("pi-keller.local") or null: from the heartbeat (telemetry.mdns_name, gateway
   * with that field), else from the hardware profile of the edge hello or of the heartbeat.
   */
  function mdnsName(hello, telemetry) {
    const tel = telemetry && typeof telemetry === 'object' ? telemetry : {};
    const cands = [tel.mdns_name, hello && hello.hardware && hello.hardware.mdns_name, tel.hardware && tel.hardware.mdns_name];
    for (let i = 0; i < cands.length; i++) {
      const v = typeof cands[i] === 'string' ? cands[i].trim().toLowerCase() : '';
      if (v.length <= 69 && MDNS_NAME_RE.test(v)) return v;
    }
    return null;
  }

  /**
   * A gateway without Docker (the Proxmox LXC installer runs it natively under systemd): there is no edge
   * container and no MQTT broker on it. Known from the telemetry (`runtime: 'native'`, gateways that report
   * it), else from the platform the assistant stored — never for a gateway that reports an edge service or
   * says it runs in a container. A hint for the page, never a ban.
   */
  function nativeGateway(g) {
    const tel = (g && g.health && g.health.telemetry) || (g && g.telemetry) || {};
    if (tel.edge && typeof tel.edge === 'object') return false;
    if (tel.runtime === 'native') return true;
    return !!(g && g.platform === 'proxmox' && tel.runtime !== 'container');
  }

  /** broker address "<lan ip>:<port>" or null. */
  function brokerAddress(lanIp, tls) {
    if (typeof lanIp !== 'string' || !lanIp) return null;
    return lanIp + ':' + (tls ? 8883 : 1883);
  }

  /** A SHA-256 fingerprint as devices and OpenSSL show it: "AB:CD:…" (null when it is not 64 hex characters). */
  function fingerprintText(hex) {
    if (typeof hex !== 'string' || !/^[0-9a-f]{64}$/i.test(hex)) return null;
    return hex.toUpperCase().match(/.{2}/g).join(':');
  }

  /**
   * The card "TLS" of the broker: { key, locked, fingerprint, cert, validTo }.
   *   key      update_needed  the gateway cannot make the certificate itself (older gateway) — the switch is
   *                           locked while TLS is off (switching it off again always works)
   *            off | pending (switched on, the gateway has not reported yet) | on | missing_cert
   * `gateway`: the hello view (null while the gateway never connected — then nothing is locked).
   */
  function tlsView(settings, status, gateway) {
    const on = !!(settings && settings.mqttTls);
    const old = !!gateway && gateway.mqttTlsSupported === false;
    const tls = status ? status.tls : null;
    const out = { key: 'off', locked: old && !on, fingerprint: null, cert: null, validTo: null, source: null, host: null };
    if (old) out.key = 'update_needed';
    else if (!on) out.key = 'off';
    else if (tls === 'missing_cert') out.key = 'missing_cert';
    else if (tls === 'on') {
      out.key = 'on';
      // the device certificate (*.geraete.<zone>): clients check the name — no fingerprint to pin, it changes
      // with every renewal
      out.source = status.tlsSource === 'vpn-cert' ? 'vpn-cert' : 'self';
      if (out.source === 'vpn-cert') {
        out.host = typeof status.tlsHost === 'string' && status.tlsHost ? status.tlsHost : null;
        return out;
      }
      out.fingerprint = fingerprintText(status.tlsSha256);
      out.cert = typeof status.tlsCert === 'string' && status.tlsCert ? status.tlsCert : null;
      out.validTo = typeof status.tlsValidTo === 'string' ? status.tlsValidTo : null;
    } else out.key = 'pending';
    return out;
  }

  /**
   * The row "Gerätezertifikat verwenden" in the TLS card: null while the gateway does not know it (no
   * capability mqtt-vpn-cert) and it is off — an older gateway shows nothing new. Otherwise
   * { enabled, locked, hint, address }:
   *   hint     why it does not (yet) work — gwe.tls.vpn.hint_<hint> — or null
   *   address  mqtt-<gateway>.<device area>:8883 to copy (only while switched on and the name exists)
   * `v`: overview().mqttVpnCert (services/gatewayFeatures.js mqttVpnCertPart); `settings`: the edge settings.
   */
  function vpnCertView(v, settings) {
    if (!v || (!v.supported && !v.enabled)) return null;
    const out = { enabled: !!v.enabled, locked: !v.supported && !v.enabled, hint: null, address: null };
    const PROBLEMS = ['no_zone', 'no_name', 'too_long', 'name_taken'];
    if (!v.supported) out.hint = 'old';
    else if (!v.host) out.hint = PROBLEMS.indexOf(v.problem) >= 0 ? v.problem : 'no_name';
    else if (!v.shared) out.hint = 'noshare';
    else if (v.enabled && !(settings && settings.mqttTls)) out.hint = 'needs_tls';
    else if (v.enabled) {
      if (v.state === 'no_name' || v.state === 'no_cert') out.hint = 'state_' + v.state;
      else if (v.state === 'active') out.hint = v.tunnel === 'no_address' || v.tunnel === 'port_in_use' ? 'tunnel_' + v.tunnel : null;
      else if (v.state !== 'broker_off') out.hint = 'pending';
    }
    if (v.enabled && v.host) out.address = v.host + ':8883';
    return out;
  }

  /**
   * The sub-switch "Zweiter Port für Geräte mit Fingerabdruck (8884)" under "Gerätezertifikat verwenden": null
   * while that is off, or while the gateway does not know it (no capability mqtt-fingerprint-port) and it is
   * off — switching it off again always works. Otherwise { enabled, port, hint, fingerprint, cert, validTo }:
   *   hint         gwe.tls.fpport.hint_<hint> or null
   *   fingerprint  "AB:CD:…" of the self-made certificate on port 8884 (status.tlsFp), cert its PEM
   * `v`: overview().mqttVpnCert; `status`: the broker's edge status (mqtt.status).
   */
  function fpPortView(v, status) {
    const f = v && v.fingerprintPort;
    if (!v || !v.enabled || !f || (!f.supported && !f.enabled)) return null;
    const out = { enabled: !!f.enabled, port: Number.isInteger(f.port) ? f.port : 8884, hint: null, fingerprint: null, cert: null, validTo: null };
    if (!f.supported) { out.hint = 'old'; return out; }
    if (!f.enabled) return out;
    const fp = status && status.tls === 'on' && status.tlsSource === 'vpn-cert' && status.tlsFp && typeof status.tlsFp === 'object' ? status.tlsFp : null;
    if (fp) {
      out.fingerprint = fingerprintText(fp.sha256);
      out.cert = typeof fp.cert === 'string' && fp.cert ? fp.cert : null;
      out.validTo = typeof fp.validTo === 'string' ? fp.validTo : null;
      if (Number.isInteger(fp.port)) out.port = fp.port;
    }
    if (f.state === 'fallback' || f.state === 'no_cert') out.hint = f.state;
    else if (f.state === 'active') {
      if (f.tunnel === 'no_address' || f.tunnel === 'port_in_use') out.hint = 'tunnel_' + f.tunnel;
      else if (!out.fingerprint) out.hint = 'pending';
    } else if (f.state !== 'broker_off') out.hint = 'pending';
    return out;
  }

  /**
   * Status line of the broker: { key, tone } (gwe.mqtt.status.<key>); while the edge channel is down
   * and the server knows why (connection.reason), also `reason` with the tone of that reason.
   */
  function brokerStatus(settings, status, online, reason) {
    const s = settings || {};
    if (!s.mqttEnabled) return { key: 'off', tone: 'grey' };
    if (!s.edgeEnabled) return { key: 'waits_edge', tone: 'amber' };
    if (!online) return REASONS.indexOf(reason) >= 0 ? { key: 'offline', tone: STATE_TONE[reason], reason } : { key: 'offline', tone: 'grey' };
    if (!status) return { key: 'pending', tone: 'blue' };
    return status.running ? { key: 'running', tone: 'green' } : { key: 'stopped', tone: 'red' };
  }

  /** Account status: { key, tone } (gwe.mqtt.acc.<key>). */
  function accountStatus(account, status) {
    if (account.locked) return { key: 'locked', tone: 'grey' };
    const list = status && Array.isArray(status.accounts) ? status.accounts : [];
    const s = list.find((x) => x.user === account.username);
    // connected, but nothing on its allowed topics for a while (gateway topic check): it sends on blocked ones
    if (s && s.connected && s.topics === 'silent') return { key: 'silent', tone: 'amber', fix: true };
    if (s && s.connected) return { key: 'connected', tone: 'green' };
    // clients connected before the gateway watched the broker: this account may be one of them
    if (status && status.running && status.untracked > 0) return { key: 'unknown', tone: 'grey' };
    return { key: 'idle', tone: 'grey' };
  }

  /**
   * The connected clients under the broker's status (only while it runs): { list, more, untracked, needsUpdate }.
   * `needsUpdate`: clients connected, but the gateway sends no list yet (older gateway). null = nothing to show.
   */
  function clientsView(status) {
    if (!status || !status.running) return null;
    const n = Number(status.clients) || 0;
    const untracked = Number(status.untracked) || 0;
    const list = Array.isArray(status.clientList) ? status.clientList : null;
    if (!list) return n > 0 ? { list: [], more: 0, untracked: 0, needsUpdate: true } : null;
    if (!list.length && !untracked) return null;
    return { list, more: Math.max(0, n - untracked - list.length), untracked, needsUpdate: false };
  }

  /** "MQTT 3.1.1 · TLS" for a client of the list; only what the gateway reported. */
  function clientConnection(c, tlsLabel, plainLabel) {
    const parts = [];
    if (c && c.protocol) parts.push('MQTT ' + c.protocol);
    if (c && c.tls === true) parts.push(tlsLabel);
    else if (c && c.tls === false) parts.push(plainLabel);
    return parts.join(' · ');
  }

  // Tasmota publishes under %prefix%/%topic%/ (tele/…, stat/…, cmnd/…) unless told otherwise; the account
  // (template "Tasmota") may only tasmota/<user>/# — the same set-up as the smart home plugin's manual one
  const TASMOTA_FULL_TOPIC = 'tasmota/%topic%/%prefix%/';

  /** What to enter in the device for an account, or null: { kind, topic, fullTopic, command } (Tasmota console). */
  function deviceSetup(account) {
    const user = account && account.username;
    const acl = account && Array.isArray(account.acl) ? account.acl : [];
    if (!user || !acl.some((x) => x && x.topic === 'tasmota/' + user + '/#')) return null;
    return { kind: 'tasmota', topic: user, fullTopic: TASMOTA_FULL_TOPIC, command: 'Backlog Topic ' + user + '; FullTopic ' + TASMOTA_FULL_TOPIC };
  }

  // ─── Errors and the log ─────────────────────────────────

  const ERROR_CODES = ['not_found', 'plugin_not_found', 'account_not_found', 'not_assigned', 'no_edge', 'caps_mismatch',
    'unsigned_blocked', 'exists', 'limit', 'confirm_mismatch', 'invalid', 'unknown_capability', 'session_required', 'forbidden', 'network',
    // "Korrigieren" (the gateway sets the device's topics)
    'not_connected', 'device_auth_required', 'device_auth_failed', 'device_unsupported', 'device_unsupported_topic', 'device_unreachable',
    'device_error', 'gateway_offline', 'gateway_too_old', 'mqtt_off'];

  /** API error → i18n key (gwe.err.<code>). */
  function errorKey(code, status) {
    if (ERROR_CODES.indexOf(code) >= 0) return 'gwe.err.' + code;
    if (status === 403) return 'gwe.err.forbidden';
    return 'gwe.err.internal';
  }

  const LOG_FILTERS = [
    { id: 'all', kind: null }, { id: 'log', kind: 'log' }, { id: 'event', kind: 'event' }, { id: 'system', kind: 'system' },
  ];

  /** The label of a log line: kind, or the level for messages (Fehler/Warnung/Info). */
  function logLabel(entry) {
    if (entry.kind === 'event') return 'gwe.log.k.event';
    if (entry.kind === 'system') return entry.level === 'error' ? 'gwe.log.k.system_error' : 'gwe.log.k.system';
    return 'gwe.log.k.' + (entry.level === 'error' ? 'error' : entry.level === 'warn' ? 'warn' : 'info');
  }

  /** "1.49.0" newer than "1.44.0"? (x.y.z — enough for gateway releases) */
  function verNewer(x, y) {
    const v = (s) => String(s).split('.').map((n) => parseInt(n, 10) || 0);
    const a = v(x); const b = v(y);
    for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
    return false;
  }

  /**
   * The gateway updated itself, its edge container (compose service `edge`, same image) still runs the old one
   * (support.edgeOutdated from the server: heartbeat newer than the edge container's hello). The edge checks keep
   * going by the edge container — it refuses the package — but the cause is "Edge-Container veraltet", not
   * "Gateway zu alt", as long as the gateway itself has `min` (no min: any). Otherwise the gateway update comes first.
   */
  function edgeStale(support, min) {
    const sup = support || {};
    if (!sup.edgeOutdated || !sup.heartbeatVersion) return false;
    return !min || !verNewer(min, sup.heartbeatVersion);
  }

  /** The gateway's own version for a "Gateway zu alt" text: the heartbeat while the edge container lags behind. */
  function gatewayVersionOf(support) {
    const sup = support || {};
    return (sup.edgeOutdated ? sup.heartbeatVersion : sup.gatewayVersion) || null;
  }

  return {
    TABS, STATES, REASONS, reasonDoc, reasonTopic, parseHash, hashFor, pluginState, boundaryState, pluginControl, summary, capabilityRows, capabilityKeys, needsMqtt,
    memoryHint, ramLabel, EDGE_BASE_MB, PER_PLUGIN_MB,
    ACCOUNTS_MAX, TOPICS_MAX, USER_RE, ACCESS, TEMPLATES, template, usernameProblem, topicOk, plannedTopics, accountBody,
    topicPrefix, brokerAddress, fingerprintText, tlsView, vpnCertView, fpPortView, brokerStatus, accountStatus, clientsView, clientConnection, deviceSetup, TASMOTA_FULL_TOPIC, errorKey, LOG_FILTERS, logLabel, mdnsName, nativeGateway,
    verNewer, edgeStale, gatewayVersionOf,
  };
});
