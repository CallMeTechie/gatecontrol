'use strict';

// At least one row in every table a backup carries, for tests of putting one in again (tests/backup_columns.test.js).

const zlib = require('node:zlib');

const HEX = 'ab'.repeat(32);
/** Not there: `plugins` comes back as packages and has tests of its own (backup_plugin_cap.test.js, plugins_*.test.js). */
const WITHOUT = ['plugins'];

const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const body = Buffer.concat([Buffer.from(type, 'latin1'), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(body)); return Buffer.concat([len, body, crc]); };
function png(size) {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head[8] = 1; // one bit a pixel, grey
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(Buffer.alloc(size * (size / 8 + 1)))), chunk('IEND', Buffer.alloc(0))]);
}

function fill(db) {
  const enc = require('../../src/utils/crypto').encrypt;
  const add = (table, row) => {
    const cols = Object.keys(row);
    return Number(db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...Object.values(row)).lastInsertRowid);
  };
  db.prepare('DELETE FROM users').run();
  db.prepare('DELETE FROM groups').run();
  const now = Date.now();
  const kim = add('users', { username: 'kim', password_hash: 'x', role: 'admin' });
  add('users', { username: 'alex', password_hash: 'x', role: 'user', enabled: 0 });
  add('user_avatars', { user_id: kim, avatar_id: 'a'.repeat(32), mime: 'image/png', data: png(256) });
  add('user_phones', { user_id: kim, number_enc: enc('+4915100000000'), number_hash: 'h'.repeat(43) });
  add('user_emails', { user_id: kim, address: 'kim@example.com', address_lc: 'kim@example.com' });
  const place = add('user_places', { user_id: kim, name: 'Garten', name_lc: 'garten', lat: 50, lon: 10 });
  add('user_place_usage', { place_id: place, plugin: 'hello', kind: 'visit', count: 1 });
  const team = add('peer_groups', { name: 'Team' });
  const keys = (n) => ({ public_key: `key-${n}`, private_key_encrypted: enc(`priv-${n}`), preshared_key_encrypted: enc(`psk-${n}`), allowed_ips: `10.8.0.${n}/32` });
  const phone = add('peers', { name: 'handy', ...keys(20), user_id: kim, group_id: team });
  add('peers', { name: 'altes-handy', ...keys(21), user_id: kim, enabled: 0 });
  const gw = add('peers', { name: 'pi', ...keys(22), peer_type: 'gateway' });
  const site = add('gateway_locations', { name: 'Zuhause', created_at: now, updated_at: now });
  add('gateway_meta', { peer_id: gw, api_token_hash: HEX, push_token_encrypted: enc('push'), created_at: now, location_id: site });
  const pool = add('gateway_pools', { name: 'Haus', failback_cooldown_s: 60 });
  add('gateway_pool_members', { pool_id: pool, peer_id: gw });
  add('domains', { domain: 'example.com' });
  add('tags', { name: 'mobil' });
  const bundle = add('service_bundles', { name: 'paket' });
  const route = add('routes', { domain: 'app.example.com', target_ip: '10.8.0.20', target_port: 80, peer_id: phone, bundle_id: bundle });
  const port = add('routes', { route_type: 'l4', l4_protocol: 'tcp', l4_listen_port: '9100', target_ip: '10.8.0.22', target_port: 9100, target_kind: 'gateway', target_peer_id: gw, external_enabled: 0 });
  add('egress_routes', { name: 'Drucker', near_peer_id: gw, vip_ip: '192.0.2.9', lan_listen_port: 9100, target_route_id: port });
  add('route_auth', { route_id: route, auth_type: 'password', password_hash: 'x' });
  add('rdp_routes', { name: 'pc', host: '10.8.0.20' });
  const family = add('groups', { kind: 'family', name: 'Familie' });
  add('group_members', { group_id: family, user_id: kim });
  add('group_invites', { token_hash: HEX, group_id: family, created_at: '2026-01-01T00:00:00.000Z', expires_at: '2030-01-01T00:00:00.000Z' });
  const dir = add('directories', { kind: 'ldap', name: 'Firma' });
  add('directory_links', { user_id: kim, directory_id: dir, external_id: 'k1' });
  add('directory_conflicts', { directory_id: dir, external_id: 'k2', user_id: kim });
  add('storage_targets', { kind: 'local', label: 'Platte' });
  add('remote_vault', { handle: `rv_${'a'.repeat(32)}`, plugin_id: 'remote', secret_enc: enc('{}'), created_at: '2026-01-01', updated_at: '2026-01-01' });
  add('remote_host_keys', { plugin_id: 'remote', target_id: 't1', alg: 'ssh-ed25519', sha256: 'A'.repeat(43) });
  add('core_key_lines', { plugin_id: 'remote', target_id: 't1', comment: 'gc' });
  add('api_tokens', { name: 'App', token_hash: HEX, user_id: kim, peer_id: phone, scopes: '["client"]' });
  add('settings', { key: 'x.y', value: '1' });
  add('webhooks', { url: 'https://example.com/hook' });
}

module.exports = { fill, WITHOUT };
