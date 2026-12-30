'use strict';

// Release B §8 (docs/feature-release-b.md): grouped sidebar, mobile bottom
// nav, the quick search (public/js/command-palette.js) — pure core, layout
// wiring, i18n block placement and the nav section of public/css/app.css.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const nunjucks = require('nunjucks');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const de = require('../src/i18n/de.json');
const en = require('../src/i18n/en.json');
const P = require('../public/js/command-palette.js');

const env = new nunjucks.Environment(new nunjucks.FileSystemLoader(path.join(ROOT, 'templates')), { autoescape: true });

require('../src/utils/scriptJson').addTo(env);
env.addFilter('bytes', (v) => String(v || 0) + ' B');
env.addFilter('reltime', () => '—');
env.addFilter('truncate', (s) => s || '');
function t(key) { return de[key] !== undefined ? de[key] : key; }
function renderLayout(activeNav, features, pluginNav, extra) {
  const src = '{% extends "aurora/layout.njk" %}{% block content %}<p>x</p>{% endblock %}';
  return env.renderString(src, {
    theme: 'aurora', language: 'de', t, availableLanguages: ['de', 'en'],
    license: { features: features || {}, hasFeature: () => false },
    cspNonce: 'N', csrfToken: 'c', appVersion: '9.9.9', appName: 'GateControl', baseUrl: 'https://gc.example.com',
    user: { username: 'admin', display_name: 'Admin', role: 'admin' }, title: 'T', activeNav, flash: {}, peerCount: 2, routeCount: 7,
    pluginNav: pluginNav || [],
    ...(extra || {}),
  });
}
const ALL = { gateway_pools: true, internal_dns: true, waf: true, midea_integration: true, skoda_integration: true, smarthome: true };
// installed plugins with a page (services/plugins navEntries); Smart Home & co. are plugins now
const PLUGIN_NAV = [
  { id: 'gatecontrol-midea', href: '/plugins/gatecontrol-midea', label: 'Klimaanlage', icon: 'M2 4h20v10H2z', on: true, section: 'home' },
  { id: 'gatecontrol-skoda', href: '/plugins/gatecontrol-skoda', label: 'Fahrzeuge', icon: 'M5 16l1-5', on: false, section: 'home' },
  { id: 'gatecontrol-drive', href: '/plugins/gatecontrol-drive', label: 'Drive', icon: 'M3 7h18v12H3z', on: true, section: 'apps' },
  { id: 'gatecontrol-proxmox', href: '/plugins/gatecontrol-proxmox', label: 'Proxmox VE', icon: 'M4 4h16v6H4z', on: true, section: 'devices' },
];

function sidebarGroups(html) {
  const nav = html.slice(html.indexOf('<nav class="sidebar"'), html.indexOf('</nav>', html.indexOf('<nav class="sidebar"')));
  const out = [];
  // plain labels and the folding ones of the plugin groups (<button><span>Label</span>…)
  const re = /<div class="nav-section-label(?: nav-section-fold)?"[^>]*>(?:<button[^>]*><span>)?([^<]*)<|<a href="([^"]+)" class="nav-item[^"]*"/g;
  let m;
  while ((m = re.exec(nav))) {
    if (m[1] !== undefined) out.push({ label: m[1].replace(/&amp;/g, '&'), hrefs: [] });
    else out[out.length - 1].hrefs.push(m[2]);
  }
  return out;
}

describe('sidebar groups (§8, regrouped: docs/feature-peers-page.md)', () => {
  it('Übersicht · Geräte · Dienste · Zugriff & Sicherheit · Zuhause · Apps · Wartung · System with every licensed item', () => {
    const g = sidebarGroups(renderLayout('dashboard', ALL, PLUGIN_NAV));
    assert.deepEqual(g.map((x) => x.label), ['Übersicht', 'Geräte', 'Dienste', 'Zugriff & Sicherheit', 'Zuhause', 'Apps', 'Wartung', 'System']);
    assert.deepEqual(g.map((x) => x.hrefs), [
      ['/dashboard'],
      ['/peers', '/gateways', '/plugins/gatecontrol-proxmox'],
      ['/routes'],
      ['/users', '/groups', '/directory', '/security', '/certificates', '/waf'],
      ['/plugins/gatecontrol-midea', '/plugins/gatecontrol-skoda'],
      ['/plugins/gatecontrol-drive'],
      ['/logs', '/support-bundles'],
      ['/notifications', '/settings'],
    ]);
  });

  it('licence conditions unchanged; plugin groups only with an installed plugin of that section', () => {
    const g = sidebarGroups(renderLayout('dashboard', {}));
    assert.deepEqual(g.map((x) => x.label), ['Übersicht', 'Geräte', 'Dienste', 'Zugriff & Sicherheit', 'Wartung', 'System']);
    assert.deepEqual(g[1].hrefs, ['/peers', '/gateways']);
    assert.deepEqual(g[2].hrefs, ['/routes'], 'Remote Desktops is the plugin „Fernzugriff“ (section devices)');
    assert.deepEqual(g[3].hrefs, ['/users', '/groups', '/directory', '/security', '/certificates'], 'Sicherheits-Check needs no licence; Gruppen in every edition');
    // the licence keys of the former built-ins show nothing by themselves
    assert.equal(sidebarGroups(renderLayout('dashboard', ALL)).some((x) => x.label === 'Zuhause' || x.label === 'Apps'), false);
    const html = renderLayout('dashboard', {}, PLUGIN_NAV.slice(1, 2));
    const one = sidebarGroups(html);
    assert.deepEqual(one.find((x) => x.label === 'Zuhause').hrefs, ['/plugins/gatecontrol-skoda']);
    assert.equal(one.some((x) => x.label === 'Apps'), false);
    assert.match(html, /data-plugin-nav="gatecontrol-skoda" data-nav-sec="home">[^]*?<span class="nav-tag-off">/, 'a plugin that is off keeps its tag');
    assert.match(html, /data-nav-fold="home"><button type="button" class="nav-fold-btn" aria-expanded="true" data-nav-fold-btn="home">/, 'the group folds');
    assert.doesNotMatch(html, />Plugins<\/div>|>Integrationen</, 'no separate "Plugins" / "Integrationen" group');
    // without a section the plugin goes to "Apps"
    const bare = sidebarGroups(renderLayout('dashboard', {}, [{ id: 'x', href: '/plugins/x', label: 'X', icon: 'M1 1h2', on: true }]));
    assert.deepEqual(bare.find((x) => x.label === 'Apps').hrefs, ['/plugins/x']);
  });

  it('badges and active state', () => {
    const html = renderLayout('security', ALL);
    assert.match(html, /<a href="\/security" class="nav-item active">/);
    assert.match(html, /id="peer-count-badge">2</);
    assert.match(html, /id="route-count-badge">7</);
    assert.doesNotMatch(html, /id="gw-offline-badge"/, 'no gateway badge while every gateway is fine');
    assert.match(renderLayout('dashboard', ALL, [], { gatewaysOffline: 2 }), /id="gw-offline-badge" title="[^"]*Gateway[^"]*offline">2</);
    assert.equal(de['nav.security_check'], 'Sicherheits-Check');
    assert.equal(de['nav.group_maintenance'], 'Wartung');
    assert.equal(en['nav.group_maintenance'], 'Maintenance');
  });

  it('bottom nav: Dashboard · Geräte · Dienste · Sicherheit · Mehr (button for the drawer)', () => {
    const html = renderLayout('waf', ALL);
    const bn = html.slice(html.indexOf('<nav class="bottom-nav">'), html.indexOf('</nav>', html.indexOf('<nav class="bottom-nav">')));
    assert.deepEqual(Array.from(bn.matchAll(/href="([^"]+)"/g)).map((m) => m[1]), ['/dashboard', '/peers', '/routes', '/security']);
    assert.match(bn, /<a href="\/security" class="bn-item active">/, 'security group pages mark "Sicherheit"');
    assert.match(bn, />\s*Geräte\s*</);
    assert.match(bn, />\s*Dienste\s*</);
    assert.match(bn, /<button type="button" class="bn-item bn-more\s*" id="bn-more" aria-controls="sidebar"/);
    assert.match(renderLayout('gateways', ALL), /<a href="\/peers" class="bn-item active">/, 'Gateways marks "Geräte"');
    assert.match(renderLayout('routes', ALL), /<a href="\/routes" class="bn-item active">/, 'Routen marks "Dienste"');
    assert.match(renderLayout('logs', ALL), /class="bn-item bn-more active"/, 'other pages mark "Mehr"');
  });

  it('app.js folds the plugin groups and remembers it per browser', () => {
    const app = read('public/js/app.js');
    assert.match(app, /var KEY = 'gc-nav-folded';/);
    assert.match(app, /a\.hidden = closed && !a\.classList\.contains\('active'\);/, 'the open page stays visible');
  });
});

describe('layout wiring', () => {
  const layout = read('templates/aurora/layout.njk');
  it('the layout links only app.css; the nav section follows the Aurora section; command-palette.js after app.js', () => {
    const links = Array.from(layout.matchAll(/<link rel="stylesheet" href="([^"?]+)/g)).map((m) => m[1]);
    assert.deepEqual(links, ['/css/app.css'], 'one stylesheet (docs/feature-wave2.md §W2)');
    const css = read('public/css/app.css');
    const aurora = css.indexOf('\n * \u00a72 ');
    const nav = css.indexOf('\n * \u00a74 ');
    assert.ok(aurora > 0 && nav > aurora, 'the nav section comes after the Aurora section');
    assert.match(layout, /app\.js\?v=\{\{ appVersion \}\}"><\/script>\n<script src="\/js\/command-palette\.js\?v=\{\{ appVersion \}\}"><\/script>/);
  });
  it('every palette.* key and the settings tab labels are in the GC.t whitelist', () => {
    const js = read('public/js/command-palette.js');
    const keys = new Set(Array.from(js.matchAll(/'((?:palette|settings)\.[a-z0-9_.]+)'/g)).map((m) => m[1]).filter((k) => !/[._]$/.test(k)));
    for (const g of ['recent', 'pages', 'actions', 'settings', 'hosts', 'entries', 'peers', 'gateways']) keys.add('palette.group_' + g);
    for (const k of keys) assert.ok(layout.includes(`'${k}':`), `layout GC.t has ${k}`);
    for (const k of ['common.close', 'nav.settings', 'gateways.online']) assert.ok(layout.includes(`'${k}':`), k);
  });
  it('topbar search button (touch entry point)', () => {
    const html = renderLayout('dashboard', ALL);
    assert.match(html, /<button type="button" class="cp-trigger" id="cp-open" aria-haspopup="dialog" aria-keyshortcuts="Control\+K Meta\+K \/"/);
    assert.match(html, /<kbd class="cp-kbd" id="cp-kbd">Strg K<\/kbd>/);
  });
  it('no innerHTML in the palette', () => {
    const src = read('public/js/command-palette.js').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(src, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  });
  it('localStorage / sessionStorage only inside try', () => {
    const src = read('public/js/command-palette.js');
    for (const m of src.matchAll(/(local|session)Storage\.(get|set|remove)Item/g)) {
      const line = src.slice(src.lastIndexOf('\n', m.index), src.indexOf('\n', m.index));
      assert.match(line, /try \{/, line.trim());
    }
  });
});

describe('command palette: pure core', () => {
  const items = [
    { key: 'page:/gateways', kind: 'page', label: 'Gateways', sub: 'Netzwerk', showEmpty: true },
    { key: 'page:/gateway-pools', kind: 'page', label: 'Gateway-Pools', sub: 'Netzwerk', showEmpty: true },
    { key: 'page:/certificates', kind: 'page', label: 'SSL / Zertifikate', sub: 'Sicherheit', showEmpty: true },
    { key: 'gateway:84', kind: 'gateway', label: 'DS918 Gateway', sub: '10.8.0.2' },
    { key: 'setting:backup', kind: 'setting', label: 'Backup', sub: 'Einstellungen', keywords: ['backup'] },
    { key: 'host:1', kind: 'host', label: 'nas.example.net', sub: '192.168.2.228', keywords: ['nas', '5001'] },
    { key: 'entry:9', kind: 'entry', ownOnly: true, label: 'HTTPS 443 → 5001', sub: 'nas.example.net', keywords: ['5001', 'http https'] },
    { key: 'peer:3', kind: 'peer', label: 'Müller Laptop', sub: '10.8.0.9' },
  ].map(P.prep);

  it('norm folds case and diacritics', () => {
    assert.equal(P.norm('Müller ÉTÉ Straße'), 'muller ete strasse');
    assert.deepEqual(P.tokens('  NAS   5001 '), ['nas', '5001']);
  });

  it('prefix beats word start beats inside; every token must match', () => {
    const g = P.search(items, 'gatew');
    assert.equal(g[0].group, 'pages');
    assert.equal(g[0].items[0].item.key, 'page:/gateways');
    assert.equal(g[0].items[1].item.key, 'page:/gateway-pools');
    assert.equal(P.search(items, 'gatew').find((x) => x.group === 'gateways').items[0].item.key, 'gateway:84');
    assert.equal(P.search(items, 'nas zzz').length, 0);
    assert.ok(P.scoreItem(items[0], ['gateways']) > P.scoreItem(items[0], ['gate']));
  });

  it('entries need a token of their own (a host name alone does not list its entries)', () => {
    const g = P.search(items, 'nas');
    assert.ok(g.some((x) => x.group === 'hosts'));
    assert.ok(!g.some((x) => x.group === 'entries'));
    const g2 = P.search(items, 'nas 5001');
    assert.equal(g2.find((x) => x.group === 'entries').items[0].item.key, 'entry:9');
  });

  it('diacritics-insensitive match on peers', () => {
    assert.equal(P.search(items, 'muller').find((x) => x.group === 'peers').items[0].item.key, 'peer:3');
  });

  it('empty query: recent first, then pages; groups capped', () => {
    const recent = [{ key: 'host:1', kind: 'host', label: 'nas.example.net' }];
    const g = P.search(items, '', { recent });
    assert.deepEqual(g.map((x) => x.group), ['recent', 'pages']);
    const many = Array.from({ length: 20 }, (_, i) => P.prep({ key: 'page:' + i, kind: 'page', label: 'Seite ' + i, showEmpty: true }));
    assert.equal(P.search(many, '')[0].items.length, 8);
  });

  it('shortcuts: Ctrl/⌘+K anywhere, "/" only outside text fields', () => {
    const input = { tagName: 'INPUT', type: 'text' };
    const cb = { tagName: 'INPUT', type: 'checkbox' };
    assert.equal(P.shortcutOf({ key: 'k', ctrlKey: true, target: input }), 'toggle');
    assert.equal(P.shortcutOf({ key: 'K', metaKey: true, target: {} }), 'toggle');
    assert.equal(P.shortcutOf({ key: 'k', ctrlKey: true, shiftKey: true, target: {} }), null);
    assert.equal(P.shortcutOf({ key: '/', target: { tagName: 'BODY' } }), 'open');
    assert.equal(P.shortcutOf({ key: '/', target: cb }), 'open');
    assert.equal(P.shortcutOf({ key: '/', target: input }), null);
    assert.equal(P.shortcutOf({ key: '/', target: { tagName: 'TEXTAREA' } }), null);
    assert.equal(P.shortcutOf({ key: '/', target: { tagName: 'DIV', isContentEditable: true } }), null);
    assert.equal(P.shortcutOf({ key: '/', ctrlKey: true, target: {} }), null);
    assert.equal(P.shortcutOf({ key: 'k', ctrlKey: true, defaultPrevented: true, target: {} }), null);
  });

  it('recent list: newest first, unique, capped, serialisable', () => {
    let list = [];
    for (let i = 0; i < 10; i++) list = P.pushRecent(list, { key: 'k' + i, kind: 'page', label: 'L' + i, href: '/x', run: () => {} });
    assert.equal(list.length, P.RECENT_MAX);
    assert.equal(list[0].key, 'k9');
    list = P.pushRecent(list, { key: 'k5', kind: 'page', label: 'L5' });
    assert.equal(list[0].key, 'k5');
    assert.equal(list.filter((x) => x.key === 'k5').length, 1);
    assert.deepEqual(Object.keys(list[0]).sort(), ['href', 'key', 'kind', 'label', 'sub']);
    assert.deepEqual(P.pushRecent('garbage', { key: 'a', kind: 'page', label: 'A' }).length, 1);
  });

  it('item builders from /zones, /peers, /gateways', () => {
    const zones = {
      zones: [{ domain_id: 2, hosts: [{ id: 5, fqdn: 'nas.example.net', subdomain: 'nas', lan_host: '192.168.2.228', description: 'DS218+',
        entries: [{ id: 201, route_type: 'http', https_enabled: 1, target_kind: 'gateway', target_lan_port: 5001 },
          { id: 202, route_type: 'l4', l4_protocol: 'tcp', l4_listen_port: '4450', target_kind: 'gateway', target_lan_port: 445 },
          { id: 203, route_type: 'l4', rdp_owned: true, l4_listen_port: '3392' }] }] }],
      unassigned: [{ id: 9, fqdn: null, name: 'Game server', entries: [] }],
    };
    const hi = P.hostItems(zones, (k) => (k === 'palette.unassigned' ? 'Ohne Domain' : k));
    assert.deepEqual(hi.map((x) => x.key), ['host:5', 'entry:201', 'entry:202', 'host:9']);
    assert.equal(hi[1].label, 'HTTPS 443 → 5001');
    assert.equal(hi[2].label, 'TCP 4450 → 445');
    assert.equal(hi[0].domainId, 2);
    assert.equal(hi[3].domainId, null);
    assert.match(hi[3].sub, /Ohne Domain/);
    const pe = P.peerItems({ peers: [{ id: 1, name: 'Tablet', allowed_ips: '10.8.0.5/32' }, { id: 2, name: 'GW', peer_type: 'gateway' }] });
    assert.deepEqual(pe.map((x) => [x.key, x.sub]), [['peer:1', '10.8.0.5']]);
    const gw = P.gatewayItems({ gateways: [{ peer_id: 84, name: 'DS918 Gateway', ip: '10.8.0.2', status: 'online' }] }, (k) => (k === 'gateways.online' ? 'Online' : k));
    assert.equal(gw[0].href, '/gateways#gw/84');
    assert.equal(gw[0].sub, '10.8.0.2 · Online');
    assert.equal(P.gatewayItems({ gateways: [{ peer_id: 1, name: 'x', status: 'unknown' }] }, (k) => k)[0].sub, '', 'untranslated status left out');
  });

  it('settings entries: every section of the settings page, labels + keywords whitelisted', () => {
    const njk = read('templates/aurora/pages/settings.njk');
    const ui = require('../public/js/settings-ui.js');
    assert.deepEqual(P.SETTINGS.map((s) => s.tab), ui.SECTIONS, 'all 26 sections in nav order');
    const layout = read('templates/aurora/layout.njk');
    for (const s of P.SETTINGS) {
      // a page of the settings (start = /settings) — or the plugin area, a link in the menu
      if (s.tab === 'plugins') assert.ok(njk.includes("['plugins', '']"), s.tab);
      else assert.ok(njk.includes(`secAttrs('${s.tab}')`), s.tab);
      assert.ok(layout.includes(`'st.nav.${s.tab}':`) && layout.includes(`'st.kw.${s.tab}':`), 'whitelist ' + s.tab);
      assert.equal(s.key, 'st.nav.' + s.tab);
    }
    assert.equal(P.SETTINGS.find((s) => s.tab === 'pihole'), undefined, 'the Pi-hole integration is gone');
  });
});

describe('i18n block (nav.* + palette.* + zones.filter./wafdef + shield.* + bulk.*)', () => {
  const BLOCK = /^(nav\.(group_network|group_security|group_integrations|security_check|more|search)|palette\.|zones\.filter\.|zones\.select_|zones\.wafdef\.|shield\.|bulk\.)/;
  it('one contiguous block in both files, same keys and placeholders', () => {
    for (const [name, loc] of [['de', de], ['en', en]]) {
      const keys = Object.keys(loc);
      const first = keys.findIndex((k) => BLOCK.test(k));
      let i = first;
      while (i < keys.length && BLOCK.test(keys[i])) i++;
      assert.ok(i - first >= 75, `${name}: block size ${i - first}`);
      assert.ok(!keys.slice(i).some((k) => BLOCK.test(k)), `${name}: no block key elsewhere`);
    }
    const pick = (o) => Object.keys(o).filter((k) => BLOCK.test(k));
    assert.deepEqual(pick(de), pick(en));
    for (const k of pick(de)) {
      const ph = (s) => (s.match(/\{\{\w+\}\}/g) || []).sort().join();
      assert.equal(ph(de[k]), ph(en[k]), k);
    }
  });
  it('the waf.* block is still the tail of both files', () => {
    for (const loc of [de, en]) {
      const keys = Object.keys(loc);
      const first = keys.indexOf('nav.waf');
      assert.ok(keys.slice(first).every((k) => k === 'nav.waf' || k.startsWith('waf.')));
    }
  });
});
