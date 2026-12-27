'use strict';

// KI-Assistent: every tool against rows filled to the brim — every column of
// every table it reads gets a canary, telemetry and services carry more fields
// than any of them needs. Only the listed fields may come out, no canary of a
// secret, an address or a field nobody chose (docs/feature-ki-assistent.md
// "Werkzeugverzeichnis"). And: no tool changes anything.

process.env.GC_DEFAULT_LANGUAGE = 'de';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setup, teardown } = require('./helpers/setup');

const AREAS = { gateways: true, homenet: true, domains: true, messages: true, people: true };
let db, tools, gw, gw2, uid, context;
let canaries = 0;

const columns = (t) => db.prepare(`PRAGMA table_info(${t})`).all();
/** Insert a row in which every column that is not given holds a canary (text) or a number that stands out. */
function fill(table, given) {
  const row = { ...given };
  for (const c of columns(table)) {
    if (c.name in row || c.name === 'id' || c.name.endsWith('_id') || c.name.endsWith('_json')) continue;
    row[c.name] = /INT|REAL/i.test(c.type) ? (c.dflt_value != null && c.dflt_value !== 'NULL' ? Number(String(c.dflt_value).replace(/'/g, '')) || 0 : null) : `CANARY-${table}-${c.name}-${++canaries}`;
    if (row[c.name] === null && c.notnull) row[c.name] = 0;
  }
  const keys = Object.keys(row);
  return Number(db.prepare(`INSERT INTO ${table} (${keys.map((k) => `"${k}"`).join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...keys.map((k) => row[k])).lastInsertRowid);
}

const SECRETS = ['CANARY', 'PRIVKEY', '198.51.100', '203.0.113', '192.168.77', '10.8.0.', 'aa:bb:cc', '00:15:8d', '2001:db8', 'geheim', 'gc_', 'BEGIN '];
/** The real context with a redactor of its own; what it replaced is put back for reading. */
function makeContext(areas = AREAS, lang = 'de', opts = {}) {
  const { Redactor } = require('../src/services/assistant/redact');
  const redactor = new Redactor(null, opts);
  return Object.assign(require('../src/services/assistant/tools/context')(redactor, { lang, areas }), { redactor });
}
async function run(name, args = {}, areas = AREAS) {
  context = makeContext(areas);
  const r = await tools.run(name, args, context);
  r.sent = context.redactor.message({ role: 'tool', results: [{ ...r, id: 'x', name }] }).results[0].text;
  r.text = context.redactor.restore(r.sent);
  assert.ok(!/Kim|Muster|cloud\.example/i.test(r.sent), r.sent);
  for (const s of SECRETS) assert.ok(!r.text.toLowerCase().includes(s.toLowerCase()), `${name}: ${s} in\n${r.text}`);
  return r;
}
/** The labels ("Name:") a result uses. */
const labels = (text) => [...new Set([...text.matchAll(/^\s*(?:- )?([^\s:][^:\n]{0,60}):(?: |$)/gm)].map((m) => m[1]))].sort();

const iso = (ms) => new Date(ms).toISOString();
const TEL = {
  gateway_version: '1.68.0', capabilities: ['platform-check', 'dhcp', 'dhcp-ha', 'failover-uplink', 'radio', 'radio-diag', 'house-failover', 'dns-filter', 'dns'], runtime: 'native', lan_ip: '192.168.77.9', default_gateway_ip: '192.168.77.1', hostname: 'CANARY-tel-host',
  hardware: { platform: 'rpi-image', serial: 'CANARY-serial' }, secretField: 'CANARY-tel',
  platformCheck: { failoverUplink: { ok: true, extra: 'CANARY' }, routing: { ok: false, reason: 'no_nat', detail: 'CANARY' }, vip: { ok: true }, dhcp: { ok: true, kea: true }, address: { ok: true, mode: 'static', ip: '192.168.77.9' }, dhcpHa: { ok: null, reason: 'boese CANARY' },
    dhcpServers: { ok: true, count: 1, servers: [{ router: false, vendor: 'CANARY-vendor', ip: '192.168.77.66' }] } },
  features: { radio: { stack: 'deconz', zigbee: { state: 'running', diag: { score: 64 } } } },
  platformCheckRun: { at: Date.now() - 60000, trigger: 'start' },
  dhcp: { service: 'ready', mode: 'on', state: 'running', reason: null, foreign: { seen: true, alarm: true, servers: [{ ip: '192.168.77.66', router: false }] }, leases: { active: 3, list: ['CANARY'] }, address: { ok: true, mode: 'static' } },
  uplink: { enabled: true, state: 'standby', active: 'lan', backup: { state: 'ok', lastTestAt: Date.now() - 1000, lastTestOk: true, router: '192.168.77.2' }, bytes: { gwToday: 1 }, exhausted: false },
};
const DIAG = {
  at: iso(Date.now()), stack: 'deconz', score: 64,
  findings: [{ id: 'f1', code: 'router_nightly', severity: 'bad', devices: ['00:15:8d:00:01:02:03:04'], params: { days: 9, from: '23:00', to: '06:00', secret: 'CANARY', name: 'CANARY' } }, { id: 'f2', code: 'wifi_overlap', severity: 'warn', devices: [], params: { wifi: 6, zigbee: 15, best: 25, ssid: 'CANARY' } },
    { id: 'f3', code: 'neuer_code', severity: 'info', devices: [] }],
  devices: [{ mac: '00:15:8d:00:01:02:03:04', name: 'Deckenlampe Flur', model: 'CANARY-model', kind: 'router', power: 'mains', lastSeen: iso(Date.now()), reachable: false, state: 'bad', reasons: ['router_nightly'], history: '0101', parent: '00:15:8d:00:01:02:03:05' },
    { mac: '00:15:8d:00:01:02:03:05', name: 'CANARY-ok-device', kind: 'end', state: 'ok', reachable: true }],
  host: { usb3: [{ name: 'CANARY-usb' }], firmware: '0x26720700' }, channel: { current: 15, best: 25, allowed: [11, 15, 20, 25] },
  wifi: { at: iso(Date.now()), iface: 'canary0', perChannel: [{ ch: 6, count: 4, strongest: -40 }], networks: [{ ssid: 'CANARY-wifi', ch: 6 }] }, restarts: { count7d: 2, last: iso(Date.now()), lastReason: 'exit' }, running: true,
};
const asked = [];

before(async () => {
  await setup();
  db = require('../src/db/connection').getDb();
  tools = require('../src/services/assistant/tools');
  db.pragma('foreign_keys = OFF');
  uid = db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id;
  db.prepare("UPDATE users SET display_name = 'Kim Muster', email = 'CANARY@example.com' WHERE id = ?").run(uid);
  const now = Date.now();
  const health = JSON.stringify({ http_proxy_healthy: true, api_healthy: true, dns_resolve_ok: true, wg_handshake_age_s: 5, telemetry: TEL });
  gw = fill('peers', { name: 'Zuhause', public_key: 'PRIVKEY1', allowed_ips: '10.8.0.9/32', peer_type: 'gateway', enabled: 1, user_id: null, client_version: null, expires_at: null, latest_handshake: 0 });
  gw2 = fill('peers', { name: 'Werkstatt', public_key: 'PRIVKEY2', allowed_ips: '10.8.0.10/32', peer_type: 'gateway', enabled: 1, user_id: null, client_version: null, expires_at: null, latest_handshake: 0 });
  for (const id of [gw, gw2]) fill('gateway_meta', { peer_id: id, api_port: 9876, last_seen_at: now, last_health: health, alive: id === gw ? 1 : 0, went_down_at: id === gw ? null : now - 60000, created_at: now, platform: 'rpi', kind: 'home', transport: 'tunnel', update_request_id: null, update_requested_at: null, update_target_version: null, setup_extras: null, cert_not_after: null });
  fill('peers', { name: 'Laptop', public_key: 'PRIVKEY3', allowed_ips: '10.8.0.20/32', endpoint: '198.51.100.24:51820', peer_type: 'regular', enabled: 1, user_id: uid, client_version: '1.0.0', client_product: 'pro', update_channel: null, expires_at: null, latest_handshake: Math.floor(now / 1000) - 90000 });
  fill('routes', { domain: 'cloud.example.com', route_type: 'http', enabled: 1, https_enabled: 1, target_kind: 'gateway', target_peer_id: gw, target_lan_host: '192.168.77.50', target_lan_port: 443, target_port: 443, monitoring_enabled: 0, l4_listen_port: null, custom_headers: '{"X-Key":"geheim"}', paths: null, managed_spec: null, managed_by: null, external_ref: null,
    basic_auth_user: 'CANARY-user', basic_auth_password_hash: 'CANARY-hash', label: 'CANARY-label' });
  db.prepare("INSERT INTO tls_status (host, state, last_error_code, last_error, last_attempt_at, not_after, attempts) VALUES ('cloud.example.com', 'failed', 'dns', 'CANARY 198.51.100.1', ?, ?, 3)").run(iso(now), iso(now + 9 * 86400000));
  db.prepare("INSERT INTO activity_log (event_type, message, details, source, ip_address, severity) VALUES ('peer_created', 'Peer \"Laptop\" created from 198.51.100.7 / aa:bb:cc:dd:ee:ff password=geheim', '{\"x\":\"CANARY\"}', 'admin', '198.51.100.7', 'warning')").run();
  const peer = db.prepare("SELECT id FROM peers WHERE name = 'Laptop'").get().id;
  for (const [type, d, m] of [['gateway_down', { peerId: gw }, 'CANARY-a'], ['peer_connected', { peerId: peer }, 'CANARY-b'], ['route_down', { routeId: 1, domain: 'CANARY.example' }, 'CANARY-c'], ['ganz_neu', { peerId: gw, text: 'CANARY' }, 'CANARY-d']]) {
    db.prepare("INSERT INTO activity_log (event_type, message, details, source, severity) VALUES (?, ?, ?, 'system', 'error')").run(type, m, JSON.stringify(d));
  }
  for (const n of [{ event_id: 'zigbee_device', event_type: 'zigbee_router_nightly', topic: 'radio', source: 'system', title: 'CANARY-title', body: 'CANARY-body', collapse_key: `zigbee-nightly:${gw}` },
    { event_id: 'plugin:gatecontrol-mail:new', event_type: 'plugin_notice', topic: 'plugin:gatecontrol-mail:new', source: 'plugin:gatecontrol-mail', title: 'CANARY-mail', body: 'CANARY' },
    { event_id: 'manual', event_type: null, topic: 'admin_notice', source: `manual:${uid}`, title: 'CANARY-manual', body: 'CANARY' }]) fill('notifications', { ...n, priority: 'normal', count: 2, silent: 0, created_at: iso(now), data: '{"facts":"CANARY"}', target: '{"type":"CANARY"}', meta: '{"x":"CANARY"}' });
  db.prepare("INSERT INTO gateway_features (peer_id, settings) VALUES (?, ?)").run(gw, JSON.stringify({ uplink: { enabled: true, router: '192.168.77.2', address: '192.168.77.3' }, radio: { zigbee: true } }));
  db.pragma('foreign_keys = ON');
  // the management API of the gateway: what it gets asked, a diagnosis with everything in it
  const gateways = require('../src/services/gateways');
  gateways.mgmtCall = async (id, path, body) => { asked.push([id, path, body]); return { status: 200, body: { diag: DIAG } }; };
});
after(() => teardown());

const COUNTS = () => Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('sessions')").all().map((t) => [t.name, JSON.stringify(db.prepare(`SELECT * FROM "${t.name}"`).all())]));

describe('field selection', () => {
  it('gateways_list', async () => {
    const r = await run('gateways_list');
    assert.deepEqual(labels(r.text), ['Gateways', 'Gerätetyp', 'Letzter Kontakt', 'Name', 'Nummer', 'Version', 'Zustand']);
    assert.match(r.text, /Name: Zuhause[\s\S]*Version: 1\.68\.0[\s\S]*Gerätetyp: Raspberry Pi/);
  });

  it('gateway_selftest', async () => {
    const r = await run('gateway_selftest', { gateway: gw });
    assert.deepEqual(labels(r.text), ['Andere DHCP-Server gefunden', 'Ergebnis', 'Gateway', 'Grund', 'Kann den Selbsttest', 'Prüfung', 'Prüfungen', 'Zuletzt geprüft']);
    assert.match(r.text, /Weiterleiten ins Internet\s+Ergebnis: geht nicht\s+Grund: Die NAT-Tabelle fehlt/);
    assert.match(r.text, /Andere DHCP-Server gefunden: ja/);
    await assert.rejects(run('gateway_selftest'), (e) => e.code === 'not_found' && /Werkstatt/.test(e.message));
  });

  it('zigbee_diagnosis: from what the server has, asks no gateway; says so when there is nothing', async () => {
    const diag = require('../src/services/zigbeeDiag');
    await assert.rejects(run('zigbee_diagnosis', { gateway: gw }), (e) => e.code === 'unavailable' && /noch keinen gespeicherten Stand/.test(e.message));
    assert.equal(asked.length, 0);
    // the 15-minute poll of the server, as it runs anyway
    diag._lastPoll.clear();
    assert.equal(await diag.pollOne({ id: gw, name: 'Zuhause', last_health: JSON.stringify({ telemetry: TEL }) }, Date.now()), true);
    const n = asked.length;
    const notes = db.prepare('SELECT COUNT(*) AS n FROM notifications').get().n;
    const r = await run('zigbee_diagnosis', { gateway: gw });
    assert.equal(asked.length, n, 'no request to the gateway');
    assert.deepEqual(labels(r.text), ['Alter in Minuten', 'Art', 'Auffällige Geräte', 'Befund', 'Befunde', 'Beschreibung', 'Empfehlung', 'Empfohlener Kanal', 'Erreichbar', 'Gateway', 'Gerät', 'Geräte', 'Kanal', 'Neustarts in 7 Tagen', 'Note', 'Schwere', 'Stand', 'Strom', 'Zigbee läuft', 'Zuletzt gesehen']);
    assert.match(r.text, /Note: 64 von 100 \(mäßig\)/);
    assert.match(r.text, /Alter in Minuten: 0/);
    assert.match(r.text, /seit 9 Tagen jeden Tag ab etwa 23:00 bis etwa 06:00/);
    assert.match(r.text, /WLAN auf Kanal 6 überdeckt Zigbee-Kanal 15/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notifications').get().n, notes);
  });

  it('dhcp_and_backup_line', async () => {
    const r = await run('dhcp_and_backup_line', { gateway: gw });
    for (const l of labels(r.text)) assert.ok(['Gateway', 'Adressvergabe (DHCP)', 'Stufe', 'Zustand', 'Problem', 'Fremder DHCP-Server stört', 'Bereit', 'Es fehlt noch', 'Einstellungen unvollständig', 'DNS-Filter auf dem Gateway an', 'Gateways im selben Heimnetz', 'Ausfallschutz', 'eingerichtet', 'möglich mit', 'Notleitung',
      'eingeschaltet', 'Gateway kann es', 'Internet läuft über', 'Grund', 'Letzter Test', 'Letzter Test bestanden', 'Datenvolumen aufgebraucht', 'Anschluss schwankt', 'Haus-Failover'].includes(l), l);
    assert.match(r.text, /Notleitung: bereit/);
    assert.match(r.text, /Fremder DHCP-Server stört: ja/);
  });

  it('dns_filter_status', async () => {
    const r = await run('dns_filter_status');
    assert.deepEqual(labels(r.text), ['Anfragen heute', 'Gateway', 'Heimnetz', 'Profile', 'Störung', 'VPN-Geräte', 'Zustand', 'an', 'davon blockiert', 'pausiert', 'verfügbar']);
  });

  it('vpn_devices', async () => {
    const r = await run('vpn_devices');
    assert.deepEqual(labels(r.text), ['App-Version', 'Besitzer', 'Gerät', 'Geräte', 'Letzter Kontakt', 'Zustand', 'eingeschaltet']);
    assert.match(r.text, /Gerät: Laptop\s+Besitzer: Kim Muster\s+eingeschaltet: ja\s+Zustand: getrennt/);
    assert.match((await run('vpn_devices', { filter: 'niemand-so' })).text, /ohne filter erneut abfragen/);
    // a name cannot be tested, a placeholder that was handed out can be found
    assert.match((await run('vpn_devices', { filter: 'kim' })).text, /ohne filter erneut abfragen/);
    const ctx = makeContext();
    await tools.run('vpn_devices', {}, ctx);
    assert.match((await tools.run('vpn_devices', { filter: '[Person-1]' }, ctx)).text, /Gerät: Laptop/);
    assert.match((await tools.run('routes_and_certificates', { filter: 'cloud' }, ctx)).text, /Weiterleitungen: Mit diesem Filter nichts gefunden/);
  });

  it('routes_and_certificates', async () => {
    const r = await run('routes_and_certificates');
    assert.deepEqual(labels(r.text).filter((l) => l !== 'Letzter Versuch'), ['Art', 'Domain', 'Fehler', 'Gültig bis', 'Tage übrig', 'Weiterleitungen', 'Zertifikate', 'Ziel', 'Zustand', 'an']);
    assert.match(r.text, /Domain: cloud\.example\.com[\s\S]*Ziel: Gateway Zuhause/);
    assert.match(r.text, /Zustand: gescheitert[\s\S]*Fehler: DNS-Prüfung fehlgeschlagen/);
  });

  it('current_problems', async () => {
    const r = await run('current_problems');
    for (const l of labels(r.text)) assert.ok(['Stand', 'Probleme', 'Problem', 'Schwere', 'Seit', 'Gateway', 'betroffene Weiterleitungen', 'Domain', 'Grund', 'Tage übrig', 'Fehlerhafte Version'].includes(l), l);
    assert.match(r.text, /Problem: Zertifikat gescheitert[\s\S]*Domain: cloud\.example\.com/);
  });

  it('notifications_recent: never a title or a text', async () => {
    const r = await run('notifications_recent');
    assert.deepEqual(labels(r.text), ['Anzahl', 'Art', 'Dringlichkeit', 'Gateway', 'Mitteilungen', 'Thema', 'Zeit', 'Zeitraum']);
    assert.match(r.text, /Art: Router täglich zur gleichen Zeit weg[\s\S]*Gateway: Zuhause/);
    assert.match(r.text, /Mitteilung eines Plugins/);
    assert.match(r.text, /Nachricht eines Administrators/);
    assert.equal((await run('notifications_recent', { topic: 'radio', days: 14 })).text.match(/Thema: Zigbee-Funk/g).length, 2, 'the made-up one and that of the poll above');
    assert.ok(!(await run('notifications_recent', {}, { ...AREAS, gateways: false })).text.includes('Zuhause'));
  });

  it('activity_and_errors: types, times and numbers; objects by their number, only in areas that are on', async () => {
    const r = await run('activity_and_errors');
    for (const l of labels(r.text)) assert.ok(['Zeitraum', 'Aktivitäten', 'Zuletzt', 'Art', 'Schwere', 'Anzahl', 'Zuerst', 'Gateway', 'Gerät', 'Domain', 'Weitere Arten', 'Gehäufte Fehler im Serverprotokoll', 'Fehler'].includes(l), l);
    assert.match(r.text, /Art: Gateway ist offline[\s\S]{0,120}Gateway: Zuhause/);
    assert.match(r.text, /Gerät: Laptop/);
    const off = await run('activity_and_errors', {}, { ...AREAS, people: false, gateways: false, domains: false });
    assert.ok(!/Laptop|Zuhause|example\.com/.test(off.text), off.text);
  });

  it('plugins_status', async () => {
    const plugins = require('../src/services/plugins');
    const real = plugins.list;
    plugins.list = () => [{ id: 'x', name: 'Beispiel', version: '1.2.3', status: 'blocked', reason: 'license', notices: [{ id: 'n', title: 'Neue Datei holen', text: 'CANARY', gateways: [{ name: 'CANARY' }] }], permissions: 'CANARY', settingsCount: 7, license: { key: 'CANARY' }, publisher: 'CANARY', description: 'CANARY', process: { pid: 'CANARY' } }];
    try {
      const r = await run('plugins_status');
      assert.deepEqual(labels(r.text), ['Grund', 'Name', 'Noch zu tun', 'Plugins', 'Version', 'Zustand']);
    } finally { plugins.list = real; }
  });

  it('versions_and_updates', async () => {
    const updates = require('../src/services/dashboardUpdates');
    const real = updates.summary;
    const f = { state: 'update', checked_at: iso(Date.now()), check_failed: false, error: 'CANARY' };
    updates.summary = () => ({ server: { ...f, running_version: '1.0.0', latest_version: '1.1.0', release_url: 'CANARY', auto: { mode: 'auto', status: 'CANARY' } }, plugins: { ...f, installed: 1, updates: [{ id: 'CANARY', name: 'Beispiel', from: '1.0.0', to: '1.1.0' }] },
      gateways: { ...f, latest_version: '1.69.0', items: [{ id: 'CANARY', name: 'Zuhause', version: '1.68.0', update_available: true }] }, apps: { ...f, total: 2, outdated: 1, products: [{ product: 'pro', channel: 'stable', latest_version: '2.0.0', total: 2, outdated: 1, versions: ['CANARY'] }] } });
    try {
      const r = await run('versions_and_updates');
      assert.deepEqual(labels(r.text), ['App', 'Apps', 'Automatische Updates', 'Gateways', 'Geräte', 'Installiert', 'Kanal', 'Name', 'Plugins', 'Server', 'Stand', 'Update verfügbar', 'Updates', 'Verfügbar', 'Zuletzt geprüft', 'auf', 'veraltet', 'von']);
    } finally { updates.summary = real; }
  });

  it('handbook_search and handbook_read', async () => {
    const hits = await tools.run('handbook_search', { query: 'Zigbee Kanal' }, makeContext({}));
    assert.deepEqual([...new Set(labels(hits.text).filter((l) => ['book', 'section', 'Titel', 'Kapitel', 'Auszug', 'Treffer'].includes(l)))].length, 6);
    const r = await tools.run('handbook_read', { book: 'guide', section: '05.zigbee-diagnose' }, makeContext({}));
    assert.match(r.text, /^Kapitel: 5\. Funktionen/);
    assert.deepEqual(r.sources[0].handbook, { book: 'guide', section: '05.zigbee-diagnose' });
    await assert.rejects(tools.run('handbook_read', { book: 'guide', section: '../../../package.json' }, makeContext({})), (e) => e.code === 'not_found');
  });
});

describe('only reading', () => {
  it('every tool leaves every table as it was', async () => {
    const before = COUNTS();
    const n = asked.length;
    // any connection at all is an error: the only address the assistant talks to is the provider
    const { Socket } = require('node:net');
    const connect = Socket.prototype.connect;
    const opened = [];
    Socket.prototype.connect = function spy(...a) { opened.push(a[0]); return connect.apply(this, a); };
    try { for (const t of tools.TOOLS.values()) {
      const args = { handbook_search: { query: 'x y' }, handbook_read: { book: 'guide', section: '05.zigbee-diagnose' } }[t.name] || (t.input.properties.gateway ? { gateway: gw } : {});
      await tools.run(t.name, args, makeContext());
    }
    } finally { Socket.prototype.connect = connect; }
    assert.deepEqual(opened, []);
    assert.deepEqual(COUNTS(), before);
    assert.equal(asked.length, n, 'and asks no gateway');
  });
});

describe('only values are replaced, never the public text around them', () => {
  const argsOf = (t) => ({ handbook_search: { query: 'Zigbee Kanal' }, handbook_read: { book: 'guide', section: '05.zigbee-diagnose' } }[t.name] || (t.input.properties.gateway ? { gateway: gw } : {}));
  const isValue = (w) => /zuhause|werkstatt|laptop|deckenlampe|flur/i.test(w) || ['zuhause', 'werkstatt', 'laptop', 'deckenlampe', 'flur', 'cloud.example.com'].some((v) => v.includes(w.toLowerCase())); // in the values of this test
  async function everything(known, replaceDeviceNames) {
    const ctx = makeContext({ ...AREAS, people: true }, 'de', { known, replaceDeviceNames });
    const out = {};
    for (const t of tools.TOOLS.values()) out[t.name] = ctx.redactor.message({ role: 'tool', results: [{ ...await tools.run(t.name, argsOf(t), ctx), id: 'x', name: t.name }] }).results[0].text.replace(/\d+/g, '0');
    return out;
  }

  it('accounts and devices called like every word of the results change nothing (14 tools)', async () => {
    const base = { users: [{ id: uid, username: 'qqxx', display_name: 'Qqxx Zzyy' }], domains: ['cloud.example.com'], devices: [] };
    for (const devices of [false, true]) {
      const plain = await everything(base, devices);
      assert.equal(Object.keys(plain).length, 14);
      const words = [...new Set(Object.values(plain).join(' ').replace(/\[[^\]]*\]/g, ' ').match(/[\p{L}]{2,}/gu))].filter((w) => !isValue(w));
      assert.ok(words.length > 300 && words.includes('ja') && words.includes('Router') && words.includes('Gerät'), String(words.length));
      const users = [...base.users, ...words.map((w, i) => ({ id: 1000 + i, username: `konto${i}qq`, display_name: w }))];
      const got = await everything({ ...base, users, devices: devices ? words : [] }, devices);
      for (const [name, text] of Object.entries(plain)) assert.equal(got[name], text, name);
    }
  });

  it('names and notices of a plugin come from its package: the same for all', async () => {
    const registry = require('../src/services/plugins');
    const real = registry.list;
    registry.list = () => [{ id: 'x', name: 'Kalender', version: '1.2.0', status: 'running', signature: 'trusted', notices: [{ title: 'Kalender kurz neu starten' }] }];
    try {
      const ctx = makeContext(AREAS, 'de', { known: { users: [{ id: 5, username: 'k', display_name: 'Kurz Kalender' }], domains: [], devices: [] } });
      const r = await tools.run('plugins_status', {}, ctx);
      assert.match(ctx.redactor.show(r.text), /Name: Kalender[\s\S]*Kalender kurz neu starten/);
    } finally { registry.list = real; }
  });
});

describe('the package of a plugin is public only when it is signed', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const KEY = 'gc_abcdef0123456789';
  const PRIVATE = ['Kim', 'Muster', '198.51.100.7', 'kim@example.com', 'hunterlos', KEY, 'cloud.example.com'];
  const NAME = `Kims Werkzeug kim@example.com 198.51.100.7 ${KEY}`;
  const BOOK = `# Werkzeug von Kim Muster\n\n## Einrichten bei Kim\n\nDas Qwirzomat steht bei Kim Muster unter 198.51.100.7 und cloud.example.com.\nPasswort: hunterlos\nSchreib an kim@example.com. Schlüssel ${KEY} benutzen.\n`;
  const manifest = (id, name) => ({ id, name: { de: name, en: name }, version: '1.0.0', publisher: 'x', permissions: {}, ui: { pages: [], settings: [] }, license: {}, handbook: { de: 'H.md', en: 'H.md' },
    setupNotices: [{ id: 'n1', since: '1.0.0', title: { de: `Bei ${name} anrufen`, en: 'x' }, text: { de: 'x', en: 'x' } }] });
  const registry = () => require('../src/services/plugins/registry');
  function install(id, name, book, signature) {
    const { codeDir } = require('../src/services/plugins/constants');
    const dir = codeDir(id, '1.0.0');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'H.md'), book);
    registry().upsert({ manifest: manifest(id, name), signature: signature || 'none', enabled: true });
    if (signature === undefined) db.prepare("UPDATE plugins SET signature = 'irgendwas' WHERE id = ?").run(id);
  }
  const remove = (id) => db.prepare('DELETE FROM plugins WHERE id = ?').run(id);
  const wire = async (name, args, ctx) => ctx.redactor.message({ role: 'tool', results: [{ ...await tools.run(name, args, ctx), id: 'x', name }] }).results[0].text;
  const clean = (t) => { for (const w of PRIVATE) assert.ok(!t.toLowerCase().includes(w.toLowerCase()), `${w} in\n${t}`); };

  for (const signature of ['none', 'untrusted', undefined]) it(`signature ${signature || 'unknown'}: name, notices, handbook and ids are replaced`, async () => {
    install('kim-tool', NAME, BOOK, signature);
    const updates = require('../src/services/dashboardUpdates');
    const real = updates.summary;
    updates.summary = (o) => ({ ...real(o), plugins: { state: 'update', installed: 1, updates: [{ id: 'kim-tool', name: NAME, from: '1.0.0-kim', to: '1.1.0' }], checked_at: null, check_failed: false } });
    try {
      const ctx = makeContext();
      const found = await wire('handbook_search', { query: 'Qwirzomat' }, ctx);
      clean(found);
      const [, book, section] = /book: (\S+)\n\s*section: (\S+)/.exec(found);
      assert.match(book, /^buch-\d+$/);
      const text = await wire('handbook_read', { book, section }, ctx);
      assert.match(text, /Das Qwirzomat steht bei \[Person-\d+\] unter \[Adresse-extern-\d+\]/);
      assert.match(text, /Passwort: \[entfernt\]/);
      clean(text);
      for (const t of ['plugins_status', 'versions_and_updates', 'notifications_recent']) clean(await wire(t, {}, ctx));
      assert.match(await wire('plugins_status', {}, ctx), /Name: \[Person-\d+\]s Werkzeug/);
      // neither the search nor the id tests a name or a password
      for (const query of ['hunterlos', 'Muster 198']) assert.ok(!/Qwirz|buch-/.test(await wire('handbook_search', { query }, ctx)), query);
      await assert.rejects(tools.run('handbook_read', { book: 'plugin:kim-tool', section: 'h.einrichten-bei-kim' }, ctx), (e) => e.code === 'not_found');
    } finally { updates.summary = real; remove('kim-tool'); }
  });

  it('a notice names an unsigned plugin without the person in its id', async () => {
    install('kim-tool', 'x', BOOK, 'none');
    const id = db.prepare("INSERT INTO notifications (event_id, event_type, topic, source, priority, title, body, created_at) VALUES ('plugin:kim-tool:neu', 'plugin_notice', 'plugin:kim-tool:neu', 'plugin:kim-tool', 'normal', 'CANARY', 'CANARY', ?)").run(iso(Date.now())).lastInsertRowid;
    try {
      const t = await wire('notifications_recent', {}, makeContext());
      clean(t);
      assert.match(t, /Mitteilung eines Plugins/);
      assert.ok(!t.includes('tool\n') && !t.includes('[Person'), t);
      db.prepare("UPDATE plugins SET signature = 'trusted' WHERE id = 'kim-tool'").run();
      assert.match(await wire('notifications_recent', {}, makeContext()), /Mitteilung des Plugins kim-tool/, 'signed: the id is public');
    } finally { db.prepare('DELETE FROM notifications WHERE id = ?').run(id); remove('kim-tool'); }
  });

  it('signed: unchanged, whatever the accounts are called; only the shape of a key goes', async () => {
    const text = 'Das Qwirzomat ist kurz an, Beispiel 192.0.2.10 und nas.example.com.';
    install('beispiel-tool', 'Kurz Werkzeug', `# Kurz Werkzeug\n\n## Kurz einrichten\n\n${text}\nBeispiel ${KEY}\n`, 'trusted');
    try {
      const ctx = makeContext(AREAS, 'de', { known: { users: [{ id: 7, username: 'k', display_name: 'An Kurz' }], domains: ['nas.example.com'], devices: [] } });
      const found = await wire('handbook_search', { query: 'Qwirzomat' }, ctx);
      assert.match(found, /book: plugin:beispiel-tool\n\s*section: h\.kurz-einrichten\n\s*Titel: Kurz einrichten/);
      const got = await wire('handbook_read', { book: 'plugin:beispiel-tool', section: 'h.kurz-einrichten' }, ctx);
      assert.ok(got.includes(`${text}\nBeispiel [entfernt]`), got);
      assert.match(await wire('plugins_status', {}, ctx), /Name: Kurz Werkzeug[\s\S]*Bei Kurz Werkzeug anrufen/);
    } finally { remove('beispiel-tool'); }
  });
});

describe('fields', () => {
  it('a version has two or three numbers and no room for words or an address', async () => {
    const { version } = require('../src/services/assistant/tools/common');
    for (const v of ['1.68', '1.68.0', '1.360.0-rc.1', '2.0.0-beta2', '2.0.0-dev']) assert.equal(version(v), v);
    for (const v of ['198.51.100.7', '2.28.1.0', '1.0.0-kim', '1.0.0-rc.kim', '1.0.0+hunter2', '1.0.0-rc.198.51.100.7', 'kim', 5, null]) assert.equal(version(v), null, String(v));
    const before = db.prepare('SELECT last_health FROM gateway_meta WHERE peer_id = ?').get(gw).last_health;
    db.prepare('UPDATE gateway_meta SET last_health = ? WHERE peer_id = ?').run(before.replace('1.68.0', '198.51.100.7'), gw);
    try { assert.ok(!(await run('gateways_list')).sent.includes('198.51')); } finally { db.prepare('UPDATE gateway_meta SET last_health = ? WHERE peer_id = ?').run(before, gw); }
    assert.ok(!makeContext().redactor.text('Version 2.28.1.0').includes('2.28.1.0'));
  });

  it('a cause from the fixed list is passed on for listed events, nothing else of the text', async () => {
    const add = (type, m, d) => db.prepare("INSERT INTO activity_log (event_type, message, details, source, severity) VALUES (?, ?, ?, 'system', 'error')").run(type, m, JSON.stringify(d || {}));
    add('autobackup_failed', 'CANARY ENOSPC: no space left on CANARY-disk');
    add('route_down', 'CANARY', { routeId: 1, error: 'connect ECONNREFUSED 198.51.100.7:443' });
    add('plugin_notice', 'CANARY ETIMEDOUT');
    add('storage_target_unreachable', 'CANARY EGEHEIM MYETIMEDOUTX');
    const r = await run('activity_and_errors');
    assert.match(r.text, /Fehlerkennung: ENOSPC/);
    assert.match(r.text, /Fehlerkennung: ECONNREFUSED/);
    assert.ok(!/ETIMEDOUT|EGEHEIM|198\.51/.test(r.text), r.text);
  });

  it('every listed event has words in both languages', () => {
    const { EVENTS } = require('../src/services/assistant/tools/events');
    for (const lang of ['de', 'en']) { const t = require(`../src/i18n/${lang}.json`); for (const e of Object.keys(EVENTS)) assert.ok(t[`push.type.${e}`] || t[`assistant.event.${e}`], `${lang} ${e}`); }
  });
});
