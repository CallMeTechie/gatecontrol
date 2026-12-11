'use strict';

// „Was dieses Gateway kann“ (docs/feature-platform-check.md): the pure rules of the cards (public/js/
// gateway-platform-kit.js) — rows with reason, remedy (platform first) and hints, the greyed later rows, "who
// hands out addresses today", the run line, the overview — and that every i18n key they can produce exists in
// German and English, as does the handbook topic.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const K = require('../public/js/gateway-platform-kit');
const de = require('../src/i18n/de.json');
const en = require('../src/i18n/en.json');
const platform = require('../src/services/gatewayPlatform');

const view = (o = {}) => ({
  capable: true, supported: true, minGateway: '1.55.0',
  gateway: { platform: 'synology' },
  checks: {
    failoverUplink: { status: 'ok', reason: null, hints: [], counter: 'iptables' },
    routing: { status: 'ok', reason: null, hints: ['forward_policy_drop'], backend: 'legacy' },
    vip: { status: 'ok', reason: null, hints: ['unicast_only'], multicast: false },
    dhcp: { status: 'no', reason: 'port_busy', hints: ['kea_later'], kea: false },
  },
  dhcpServers: { status: 'ok', reason: null, hints: [], servers: [{ router: true, vendor: null }], count: 1 },
  run: { at: 1700000000000, durationMs: 4200, running: false, pending: false },
  home: { size: 1 },
  ...o,
});

describe('gateway platform kit', () => {
  it('address (step 3): fixed address ok / per DHCP with the remedy of the platform; own Kea on port 67', () => {
    const v = view();
    v.gateway = { platform: 'synology' };
    v.checks.address = { status: 'no', reason: 'dhcp_client', hints: [], mode: 'dhcp_client', evidence: ['client_port'] };
    v.checks.dhcp = { status: 'ok', reason: null, hints: ['own_kea'], kea: true, port67: 'own' };
    const r = K.rows(v);
    const a = r.find((x) => x.id === 'address');
    assert.equal(a.reasonKey, 'gpc.reason.dhcp_client');
    assert.deepEqual(a.fixKeys, ['gpc.fix.dhcp_client.synology', 'gpc.fix.dhcp_client']);
    assert.equal(r.find((x) => x.id === 'dhcp').okKey, 'gpc.ok.dhcp_own');
    v.checks.address = { status: 'ok', reason: null, hints: [], mode: 'static', evidence: ['permanent'] };
    assert.equal(K.rows(v).find((x) => x.id === 'address').okKey, 'gpc.ok.address');
  });

  it('rows: status, ok text, reason, remedy for the platform first, hints, the note for one gateway', () => {
    const r = K.rows(view());
    assert.deepEqual(r.map((x) => x.id), ['failoverUplink', 'routing', 'vip', 'dhcp', 'address', 'dhcpHa']);
    assert.equal(r[1].okKey, 'gpc.ok.routing_legacy');
    assert.equal(r[2].okKey, 'gpc.ok.vip_unicast');
    assert.equal(r[2].noteKey, 'gpc.note.vip_single');
    assert.equal(r[3].tone, 'red');
    assert.equal(r[3].reasonKey, 'gpc.reason.port_busy');
    assert.deepEqual(r[3].fixKeys, ['gpc.fix.port_busy.synology', 'gpc.fix.port_busy']);
    assert.deepEqual(r[1].hints, [['gpc.hint.forward_policy_drop.synology', 'gpc.hint.forward_policy_drop']]);
    assert.equal(K.rows(view({ home: { size: 2 } }))[2].noteKey, null);
  });

  it('a gateway without the self-test: the new rows say "update" or "not reported", step 1 stays', () => {
    const old = K.rows(view({ capable: false, supported: false }));
    assert.equal(old[0].status, 'ok');
    assert.equal(old[1].status, 'unknown');
    assert.equal(old[1].reasonKey, 'gpc.reason.update');
    assert.deepEqual(old[1].fixKeys, ['gpc.fix.update']);
    assert.equal(K.rows(view({ capable: false, supported: true }))[2].reasonKey, 'gpc.reason.not_reported');
  });

  it('step 4: no later rows any more – dhcpHa is a real building block', () => {
    assert.deepEqual(K.laterRows(view()), []);
  });

  it('dhcpHa (step 4): hook, partner, clock as lines; update needed before the release; port 8647 busy; one gateway alone', () => {
    const v = view({ haCapable: true, minGatewayHa: '1.57.0', home: { size: 2 } });
    v.checks.dhcpHa = { status: 'ok', reason: null, hints: [], hook: true, port: 'own', partner: 'ok', clock: 'ok', clockSkewS: 0.2, clockSource: 'partner' };
    let r = K.rows(v).find((x) => x.id === 'dhcpHa');
    assert.equal(r.okKey, 'gpc.ok.dhcpHa_partner');
    assert.deepEqual(r.details.map((x) => x.key), ['gpc.ha.hook_ok', 'gpc.ha.partner_ok', 'gpc.ha.clock_ok_partner']);
    assert.equal(r.details[2].params.s, '0,2');
    assert.equal(r.noteKey, null);
    v.checks.dhcpHa = { status: 'no', reason: 'clock_skew', hints: [], hook: true, port: 'free', partner: 'none', clock: 'skew', clockSkewS: -42 };
    r = K.rows(v).find((x) => x.id === 'dhcpHa');
    assert.deepEqual([r.reasonKey, r.fixKeys[0], r.details[2].key, r.details[2].params.s], ['gpc.reason.clock_skew', 'gpc.fix.clock_skew.synology', 'gpc.ha.clock_skew', '42']);
    v.checks.dhcpHa = { status: 'no', reason: 'port_busy', hints: [], hook: true };
    assert.equal(K.rows(v).find((x) => x.id === 'dhcpHa').reasonKey, 'gpc.reason.ha_port_busy');
    v.checks.dhcpHa = { status: 'ok', reason: null, hints: [], hook: true, partner: 'none', clock: 'ok', clockSkewS: 1 };
    assert.equal(K.rows({ ...v, home: { size: 1 } }).find((x) => x.id === 'dhcpHa').noteKey, 'gpc.note.ha_single');
    const old = K.rows(view({ haCapable: false, minGatewayHa: '1.57.0' })).find((x) => x.id === 'dhcpHa');
    assert.deepEqual([old.status, old.reasonKey, old.reasonParams.min], ['unknown', 'gpc.reason.update', '1.57.0']);
  });

  it('who hands out addresses: router, other (maker), several, none, untestable, unknown', () => {
    assert.equal(K.serversRow(view()).key, 'gpc.servers.router');
    assert.equal(K.serversRow(view({ dhcpServers: { status: 'ok', servers: [{ router: false, vendor: 'Beispiel' }], count: 1 } })).key, 'gpc.servers.other_vendor');
    assert.equal(K.serversRow(view({ dhcpServers: { status: 'ok', servers: [{ router: false, vendor: null }], count: 1 } })).key, 'gpc.servers.other');
    const s = K.serversRow(view({ dhcpServers: { status: 'ok', servers: [{ router: true }, { router: false }], count: 2 } }));
    assert.deepEqual([s.key, s.tone, s.params.n], ['gpc.servers.several', 'red', 2]);
    assert.equal(K.serversRow(view({ dhcpServers: { status: 'ok', servers: [], count: 0 } })).key, 'gpc.servers.none');
    assert.equal(K.serversRow(view({ dhcpServers: { status: 'untestable', reason: 'client_port_busy', servers: [] } })).params.reason.key, 'gpc.reason.client_port_busy');
    assert.equal(K.serversRow(view({ capable: false })).key, 'gpc.servers.unknown');
  });

  it('run line', () => {
    assert.deepEqual(K.runLine(view()), { key: 'gpc.run.at', params: { at: 1700000000000, sec: 4 } });
    assert.equal(K.runLine(view({ run: { running: true } })).key, 'gpc.run.running');
    assert.equal(K.runLine(view({ run: { pending: true } })).key, 'gpc.run.pending');
    assert.equal(K.runLine(view({ run: {} })).key, 'gpc.run.never');
  });

  it('overview: the home network of the gateway first; cells', () => {
    const ov = { homes: [{ home: 1, gateways: [{ id: 1 }] }, { home: 5, gateways: [{ id: 5 }, { id: 7 }] }] };
    const h = K.overviewHomes(ov, 7);
    assert.deepEqual(h.map((x) => [x.home, x.current]), [[5, true], [1, false]]);
    assert.deepEqual(K.cell({ capable: true, checks: { vip: { status: 'no', reason: 'no_net_raw' } } }, 'vip'), { tone: 'red', icon: '–', key: 'gpc.status.no', reasonKey: 'gpc.reason.no_net_raw' });
    assert.equal(K.cell({ capable: false, supported: false }, 'dhcp').key, 'gpc.all.update');
    assert.equal(K.cell({ capable: false, checks: { failoverUplink: { status: 'ok' } } }, 'failoverUplink').key, 'gpc.status.ok');
  });

  it('every key the kit can produce exists in German and English', () => {
    const keys = new Set();
    for (const s of platform.STATUSES) keys.add('gpc.status.' + s);
    for (const r of platform.REASONS) keys.add('gpc.reason.' + r);
    ['other', 'update', 'not_reported'].forEach((r) => keys.add('gpc.reason.' + r));
    for (const h of platform.HINTS) keys.add('gpc.hint.' + h);
    for (const c of platform.CHECKS) { keys.add('gpc.check.' + c); keys.add('gpc.all.col.' + c); }
    ['gpc.ok.failoverUplink', 'gpc.ok.failoverUplink_wireguard', 'gpc.ok.routing_legacy', 'gpc.ok.routing_nft', 'gpc.ok.vip', 'gpc.ok.vip_unicast', 'gpc.ok.dhcp', 'gpc.ok.dhcp_kea', 'gpc.ok.dhcp_own', 'gpc.ok.address', 'gpc.ok.dhcpHa', 'gpc.ok.dhcpHa_partner', 'gpc.note.ha_single',
      'gpc.ha.hook_ok', 'gpc.ha.hook_no', 'gpc.ha.partner_none', 'gpc.ha.partner_ok', 'gpc.ha.partner_unreachable', 'gpc.ha.partner_tls', 'gpc.ha.partner_unknown',
      'gpc.ha.clock_ok', 'gpc.ha.clock_ok_partner', 'gpc.ha.clock_skew', 'gpc.ha.clock_skew_cert', 'gpc.ha.clock_unknown',
      'gpc.note.vip_single', 'gpc.later.dhcp_ha', 'gpc.later.needs_second', 'gpc.later.version', 'gpc.later.tag', 'gpc.fix.update',
      'gpc.servers.router', 'gpc.servers.other', 'gpc.servers.other_vendor', 'gpc.servers.several', 'gpc.servers.none', 'gpc.servers.untestable', 'gpc.servers.unknown',
      'gpc.servers.tag_green', 'gpc.servers.tag_amber', 'gpc.servers.tag_red', 'gpc.servers.tag_grey', 'gpc.servers.item_router', 'gpc.servers.item_other', 'gpc.servers.method', 'gpc.servers.title',
      'gpc.run.at', 'gpc.run.never', 'gpc.run.running', 'gpc.run.pending', 'gpc.run.button', 'gpc.run.sent', 'gpc.run.safe', 'gpc.run.needs_update', 'gpc.run.skipped',
      'gpc.err.not_capable', 'gpc.err.too_soon', 'gpc.house.title', 'gpc.house.text', 'gpc.house.single', 'gpc.house.setup',
      'gpc.all.title', 'gpc.all.lead', 'gpc.all.this_home', 'gpc.all.home', 'gpc.all.col.gateway', 'gpc.all.col.dhcpServers', 'gpc.all.col.checked',
      'gpc.all.update', 'gpc.all.offline', 'gpc.all.foreign_yes', 'gpc.all.foreign_no', 'gpc.all.empty', 'gpc.all.legend', 'gpc.title', 'gpc.lead', 'gpc.fix_label'].forEach((k) => keys.add(k));
    const missing = [...keys].filter((k) => !de[k] || !en[k]);
    assert.deepEqual(missing, []);
    // every gpc key exists in both languages
    const deK = Object.keys(de).filter((k) => k.startsWith('gpc.'));
    const enK = Object.keys(en).filter((k) => k.startsWith('gpc.'));
    assert.deepEqual(deK, enK);
    // every remedy names a known reason (and platform)
    for (const k of deK.filter((x) => x.startsWith('gpc.fix.'))) {
      const [r, p] = k.slice('gpc.fix.'.length).split('.');
      assert.ok(platform.REASONS.has(r) || r === 'update', k);
      if (p) assert.ok(K.PLATFORMS.includes(p), k);
    }
    assert.equal(de['gwe.tabs.lte'], 'Notleitung & DHCP');
  });

  it('the gateways page ships the gpc. strings and both scripts', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const njk = fs.readFileSync(path.join(__dirname, '../templates/aurora/pages/gateways.njk'), 'utf8');
    assert.match(njk, /id="gwiz-i18n" data-prefixes="[^"]*\bgpc\. /);
    assert.match(njk, /gateway-platform-kit\.js[\s\S]*gateway-platform\.js[\s\S]*gateway-uplink\.js/);
    assert.match(fs.readFileSync(path.join(__dirname, '../src/routes/index.js'), 'utf8'), /GWIZ_I18N_PREFIXES = \[[^\]]*'gpc\.'/);
  });

  it('the handbook topic exists in both languages', () => {
    const HB = require('../public/js/handbook');
    assert.ok(HB.url('feat.platform', 'de').endsWith('08-notleitung.md#was-mein-gateway-kann-selbsttest'));
    assert.ok(HB.url('feat.platform', 'en').endsWith('08-backup-line.md#what-my-gateway-can-do-self-test'));
  });
});
