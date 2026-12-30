'use strict';

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

process.env.GC_SECRET = process.env.GC_SECRET || crypto.randomBytes(32).toString('hex');
process.env.GC_ENCRYPTION_KEY = process.env.GC_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-cc-off-'));
process.env.GC_DB_PATH = path.join(tmp, 'test.db');
process.env.GC_DATA_DIR = tmp;

let buildCaddyConfig;

before(() => {
  require('../src/db/migrations').runMigrations();
  buildCaddyConfig = require('../src/services/caddyConfig').buildCaddyConfig;
});

describe('caddyConfig: a gateway that fell silent and is not known to be offline yet', () => {
  const entry = (x = {}) => ({ id: 1, domain: 'nas.example.com', route_type: 'http', target_kind: 'gateway', target_peer_ip: '10.8.0.5', target_lan_host: '192.168.1.10', target_lan_port: 5001, target_port: 8080, enabled: 1, https_enabled: 1, ...x });
  const page = (cfg) => ((cfg.apps.http.servers.srv0.errors || {}).routes || []).find((r) => r['@id'] === 'gc_unreachable_page');

  it('a browser gets a page instead of an empty one, only for addresses behind a gateway', () => {
    const r = page(buildCaddyConfig([entry()]));
    assert.deepEqual(r.match[0].host, ['nas.example.com']);
    assert.match(r.match[0].expression, /502/);
    assert.deepEqual(r.match[0].header, { Accept: ['*text/html*'] });
    assert.equal(r.handle[0].status_code, '{http.error.status_code}');
    assert.equal(page(buildCaddyConfig([entry({ target_kind: 'peer', target_ip: '10.8.0.9' })])), undefined);
  });

  it('its words are there also where the languages are not loaded (the start of the container)', () => {
    const { body } = page(buildCaddyConfig([entry()])).handle[0];
    assert.match(body, /<h1>[^<_]+<\/h1>/);
    assert.doesNotMatch(body, /service_unreachable|192\.168|10\.8\./);
  });
});

describe('caddyConfig: gateway-offline maintenance page', () => {
  it('route with gateway_offline=true serves static 502 response', () => {
    const routes = [{
      id: 1, domain: 'nas.example.com', route_type: 'http',
      target_kind: 'gateway', target_peer_ip: '10.8.0.5',
      target_lan_host: '192.168.1.10', target_lan_port: 5001,
      target_port: 8080,
      enabled: 1, https_enabled: 1,
      gateway_offline: true, gateway_name: 'homelab-gw',
    }];
    const cfg = buildCaddyConfig(routes);
    const json = JSON.stringify(cfg);
    assert.ok(json.includes('502') || json.includes('static_response'));
    assert.ok(json.includes('homelab-gw'));
  });
});
