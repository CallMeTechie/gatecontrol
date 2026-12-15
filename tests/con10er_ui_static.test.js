'use strict';

// CON10ER in the pages (docs/feature-con10er-integration.md): the note of
// managed routes, the locked entry editor, the container gateway badge
// without home tabs and update button, the token right — and their strings.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const de = JSON.parse(read('src/i18n/de.json'));
const en = JSON.parse(read('src/i18n/en.json'));

test('a managed entry carries the note con10er, others do not', () => {
  const V = require('../public/js/zones-view.js');
  const base = { id: 1, route_type: 'http', https_enabled: 1, enabled: 1, target_kind: 'gateway', target_lan_host: 'web', target_lan_port: 80 };
  assert.ok(V.entryLine({ ...base, managed_by: 'x' }).notes.some((n) => n.id === 'con10er'));
  assert.ok(!V.entryLine(base).notes.some((n) => n.id === 'con10er'));
});

test('zones page: protection button for CON10ER cards, keys in the island', () => {
  const page = read('public/js/zones-page.js');
  const njk = read('templates/aurora/pages/zones.njk');
  assert.match(page, /host\.managed_by/);
  assert.match(page, /HD\.openOptions\(managedLead/);
  for (const k of ['zones.note_con10er', 'zones.note_con10er_hint', 'entry.con10er_protect']) assert.ok(njk.includes(`'${k}'`), k);
});

test('entry editor locks the target of a managed route and never sends locked fields', () => {
  const ee = read('public/js/entry-editor.js');
  assert.match(ee, /applyManagedLock\(route\);/);
  assert.match(ee, /if \(isManaged\(\)\) MANAGED_LOCKED\.forEach\(function \(k\) \{ delete payload\[k\]; \}\);/);
  for (const f of require('../src/services/routeOwnership').LOCKED_FIELDS.filter((f) => f !== 'paths')) {
    assert.ok(ee.includes(`'${f}'`), 'MANAGED_LOCKED has ' + f);
  }
  assert.match(read('templates/aurora/partials/modals/route-edit.njk'), /id="ee-con10er-locked"[^>]*hidden/);
});

test('gateways page: container badge, no tabs, no update button', () => {
  const gw = read('public/js/gateways.js');
  assert.match(gw, /var E = isContainer\(g\) \? null : window\.GCGatewayEdge;/);
  assert.match(gw, /if \(g\.update_available && !isContainer\(g\)\)/);
  assert.match(gw, /gw-container-badge/);
});

test('users page offers the right integration', () => {
  const us = read('public/js/users.js');
  assert.match(us, /const ADMIN_SCOPES = \[[^\]]*'integration'\]/);
});

test('every new string exists in both languages', () => {
  for (const k of ['error.routes.locked_field', 'zones.note_con10er', 'zones.note_con10er_hint', 'entry.con10er_protect', 'entry.con10er_locked',
    'gwp.kind.container', 'gwp.kind.container_hint', 'gwp.transport.tunnel', 'gwp.transport.direct', 'gwp.transport.local',
    'gwp.head.managed_update', 'us.right.integration', 'us.right.integration_d']) {
    assert.ok(de[k] && en[k], k);
  }
});
